export const taskInitialPromptSectionHeadings = ["目标", "交付", "约束", "验收", "执行背景", "待决事项"] as const;

export function isTaskInitialPromptSectionHeading(heading: string): boolean {
	return taskInitialPromptSectionHeadings.some((candidate) => candidate === heading);
}

export function isTaskInitialPromptLeadingHeading(line: string): boolean {
	return line === "## TLDR" || (line.startsWith("## ") && isTaskInitialPromptSectionHeading(line.slice(3)));
}
