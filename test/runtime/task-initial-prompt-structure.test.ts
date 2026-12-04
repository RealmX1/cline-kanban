import { describe, expect, it } from "vitest";
import { readTaskInitialPromptStructure } from "../../src/core/task-initial-prompt-structure";
import { deriveTaskTitleFromPrompt } from "../../src/core/task-title";
import { extractTaskRequirementsFirstParagraph } from "../../src/task-indexing-support/shared-task-indexing-context";

describe("读取任务正文结构", () => {
	it("保持前言、重复的子节、Markdown 正文缩进及标题顺序", () => {
		const body = [
			"以本地候选为准。",
			"",
			"## 目标",
			"",
			"部署当前候选。",
			"",
			"~~~",
			"## 约束",
			"~~~",
			"",
			"### 检查",
			"",
			"    code()",
			"",
			"##### 进程",
			"",
			"> ## 验收",
			"",
			"### 检查",
			"",
			"第二项。",
			"",
			"## 验收",
			"",
			"版本一致。",
		].join("\r\n");

		expect(readTaskInitialPromptStructure(body)).toEqual({
			format: "markdown_sections_v1",
			preamble: "以本地候选为准。",
			sections: [
				{
					heading: "目标",
					depth: 2,
					body: "部署当前候选。\r\n\r\n~~~\r\n## 约束\r\n~~~",
					children: [
						{
							heading: "检查",
							depth: 3,
							body: "    code()",
							children: [{ heading: "进程", depth: 5, body: "> ## 验收", children: [] }],
						},
						{ heading: "检查", depth: 3, body: "第二项。", children: [] },
					],
				},
				{ heading: "验收", depth: 2, body: "版本一致。", children: [] },
			],
		});
	});

	it("保留中途的一级标题为正文，后续二级节仍是根节", () => {
		const body = "# 建卡任务\n\n## 目标\n\n完成部署。\n\n# 附记\n\n补充材料。\n\n## 验收\n\n检查版本。";
		expect(readTaskInitialPromptStructure(body)).toMatchObject({
			preamble: "# 建卡任务",
			sections: [
				{ heading: "目标", body: "完成部署。\n\n# 附记\n\n补充材料。", children: [] },
				{ heading: "验收", body: "检查版本。", children: [] },
			],
		});
	});

	it.each([
		"$cline-kanban-local-deploy",
		"## 自定义标题\n\n纯 Markdown",
		"~~~\n## 目标\n~~~",
		'## TLDR\n\n旧任务。\n\n<task-initial-prompt schema-version="1">\n\n## 目标\n\n保留旧格式。\n</task-initial-prompt>',
	])("纯文本、自由 Markdown 或旧 XML 不产生结构投影", (prompt) => {
		expect(readTaskInitialPromptStructure(prompt)).toBeNull();
	});

	it("标准标题下方的需求用于无标题任务与索引摘要", () => {
		const body = "## 目标\n\n部署当前候选。\n\n## 验收\n\n版本一致。";
		expect(deriveTaskTitleFromPrompt(body)).toBe("部署当前候选。");
		expect(extractTaskRequirementsFirstParagraph(body)).toBe("部署当前候选。");
	});
});
