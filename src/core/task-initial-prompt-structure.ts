import { fromMarkdown } from "mdast-util-from-markdown";
import { isTaskInitialPromptSectionHeading } from "./task-initial-prompt-headings";

interface InitialPromptSection {
	heading: string;
	depth: number;
	body: string;
	children: InitialPromptSection[];
}

function trimBoundaryBlankLines(text: string): string {
	return text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/gu, "");
}

export function readTaskInitialPromptStructure(prompt: string): {
	format: "markdown_sections_v1";
	preamble: string;
	sections: InitialPromptSection[];
} | null {
	const root = fromMarkdown(prompt);
	if (root.children.some((node) => node.type === "html" && /^<task-initial-prompt(?:\s|\/?>)/u.test(node.value))) {
		return null;
	}
	const headings = root.children.flatMap((node) => {
		if (node.type !== "heading" || node.depth < 2 || !node.position) return [];
		const { start, end } = node.position;
		if (start.offset === undefined || end.offset === undefined) return [];
		const source = prompt.slice(start.offset, end.offset);
		const heading = /^#{2,6}[\t ]+(.*?)(?:[\t ]+#+)?[\t ]*$/u.exec(source)?.[1];
		return heading ? [{ heading, depth: node.depth, start: start.offset, end: end.offset }] : [];
	});
	const firstRoot = headings.findIndex(({ depth }) => depth === 2);
	if (
		firstRoot < 0 ||
		!headings.some(({ depth, heading }) => depth === 2 && isTaskInitialPromptSectionHeading(heading))
	) {
		return null;
	}

	const sections: InitialPromptSection[] = [];
	const parents: InitialPromptSection[] = [];
	for (const [index, { heading, depth, end }] of headings.entries()) {
		if (index < firstRoot) continue;
		while (parents.length && parents[parents.length - 1].depth >= depth) parents.pop();
		const section: InitialPromptSection = {
			heading,
			depth,
			body: trimBoundaryBlankLines(prompt.slice(end, headings[index + 1]?.start ?? prompt.length)),
			children: [],
		};
		(parents.at(-1)?.children ?? sections).push(section);
		parents.push(section);
	}
	return {
		format: "markdown_sections_v1",
		preamble: trimBoundaryBlankLines(prompt.slice(0, headings[firstRoot].start)),
		sections,
	};
}
