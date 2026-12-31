import { applyHandling } from "../cockpit/handling";
import { nativeItem } from "../cockpit/projection";
import { matchesQuestionOwner, readQuestions } from "../cockpit/questions";
import { readHandlingRecords } from "../cockpit/records";
import type { RuntimeAgentRaisedDecisionQuestion, RuntimeTaskSessionSummary } from "../core/api-contract";
import {
	isAgentAwaitingModalUserDecision,
	resolveInactivityReclaimedAgentSessionWakeEligibility,
	resolveSessionFacets,
} from "../core/session-activity";
import {
	type PersistedAgentRaisedPendingUserDecision,
	readAgentRaisedPendingUserDecisions,
} from "../state/agent-raised-pending-user-decision-store";
import { listWorkspaceIndexEntries } from "../state/workspace-state";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";

type Target = { taskId: string; taskCreatedAt: number; session: RuntimeTaskSessionSummary };
type Waiting = { text: string; fields: string[] };

/** 模态待答会阻止程序投递唤醒，但不妨碍只读展示。本函数绝不用于决定唤醒或派送资格。 */
function matchesNative(d: PersistedAgentRaisedPendingUserDecision, target: Target) {
	const { session, taskId, taskCreatedAt } = target;
	if (
		d.binding?.workspaceTaskId !== taskId ||
		d.binding.taskCreatedAt !== taskCreatedAt ||
		d.binding.conversationSessionId !== session.taskId ||
		d.taskId !== session.taskId ||
		!d.agentId ||
		d.agentId !== session.agentId
	)
		return false;
	const { liveness } = resolveSessionFacets(session);
	if (!d.nativeConversationSessionId)
		return (
			liveness === "live" &&
			d.reclaimedAt === null &&
			!!d.originRuntimeSessionIncarnationId &&
			d.originRuntimeSessionIncarnationId === session.runtimeSessionIncarnationId
		);
	const identity = session.agentNativeConversationSessionIdentity;
	if (identity?.sourceAgentId !== d.agentId || identity.nativeSessionId !== d.nativeConversationSessionId)
		return false;
	if (liveness === "live") return true;
	// reclaimedAt 在尝试回收前就可能写入。还要核实同代的实际回收结果，不能由标记推断已回收。
	const outcome = session.agentSessionRuntimeReclamationOutcome;
	if (
		liveness !== "exited" ||
		!outcome ||
		(d.originRuntimeSessionIncarnationId &&
			d.originRuntimeSessionIncarnationId !== session.runtimeSessionIncarnationId) ||
		d.reclaimedAt === null ||
		d.reclaimedAt < d.askedAt ||
		d.reclaimedAt > outcome.attemptedAt ||
		d.sessionTransport !== outcome.sessionTransport
	)
		return false;
	const wake = resolveInactivityReclaimedAgentSessionWakeEligibility(session);
	return wake.eligible || wake.reason === "awaiting_modal_user_decision";
}

/** 仅输出题面，所有选项和附加说明仍须参与整组过滤。本人草稿、评论和回答不属于问题。 */
function question(label: string, body: string, questions: RuntimeAgentRaisedDecisionQuestion[]): Waiting {
	const fields = [body];
	const prompts = new Set<string>();
	for (const q of questions) {
		fields.push(q.headerMarkdown ?? "", q.questionMarkdown, q.recommendation?.reason ?? "");
		for (const o of q.options) fields.push(o.label, o.description ?? "", o.previewText ?? "");
		for (const d of q.dimensions ?? []) {
			fields.push(d.name);
			for (const o of d.options) fields.push(o.pro, o.con);
		}
		if (q.questionMarkdown.trim()) prompts.add(q.questionMarkdown);
	}
	return { text: label + " · " + ([...prompts].join("；") || body || "具体问题未知"), fields };
}

/** 只读本项目，不走驾驶舱刷新时的回执对账。审核列本身不能证明需要本人作答。 */
export async function readTrialWaiting(
	project: { instanceId: string; workspaceId: string },
	targets: readonly Target[],
) {
	const result = new Map<string, Waiting>();
	if (!targets.length) return result;
	const { workspaceId, instanceId } = project;
	const registered = (await listWorkspaceIndexEntries({ requireCompleteRead: true })).find(
		(entry) => entry.workspaceId === workspaceId,
	);
	if (!registered) throw new Error("无法核实提问所属项目");
	const [operations, decisions] = await Promise.all([
		createTaskConversationSessionOperationStore().read({ workspaceId, workspacePath: registered.repoPath }),
		readAgentRaisedPendingUserDecisions(workspaceId, { requireCompleteRead: true }),
	]);
	const stopped = new Set(operations.explicitlyStoppedSessionIds);
	const sessions = new Map<string, Target>();
	for (const target of targets) {
		const { session, taskId } = target;
		if (stopped.has(taskId) || stopped.has(session.taskId)) continue;
		sessions.set(session.taskId, target);
		const facets = resolveSessionFacets(session);
		if (facets.turnOwner === "user" && facets.liveness === "live" && isAgentAwaitingModalUserDecision(facets)) {
			const label =
				facets.userTurnKind === "plan_review"
					? "等待你审核计划"
					: facets.userTurnKind === "permission"
						? "等待你确认工具使用权限"
						: facets.userTurnKind === "question"
							? "等待你回答问题"
							: "等待你补充输入";
			result.set(taskId, { text: label + "，具体内容未知", fields: [] });
		}
	}
	const now = Date.now();
	const asks = readQuestions(workspaceId, instanceId, now);
	const handled = asks.length || decisions.length ? readHandlingRecords() : [];
	const pending = new Map<string, { at: number; fact: Waiting }>();
	const remember = (target: Target, at: number, fact: Waiting) => {
		if (at >= target.taskCreatedAt && at <= now && (pending.get(target.taskId)?.at ?? -1) < at)
			pending.set(target.taskId, { at, fact });
	};
	for (const d of decisions) {
		const target = sessions.get(d.taskId);
		if (!target || d.workspaceId !== workspaceId || !matchesNative(d, target)) continue;
		if (
			d.status !== "pending" ||
			d.answerDeliveryState !== "not_answered" ||
			d.nativeToolCallOutcome ||
			d.supersededByDecisionId ||
			d.answer ||
			d.cockpitAnswer
		)
			continue;
		const item = applyHandling(nativeItem(d, instanceId, now), handled, now);
		if (item.section === "handled" || !item.waitingOn) continue;
		const fact = question(
			item.section === "held"
				? "你已留待稍后回答"
				: d.decisionKind === "tool_permission_request"
					? "等待你确认工具使用权限"
					: "等待你回答",
			d.questionMarkdown,
			item.orderedQuestions,
		);
		if (d.orderedQuestions?.length)
			for (const o of d.options) fact.fields.push(o.label, o.description ?? "", o.previewText ?? "");
		remember(target, d.askedAt, fact);
	}
	for (const { item, owner } of asks) {
		const target = sessions.get(owner.sessionId);
		if (
			!target ||
			item.historical ||
			owner.workspaceId !== workspaceId ||
			owner.taskId !== target.taskId ||
			owner.taskCreatedAt !== target.taskCreatedAt ||
			!matchesQuestionOwner(owner, target.session, true) ||
			!item.question ||
			item.askedAt == null
		)
			continue;
		applyHandling(item, handled, now);
		// 历史已答项不能消除当前模态等待。只有有效的待答题面才覆盖实时类别。
		if (item.section === "pending" || item.section === "held")
			remember(
				target,
				item.askedAt,
				question(item.section === "held" ? "你已留待稍后回答" : "等待你回答", item.question, item.orderedQuestions),
			);
	}
	for (const [taskId, { fact }] of pending) result.set(taskId, fact);
	return result;
}
