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
			expect(container.textContent).toContain("- const oldVal = 1;");
			expect(container.textContent).toContain("+ const newVal = 2;");
			expect(container.textContent).not.toContain("protocolMetadata");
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
