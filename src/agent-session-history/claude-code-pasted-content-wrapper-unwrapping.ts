// Claude Code 2.1.330 起，bracketed paste 进入输入框的文本会被包成
//
//   \n\n<pasted_content id="hhhh">\n<原文>\n</pasted_content id="hhhh">\n
//
// 原生转录的 user 记录与 UserPromptSubmit hook 的 `prompt` 都带这层包装，而 argv 启动 prompt 不带。
// Kanban 的 PTY 投递正是 bracketed paste，所以读取 Claude 用户正文的每一处都必须先解包，否则
// 正文比对（提交确认、自动续接、问题答复核验、统计、草稿用量）全部失效。
//
// 语法逐行移植自 Claude Code 2.1.332 二进制中的 `c_t`（切分）与 `oWe`（还原）：
// - id 恰为 4 位小写 hex，开标签紧跟 `">\n`；闭标签为 `\n</pasted_content id="同一 id">`；
// - 开标签前、闭标签后各吸收至多 2 个换行（即插入时 Claude 自己加的换行）；
// - 一条消息可含多块，块与键入文字交替；未闭合的开标签终止切分，其后原样保留；
// - 非 hex 或格式不符的字面量原样保留，不含任何块的文本原样返回。
//
// id 在同一会话内固定（实测一个会话始终是同一个值），**不得**用作消息身份或去重依据。
// 只对 Claude 来源调用：其他 agent 的正文里出现同样的字面量时是用户原文，不能改写。

const CLAUDE_CODE_PASTED_CONTENT_OPENING_TAG_PREFIX = '<pasted_content id="';
const CLAUDE_CODE_PASTED_CONTENT_OPENING_TAG_SUFFIX = '">\n';
const CLAUDE_CODE_PASTED_CONTENT_ID_LENGTH = 4;
const CLAUDE_CODE_PASTED_CONTENT_MAXIMUM_ABSORBED_SURROUNDING_NEWLINES = 2;

type ClaudeCodePastedContentSegment = { kind: "text"; text: string } | { kind: "block"; id: string; body: string };

function isClaudeCodePastedContentId(candidate: string): boolean {
	if (candidate.length !== CLAUDE_CODE_PASTED_CONTENT_ID_LENGTH) return false;
	for (let index = 0; index < candidate.length; index++) {
		const code = candidate.charCodeAt(index);
		if (!((code >= 48 && code <= 57) || (code >= 97 && code <= 102))) return false;
	}
	return true;
}

function splitClaudeCodePastedContentSegments(text: string): ClaudeCodePastedContentSegment[] {
	const segments: ClaudeCodePastedContentSegment[] = [];
	let consumedUntil = 0;
	let searchFrom = 0;
	for (;;) {
		const openingTagStart = text.indexOf(CLAUDE_CODE_PASTED_CONTENT_OPENING_TAG_PREFIX, searchFrom);
		if (openingTagStart === -1) break;
		const idStart = openingTagStart + CLAUDE_CODE_PASTED_CONTENT_OPENING_TAG_PREFIX.length;
		const id = text.slice(idStart, idStart + CLAUDE_CODE_PASTED_CONTENT_ID_LENGTH);
		if (
			!isClaudeCodePastedContentId(id) ||
			!text.startsWith(CLAUDE_CODE_PASTED_CONTENT_OPENING_TAG_SUFFIX, idStart + CLAUDE_CODE_PASTED_CONTENT_ID_LENGTH)
		) {
			searchFrom = idStart;
			continue;
		}
		const bodyStart =
			idStart + CLAUDE_CODE_PASTED_CONTENT_ID_LENGTH + CLAUDE_CODE_PASTED_CONTENT_OPENING_TAG_SUFFIX.length;
		const closingTag = `</pasted_content id="${id}">`;
		// 从开标签末尾的换行起找，空正文（`>\n\n</…>`）也能闭合。
		const closingTagStart = text.indexOf(`\n${closingTag}`, bodyStart - 1) + 1;
		if (closingTagStart === 0) break;
		let blockStart = openingTagStart;
		for (
			let absorbed = 0;
			absorbed < CLAUDE_CODE_PASTED_CONTENT_MAXIMUM_ABSORBED_SURROUNDING_NEWLINES &&
			blockStart > consumedUntil &&
			text[blockStart - 1] === "\n";
			absorbed++
		)
			blockStart--;
		if (blockStart > consumedUntil) segments.push({ kind: "text", text: text.slice(consumedUntil, blockStart) });
		consumedUntil = closingTagStart + closingTag.length;
		for (
			let absorbed = 0;
			absorbed < CLAUDE_CODE_PASTED_CONTENT_MAXIMUM_ABSORBED_SURROUNDING_NEWLINES && text[consumedUntil] === "\n";
			absorbed++
		)
			consumedUntil++;
		segments.push({ kind: "block", id, body: text.slice(bodyStart, Math.max(bodyStart, closingTagStart - 1)) });
		searchFrom = consumedUntil;
	}
	if (consumedUntil < text.length) segments.push({ kind: "text", text: text.slice(consumedUntil) });
	return segments;
}

/** 还原 Claude Code 粘贴包装，得到用户在输入框里实际提交的文字；不含包装时原样返回同一字符串。 */
export function unwrapClaudeCodePastedContentWrappers(text: string): string {
	if (!text.includes(CLAUDE_CODE_PASTED_CONTENT_OPENING_TAG_PREFIX)) return text;
	const segments = splitClaudeCodePastedContentSegments(text);
	if (!segments.some((segment) => segment.kind === "block")) return text;
	return segments.map((segment) => (segment.kind === "text" ? segment.text : segment.body)).join("");
}
