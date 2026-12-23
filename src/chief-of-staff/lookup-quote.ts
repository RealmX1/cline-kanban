import type { Quote } from "./lookup";
import { localPaths, pathMarker } from "./lookup-path";

export const pastedMaterialNote = "（出自粘贴进来的内容，不一定是本人写的）";
export const pastedNote = "（这段是粘贴进来的）";
export const unquotableNote = "（仅供查阅，不作本人表态）";
export const maxAnswerLength = 900;

// 短答须能放下整段引文、引号和来源标注。原有的单条短引限制对其他来源不变。
export function pasteFitsAnswer(text: string, excerpt?: boolean) {
	return text.length + 2 + pastedNote.length + (excerpt ? "（节选）".length : 0) <= maxAnswerLength;
}

export function evidenceNote(q: Pick<Quote, "registeredPaste" | "composed" | "excerpt" | "text">) {
	if (q.registeredPaste) return pastedNote + (pasteFitsAnswer(q.text, q.excerpt) ? "" : unquotableNote);
	return q.composed ? unquotableNote : "";
}

function boundary(text: string, i: number) {
	if (/[。！？!?；;\r\n]/u.test(text[i] ?? "")) return true;
	if (text[i] !== "." || (i + 1 < text.length && !/\s/u.test(text[i + 1] ?? ""))) return false;
	return !/(?:\.|\b(?:e\.g|i\.e|vs|mr|mrs|ms|dr|prof))$/iu.test(text.slice(Math.max(0, i - 8), i));
}

type Span = { start: number; end: number };
type Sentence = Span & { text: string };

/** 只在引用范围内定位。允许补到原话里的句界，禁止跨过路径和占位符。不同上下文都能命中时请模型重答。 */
export function uniqueSentence(
	source: string,
	part: string,
	bounds: Span = { start: 0, end: source.length },
	selected = false,
) {
	if (!part || part.match(pathMarker)) return;
	const paths = localPaths(source);
	for (const match of source.matchAll(pathMarker))
		paths.push({ start: match.index, end: match.index + match[0].length });
	paths.sort((a, b) => a.start - b.start);
	let prior: Sentence | undefined;
	let left = 0;
	for (const path of [...paths, { start: source.length, end: source.length }]) {
		const right = path.start;
		let offset = Math.max(left, bounds.start);
		const limit = Math.min(right, bounds.end);
		while (offset + part.length <= limit) {
			const hit = source.indexOf(part, offset);
			if (hit < 0 || hit + part.length > limit) break;
			let start = hit,
				end = hit + part.length;
			if (!selected) {
				while (start > left && !boundary(source, start - 1)) start--;
				while (end < right && !boundary(source, end - 1)) end++;
				if (start === left && left) while (start < hit && /[\s，,：:、—]/u.test(source[start] ?? "")) start++;
				while (start < hit && /\s/u.test(source[start] ?? "")) start++;
				while (end > hit + part.length && /\s/u.test(source[end - 1] ?? "")) end--;
			}
			const text = source.slice(start, end);
			if (prior && prior.text !== text) return;
			prior ??= { start, end, text };
			offset = end;
		}
		left = Math.max(left, path.end);
	}
	return prior;
}

export function completeQuote(source: Quote, part: string) {
	if (!/[\p{L}\p{N}]/u.test(part) || !source.text.split(pathMarker).some((s) => s.includes(part))) return;
	if (source.resolve) return source.resolve(part);
	if (source.composed) return;
	return uniqueSentence(source.text, part, undefined, source.selected?.includes(part))?.text;
}

/** 仅用于找登记段。去掉题序和边缘标点，内部用字、空格和标点一律原样比较。 */
export function registrationCore(text: string) {
	const plain = text
		.trim()
		.replace(
			/^(?:[（(]\s*[0-9０-９一二三四五六七八九十百]+\s*[)）]|(?:[Qq]|第)?\s*[0-9０-９一二三四五六七八九十百]+(?:题)?\s*(?:[、：:）)]|[.．](?![0-9０-９])))/u,
			"",
		);
	return plain.replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, "");
}
