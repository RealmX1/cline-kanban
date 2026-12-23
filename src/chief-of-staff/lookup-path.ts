export const pathMarker = /【本机路径(?: · 卡 [0-9a-f]{5})?】/gu;

type Span = { start: number; end: number; task?: { id: string; start: number; end: number } };

// 网址只略过主机和路径，仍检查查询参数、片段、标点后面的本机路径。
// 单个斜杠词可以是命令或并列用语。除已知系统目录外，绝对路径至少要有两级。
const startPattern =
	/https?:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[\p{L}\p{N}._~+%/-]*)?|(?<![\w./-])(?:\.{1,2}[\\/])*(?:\.cline[\\/])?worktrees(?=[\\/][a-f\d]{5}[\\/])|(?<![a-z0-9_])(?:file:|[a-z]:[\\/]|(?:smb|afp):\/\/)|(?:\\\\|\/\/)(?=[\p{L}\p{N}._-]+[\\/])|(?:~[\w.-]*|\$HOME|\$\{HOME\})\/|\/(?:Users|private|Volumes|Library|System|Applications|Network)(?![\p{L}\p{N}._-])|\/(?:home|tmp|etc|var|opt|usr|bin|sbin|dev|root|mnt|media|run|srv|workspace)\/|(?<![\p{L}\p{N}._/-])\/(?=[\p{L}\p{N}._-]+\/)/giu;
const quotes: Record<string, string> = { '"': '"', "'": "'", "`": "`", "「": "」", "『": "』", "“": "”", "‘": "’" };

// 路径可以包含空格、括号和逗号。没有外层引号时，无法确定尾段归属就多遮，不留下半个目录名。
function pathEnd(text: string, start: number, from: number) {
	const close = quotes[text[start - 1] ?? ""];
	let end = from;
	for (; end < text.length; end++) {
		const ch = text[end] ?? "";
		if (/[\r\n]/u.test(ch)) break;
		if (ch === "'" && /[\p{L}\p{N}]/u.test(text[end - 1] ?? "") && /[\p{L}\p{N}]/u.test(text[end + 1] ?? ""))
			continue;
		if (close) {
			if (ch === close) break;
			continue;
		}
		if (/[。！？、；："'`「」『』“”‘’<>【】|]/u.test(ch)) break;
		if (/[，,;）)\]}]/u.test(ch)) {
			if (/^[^，,；;。！？、：\s"'`]*[\\/.]/u.test(text.slice(end + 1))) continue;
			break;
		}
		if (
			/[ \t]/u.test(ch) &&
			text[end - 1] !== "\\" &&
			/^(?:[~/]|\$HOME|(?:\.{1,2}[\\/])*(?:\.cline[\\/])?worktrees[\\/][a-f\d]{5}[\\/]|[a-z]:[\\/]|(?:https?|file|smb|afp):)/iu.test(
				text.slice(end + 1),
			)
		)
			break;
		// 扩展名后面跟的是正文。若后续还有目录分隔符，则仍是路径的一部分。
		if (
			(/[\s里中内的上]/u.test(ch) || (ch === "." && !/[\p{L}\p{N}._-]/u.test(text[end + 1] ?? ""))) &&
			/\.[a-z\d]{1,12}$/iu.test(text.slice(Math.max(start, end - 13), end)) &&
			!/^[^，,；;。！？、：\s"'`]*[\\/]/u.test(text.slice(end))
		)
			break;
	}
	while (end > from && /[ \t]/u.test(text[end - 1] ?? "")) end--;
	return end;
}

/** 只在识别路径时还原转义符。保留原串的 UTF-16 偏移，其他字符和引文不做规范化。 */
export function localPaths(source: string): Span[] {
	const escapes: { start: number; length: number }[] = [];
	const text = source.replace(/%(?:25)*(?:2f|5c|3a|7e)/giu, (raw: string, start: number) => {
		escapes.push({ start, length: raw.length - 1 });
		return String.fromCharCode(Number.parseInt(raw.slice(-2), 16));
	});
	let delta = 0,
		index = 0;
	const offset = (at: number) => {
		while (index < escapes.length) {
			const item = escapes[index];
			if (!item || item.start >= at + delta) break;
			delta += item.length;
			index++;
		}
		return at + delta;
	};
	const ranges: Span[] = [];
	const pattern = new RegExp(startPattern);
	for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
		if (/^https?:/iu.test(m[0])) continue;
		pattern.lastIndex = pathEnd(text, m.index, pattern.lastIndex);
		const start = offset(m.index);
		const task = /(?:^|[\\/])worktrees[\\/]([0-9a-f]{5})[\\/]/iu.exec(text.slice(m.index, pattern.lastIndex));
		const card = task?.[1] && {
			id: task[1].toLowerCase(),
			start: offset(m.index + task.index),
			end: offset(m.index + task.index + task[0].length),
		};
		ranges.push({ start, end: offset(pattern.lastIndex), task: card || undefined });
	}
	return ranges;
}

/** 按整条来源定位后才取子串。登记引文恰从路径中间开始时也不能露出后半段。 */
export function maskLocalPaths(text: string, start = 0, end = text.length) {
	let result = "",
		cursor = start;
	for (const path of localPaths(text)) {
		if (path.end <= start) continue;
		if (path.start >= end) break;
		const card = path.task;
		const marker = card && card.start >= start && card.end <= end ? `【本机路径 · 卡 ${card.id}】` : "【本机路径】";
		result += text.slice(cursor, Math.max(cursor, path.start)) + marker;
		cursor = path.end;
	}
	return result + text.slice(cursor, end);
}

/** JSON 中的换行、制表和单个反斜杠都有转义。路径按原字段检查，额度和密钥仍按整条原样检查。 */
export function hasLocalPath(text: string) {
	if (text.includes("\\") && /^[{[]/u.test(text)) {
		let found = false;
		try {
			JSON.parse(text, (key: string, value: unknown) => {
				if (!found && (localPaths(key).length || (typeof value === "string" && localPaths(value).length)))
					found = true;
				return value;
			});
			return found;
		} catch {
			// 普通文本也可能以括号开头。
		}
	}
	return localPaths(text).length > 0;
}
