import { TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH } from "@runtime-contract";

export type VoiceSource = { original: string; composed: boolean };

// 已存在的文字来源未知、粘贴、拖放或程序填入时，保守地将整条标为拼接。
export function editVoice(
	previous: VoiceSource | undefined,
	before: string,
	after: string,
	original?: string,
	typed = false,
	maximum = TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH,
): VoiceSource | undefined {
	if (!after.trim()) return undefined;
	if (!original) return previous && !typed && before !== after ? { ...previous, composed: true } : previous;
	const combined = [previous?.original, original].filter(Boolean).join("\n");
	// 正常录音由输入组件先检查剩余空间。并发输入等意外越界时仍须保证草稿可读，且不能把残缺依据标为纯语音。
	if (combined.length > maximum) return { original: combined.slice(0, maximum), composed: true };
	return {
		original: combined,
		composed: previous?.composed ?? !!before.trim(),
	};
}
/** null 表示原文超限，调用方应分别保留两份。 */
export function joinVoice(first?: VoiceSource, second?: VoiceSource) {
	const original = [first?.original, second?.original].filter(Boolean).join("\n");
	if (original.length > TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH) return null;
	return original ? { original, composed: true } : undefined;
}
export function keyboardEdit(event: Event) {
	// 撤销与重做可能跨过清空或发送边界恢复粘贴内容，不为历史文字补写本人证据。
	return (
		event instanceof InputEvent &&
		!event.dataTransfer &&
		(event.inputType.startsWith("delete") ||
			/^(?:insertText|insertCompositionText|insertFromComposition|insertFromDictation|insertReplacementText|insertParagraph|insertLineBreak)$/u.test(
				event.inputType,
			))
	);
}
