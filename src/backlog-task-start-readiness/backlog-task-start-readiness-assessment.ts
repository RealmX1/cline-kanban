import type { RuntimeBoardCard } from "../core/api-contract";
import {
	type BacklogTaskStartReadinessDecision,
	backlogTaskStartReadinessDecisionSchema,
} from "../core/backlog-task-start-readiness-contract";
import { auxiliaryAiSystemPromptDefaults } from "../model-provider-access/auxiliary-ai-system-prompts";
import { requestTaskAssistanceJsonObject } from "../model-provider-access/task-assistance-model-provider-routing";

export const BACKLOG_TASK_START_READINESS_RECENT_TASK_MAXIMUM_AGE_MS = 24 * 60 * 60 * 1000;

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
		requestDecision?: (input: unknown) => Promise<BacklogTaskStartReadinessDecision | null>;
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
	const requestDecision =
		dependencies.requestDecision ??
		(async (input) => {
			const result = await requestTaskAssistanceJsonObject(
				{
					modelUsagePurpose: "backlog_task_start_readiness_assessment",
					operationId: dependencies.operationId ?? card.id,
					stage: `readiness_assessment_round_${additionalEvidence.length}`,
					requestTimeoutMs: 30000,
					systemPrompt: auxiliaryAiSystemPromptDefaults.backlog_task_start_readiness_assessment,
					userPrompt: JSON.stringify(input),
					questionImages: card.images,
				},
				backlogTaskStartReadinessDecisionSchema,
			);
			return result.status === "completed" ? result.parsedJsonObject : null;
		});
	for (let round = dependencies.completedReadOnlyRoundCount ?? 0; round <= 3; round++) {
		let decision = await requestDecision({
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
		if (!decision)
			return waitingForBacklogTaskReadinessEvidence("辅助 AI 主备暂不可用，保存启动意图并等待证据或模型恢复。");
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
				(decision.conclusion === "revise_remaining_work" && !decision.remainingWorkRevision)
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
