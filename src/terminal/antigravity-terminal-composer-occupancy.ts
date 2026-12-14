import {
	locateTerminalInputBox,
	measureTerminalDisplayColumnWidth,
	type TerminalInputBoxGrammar,
	type TerminalScreenSnapshot,
} from "./terminal-input-box-reader";

// Antigravity (`agy` v1.5.30) 实测输入框语法：上下整行 U+2500 横线，首行 `> `，续行缩进 2 空格。
// 空框时不渲染占位文案，首行只含 `> `，光标固定在 `(topBoundaryLineIndex + 1, 2)`。
export const ANTIGRAVITY_TERMINAL_INPUT_BOX_GRAMMAR: TerminalInputBoxGrammar = {
	promptPrefixPattern: /^> /u,
	continuationIndentWidth: 2,
	rightMarginWidth: 2,
};

export function readAntigravityTerminalComposerOccupancy(
	snapshot: TerminalScreenSnapshot,
): "empty" | "nonempty" | "unreadable" {
	const { cursorRow, cursorColumn } = snapshot;
	if (cursorRow === undefined || cursorColumn === undefined) return "unreadable";
	const location = locateTerminalInputBox(snapshot, ANTIGRAVITY_TERMINAL_INPUT_BOX_GRAMMAR);
	if (!location) return "unreadable";
	// 只看光标确实停留在活动输入框内部时的状态，避免把滚动离屏或模态选择器误判成空框。
	if (cursorRow <= location.topBoundaryLineIndex || cursorRow >= location.bottomBoundaryLineIndex) {
		return "unreadable";
	}
	const contentLineCount = location.bottomBoundaryLineIndex - location.topBoundaryLineIndex - 1;
	if (contentLineCount > 1) return "nonempty";
	const promptLineIndex = location.topBoundaryLineIndex + 1;
	const row = snapshot.lines[promptLineIndex];
	if (!row || !ANTIGRAVITY_TERMINAL_INPUT_BOX_GRAMMAR.promptPrefixPattern.test(row.text)) {
		return "unreadable";
	}
	if (cursorRow !== promptLineIndex || cursorColumn !== 2) return "nonempty";
	const content = row.text.slice(2);
	let column = 2;
	for (const character of content) {
		if (character.trim() && !row.dimmedTextColumnRanges?.some(([start, end]) => column >= start && column < end)) {
			return "nonempty";
		}
		column += measureTerminalDisplayColumnWidth(character);
	}
	return "empty";
}
