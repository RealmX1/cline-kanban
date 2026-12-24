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
	keyboardOnly = false,
): VoiceSource | undefined {
	if (!after.trim()) return undefined;
	if (!original) return previous && !typed && before !== after ? { ...previous, composed: true } : previous;
	const combined = [previous?.original, original].filter(Boolean).join("\n");
	// 正常录音由输入组件先检查剩余空间。并发输入等意外越界时仍须保证草稿可读，且不能把残缺依据标为纯语音。
	if (combined.length > maximum) return { original: combined.slice(0, maximum), composed: true };
	return {
		original: combined,
		composed: previous?.composed ?? (!!before.trim() && !keyboardOnly),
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
	if (!(event instanceof InputEvent) || event.dataTransfer) return false;
	// 整段自动改写和部分手机剪贴板可能只报告替换或普通插入。缺少组合输入证据时不信任批量文字。
	if (event.inputType === "insertText" && event.isComposing) return true;
	if (event.inputType === "insertText" || event.inputType === "insertReplacementText") {
		if (!event.data) return false;
		// 手机候选词、滑行输入和自动更正可能整词上屏，限浏览器可信的短词。
		return (
			(event.inputType === "insertText" && /^.$/su.test(event.data)) ||
			(event.isTrusted && /^(?:[\p{L}\p{M}'’-]{1,24}|[。. ]{1,2})$/u.test(event.data))
		);
	}
	return (
		event.inputType.startsWith("delete") ||
		/^(?:insertCompositionText|insertFromComposition|insertFromDictation|insertParagraph|insertLineBreak)$/u.test(
			event.inputType,
		)
	);
}
