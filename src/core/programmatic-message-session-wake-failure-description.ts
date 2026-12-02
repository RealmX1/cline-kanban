import type { RuntimeTaskChatSendResponse } from "./api-contract";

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
