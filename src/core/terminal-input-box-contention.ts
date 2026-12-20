// 同一争用原因码可能来自不同读屏证据。只传固定说明，不把终端里的文字带进回执或监控。
export const TERMINAL_INPUT_BOX_FAILURE_NOTES = {
	draft: "终端有尚未提交的输入，消息没有写入。请先检查草稿。",
	unverified: "无法区分终端界面提示和未发送的草稿，消息没有写入。",
	unreadable: "无法可靠读取终端输入框，消息没有写入。",
} as const;

export function isTerminalInputBoxContention(reason: string | null | undefined): boolean {
	return reason === "human_terminal_contention_timeout" || reason === "terminal_input_box_contended_but_unstashable";
}
