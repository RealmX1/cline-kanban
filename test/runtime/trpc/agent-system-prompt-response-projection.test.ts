import { describe, expect, it, vi } from "vitest";
import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { stripRuntimeOnlyTaskSessionSummaryFieldsDeeply } from "../../../src/core/browser-task-session-summary-projection";
import { mergeSummaryWithFacets } from "../../../src/core/session-activity";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";

vi.mock("../../../src/state/duplicate-project-consolidation-status", () => ({
	assertWorkspaceHasNotBeenConsolidated: async () => {},
}));

const taskId = "task";
const workspaceScope = { workspaceId: "isolated-workspace", workspacePath: "/isolated/project" };
const summary: RuntimeTaskSessionSummary = {
	...createDefaultAcpSummary(taskId, "codex"),
	codexNativeSessionControlEndpoint: {
		workspaceId: workspaceScope.workspaceId,
		conversationSessionId: taskId,
		runtimeSessionIncarnationId: "339f4c80-26bb-4aa3-8b51-f54a0a82b2a4",
		socketPath: "/isolated/codex-control.sock",
	},
	agentSessionForkReplayLaunchArguments: {
		sourceAgentId: "codex",
		modelArgumentLiteral: null,
		appendSystemPromptText: "Internal fork arguments",
		settingsFilePath: null,
		capturedAt: 1,
	},
	sessionSystemPromptSnapshot: {
		harness: "codex",
		kanbanGuidance: "Internal launch guidance",
		guidanceTemplate: "Internal template",
		usesCustomGuidance: true,
		extraAppend: null,
		generatedGuidance: [],
		base: { status: "unrecorded", source: null, text: null },
		append: { status: "handed_to_harness", source: "-c", text: "Internal launch guidance" },
		replayNativeBase: null,
	},
};

function createTestCaller(
	recordExplicitTaskConversationSessionStart = vi.fn(async () => {}),
	claims?: Record<string, string>,
	cardSession = summary,
) {
	const response = { ok: true, summary };
	const cardSnapshot = {
		workspaceId: workspaceScope.workspaceId,
		taskCard: {
			id: taskId,
			title: "Task",
			prompt: "Task",
			baseRef: "main",
			startInPlanMode: false,
			createdAt: 1,
			updatedAt: 1,
		},
		boardColumnIdContainingTaskCard: "in_progress",
		taskSessionSummaryLiveInRuntimeProcessMemory: cardSession,
		taskSessionSummaryPersistedInWorkspaceSessionsFile: cardSession,
	} as const;
	const runtimeApi = {
		recordExplicitTaskConversationSessionStart,
		startTaskSession: async () => response,
		refreshTaskTerminal: async () => response,
		listTaskConversationSessions: async () => ({ sessions: [summary], creations: [] }),
		getTaskConversationSession: async () => ({
			summary,
			reports: [],
			creation: null,
			history: { availability: "available", messages: [], nextCursor: null, notice: null },
		}),
	} satisfies Partial<RuntimeTrpcContext["runtimeApi"]>;
	const taskCardActionApi = {
		readTaskCardWithBoardColumn: async () => ({
			taskCardLookupOutcome: "task_card_found_on_workspace_board",
			taskCardSnapshot: cardSnapshot,
		}),
		startTaskCardAgentSessionMovingItIntoInProgress: async () => ({
			boardColumnIdOfTaskCardBeforeAction: "backlog",
			taskCardWasMovedIntoInProgressColumnByThisAction: true,
			agentSessionStartOutcome: "agent_session_started",
			agentSessionStartFailureMessage: null,
			ensuredTaskWorktreeWarningMessage: null,
			startedAgentSessionSummary: summary,
			taskCardSnapshotAfterAction: cardSnapshot,
		}),
	} satisfies Partial<RuntimeTrpcContext["taskCardActionApi"]>;
	return runtimeAppRouter.createCaller({
		requestedWorkspaceId: workspaceScope.workspaceId,
		workspaceScope,
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: claims
				? {
						cliActorClaimsRequestHeaderStatus: "present",
						claims: { claimedEnvironmentVariableValuesByName: claims },
					}
				: { cliActorClaimsRequestHeaderStatus: "absent" },
			webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
		},
		runtimeApi,
		taskCardActionApi,
		workspaceApi: {
			persistNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart: async () => ({
				repoPath: workspaceScope.workspacePath,
				statePath: "/isolated/state",
				git: { currentBranch: null, defaultBranch: null, branches: [] },
				board: { columns: [] },
				sessions: { [taskId]: cardSession },
				revision: 1,
			}),
		},
	} as unknown as RuntimeTrpcContext);
}

describe("旧侧栏的路由门禁", () => {
	const retiredId = "__home_agent__:workspace:claude";
	it("显式启动和刷新不能清除旧会话的停止标记", async () => {
		const recordStart = vi.fn(async () => {});
		const caller = createTestCaller(recordStart);
		for (const response of await Promise.all([
			caller.runtime.startTaskSession({ taskId: retiredId, baseRef: "main", prompt: "" }),
			caller.runtime.refreshTaskTerminal({ taskId: retiredId }),
		]))
			expect(response).toMatchObject({ ok: false, error: expect.stringContaining("旧侧栏 Agent 已退役") });
		expect(recordStart).not.toHaveBeenCalled();
		await caller.runtime.refreshTaskTerminal({ taskId });
		expect(recordStart).toHaveBeenCalledExactlyOnceWith(workspaceScope, taskId);
	});
	it.each(["KANBAN_TASK_ID", "KANBAN_TASK_CONVERSATION_SESSION_ID"])(
		"%s 为旧身份时拒绝写入但保留查询",
		async (key) => {
			const recordStart = vi.fn(async () => {});
			const caller = createTestCaller(recordStart, { [key]: retiredId });
			await expect(caller.runtime.refreshTaskTerminal({ taskId })).rejects.toThrow("旧侧栏 Agent 已退役");
			expect(recordStart).not.toHaveBeenCalled();
			expect((await caller.runtime.listTaskConversationSessions({ taskId })).sessions).toHaveLength(1);
		},
	);
});

it("读卡、建卡整板响应及对端嵌套摘要仅投影旧 ACP 失败分类，不修改原件", async () => {
	const warningMessage = "Error: request failed\nPrompt: private";
	const failed = mergeSummaryWithFacets(summary, {
		turnOwner: "user",
		liveness: "failed",
		userTurnKind: "error",
		reviewReason: "error",
		warningMessage,
	});
	const caller = createTestCaller(undefined, undefined, failed);
	const card = await caller.taskCardAction.readTaskCardWithBoardColumn({ taskId });
	if (card.taskCardLookupOutcome !== "task_card_found_on_workspace_board") throw new Error("未返回测试任务。");
	const board = await caller.workspace.persistNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart({
		newBacklogTaskCardsCreatedFromWebUi: [{ ...card.taskCardSnapshot.taskCard, id: "other" }],
		boardMutationInitiatorOfNewBacklogTaskCards: "web_ui_user_gesture",
	});
	const peer = stripRuntimeOnlyTaskSessionSummaryFieldsDeeply({ sessions: [failed] });
	for (const projected of [
		card.taskCardSnapshot.taskSessionSummaryLiveInRuntimeProcessMemory,
		card.taskCardSnapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile,
		board.sessions[taskId],
		peer.sessions[0],
	]) {
		expect(projected?.warningMessage).toBe("ACP 原因未知");
		expect(JSON.stringify(projected)).not.toContain("private");
	}
	expect(failed.warningMessage).toBe(warningMessage);
});

describe("system prompt evidence is scoped to the editor", () => {
	it("projects list and detail responses", async () => {
		const caller = createTestCaller();
		const list = await caller.runtime.listTaskConversationSessions({ taskId });
		const detail = await caller.runtime.getTaskConversationSession({ taskId, taskConversationSessionId: taskId });
		for (const item of [list.sessions[0], detail.summary]) {
			expect(item?.taskId).toBe(taskId);
			expect(item).not.toHaveProperty("sessionSystemPromptSnapshot");
			expect(item).not.toHaveProperty("agentSessionForkReplayLaunchArguments");
		}
	});

	it("projects successful start and refresh responses while retaining the local plan control endpoint", async () => {
		const caller = createTestCaller();
		const started = await caller.runtime.startTaskSession({ taskId, prompt: "", baseRef: "main" });
		const refreshed = await caller.runtime.refreshTaskTerminal({ taskId });
		for (const result of [started, refreshed]) {
			expect(result.ok).toBe(true);
			expect(result.summary?.taskId).toBe(taskId);
			expect(result.summary).not.toHaveProperty("sessionSystemPromptSnapshot");
			expect(result.summary).not.toHaveProperty("agentSessionForkReplayLaunchArguments");
			expect(result.summary?.codexNativeSessionControlEndpoint).toEqual(summary.codexNativeSessionControlEndpoint);
		}
	});
	it("projects the live and persisted summaries nested inside card start and detail responses", async () => {
		const caller = createTestCaller();
		const card = await caller.taskCardAction.readTaskCardWithBoardColumn({ taskId });
		const started = await caller.taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress({ taskId });
		if (card.taskCardLookupOutcome !== "task_card_found_on_workspace_board") throw new Error("未返回测试任务。");
		for (const item of [
			started.startedAgentSessionSummary,
			started.taskCardSnapshotAfterAction.taskSessionSummaryLiveInRuntimeProcessMemory,
			card.taskCardSnapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile,
		]) {
			expect(item?.taskId).toBe(taskId);
			expect(item).not.toHaveProperty("sessionSystemPromptSnapshot");
			expect(item).not.toHaveProperty("agentSessionForkReplayLaunchArguments");
			expect(item?.codexNativeSessionControlEndpoint).toEqual(summary.codexNativeSessionControlEndpoint);
		}
	});

	it("rejects saving nativeBase for antigravity with BAD_REQUEST", async () => {
		const caller = createTestCaller();
		await expect(
			caller.agentSystemPrompt.save({
				harness: "antigravity",
				layer: "nativeBase",
				expectedValue: null,
				value: "Unsupported base",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "Antigravity CLI 未提供基础系统提示词替换入口。",
		});
	});
});
