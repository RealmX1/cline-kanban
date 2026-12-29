import { safeForPreview } from "../chief-of-staff/board-port";
import { isCompleteShortTaskIdShapedText } from "../core/task-id";

type Card = { id: string; title?: string | null; updatedAt: number };
const terms = [
	"Kanban",
	"Codex",
	"Claude Code",
	"OpenAI",
	"GitHub",
	"Safari",
	"worktree",
	"PR",
	"API",
	"ASR",
	"PDV",
	"RVF",
];

export function vocabulary(cards: Card[], decisions: string[], current?: string) {
	const recent = cards
		.filter((c) => isCompleteShortTaskIdShapedText(c.id))
		.sort((a, b) => Number(b.id === current) - Number(a.id === current) || b.updatedAt - a.updatedAt);
	const ids = [...new Set([...recent.map((c) => c.id), ...decisions.filter((id) => /^D-[a-z0-9]{4}$/u.test(id))])];
	const titles = recent
		.slice(0, 12)
		.map((c) => c.title)
		.filter(
			(t): t is string =>
				!!t && t.length <= 64 && !/[\\/\n\r~<>]|原话|额度|https?:|[「」“”"]/iu.test(t) && safeForPreview(t),
		);
	const keywords = [
		...new Set([
			...recent.slice(0, 48).map((c) => c.id),
			...ids.filter((id) => id.startsWith("D-")).slice(-16),
			...terms,
			...titles,
		]),
	];
	return { ids, keywords, localKeywords: [...recent.slice(0, 3).map((c) => c.id), ...terms, ...titles.slice(0, 2)] };
}

const digits: Record<string, string> = {
	零: "0",
	〇: "0",
	一: "1",
	幺: "1",
	二: "2",
	两: "2",
	三: "3",
	四: "4",
	五: "5",
	六: "6",
	七: "7",
	八: "8",
	九: "9",
};
function similar(a: string, b: string) {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i] && ++diff > 1) return false;
	return true;
}

const names = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const unit = `(?:(?<![a-z0-9])(?:${names.join("|")})(?![a-z0-9])|[a-z0-9零〇一幺二两三四五六七八九])`;
// 零宽起点逐词尝试，PR、API 等前置词不能吞掉后面逐字拼读的编号。
const tokens = new RegExp(
	`(?<![a-z0-9])(?=((?:d[ －-][a-z0-9]{4}|[a-z0-9]{5}|${unit}(?:[ －-]?${unit}){3,4})(?![a-z0-9])))`,
	"giu",
);
export type Correction = {
	start: number;
	original: string;
	choices: string[];
	labels: Record<string, string>;
	exact: boolean;
};
// 只自动统一写法。卡号、决定号都存在时，只有明确的前缀才可以消除歧义。
export function corrections(text: string, ids: string[], labels = new Map<string, string>()) {
	const matches: Correction[] = [];
	const known = new Set(ids);
	let end = 0;
	for (const match of text.matchAll(tokens)) {
		if (match.index < end || !match[1]) continue;
		let original = match[1];
		const prefix = text.slice(Math.max(0, match.index - 8), match.index);
		const card = /(?:卡号?|任务)[ ：:]*$/u.test(prefix);
		const decision = /决定(?:号)?[ ：:]*$/u.test(prefix);
		if (decision && /^[a-z0-9]{4}[零〇一幺二两三四五六七八九]$/iu.test(original)) original = original.slice(0, 4);
		if (
			!card &&
			!decision &&
			/^[a-z]{2,4} /iu.test(original) &&
			!names.includes(original.split(" ")[0]?.toLowerCase() ?? "")
		)
			continue;
		const spelled = /[ ]/u.test(original) && !/^d [a-z0-9]{4}$/iu.test(original);
		const compact = original
			.toLowerCase()
			.replace(/(?<![a-z0-9])(?:zero|one|two|three|four|five|six|seven|eight|nine)(?![a-z0-9])/gu, (n) =>
				spelled ? String(names.indexOf(n)) : n,
			)
			.replace(/[ －-]/gu, "")
			.replace(/[零〇一幺二两三四五六七八九]/gu, (d) => digits[d] ?? d);
		const keys: string[] = [];
		if (!decision && compact.length === 5) keys.push(compact);
		if (!card && ((compact.startsWith("d") && compact.length === 5) || (decision && compact.length === 4)))
			keys.push(`D-${compact.slice(-4)}`);
		const exact = keys.filter((id) => known.has(id));
		if (!card && !decision && !exact.length && (!/[a-z]/u.test(compact) || !/\d/u.test(compact))) continue;
		if (!keys.length) continue;
		const choices = exact.length
			? exact
			: [...known].filter((id) => keys.some((key) => similar(id, key))).slice(0, 5);
		if (!choices.length) continue;
		end = match.index + original.length;
		matches.push({
			start: match.index,
			original,
			choices,
			exact: exact.length === 1,
			labels: Object.fromEntries(choices.map((id) => [id, labels.get(id) ?? ""])),
		});
		if (matches.length === 100) break;
	}
	return matches;
}
