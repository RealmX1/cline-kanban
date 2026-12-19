import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { isTaskCardShelved } from "../core/task-shelving-state";
import {
	getWorkspacesRootPath,
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	loadWorkspaceContextById,
} from "../state/workspace-state";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import { resolveGitCommonDirectory } from "../validation-cache/shared-validation-receipt-store";
import {
	readPersistedProvenanceSnapshotStrict,
	type TaskOwnershipExecutionContext,
	triageAndAttributeMainlineFailure,
} from "./mainline-failure-triage-and-attribution";
import {
	type MainlineTrainStageExecutor,
	type RunMainlineTestTrainResult,
	runMainlineTestTrain,
} from "./mainline-test-train-runner";
import { assessTrainFailure } from "./train-failure-assessment";

export type CanonicalWorkspaceResolution =
	| { status: "found"; workspace: { workspaceId: string; repoPath: string; statePath: string } }
	| { status: "not_registered" }
	| { status: "error"; errorMessage: string };

export interface AutoTriageSummary {
	reportPath: string;
	remediationAction: string;
	remediationReason: string;
}

export interface RunMainlineTestTrainWithAutoTriageOptions {
	repositoryPath: string;
	baseRef: string;
	/** 精确验证 baseRef 链上的某个提交；缺省验证 baseRef 最新提交。 */
	targetCommitRef?: string;
	deploymentCandidateCheckoutPath?: string;
	workspaceId?: string | null;
	autoTriage?: boolean;
	retryTarget?: string;
	resourcePriority?: "normal" | "train_recovery";
	onLockAcquiredTargetResolved?: (context: {
		runId: string;
		targetCommitSha: string;
		targetTreeOid: string;
		rootEnvironmentKeySha256: string;
		webEnvironmentKeySha256: string;
	}) => Promise<{ proceed?: boolean } | undefined> | { proceed?: boolean } | undefined;
	stateRootDirectory?: string;
	receiptStoreRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	stageExecutor?: MainlineTrainStageExecutor;
}

export interface RunMainlineTestTrainWithAutoTriageOutput {
	result: RunMainlineTestTrainResult;
	triage: AutoTriageSummary | null;
}

export function readLocalPersistentKanbanInstanceId(env: NodeJS.ProcessEnv = process.env): string | null {
	const home = env.HOME?.trim() || homedir();
	const identityPath = join(
		resolve(home),
		".cline",
		"kanban",
		"peer-kanban-instance-access",
		"persistent-kanban-instance-identity.json",
	);
	if (!existsSync(identityPath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(identityPath, "utf8")) as {
			identity?: { persistentKanbanInstanceId?: string };
		};
		const id = parsed?.identity?.persistentKanbanInstanceId;
		return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
	} catch {
		return null;
	}
}

export async function resolveCanonicalKanbanWorkspace(
	repoRoot: string,
	gitCommonDirectory: string,
	explicitWorkspaceId: string | null,
): Promise<CanonicalWorkspaceResolution> {
	try {
		// 先核验工作区索引文件（若存在）：防止正文为 `null` 或非对象时被底层宽松读取折成“未注册项目”从而绕过 fail-closed
		const indexPath = join(getWorkspacesRootPath(), "index.json");
		if (existsSync(indexPath)) {
			const parsedIndex = JSON.parse(readFileSync(indexPath, "utf8")) as unknown;
			if (!parsedIndex || typeof parsedIndex !== "object" || Array.isArray(parsedIndex)) {
				return {
					status: "error",
					errorMessage: `工作区索引文件 ${indexPath} 正文为 null 或结构损坏`,
				};
			}
		}

		if (explicitWorkspaceId) {
			const ctx = await loadWorkspaceContextById(explicitWorkspaceId);
			return ctx
				? {
						status: "found",
						workspace: { workspaceId: ctx.workspaceId, repoPath: ctx.repoPath, statePath: ctx.statePath },
					}
				: { status: "error", errorMessage: `无法读取或定位显式指定的工作区 ${explicitWorkspaceId}` };
		}
		const canonicalRepoPath = basename(gitCommonDirectory) === ".git" ? dirname(gitCommonDirectory) : repoRoot;
		const ctx = await loadWorkspaceContext(canonicalRepoPath, { autoCreateIfMissing: false });
		return {
			status: "found",
			workspace: { workspaceId: ctx.workspaceId, repoPath: ctx.repoPath, statePath: ctx.statePath },
		};
	} catch (error) {
		if (error instanceof Error && /is not added to Kanban yet\.$/u.test(error.message)) {
			return { status: "not_registered" };
		}
		return { status: "error", errorMessage: error instanceof Error ? error.message : String(error) };
	}
}

export function createReadOnlyLocalTaskContextResolver(workspaceResolution: CanonicalWorkspaceResolution) {
	const operationStore = createTaskConversationSessionOperationStore();
	return async (taskId: string): Promise<TaskOwnershipExecutionContext | null> => {
		if (workspaceResolution.status === "error") {
			// 工作区索引读取异常时必须 fail-closed，绝不降级成“无本机活跃卡”而绕过 Stop 进入自动处置
			return {
				taskId,
				columnId: "unknown",
				hasExplicitUserStop: false,
				stopCheckUnavailable: true,
			};
		}
		if (workspaceResolution.status !== "found") return null;
		const workspace = workspaceResolution.workspace;
		try {
			const board = await loadWorkspaceBoardById(workspace.workspaceId);
			if (!board) return null;

			let matchedCard: (typeof board.columns)[number]["cards"][number] | null = null;
			let matchedColumnId: string | null = null;
			for (const column of board.columns) {
				for (const card of column.cards) {
					if (card.id === taskId) {
						matchedCard = card;
						matchedColumnId = column.id;
						break;
					}
				}
				if (matchedCard) break;
			}
			if (!matchedCard || !matchedColumnId) return null;

			// 与运行时 task-card-action-api.ts 同口径：仅以权威 explicitlyStoppedSessionIds
			// 同时核验 card.id 与当前主会话 ID；读取失败时标记 stopCheckUnavailable=true 触发 fail-closed 上报。
			const scope = { workspaceId: workspace.workspaceId, workspacePath: workspace.repoPath };
			const mainSessionId = resolveMainTaskConversationSessionId(matchedCard);
			try {
				const operationRecord = await operationStore.read(scope);
				const stoppedSessionIds = new Set(operationRecord.explicitlyStoppedSessionIds);
				const hasExplicitUserStop = [matchedCard.id, mainSessionId].some((id) => stoppedSessionIds.has(id));
				return {
					taskId,
					columnId: matchedColumnId,
					isShelved: isTaskCardShelved(matchedCard),
					hasExplicitUserStop,
					taskPeerInstanceOwnershipTransfer: matchedCard.taskPeerInstanceOwnershipTransfer,
				};
			} catch {
				return {
					taskId,
					columnId: matchedColumnId,
					isShelved: isTaskCardShelved(matchedCard),
					hasExplicitUserStop: false,
					stopCheckUnavailable: true,
					taskPeerInstanceOwnershipTransfer: matchedCard.taskPeerInstanceOwnershipTransfer,
				};
			}
		} catch {
			return {
				taskId,
				columnId: "unknown",
				hasExplicitUserStop: false,
				stopCheckUnavailable: true,
			};
		}
	};
}

/**
 * 供 scripts/run-mainline-test-train.ts 与防抖触发器共用的列车执行入口：
 * 完整保留工作区解析、fail-closed Stop 核验与 onFailureInsideLock（2/2 排抖 + 多源归因 + 选项 A）。
 */
export async function runMainlineTestTrainWithAutoTriage(
	options: RunMainlineTestTrainWithAutoTriageOptions,
): Promise<RunMainlineTestTrainWithAutoTriageOutput> {
	const env = options.env ?? process.env;
	const repoRoot = resolve(options.repositoryPath);
	const gitCommonDirectory = resolveGitCommonDirectory(repoRoot, env);
	const workspaceResolution = await resolveCanonicalKanbanWorkspace(
		repoRoot,
		gitCommonDirectory,
		options.workspaceId ?? null,
	);
	const workspace = workspaceResolution.status === "found" ? workspaceResolution.workspace : null;
	const currentInstanceId = readLocalPersistentKanbanInstanceId(env);
	const provenanceResult = workspace
		? await readPersistedProvenanceSnapshotStrict(
				join(workspace.statePath, "task-commit-integration-provenance.json"),
			)
		: { status: "missing" as const };
	const provenance = provenanceResult.status === "loaded" ? provenanceResult.provenance : null;
	const workspaceStateUnavailableReason =
		workspaceResolution.status === "error"
			? workspaceResolution.errorMessage
			: provenanceResult.status === "corrupted"
				? provenanceResult.errorMessage
				: null;

	const autoTriage = options.autoTriage ?? true;
	let triageOutput: AutoTriageSummary | null = null;

	const result = await runMainlineTestTrain({
		repositoryPath: repoRoot,
		baseRef: options.baseRef,
		targetCommitRef: options.targetCommitRef,
		deploymentCandidateCheckoutPath: options.deploymentCandidateCheckoutPath,
		resourcePriority: options.resourcePriority,
		retryTarget: options.retryTarget,
		onLockAcquiredTargetResolved: options.onLockAcquiredTargetResolved,
		stateRootDirectory: options.stateRootDirectory,
		receiptStoreRootDirectory: options.receiptStoreRootDirectory,
		env,
		stageExecutor: options.stageExecutor,
		onFailureInsideLock: autoTriage
			? async ({ runRecord, isolatedWorktreePath }) => {
					const triageResult = await triageAndAttributeMainlineFailure({
						repositoryPath: repoRoot,
						isolatedWorktreePath,
						runRecord,
						provenance,
						resolveLocalTaskContext: createReadOnlyLocalTaskContextResolver(workspaceResolution),
						currentInstanceId,
						currentWorkspaceId: workspace?.workspaceId ?? null,
						workspaceStateUnavailableReason,
						stateRootDirectory: options.stateRootDirectory,
						env,
					});
					triageOutput = {
						reportPath: triageResult.reportPath,
						remediationAction: triageResult.report.remediationAction,
						remediationReason: triageResult.report.remediationReason,
					};
					return triageResult.reportPath;
				}
			: undefined,
	});

	if (autoTriage && result.outcome === "failed" && !result.superseded && !options.stageExecutor) {
		await assessTrainFailure({
			repositoryPath: repoRoot,
			runRecord: result.runRecord,
			env,
			stateRootDirectory: options.stateRootDirectory,
			completeCoverage: result.completeCoverage,
			webEnvironmentKeySha256: result.webEnvironmentKeySha256,
		}).catch(() => null);
	}
	return {
		result,
		triage: triageOutput,
	};
}
