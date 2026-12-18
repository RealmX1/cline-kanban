import type { RuntimeTaskChatSendResponse } from "./api-contract";
import type { InactivityReclaimedTaskSessionProgrammaticWakeOutcome } from "./session-activity";

// 程序化消息发往不在跑的会话、没能唤醒时，写进投递账本的一句说明（本机 CLI 与跨实例投递共用）。
// 会话不在跑时投递侧恒有一句「没在运行」，账本只取其一就会吞掉唤醒原因，所以两句并列记。
export function describeProgrammaticMessageSessionWakeFailure(
	sessionWake: RuntimeTaskChatSendResponse["programmaticMessageSessionWake"],
): string | undefined {
	if (!sessionWake || sessionWake.outcome === "woken" || sessionWake.outcome === "already_live") return undefined;
	return `目标会话不在运行，未唤醒：${sessionWake.error ?? sessionWake.reason ?? sessionWake.outcome}`;
}

export function joinTaskMessageDeliveryFailureDetail(
	deliveryFailureDetail: string | undefined,
	sessionWake: RuntimeTaskChatSendResponse["programmaticMessageSessionWake"],
): string | undefined {
	return (
		[deliveryFailureDetail, describeProgrammaticMessageSessionWakeFailure(sessionWake)]
			.filter((part): part is string => Boolean(part))
			.join("；") || undefined
	);
}

// 用户点了发送、会话不在跑又没能唤醒时，直接显示给用户的一句话：说清为什么没发出去、下一步做什么。
export function describeHumanMessageSessionWakeFailure(
	wake: InactivityReclaimedTaskSessionProgrammaticWakeOutcome,
): string | null {
	if (wake.outcome === "woken" || wake.outcome === "already_live") return null;
	if (wake.outcome === "failed") return `会话没在运行，自动恢复失败：${wake.error}`;
	switch (wake.reason) {
		case "explicitly_stopped":
			return "这个会话是手动停止的，没有自动恢复。点 Restart 恢复后再发送。";
		case "task_execution_prohibited":
			return "任务已结案、搁置或正在迁移，不能恢复会话。";
		case "main_session_handover_suspending_automatic_actions":
			return "主会话正在交接，交接完成后再发送。";
		case "project_consolidation_pending":
			return "项目正在合并，合并完成后再发送。";
		case "agent_session_never_launched":
		case "session_not_found":
			return "这个会话还没有启动过，请先启动任务。";
		case "agent_session_still_live":
			return null;
		default:
			return `会话没在运行，也没能自动恢复（${wake.reason}）。点 Restart 恢复后再发送。`;
	}
}
