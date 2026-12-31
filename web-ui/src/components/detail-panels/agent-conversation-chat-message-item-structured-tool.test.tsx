import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import { AgentConversationChatMessageItem } from "./agent-conversation-chat-message-item";

describe("结构化工具与计划完整内容渲染", () => {
	it("折叠只改变显示，展开保留终端尾部与原始输入中的围栏且不裸 dump 协议 JSON", async () => {
		const terminalOutputText = `${"完整内容\n".repeat(1000)}尾部哨兵`;
		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () =>
				root.render(
					<AgentConversationChatMessageItem
						message={{
							id: "tool-1",
							role: "tool",
							content: "截断摘要",
							createdAt: 1,
							meta: {
								toolName: "exec_command",
								toolKind: "execute",
								toolCallStatus: "completed",
								structuredToolCall: {
									rawInput: { command: "echo '```'" },
									terminalOutputText,
									locations: [{ path: "src/app.ts", line: 42 }],
									content: [
										{
											type: "diff",
											path: "src/app.ts",
											oldText: "const oldVal = 1;",
											newText: "const newVal = 2;",
										},
									],
								},
							},
						}}
					/>,
				),
			);
			expect(container.textContent).not.toContain("尾部哨兵");
			await act(async () => container.querySelector("button")?.click());
			expect(container.textContent).toContain(terminalOutputText);
			expect(container.textContent).toContain("```");
			expect(container.textContent).toContain("src/app.ts:42");
			expect(container.querySelector(".kb-diff-row-removed .kb-diff-text")?.textContent).toBe("const oldVal = 1;");
			expect(container.querySelector(".kb-diff-row-added .kb-diff-text")?.textContent).toBe("const newVal = 2;");
			expect(container.textContent).not.toContain("protocolMetadata");
		} finally {
			await act(async () => root.unmount());
		}
	});

	it("多个文件独立显示补丁，展开长日志后保持完整正文", async () => {
		const container = document.createElement("div");
		const root = createRoot(container);
		const terminalOutputText = `开头${"a".repeat(12000)}中间哨兵${"b".repeat(12000)}末尾`;
		try {
			await act(async () =>
				root.render(
					<AgentConversationChatMessageItem
						message={{
							id: "patch",
							role: "tool",
							content: "摘要",
							createdAt: 1,
							meta: {
								toolName: "patch",
								toolKind: "edit",
								toolCallStatus: "completed",
								structuredToolCall: {
									terminalOutputText,
									rawOutput: {
										type: "fileChange",
										changes: [
											{ path: "a.ts", diff: "@@ -1 +1 @@\n-one\n+two\n" },
											{ path: "b.txt", diff: "@@ -4 +4 @@\n-foo\n+bar\n" },
										],
									},
								},
							},
						}}
					/>,
				),
			);
			await act(async () => container.querySelector("button")?.click());
			expect(container.textContent).toContain("a.ts");
			expect(container.textContent).toContain("b.txt");
			expect(
				[...container.querySelectorAll(".kb-diff-row-added .kb-diff-text")].map((node) => node.textContent),
			).toEqual(["two", "bar"]);
			expect(container.textContent).toContain("开头");
			expect(container.textContent).toContain("末尾");
			expect(container.textContent).not.toContain("中间哨兵");
			await act(async () =>
				[...container.querySelectorAll("button")].find((button) => button.textContent === "展开完整输出")?.click(),
			);
			expect(container.textContent).toContain(terminalOutputText);
		} finally {
			await act(async () => root.unmount());
		}
	});
	it("将 status plan 消息渲染为 Markdown 而非纯文本", async () => {
		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			await act(async () =>
				root.render(
					<AgentConversationChatMessageItem
						message={{
							id: "plan-1",
							role: "status",
							content: "- 第一步\n- **第二步**",
							createdAt: 1,
							meta: { messageKind: "plan" },
						}}
					/>,
				),
			);
			expect(container.textContent).toContain("Plan");
			expect(container.querySelector("strong")?.textContent).toBe("第二步");
		} finally {
			await act(async () => root.unmount());
		}
	});

	it("失败非格式化工具不重复渲染错误正文，老 Tool: 保留非 run_commands 输入，ACP 同时保留 rawOutput 与 extraJson", async () => {
		const container = document.createElement("div");
		const root = createRoot(container);
		try {
			// 1. Failed non-formatted combined tool must show error once in expanded body (not both Output and Error)
			await act(async () =>
				root.render(
					<AgentConversationChatMessageItem
						key="tool-failed"
						message={{
							id: "tool-failed",
							role: "tool",
							content: "ENOENT: missing file",
							createdAt: 1,
							meta: { toolName: "read_file", toolCallStatus: "failed" },
						}}
					/>,
				),
			);
			await act(async () => container.querySelector("button")?.click());
			const failedPreBlocks = [...container.querySelectorAll("pre")].map((el) => el.textContent);
			expect(failedPreBlocks).toEqual(["ENOENT: missing file"]);

			// 2. Legacy Tool: block for non-run_commands tool shows formatted Input when expanded
			await act(async () =>
				root.render(
					<AgentConversationChatMessageItem
						key="tool-legacy"
						message={{
							id: "tool-legacy",
							role: "tool",
							content: 'Tool: read_file\nInput:\n{"path":"src/demo.ts"}\nOutput:\nhello',
							createdAt: 2,
							meta: { toolName: "read_file" },
						}}
					/>,
				),
			);
			await act(async () => container.querySelector("button")?.click());
			expect(container.textContent).toContain("src/demo.ts");
			expect(container.textContent).toContain("hello");

			// 3. ACP structuredToolCall preserves both rawOutput and extraJson
			await act(async () =>
				root.render(
					<AgentConversationChatMessageItem
						key="tool-acp-extra"
						message={{
							id: "tool-acp-extra",
							role: "tool",
							content: "",
							createdAt: 3,
							meta: {
								toolName: "custom_tool",
								toolCallStatus: "completed",
								structuredToolCall: {
									rawOutput: "primary raw output",
									content: [{ type: "resource_link", uri: "file:///tmp/extra.txt" }],
								},
							},
						}}
					/>,
				),
			);
			await act(async () => container.querySelector("button")?.click());
			expect(container.textContent).toContain("primary raw output");
			expect(container.textContent).toContain("file:///tmp/extra.txt");
		} finally {
			await act(async () => root.unmount());
		}
	});
});
