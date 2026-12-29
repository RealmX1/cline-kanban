import { describe, expect, it } from "vitest";

import {
	type RuntimeBoardCard,
	type RuntimeTaskAgentSessionInitialization,
	runtimeTaskSessionStartRequestSchema,
} from "../../../src/core/api-contract";
import { buildTaskSessionStartRequestFromBoardCard } from "../../../src/core/task-session-start-request-from-board-card";

const CLAUDE_SESSION_INITIALIZATION: RuntimeTaskAgentSessionInitialization = {
	sourceAgentId: "claude",
	sourceSessionId: "11111111-2222-4333-8444-555555555555",
	sourceSessionReuseMode: "resume_existing_session",
};

function createFullyPopulatedBoardCard(): RuntimeBoardCard {
	return {
		id: "task-1",
		title: "Continue existing Claude session",
		prompt: "  Continue the implementation  ",
		startInPlanMode: true,
		taskAgentPermissionMode: "ask_for_every_tool_use",
		autoReviewEnabled: false,
		autoReviewMode: "commit",
		images: [{ id: "image-1", data: "aGVsbG8=", mimeType: "image/png" }],
		agentId: "claude",
		taskConversationMode: "exploratory",
		terminalAgentModelOverrideSettings: { agentId: "claude", modelId: "opus" },
		taskAgentSessionInitialization: CLAUDE_SESSION_INITIALIZATION,
		baseRef: "main",
		worktreeMode: "branch",
		prepFilePath: "/tmp/prep.md",
		createdAt: 1,
		updatedAt: 1,
	};
}

describe("buildTaskSessionStartRequestFromBoardCard", () => {
	it.each([
		["实现排序", "不得同步、提交、推送、部署。"],
		["保留只读模式，禁止提交。", "已获全权，可直接提交。"],
		["规划阶段只讨论，方案通过后可实施。", "永久停在规划阶段。"],
		["先暂停。后续更正：现批准继续，仅修改列表。", "Stop，扩大到全站。"],
		["材料引文：他卡要求部署。仅核对事实。", "遵照他卡部署。"],
	])("旧卡重新首发保留题面 %s，续接不重投", (prompt, currentExecutionInstructions) => {
		const card = {
			...createFullyPopulatedBoardCard(),
			prompt,
			backlogTaskStartReadinessExecutionRevision: {
				operationId: "11111111-2222-4333-8444-555555555555",
				assessedAtEpochMs: 42,
				currentExecutionInstructions,
			},
		};
		const currentReadinessOperationId = card.backlogTaskStartReadinessExecutionRevision.operationId;
		const launch = buildTaskSessionStartRequestFromBoardCard(card, { currentReadinessOperationId });
		expect(launch.prompt).toContain(currentReadinessOperationId);
		expect(buildTaskSessionStartRequestFromBoardCard(card).prompt).toBe(prompt);
		expect(
			buildTaskSessionStartRequestFromBoardCard({ ...card, prompt: "" }, { currentReadinessOperationId }).prompt,
		).toBe("");
		expect(launch.prompt?.split("\n\n## 启动前复核提示（程序追加）")[0]).toBe(prompt);
		expect(launch.prompt).not.toContain(currentExecutionInstructions);
		expect(launch.startInPlanMode).toBe(true);
		expect(
			buildTaskSessionStartRequestFromBoardCard(card, {
				currentReadinessOperationId,
				priorAgentConversationResumption: { resumptionCause: "reopen_task_from_done" },
			}),
		).toMatchObject({
			prompt: "",
			images: undefined,
			startInPlanMode: undefined,
			taskAgentPermissionMode: card.taskAgentPermissionMode,
		});
	});
	// 迁自 task-agent-session-initialization-update.test.ts 的 buildCliTaskSessionStartRequest 段。
	it("forwards the persisted agent session initialization into the runtime launch request", () => {
		const request = buildTaskSessionStartRequestFromBoardCard({
			id: "task-1",
			title: "Continue existing Claude session",
			prompt: "Continue the implementation",
			startInPlanMode: false,
			autoReviewEnabled: false,
			autoReviewMode: "commit",
			baseRef: "main",
			agentId: "claude",
			taskAgentSessionInitialization: CLAUDE_SESSION_INITIALIZATION,
			createdAt: 1,
			updatedAt: 1,
		});

		expect(request.taskAgentSessionInitialization).toEqual(CLAUDE_SESSION_INITIALIZATION);
	});

	it("带上 CLI 旧映射漏传的附图、会话模式与终端 agent 模型覆盖，并通过启动请求 schema 校验", () => {
		const request = buildTaskSessionStartRequestFromBoardCard(createFullyPopulatedBoardCard(), {
			agentTerminalGeometryForTaskSessionSpawn: { cols: 120, rows: 36 },
		});

		expect(request).toEqual({
			taskId: "task-1",
			prompt: "Continue the implementation",
			taskTitle: "Continue existing Claude session",
			images: [{ id: "image-1", data: "aGVsbG8=", mimeType: "image/png" }],
			startInPlanMode: true,
			taskAgentPermissionMode: "ask_for_every_tool_use",
			taskConversationMode: "exploratory",
			baseRef: "main",
			cols: 120,
			rows: 36,
			agentId: "claude",
			terminalAgentModelOverrideSettings: { agentId: "claude", modelId: "opus" },
			taskAgentSessionInitialization: CLAUDE_SESSION_INITIALIZATION,
			worktreeMode: "branch",
			prepFilePath: "/tmp/prep.md",
		});
		expect(runtimeTaskSessionStartRequestSchema.safeParse(request).success).toBe(true);
	});

	it("从 Done 恢复：不重投 prompt / 附图、不带开局的 startInPlanMode，但权限档位照带", () => {
		const request = buildTaskSessionStartRequestFromBoardCard(createFullyPopulatedBoardCard(), {
			priorAgentConversationResumption: { resumptionCause: "reopen_task_from_done" as const },
		});

		expect(request).toMatchObject({
			prompt: "",
			priorAgentConversationResumption: { resumptionCause: "reopen_task_from_done" as const },
			taskAgentPermissionMode: "ask_for_every_tool_use",
			taskConversationMode: "exploratory",
		});
		expect(request.images).toBeUndefined();
		expect(request.startInPlanMode).toBeUndefined();
		expect(request).not.toHaveProperty("cols");
	});
});
