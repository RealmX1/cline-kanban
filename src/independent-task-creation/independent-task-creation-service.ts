import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import { loadRuntimeConfig } from "../config/runtime-config";
import { CLINE_AGENT_RETIRED_EXECUTION_ERROR } from "../core/agent-catalog";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolveCreationStartupSettings } from "../core/creation-startup-settings";
import { createGitProcessEnv } from "../core/git-process-env";
import {
	type IndependentTaskCreationDraftEdit,
	independentTaskCreationDraftSchema,
} from "../core/independent-task-creation-contract";
import type { WebUiBoardMutationInitiator } from "../core/kanban-web-ui-page-load-request-origin-nonce";
import { resolveSessionFacets } from "../core/session-activity";
import { addTaskToColumn } from "../core/task-board-mutations";
import { isExplicitFreshTaskConversationSessionContext } from "../core/task-conversation-session-context-source";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { resolveTaskTitle } from "../core/task-title";
import { publicMainRef } from "../cross-device-sync/public-first";
import type { KanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-lookups-backed-by-workspace-state-files";
import { auxiliaryAiSystemPromptDefaults } from "../model-provider-access/auxiliary-ai-system-prompts";
import { requestTaskAssistanceJsonObject } from "../model-provider-access/task-assistance-model-provider-routing";
import { allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable } from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	loadPersistedWorkspaceStateById,
	loadWorkspaceBoardById,
	mutateWorkspaceState,
} from "../state/workspace-state";
import {
	reconcileAutomaticTaskNameBackfills,
	requestAutomaticTaskNameBackfill,
} from "../task-name-suggestion/automatic-task-name-backfill";
import { readStaticallyKnownCreationAgentDefaultModelId } from "../terminal/creation-agent-default-model";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import { getGitStdout, runGit } from "../workspace/git-utils";
import {
	captureIndependentTaskSourceContext,
	independentTaskSourceTranscriptStillMatchesSnapshot,
} from "./capture-source-context";
import {
	projectIndependentTaskContextBeforeSideSession,
	renderIndependentTaskCreationContextSegment,
	renderIndependentTaskCreationGenerationContext,
} from "./conversation-context";
import {
	generatedIndependentTaskDefinitionSchema,
	generateIndependentTaskDraftWithSourceAgentFork,
	sourceAgentDraftGenerationUnavailableReason,
} from "./generate-draft-with-source-agent-fork";
import { captureSourceGitWorkingState } from "./git-working-state-snapshot";
import { freezeIndependentTaskConversationSeed } from "./native-conversation-seed";
import {
	findLatestIndependentTaskCreationDraft,
	independentTaskCreationArtifactDirectory,
	type PersistedIndependentTaskCreationDraft,
	readIndependentTaskCreationDraft,
	withIndependentTaskCreationDraftLock,
	writeIndependentTaskCreationDraft,
} from "./persisted-creation-draft";

const generatedTaskDefinitionSchema = generatedIndependentTaskDefinitionSchema;
type GeneratedTaskDefinition = z.infer<typeof generatedTaskDefinitionSchema>;
type GenerationResult =
	| { status: "completed"; parsedJsonObject: GeneratedTaskDefinition }
	| { status: "unavailable"; unavailableReason: string; unavailableDetail?: string };

interface IndependentTaskCreationServiceDependencies {
	findSession?: (workspaceId: string, sessionId: string) => RuntimeTaskSessionSummary | null;
	listSessions?: (workspaceId: string) => RuntimeTaskSessionSummary[];
	broadcastState?: (workspaceId: string, workspacePath: string) => Promise<void> | void;
	requestGeneration?: (input: { context: string; modelProviderId?: string }) => Promise<GenerationResult>;
	captureContext?: typeof captureIndependentTaskSourceContext;
	freezeConversation?: typeof freezeIndependentTaskConversationSeed;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
const noActorEvidence: KanbanRequestOriginActorEvidence = {
	decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
};

export function createIndependentTaskCreationService(deps: IndependentTaskCreationServiceDependencies = {}) {
	const generating = new Set<string>();
	const withRecord = async <T>(
		scope: RuntimeTrpcWorkspaceScope,
		requestId: string,
		operation: (record: PersistedIndependentTaskCreationDraft) => Promise<T>,
	) =>
		await withIndependentTaskCreationDraftLock(scope.workspaceId, requestId, async () => {
			const record = await readIndependentTaskCreationDraft(scope.workspaceId, requestId);
			if (!record) throw new TRPCError({ code: "NOT_FOUND", message: "未找到分出任务草稿，请重新打开入口。" });
			return await operation(record);
		});

	return {
		read: async (scope: RuntimeTrpcWorkspaceScope, input: { requestId: string }) =>
			await withRecord(scope, input.requestId, async (record) => {
				let changed = false;
				if (record.draft.status === "generating" && !generating.has(`${scope.workspaceId}:${input.requestId}`)) {
					record.draft.status = "ready";
					record.generationAttemptId = null;
					record.draft.errorMessage =
						"上次生成在运行时退出前未完成，未自动重试付费请求。可手动填写或点击更新草稿。";
					changed = true;
				}
				if (
					record.draft.status === "ready" &&
					record.draft.forkUnavailableReason &&
					record.draft.contextInheritance === "fork_source_conversation"
				) {
					record.draft.contextInheritance = "fresh_conversation";
					changed = true;
				}
				if (changed) {
					record.draft.revision++;
					await writeIndependentTaskCreationDraft(scope.workspaceId, record);
				}
				return record.draft;
			}),
		latestDraft: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: { sourceTaskId: string; sourceTaskConversationSessionId: string },
		) => (await findLatestIndependentTaskCreationDraft(scope.workspaceId, input))?.draft ?? null,
		prepare: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: { requestId: string; sourceTaskId: string; sourceTaskConversationSessionId: string },
		) =>
			await withIndependentTaskCreationDraftLock(scope.workspaceId, input.requestId, async () => {
				let record = await readIndependentTaskCreationDraft(scope.workspaceId, input.requestId);
				if (
					record &&
					(record.draft.sourceTaskId !== input.sourceTaskId ||
						record.draft.sourceTaskConversationSessionId !== input.sourceTaskConversationSessionId)
				) {
					throw new TRPCError({ code: "CONFLICT", message: "请求 ID 已用于另一来源会话。" });
				}
				if (record && record.draft.status !== "waiting_for_source_turn") {
					if (
						record.draft.status === "ready" &&
						record.draft.forkUnavailableReason &&
						record.draft.contextInheritance === "fork_source_conversation"
					) {
						record.draft.contextInheritance = "fresh_conversation";
						record.draft.revision++;
						await writeIndependentTaskCreationDraft(scope.workspaceId, record);
					}
					return record.draft;
				}
				const state = await loadPersistedWorkspaceStateById(scope.workspaceId);
				const card = state.board.columns
					.flatMap((column) => column.cards)
					.find((candidate) => candidate.id === input.sourceTaskId);
				const source =
					deps.findSession?.(scope.workspaceId, input.sourceTaskConversationSessionId) ??
					state.sessions[input.sourceTaskConversationSessionId];
				if (
					!card ||
					!source ||
					source.taskConversationSessionMetadata?.taskConversationSessionRoleAtCreation === "main" ||
					source.taskConversationSessionMetadata?.taskConversationSessionHasHeldMainResponsibility ||
					source.taskConversationSessionMetadata?.workspaceTaskId !== card.id ||
					!["by_the_way", "task_collaborator"].includes(
						source.taskConversationSessionMetadata.taskConversationSessionRole,
					)
				) {
					throw new TRPCError({ code: "BAD_REQUEST", message: "请选择此任务的 By the way 或协作会话。" });
				}
				const busy = deps.findSession?.(scope.workspaceId, source.taskId);
				record ??= {
					draft: independentTaskCreationDraftSchema.parse({
						...input,
						revision: 0,
						status: "waiting_for_source_turn",
						userTaskDescription: "",
						suggestedTaskDescription: "",
						title: "",
						initialPrompt: "",
						titleWasEditedByUser: false,
						initialPromptWasEditedByUser: false,
						contextInheritance: "fork_source_conversation",
						worktreeSource: "local_main_immediately",
						generatedFromDescription: null,
						contextCapturedAt: null,
						contextWarnings: [],
						forkUnavailableReason: null,
						sourceGitStatus: "",
						sourceCommitsNotInLocalMain: null,
						errorMessage: null,
						createdTaskId: null,
					}),
					sourceSummary: source,
					sourceTaskIncarnationCreatedAtEpochMs: card.createdAt,
					contextBeforeSideSession: "",
					contextAfterSideSession: "",
					nativeConversationSeed: null,
					reservedTaskId: null,
					generationAttemptId: null,
					initialStartAttempted: false,
					deferredSourceLandingAuthorized: false,
				};
				const requestedSource = record.sourceSummary;
				if (
					requestedSource &&
					resolveSessionFacets(requestedSource).turnOwner === "agent" &&
					requestedSource.agentResponseGenerationTurnSequence !== undefined &&
					source.agentResponseGenerationTurnSequence !== requestedSource.agentResponseGenerationTurnSequence
				) {
					record.draft.status = "ready";
					record.draft.errorMessage = "等待期间来源已进入后续回合，未把后续聊天混入原时点。请重新固定当前来源。";
					record.draft.contextWarnings = [record.draft.errorMessage];
					record.draft.forkUnavailableReason = record.draft.errorMessage;
					record.draft.contextInheritance = "fresh_conversation";
					record.draft.revision++;
					await writeIndependentTaskCreationDraft(scope.workspaceId, record);
					return record.draft;
				}
				if (busy && resolveSessionFacets(busy).turnOwner === "agent") {
					await writeIndependentTaskCreationDraft(scope.workspaceId, record);
					return record.draft;
				}
				if (
					requestedSource &&
					resolveSessionFacets(requestedSource).turnOwner === "agent" &&
					requestedSource.agentResponseGenerationTurnSequence === undefined
				) {
					record.draft.status = "ready";
					record.draft.errorMessage =
						"来源 Agent 未提供可持久化的回合序号，无法证明等待的是原来这一轮。请在回答结束后重新固定当前来源。";
					record.draft.contextWarnings = [record.draft.errorMessage];
					record.draft.forkUnavailableReason = record.draft.errorMessage;
					record.draft.contextInheritance = "fresh_conversation";
					record.draft.revision++;
					await writeIndependentTaskCreationDraft(scope.workspaceId, record);
					return record.draft;
				}
				const artifactDirectory = independentTaskCreationArtifactDirectory(scope.workspaceId, input.requestId);
				const sourceMetadata = source.taskConversationSessionMetadata;
				const originId = isExplicitFreshTaskConversationSessionContext(sourceMetadata)
					? null
					: (sourceMetadata.contextSourceTaskConversationSessionId ??
						sourceMetadata.creatorTaskConversationSessionId ??
						sourceMetadata.sideSessionOriginMainSessionId ??
						sourceMetadata.parentTaskConversationSessionId ??
						resolveMainTaskConversationSessionId(card));
				const parent = originId
					? (deps.findSession?.(scope.workspaceId, originId) ?? state.sessions[originId] ?? null)
					: null;
				let sourceContextSnapshotWasCaptured = false;
				try {
					const context = await (deps.captureContext ?? captureIndependentTaskSourceContext)({
						scope: { workspaceId: scope.workspaceId, taskId: card.id, taskCreatedAt: card.createdAt },
						source,
						parent,
						artifactDirectory,
					});
					record.contextBeforeSideSession = renderIndependentTaskCreationContextSegment(
						projectIndependentTaskContextBeforeSideSession(context.before),
					);
					record.contextAfterSideSession = renderIndependentTaskCreationContextSegment(context.after);
					record.draft.contextWarnings = context.warnings;
					sourceContextSnapshotWasCaptured = true;
				} catch (error) {
					record.draft.contextWarnings = [errorMessage(error)];
				}
				try {
					const frozen = await (deps.freezeConversation ?? freezeIndependentTaskConversationSeed)(source);
					record.nativeConversationSeed = frozen.seed;
					record.draft.forkUnavailableReason = frozen.unavailableReason;
				} catch (error) {
					record.draft.forkUnavailableReason = errorMessage(error);
				}
				if (
					sourceContextSnapshotWasCaptured &&
					!deps.captureContext &&
					!(await independentTaskSourceTranscriptStillMatchesSnapshot(source, artifactDirectory))
				) {
					record.nativeConversationSeed = null;
					record.draft.forkUnavailableReason =
						"固定过程中来源历史发生变化，完整继承已禁用；已整理材料仍保留原先快照。可关闭后重新分出以取得新时点。";
				}
				record.draft.sourceAgentGenerationUnavailableReason = sourceAgentDraftGenerationUnavailableReason(record);
				if (source.workspacePath) {
					const [status, ahead] = await Promise.all([
						runGit(source.workspacePath, ["status", "--porcelain=v1"], {
							env: createGitProcessEnv({ GIT_OPTIONAL_LOCKS: "0" }),
						}),
						runGit(source.workspacePath, ["rev-list", "--count", "main..HEAD"]),
					]);
					record.draft.sourceGitStatus = status.ok ? status.stdout : "Git 状态不可用";
					record.draft.sourceCommitsNotInLocalMain = ahead.ok ? Number(ahead.stdout) : null;
				}
				record.sourceSummary = source;
				record.draft.contextCapturedAt = Date.now();
				const latestSource = deps.findSession?.(scope.workspaceId, source.taskId);
				if (
					latestSource &&
					(latestSource.agentResponseGenerationTurnSequence !== source.agentResponseGenerationTurnSequence ||
						latestSource.agentNativeConversationSessionIdentity?.nativeSessionId !==
							source.agentNativeConversationSessionIdentity?.nativeSessionId)
				) {
					record.nativeConversationSeed = null;
					record.draft.contextCapturedAt = null;
					record.draft.errorMessage = "固定期间来源又开始了新回合或更换了原生身份，请重新固定当前来源。";
					record.draft.contextWarnings.push(record.draft.errorMessage);
					record.draft.forkUnavailableReason = record.draft.errorMessage;
				}
				if (record.draft.forkUnavailableReason && record.draft.contextInheritance === "fork_source_conversation") {
					record.draft.contextInheritance = "fresh_conversation";
				}
				record.draft.status = "ready";
				record.draft.revision++;
				await writeIndependentTaskCreationDraft(scope.workspaceId, record);
				return record.draft;
			}),

		saveDraft: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: IndependentTaskCreationDraftEdit,
			evidence: KanbanRequestOriginActorEvidence = noActorEvidence,
		) =>
			await withRecord(scope, input.requestId, async (record) => {
				if (["creating", "created"].includes(record.draft.status)) return record.draft;
				if (record.draft.revision !== input.expectedRevision)
					throw new TRPCError({ code: "CONFLICT", message: "草稿版本已更新，请重新读取后修改。" });
				const { expectedRevision: _expectedRevision, userTaskDescriptionWasEditedByUser, ...fields } = input;
				if (input.userTaskDescription !== record.draft.userTaskDescription) {
					record.userTaskDescriptionFromForm =
						userTaskDescriptionWasEditedByUser &&
						evidence.webUiPageLoadRequestOriginNonceVerificationStatus === "verified" &&
						evidence.decodedCliActorClaimsRequestHeader.cliActorClaimsRequestHeaderStatus === "absent" &&
						!evidence.peerKanbanInstanceRequestOrigin &&
						input.userTaskDescription.trim() &&
						Buffer.byteLength(input.userTaskDescription) <= 64 * 1024
							? input.userTaskDescription
							: undefined;
				}
				record.draft = {
					...record.draft,
					...fields,
					// 编辑请求是完整快照；JSON 省略的可选字段表示恢复默认值。
					modelProviderId: input.modelProviderId,
					agentId: input.agentId,
					terminalAgentModelOverrideSettings: input.terminalAgentModelOverrideSettings,
					codexReasoningEffortOverride:
						input.codexReasoningEffortOverride === null
							? null
							: input.codexReasoningEffortOverride?.trim() || undefined,
					startInPlanMode: input.startInPlanMode,
					taskAgentPermissionMode: input.taskAgentPermissionMode,
					errorMessage: null,
					revision: record.draft.revision + 1,
					status: record.draft.status === "waiting_for_source_turn" ? "waiting_for_source_turn" : "ready",
				};
				record.generationAttemptId = null;
				await writeIndependentTaskCreationDraft(scope.workspaceId, record);
				return record.draft;
			}),

		generate: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: { requestId: string; allowIncompleteContext?: boolean },
		) => {
			const key = `${scope.workspaceId}:${input.requestId}`;
			const prepared = await withRecord(scope, input.requestId, async (record) => {
				if (
					record.draft.contextCapturedAt === null ||
					["created", "creating", "waiting_for_source_turn"].includes(record.draft.status)
				)
					return { record, attemptId: null };
				if (generating.has(key)) return { record, attemptId: null };
				if (record.draft.contextWarnings.length && !input.allowIncompleteContext) {
					record.draft.errorMessage = "来源历史存在上述缺口；请核对后明确选择根据现有材料生成，或手动填写。";
					await writeIndependentTaskCreationDraft(scope.workspaceId, record);
					return { record, attemptId: null };
				}
				record.generationAttemptId = randomUUID();
				record.draft.status = "generating";
				record.draft.errorMessage = null;
				record.draft.revision++;
				await writeIndependentTaskCreationDraft(scope.workspaceId, record);
				generating.add(key);
				return { record, attemptId: record.generationAttemptId };
			});
			if (!prepared.attemptId) return prepared.record.draft;
			const description = prepared.record.draft.userTaskDescription;
			let result: GenerationResult;
			try {
				const request = {
					context: renderIndependentTaskCreationGenerationContext({
						contextBeforeSideSession: prepared.record.contextBeforeSideSession,
						contextAfterSideSession: prepared.record.contextAfterSideSession,
						userTaskDescription: description,
						contextWarnings: prepared.record.draft.contextWarnings,
					}),
					modelProviderId: prepared.record.draft.modelProviderId,
				};
				// 不截断材料。超限由用户决定改用其他 provider 或手动编辑。
				if (Buffer.byteLength(request.context, "utf8") > 1_500_000)
					throw new Error(
						"来源正文超过自动生成的 1.5 MB 上限，材料已完整保存。请手动填写或缩小本次讨论范围后重新分出。",
					);
				result =
					prepared.record.draft.generationSource === "source_agent_fork"
						? await generateIndependentTaskDraftWithSourceAgentFork({
								workspaceId: scope.workspaceId,
								record: prepared.record,
								artifactDirectory: independentTaskCreationArtifactDirectory(scope.workspaceId, input.requestId),
								prompt: `${auxiliaryAiSystemPromptDefaults.independent_task_creation_draft_generation}\n\n${request.context}`,
							})
						: deps.requestGeneration
							? await deps.requestGeneration(request)
							: await requestTaskAssistanceJsonObject(
									{
										modelUsagePurpose: "independent_task_creation_draft_generation",
										operationId: prepared.attemptId,
										stage: "independent_task_draft",
										systemPrompt: auxiliaryAiSystemPromptDefaults.independent_task_creation_draft_generation,
										userPrompt: request.context,
										modelProviderId: request.modelProviderId,
										requestTimeoutMs: 60_000,
									},
									generatedTaskDefinitionSchema,
								);
			} catch (error) {
				result = {
					status: "unavailable",
					unavailableReason: "request_failed",
					unavailableDetail: errorMessage(error),
				};
			}
			try {
				return await withRecord(scope, input.requestId, async (record) => {
					if (
						record.generationAttemptId !== prepared.attemptId ||
						record.draft.revision !== prepared.record.draft.revision
					)
						return record.draft;
					record.draft.status = "ready";
					record.generationAttemptId = null;
					if (result.status === "completed") {
						const generated = generatedTaskDefinitionSchema.parse(result.parsedJsonObject);
						record.draft.suggestedTaskDescription = generated.suggestedTaskDescription;
						if (!description.trim()) record.draft.userTaskDescription = generated.suggestedTaskDescription;
						if (!record.draft.titleWasEditedByUser) record.draft.title = generated.title;
						if (!record.draft.initialPromptWasEditedByUser) record.draft.initialPrompt = generated.initialPrompt;
						record.draft.generatedFromDescription = record.draft.userTaskDescription;
					} else
						record.draft.errorMessage =
							result.unavailableDetail ??
							"模型生成不可用，请检查 AI 与播报中的用途配置、切换 Provider 或手动填写。";
					record.draft.revision++;
					await writeIndependentTaskCreationDraft(scope.workspaceId, record);
					return record.draft;
				});
			} finally {
				generating.delete(key);
			}
		},

		create: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: { requestId: string; boardMutationInitiatorOfNewBacklogTaskCard?: WebUiBoardMutationInitiator },
			execution: Pick<RuntimeTrpcContext, "taskCardActionApi">,
			evidence: KanbanRequestOriginActorEvidence = noActorEvidence,
		) =>
			await withRecord(scope, input.requestId, async (record) => {
				if (record.draft.status === "created") return record.draft;
				if (record.draft.status === "generating") {
					throw new TRPCError({
						code: "PRECONDITION_FAILED",
						message: "草稿正在生成中，请等待生成完成后再创建独立任务。",
					});
				}
				if (
					evidence.decodedCliActorClaimsRequestHeader.cliActorClaimsRequestHeaderStatus === "present" &&
					typeof record.draft.startInPlanMode !== "boolean"
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "AI CLI 创建独立任务时必须显式提供 --start-in-plan-mode true 或 false；未创建任何对象。",
					});
				}
				const trimmedPrompt = record.draft.initialPrompt.trim();
				if (record.draft.contextInheritance === "fresh_conversation" && !trimmedPrompt)
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: record.draft.forkUnavailableReason
							? `完整继承不可用（${record.draft.forkUnavailableReason}），已回落全新上下文；全新上下文模式下 Initial Prompt 必填，可自动生成或手动填写。`
							: "全新上下文模式下 Initial Prompt 必填，可自动生成或手动填写。",
					});
				if (
					!record.sourceSummary ||
					record.draft.contextCapturedAt === null ||
					record.draft.status === "waiting_for_source_turn"
				)
					throw new TRPCError({
						code: "PRECONDITION_FAILED",
						message: "来源会话尚未完成固定，请等当前回答结束。",
					});
				if (record.draft.contextInheritance === "fork_source_conversation" && !record.nativeConversationSeed)
					throw new TRPCError({
						code: "PRECONDITION_FAILED",
						message: record.draft.forkUnavailableReason ?? "完整继承不可用，请选择全新上下文。",
					});
				if (
					trimmedPrompt &&
					!record.draft.initialPromptWasEditedByUser &&
					record.draft.generatedFromDescription !== record.draft.userTaskDescription
				)
					throw new TRPCError({
						code: "PRECONDITION_FAILED",
						message: "分出说明已变化，请先更新 Initial Prompt。",
					});
				const source = record.sourceSummary;
				const artifactDirectory = independentTaskCreationArtifactDirectory(scope.workspaceId, input.requestId);
				if (!record.reservedTaskId) {
					record.reservedTaskId =
						(await allocateTaskIdForNewTaskCardThroughRegisteredCaptureWhenAvailable({
							requestingWorkspaceId: scope.workspaceId,
						})) ?? randomUUID().replaceAll("-", "").slice(0, 5);
					await writeIndependentTaskCreationDraft(scope.workspaceId, record);
				}
				const taskId = record.reservedTaskId;
				const board = await loadWorkspaceBoardById(scope.workspaceId);
				const sourceCard = board.columns
					.flatMap((column) => column.cards)
					.find((card) => card.id === record.draft.sourceTaskId);
				if (!sourceCard || sourceCard.createdAt !== record.sourceTaskIncarnationCreatedAtEpochMs)
					throw new TRPCError({
						code: "CONFLICT",
						message: "原任务身份已变化，填写内容已保留，未创建独立任务。",
					});
				let existing = board.columns.flatMap((column) => column.cards).find((card) => card.id === taskId);
				if (existing && existing.independentTaskCreationProvenance?.creationRequestId !== input.requestId)
					throw new TRPCError({ code: "CONFLICT", message: "预留任务 ID 已由其他请求使用。" });
				let inheritedHead: string | undefined;
				let inheritedDirty: boolean | undefined;
				if (!existing && record.draft.worktreeSource === "copy_source_git_working_state_immediately") {
					if (!source.workspacePath) throw new Error("来源工作目录不可用。");
					const busy = deps
						.listSessions?.(scope.workspaceId)
						.some(
							(session) =>
								(session.taskId === record.draft.sourceTaskId ||
									session.taskConversationSessionMetadata?.workspaceTaskId === record.draft.sourceTaskId) &&
								resolveSessionFacets(session).turnOwner === "agent",
						);
					if (busy)
						throw new TRPCError({
							code: "PRECONDITION_FAILED",
							message: "来源任务仍有会话正在生成，请等写入结束再复制 Git 状态。",
						});
					const capturedGitState = await captureSourceGitWorkingState(
						source.workspacePath,
						join(artifactDirectory, "source-git-working-state"),
					);
					inheritedHead = capturedGitState.headCommit;
					inheritedDirty = capturedGitState.sourceHadUncommittedChanges;
				}
				if (!existing) {
					if (!(await publicMainRef(scope.workspacePath)))
						await getGitStdout(["rev-parse", "--verify", "refs/heads/main^{commit}"], scope.workspacePath);
					const config = await loadRuntimeConfig(scope.workspacePath);
					const sourceAgentId = source.agentId ?? config.selectedAgentId;
					if (
						record.draft.contextInheritance === "fork_source_conversation" &&
						record.draft.agentId &&
						record.draft.agentId !== sourceAgentId
					) {
						throw new TRPCError({
							code: "BAD_REQUEST",
							message: "完整继承来源会话时不能切换其他 Agent；如需更换 Agent 请选择全新上下文。",
						});
					}
					const agentId =
						record.draft.contextInheritance === "fresh_conversation" && record.draft.agentId
							? record.draft.agentId
							: sourceAgentId;
					if (agentId === "cline") {
						throw new TRPCError({
							code: "BAD_REQUEST",
							message: CLINE_AGENT_RETIRED_EXECUTION_ERROR,
						});
					}
					const agentSelectionSource =
						record.draft.contextInheritance === "fresh_conversation" && record.draft.agentId
							? ("explicit_request" as const)
							: source.agentId
								? ("creator_session_agent" as const)
								: ("workspace_config_default" as const);
					const sourceLaunchSettings =
						source.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings;
					const explicitStartInPlanMode = typeof record.draft.startInPlanMode === "boolean";
					const startInPlanMode = explicitStartInPlanMode
						? Boolean(record.draft.startInPlanMode)
						: config.newTaskStartInPlanModeByDefault;
					const taskAgentPermissionMode =
						record.draft.taskAgentPermissionMode ??
						sourceLaunchSettings?.taskAgentPermissionMode ??
						sourceCard.taskAgentPermissionMode;
					const permissionSelectionSource =
						record.draft.taskAgentPermissionMode !== undefined
							? ("explicit_request" as const)
							: taskAgentPermissionMode !== undefined
								? ("workspace_config_default" as const)
								: undefined;
					const explicitModelOverride = record.draft.terminalAgentModelOverrideSettings;
					const candidateModelOverride =
						explicitModelOverride === undefined
							? sourceLaunchSettings?.terminalAgentModelOverrideSettings
							: (explicitModelOverride ?? undefined);
					const terminalAgentModelOverrideSettings =
						candidateModelOverride?.agentId === agentId ? candidateModelOverride : undefined;
					const modelId = terminalAgentModelOverrideSettings?.modelId;
					const defaultModelId = readStaticallyKnownCreationAgentDefaultModelId(agentId);
					const codexReasoningEffortOverride =
						agentId === "codex"
							? record.draft.codexReasoningEffortOverride === undefined
								? sourceLaunchSettings?.codexReasoningEffortOverride
								: record.draft.codexReasoningEffortOverride?.trim() || undefined
							: undefined;
					const explicitTitle = record.draft.title.trim();
					const sourceSessionDisplayName =
						source.taskConversationSessionMetadata?.conversationSessionName?.trim() || "";
					const persistedTaskDescription = record.draft.userTaskDescription.trim().slice(0, 4000) || undefined;
					const immediateTitle =
						explicitTitle ||
						resolveTaskTitle("", trimmedPrompt || persistedTaskDescription || "") ||
						resolveTaskTitle(sourceSessionDisplayName, "") ||
						resolveTaskTitle(sourceCard.title, "") ||
						"独立任务";
					const shouldBackfillAutomaticTaskName =
						!explicitTitle && Boolean(trimmedPrompt || persistedTaskDescription);
					if (!explicitTitle) {
						record.draft.title = immediateTitle;
					}
					const resolvedIntent = await resolveTaskMutationIntentFromKanbanRequestOriginActorEvidence({
						taskMutationIntentKind: "create_independent_task_from_side_conversation",
						kanbanRequestOriginActorEvidence: evidence,
					});
					resolvedIntent.taskCreationRecord = {
						resolvedStartupSettings: {
							...resolveCreationStartupSettings({
								agentId,
								agentSelectionSource,
								startInPlanMode,
								startInPlanModeSelectionSource: explicitStartInPlanMode
									? "explicit_request"
									: "workspace_config_default",
								taskAgentPermissionMode,
								permissionSelectionSource,
								defaultSessionTransport:
									agentId === "omp" ? config.ompAgentSessionTransportForNewTasks : undefined,
								modelId,
								modelSelectionSource: modelId
									? explicitModelOverride?.agentId === agentId
										? "explicit_request"
										: "creator_session_model"
									: defaultModelId === null
										? "unknown"
										: undefined,
								defaultModelId,
							}),
							baseRef: { value: "main", source: "built_in_default" },
							worktreeMode: { value: "branch", source: "built_in_default" },
						},
						...(record.userTaskDescriptionFromForm &&
						record.userTaskDescriptionFromForm === record.draft.userTaskDescription
							? {
									sourceRequest: {
										kind: "independent_task_form_input",
										sourceReference: `independent-task-draft:${input.requestId}#userTaskDescription`,
										text: record.userTaskDescriptionFromForm,
									},
								}
							: {}),
					};
					// 10d58：页面带了发起方标注时按逐卡标注细化行动者（只在 nonce 已校验时生效，CLI 声明头仍然优先）。
					const intent = input.boardMutationInitiatorOfNewBacklogTaskCard
						? {
								...resolvedIntent,
								webUiBoardMutationInitiatorAnnotationsForTaskMutationEventCapture: [
									{
										taskId,
										annotatedBoardMutationKind: "task_card_created_on_board" as const,
										boardMutationInitiator: input.boardMutationInitiatorOfNewBacklogTaskCard,
									},
								],
							}
						: resolvedIntent;
					const mutation = await mutateWorkspaceState(scope.workspacePath, intent, (state) => {
						const created = addTaskToColumn(
							state.board,
							"backlog",
							{
								taskId,
								title: immediateTitle,
								taskDescription: persistedTaskDescription,
								prompt: record.draft.initialPrompt,
								baseRef: "main",
								startInPlanMode,
								taskAgentPermissionMode,
								codexReasoningEffortOverride,
								ompAgentSessionTransportForNewTasks: config.ompAgentSessionTransportForNewTasks,
								workspaceDefaultAgentIdForNewTasks: config.selectedAgentId,
								agentId,
								terminalAgentModelOverrideSettings,
								taskAgentSessionInitialization:
									record.draft.contextInheritance === "fork_source_conversation"
										? (record.nativeConversationSeed ?? undefined)
										: undefined,
							},
							randomUUID,
						);
						created.task.independentTaskCreationProvenance = {
							creationRequestId: input.requestId,
							sourceWorkspaceId: scope.workspaceId,
							sourceTaskId: record.draft.sourceTaskId,
							sourceTaskIncarnationCreatedAtEpochMs: record.sourceTaskIncarnationCreatedAtEpochMs ?? undefined,
							sourceTaskConversationSessionId: source.taskId,
							sourceNativeSessionId: source.agentNativeConversationSessionIdentity?.nativeSessionId ?? null,
							sourceContextCapturedAt: record.draft.contextCapturedAt ?? Date.now(),
							contextInheritance: record.draft.contextInheritance,
							worktreeSource: record.draft.worktreeSource,
							contextArtifactDirectory: artifactDirectory,
							inheritedGitHeadCommit: inheritedHead,
							inheritedGitWorkingStateIncludedUncommittedChanges: inheritedDirty,
						};
						return { board: created.board, value: created.task };
					});
					existing = mutation.value;
					if (shouldBackfillAutomaticTaskName) {
						await requestAutomaticTaskNameBackfill(scope, existing).catch(() => undefined);
						void reconcileAutomaticTaskNameBackfills(deps.broadcastState);
					}
					await deps.broadcastState?.(scope.workspaceId, scope.workspacePath);
				}
				record.draft.createdTaskId = taskId;
				record.draft.status = "creating";
				record.draft.errorMessage = null;
				await writeIndependentTaskCreationDraft(scope.workspaceId, record);
				try {
					if (record.draft.worktreeSource !== "local_main_after_source_task_landed") {
						const state = await loadPersistedWorkspaceStateById(scope.workspaceId);
						// 崩溃后发现已经启动过时只恢复卡片链接，不重投 Initial Prompt。
						const summary = deps.findSession?.(scope.workspaceId, taskId) ?? state.sessions[taskId];
						if (!summary?.startedAt && !record.initialStartAttempted) {
							record.initialStartAttempted = true;
							await writeIndependentTaskCreationDraft(scope.workspaceId, record);
							const result = await execution.taskCardActionApi.startTaskCardAgentSessionMovingItIntoInProgress(
								scope,
								{ taskId },
								evidence,
							);
							if (result.agentSessionStartFailureMessage)
								record.draft.errorMessage = result.agentSessionStartFailureMessage;
						} else if (!summary?.startedAt) {
							record.draft.errorMessage =
								"此前已尝试启动，未自动重投 Initial Prompt。请打开新卡核对后手动启动。";
						}
					}
					record.draft.status = "created";
					record.draft.revision++;
					await writeIndependentTaskCreationDraft(scope.workspaceId, record);
					await deps.broadcastState?.(scope.workspaceId, scope.workspacePath);
					return record.draft;
				} catch (error) {
					record.draft.status = "created";
					record.draft.errorMessage = `新卡已保留，请打开它继续：${errorMessage(error)}`;
					await writeIndependentTaskCreationDraft(scope.workspaceId, record);
					return record.draft;
				}
			}),

		list: async (
			scope: RuntimeTrpcWorkspaceScope,
			input: { sourceTaskId: string; sourceTaskConversationSessionId?: string },
		) => {
			const board = await loadWorkspaceBoardById(scope.workspaceId);
			return {
				tasks: board.columns
					.flatMap((column) => column.cards)
					.flatMap((card) => {
						const source = card.independentTaskCreationProvenance;
						return source?.sourceTaskId === input.sourceTaskId &&
							(!input.sourceTaskConversationSessionId ||
								source.sourceTaskConversationSessionId === input.sourceTaskConversationSessionId)
							? [
									{
										taskId: card.id,
										title: card.title ?? "独立任务",
										sourceTaskConversationSessionId: source.sourceTaskConversationSessionId,
									},
								]
							: [];
					}),
			};
		},
	};
}
export type IndependentTaskCreationService = ReturnType<typeof createIndependentTaskCreationService>;
