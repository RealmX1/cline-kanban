// Antigravity 原生转录 ask_question 与持久化待答账本（agent-raised-pending-user-decisions.json）双向对账。
//
// 仅在 coverage === "complete" 时修改账本，严格遵循以下顺序：
// 1. 按精确调用身份（nativeSessionId:step:<stepIndex>:tool:<toolCallIndex>[:rev:<epoch>]）回填已有问题的终端结局
//    （内存预检已收敛的旧记录直接跳过，避免随历史增长重复读盘）；
// 2. 若无更新提问，幂等补录当前活跃或最新 ask_question（要求 liveness === "live" + 整秒底对齐 + 代次一致才判当前活体），
//    并按已确认策略 A2 将 CANCELED 与进程退出无回答统一标记为 interrupted_without_answer；
// 3. 将同一原生会话中更早仍 pending 的问题置为 superseded。
import { alignEpochMsFloorToAntigravitySecondPrecision } from "../agent-session-history/antigravity-native-transcript";
import { recoverAntigravityUserQuestionsForPendingAndHistoryWithFileChangeCache } from "../agent-session-history/antigravity-user-question-pending-and-history-file-change-cache";
import {
	type AntigravityUserQuestionTranscriptExchange,
	buildAntigravityUserQuestionTranscriptHistoryEntries,
	recoverAntigravityUserQuestionsFromKnownConversation,
	selectActiveOrLatestAntigravityUserQuestionExchange,
} from "../agent-session-history/antigravity-user-question-transcript-recovery";
import type { RuntimeAgentRaisedUserDecisionHistoryEntry, RuntimeTaskSessionSummary } from "../core/api-contract";
import { isHomeAgentSessionId } from "../core/home-agent-session";
import { resolveSessionFacets } from "../core/session-activity";
import {
	isOpenAgentRaisedPendingUserDecision,
	type PersistedAgentRaisedPendingUserDecision,
	readAgentRaisedPendingUserDecisions,
	recordAgentRaisedPendingUserDecision,
	resolveAgentRaisedUserQuestionFromAgentTerminal,
	supersedeEarlierTranscriptUserQuestions,
} from "../state/agent-raised-pending-user-decision-store";

export interface ReconcileAntigravityUserQuestionTranscriptResult {
	historyEntries: RuntimeAgentRaisedUserDecisionHistoryEntry[];
	transcriptRecoveryNotice: string | null;
	coverage: "complete" | "incomplete" | "unavailable";
	// 仅包含该任务当前开放记录的非敏感状态摘要，供实时推送唤醒前端刷新。
	ledgerRevision: string | null;
}

function buildTaskOpenDecisionLedgerRevision(
	records: readonly PersistedAgentRaisedPendingUserDecision[],
	taskId: string,
): string | null {
	const openRecords = records.filter(
		(record) => record.taskId === taskId && isOpenAgentRaisedPendingUserDecision(record),
	);
	if (openRecords.length === 0) return null;
	return openRecords
		.map(
			(record) =>
				`${record.decisionId}:${record.status}:${record.nativeToolCallOutcome ?? ""}:${record.answerDeliveryState}:${record.originRuntimeSessionIncarnationId ?? ""}`,
		)
		.join("|");
}

function existingRecordNeedsTerminalResolutionUpdate(
	existing: PersistedAgentRaisedPendingUserDecision,
	resolution: NonNullable<AntigravityUserQuestionTranscriptExchange["resolution"]>,
): boolean {
	if (resolution.resolutionKind === "answered_in_agent_terminal") {
		if (existing.status === "answered" && existing.answer?.answerSource === "agent_terminal") return false;
		if (existing.status === "answered" && existing.answerDeliveryState === "delivered") return false;
		if (existing.status === "dismissed") return false;
		return true;
	}
	if (
		resolution.resolutionKind === "interrupted_without_answer" ||
		resolution.resolutionKind === "failed_without_answer"
	) {
		return existing.status === "pending" && existing.nativeToolCallOutcome !== resolution.resolutionKind;
	}
	return existing.status === "pending";
}

export async function reconcileAntigravityUserQuestionTranscriptForTask(input: {
	workspaceId: string;
	taskId: string;
	sessionId: string;
	transcriptPath?: string | null;
	summary: RuntimeTaskSessionSummary | null;
	homeDirectoryPath?: string;
	bypassFileChangeCache?: boolean;
}): Promise<ReconcileAntigravityUserQuestionTranscriptResult> {
	const recovered = input.bypassFileChangeCache
		? await recoverAntigravityUserQuestionsFromKnownConversation({
				sessionId: input.sessionId,
				transcriptPath: input.transcriptPath,
				homeDirectoryPath: input.homeDirectoryPath,
			})
		: await recoverAntigravityUserQuestionsForPendingAndHistoryWithFileChangeCache({
				sessionId: input.sessionId,
				transcriptPath: input.transcriptPath,
				homeDirectoryPath: input.homeDirectoryPath,
			});
	const targetExchange = selectActiveOrLatestAntigravityUserQuestionExchange(recovered.exchanges);
	let existing = await readAgentRaisedPendingUserDecisions(input.workspaceId);
	let mutatedLedger = false;

	// 覆盖不足时可以展示已验证的历史，但不能据此创建待答记录或推断旧问题已解决。
	if (!isHomeAgentSessionId(input.taskId) && recovered.coverage === "complete" && targetExchange) {
		for (const exchange of recovered.exchanges) {
			if (!exchange.resolution) continue;
			const decisionSourceId = exchange.payload.decisionSourceId;
			const existingQuestion = existing.find(
				(record) =>
					record.taskId === input.taskId &&
					record.agentId === "antigravity" &&
					record.decisionId === `${input.taskId}:${decisionSourceId}` &&
					(!record.nativeConversationSessionId || record.nativeConversationSessionId === input.sessionId),
			);
			if (!existingQuestion) continue;
			if (!existingRecordNeedsTerminalResolutionUpdate(existingQuestion, exchange.resolution)) continue;
			await resolveAgentRaisedUserQuestionFromAgentTerminal(input.workspaceId, {
				taskId: input.taskId,
				resolution: exchange.resolution,
				resolvedAt: exchange.resolvedAt ?? exchange.askedAt,
				allowSupersededTranscriptAnswerRecovery: true,
			});
			mutatedLedger = true;
		}
		if (mutatedLedger) {
			existing = await readAgentRaisedPendingUserDecisions(input.workspaceId);
		}

		const targetDecisionId = `${input.taskId}:${targetExchange.payload.decisionSourceId}`;
		const hasNewerQuestion = existing.some(
			(record) =>
				record.taskId === input.taskId &&
				record.decisionId !== targetDecisionId &&
				record.nativeConversationSessionId !== input.sessionId &&
				record.askedAt > targetExchange.askedAt,
		);
		if (!hasNewerQuestion) {
			const existingTarget = existing.find((record) => record.decisionId === targetDecisionId);
			const currentFacets = input.summary ? resolveSessionFacets(input.summary) : null;
			const currentIsLive = currentFacets?.liveness === "live";
			const currentIncarnationId = input.summary?.runtimeSessionIncarnationId ?? null;
			// agy 转录 created_at 仅精确到整秒，需对 summary.startedAt 做整秒底对齐；
			// 同时要求会话仍存活（liveness === "live"）且若账本已有记录则其原活体代次须与当前代次一致，
			// 防止进程崩溃退出或同整秒重启换代被误判为仍停在活体选择器上。
			const startedAtFloorMs =
				typeof input.summary?.startedAt === "number"
					? alignEpochMsFloorToAntigravitySecondPrecision(input.summary.startedAt)
					: Number.POSITIVE_INFINITY;
			const matchesRecordedOriginIncarnation =
				!existingTarget ||
				(existingTarget.originRuntimeSessionIncarnationId !== null &&
					existingTarget.originRuntimeSessionIncarnationId === currentIncarnationId);
			const belongsToCurrentIncarnation =
				currentIsLive &&
				currentIncarnationId !== null &&
				targetExchange.askedAt >= startedAtFloorMs &&
				matchesRecordedOriginIncarnation;

			if (!existingTarget) {
				await recordAgentRaisedPendingUserDecision(input.workspaceId, {
					workspaceTaskId: input.summary?.taskConversationSessionMetadata?.workspaceTaskId,
					workspaceId: input.workspaceId,
					taskId: input.taskId,
					agentId: "antigravity",
					sessionTransport: input.summary?.sessionTransport ?? "pty_terminal",
					decisionId: targetDecisionId,
					nativeConversationSessionId: input.sessionId,
					decisionKind: "ordinary_user_question",
					questionMarkdown: targetExchange.payload.questionMarkdown,
					options: targetExchange.payload.options,
					allowsFreeformAnswer: targetExchange.payload.allowsFreeformAnswer,
					orderedQuestions: targetExchange.payload.orderedQuestions,
					askedAt: targetExchange.askedAt,
					graceDeadlineAt: input.summary?.agentSessionRuntimeReclamationEligibleAt ?? null,
					originRuntimeSessionIncarnationId:
						belongsToCurrentIncarnation && targetExchange.resolution === null ? currentIncarnationId : null,
					originTurnSequence: input.summary?.agentResponseGenerationTurnSequence ?? 0,
					sourceHarnessSignal: "antigravity:ask_question:native_transcript",
				});
				mutatedLedger = true;
			}

			const resolution =
				targetExchange.resolution ??
				(!belongsToCurrentIncarnation
					? {
							decisionSourceId: targetExchange.payload.decisionSourceId,
							sourceAgentId: "antigravity" as const,
							nativeConversationSessionId: input.sessionId,
							resolutionKind: "interrupted_without_answer" as const,
							answersForQuestions: [],
						}
					: null);
			if (
				resolution &&
				(!existingTarget || existingRecordNeedsTerminalResolutionUpdate(existingTarget, resolution))
			) {
				await resolveAgentRaisedUserQuestionFromAgentTerminal(input.workspaceId, {
					taskId: input.taskId,
					resolution,
					resolvedAt: targetExchange.resolvedAt ?? targetExchange.askedAt,
				});
				mutatedLedger = true;
			}

			const hasEarlierPendingInSameConversation = existing.some(
				(record) =>
					record.taskId === input.taskId &&
					record.agentId === "antigravity" &&
					record.status === "pending" &&
					record.nativeConversationSessionId === input.sessionId &&
					record.decisionId !== targetDecisionId &&
					record.askedAt <= targetExchange.askedAt,
			);
			if (hasEarlierPendingInSameConversation) {
				await supersedeEarlierTranscriptUserQuestions(input.workspaceId, {
					agentId: "antigravity",
					taskId: input.taskId,
					nativeConversationSessionId: input.sessionId,
					latestDecisionId: targetDecisionId,
					latestAskedAt: targetExchange.askedAt,
				});
				mutatedLedger = true;
			}
		}
		if (mutatedLedger) {
			existing = await readAgentRaisedPendingUserDecisions(input.workspaceId);
		}
	}

	return {
		historyEntries: buildAntigravityUserQuestionTranscriptHistoryEntries(input.taskId, recovered.exchanges),
		transcriptRecoveryNotice:
			recovered.coverage === "complete"
				? null
				: "部分旧问答记录暂时无法完整读取；尚不能确认是否还有未答问题，请勿根据旧终端画面重复提交答案。",
		coverage: recovered.coverage,
		ledgerRevision: buildTaskOpenDecisionLedgerRevision(existing, input.taskId),
	};
}
