import { orderedCodexQuestions } from "../agent-conversation/codex-native-question-history";
import { identity } from "./records";

export { identity } from "./records";

import type { CockpitDelivery, CockpitItem, CockpitRow, RuntimeBoardCard } from "../core/api-contract";
import type { PendingItem } from "../dispatched-work-monitoring/pending-item";
import { isPendingUserDecisionAnswerDefinitelyNotSubmitted } from "../server/agent-raised-pending-user-decision-answer-delivery-reconciliation";
import {
	type PersistedAgentRaisedPendingUserDecision as Decision,
	resolveAgentRaisedPendingUserDecisionOrderedQuestions,
} from "../state/agent-raised-pending-user-decision-store";

export function base(
	source: CockpitItem["source"],
	instanceId: string | null,
	sourceId: string,
	occurrence: string,
	revision: string,
	observedAt: number,
): CockpitItem {
	const itemId = identity(source, sourceId);
	const occurrenceId = identity(itemId, occurrence);
	return {
		source,
		comments: [],
		draft: null,
		sourceRef: { instanceId, kind: source, sourceId, version: revision },
		itemId,
		occurrenceId,
		revision,
		observedAt,
		href: `/?view=cockpit&item=${itemId}&occ=${occurrenceId}&rev=${revision}`,
		handlingVersion: identity(occurrenceId, "open"),
		handling: null,
		sourceStatus: "未知",
		section: "notice",
		workspaceId: null,
		taskId: null,
		taskCreatedAt: null,
		conversationSessionId: null,
		headline: "",
		waitingOn: null,
		deliveryOutcome: "not_applicable",
		detectedAt: null,
		firstDetectedAt: null,
		earliestSignAt: null,
		revisitAt: null,
		questionId: null,
		question: null,
		recommendation: null,
		risk: null,
		confidence: null,
		nextStep: null,
		evidence: [],
		capabilities: [],
		orderedQuestions: [],
	};
}

export function row(item: CockpitItem): CockpitRow {
	const {
		itemId,
		occurrenceId,
		revision,
		section,
		handlingVersion,
		source,
		workspaceId,
		taskId,
		taskCreatedAt,
		conversationSessionId,
		headline,
		waitingOn,
		deliveryOutcome,
		detectedAt,
		revisitAt,
		href,
	} = item;
	return {
		itemId,
		occurrenceId,
		revision,
		section,
		handlingVersion,
		source,
		workspaceId,
		taskId,
		taskCreatedAt,
		conversationSessionId,
		monitorHandback: item.monitorHandback,
		missingInstanceId: item.missingInstanceId,
		conflictId: item.conflictId,
		eventAt: item.eventAt,
		askedAt: item.askedAt,
		questionPurpose: item.questionPurpose,
		pendingReturn: item.pendingReturn,
		headline: headline.slice(0, 160),
		waitingOn,
		deliveryOutcome,
		detectedAt,
		revisitAt,
		href,
	};
}

function monitorDelivery(item: PendingItem): CockpitDelivery {
	if (item.source.kind !== "rule" || item.source.ruleId !== "message_not_delivered") return "not_applicable";
	switch (item.facts.variant) {
		case "outbound":
			return item.facts.deliveryOutcome === "not_delivered" ? "not_delivered" : "unknown";
		case "proven_not_written":
		case "blocked_by_unsent_draft":
		case "execution_result_not_submitted":
			return "not_delivered";
		case "queued_but_target_session_gone":
		case "queued_while_target_silent":
		case "queued_while_target_looks_idle":
			return "pending";
		default:
			return "unknown";
	}
}

const statuses = {
	open: "未处理",
	temporarily_handled: "已临时处置",
	converted_to_task: "已转成任务",
	closed: "已关闭",
	unknown: "未知",
};
const parties = { user: "你", chief_of_staff: "全局 Agent", task_agent: "任务 agent" };

export function monitoringItem(p: PendingItem, instanceId: string | null, now: number): CockpitItem {
	const { workspaceId, taskId, conversationSessionId, taskCreatedAt } = p.subject;
	const {
		id,
		reopenedGeneration,
		source,
		subject,
		headline,
		category,
		decision,
		waitingOn,
		evidence,
		occurrenceCount,
		lastOccurrenceKey,
	} = p;
	const version = identity(
		subject,
		source,
		headline,
		category,
		decision,
		waitingOn,
		evidence,
		p.facts,
		p.status,
		p.temporaryAction,
		p.closure,
		p.suggestedNextStep,
	);
	const item = base(
		"monitor",
		instanceId,
		identity(id, reopenedGeneration ?? "initial"),
		identity(lastOccurrenceKey, occurrenceCount),
		version,
		now,
	);
	const needsUser =
		p.status === "open" && category === "decision" && waitingOn?.party === "user" && !!decision?.question.trim();
	const rule = source.kind === "rule" ? source.ruleId : source.patrolRunId;
	const deliveryOutcome = monitorDelivery(p);
	return {
		...item,
		monitorHandback:
			source.kind === "rule" &&
			source.ruleId === "message_not_delivered" &&
			(p.facts.variant === "execution_result_not_submitted" ||
				p.facts.variant === "execution_result_delivery_unknown")
				? true
				: undefined,
		workspaceId,
		taskId,
		conversationSessionId,
		taskCreatedAt,
		section:
			p.status === "closed" || p.status === "converted_to_task"
				? "handled"
				: needsUser
					? "pending"
					: category === "decision" && (!waitingOn || !decision?.question.trim() || p.status === "unknown")
						? "review"
						: "notice",
		headline,
		waitingOn: waitingOn ? parties[waitingOn.party] : null,
		sourceStatus: statuses[p.status],
		confidence: { certain: "确定", likely: "多半", unsure: "拿不准" }[p.confidence],
		questionId: needsUser ? item.occurrenceId : null,
		question: decision?.question ?? null,
		recommendation: [decision?.recommendedAnswer, decision?.rationale].filter(Boolean).join(" · ") || null,
		risk:
			[
				deliveryOutcome === "unknown" ? "结果未知，请勿重发" : null,
				p.closure?.basis === "aged_out" ? "超出观察窗，是否解决未知" : null,
				!reopenedGeneration && occurrenceCount > 1 ? "历史发生的关闭分界未核实" : null,
			]
				.filter(Boolean)
				.join(" · ") || null,
		detectedAt: p.detectedAt,
		firstDetectedAt: p.firstDetectedAt,
		earliestSignAt: p.earliestSignAt,
		deliveryOutcome,
		nextStep: deliveryOutcome === "unknown" ? "请先核对接收方的记录。" : p.suggestedNextStep,
		evidence: [
			{
				partId: "origin",
				label: source.kind === "rule" ? "监控规则" : "巡查",
				text: source.kind === "rule" ? `${rule} · ${source.originIncidentCode}` : rule,
			},
			...evidence.map((e) => ({
				partId: identity(e.kind, e.locator),
				label: "依据",
				text: e.note ?? (e.kind === "command" ? "命令记录" : e.kind === "file" ? "文件记录" : "会话消息"),
			})),
			{
				partId: "action",
				label: "临时处置",
				text:
					p.temporaryAction.state === "none"
						? "未处置"
						: `${p.temporaryAction.description} · ${p.temporaryAction.outcome}`,
			},
		],
	};
}

export function nativeItem(decision: Decision, instanceId: string | null, now: number): CockpitItem {
	const questions = resolveAgentRaisedPendingUserDecisionOrderedQuestions(decision);
	const { workspaceId, taskId, decisionId, askedAt, questionMarkdown, decisionKind, answerDeliveryState } = decision;
	const item = base(
		"native",
		instanceId,
		identity(workspaceId, taskId, decisionId, decision.nativeConversationSessionId, askedAt),
		decisionId,
		identity(decisionId, decision.binding, decisionKind, questionMarkdown, questions),
		now,
	);
	const lastAttempt = decision.answerDeliveryAttempts?.at(-1);
	const deliveryOutcome: CockpitDelivery =
		answerDeliveryState === "delivery_failed" &&
		lastAttempt?.originalReceipt &&
		isPendingUserDecisionAnswerDefinitelyNotSubmitted(lastAttempt.originalReceipt)
			? "not_delivered"
			: answerDeliveryState === "delivered"
				? "delivered"
				: answerDeliveryState === "not_answered"
					? "not_applicable"
					: answerDeliveryState === "answer_recorded" || answerDeliveryState === "delivery_in_progress"
						? "pending"
						: "unknown";
	const returned = decision.cockpitAnswer?.action.kind === "returnQuestion";
	const answered = decision.status === "answered" || returned;
	const confirmed = decision.answer?.answerSource === "agent_terminal";
	const original = decision.cockpitAnswer?.receipt;
	return {
		...item,
		workspaceId,
		taskId,
		conversationSessionId: taskId,
		askedAt,
		missingInstanceId:
			!returned && !confirmed && decision.cockpitAnswer?.actor.instanceId === null ? true : undefined,
		taskCreatedAt: decision.binding?.taskCreatedAt ?? null,
		draft: decision.pendingAnswerDraft ?? null,
		section: answered ? "handled" : decisionKind === "tool_permission_request" ? "review" : "pending",
		questionId: identity(item.itemId, decisionId),
		question: questionMarkdown,
		headline: questionMarkdown || questions[0]?.questionMarkdown || "待核对的提问",
		waitingOn: answered ? null : "你",
		detectedAt: null,
		orderedQuestions: questions,
		sourceStatus: returned ? "已退回" : answered ? "已回答" : "等待回答",
		deliveryOutcome,
		risk:
			deliveryOutcome === "unknown"
				? "结果未知，请勿重发"
				: decisionKind === "tool_permission_request"
					? "工具许可，请回原处确认。"
					: !decision.binding
						? "任务代际尚未核实，仅供查看。"
						: decision.reclaimedAt && !answered
							? "提交将尝试恢复原会话。"
							: null,
		handling: returned
			? "已标注问题并退回提问方"
			: confirmed
				? original
					? decision.cockpitAnswer?.actor.instanceId === null
						? "已由终端确答取代，原提交不能作为原话证据"
						: "已由终端确答取代原提交"
					: "已从终端回答"
				: decision.answerHandledConfirmation
					? "本人已确认处理"
					: answered
						? original?.channel === "conversation"
							? "已从对话回答"
							: original
								? "已从驾驶舱回答"
								: "已从面板回答"
						: null,
		handlingVersion:
			(!confirmed && original?.handlingVersion) || identity(decision.status, decision.answer?.answeredAt),
		evidence: [
			{ partId: "asked", label: "提问时间", text: new Date(askedAt).toISOString() },
			{ partId: "type", label: "类型", text: decisionKind === "ordinary_user_question" ? "原生提问" : "工具许可" },
		],
	};
}

export function codexQuestionItem(
	workspaceId: string,
	card: RuntimeBoardCard,
	sessionId: string,
	instanceId: string | null,
	now: number,
	askedAt: number,
	decisionId: string,
	questions: Parameters<typeof orderedCodexQuestions>[0],
): CockpitItem {
	const item = base(
		"native",
		instanceId,
		identity(workspaceId, card.id, card.createdAt, sessionId, decisionId),
		decisionId,
		identity(decisionId, questions),
		now,
	);
	return {
		...item,
		workspaceId,
		taskId: card.id,
		taskCreatedAt: card.createdAt,
		conversationSessionId: sessionId,
		askedAt,
		section: "pending",
		sourceStatus: "等待会话作答",
		waitingOn: "你",
		headline: questions[0]?.question ?? "Codex 提问",
		orderedQuestions: orderedCodexQuestions(questions),
		risk: "请回到任务中的 Codex 会话回答。此处仅供查看。",
	};
}

export function reviewItem(
	workspaceId: string,
	card: RuntimeBoardCard,
	sessionId: string,
	instanceId: string | null,
	now: number,
): CockpitItem {
	const item = base(
		"review",
		instanceId,
		identity(workspaceId, card.id, card.createdAt),
		sessionId,
		identity(card.id, card.createdAt, sessionId, card.title),
		now,
	);
	return {
		...item,
		workspaceId,
		taskId: card.id,
		taskCreatedAt: card.createdAt,
		conversationSessionId: sessionId,
		section: "review",
		headline: card.title || "待核对的交回",
		sourceStatus: "Review",
		risk: "未找到明确交给你的问题，不计入待决。",
	};
}
