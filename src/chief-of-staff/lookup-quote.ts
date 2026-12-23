import type { Quote } from "./lookup";
import { localPaths, pathMarker } from "./lookup-path";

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
	if (!part || part.includes(pathMarker)) return;
	const paths = localPaths(source);
	for (const match of source.matchAll(/【本机路径】/gu))
		paths.push({ start: match.index, end: match.index + pathMarker.length });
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
