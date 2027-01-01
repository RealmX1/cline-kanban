import { describe, expect, it } from "vitest";
import {
	buildAgentConversationTimelineNodes,
	classifyAgentConversationToolKind,
	isPrimaryTimelineMessage,
	pairSecondaryToolMessages,
} from "../../../src/agent-conversation/agent-conversation-timeline-grouping";
import type { RuntimeTaskChatMessage } from "../../../src/core/api-contract";

function msg(
	overrides: Partial<RuntimeTaskChatMessage> & Pick<RuntimeTaskChatMessage, "id" | "role">,
): RuntimeTaskChatMessage {
	return {
		content: "",
		createdAt: 1,
		...overrides,
	};
}

describe("classifyAgentConversationToolKind", () => {
	it("classifies Claude, Codex, Antigravity, and ACP tool names accurately", () => {
		expect(classifyAgentConversationToolKind("Read")).toBe("read");
		expect(classifyAgentConversationToolKind("default_api:read_file")).toBe("read");
		expect(classifyAgentConversationToolKind("Edit")).toBe("edit");
		expect(classifyAgentConversationToolKind("apply_patch")).toBe("edit");
		expect(classifyAgentConversationToolKind("default_api:edit_file")).toBe("edit");
		expect(classifyAgentConversationToolKind("Bash")).toBe("execute");
		expect(classifyAgentConversationToolKind("exec_command")).toBe("execute");
		expect(classifyAgentConversationToolKind("run_command")).toBe("execute");
		expect(classifyAgentConversationToolKind("Grep")).toBe("search");
		expect(classifyAgentConversationToolKind("search_web")).toBe("search");
		expect(classifyAgentConversationToolKind("unknown_custom_mcp")).toBe("other");
		// Explicit ACP toolKind takes precedence
		expect(classifyAgentConversationToolKind("custom_tool", "delete")).toBe("edit");
		expect(classifyAgentConversationToolKind("custom_tool", "fetch")).toBe("search");
	});
});

describe("isPrimaryTimelineMessage", () => {
	it("keeps user, assistant, userDecision, plan status, and error status at level 1", () => {
		expect(isPrimaryTimelineMessage(msg({ id: "u", role: "user", content: "hi" }))).toBe(true);
		expect(isPrimaryTimelineMessage(msg({ id: "a", role: "assistant", content: "hello" }))).toBe(true);
		expect(
			isPrimaryTimelineMessage(
				msg({
					id: "plan",
					role: "status",
					content: "- step 1",
					meta: { messageKind: "plan" },
				}),
			),
		).toBe(true);
		expect(
			isPrimaryTimelineMessage(
				msg({
					id: "err",
					role: "status",
					content: "boom",
					meta: { messageKind: "error" },
				}),
			),
		).toBe(true);
		expect(
			isPrimaryTimelineMessage(
				msg({
					id: "dec",
					role: "status",
					content: "Approve?",
					meta: {
						userDecision: {
							decisionId: "d1",
							kind: "tool_permission",
							options: [],
							resolvedOutcome: null,
							resolvedOptionId: null,
						},
					},
				}),
			),
		).toBe(true);

		expect(isPrimaryTimelineMessage(msg({ id: "t", role: "tool", content: "out" }))).toBe(false);
		expect(isPrimaryTimelineMessage(msg({ id: "r", role: "reasoning", content: "hmm" }))).toBe(false);
		expect(isPrimaryTimelineMessage(msg({ id: "s", role: "system", content: "sys" }))).toBe(false);
		expect(isPrimaryTimelineMessage(msg({ id: "st", role: "status", content: "info" }))).toBe(false);
	});
});

describe("pairSecondaryToolMessages", () => {
	it("pairs matching toolCallId call and result into a single step", () => {
		const call = msg({
			id: "seg:100:0",
			role: "tool",
			content: '{"path":"src/a.ts"}',
			meta: { toolName: "read_file", toolCallId: "call-1", toolRole: "call", toolKind: "read" },
		});
		const reasoning = msg({ id: "seg:150:0", role: "reasoning", content: "checking file" });
		const result = msg({
			id: "seg:200:0",
			role: "tool",
			content: "file contents",
			meta: {
				toolName: "工具结果",
				toolCallId: "call-1",
				toolRole: "result",
				deferredBody: {
					byteLength: 4096,
					locator: { messageId: "seg:200:0", segmentThreadId: null, byteOffset: 200, subIndex: 0 },
				},
			},
		});

		const items = pairSecondaryToolMessages([call, reasoning, result]);
		expect(items).toHaveLength(2);
		expect(items[0]).toMatchObject({
			kind: "paired_tool",
			id: "seg:100:0",
			toolName: "read_file",
			toolKind: "read",
			toolCallId: "call-1",
			callMessage: call,
			resultMessage: result,
			hasDeferredBody: true,
			deferredByteLength: 4096,
		});
		expect(items[1]).toMatchObject({
			kind: "secondary_message",
			id: "seg:150:0",
		});
	});

	it("conservatively pairs Antigravity empty-toolCallId batches sharing the same byteOffset", () => {
		const call1 = msg({
			id: '["t",null]:500:1',
			role: "tool",
			content: '{"Path":"a.ts"}',
			meta: { toolName: "read_file", toolCallId: "", toolRole: "call" },
		});
		const call2 = msg({
			id: '["t",null]:500:2',
			role: "tool",
			content: '{"Path":"b.ts"}',
			meta: { toolName: "edit_file", toolCallId: "", toolRole: "call" },
		});
		const res1 = msg({
			id: '["t",null]:800:0',
			role: "tool",
			content: "content of a.ts",
			meta: { toolName: "工具结果", toolCallId: "", toolRole: "result" },
		});
		const res2 = msg({
			id: '["t",null]:950:0',
			role: "tool",
			content: "edited b.ts",
			meta: { toolName: "工具结果", toolCallId: "", toolRole: "result" },
		});

		const paired = pairSecondaryToolMessages([call1, call2, res1, res2]);
		expect(paired).toHaveLength(2);
		expect(paired[0]).toMatchObject({ kind: "paired_tool", callMessage: call1, resultMessage: res1 });
		expect(paired[1]).toMatchObject({ kind: "paired_tool", callMessage: call2, resultMessage: res2 });
	});

	it("does NOT positionally pair Antigravity empty-toolCallId calls when counts do not match", () => {
		const call1 = msg({
			id: '["t",null]:500:1',
			role: "tool",
			content: '{"Path":"a.ts"}',
			meta: { toolName: "read_file", toolCallId: "", toolRole: "call" },
		});
		const res1 = msg({
			id: '["t",null]:800:0',
			role: "tool",
			content: "res 1",
			meta: { toolName: "工具结果", toolCallId: "", toolRole: "result" },
		});
		const extraRes = msg({
			id: '["t",null]:900:0',
			role: "tool",
			content: "res 2",
			meta: { toolName: "工具结果", toolCallId: "", toolRole: "result" },
		});

		const unpaired = pairSecondaryToolMessages([call1, res1, extraRes]);
		expect(unpaired).toHaveLength(3);
	});

	it("pairs Antigravity batches mixing inline (<=256B) and deferred (>256B) tool calls at the same byteOffset", () => {
		const inlineCall = msg({
			id: '["t",null]:500:1',
			role: "tool",
			content: '{"Path":"a.ts"}',
			meta: { toolName: "read_file", toolCallId: "", toolRole: "call" },
		});
		const deferredCall = msg({
			id: '["t",null]:500:2',
			role: "tool",
			content: "",
			meta: {
				toolName: "edit_file",
				toolCallId: "",
				toolRole: "call",
				deferredBody: {
					byteLength: 1024,
					locator: { messageId: '["t",null]:500:2', segmentThreadId: null, byteOffset: 500, subIndex: 2 },
				},
			},
		});
		const res1 = msg({
			id: '["t",null]:800:0',
			role: "tool",
			content: "content of a.ts",
			meta: { toolName: "工具结果", toolCallId: "", toolRole: "result" },
		});
		const res2 = msg({
			id: '["t",null]:950:0',
			role: "tool",
			content: "edited b.ts",
			meta: { toolName: "工具结果", toolCallId: "", toolRole: "result" },
		});

		const paired = pairSecondaryToolMessages([inlineCall, deferredCall, res1, res2]);
		expect(paired).toHaveLength(2);
		expect(paired[0]).toMatchObject({ kind: "paired_tool", callMessage: inlineCall, resultMessage: res1 });
		expect(paired[1]).toMatchObject({ kind: "paired_tool", callMessage: deferredCall, resultMessage: res2 });
	});
});

describe("buildAgentConversationTimelineNodes", () => {
	it("groups secondary records between primary messages into a single level-1 activity group", () => {
		const messages: RuntimeTaskChatMessage[] = [
			msg({ id: "u1", role: "user", content: "Fix bug" }),
			msg({ id: "r1", role: "reasoning", content: "Let me inspect" }),
			msg({
				id: "tc1",
				role: "tool",
				content: '{"cmd":"npm test"}',
				meta: { toolName: "exec_command", toolCallId: "c1", toolRole: "call", toolKind: "execute" },
			}),
			msg({
				id: "tr1",
				role: "tool",
				content: "failed",
				meta: { toolName: "工具结果", toolCallId: "c1", toolRole: "result", toolCallStatus: "failed" },
			}),
			msg({ id: "s1", role: "system", content: "checkpoint" }),
			msg({ id: "a1", role: "assistant", content: "Fixed it!" }),
		];

		const result = buildAgentConversationTimelineNodes({ messages });
		expect(result.nodes).toHaveLength(3);
		expect(result.nodes[0]).toMatchObject({ kind: "primary_message", key: "primary:u1" });
		expect(result.nodes[1]).toMatchObject({
			kind: "activity_group",
			key: "activity_group:r1",
			counts: {
				totalStepCount: 3,
				reasoningCount: 1,
				executeCount: 1,
				systemCount: 1,
				errorCount: 1,
			},
		});
		if (result.nodes[1]?.kind === "activity_group") {
			expect(result.nodes[1].summaryText).toContain("3 步过程");
			expect(result.nodes[1].summaryText).toContain("1 段推理");
			expect(result.nodes[1].summaryText).toContain("1 条命令");
			expect(result.nodes[1].summaryText).toContain("1 条状态");
		}
		expect(result.nodes[2]).toMatchObject({ kind: "primary_message", key: "primary:a1" });
	});

	it("可按原生问题、选项说明和已记录回答定位同一条消息", () => {
		const messages = [
			msg({
				id: "q",
				role: "status",
				meta: {
					userDecision: {
						decisionId: "q",
						kind: "elicitation_form",
						options: [],
						resolvedOutcome: "selected",
						resolvedOptionId: null,
						questions: [
							{
								id: "color",
								question: "使用哪种颜色",
								multiple: false,
								freeText: true,
								options: [{ label: "绿色", description: "适合标注" }],
							},
						],
						resolvedAnswers: { color: ["米白色"] },
					},
				},
			}),
		];
		for (const searchQuery of ["哪种颜色", "适合标注", "米白色"])
			expect(
				buildAgentConversationTimelineNodes({ messages, visibility: "all_records", searchQuery }).matchingItemCount,
			).toBe(1);
	});

	it("respects visibility modes and search matching across folded secondary items", () => {
		const messages: RuntimeTaskChatMessage[] = [
			msg({ id: "u1", role: "user", content: "hello" }),
			msg({ id: "r1", role: "reasoning", content: "needle in thought" }),
			msg({
				id: "t1",
				role: "tool",
				content: "other output",
				meta: { toolName: "read_file", contentSummary: "src/foo.ts" },
			}),
			msg({ id: "a1", role: "assistant", content: "done" }),
		];

		const convOnly = buildAgentConversationTimelineNodes({ messages, visibility: "conversation_only" });
		expect(convOnly.nodes.map((n) => n.kind)).toEqual(["primary_message", "primary_message"]);

		const searchHit = buildAgentConversationTimelineNodes({
			messages,
			visibility: "all_records",
			searchQuery: "needle",
		});
		expect(searchHit.nodes).toHaveLength(1);
		expect(searchHit.matchingItemCount).toBe(1);
		expect(searchHit.nodes[0]).toMatchObject({
			kind: "activity_group",
			counts: { searchMatchCount: 1 },
		});
	});
});
