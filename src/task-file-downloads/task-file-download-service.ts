import { basename, dirname, isAbsolute, relative, sep } from "node:path";
import { TRPCError } from "@trpc/server";
import type {
	RuntimeTaskConversationHistoryPageRequest,
	RuntimeTaskConversationHistoryPageResponse,
	RuntimeTaskDirectoryRequest,
	RuntimeTaskFileDownloadRequest,
	RuntimeTaskFileIdentityRequest,
} from "../core/api-contract";
import {
	resolveMainTaskConversationSessionId,
	resolveMainTaskConversationSessionSummary,
} from "../core/task-main-conversation-session-binding";
import {
	claudePlansDirectoryPath,
	computeTaskCanonicalPlanCandidateId,
	type ResolvedTaskCanonicalPlanEntry,
	readTaskCanonicalPlanStoreIndex,
} from "../peer-kanban-instance-access/peer-task-native-conversation/peer-task-claude-plans-transfer";
import { removeTaskSessionSummariesOwnedByOtherWorkspaces } from "../state/task-session-summaries-owned-by-other-workspaces-removal";
import { getTaskWorktreesHomePath, loadPersistedWorkspaceStateById } from "../state/workspace-state";
import {
	getTaskWorkspacePathInfo,
	resolveTaskCwd,
	TASK_WORKTREE_NOT_FOUND_ERROR_MESSAGE_PREFIX,
	TASK_WORKTREE_SETUP_IN_PROGRESS_ERROR_MESSAGE_PREFIX,
} from "../workspace/task-worktree";
import {
	listTaskDirectory,
	type OpenedTaskFileDownload,
	openTaskRegularFile,
	taskFileAccessError,
} from "./task-file-access";
import {
	isClaudePlansPathReference,
	readLatestTaskMainSessionPlan,
	resolveCrossInstancePlanSourcePathCandidates,
	taskPlanCandidateId,
} from "./task-main-session-plan";

function taskDirectoryError(error: unknown) {
	if (error instanceof Error) {
		if (error.message.startsWith(TASK_WORKTREE_NOT_FOUND_ERROR_MESSAGE_PREFIX))
			return new TRPCError({ code: "NOT_FOUND", message: "任务工作树尚未创建或已移除。" });
		if (error.message.startsWith(TASK_WORKTREE_SETUP_IN_PROGRESS_ERROR_MESSAGE_PREFIX))
			return new TRPCError({ code: "CONFLICT", message: "任务工作树正在创建，请稍后刷新。" });
	}
	return taskFileAccessError(error);
}
type WorkspaceScope = { workspaceId: string; workspacePath: string };
type ReadHistory = (
	scope: WorkspaceScope,
	request: RuntimeTaskConversationHistoryPageRequest,
) => Promise<RuntimeTaskConversationHistoryPageResponse>;
export type TaskFileDownloadContents = OpenedTaskFileDownload | { markdown: string; fileName: string };
const MAXIMUM_PLAN_FILE_COMPARISON_BYTES = 8 * 1024 * 1024;

async function openPlanSourceFile(workspacePath: string, sourceReference: string): Promise<OpenedTaskFileDownload> {
	const fromWorkspace = relative(workspacePath, sourceReference);
	const insideWorkspace =
		fromWorkspace !== "" &&
		fromWorkspace !== ".." &&
		!fromWorkspace.startsWith(`..${sep}`) &&
		!isAbsolute(fromWorkspace);
	if (insideWorkspace) return openTaskRegularFile(workspacePath, fromWorkspace);
	return openTaskRegularFile(dirname(sourceReference), basename(sourceReference));
}

async function openPlanSourceFileWithCrossInstanceFallback(input: {
	workspacePath: string;
	sourceReference: string;
	recordedOtherInstanceWorkspacePaths: readonly string[];
	canonicalPlanEntries: readonly ResolvedTaskCanonicalPlanEntry[];
	expectedMarkdown: string | null;
}): Promise<{ file: OpenedTaskFileDownload; resolvedPath: string }> {
	const localClaudePlansDir = claudePlansDirectoryPath();
	const pathCandidates = resolveCrossInstancePlanSourcePathCandidates({
		sourceReference: input.sourceReference,
		localWorkspacePath: input.workspacePath,
		recordedOtherInstanceWorkspacePaths: input.recordedOtherInstanceWorkspacePaths,
		localClaudePlansDirectoryPath: localClaudePlansDir,
	});
	const matchingCanonicalPaths: string[] = [];
	const targetFileName = basename(input.sourceReference);
	for (const entry of input.canonicalPlanEntries) {
		if (entry.originalPath === input.sourceReference) {
			matchingCanonicalPaths.push(entry.canonicalAbsolutePath);
		}
	}
	for (const entry of input.canonicalPlanEntries) {
		if (entry.fileName === targetFileName && !matchingCanonicalPaths.includes(entry.canonicalAbsolutePath)) {
			matchingCanonicalPaths.push(entry.canonicalAbsolutePath);
		}
	}
	// 关键隔离：~/.claude/plans/ 是本机所有任务共享的全局目录。当引用指向共享 Claude Plans 且本任务在
	// Canonical Plan Store 中存有专属副本时，优先读本任务 Canonical Plan Store；若后续主会话内联正文变化导致
	// 规范副本与最新 markdown 不一致，下方逐候选校验会自动继续尝试本机 ~/.claude/plans/ 副本。
	const isGlobalClaudePlanRef = isClaudePlansPathReference(input.sourceReference, localClaudePlansDir);
	const orderedCandidates =
		isGlobalClaudePlanRef && matchingCanonicalPaths.length > 0
			? [...new Set([...matchingCanonicalPaths, ...pathCandidates])]
			: [...new Set([...pathCandidates, ...matchingCanonicalPaths])];

	let lastError: unknown;
	let openedMismatchError: Error | null = null;
	for (const candidatePath of orderedCandidates) {
		try {
			const file = await openPlanSourceFile(input.workspacePath, candidatePath);
			if (await planFileAgreesWithMarkdown(file, input.expectedMarkdown)) {
				return { file, resolvedPath: candidatePath };
			}
			await file.handle.close();
			openedMismatchError = new Error("计划来源文件内容与主会话记录正文不一致。");
		} catch (error) {
			lastError = error;
		}
	}
	throw openedMismatchError ?? lastError ?? new Error("无法打开计划来源文件。");
}

async function planFileAgreesWithMarkdown(file: OpenedTaskFileDownload, markdown: string | null): Promise<boolean> {
	if (!markdown) return true;
	if (file.size > MAXIMUM_PLAN_FILE_COMPARISON_BYTES) return false;
	const buffer = Buffer.alloc(file.size);
	const { bytesRead } = file.size === 0 ? { bytesRead: 0 } : await file.handle.read(buffer, 0, file.size, 0);
	return buffer.subarray(0, bytesRead).toString("utf8").trim() === markdown.trim();
}

async function readTaskContext(scope: WorkspaceScope, input: RuntimeTaskFileIdentityRequest) {
	const state = await loadPersistedWorkspaceStateById(scope.workspaceId);
	const card = state.board.columns.flatMap((column) => column.cards).find((entry) => entry.id === input.taskId);
	if (!card) throw new TRPCError({ code: "NOT_FOUND", message: "指定项目中的任务不存在。" });
	if (card.createdAt !== input.expectedTaskIncarnationCreatedAtEpochMs)
		throw new TRPCError({ code: "CONFLICT", message: "任务身份已变化，请重新打开任务。" });
	const sessions = removeTaskSessionSummariesOwnedByOtherWorkspaces({
		workspaceId: scope.workspaceId,
		workspaceRepositoryPath: scope.workspacePath,
		taskWorktreesHomePath: getTaskWorktreesHomePath(),
		sessions: state.sessions,
	}).sessionsWithoutSummariesOwnedByOtherWorkspaces;
	return {
		card,
		summary: resolveMainTaskConversationSessionSummary(card, sessions),
		directoryBinding: JSON.stringify([card.worktreeMode, card.baseRef]),
	};
}

export function createTaskFileDownloadService(readHistory: ReadHistory) {
	const readPlan = async (scope: WorkspaceScope, input: RuntimeTaskFileIdentityRequest) => {
		const { card, summary } = await readTaskContext(scope, input);
		const sessionId = resolveMainTaskConversationSessionId(card);
		const workspacePath =
			summary?.workspacePath ??
			(
				await getTaskWorkspacePathInfo({
					cwd: scope.workspacePath,
					taskId: card.id,
					baseRef: card.baseRef,
					worktreeMode: card.worktreeMode,
				})
			).path;
		const plan = await readLatestTaskMainSessionPlan({
			sessionId,
			workspacePath,
			readPage: (cursor) =>
				readHistory(scope, {
					workspaceTaskId: card.id,
					taskConversationSessionId: sessionId,
					cursor,
					transcriptReadConsistency: "stable_snapshot",
				}),
		});
		const identityKey = (value: typeof summary) =>
			JSON.stringify([
				value?.agentId,
				value?.agentNativeConversationSessionIdentity?.sourceAgentId,
				value?.agentNativeConversationSessionIdentity?.nativeSessionId,
				value?.agentNativeConversationSessionIdentity?.transcriptPath,
			]);
		const assertCurrentSource = async () => {
			const current = await readTaskContext(scope, input);
			if (
				resolveMainTaskConversationSessionId(current.card) !== sessionId ||
				identityKey(current.summary) !== identityKey(summary)
			)
				throw new TRPCError({ code: "CONFLICT", message: "主会话来源已变化，请重试。" });
		};
		const recordedOtherInstanceWorkspacePaths =
			summary?.agentNativeConversationTranscriptWorkingDirectoryPathsRecordedOnOtherKanbanInstances ?? [];
		const canonicalPlanEntries = await readTaskCanonicalPlanStoreIndex({
			workspaceId: scope.workspaceId,
			taskId: card.id,
			taskIncarnationCreatedAtEpochMs: card.createdAt,
		});
		const canonicalEntryByCandidateId = new Map<string, ResolvedTaskCanonicalPlanEntry>();
		if (plan.version) {
			const readableCandidates = [];
			for (const candidate of plan.response.candidates) {
				if (candidate.sourceKind !== "file") {
					readableCandidates.push(candidate);
					continue;
				}
				try {
					const { file, resolvedPath } = await openPlanSourceFileWithCrossInstanceFallback({
						workspacePath,
						sourceReference: candidate.sourceReference,
						recordedOtherInstanceWorkspacePaths,
						canonicalPlanEntries,
						expectedMarkdown: plan.version.markdown,
					});
					try {
						readableCandidates.push({
							...candidate,
							sourceReference: resolvedPath,
						});
					} finally {
						await file.handle.close();
					}
				} catch {
					/* 明确正文仍可导出，缺失或不匹配的原文件不能冒充可下载。 */
				}
			}
			if (!readableCandidates.length && plan.version.markdown)
				readableCandidates.push({
					candidateId: taskPlanCandidateId(sessionId, plan.version, null),
					fileName: "main-session-plan.md",
					sourceKind: "markdown" as const,
					sourceReference: `主会话 ${sessionId}，记录 ${plan.version.messageId}`,
				});
			plan.response.candidates = readableCandidates;
			if (!readableCandidates.length) {
				plan.response.availability = "unknown";
				plan.response.notice = "已找到计划来源，但文件不存在、没有读取权限或暂不可读，请重试。";
			}
		} else if (
			canonicalPlanEntries.length > 0 &&
			plan.response.notice !== "只读补证不能作为主会话 Plan 的可信来源。" &&
			(plan.response.availability === "none" ||
				(!summary?.agentNativeConversationSessionIdentity && plan.response.availability === "unknown"))
		) {
			// 会话回落成全新会话或转录尚未写入新计划时，回退读取本任务迁移落位的 Canonical Plan Store（优先展示内联/Claude Plan）。
			const canonicalOriginRank: Record<ResolvedTaskCanonicalPlanEntry["originKind"], number> = {
				inline_markdown: 0,
				claude_plans: 1,
				worktree_plan: 2,
			};
			const orderedCanonicalEntries = [...canonicalPlanEntries].sort(
				(left, right) => canonicalOriginRank[left.originKind] - canonicalOriginRank[right.originKind],
			);
			const canonicalCandidates = [];
			for (const entry of orderedCanonicalEntries) {
				try {
					const file = await openPlanSourceFile(workspacePath, entry.canonicalAbsolutePath);
					await file.handle.close();
					const candidateId = computeTaskCanonicalPlanCandidateId(card.id, entry);
					canonicalEntryByCandidateId.set(candidateId, entry);
					canonicalCandidates.push({
						candidateId,
						fileName: entry.fileName,
						sourceKind: "file" as const,
						sourceReference: entry.canonicalAbsolutePath,
					});
				} catch {
					// 跳过不可读的规范副本。
				}
			}
			if (canonicalCandidates.length > 0) {
				plan.response = {
					availability: "available",
					candidates: canonicalCandidates,
					notice: null,
				};
			}
		}
		await assertCurrentSource();
		return {
			...plan,
			sessionId,
			assertCurrentSource,
			workspacePath,
			recordedOtherInstanceWorkspacePaths,
			canonicalPlanEntries,
			canonicalEntryByCandidateId,
		};
	};
	return {
		listDirectory: async (scope: WorkspaceScope, input: RuntimeTaskDirectoryRequest) => {
			const { card, directoryBinding } = await readTaskContext(scope, input);
			const root = await resolveTaskCwd({
				cwd: scope.workspacePath,
				taskId: card.id,
				baseRef: card.baseRef,
				worktreeMode: card.worktreeMode,
				ensure: false,
			}).catch((error: unknown) => {
				throw taskDirectoryError(error);
			});
			const result = await listTaskDirectory(root, input.path);
			if ((await readTaskContext(scope, input)).directoryBinding !== directoryBinding)
				throw new TRPCError({ code: "CONFLICT", message: "任务工作目录归属已变化，请刷新后重试。" });
			return result;
		},
		getMainSessionPlan: async (scope: WorkspaceScope, input: RuntimeTaskFileIdentityRequest) =>
			(await readPlan(scope, input)).response,
		openDownload: async (
			scope: WorkspaceScope,
			input: RuntimeTaskFileDownloadRequest,
		): Promise<TaskFileDownloadContents> => {
			if (input.source === "task_file") {
				const { card, directoryBinding } = await readTaskContext(scope, input);
				const root = await resolveTaskCwd({
					cwd: scope.workspacePath,
					taskId: card.id,
					baseRef: card.baseRef,
					worktreeMode: card.worktreeMode,
					ensure: false,
				}).catch((error: unknown) => {
					throw taskDirectoryError(error);
				});
				const file = await openTaskRegularFile(root, input.path ?? "");
				try {
					if ((await readTaskContext(scope, input)).directoryBinding !== directoryBinding)
						throw new TRPCError({ code: "CONFLICT", message: "任务工作目录归属已变化，请刷新后重试。" });
					return file;
				} catch (error) {
					await file.handle.close();
					throw error;
				}
			}
			const plan = await readPlan(scope, input);
			const candidate = plan.response.candidates.find((entry) => entry.candidateId === input.candidateId);
			if (!candidate)
				throw new TRPCError({ code: "CONFLICT", message: "Plan 来源已变化或暂不可读，请刷新 Plan 后重试。" });
			if (!plan.version) {
				const canonicalEntry = plan.canonicalEntryByCandidateId.get(candidate.candidateId);
				if (!canonicalEntry)
					throw new TRPCError({ code: "CONFLICT", message: "Plan 来源已变化或暂不可读，请刷新 Plan 后重试。" });
				const file = await openPlanSourceFile(plan.workspacePath, canonicalEntry.canonicalAbsolutePath);
				let deliverFile = false;
				try {
					await plan.assertCurrentSource();
					deliverFile = true;
					return file;
				} finally {
					if (!deliverFile) await file.handle.close();
				}
			}
			if (candidate.sourceKind === "markdown" && plan.version.markdown)
				return { markdown: plan.version.markdown, fileName: `${input.taskId}-main-session-plan.md` };
			let opened: { file: OpenedTaskFileDownload; resolvedPath: string };
			try {
				opened = await openPlanSourceFileWithCrossInstanceFallback({
					workspacePath: plan.workspacePath,
					sourceReference: candidate.sourceReference,
					recordedOtherInstanceWorkspacePaths: plan.recordedOtherInstanceWorkspacePaths,
					canonicalPlanEntries: plan.canonicalPlanEntries,
					expectedMarkdown: plan.version.markdown,
				});
			} catch (error) {
				if (plan.version.markdown) {
					return { markdown: plan.version.markdown, fileName: `${input.taskId}-main-session-plan.md` };
				}
				throw error;
			}
			const { file } = opened;
			let deliverFile = false;
			try {
				await plan.assertCurrentSource();
				if (await planFileAgreesWithMarkdown(file, plan.version.markdown)) {
					deliverFile = true;
					return file;
				}
				if (!plan.version.markdown)
					throw new TRPCError({ code: "CONFLICT", message: "文件在读取时发生变化，请重试。" });
				return { markdown: plan.version.markdown, fileName: `${input.taskId}-main-session-plan.md` };
			} finally {
				if (!deliverFile) await file.handle.close();
			}
		},
	};
}
