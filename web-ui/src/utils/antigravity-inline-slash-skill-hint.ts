export interface AntigravityPostPositionedSlashCommandMatch {
	/** 带斜杠的原始令牌，如 `/base-branch-sync` */
	readonly token: string;
	/** 在原文本中的字符起始偏移 */
	readonly startIndex: number;
}

/**
 * Antigravity CLI 已知的单段内置 slash 命令。
 * 多段 kebab-case（含连字符，如 `/base-branch-sync`、`/grill-me`）通过形态规则统一识别，
 * 单段则限制在已知指令集内，避免误伤 `/tmp`、`/api`、`/src` 等常见路径片段。
 */
const ANTIGRAVITY_KNOWN_SINGLE_SEGMENT_SLASH_COMMANDS = new Set([
	"boost",
	"browser",
	"compact",
	"goal",
	"learn",
	"plan",
	"schedule",
	"swarm",
	"teamwork",
]);

const LEADING_SLASH_TOKEN_PATTERN = /^\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(?=\s|$)/;
const CANDIDATE_SLASH_TOKEN_PATTERN = /\/([a-z][a-z0-9]*(?:-[a-z0-9]+)*)/g;
const PRECEDING_PATH_OR_URL_CHAR_PATTERN = /[A-Za-z0-9._~:/@=?&#%\\-]/;
const FOLLOWING_IDENTIFIER_OR_PATH_CHAR_PATTERN = /[A-Za-z0-9_/-]/;
const ASCII_ALPHANUMERIC_CHAR_PATTERN = /[A-Za-z0-9]/;
const TOKEN_BOUNDARY_DELIMITER_PATTERN = /[\s,;；，、。！？!?:：|｜()[\]{}<>"'「」『』【】（）]/;
const URL_SPAN_PATTERN =
	/(?:https?|file|ftp|mailto|ssh|ws|wss):\/\/[^\s<>()[\]"'`，。；：、！？（）【】「」『』《》]+/gi;
const MARKDOWN_LINK_DESTINATION_PATTERN = /\]\([^)\s]+(?:\s+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?\s*\)/g;

/**
 * 将 fenced code block、行内反引号、完整 URL 与 Markdown 链接目标替换成等长空格，
 * 既避免误报示例文本或链接路径，又保持所有 UTF-16 字符偏移与原文完全对齐。
 */
function maskIgnoredSpansPreservingLength(text: string): string {
	// 按 UTF-16 码元切分，确保含 emoji 等代理对时与 String.indexOf / RegExp.index 偏移严格一致。
	const chars = text.split("");
	const length = chars.length;

	const blankRange = (start: number, end: number): void => {
		for (let i = start; i < end; i += 1) {
			if (chars[i] !== "\n" && chars[i] !== "\r") {
				chars[i] = " ";
			}
		}
	};

	// 1. 屏蔽行首 fenced code blocks（``` 或 ~~~）
	let lineStart = 0;
	let activeFenceChar: "`" | "~" | null = null;
	let activeFenceLength = 0;
	let fenceStartIndex = -1;

	while (lineStart < length) {
		let lineEnd = text.indexOf("\n", lineStart);
		if (lineEnd === -1) {
			lineEnd = length;
		} else {
			lineEnd += 1;
		}
		const line = text.slice(lineStart, lineEnd);
		const trimmedLine = line.replace(/\r?\n$/, "");

		if (activeFenceChar === null) {
			const openMatch = /^[ ]{0,3}(`{3,}|~{3,})/.exec(trimmedLine);
			if (openMatch?.[1]) {
				const fence = openMatch[1];
				const fenceChar = fence[0] as "`" | "~";
				// CommonMark：backtick fence 的 info string 中不能再含 backtick，避免把行内 ```code``` 误当多行块
				const infoString = trimmedLine.slice(openMatch[0].length);
				if (fenceChar === "~" || !infoString.includes("`")) {
					activeFenceChar = fenceChar;
					activeFenceLength = fence.length;
					fenceStartIndex = lineStart;
				}
			}
		} else {
			const closeMatch = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(trimmedLine);
			if (closeMatch?.[1] && closeMatch[1][0] === activeFenceChar && closeMatch[1].length >= activeFenceLength) {
				blankRange(fenceStartIndex, lineEnd);
				activeFenceChar = null;
				activeFenceLength = 0;
				fenceStartIndex = -1;
			}
		}
		lineStart = lineEnd;
	}
	if (activeFenceChar !== null && fenceStartIndex >= 0) {
		blankRange(fenceStartIndex, length);
	}

	// 2. 屏蔽剩余文本中的行内反引号跨度（支持多反引号定界，不跨空行）
	let index = 0;
	while (index < length) {
		if (chars[index] !== "`") {
			index += 1;
			continue;
		}
		let tickCount = 0;
		while (index + tickCount < length && chars[index + tickCount] === "`") {
			tickCount += 1;
		}
		const openEnd = index + tickCount;
		let search = openEnd;
		let closingStart = -1;
		while (search < length) {
			if (chars[search] === "\n" && search + 1 < length && chars[search + 1] === "\n") {
				break;
			}
			if (chars[search] === "`") {
				let closeTickCount = 0;
				while (search + closeTickCount < length && chars[search + closeTickCount] === "`") {
					closeTickCount += 1;
				}
				if (closeTickCount === tickCount) {
					closingStart = search;
					break;
				}
				search += closeTickCount;
				continue;
			}
			search += 1;
		}
		if (closingStart !== -1) {
			blankRange(index, closingStart + tickCount);
			index = closingStart + tickCount;
		} else {
			index = openEnd;
		}
	}

	// 3. 屏蔽完整 URL 与 Markdown 链接目标 `](...)`（避免把 `?next=/plan` 或 `[API](/user-profile)` 误认为技能）
	const afterCodeMask = chars.join("");
	for (const pattern of [URL_SPAN_PATTERN, MARKDOWN_LINK_DESTINATION_PATTERN]) {
		pattern.lastIndex = 0;
		let ignoredMatch: RegExpExecArray | null = pattern.exec(afterCodeMask);
		while (ignoredMatch !== null) {
			blankRange(ignoredMatch.index, ignoredMatch.index + ignoredMatch[0].length);
			ignoredMatch = pattern.exec(afterCodeMask);
		}
	}

	return chars.join("");
}

/**
 * 判断 `startIndex` 处的 `/token` 是否位于多段路径（含非 ASCII 路径，如 `/Users/张三/base-branch-sync`、
 * `docs/入门/quick-start`、`/项目/base-branch-sync`）的后续段中：
 * 在向左回溯至空白或句法标点之前若已出现 `/` 或 `\`，说明它是路径段而非独立的 `/skill`。
 * 相反，`都提交都同步主干/base-branch-sync` 左侧没有 `/` 或 `\`，可正常检出。
 */
function isContinuationOfMultiSegmentPath(masked: string, startIndex: number): boolean {
	for (let cursor = startIndex - 1; cursor >= 0; cursor -= 1) {
		const char = masked[cursor] ?? "";
		if (TOKEN_BOUNDARY_DELIMITER_PATTERN.test(char)) {
			return false;
		}
		if (char === "/" || char === "\\") {
			return true;
		}
	}
	return false;
}

function isRecognizedAntigravitySlashCommandName(commandName: string): boolean {
	return commandName.includes("-") || ANTIGRAVITY_KNOWN_SINGLE_SEGMENT_SLASH_COMMANDS.has(commandName);
}

/**
 * 检测文本中出现在整条 Prompt 开头普通内容之后的疑似 Antigravity slash skill / 命令引用。
 * Antigravity CLI 仅在整条消息句首（偏移 0，或前导空白与连续 `/slash` 之后）展开 `/skill`；
 * 出现在首行正文之后，或出现在非首行（如第二行行首）的引用，宿主均不会自动注入 `<SKILL>`。
 */
export function findAntigravityPostPositionedSlashCommands(text: string): AntigravityPostPositionedSlashCommandMatch[] {
	if (!text.includes("/")) {
		return [];
	}

	const masked = maskIgnoredSpansPreservingLength(text);
	const length = text.length;

	// 必须基于原文 `text`（而非代码遮罩后的空白）判断整条消息句首的连续 `/slash` 前缀，
	// 防止 `` `git commit` /base-branch-sync `` 或 `` /plan `git commit` /base-branch-sync `` 把行内代码误当空白。
	const alreadyLeadingTokens = new Set<string>();
	let scanStartIndex = 0;
	while (scanStartIndex < length) {
		while (scanStartIndex < length && /\s/.test(text[scanStartIndex] ?? "")) {
			scanStartIndex += 1;
		}
		if (scanStartIndex >= length) {
			break;
		}
		const leadingMatch = LEADING_SLASH_TOKEN_PATTERN.exec(text.slice(scanStartIndex));
		if (!leadingMatch) {
			break;
		}
		alreadyLeadingTokens.add(leadingMatch[0]);
		scanStartIndex += leadingMatch[0].length;
	}

	if (scanStartIndex >= length) {
		return [];
	}

	const matches: AntigravityPostPositionedSlashCommandMatch[] = [];
	CANDIDATE_SLASH_TOKEN_PATTERN.lastIndex = scanStartIndex;
	let match: RegExpExecArray | null = CANDIDATE_SLASH_TOKEN_PATTERN.exec(masked);
	while (match !== null) {
		const token = match[0];
		const commandName = match[1] ?? "";
		const startIndex = match.index;
		const endIndex = startIndex + token.length;

		if (isRecognizedAntigravitySlashCommandName(commandName) && !alreadyLeadingTokens.has(token)) {
			const previousChar = startIndex > 0 ? (masked[startIndex - 1] ?? "") : "";
			const nextChar = endIndex < length ? (masked[endIndex] ?? "") : "";
			const charAfterNext = endIndex + 1 < length ? (masked[endIndex + 1] ?? "") : "";

			const hasValidPrecedingBoundary =
				(!previousChar || !PRECEDING_PATH_OR_URL_CHAR_PATTERN.test(previousChar)) &&
				!isContinuationOfMultiSegmentPath(masked, startIndex);
			const looksLikeFileExtension = nextChar === "." && ASCII_ALPHANUMERIC_CHAR_PATTERN.test(charAfterNext);
			const hasValidFollowingBoundary =
				(!nextChar || !FOLLOWING_IDENTIFIER_OR_PATH_CHAR_PATTERN.test(nextChar)) && !looksLikeFileExtension;

			if (hasValidPrecedingBoundary && hasValidFollowingBoundary) {
				matches.push({ token, startIndex });
			}
		}

		match = CANDIDATE_SLASH_TOKEN_PATTERN.exec(masked);
	}

	return matches;
}

/**
 * 返回按首次出现顺序去重后的 `/<skill>` 令牌列表，供 UI 展示与句首前置复用。
 */
export function listUniqueAntigravitySlashCommandTokens(
	matches: readonly AntigravityPostPositionedSlashCommandMatch[],
): string[] {
	const seen = new Set<string>();
	const uniqueTokens: string[] = [];
	for (const match of matches) {
		if (!seen.has(match.token)) {
			seen.add(match.token);
			uniqueTokens.push(match.token);
		}
	}
	return uniqueTokens;
}

/**
 * 非破坏性地将检测到的非行首 `/<skill>` 前置到 Prompt 开头（多令牌按出现顺序去重前置），
 * 完整保留原始正文不截断句子语义。
 */
export function prependAntigravitySlashCommandsToPrompt(
	text: string,
	matches: readonly AntigravityPostPositionedSlashCommandMatch[],
): string {
	const uniqueTokens = listUniqueAntigravitySlashCommandTokens(matches);
	if (uniqueTokens.length === 0) {
		return text;
	}
	return `${uniqueTokens.join(" ")}\n${text}`;
}
