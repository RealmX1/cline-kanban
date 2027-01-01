import { resolveLastEffectiveAgentConversationActivityObservation } from "@runtime-agent-conversation-activity-observation";
import { isNativeChatTransport } from "@runtime-agent-session-transport-selection";
import {
	deriveSessionRecentEffectiveActivityDisplayLiveness,
	isAgentAwaitingModalUserDecision,
	isParkedAwaitingDispatchedBackgroundWork,
	nativeChatInactiveReason,
	resolveSessionFacets,
} from "@runtime-session-activity";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";

// 只读展示。静默时长不参与进程判定，也不授予启动或唤醒资格。
export function nativeChatSessionStatus(
	summary: RuntimeTaskSessionSummary | null | undefined,
	now: number,
	offline = false,
	stopped = false,
) {
	if (!summary || !isNativeChatTransport(summary.agentId, summary.sessionTransport)) return null;
	const facets = resolveSessionFacets(summary);
	const { liveness, turnOwner, userTurnKind } = facets;
	const live = liveness === "live";
	const activity = resolveLastEffectiveAgentConversationActivityObservation(summary)?.observedAtMs;
	const last = activity ? `最近活动 ${new Date(activity).toLocaleString()}` : "尚无有效活动记录";
	const same = summary.agentSessionRuntimeReclamationOutcome;
	const inactive = nativeChatInactiveReason(summary);
	const review = userTurnKind === "review" ? "等待你回复 · " : "";
	const modal = isAgentAwaitingModalUserDecision(facets);
	const pending =
		userTurnKind === "question"
			? "等待回答问题"
			: userTurnKind === "permission"
				? "等待工具授权"
				: userTurnKind === "plan_review"
					? "等待审批计划"
					: "等待确认输入";
	const turnDescription = modal ? `${pending} · ` : review;
	const queued = summary.agentConversationPromptSubmissionAcceptance;
	const receipt = queued?.runtimeSessionIncarnationId === summary.runtimeSessionIncarnationId ? queued?.status : null;
	const quiet =
		live &&
		!!activity &&
		now - activity >= 15 * 60_000 &&
		turnOwner === "agent" &&
		deriveSessionRecentEffectiveActivityDisplayLiveness(summary, now, { activeWindowMs: 15 * 60_000 }) === "quiet";
	function status(label: string, detail: string, block: string | null, canResume = false, canCheckWake = false) {
		return {
			quiet,
			label,
			detail: [detail, last].filter(Boolean).join(" · "),
			block,
			canResume,
			canCheckWake,
			modal,
			live,
		};
	}
	if (offline) return status("连接中断", "等待重连", "连接恢复后重新核验");
	if (liveness === "starting" || liveness === "retrying") return status("正在连接", "", "请等待原会话就绪。");
	if (!live) {
		if (inactive === "verifying") return status("正在核验退出", "", "尚未确认原进程和子进程退出，请重新检查。");
		const resume = Boolean(summary.agentNativeConversationSessionIdentity?.nativeSessionId);
		if (stopped || liveness === "interrupted") return status("已停止", "", "请显式恢复原会话后再发送。", resume);
		if (liveness === "failed")
			return status("会话失败", summary.warningMessage ?? "", "请核对失败原因后重试。", resume);
		if (inactive === "reclaimed" && same && same.completedAt !== null) {
			const idle = same.reclamationTrigger === "response_generation_grace_period_expired";
			return status(
				`${turnDescription}已回收`,
				(idle ? "空闲回收 " : "后台等待到期 ") + new Date(same.completedAt).toLocaleString(),
				"原进程已退出，草稿会保留。",
				resume,
				idle && resume && !modal,
			);
		}
		return status(
			liveness === "none" ? "未启动" : `${turnDescription}已退出`,
			"",
			"原进程不在线，请先恢复原会话。",
			resume && liveness === "exited",
		);
	}
	if (modal) return status(pending, "", "请先处理上方待办。");
	if (isParkedAwaitingDispatchedBackgroundWork(summary)) return status("等待后台工作", "", "后台工作尚未结束。");
	if (receipt === "pending") return status("等待原生接收", "", "正在核验本次投递，请勿重复发送。");
	if (receipt === "unconfirmed") return status("送达待核实", "", "请先核对原生记录，避免重复执行。");
	if (turnOwner === "agent") {
		const duration = activity ? Math.max(0, Math.floor((now - activity) / 60000)) : null;
		return status(
			quiet && duration !== null ? `静默 ${duration || "不足 1"} 分钟` : "正在工作",
			"文字消息将排队",
			null,
		);
	}
	return status("等待你回复", "可输入", null);
}
