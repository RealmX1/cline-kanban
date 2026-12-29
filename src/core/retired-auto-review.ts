import type { RuntimeBoardCard, RuntimeTaskChatSendRequest } from "./api-contract";

export const RETIRED_AUTO_REVIEW_DONE_MESSAGE = "自动评审已退役，未继续自动结案。请刷新页面后手动操作。";
export const LEGACY_GIT_ACTION_MESSAGE = "旧版 Git 快捷请求无法区分手动与自动操作，未投递。请刷新页面后重试。";

export function isRetiredAutoReviewCompletion(initiator: unknown): boolean {
	return (
		initiator === "web_ui_client_automation_auto_review_commit_mode_completion" ||
		initiator === "web_ui_client_automation_auto_review_pull_request_mode_completion"
	);
}

// 只判断新旧快捷协议，不证明用户授权。跨实例投递会在标签前加设备和发起方。
export function isIncompatibleGitAction(
	input: Pick<RuntimeTaskChatSendRequest, "deliveryOrigin" | "manualGitAction">,
): boolean {
	const action =
		input.deliveryOrigin?.messageType === "task_action"
			? input.deliveryOrigin.sourceLabel?.split(" · ").at(-1)
			: undefined;
	return action === "commit" || action === "pr"
		? input.manualGitAction !== action
		: input.manualGitAction !== undefined;
}

// 冻结请求仍按原值计算指纹。只在应用到看板时移除旧设置，保持时间戳与其他字段不变。
export function withoutRetiredAutoReview(card: RuntimeBoardCard): RuntimeBoardCard {
	if (!("autoReviewEnabled" in card || "autoReviewMode" in card)) return card;
	const { autoReviewEnabled: _enabled, autoReviewMode: _mode, ...active } = card;
	return active;
}
