import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { alignEpochMsFloorToAntigravitySecondPrecision } from "../agent-session-history/antigravity-native-transcript";
import { resolveRuntimeAgentSessionTransportFromSummary } from "../core/agent-catalog";
import type {
	RuntimeAgentConversationPromptSubmissionAcceptance,
	RuntimeBoardCard,
	RuntimeBoardData,
	RuntimeTaskCardActionStartAgentSessionRequest,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import {
	type BacklogTaskStartReadinessReport,
	type BacklogTaskStartReadinessReview,
	backlogTaskStartReadinessDecisionSchema,
} from "../core/backlog-task-start-readiness-contract";
import { TaskIncarnationIdentityConflictError } from "../core/task-incarnation-identity-conflict-error";
import type { KanbanRequestOriginActorEvidence } from "../inter-work-unit-relation-ledger/kanban-actor-resolution-from-request-origin-evidence";
import { buildBacklogTaskReadinessSystemPrompt } from "../model-provider-access/auxiliary-ai-system-prompts";
import {
	readAuxiliaryAiPurposeConfiguration,
	resolveAuxiliaryAiBinding,
} from "../model-provider-access/kanban-model-provider-settings";
import {
	readAuxiliaryAiPurposeAvailability,
	readTaskAssistancePreferredProviderRecovery,
} from "../model-provider-access/task-assistance-model-provider-routing";
import {
	getTaskEntries,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../state/queued-task-prompt-delivery-store";
import { loadPersistedWorkspaceStateById } from "../state/workspace-state";
import {
	readTaskEditorCreationExplicitStop,
	readTaskEditorCreationExplicitStopAtLaunchBoundary,
} from "../task-editor-creation/task-editor-creation-submission-store";
import type { RuntimeTrpcWorkspaceScope } from "../trpc/app-router";
import {
	doesSubmittedPromptTextMatchInitialLaunchPrompt,
	reconcileBacklogInitialLaunchReceiptForHarness,
} from "./backlog-task-initial-launch-receipt-reconciliation";
import {
	assessBacklogTaskStartReadiness,
	BACKLOG_TASK_START_READINESS_RECENT_TASK_MAXIMUM_AGE_MS,
	waitingForBacklogTaskReadinessEvidence,
} from "./backlog-task-start-readiness-assessment";
import {
	backlogTaskStartReadinessFingerprint,
	collectBacklogTaskStartReadinessEvidence,
	collectRelatedBacklogTaskWorkSummaries,
	fingerprintBacklogTaskStartReadinessInput,
	fingerprintBacklogTaskUnconditionedDirectStartInput,
	fingerprintRelatedBacklogTaskWorkSummaries,
	readBacklogTaskRepositoryState,
	readRestrictedBacklogTaskReadinessEvidence,
	readSharedBacklogProjectRepositoryObservation,
} from "./backlog-task-start-readiness-evidence";

import {
	type BacklogTaskStartReadinessOperation,
	readBacklogTaskStartReadinessOperation,
	writeBacklogTaskStartReadinessOperation,
} from "./backlog-task-start-readiness-operation-store";

export class BacklogTaskStartReadinessRuntimeClosingError extends Error {
	constructor() {
		super("运行时正在关闭，原启动等待后继实例接续。");
	}
}

export function assertBacklogTaskStartNotStoppedAtLaunchBoundary(record: BacklogTaskStartReadinessOperation) {
	for (const workspaceId of [record.workspaceId, ...record.previousWorkspaceIds]) {
		const stoppedAt = readTaskEditorCreationExplicitStopAtLaunchBoundary(
			workspaceId,
			record.taskId,
			record.taskIncarnationCreatedAtEpochMs,
		);
		if (stoppedAt !== null && stoppedAt >= record.acceptedAtEpochMs)
			throw new TRPCError({ code: "PRECONDITION_FAILED", message: "用户已 Stop，原启动意图已撤销。" });
	}
}

const READINESS_MODEL_AVAILABILITY_PROBE_TIMEOUT_MS = 5000;

function normalizeReadinessModelProbeAvailability(status: number): string {
	if (status === 401 || status === 403) return "auth_error";
	if (status === 429) return "rate_limited";
	if (status >= 500) return "server_error";
	return "reachable";
}

let inFlightReadinessModelAvailability: ReturnType<typeof readReadinessModelAvailability> | undefined;
function observeReadinessModelAvailabilityFingerprint() {
	inFlightReadinessModelAvailability ??= readReadinessModelAvailability().finally(() => {
		inFlightReadinessModelAvailability = undefined;
	});
	return inFlightReadinessModelAvailability;
}

async function readReadinessModelAvailability() {
	try {
		const { route, systemPrompt } = await readAuxiliaryAiPurposeConfiguration(
			"backlog_task_start_readiness_assessment",
		);
		const providers = await Promise.all(
			[route.preferred, route.fallback].map(async (binding) => {
				if (!binding) return null;
				const access = await resolveAuxiliaryAiBinding(binding);
				if (!access) return [binding.modelProviderId, "not_configured"];
				const { adapterId, apiKey, baseUrl } = access.credential;
				const headers = new Headers();
				if (adapterId === "anthropic") {
					headers.set("x-api-key", apiKey);
					headers.set("anthropic-version", "2023-06-01");
				} else if (adapterId === "google") {
					headers.set("x-goog-api-key", apiKey);
				} else {
					headers.set("Authorization", `Bearer ${apiKey}`);
				}
				let availability: string;
				try {
					const response = await fetch(`${baseUrl}/models`, {
						method: adapterId === "anthropic" || adapterId === "google" ? "GET" : "HEAD",
						headers,
						redirect: "error",
						signal: AbortSignal.timeout(READINESS_MODEL_AVAILABILITY_PROBE_TIMEOUT_MS),
					});
					availability = normalizeReadinessModelProbeAvailability(response.status);
					await response.body?.cancel();
				} catch {
					availability = "unreachable";
				}
				// 只保存指纹，凭据、配置和网络探测正文都不进入报告。
				return [binding.modelProviderId, backlogTaskStartReadinessFingerprint(access), availability];
			}),
		);
		const recovery = await readTaskAssistancePreferredProviderRecovery(route);
		return {
			fingerprint: backlogTaskStartReadinessFingerprint([
				route,
				buildBacklogTaskReadinessSystemPrompt(systemPrompt),
				providers,
				recovery?.cooldownUntilEpochMs === 0 ? recovery.lastFailure?.occurredAtEpochMs : null,
			]),
			cooldownUntilEpochMs: recovery?.cooldownUntilEpochMs ?? 0,
		};
	} catch {
		return { fingerprint: "model_configuration_unreadable", cooldownUntilEpochMs: 0 };
	}
}

function uniquePersistedReadOnlyEvidence(evidence: unknown[]) {
	const requests = new Map<
		string,
		{
			request: {
				kind: "read_repository_file" | "search_repository" | "read_task" | "read_task_git_changes";
				reference: string;
			};
			result: unknown;
		}
	>();
	for (const entry of evidence) {
		if (!entry || typeof entry !== "object" || !("request" in entry) || !("result" in entry)) continue;
		const parsed = backlogTaskStartReadinessDecisionSchema.shape.readOnlyEvidenceRequests.safeParse([entry.request]);
		if (parsed.success && parsed.data[0])
			requests.set(JSON.stringify(parsed.data[0]), { request: parsed.data[0], result: entry.result });
	}
	return [...requests.entries()]
		.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
		.map(([, value]) => value);
}

function assertBacklogTaskShelvingAndStageAllowReadinessOperation(
	record: BacklogTaskStartReadinessOperation,
	card: RuntimeBoardCard,
	columnId: string,
) {
	const shelving = card.taskShelvingState;
	const shelvingBlocksStart =
		shelving?.isShelved &&
		(!record.startRequested ||
			columnId !== "backlog" ||
			shelving.lastChangedAt !== record.authorizedBacklogUnshelvingLastChangedAt);
	if (shelvingBlocksStart || card.taskClosureSummary || !["backlog", "in_progress"].includes(columnId))
		throw new TRPCError({ code: "PRECONDITION_FAILED", message: "任务已搁置、关闭或离开可启动阶段。" });
}

export async function assertBacklogTaskStartOperationEligible(
	record: BacklogTaskStartReadinessOperation,
	card: RuntimeBoardCard,
	columnId: string,
) {
	if (card.id !== record.taskId || card.createdAt !== record.taskIncarnationCreatedAtEpochMs)
		throw new TaskIncarnationIdentityConflictError("任务身份已变化，旧开启操作不再执行。");
	const stops = await Promise.all(
		[...new Set([record.workspaceId, ...record.previousWorkspaceIds])].map((workspaceId) =>
			readTaskEditorCreationExplicitStop(workspaceId, card.id, card.createdAt),
		),
	);
	const stoppedAt = stops.find((value) => value !== null && value >= record.acceptedAtEpochMs) ?? null;
	if (stoppedAt !== null && stoppedAt >= record.acceptedAtEpochMs) {
		record.startRequested = false;
		record.review.phase = "stopped";
		record.review.summary = "用户已 Stop，原启动意图已撤销。";
		await writeBacklogTaskStartReadinessOperation(record);
		throw new TRPCError({ code: "PRECONDITION_FAILED", message: record.review.summary });
	}
	assertBacklogTaskShelvingAndStageAllowReadinessOperation(record, card, columnId);
}

// 由目标卡片的命令串行器调用，保留原受理时间和各项目中的 Stop 证据。
export async function transferBacklogTaskStartReadinessIntentAfterMigration(
	scope: RuntimeTrpcWorkspaceScope,
	record: BacklogTaskStartReadinessOperation,
) {
	const source = await readBacklogTaskStartReadinessOperation(
		record.workspaceId,
		record.taskId,
		record.taskIncarnationCreatedAtEpochMs,
	);
	if (!source?.startRequested || source.review.operationId !== record.review.operationId) return null;
	if (source.agentProcessLaunchMayHaveBegunAtEpochMs) throw new Error("原启动事实尚未明确，不能跨项目重复启动。");
	const destination = await readBacklogTaskStartReadinessOperation(
		scope.workspaceId,
		source.taskId,
		source.taskIncarnationCreatedAtEpochMs,
	);
	const previousWorkspaceIds = [...new Set([...source.previousWorkspaceIds, source.workspaceId])];
	const stops = await Promise.all(
		[...previousWorkspaceIds, scope.workspaceId].map((workspaceId) =>
			readTaskEditorCreationExplicitStop(workspaceId, source.taskId, source.taskIncarnationCreatedAtEpochMs),
		),
	);
	const wasStopped = stops.some((stoppedAt) => stoppedAt !== null && stoppedAt >= source.acceptedAtEpochMs);
	const alreadyTransferred = destination?.review.operationId === source.review.operationId;
	const destinationHasOwnStart = destination?.startRequested || destination?.agentProcessLaunchMayHaveBegunAtEpochMs;
	let transferred: typeof source | null = null;
	if (!wasStopped && (!destinationHasOwnStart || alreadyTransferred)) {
		transferred = alreadyTransferred
			? destination
			: {
					...source,
					workspaceId: scope.workspaceId,
					workspacePath: scope.workspacePath,
					previousWorkspaceIds,
					authorizedBacklogUnshelvingLastChangedAt: undefined,
					reports: [...(destination?.reports ?? []), ...source.reports],
					lastDependencyFingerprint: null,
				};
		await writeBacklogTaskStartReadinessOperation(transferred);
	}
	source.startRequested = false;
	source.review.phase = wasStopped ? "stopped" : "invalidated";
	source.review.summary = wasStopped ? "用户已 Stop，迁移不会恢复原启动。" : "任务已迁移，原项目不再执行启动。";
	await writeBacklogTaskStartReadinessOperation(source);
	return transferred;
}

export async function prepareBacklogTaskStartReadiness(input: {
	scope: RuntimeTrpcWorkspaceScope;
	card: RuntimeBoardCard;
	board: RuntimeBoardData;
	request: RuntimeTaskCardActionStartAgentSessionRequest;
	evidence: KanbanRequestOriginActorEvidence;
	startRequested: boolean;
	taskEditorCreationStartAcceptedAtEpochMs?: number;
	authorizeUnshelvingForExplicitBacklogStart?: boolean;
	/** 所属端已核实旧请求从未触及进程启动。只供本人重签的同一张试用卡使用。 */
	retryTrialStart?: boolean;
	publishReview: (review: BacklogTaskStartReadinessReview | undefined) => Promise<void>;
}) {
	const { scope, card, request } = input;
	let record = await readBacklogTaskStartReadinessOperation(scope.workspaceId, card.id, card.createdAt);
	const authorizedBacklogUnshelvingLastChangedAt =
		input.authorizeUnshelvingForExplicitBacklogStart && card.taskShelvingState?.isShelved
			? card.taskShelvingState.lastChangedAt
			: undefined;
	const startAuthorizationChanged =
		input.startRequested &&
		(!record?.startRequested ||
			input.retryTrialStart ||
			(authorizedBacklogUnshelvingLastChangedAt !== undefined &&
				record.authorizedBacklogUnshelvingLastChangedAt !== authorizedBacklogUnshelvingLastChangedAt));
	if (
		request.resumeBacklogTaskStartReadinessOperationId &&
		(record?.review.operationId !== request.resumeBacklogTaskStartReadinessOperationId || !record.startRequested)
	)
		throw new TRPCError({ code: "CONFLICT", message: "原启动操作已变化，不能接续过期操作。" });
	if (!input.startRequested && record?.startRequested)
		throw new TRPCError({ code: "CONFLICT", message: "已有待处理的启动请求，不能同时进行独立开启复核。" });
	if (!record || (record.review.phase === "stopped" && !request.resumeBacklogTaskStartReadinessOperationId)) {
		record = {
			schemaVersion: 1,
			workspaceId: scope.workspaceId,
			workspacePath: scope.workspacePath,
			taskId: card.id,
			taskIncarnationCreatedAtEpochMs: card.createdAt,
			acceptedAtEpochMs: Date.now(),
			startRequested: input.startRequested,
			acceptedStartRequest: { ...request, expectedTaskIncarnationCreatedAtEpochMs: card.createdAt },
			acceptedRequestOriginEvidence: input.evidence,
			review: { operationId: randomUUID(), phase: "reviewing", summary: "启动前复核", updatedAtEpochMs: Date.now() },
			reports: record?.reports ?? [],
			completedReadOnlyRoundCount: 0,
			readOnlyEvidence: [],
			lastDependencyFingerprint: null,
			sameDependencyAttemptCount: 0,
			nextAttemptAtEpochMs: 0,
			agentProcessLaunchMayHaveBegunAtEpochMs: null,
			previousWorkspaceIds: record?.previousWorkspaceIds ?? [],
			launchingSessionSnapshot: null,
			initialPromptSha256: null,
			appliedRevisionTaskFingerprint: null,
			failureHistory: record?.failureHistory ?? [],
			conditionOverrides: record?.conditionOverrides ?? [],
		};
	}
	if (startAuthorizationChanged) {
		record.startRequested = true;
		record.authorizedBacklogUnshelvingLastChangedAt = authorizedBacklogUnshelvingLastChangedAt;
		record.acceptedAtEpochMs = input.taskEditorCreationStartAcceptedAtEpochMs ?? Date.now();
		record.startRequestedByTaskEditorCreationSubmission = undefined;
		record.acceptedStartRequest = { ...request, expectedTaskIncarnationCreatedAtEpochMs: card.createdAt };
		record.acceptedRequestOriginEvidence = input.evidence;
	}
	if (input.taskEditorCreationStartAcceptedAtEpochMs !== undefined)
		record.startRequestedByTaskEditorCreationSubmission = true;
	await assertBacklogTaskStartOperationEligible(record, card, "backlog");
	const persist = async (publishAssessment = true) => {
		record.review.updatedAtEpochMs = Date.now();
		await writeBacklogTaskStartReadinessOperation(record);
		await input.publishReview(publishAssessment ? record.review : undefined);
	};
	const hasExplicitStartConditions = Boolean(card.backlogTaskStartReadinessConditionsText?.trim());
	const requestedConditionOverride = hasExplicitStartConditions
		? request.overrideUnmetBacklogTaskStartConditions
		: undefined;
	if (
		!hasExplicitStartConditions &&
		request.overrideUnmetBacklogTaskStartConditions &&
		!request.resumeBacklogTaskStartReadinessOperationId
	)
		throw new TRPCError({ code: "CONFLICT", message: "任务未声明开启条件，无可覆盖的条件。" });
	const plainStart = input.startRequested && !hasExplicitStartConditions;
	const recent =
		record.startRequestedByTaskEditorCreationSubmission ||
		record.acceptedAtEpochMs - card.createdAt < BACKLOG_TASK_START_READINESS_RECENT_TASK_MAXIMUM_AGE_MS;
	const unconfigured =
		plainStart &&
		!recent &&
		(await readAuxiliaryAiPurposeAvailability("backlog_task_start_readiness_assessment")).status === "unconfigured";
	// 同一任务内容下的人工决策或已无剩余工作结论，不能经一次机器等待后在下一轮跳过。
	const lastDecision = unconfigured
		? record.reports.filter((report) => report.decision.conclusion !== "waiting_for_evidence").at(-1)
		: undefined;
	if (
		(lastDecision?.decision.conclusion === "human_decision_required" ||
			lastDecision?.decision.conclusion === "no_remaining_work") &&
		lastDecision.taskFingerprint === fingerprintBacklogTaskStartReadinessInput(card)
	) {
		if (
			record.review.phase === lastDecision.decision.conclusion &&
			!startAuthorizationChanged &&
			!record.unconditionedStartWithoutReadinessReviewTaskFingerprint
		)
			return { record, report: lastDecision, canStart: false };
		record.unconditionedStartWithoutReadinessReviewTaskFingerprint = undefined;
		record.review.phase = lastDecision.decision.conclusion;
		if (record.review.phase === "no_remaining_work") record.startRequested = false;
		record.review.summary = lastDecision.decision.summary;
		record.nextAttemptAtEpochMs = Date.now() + 15000;
		await persist();
		return { record, report: lastDecision, canStart: false };
	}
	if (plainStart && (recent || unconfigured)) {
		record.unconditionedStartWithoutReadinessReviewTaskFingerprint =
			fingerprintBacklogTaskUnconditionedDirectStartInput(card);
		record.review.phase = "ready";
		record.review.summary = "已受理直接启动，正在准备原会话。";
		record.nextAttemptAtEpochMs = 0;
		await persist(false);
		return { record, report: null, canStart: true };
	}
	const wasStartingWithoutReadinessReview = Boolean(record.unconditionedStartWithoutReadinessReviewTaskFingerprint);
	record.unconditionedStartWithoutReadinessReviewTaskFingerprint = undefined;
	if (!record.reports.length || wasStartingWithoutReadinessReview) {
		record.review.phase = "reviewing";
		record.review.summary = "启动前复核";
		await persist();
	} else if (startAuthorizationChanged) await writeBacklogTaskStartReadinessOperation(record);
	try {
		const [collected, modelAvailability] = await Promise.all([
			collectBacklogTaskStartReadinessEvidence({
				workspaceId: scope.workspaceId,
				repositoryPath: scope.workspacePath,
				card,
				board: input.board,
			}),
			observeReadinessModelAvailabilityFingerprint(),
		]);
		const evidenceRepositoryPath = collected.executionRepository
			? collected.executionRepositoryPath
			: scope.workspacePath;
		const evidenceRepositoryTreeCommit = collected.plannedExecutionWorktree?.baseCommit ?? undefined;
		const taskFingerprint = fingerprintBacklogTaskStartReadinessInput(card);
		const priorReport = record.reports.at(-1);
		const buildDependencyBaseFingerprint = (assessedTaskFingerprint: string) =>
			backlogTaskStartReadinessFingerprint([
				assessedTaskFingerprint,
				collected.fingerprint,
				collected.executionRepositoryPath,
				collected.executionRepository?.fingerprint,
				collected.plannedExecutionWorktree,
				collected.historyCoverage,
				collected.commitCountSinceCreation,
				collected.changedRepositoryPaths,
				collected.uncertaintyReasons,
				fingerprintRelatedBacklogTaskWorkSummaries(collected.relatedTaskSummaries),
				Math.floor(collected.taskAgeMs / BACKLOG_TASK_START_READINESS_RECENT_TASK_MAXIMUM_AGE_MS),
				modelAvailability.fingerprint,
			]);
		const observedReadOnlyEvidence = await Promise.all(
			uniquePersistedReadOnlyEvidence(record.readOnlyEvidence).map(async ({ request }) => ({
				request,
				result: await readRestrictedBacklogTaskReadinessEvidence({
					repositoryPath: evidenceRepositoryPath,
					projectRepositoryPath: scope.workspacePath,
					repositoryTreeCommit: evidenceRepositoryTreeCommit,
					board: input.board,
					...request,
				}),
			})),
		);
		const buildDependencyFingerprint = (base: string) =>
			backlogTaskStartReadinessFingerprint([base, observedReadOnlyEvidence]);
		const priorAssessmentTaskFingerprint =
			priorReport && isBacklogTaskReadinessRevisionFromReport(card, priorReport)
				? priorReport.taskFingerprint
				: taskFingerprint;
		const priorAssessmentDependencyBaseFingerprint = buildDependencyBaseFingerprint(priorAssessmentTaskFingerprint);
		const priorAssessmentDependencyFingerprint = buildDependencyFingerprint(priorAssessmentDependencyBaseFingerprint);
		const dependencyBaseFingerprint =
			priorAssessmentDependencyFingerprint === record.lastDependencyFingerprint
				? priorAssessmentDependencyBaseFingerprint
				: buildDependencyBaseFingerprint(taskFingerprint);
		const dependencyFingerprint = buildDependencyFingerprint(dependencyBaseFingerprint);
		const dependenciesUnchanged =
			dependencyFingerprint === record.lastDependencyFingerprint &&
			(hasExplicitStartConditions || priorReport?.decision.conclusion !== "conditions_not_met");
		const syncReusedStandaloneSummaryForStartRequest = async (willAutoRetry: boolean) => {
			if (!record.startRequested || !record.review.summary.includes("本次为独立复核，未保存启动意图")) return false;
			const nextSuffix = willAutoRetry
				? "；已保存启动意图，将自动重试。"
				: "；已保存启动意图，同一证据自动重试已达上限，等待仓库、相关任务或辅助 AI 配置／可用性变化后恢复。";
			record.review.summary = record.review.summary.replace(
				/；本次为独立复核，未保存启动意图[^。]*。$/u,
				nextSuffix,
			);
			await persist();
			return true;
		};
		if (
			dependenciesUnchanged &&
			priorReport?.decision.conclusion === "waiting_for_evidence" &&
			modelAvailability.cooldownUntilEpochMs > Date.now()
		) {
			record.nextAttemptAtEpochMs = modelAvailability.cooldownUntilEpochMs;
			if (!(await syncReusedStandaloneSummaryForStartRequest(record.sameDependencyAttemptCount < 3))) {
				await writeBacklogTaskStartReadinessOperation(record);
			}
			return { record, report: priorReport, canStart: false };
		}
		if (!dependenciesUnchanged) {
			if (priorReport) {
				record.review.operationId = randomUUID();
				// 依赖或指纹变化已旋转 operationId，旧的显式条件覆盖不再适用于新复核，避免恢复器重放旧 ID 陷入冲突死循环。
				if (record.acceptedStartRequest.overrideUnmetBacklogTaskStartConditions) {
					record.acceptedStartRequest = {
						...record.acceptedStartRequest,
						overrideUnmetBacklogTaskStartConditions: undefined,
					};
				}
			}
			record.completedReadOnlyRoundCount = 0;
			record.readOnlyEvidence = [];
			record.sameDependencyAttemptCount = 0;
			record.lastDependencyFingerprint = dependencyFingerprint;
		}
		if (
			dependenciesUnchanged &&
			record.sameDependencyAttemptCount >= 3 &&
			priorReport?.decision.conclusion === "waiting_for_evidence" &&
			!requestedConditionOverride
		) {
			await syncReusedStandaloneSummaryForStartRequest(false);
			return { record, report: priorReport, canStart: false };
		}
		if (
			dependenciesUnchanged &&
			priorReport &&
			!["ready", "revise_remaining_work", "waiting_for_evidence"].includes(priorReport.decision.conclusion) &&
			!requestedConditionOverride
		) {
			if (priorReport.decision.conclusion === "no_remaining_work" && record.startRequested) {
				record.startRequested = false;
				await writeBacklogTaskStartReadinessOperation(record);
			}
			return { record, report: priorReport, canStart: false };
		}
		let decision =
			dependenciesUnchanged &&
			priorReport?.taskFingerprint === priorAssessmentTaskFingerprint &&
			priorReport.repositoryFingerprint === collected.fingerprint &&
			priorReport.decision.conclusion !== "waiting_for_evidence"
				? priorReport.decision
				: null;
		if (!decision && record.sameDependencyAttemptCount >= 3)
			decision = waitingForBacklogTaskReadinessEvidence(
				"同一证据的自动重试已用完，等待仓库、相关任务或辅助 AI 配置／可用性变化后接续。",
			);
		if (!decision) {
			record.review.phase = "reviewing";
			record.review.summary = "启动前复核";
			await persist();
			record.sameDependencyAttemptCount++;
			await writeBacklogTaskStartReadinessOperation(record);
			decision = await assessBacklogTaskStartReadiness(card, collected, {
				operationId: record.review.operationId,
				startRequested: record.startRequested,
				willAutoRetry: record.startRequested && record.sameDependencyAttemptCount < 3,
				completedReadOnlyRoundCount: record.completedReadOnlyRoundCount,
				previousReadOnlyEvidence: record.readOnlyEvidence,
				readEvidence: async (request) => ({
					request,
					result: await readRestrictedBacklogTaskReadinessEvidence({
						repositoryPath: evidenceRepositoryPath,
						projectRepositoryPath: scope.workspacePath,
						repositoryTreeCommit: evidenceRepositoryTreeCommit,
						board: input.board,
						...request,
					}),
				}),
				onReadOnlyRound: async (round, evidence) => {
					record.completedReadOnlyRoundCount = round;
					record.readOnlyEvidence = [...evidence];
					record.lastDependencyFingerprint = backlogTaskStartReadinessFingerprint([
						dependencyBaseFingerprint,
						uniquePersistedReadOnlyEvidence(record.readOnlyEvidence),
					]);
					await writeBacklogTaskStartReadinessOperation(record);
				},
			});
		}
		const report =
			priorReport && decision === priorReport.decision
				? priorReport
				: {
						operationId: record.review.operationId,
						workspaceId: scope.workspaceId,
						taskId: card.id,
						taskIncarnationCreatedAtEpochMs: card.createdAt,
						assessedAtEpochMs: Date.now(),
						taskFingerprint,
						repositoryFingerprint: collected.fingerprint,
						evidence: { ...collected, readOnlyEvidence: record.readOnlyEvidence },
						decision,
						previousTaskContent: {
							title: card.title,
							taskDescription: card.taskDescription,
							prompt: card.prompt,
						},
					};
		if (
			!priorReport ||
			backlogTaskStartReadinessFingerprint([
				priorReport.operationId,
				priorReport.taskFingerprint,
				priorReport.repositoryFingerprint,
				priorReport.decision,
			]) !==
				backlogTaskStartReadinessFingerprint([
					report.operationId,
					report.taskFingerprint,
					report.repositoryFingerprint,
					report.decision,
				])
		)
			record.reports.push(report);
		const requestedConditionOverrideForCurrentAssessment =
			requestedConditionOverride &&
			(!request.resumeBacklogTaskStartReadinessOperationId ||
				requestedConditionOverride.operationId === record.review.operationId)
				? requestedConditionOverride
				: undefined;
		const override =
			requestedConditionOverrideForCurrentAssessment ??
			(hasExplicitStartConditions
				? record.conditionOverrides
						.filter(
							(entry) =>
								entry.operationId === record.review.operationId &&
								entry.dependencyFingerprint === dependencyFingerprint,
						)
						.at(-1)
				: undefined);
		if (override) {
			if (override.operationId !== record.review.operationId || decision.conclusion !== "conditions_not_met")
				throw new TRPCError({
					code: "CONFLICT",
					message: "只能显式覆盖当前复核中尚未满足的条件；其他门禁继续有效。",
				});
			if (
				requestedConditionOverrideForCurrentAssessment &&
				!record.conditionOverrides.some(
					(entry) => entry.operationId === override.operationId && entry.reason === override.reason,
				)
			)
				record.conditionOverrides.push({
					...override,
					dependencyFingerprint,
					acceptedAtEpochMs: Date.now(),
					requestOriginEvidence: input.evidence,
				});
		}
		if (decision.conclusion === "no_remaining_work") record.startRequested = false;
		record.review.phase = decision.conclusion === "revise_remaining_work" || override ? "ready" : decision.conclusion;
		record.review.summary = override ? `已显式覆盖开启条件：${override.reason}` : decision.summary;
		record.nextAttemptAtEpochMs = Date.now() + 15000 * Math.max(1, record.sameDependencyAttemptCount);
		await persist();
		return { record, report: record.reports.at(-1) ?? report, canStart: record.review.phase === "ready" };
	} catch (error) {
		if (error instanceof TRPCError) throw error;
		record.failureHistory.push({
			occurredAtEpochMs: Date.now(),
			message: error instanceof Error ? error.message : String(error),
		});
		record.review.phase = "waiting_for_evidence";
		record.review.summary = "证据暂不可读，保留启动意图并等待依赖恢复。";
		record.nextAttemptAtEpochMs = Date.now() + 15000;
		await persist();
		return { record, report: record.reports.at(-1) ?? null, canStart: false };
	}
}

export function isBacklogTaskReadinessRevisionFromReport(
	card: RuntimeBoardCard,
	report: BacklogTaskStartReadinessReport,
) {
	const revision = card.backlogTaskStartReadinessExecutionRevision;
	return (
		revision?.operationId === report.operationId &&
		revision.assessedAtEpochMs === report.assessedAtEpochMs &&
		revision.revisedTaskFingerprint === fingerprintBacklogTaskStartReadinessInput(card)
	);
}

export function assertBacklogTaskStartInputStillCurrent(
	record: BacklogTaskStartReadinessOperation,
	card: RuntimeBoardCard,
	columnId: string,
) {
	assertBacklogTaskShelvingAndStageAllowReadinessOperation(record, card, columnId);
	if (record.unconditionedStartWithoutReadinessReviewTaskFingerprint) {
		if (
			record.unconditionedStartWithoutReadinessReviewTaskFingerprint !==
			fingerprintBacklogTaskUnconditionedDirectStartInput(card)
		)
			throw new TRPCError({ code: "CONFLICT", message: "启动准备期间任务已编辑，等待重新核验当前启动资格。" });
		return null;
	}
	const report = record.reports.at(-1);
	if (
		!report ||
		(report.taskFingerprint !== fingerprintBacklogTaskStartReadinessInput(card) &&
			!isBacklogTaskReadinessRevisionFromReport(card, report))
	)
		throw new TRPCError({ code: "CONFLICT", message: "复核期间任务已编辑，旧结果失效，等待重新复核。" });
	return report;
}

export async function assertBacklogTaskReadinessReportStillCurrent(
	record: BacklogTaskStartReadinessOperation,
	card: RuntimeBoardCard,
	columnId: string,
	launchingWorkspacePath?: string,
) {
	await assertBacklogTaskStartOperationEligible(record, card, columnId);
	const report = assertBacklogTaskStartInputStillCurrent(record, card, columnId);
	if (!report) return null;
	const readRepository =
		launchingWorkspacePath === undefined
			? readSharedBacklogProjectRepositoryObservation
			: readBacklogTaskRepositoryState;
	const repository = await readRepository(record.workspaceId, record.workspacePath, card.baseRef);
	if (repository.fingerprint !== report.repositoryFingerprint || !repository.repositoryStateAvailable)
		throw new TRPCError({ code: "CONFLICT", message: "复核期间仓库发生变化或状态未知，旧结果失效，等待重新复核。" });
	const assessedExecutionPath = report.evidence.executionRepositoryPath;
	const assessedExecutionRepository = report.evidence.executionRepository;
	const assessedPlannedCleanWorktreeBaseCommit =
		report.evidence.plannedExecutionWorktree &&
		typeof report.evidence.plannedExecutionWorktree === "object" &&
		"mode" in report.evidence.plannedExecutionWorktree &&
		report.evidence.plannedExecutionWorktree.mode === "clean_worktree_at_base_ref" &&
		"baseCommit" in report.evidence.plannedExecutionWorktree &&
		typeof report.evidence.plannedExecutionWorktree.baseCommit === "string"
			? report.evidence.plannedExecutionWorktree.baseCommit
			: null;
	let evidenceRepositoryPath = record.workspacePath;
	let evidenceRepositoryTreeCommit: string | undefined;
	if (launchingWorkspacePath !== undefined) {
		if (assessedExecutionPath !== launchingWorkspacePath)
			throw new TRPCError({ code: "CONFLICT", message: "实际启动目录与复核目录不一致，等待重新复核。" });
		const executionRepository =
			launchingWorkspacePath === record.workspacePath
				? repository
				: await readBacklogTaskRepositoryState(record.workspaceId, launchingWorkspacePath, card.baseRef);
		const matchesAssessedWorktree = assessedExecutionRepository
			? typeof assessedExecutionRepository === "object" &&
				"fingerprint" in assessedExecutionRepository &&
				executionRepository.fingerprint === assessedExecutionRepository.fingerprint
			: assessedPlannedCleanWorktreeBaseCommit !== null
				? executionRepository.currentRepository.gitCommonDirectoryPath ===
						repository.currentRepository.gitCommonDirectoryPath &&
					executionRepository.headCommit === assessedPlannedCleanWorktreeBaseCommit &&
					executionRepository.headCommit === repository.currentRepository.commit &&
					!executionRepository.hasWorkingTreeChanges
				: executionRepository.currentRepository.gitCommonDirectoryPath ===
						repository.currentRepository.gitCommonDirectoryPath &&
					executionRepository.headCommit === repository.currentRepository.commit &&
					repository.headCommit === repository.currentRepository.commit &&
					!executionRepository.hasWorkingTreeChanges &&
					!repository.hasWorkingTreeChanges;
		if (!matchesAssessedWorktree || !executionRepository.repositoryStateAvailable)
			throw new TRPCError({ code: "CONFLICT", message: "实际任务工作树的状态未纳入当前复核，等待重新复核。" });
		evidenceRepositoryPath = launchingWorkspacePath;
	} else if (typeof assessedExecutionPath === "string" && assessedExecutionRepository) {
		evidenceRepositoryPath = assessedExecutionPath;
	} else if (!assessedExecutionRepository && assessedPlannedCleanWorktreeBaseCommit) {
		evidenceRepositoryTreeCommit = assessedPlannedCleanWorktreeBaseCommit;
	}
	const currentState = await loadPersistedWorkspaceStateById(record.workspaceId);
	if (
		fingerprintRelatedBacklogTaskWorkSummaries(collectRelatedBacklogTaskWorkSummaries(currentState.board, card)) !==
		fingerprintRelatedBacklogTaskWorkSummaries(report.evidence.relatedTaskSummaries)
	)
		throw new TRPCError({ code: "CONFLICT", message: "复核期间相关任务发生变化，旧结果失效。" });
	const readOnlyEvidence = uniquePersistedReadOnlyEvidence(
		Array.isArray(report.evidence.readOnlyEvidence) ? report.evidence.readOnlyEvidence : [],
	);
	const currentReadOnlyEvidence = await Promise.all(
		readOnlyEvidence.map(async ({ request }) => ({
			request,
			result: await readRestrictedBacklogTaskReadinessEvidence({
				repositoryPath: evidenceRepositoryPath,
				projectRepositoryPath: record.workspacePath,
				repositoryTreeCommit: evidenceRepositoryTreeCommit,
				board: currentState.board,
				...request,
			}),
		})),
	);
	if (
		backlogTaskStartReadinessFingerprint(currentReadOnlyEvidence) !==
		backlogTaskStartReadinessFingerprint(readOnlyEvidence)
	)
		throw new TRPCError({ code: "CONFLICT", message: "复核引用的文件或未合入任务工作已变化，旧结果失效。" });
	await assertBacklogTaskStartOperationEligible(record, card, columnId);
	return report;
}

export async function observeBacklogTaskInitialLaunchReceipt(
	record: BacklogTaskStartReadinessOperation,
	session: RuntimeTaskSessionSummary | null | undefined,
	additionalSessions: ReadonlyArray<RuntimeTaskSessionSummary | null | undefined> = [],
) {
	const launchTimestamp = record.agentProcessLaunchMayHaveBegunAtEpochMs;
	const prepared = record.launchingSessionSnapshot;
	const generation = prepared?.runtimeSessionIncarnationId;
	const promptSha256 = record.initialPromptSha256 ?? record.handedInitialPromptSha256 ?? null;
	if (launchTimestamp === null || !prepared || !generation) return false;

	const knownSessions = [session, ...additionalSessions].filter(
		(candidate): candidate is RuntimeTaskSessionSummary => candidate != null,
	);
	const sameGenerationSession = knownSessions.find(
		(candidate) => candidate.taskId === prepared.taskId && candidate.runtimeSessionIncarnationId === generation,
	);
	if (record.launchedWithoutInitialPrompt === true) {
		if ((record.agentProcessLaunchConfirmedAtEpochMs ?? -Infinity) >= launchTimestamp) return true;
		if (!sameGenerationSession || sameGenerationSession.startedAt == null) return false;
		const transport = resolveRuntimeAgentSessionTransportFromSummary(sameGenerationSession);
		if (transport !== "acp_stdio_subprocess") return true;
		const nativeIdentity = sameGenerationSession.agentNativeConversationSessionIdentity;
		return (
			sameGenerationSession.pid !== null ||
			Boolean(
				nativeIdentity &&
					nativeIdentity.sourceAgentId === sameGenerationSession.agentId &&
					nativeIdentity.observedAt >= launchTimestamp &&
					nativeIdentity.observedAt > (prepared.agentNativeConversationSessionIdentity?.observedAt ?? -Infinity),
			)
		);
	}
	if (!promptSha256) return false;
	const observed = sameGenerationSession ?? prepared;
	const persistedLaunchReceiptVerification = prepared.agentConversationPromptSubmissionAcceptance?.verification;
	const persistedOriginalGenerationEventId = persistedLaunchReceiptVerification?.requiredNativeEventId;
	let differentGenerationLacksStart = record.laterGenerationWithoutStartObserved === true;
	// 后续摘要会替换旧摘要。已知的第一条换代边界只允许收紧。
	let exclusiveAcceptedBeforeMs = persistedLaunchReceiptVerification?.exclusiveAcceptedBeforeMs;
	for (const candidate of knownSessions) {
		if (candidate.taskId !== prepared.taskId || candidate.runtimeSessionIncarnationId === generation) continue;
		if (typeof candidate.startedAt !== "number" || !Number.isFinite(candidate.startedAt)) {
			differentGenerationLacksStart = true;
			continue;
		}
		exclusiveAcceptedBeforeMs =
			exclusiveAcceptedBeforeMs === undefined
				? candidate.startedAt
				: Math.min(exclusiveAcceptedBeforeMs, candidate.startedAt);
	}
	if (differentGenerationLacksStart && record.laterGenerationWithoutStartObserved !== true) {
		record.laterGenerationWithoutStartObserved = true;
		await writeBacklogTaskStartReadinessOperation(record).catch(() => undefined);
	}
	const effectiveLaunchTimestamp =
		prepared.agentId === "antigravity"
			? alignEpochMsFloorToAntigravitySecondPrecision(launchTimestamp)
			: launchTimestamp;
	const handedPromptSha256 = record.handedInitialPromptSha256 ?? null;
	const matchesExpectedPromptHash = (candidateSha256: string | null | undefined): boolean =>
		Boolean(
			candidateSha256 &&
				(candidateSha256 === promptSha256 ||
					(handedPromptSha256 !== null && candidateSha256 === handedPromptSha256)),
		);
	const isTranscriptNativeEventIdEligibleForBacklogReceipt = (eventId: string): boolean =>
		!eventId.startsWith("acp-prompt:") && !/^antigravity:[^:]+:steps:0$/u.test(eventId);
	const originalGenerationEventId =
		persistedOriginalGenerationEventId ??
		[observed, prepared]
			.map((summary) => summary.agentConversationPromptSubmissionAcceptance)
			.find(
				(candidate) =>
					candidate?.runtimeSessionIncarnationId === generation &&
					candidate.attemptedAtMs >= effectiveLaunchTimestamp &&
					(candidate.submittedPromptSha256 != null
						? matchesExpectedPromptHash(candidate.submittedPromptSha256)
						: prepared.agentId === "codex") &&
					typeof candidate.eventId === "string" &&
					candidate.eventId.length > 0 &&
					isTranscriptNativeEventIdEligibleForBacklogReceipt(candidate.eventId),
			)?.eventId;
	const launchReceiptCandidates = [
		prepared.agentConversationPromptSubmissionAcceptance,
		observed.agentConversationPromptSubmissionAcceptance,
	].filter(
		(candidate): candidate is RuntimeAgentConversationPromptSubmissionAcceptance =>
			candidate?.runtimeSessionIncarnationId === generation &&
			candidate.attemptedAtMs >= effectiveLaunchTimestamp &&
			matchesExpectedPromptHash(candidate.submittedPromptSha256),
	);
	if (
		launchReceiptCandidates.some(
			(candidate) =>
				candidate.status === "accepted" &&
				(candidate.confirmedAtMs ?? 0) >= effectiveLaunchTimestamp &&
				(!persistedOriginalGenerationEventId || candidate.eventId === persistedOriginalGenerationEventId),
		)
	)
		return true;

	try {
		const queue = await readWorkspaceQueuedTaskPromptDeliverySnapshot(record.workspaceId).catch(() => null);
		if (
			queue &&
			getTaskEntries(queue, prepared.taskId).some(
				(entry) =>
					entry.managedDelivery?.messageType === "session_startup" &&
					entry.managedDelivery.targetRuntimeSessionIncarnationId === generation &&
					entry.managedDelivery.terminalDeliveryReceipt?.status === "delivered_and_submit_confirmed" &&
					doesSubmittedPromptTextMatchInitialLaunchPrompt(entry.text, promptSha256, handedPromptSha256),
			)
		)
			return true;

		const sameGenerationNativeIdentity =
			observed.agentNativeConversationSessionIdentity ?? prepared.agentNativeConversationSessionIdentity;
		const borrowedLaterGenerationNativeIdentity =
			!sameGenerationNativeIdentity && !differentGenerationLacksStart && prepared.agentId
				? knownSessions.find(
						(candidate) =>
							candidate.taskId === prepared.taskId &&
							candidate.agentId === prepared.agentId &&
							candidate.agentNativeConversationSessionIdentity?.sourceAgentId === prepared.agentId,
					)?.agentNativeConversationSessionIdentity
				: null;
		const nativeIdentity = sameGenerationNativeIdentity ?? borrowedLaterGenerationNativeIdentity ?? null;
		const nativeIdentityWasBorrowedFromLaterGeneration =
			sameGenerationNativeIdentity == null && borrowedLaterGenerationNativeIdentity != null;
		const laterGenerationStartedStrictlyAfterOriginalLaunch =
			exclusiveAcceptedBeforeMs !== undefined &&
			exclusiveAcceptedBeforeMs > Math.max(launchTimestamp, prepared.startedAt ?? -Infinity);
		// 换代后若不知道新代次何时开始，共享转录里的同文记录无法归给原代次。
		if (prepared.agentId && nativeIdentity?.sourceAgentId === prepared.agentId && !differentGenerationLacksStart) {
			const observation = await reconcileBacklogInitialLaunchReceiptForHarness(prepared.agentId, {
				prepared,
				nativeIdentity,
				launchTimestamp,
				generation,
				promptSha256,
				handedInitialPromptSha256: handedPromptSha256,
				launchReceiptCandidates,
				requiredNativeEventId: originalGenerationEventId,
				exclusiveAcceptedBeforeMs,
				maximumReadBytes: 256_000,
				observedAtMs: Date.now(),
			});
			const canPersistBorrowedObservation =
				!nativeIdentityWasBorrowedFromLaterGeneration ||
				Boolean(observation?.accepted) ||
				laterGenerationStartedStrictlyAfterOriginalLaunch;
			if (observation && canPersistBorrowedObservation) {
				record.launchingSessionSnapshot = {
					...prepared,
					agentNativeConversationSessionIdentity:
						observation.verifiedNativeIdentity &&
						(!nativeIdentityWasBorrowedFromLaterGeneration || Boolean(observation.accepted))
							? nativeIdentity
							: prepared.agentNativeConversationSessionIdentity,
					...(observation.updatedAcceptanceCandidate
						? { agentConversationPromptSubmissionAcceptance: observation.updatedAcceptanceCandidate }
						: {}),
				};
				await writeBacklogTaskStartReadinessOperation(record);
				return Boolean(observation.accepted);
			}
		}
		if (
			laterGenerationStartedStrictlyAfterOriginalLaunch &&
			exclusiveAcceptedBeforeMs !== undefined &&
			exclusiveAcceptedBeforeMs < (persistedLaunchReceiptVerification?.exclusiveAcceptedBeforeMs ?? Infinity)
		) {
			record.launchingSessionSnapshot = {
				...prepared,
				agentConversationPromptSubmissionAcceptance: {
					...(prepared.agentConversationPromptSubmissionAcceptance?.status !== "accepted"
						? prepared.agentConversationPromptSubmissionAcceptance
						: {}),
					status: "pending",
					attemptedAtMs: effectiveLaunchTimestamp,
					runtimeSessionIncarnationId: generation,
					submittedPromptSha256: promptSha256,
					verification: {
						checkedAtMs: Date.now(),
						nextCheckAtMs: null,
						consecutiveUnchangedCheckCount: 0,
						reason: "native_evidence_unavailable",
						...(originalGenerationEventId ? { requiredNativeEventId: originalGenerationEventId } : {}),
						exclusiveAcceptedBeforeMs,
					},
				},
			};
			await writeBacklogTaskStartReadinessOperation(record);
		}
	} catch {
		/* 原生记录或投递回执暂不可读时保留未知，不启动新进程补证。 */
	}
	return false;
}
