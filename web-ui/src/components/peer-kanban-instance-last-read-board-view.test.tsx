import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PeerKanbanInstanceLastReadBoardView } from "@/components/peer-kanban-instance-last-read-board-view";
import { TooltipProvider } from "@/components/ui/tooltip";
import { UnavailableProjectRuntimeState } from "@/components/unavailable-project-runtime-state";
import { resetTaskConversationHistoryClientCacheForTests } from "@/runtime/task-conversation-history-client-cache";
import type {
	RuntimeCachedTaskConversationHistorySession,
	RuntimeCachedTaskConversationHistorySummary,
	RuntimeProjectSummary,
	RuntimeWorkspaceStateResponse,
} from "@/runtime/types";
import {
	resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests,
	startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins,
	USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
} from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";

const { fetchLastReadBoard, listCachedSessions, readCachedSession, fetchPage } = vi.hoisted(() => ({
	fetchLastReadBoard: vi.fn(),
	listCachedSessions: vi.fn(),
	readCachedSession: vi.fn(),
	fetchPage: vi.fn(),
}));

vi.mock("@/runtime/peer-kanban-instance-last-read-board-query", () => ({
	fetchLastReadPeerKanbanInstanceWorkspaceBoard: fetchLastReadBoard,
}));
vi.mock("@/runtime/task-conversation-history-query", () => ({
	listCachedTaskConversationHistoryForWorkspace: listCachedSessions,
	readCachedTaskConversationHistory: readCachedSession,
	fetchTaskConversationHistoryPage: fetchPage,
	fetchTaskConversationHistoryMessageBodies: vi.fn(),
}));
vi.mock("@/runtime/runtime-config-query", () => ({
	fetchRuntimeConfig: async () => ({
		userInterfacePreferencesSharedAcrossBrowserOrigins:
			USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
	}),
	saveRuntimeConfig: vi.fn(),
}));

const actEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

const mockBoardState: RuntimeWorkspaceStateResponse = {
	repoPath: "/remote/repo",
	statePath: "/remote/state.json",
	git: {
		currentBranch: "main",
		defaultBranch: "main",
		branches: [{ name: "main" }],
	},
	board: {
		columns: [
			{
				id: "in_progress",
				title: "In Progress",
				cards: [
					{
						id: "task-remote-1",
						title: "远端缓存任务",
						taskSubtitle: "离线查看结论",
						prompt: "分析跨机缓存",
						startInPlanMode: false,
						baseRef: "main",
						createdAt: 1000,
						updatedAt: 2000,
					},
				],
			},
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Trash", cards: [] },
		],
	},
	sessions: {},
	revision: 1,
};

const cachedSummary: RuntimeCachedTaskConversationHistorySummary = {
	workspaceId: "peer11111111~ws-1",
	workspaceTaskId: "task-remote-1",
	taskIncarnationCreatedAtEpochMs: 1000,
	taskConversationSessionId: "task-remote-1",
	capturedAtEpochMs: 1700000000000,
	lastSyncedAtEpochMs: 1700000000000,
	completeness: "full_downloaded",
	messageCount: 2,
	totalDeferredItemCount: 1,
	cachedDeferredBodyCount: 1,
	estimatedRemainingBodyBytes: 0,
	hasOlderPages: false,
};

const cachedSession: RuntimeCachedTaskConversationHistorySession = {
	workspaceId: "peer11111111~ws-1",
	workspaceTaskId: "task-remote-1",
	taskIncarnationCreatedAtEpochMs: 1000,
	taskConversationSessionId: "task-remote-1",
	capturedAtEpochMs: 1700000000000,
	lastSyncedAtEpochMs: 1700000000000,
	completeness: "full_downloaded",
	totalDeferredItemCount: 1,
	cachedDeferredBodyCount: 1,
	estimatedRemainingBodyBytes: 0,
	snapshotHeadCursor: "head-1",
	nextCursor: null,
	availability: "available",
	notice: null,
	messages: [
		{ id: "m1", role: "user", content: "远端历史问题", createdAt: 1 },
		{ id: "m2", role: "assistant", content: "离线可读的远端回答", createdAt: 2 },
	],
};

describe("PeerKanbanInstanceLastReadBoardView 离线会话文档阅读", () => {
	let root: Root;
	let container: HTMLDivElement;
	let previousActEnvironment: boolean | undefined;

	beforeEach(async () => {
		previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.append(container);
		root = createRoot(container);
		resetTaskConversationHistoryClientCacheForTests();
		resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests();
		fetchLastReadBoard.mockReset().mockResolvedValue({
			qualifiedWorkspaceId: "peer11111111~ws-1",
			capturedAtEpochMs: 1700000000000,
			workspaceState: mockBoardState,
		});
		listCachedSessions.mockReset().mockResolvedValue([cachedSummary]);
		readCachedSession.mockReset().mockResolvedValue(cachedSession);
		fetchPage.mockReset();
		await act(async () => startLoadingUserInterfacePreferencesSharedAcrossBrowserOrigins());
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		resetTaskConversationHistoryClientCacheForTests();
		resetUserInterfacePreferencesSharedAcrossBrowserOriginsStoreForTests();
		actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
	});

	it("在离线旧看板展示已缓存会话徽标，并支持原地打开只读离线文档（不发起远端上游请求）", async () => {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<PeerKanbanInstanceLastReadBoardView qualifiedWorkspaceId="peer11111111~ws-1" />
				</TooltipProvider>,
			),
		);

		expect(container.textContent).toContain("远端缓存任务");
		const subtitle = container.querySelector('span[title="离线查看结论"]');
		expect(subtitle?.classList.contains("truncate")).toBe(true);
		await act(async () => {
			subtitle?.closest("button")?.click();
		});
		expect(subtitle?.classList.contains("truncate")).toBe(false);
		expect(container.textContent).toContain("已完整离线缓存");

		const openButton = [...container.querySelectorAll("button")].find((btn) =>
			btn.textContent?.includes("阅读离线会话文档"),
		);
		expect(openButton).toBeDefined();
		await act(async () => {
			openButton?.click();
		});

		expect(container.textContent).toContain("离线可读的远端回答");
		expect(container.textContent).toContain("离线只读文档");
		expect(fetchPage).not.toHaveBeenCalled();

		const backButton = [...container.querySelectorAll("button")].find((btn) =>
			btn.textContent?.includes("返回离线看板"),
		);
		await act(async () => {
			backButton?.click();
		});
		expect(container.textContent).toContain("只读旧数据");
	});

	it("通过 initialTaskId (?task=) 直达离线远端任务时自动打开本机离线缓存文档", async () => {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<PeerKanbanInstanceLastReadBoardView
						qualifiedWorkspaceId="peer11111111~ws-1"
						initialTaskId="task-remote-1"
					/>
				</TooltipProvider>,
			),
		);

		expect(container.textContent).toContain("离线可读的远端回答");
		expect(fetchPage).not.toHaveBeenCalled();
	});

	it("撤权状态（owning_peer_kanban_instance_access_denied）严格不读取也不展示任何离线缓存", async () => {
		const revokedProject: RuntimeProjectSummary = {
			id: "peer11111111~ws-1",
			name: "remote-repo",
			path: "/remote/repo",
			taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
			inProgressTaskDetails: [],
			crossProjectTaskSwitcherEntries: [],
			availability: {
				status: "unavailable",
				reason: "owning_peer_kanban_instance_access_denied",
			},
			owningPeerKanbanInstance: {
				persistentKanbanInstanceId: "peer11111111",
				displayName: "M4 MM",
				reachabilityStatus: "access_denied",
				grantedPermissionLevel: null,
				lastSuccessfulReadAtEpochMs: null,
			},
		};

		await act(async () =>
			root.render(
				<TooltipProvider>
					<UnavailableProjectRuntimeState
						project={revokedProject}
						initialTaskId="task-remote-1"
						onRecheck={() => {}}
					/>
				</TooltipProvider>,
			),
		);

		expect(container.textContent).toContain("授权已被撤销");
		expect(listCachedSessions).not.toHaveBeenCalled();
		expect(readCachedSession).not.toHaveBeenCalled();
		expect(container.textContent).not.toContain("离线可读的远端回答");
	});

	it("旧看板读取失败时仍可浏览本机缓存的离线会话文档，且切换 initialTaskId 会重新自动打开目标任务", async () => {
		fetchLastReadBoard.mockRejectedValueOnce(new Error("board snapshot corrupt"));
		await act(async () =>
			root.render(
				<TooltipProvider>
					<PeerKanbanInstanceLastReadBoardView
						qualifiedWorkspaceId="peer11111111~ws-1"
						initialTaskId="task-remote-1"
					/>
				</TooltipProvider>,
			),
		);
		// Despite board snapshot error, cached session opens cleanly!
		expect(container.textContent).toContain("离线可读的远端回答");

		// Return to fallback cached list
		const backButton = [...container.querySelectorAll("button")].find((btn) =>
			btn.textContent?.includes("返回离线看板"),
		);
		await act(async () => {
			backButton?.click();
		});
		expect(container.textContent).toContain("board snapshot corrupt");
		expect(container.textContent).toContain("task-remote-1");

		// Switching initialTaskId to another task resets dismiss state and opens it
		const summary2: RuntimeCachedTaskConversationHistorySummary = {
			...cachedSummary,
			workspaceTaskId: "task-remote-2",
			taskConversationSessionId: "task-remote-2",
		};
		const session2: RuntimeCachedTaskConversationHistorySession = {
			...cachedSession,
			workspaceTaskId: "task-remote-2",
			taskConversationSessionId: "task-remote-2",
			messages: [{ id: "m9", role: "assistant", content: "第二个离线任务正文", createdAt: 9 }],
		};
		listCachedSessions.mockResolvedValue([cachedSummary, summary2]);
		readCachedSession.mockResolvedValue(session2);
		await act(async () =>
			root.render(
				<TooltipProvider>
					<PeerKanbanInstanceLastReadBoardView
						qualifiedWorkspaceId="peer11111111~ws-2"
						initialTaskId="task-remote-1"
					/>
				</TooltipProvider>,
			),
		);
		const back2 = [...container.querySelectorAll("button")].find((btn) => btn.textContent?.includes("返回离线看板"));
		await act(async () => {
			back2?.click();
		});
		await act(async () =>
			root.render(
				<TooltipProvider>
					<PeerKanbanInstanceLastReadBoardView
						qualifiedWorkspaceId="peer11111111~ws-2"
						initialTaskId="task-remote-2"
					/>
				</TooltipProvider>,
			),
		);
		expect(container.textContent).toContain("第二个离线任务正文");
	});

	it("离线旧看板遇到同 ID 新代次卡片时，不把旧代次会话缓存错误展示为新任务文档", async () => {
		const olderIncarnationSummary: RuntimeCachedTaskConversationHistorySummary = {
			...cachedSummary,
			taskIncarnationCreatedAtEpochMs: 1000,
		};
		listCachedSessions.mockResolvedValue([olderIncarnationSummary]);
		const newerBoardState = structuredClone(mockBoardState);
		const firstCard = newerBoardState.board.columns[0]?.cards[0];
		if (firstCard) {
			firstCard.createdAt = 5000;
		}
		fetchLastReadBoard.mockResolvedValue({
			capturedAtEpochMs: 6000,
			workspaceState: newerBoardState,
		});

		await act(async () =>
			root.render(
				<TooltipProvider>
					<PeerKanbanInstanceLastReadBoardView
						qualifiedWorkspaceId="peer11111111~ws-incarnation"
						initialTaskId="task-remote-1"
					/>
				</TooltipProvider>,
			),
		);

		expect(container.textContent).not.toContain("离线可读的远端回答");
		expect(container.textContent).not.toContain("阅读离线会话文档");
		expect(container.textContent).toContain("只读旧数据");
	});
});
