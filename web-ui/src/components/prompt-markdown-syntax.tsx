import { markdownLanguage } from "@codemirror/lang-markdown";
import { syntaxTree } from "@codemirror/language";
import type { Range } from "@codemirror/state";
import { Decoration, type EditorView } from "@codemirror/view";
import { highlightTree, tagHighlighter, tags } from "@lezer/highlight";
import { memo, type ReactNode } from "react";

// 源码层不改变字重、字距或字号，保证原生选区和着色层换行一致。
export const promptHighlighter = tagHighlighter([
	{ tag: [tags.heading, tags.processingInstruction], class: "text-accent-hover" },
	{ tag: [tags.monospace, tags.literal], class: "text-status-green" },
	{ tag: [tags.link, tags.url], class: "text-accent-2-hover" },
	{ tag: [tags.emphasis, tags.strong], class: "text-status-gold" },
	{ tag: [tags.quote, tags.strikethrough], class: "text-text-secondary" },
]);

export const HighlightedPrompt = memo(function HighlightedPrompt({ text }: { text: string }) {
	const parts: ReactNode[] = [];
	let start = 0;
	highlightTree(markdownLanguage.parser.parse(text), promptHighlighter, (from, to, className) => {
		parts.push(
			text.slice(start, from),
			<span className={className} key={from}>
				{text.slice(from, to)}
			</span>,
		);
		start = to;
	});
	parts.push(text.slice(start), "\n");
	return <>{parts}</>;
});

const formats: Record<string, string> = {
	StrongEmphasis: "font-bold",
	Emphasis: "italic",
	Strikethrough: "line-through",
	InlineCode: "rounded bg-surface-3 font-mono",
	CodeText: "font-mono bg-surface-3",
	CodeInfo: "text-xs text-text-secondary",
	Link: "underline",
	Blockquote: "italic text-text-secondary",
};

// 仅改变显示。选区涉及的整个段落保持源码，便于输入、复制和跨段选择。
export function livePromptDecorations(view: EditorView) {
	const { state } = view;
	const marks: Range<Decoration>[] = [];
	const tree = syntaxTree(state);
	const { from, to } = view.viewport;
	tree.iterate({
		from,
		to,
		enter(node) {
			if (node.name === "Document") return;
			if (
				node.name === "Paragraph" ||
				node.name === "FencedCode" ||
				node.name === "Blockquote" ||
				node.name === "ListItem" ||
				node.name.includes("Heading") ||
				node.name === "Task"
			) {
				if (state.selection.ranges.some((range) => range.from <= node.to && range.to >= node.from)) return false;
			}
			const startLine = state.doc.lineAt(node.from);
			if (state.selection.ranges.some((range) => range.from <= startLine.to && range.to >= startLine.from)) return;
			if (
				node.name === "HeaderMark" ||
				node.name === "EmphasisMark" ||
				node.name === "StrikethroughMark" ||
				node.name === "CodeMark" ||
				node.name === "QuoteMark" ||
				(node.node.parent?.name === "Link" && ["LinkMark", "URL", "LinkTitle"].includes(node.name))
			) {
				let end = node.to;
				if (
					(node.name === "HeaderMark" || node.name === "QuoteMark" || node.name === "URL") &&
					end < startLine.to &&
					state.doc.sliceString(end, end + 1) === " "
				)
					end++;
				if (end > node.from && end <= startLine.to) marks.push(Decoration.replace({}).range(node.from, end));
				return;
			}
			const className = node.name.includes("Heading") ? "font-semibold text-[1.15em]" : formats[node.name];
			if (className && node.to > node.from)
				marks.push(Decoration.mark({ class: className }).range(node.from, node.to));
		},
	});
	return Decoration.set(marks, true);
}
