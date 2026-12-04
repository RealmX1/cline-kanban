import { describe, expect, it } from "vitest";

import {
	parseHookIngestRequest,
	parseTaskSessionStartRequest,
	parseWorkspaceFileSearchRequest,
	parseWorktreeDeleteRequest,
} from "../../src/core/api-validation";

describe("parseWorkspaceFileSearchRequest", () => {
	it("parses q and limit", () => {
		const parsed = parseWorkspaceFileSearchRequest(new URLSearchParams({ q: "  src/runtime ", limit: "25" }));
		expect(parsed).toEqual({
			query: "src/runtime",
			limit: 25,
		});
	});

	it("treats missing q as empty query", () => {
		const parsed = parseWorkspaceFileSearchRequest(new URLSearchParams({ limit: "10" }));
		expect(parsed).toEqual({
			query: "",
		});
	});

	it("does not accept legacy query alias", () => {
		const parsed = parseWorkspaceFileSearchRequest(new URLSearchParams({ query: "legacy" }));
		expect(parsed).toEqual({
			query: "",
		});
	});

	it("throws when limit is invalid", () => {
		expect(() => {
			parseWorkspaceFileSearchRequest(new URLSearchParams({ q: "board", limit: "0" }));
		}).toThrow("Invalid file search limit parameter.");
	});
});

describe("parseWorktreeDeleteRequest", () => {
	it("保留完整归档凭据，不在规范化 taskId 时丢失清理授权", () => {
		const credential = {
			closureRequestId: "11111111-1111-4111-8111-111111111111",
			taskIncarnationCreatedAtEpochMs: 1,
		};
		expect(
			parseWorktreeDeleteRequest({ taskId: " task-1 ", taskClosureArchiveCleanupCredential: credential }),
		).toEqual({ taskId: "task-1", taskClosureArchiveCleanupCredential: credential });
	});
	it("不再接受「删 worktree 后清 commit integration provenance」的旧标记（落地数据保全，dd2db Y-PHASE-3）", () => {
		expect(
			parseWorktreeDeleteRequest({
				taskId: "  task-1  ",
				removeTaskCommitIntegrationProvenanceAfterWorktreeDeletion: true,
			}),
		).toEqual({ taskId: "task-1" });
	});
});

describe("parseHookIngestRequest", () => {
	it("parses and trims task and workspace identifiers", () => {
		const parsed = parseHookIngestRequest({
			taskId: "  task-123  ",
			workspaceId: "  workspace-456  ",
			event: "to_review",
			metadata: {
				source: " claude ",
				activityText: " Using Read ",
			},
		});
		expect(parsed).toEqual({
			taskId: "task-123",
			workspaceId: "workspace-456",
			event: "to_review",
			metadata: {
				source: "claude",
				activityText: "Using Read",
				hookEventName: undefined,
				toolName: undefined,
				finalMessage: undefined,
				notificationType: undefined,
			},
		});
	});

	it("throws when workspaceId is missing", () => {
		expect(() => {
			parseHookIngestRequest({
				taskId: "task-1",
				workspaceId: "   ",
				event: "to_review",
			});
		}).toThrow("Missing workspaceId");
	});
});

describe("parseTaskSessionStartRequest", () => {
	it("把旧字段 resumeFromTrash 归一化为续跑成因并修剪任务标识", () => {
		const parsed = parseTaskSessionStartRequest({
			taskId: "  task-1  ",
			prompt: "",
			baseRef: "  main  ",
			resumeFromTrash: true,
		});
		expect(parsed).toEqual({
			taskId: "task-1",
			prompt: "",
			baseRef: "main",
			priorAgentConversationResumption: { resumptionCause: "legacy_resume_from_trash" },
		});
	});

	it("把旧字段 resumePriorAgentConversationWithoutResendingPrompt 归一化为不带恢复效果的成因", () => {
		const parsed = parseTaskSessionStartRequest({
			taskId: "task-1",
			prompt: "",
			baseRef: "main",
			resumePriorAgentConversationWithoutResendingPrompt: true,
		});
		expect(parsed).toEqual({
			taskId: "task-1",
			prompt: "",
			baseRef: "main",
			priorAgentConversationResumption: { resumptionCause: "legacy_resume_without_resending_prompt" },
		});
	});

	it("两个旧字段同时为真时按 resumeFromTrash 归一化（其附带效果是超集）", () => {
		const parsed = parseTaskSessionStartRequest({
			taskId: "task-1",
			prompt: "",
			baseRef: "main",
			resumeFromTrash: true,
			resumePriorAgentConversationWithoutResendingPrompt: true,
		});
		expect(parsed.priorAgentConversationResumption).toEqual({ resumptionCause: "legacy_resume_from_trash" });
		expect(parsed).not.toHaveProperty("resumeFromTrash");
		expect(parsed).not.toHaveProperty("resumePriorAgentConversationWithoutResendingPrompt");
	});

	it("新字段在场时以新字段为准，旧字段被丢弃", () => {
		const parsed = parseTaskSessionStartRequest({
			taskId: "task-1",
			prompt: "",
			baseRef: "main",
			resumeFromTrash: true,
			priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" },
		});
		expect(parsed.priorAgentConversationResumption).toEqual({
			resumptionCause: "agent_session_transport_channel_switch",
		});
		expect(parsed).not.toHaveProperty("resumeFromTrash");
	});

	it("旧字段为 false 或缺省时保持全新开局", () => {
		const parsed = parseTaskSessionStartRequest({
			taskId: "task-1",
			prompt: "",
			baseRef: "main",
			resumeFromTrash: false,
		});
		expect(parsed).not.toHaveProperty("priorAgentConversationResumption");
		expect(parsed).not.toHaveProperty("resumeFromTrash");
	});
});
