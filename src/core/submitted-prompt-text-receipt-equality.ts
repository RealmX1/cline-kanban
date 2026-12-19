// 投递回执与原生接受证据的正文判等：只抹平终端与转录之间的换行风格和首尾空白，内部空白逐字保留。
// 调用方须先按来源还原 harness 包装（Claude 见 claude-code-pasted-content-wrapper-unwrapping.ts）。
// 不做近似匹配：这里的判等结论会把一条投递记成已送达，宁可漏认、不可错认。
export function normalizeSubmittedPromptTextForReceiptEquality(text: string): string {
	return text.replace(/\r\n?/g, "\n").trim();
}

export function listNormalizedSubmittedPromptTextCandidatesForAgentReceiptMatching(
	nativeSubmittedPromptText: string,
	options?: { agentId?: string | null },
): string[] {
	const normalizedNative = normalizeSubmittedPromptTextForReceiptEquality(nativeSubmittedPromptText);
	// Antigravity (`agy --mode=plan`) 在 TUI 交互提交时会自动在转录正文前附加一层 `/plan `
	// （与 SQLite steps[0] 证据及 backlog 初始启动补证口径一致，不排斥原正文已以 `/plan ` 开头）。
	if (options?.agentId === "antigravity" && normalizedNative.startsWith("/plan ")) {
		return [normalizedNative, normalizedNative.slice("/plan ".length)];
	}
	// Codex 可能消费发送时的 /plan 命令。只允许从原生正文补回一层命令，不剥离原生消息里的正文。
	if (options?.agentId === "codex" && normalizedNative) return [normalizedNative, `/plan ${normalizedNative}`];
	return [normalizedNative];
}

export function areSubmittedPromptTextsEqualForReceiptConfirmation(
	nativeSubmittedPromptText: string | undefined,
	receiptPromptText: string | undefined,
	options?: { agentId?: string | null },
): boolean {
	if (nativeSubmittedPromptText === undefined || receiptPromptText === undefined) return false;
	const normalizedReceipt = normalizeSubmittedPromptTextForReceiptEquality(receiptPromptText);
	return listNormalizedSubmittedPromptTextCandidatesForAgentReceiptMatching(
		nativeSubmittedPromptText,
		options,
	).includes(normalizedReceipt);
}
