import type { RuntimeBoardCard } from "../core/api-contract";
import {
	type BacklogTaskStartReadinessDecision,
	backlogTaskStartReadinessDecisionSchema,
} from "../core/backlog-task-start-readiness-contract";
import type { TaskAssistanceModelProviderAttempt } from "../core/task-assistance-model-provider-routing-contract";
import { buildBacklogTaskReadinessSystemPrompt } from "../model-provider-access/auxiliary-ai-system-prompts";
import {
	requestTaskAssistanceJsonObject,
	type TaskAssistanceModelResult,
} from "../model-provider-access/task-assistance-model-provider-routing";

// 历史报告仍按原契约读取。新请求不向模型开放卡片元数据字段。
const modelDecisionSchema = backlogTaskStartReadinessDecisionSchema.extend({
	remainingWorkRevision: backlogTaskStartReadinessDecisionSchema.shape.remainingWorkRevision
		.unwrap()
		.pick({ currentExecutionInstructions: true })
		.nullable(),
});

export const BACKLOG_TASK_START_READINESS_RECENT_TASK_MAXIMUM_AGE_MS = 24 * 60 * 60 * 1000;
export const BACKLOG_TASK_START_READINESS_REQUEST_TIMEOUT_MS = 60_000;

function stripTrailingSentencePunctuation(text: string): string {
	return text.trim().replace(/[。．.]+$/u, "");
}

function formatReadinessAttemptTarget(attempt: TaskAssistanceModelProviderAttempt): string {
	return attempt.requestedModelId
		? `${attempt.modelProviderId} / ${attempt.requestedModelId}`
		: attempt.modelProviderId;
}

function formatReadinessFailureReason(reason: string | undefined): string {
	if (!reason) return "调用失败";
	const trimmed = reason.trim();
	if (trimmed === "Request timed out.") return "请求超时";
	if (trimmed === "Model provider returned an empty answer.") return "返回空回复";
	if (trimmed === "Model provider did not return parsable JSON.") return "未返回可解析的 JSON";
	if (trimmed === "Model provider returned JSON in an unexpected shape.") return "返回的 JSON 结构不符合预期";
	const httpMatch = trimmed.match(/^Model provider returned HTTP (\d+)\.?$/u);
	if (httpMatch?.[1]) return `HTTP ${httpMatch[1]}`;
	return stripTrailingSentencePunctuation(trimmed) || "调用失败";
}

export interface BacklogTaskReadinessSummaryContext {
	startRequested?: boolean;
	willAutoRetry?: boolean;
}

function formatReadinessRetrySuffix(context: BacklogTaskReadinessSummaryContext): string {
	if (context.startRequested === false) {
		return "；本次为独立复核，未保存启动意图，请稍后重试。";
	}
	if (context.willAutoRetry === false) {
		return "；已保存启动意图，同一证据自动重试已达上限，等待仓库、相关任务或辅助 AI 配置／可用性变化后恢复。";
	}
	return "；已保存启动意图，将自动重试。";
}

export function formatBacklogTaskReadinessModelUnavailableSummary(
	result: Extract<TaskAssistanceModelResult<BacklogTaskStartReadinessDecision>, { status: "unavailable" }>,
	context: BacklogTaskReadinessSummaryContext = {},
): string {
	const retrySuffix = formatReadinessRetrySuffix(context);
	if (result.unavailableReason === "execution_cancelled") {
		return context.startRequested === false ? "启动前复核已取消。" : "启动前复核已取消，保存启动意图并等待重新触发。";
	}
	const attempts = result.attempts;
	if (
		result.unavailableReason === "model_provider_not_configured" &&
		attempts.length === 0 &&
		result.unavailableDetail
	) {
		return `${stripTrailingSentencePunctuation(result.unavailableDetail)}${retrySuffix}`;
	}
	const calledFailures = attempts.filter((attempt) => attempt.outcome === "unavailable");
	const skippedAttempts = attempts.filter((attempt) => attempt.outcome === "skipped");
	if (calledFailures.length === 1 && calledFailures[0]) {
		const failedAttempt = calledFailures[0];
		const failedIndex = attempts.indexOf(failedAttempt);
		const target = formatReadinessAttemptTarget(failedAttempt);
		const reason = formatReadinessFailureReason(failedAttempt.failureReason ?? result.unavailableDetail);
		if (failedIndex > 0) {
			const priorSkipped = attempts.slice(0, failedIndex).filter((attempt) => attempt.outcome === "skipped");
			if (priorSkipped.some((attempt) => attempt.failureReason === "preferred_provider_cooling_down")) {
				return `首选辅助 AI 冷却中，备用（${target}）本次调用失败（${reason}）${retrySuffix}`;
			}
			if (priorSkipped.some((attempt) => attempt.failureReason === "credential_store_unreadable")) {
				return `首选辅助 AI 凭据暂不可读，备用（${target}）本次调用失败（${reason}）${retrySuffix}`;
			}
			if (priorSkipped.some((attempt) => attempt.failureReason === "image_input_not_supported")) {
				return `首选辅助 AI 不支持当前任务图片，备用（${target}）本次调用失败（${reason}）${retrySuffix}`;
			}
			if (priorSkipped.some((attempt) => attempt.failureReason === "model_provider_not_configured")) {
				return `首选辅助 AI 未配置，备用（${target}）本次调用失败（${reason}）${retrySuffix}`;
			}
			return `备用辅助 AI（${target}）本次调用失败（${reason}）${retrySuffix}`;
		}
		const trailingSkipped = attempts.slice(failedIndex + 1).filter((attempt) => attempt.outcome === "skipped");
		if (trailingSkipped.some((attempt) => attempt.failureReason === "credential_store_unreadable")) {
			return `辅助 AI（${target}）本次调用失败（${reason}），备用凭据暂不可读${retrySuffix}`;
		}
		if (trailingSkipped.some((attempt) => attempt.failureReason === "image_input_not_supported")) {
			return `辅助 AI（${target}）本次调用失败（${reason}），备用不支持当前任务图片${retrySuffix}`;
		}
		if (
			trailingSkipped.length === 0 ||
			trailingSkipped.every((attempt) => attempt.failureReason === "model_provider_not_configured")
		) {
			return `辅助 AI（${target}）本次调用失败（${reason}），当前无其他可用备用 Provider${retrySuffix}`;
		}
		return `辅助 AI（${target}）本次调用失败（${reason}）${retrySuffix}`;
	}
	if (calledFailures.length >= 2 && calledFailures[0] && calledFailures[1]) {
		const primaryTarget = formatReadinessAttemptTarget(calledFailures[0]);
		const primaryReason = formatReadinessFailureReason(calledFailures[0].failureReason);
		const fallbackTarget = formatReadinessAttemptTarget(calledFailures[1]);
		const fallbackReason = formatReadinessFailureReason(calledFailures[1].failureReason);
		return `辅助 AI 主备均调用失败（主 ${primaryTarget}：${primaryReason}；备 ${fallbackTarget}：${fallbackReason}）${retrySuffix}`;
	}
	if (skippedAttempts.some((attempt) => attempt.failureReason === "credential_store_unreadable")) {
		return `辅助 AI 凭据暂不可读（系统钥匙串可能已锁定或不可访问）${retrySuffix}`;
	}
	if (
		attempts.length === 0 ||
		attempts.every(
			(attempt) => attempt.outcome === "skipped" && attempt.failureReason === "model_provider_not_configured",
		)
	) {
		return context.startRequested === false
			? "尚未配置可用的辅助 AI Provider；本次为独立复核，未保存启动意图，请完成配置后重试。"
			: "尚未配置可用的辅助 AI Provider，已保存启动意图并等待完成配置后恢复。";
	}
	if (skippedAttempts.some((attempt) => attempt.failureReason === "image_input_not_supported")) {
		return context.startRequested === false
			? "已配置的辅助 AI 模型不支持当前任务附带的图片，请配置支持图片输入的 Provider；本次为独立复核，未保存启动意图。"
			: "已配置的辅助 AI 模型不支持当前任务附带的图片，请配置支持图片输入的 Provider；已保存启动意图。";
	}
	if (result.unavailableDetail) {
		return `${stripTrailingSentencePunctuation(result.unavailableDetail)}${retrySuffix}`;
	}
	return context.startRequested === false
		? "辅助 AI 暂不可用；本次为独立复核，未保存启动意图，请稍后重试。"
		: "辅助 AI 暂不可用，已保存启动意图并等待证据或模型恢复。";
}

interface AssessmentEvidence {
	historyCoverage: string;
	taskAgeMs: number;
	commitCountSinceCreation: number | null;
	changedRepositoryPaths: string[];
	relatedTaskSummaries: unknown[];
	uncertaintyReasons: string[];
	workingChanges?: string;
	untrackedPaths?: string[];
	repositoryStateAvailable?: boolean;
	executionRepository?: {
		repositoryStateAvailable: boolean;
		headCommit: string | null;
		hasWorkingTreeChanges: boolean;
	} | null;
	currentRepository?: { commit?: string | null };
	available?: boolean;
	commits?: string;
	[key: string]: unknown;
}
export const waitingForBacklogTaskReadinessEvidence = (summary: string): BacklogTaskStartReadinessDecision => ({
	conclusion: "waiting_for_evidence",
	summary,
	evidenceReferences: [],
	remainingWorkRevision: null,
	readOnlyEvidenceRequests: [],
});
export async function assessBacklogTaskStartReadiness(
	card: RuntimeBoardCard,
	evidence: AssessmentEvidence,
	dependencies: {
		operationId?: string;
		startRequested?: boolean;
		willAutoRetry?: boolean;
		requestDecision?: (input: unknown) => Promise<BacklogTaskStartReadinessDecision | null>;
		requestAssistanceResult?: (
			input: unknown,
			stage: string,
		) => Promise<TaskAssistanceModelResult<BacklogTaskStartReadinessDecision>>;
		readEvidence?: (
			request: BacklogTaskStartReadinessDecision["readOnlyEvidenceRequests"][number],
		) => Promise<unknown>;
		completedReadOnlyRoundCount?: number;
		onReadOnlyRound?: (round: number, evidence: unknown[]) => Promise<void>;
		previousReadOnlyEvidence?: unknown[];
	} = {},
): Promise<BacklogTaskStartReadinessDecision> {
	// EXPERIMENT_NODE: 观察一天内无漂移任务的轻量直通比例，再校准年龄阈值。
	const hasExplicitStartConditions = Boolean(card.backlogTaskStartReadinessConditionsText?.trim());
	if (
		!hasExplicitStartConditions &&
		evidence.historyCoverage === "complete" &&
		evidence.repositoryStateAvailable &&
		(!evidence.executionRepository ||
			(evidence.executionRepository.repositoryStateAvailable &&
				evidence.executionRepository.headCommit === evidence.currentRepository?.commit &&
				!evidence.executionRepository.hasWorkingTreeChanges)) &&
		evidence.taskAgeMs < BACKLOG_TASK_START_READINESS_RECENT_TASK_MAXIMUM_AGE_MS &&
		evidence.commitCountSinceCreation === 0 &&
		!evidence.changedRepositoryPaths.length &&
		!evidence.relatedTaskSummaries.some(
			(task) =>
				!(
					task &&
					typeof task === "object" &&
					"updatedAt" in task &&
					typeof task.updatedAt === "number" &&
					task.updatedAt < card.createdAt
				),
		) &&
		!evidence.uncertaintyReasons.length &&
		!evidence.workingChanges &&
		!evidence.untrackedPaths?.length
	)
		return {
			conclusion: "ready",
			summary: "创建基线完整，任务新建且没有新增工作或仓库变化。",
			evidenceReferences: ["creation_baseline", "current_repository"],
			remainingWorkRevision: null,
			readOnlyEvidenceRequests: [],
		};
	const additionalEvidence: unknown[] = [...(dependencies.previousReadOnlyEvidence ?? [])];
	const requestDecisionWithReason = async (
		input: unknown,
	): Promise<
		{ status: "completed"; decision: BacklogTaskStartReadinessDecision } | { status: "unavailable"; summary: string }
	> => {
		if (dependencies.requestDecision) {
			const decision = await dependencies.requestDecision(input);
			return decision
				? { status: "completed", decision }
				: { status: "unavailable", summary: "辅助 AI 暂不可用，保存启动意图并等待证据或模型恢复。" };
		}
		const stage = `readiness_assessment_round_${additionalEvidence.length}`;
		const result = dependencies.requestAssistanceResult
			? await dependencies.requestAssistanceResult(input, stage)
			: await requestTaskAssistanceJsonObject(
					{
						modelUsagePurpose: "backlog_task_start_readiness_assessment",
						operationId: dependencies.operationId ?? card.id,
						stage,
						requestTimeoutMs: BACKLOG_TASK_START_READINESS_REQUEST_TIMEOUT_MS,
						systemPrompt: buildBacklogTaskReadinessSystemPrompt(),
						renderSystemPrompt: buildBacklogTaskReadinessSystemPrompt,
						userPrompt: JSON.stringify(input),
						questionImages: card.images,
					},
					modelDecisionSchema,
				);
		return result.status === "completed"
			? { status: "completed", decision: result.parsedJsonObject }
			: {
					status: "unavailable",
					summary: formatBacklogTaskReadinessModelUnavailableSummary(result, {
						startRequested: dependencies.startRequested,
						willAutoRetry: dependencies.willAutoRetry,
					}),
				};
	};
	for (let round = dependencies.completedReadOnlyRoundCount ?? 0; round <= 3; round++) {
		const decisionOutcome = await requestDecisionWithReason({
			task: {
				id: card.id,
				title: card.title,
				prompt: card.prompt,
				taskDescription: card.taskDescription,
				backlogTaskStartReadinessConditionsText: card.backlogTaskStartReadinessConditionsText,
				baseRef: card.baseRef,
				createdAt: card.createdAt,
				startInPlanMode: card.startInPlanMode,
				taskAgentPermissionMode: card.taskAgentPermissionMode,
			},
			evidence,
			additionalEvidence,
			remainingReadOnlyRounds: 3 - round,
		});
		if (decisionOutcome.status !== "completed") {
			return waitingForBacklogTaskReadinessEvidence(decisionOutcome.summary);
		}
		let decision = decisionOutcome.decision;
		if (decision.conclusion === "conditions_not_met" && !hasExplicitStartConditions)
			decision = {
				...waitingForBacklogTaskReadinessEvidence("任务未声明开启条件，等待核验需求漂移及其依据。"),
				readOnlyEvidenceRequests: decision.readOnlyEvidenceRequests,
			};
		if (decision.conclusion !== "waiting_for_evidence") {
			const verifiedReadOnlyReferences = new Set<string>();
			for (const entry of additionalEvidence) {
				if (!entry || typeof entry !== "object" || !("result" in entry)) continue;
				const result = entry.result;
				if (
					result &&
					typeof result === "object" &&
					"reference" in result &&
					typeof result.reference === "string" &&
					"content" in result &&
					typeof result.content === "string" &&
					!("unavailableReason" in result) &&
					(!("available" in result) || result.available === true)
				)
					verifiedReadOnlyReferences.add(result.reference);
			}
			const references = new Set(verifiedReadOnlyReferences);
			if (evidence.repositoryStateAvailable && evidence.executionRepository?.repositoryStateAvailable !== false)
				references.add("current_repository");
			if (evidence.historyCoverage === "complete" && evidence.available) references.add("creation_baseline");
			for (const line of evidence.commits?.split("\n") ?? []) {
				const commit = line.match(/^[0-9a-f]{40,64}(?= )/u)?.[0];
				if (commit) references.add(commit);
			}
			for (const task of evidence.relatedTaskSummaries) {
				if (task && typeof task === "object" && "taskId" in task && typeof task.taskId === "string")
					references.add(`task:${task.taskId}`);
			}
			if (
				!decision.evidenceReferences.length ||
				decision.evidenceReferences.some((reference) => !references.has(reference)) ||
				(evidence.historyCoverage !== "complete" &&
					!decision.evidenceReferences.some((reference) => verifiedReadOnlyReferences.has(reference))) ||
				(decision.conclusion === "revise_remaining_work" &&
					!decision.remainingWorkRevision?.currentExecutionInstructions.trim())
			)
				decision = {
					...waitingForBacklogTaskReadinessEvidence("复核缺少可核对的依据或剩余工作说明，等待定向补证。"),
					readOnlyEvidenceRequests: decision.readOnlyEvidenceRequests,
				};
			else
				return {
					...decision,
					remainingWorkRevision:
						decision.conclusion === "revise_remaining_work" ? decision.remainingWorkRevision : null,
				};
		}
		if (round === 3 || !decision.readOnlyEvidenceRequests.length || !dependencies.readEvidence)
			return { ...decision, remainingWorkRevision: null };
		// 先持久化预算占用，崩溃后不重置三轮上限；只读执行没有消息发送副作用。
		await dependencies.onReadOnlyRound?.(round + 1, additionalEvidence);
		additionalEvidence.push(...(await Promise.all(decision.readOnlyEvidenceRequests.map(dependencies.readEvidence))));
		await dependencies.onReadOnlyRound?.(round + 1, additionalEvidence);
	}
	return waitingForBacklogTaskReadinessEvidence("受限查证预算已用完，等待依赖证据发生变化。");
}
