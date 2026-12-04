// 投递回执与原生接受证据的正文判等：只抹平终端与转录之间的换行风格和首尾空白，内部空白逐字保留。
// 调用方须先按来源还原 harness 包装（Claude 见 claude-code-pasted-content-wrapper-unwrapping.ts）。
// 不做近似匹配：这里的判等结论会把一条投递记成已送达，宁可漏认、不可错认。
export function normalizeSubmittedPromptTextForReceiptEquality(text: string): string {
	return text.replace(/\r\n?/g, "\n").trim();
}

export function areSubmittedPromptTextsEqualForReceiptConfirmation(
	nativeSubmittedPromptText: string | undefined,
	receiptPromptText: string | undefined,
): boolean {
	if (nativeSubmittedPromptText === undefined || receiptPromptText === undefined) return false;
	return (
		normalizeSubmittedPromptTextForReceiptEquality(nativeSubmittedPromptText) ===
		normalizeSubmittedPromptTextForReceiptEquality(receiptPromptText)
	);
}
