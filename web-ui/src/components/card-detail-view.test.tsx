import { act, forwardRef, type ReactNode, useImperativeHandle } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CardDetailView } from "@/components/card-detail-view";
import type { AgentTerminalPanelProps } from "@/components/detail-panels/agent-terminal-panel";
import {
	CrossProjectRecentlyActiveTaskSwitcherHostContextProvider,
	type CrossProjectRecentlyActiveTaskSwitcherHostContextValue,
} from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { CrossProjectRecentlyActiveTaskSwitcherTaskRowExpandedTaskCard } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-expanded-task-card";
import { NonModalFloatingFormWindowHostProvider } from "@/components/non-modal-floating-form-window-host-provider";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createViewingSystemModelForTests } from "@/hooks/viewing-system-model-test-fixtures";
import { DEFAULT_DETAIL_TERMINAL_PANEL_WIDTH_PX } from "@/resize/use-card-detail-layout";
import { useSidebarVisibilityLayout } from "@/resize/use-sidebar-visibility-layout";
import * as agentSystemPromptQueries from "@/runtime/agent-system-prompt-query";
import * as taskVisualizationQueries from "@/runtime/task-visualization-query";
import type {
	RuntimeAgentSessionTransport,
	RuntimeConfigResponse,
	RuntimeProjectSummary,
	RuntimeTaskSessionSummary,
	TaskVisualizationPreviewRequestedMessage,
} from "@/runtime/types";
import * as sideSessionCreation from "@/state/side-session-creation-workbench-store";
import { taskMessageDraftSession } from "@/state/task-message-draft-session";
import { LocalStorageKey } from "@/storage/local-storage-store";
import {
	deliverTaskVisualizationStreamMessage,
	readTaskVisualizationBrowserPageId,
} from "@/stores/task-visualization-browser-bridge";
import { TERMINAL_THEME_COLORS } from "@/terminal/theme-colors";
import type { BoardCard, BoardColumn, BoardColumnId, CardSelection } from "@/types";

const mockUseRuntimeWorkspaceChanges = vi.fn();
const {
	mockAgentTerminalPanel,
	mockAgentConversationChatPanel,
	mockDiffViewerPanel,
	mockClineAppendToDraft,
	mockClineSendText,
	mockClineFocusAfterShortcutInsertion,
	mockTerminalFocusAfterShortcutInsertion,
	mockUseIsMobile,
	mockPromptLibraryPanel,
	mockUseAgentRaisedPendingUserDecision,
	mockAgentRaisedPendingUserDecisionPanel,
	mockUseConversationSessionTurnProjection,
	mockReadOnlyTaskConversationHistoryPanel,
	mockTaskConversationTranscriptDocumentReaderPanel,
} = vi.hoisted(() => ({
	mockAgentTerminalPanel: vi.fn(
		(_props: {
			panelBackgroundColor?: string;
			terminalBackgroundColor?: string;
			isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView?: boolean;
			headerInformationContent?: ReactNode;
			isRestartHotkeyEnabled?: boolean;
		}): ReactNode => null,
	),
	mockAgentConversationChatPanel: vi.fn((..._args: unknown[]) => null),
	mockReadOnlyTaskConversationHistoryPanel: vi.fn((_props: unknown) => <div data-testid="read-only-task-history" />),
	mockTaskConversationTranscriptDocumentReaderPanel: vi.fn((_props: unknown) => (
		<div data-testid="task-conversation-transcript-document-reader" />
	)),
	mockDiffViewerPanel: vi.fn((..._args: unknown[]) => null),
	mockClineAppendToDraft: vi.fn(),
	mockClineSendText: vi.fn(async () => {}),
	mockClineFocusAfterShortcutInsertion: vi.fn(() => true),
	mockTerminalFocusAfterShortcutInsertion: vi.fn(() => true),
	mockUseIsMobile: vi.fn(() => false),
	mockPromptLibraryPanel: vi.fn((_props: unknown) => null),
	mockUseAgentRaisedPendingUserDecision: vi.fn(),
	mockAgentRaisedPendingUserDecisionPanel: vi.fn((_props: unknown) => null),
	// 会话 turn 投影 hook 默认按「无数据」返回；各用例按需覆盖，避免真实 tRPC 请求进测试。
	mockUseConversationSessionTurnProjection: vi.fn((_input: unknown): { queryPhase: string; projection: unknown } => ({
		queryPhase: "idle",
		projection: null,
	})),
}));

vi.mock("@/hooks/use-is-mobile", () => ({
	useIsMobile: () => mockUseIsMobile(),
}));

vi.mock("@/components/detail-panels/agent-terminal-panel", () => ({
	AgentTerminalPanel: (props: AgentTerminalPanelProps) => {
		useImperativeHandle(props.shortcutInputFocusHandleRef, () => ({
			focusAgentInputAfterShortcutInsertion: mockTerminalFocusAfterShortcutInsertion,
		}));
		return mockAgentTerminalPanel(props);
	},
}));
vi.mock("@/components/detail-panels/read-only-task-conversation-history-panel", () => ({
	ReadOnlyTaskConversationHistoryPanel: mockReadOnlyTaskConversationHistoryPanel,
}));
vi.mock("@/components/detail-panels/task-conversation-transcript-document-reader-panel", () => ({
	TaskConversationTranscriptDocumentReaderPanel: mockTaskConversationTranscriptDocumentReaderPanel,
}));

vi.mock("@/components/detail-panels/agent-raised-pending-user-decision-panel", () => ({
	AgentRaisedPendingUserDecisionPanel: mockAgentRaisedPendingUserDecisionPanel,
}));

vi.mock("@/hooks/use-agent-raised-pending-user-decision", () => ({
	useAgentRaisedPendingUserDecision: (input: unknown) => mockUseAgentRaisedPendingUserDecision(input),
}));

vi.mock("@/components/detail-panels/agent-conversation-chat-panel", () => ({
	AgentConversationChatPanel: forwardRef((props: unknown, ref) => {
		mockAgentConversationChatPanel(props);
		useImperativeHandle(ref, () => ({
			appendToDraft: mockClineAppendToDraft,
			sendText: mockClineSendText,
			focusAgentInputAfterShortcutInsertion: mockClineFocusAfterShortcutInsertion,
		}));
		return <div data-testid="agent-conversation-chat-panel" />;
	}),
}));

vi.mock("@/components/detail-panels/viewing-system-panel", () => ({
	ViewingSystemPanel: () => <div data-testid="viewing-system-panel" />,
}));

vi.mock("@/components/detail-panels/diff-viewer-panel", () => ({
	DiffViewerPanel: (props: unknown) => {
		mockDiffViewerPanel(props);
		return <div data-testid="diff-viewer-panel" />;
	},
}));

vi.mock("@/components/detail-panels/file-tree-panel", () => ({
	FileTreePanel: () => <div data-testid="file-tree-panel" />,
}));

vi.mock("@/components/detail-panels/prompt-library-panel", () => ({
	PromptLibraryPanel: (props: { headerContent?: ReactNode }) => {
		mockPromptLibraryPanel(props);
		return <div data-testid="prompt-library-panel">{props.headerContent}</div>;
	},
}));

vi.mock("@/resize/resizable-bottom-pane", () => ({
	ResizableBottomPane: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/runtime/use-runtime-workspace-changes", () => ({
	useRuntimeWorkspaceChanges: (...args: unknown[]) => mockUseRuntimeWorkspaceChanges(...args),
}));

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceStateVersionValue: () => 0,
	useTaskWorkspaceInfoValue: () => null,
	useTaskWorkspaceSnapshotValue: () => null,
}));

vi.mock("@/hooks/use-conversation-session-turn-projection", () => ({
	useConversationSessionTurnProjection: (input: unknown) => mockUseConversationSessionTurnProjection(input),
}));

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutResetEffect: () => {},
}));

function createCard(id: string): BoardCard {
	return {
		id,
		title: `Task ${id}`,
		prompt: `Task ${id}`,
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1,
		updatedAt: 1,
	};
}

function createSelection(): CardSelection {
	const card = createCard("task-1");
	const columns: BoardColumn[] = [
		{
			id: "backlog",
			title: "Backlog",
			cards: [card],
		},
		{
			id: "in_progress",
			title: "In Progress",
			cards: [],
		},
		{
			id: "review",
			title: "Review",
			cards: [],
		},
		{
			id: "trash",
			title: "Done",
			cards: [],
		},
	];
	return {
		card,
		column: columns[0]!,
		allColumns: columns,
	};
}

function createSessionSummary(
	taskId = "task-1",
	overrides: Partial<RuntimeTaskSessionSummary> = {},
): RuntimeTaskSessionSummary {
	return {
		taskId,
		state: "running",
		agentId: "codex",
		workspacePath: "/tmp/worktree",
		pid: 123,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: 1,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		...overrides,
	};
}

// 面板分流只读 runtimeConfig 里的这一个字段，其余字段与本用例无关，故只造这一格。
function createRuntimeConfigWithOmpSessionTransportDefault(
	ompAgentSessionTransportForNewTasks: RuntimeAgentSessionTransport,
): RuntimeConfigResponse {
	return { ompAgentSessionTransportForNewTasks } as RuntimeConfigResponse;
}

function createSelectionInColumn(columnId: BoardColumnId): CardSelection {
	const card = createCard("task-1");
	const columns: BoardColumn[] = [
		{ id: "backlog", title: "Backlog", cards: [] },
		{ id: "in_progress", title: "In Progress", cards: [] },
		{ id: "review", title: "Review", cards: [] },
		{ id: "validation", title: "Validation", cards: [] },
		{ id: "trash", title: "Done", cards: [] },
	];
	const targetColumn = columns.find((column) => column.id === columnId);
	if (!targetColumn) {
		throw new Error(`Unknown column ${columnId}`);
	}
	targetColumn.cards.push(card);
	return {
		card,
		column: targetColumn,
		allColumns: columns,
	};
}

type MockedDiffViewerProps = {
	onAddToTerminal?: (formatted: string) => void;
	onSendToTerminal?: (formatted: string) => void;
};

function getLastMockFirstArg<T>(mockFn: { mock: { calls: unknown[][] } }): T {
	const lastCall = mockFn.mock.calls.at(-1);
	expect(lastCall).toBeDefined();
	return lastCall?.[0] as T;
}

function requireResizeSeparator(container: HTMLElement): HTMLElement {
	const separator = container.querySelector('[aria-label="Resize agent and diff panels"]');
	if (!(separator instanceof HTMLElement)) {
		throw new Error("Expected a resize separator.");
	}
	return separator;
}

function requireAgentPanel(container: HTMLElement): HTMLElement {
	const separator = requireResizeSeparator(container);
	const panel = separator.previousElementSibling;
	if (!(panel instanceof HTMLElement)) {
		throw new Error("Expected an agent panel element.");
	}
	return panel;
}

function setMainRowWidthForAgentResize(container: HTMLElement, width: number): void {
	const separator = requireResizeSeparator(container);
	if (!(separator.parentElement instanceof HTMLElement)) {
		throw new Error("Expected a main row element.");
	}
	Object.defineProperty(separator.parentElement, "offsetWidth", {
		configurable: true,
		value: width,
	});
}

function requireDetailDiffSeparator(container: HTMLElement): HTMLElement {
	const separator = container.querySelector('[aria-label="Resize detail diff panels"]');
	if (!(separator instanceof HTMLElement)) {
		throw new Error("Expected a detail diff resize separator.");
	}
	return separator;
}

function requireDetailDiffFileTreePanel(container: HTMLElement): HTMLElement {
	const separator = requireDetailDiffSeparator(container);
	const panel = separator.nextElementSibling;
	if (!(panel instanceof HTMLElement)) {
		throw new Error("Expected a detail diff file tree panel element.");
	}
	return panel;
}

function requireButtonWithExactText(container: HTMLElement, buttonText: string): HTMLButtonElement {
	const button = Array.from(container.querySelectorAll("button")).find(
		(candidateButton) => candidateButton.textContent?.trim() === buttonText,
	);
	if (!(button instanceof HTMLButtonElement)) {
		throw new Error(`Expected a button with text "${buttonText}".`);
	}
	return button;
}

function createSelectionWithSiblingCards(): CardSelection {
	const cards = [createCard("task-1"), createCard("task-2"), createCard("task-3")];
	const columns: BoardColumn[] = [
		{ id: "backlog", title: "Backlog", cards: [] },
		{ id: "in_progress", title: "In Progress", cards },
		{ id: "review", title: "Review", cards: [] },
		{ id: "validation", title: "Validation", cards: [] },
		{ id: "trash", title: "Done", cards: [] },
	];
	return {
		card: cards[1]!,
		column: columns[1]!,
		allColumns: columns,
	};
}

// 真实应用把 TooltipProvider 挂在 main.tsx 的根上（Radix 的 Tooltip 没有 Provider 会直接抛），
// 这里照同一个形态包裹整个 root，而不是给每一处 render 各加一层——后者只会制造大片与被测行为无关的改动。
function createRootRenderingInsideTooltipProvider(mountContainer: HTMLElement): Root {
	const reactRoot = createRoot(mountContainer);
	return {
		...reactRoot,
		render: (children: React.ReactNode) => reactRoot.render(<TooltipProvider>{children}</TooltipProvider>),
		unmount: () => reactRoot.unmount(),
	};
}

describe("CardDetailView", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;
	it.each(
		(["terminal", "chat", "history"] as const).flatMap((panel) =>
			[false, true].map((isMobile) => ({ panel, isMobile })),
		),
	)("项目入口位于会话信息最左侧，随归属更新且不重建内容（$panel，mobile=$isMobile）", async ({ panel, isMobile }) => {
		mockUseIsMobile.mockReturnValue(isMobile);
		mockAgentTerminalPanel.mockImplementation(({ headerInformationContent }) => (
			<div data-testid="agent-terminal-panel">{headerInformationContent}</div>
		));
		const project: RuntimeProjectSummary = {
			id: "workspace-1",
			name: "很长的项目名称 LongProjectNameForSessionToolbar",
			path: "/isolated/workspace-1",
			availability: { status: "available" },
			taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
			inProgressTaskDetails: [],
			crossProjectTaskSwitcherEntries: [],
		};
		const selection = createSelectionInColumn(panel === "history" ? "trash" : "in_progress");
		const summary = createSessionSummary("task-1", {
			agentId: panel === "chat" ? "omp" : "codex",
			sessionTransport: panel === "chat" ? "acp_stdio_subprocess" : "pty_terminal",
		});
		const onNarrowToFocusedTaskProject = vi.fn();
		const renderProject = async (focusedProject: RuntimeProjectSummary | null) =>
			act(async () =>
				root.render(
					<CardDetailView
						selection={selection}
						currentProjectId={focusedProject?.id ?? project.id}
						boardScopeFocusedTaskProject={focusedProject}
						onNarrowToFocusedTaskProject={onNarrowToFocusedTaskProject}
						sessionSummary={summary}
						taskSessions={{ "task-1": summary }}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
					/>,
				),
			);
		const projectButtonSelector = '[data-testid="agent-session-toolbar-focused-task-project-narrowing-button"]';
		await renderProject(project);
		const projectButton = container.querySelector<HTMLButtonElement>(projectButtonSelector);
		expect(projectButton).not.toBeNull();
		expect(projectButton?.nextElementSibling?.querySelector("button")?.getAttribute("aria-label")).toBe(
			"展开问答记录",
		);
		expect(projectButton?.textContent).toBe(project.name);
		expect(projectButton?.getAttribute("aria-label")).toBe(`仅显示项目 ${project.name}`);
		expect(projectButton?.title).toContain(`${project.name} (`);
		await act(async () => projectButton?.click());
		expect(onNarrowToFocusedTaskProject).toHaveBeenCalledTimes(1);

		const contentSelector =
			panel === "history"
				? '[data-testid="read-only-task-history"]'
				: panel === "chat"
					? '[data-testid="agent-conversation-chat-panel"]'
					: '[data-testid="agent-terminal-panel"]';
		const contentBeforeScopeChange = container.querySelector(contentSelector);
		await renderProject(null);
		expect(container.querySelector(projectButtonSelector)).toBeNull();
		expect(container.querySelector(contentSelector)).toBe(contentBeforeScopeChange);

		await renderProject({ ...project, id: "workspace-2", name: "另一个任务所属项目" });
		expect(container.querySelector(projectButtonSelector)?.textContent).toBe("另一个任务所属项目");
		expect(container.textContent).not.toContain(project.name);
	});
	it("详情重新渲染保留受控最大化，卸载时仅通知当前宿主恢复布局", async () => {
		const originalOnDiffExpandedChange = vi.fn();
		const currentOnDiffExpandedChange = vi.fn();
		const renderMaximizedControlledCardDetail = async (
			onDiffExpandedChange: (expanded: boolean) => void,
			selection = createSelection(),
		) =>
			act(async () =>
				root.render(
					<CardDetailView
						selection={selection}
						currentProjectId="workspace-1"
						sessionSummary={null}
						taskSessions={{}}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
						isDiffExpanded
						onDiffExpandedChange={onDiffExpandedChange}
					/>,
				),
			);
		await renderMaximizedControlledCardDetail(originalOnDiffExpandedChange);
		await renderMaximizedControlledCardDetail(currentOnDiffExpandedChange, {
			...createSelection(),
			card: createCard("task-2"),
		});
		expect(originalOnDiffExpandedChange).not.toHaveBeenCalled();
		expect(currentOnDiffExpandedChange).not.toHaveBeenCalled();
		expect(container.querySelector<HTMLElement>("[data-focus-view-agent-panel]")?.style.display).toBe("none");
		await act(async () => root.render(<div>跨项目打开的过渡外壳</div>));
		expect(originalOnDiffExpandedChange).not.toHaveBeenCalled();
		expect(currentOnDiffExpandedChange).toHaveBeenCalledExactlyOnceWith(false);
	});

	it.each([
		{ isMobile: false, initiallyHidden: false },
		{ isMobile: false, initiallyHidden: true },
		{ isMobile: true, initiallyHidden: true },
	])("有效预览只展开桌面工作台，保留最大化与其他偏好 %j", async ({ isMobile, initiallyHidden }) => {
		mockUseIsMobile.mockReturnValue(isMobile);
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		vi.spyOn(taskVisualizationQueries, "fetchTaskVisualizationArtifacts").mockResolvedValue({
			artifacts: [],
			taskAttribution: { workspaceId: "workspace-1", taskId: "task-1", taskTitle: "预览回归" },
			visualizationPublicationProtocolVersion: "task-visualization-artifacts/v1",
		});
		const onDiffExpandedChange = vi.fn();
		let sidebarVisibility!: ReturnType<typeof useSidebarVisibilityLayout>;
		function ControlledSidebarDetail() {
			sidebarVisibility = useSidebarVisibilityLayout();
			return (
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
					isDiffExpanded={!initiallyHidden}
					onDiffExpandedChange={onDiffExpandedChange}
					isFocusViewWorkbenchSidebarHidden={sidebarVisibility.isFocusViewWorkbenchSidebarHidden}
					onFocusViewWorkbenchSidebarHiddenChange={sidebarVisibility.setFocusViewWorkbenchSidebarHidden}
				/>
			);
		}
		await act(async () => root.render(<ControlledSidebarDetail />));
		await act(async () => {
			sidebarVisibility.setFocusViewWorkbenchSidebarHidden(initiallyHidden);
			sidebarVisibility.setHomeProjectSidebarHidden(true);
			sidebarVisibility.setFocusViewTaskListSidebarHidden(true);
		});
		const preservedPreferences = localStorage.getItem(LocalStorageKey.FocusViewTaskListSidebarHidden);
		const offeredPreview: TaskVisualizationPreviewRequestedMessage = {
			type: "task_visualization_preview_requested",
			workspaceId: "workspace-1",
			taskId: "task-1",
			browserPageId: readTaskVisualizationBrowserPageId(),
			deliveryAttemptId: crypto.randomUUID(),
			deliveryState: "offered",
			previewRequest: {
				previewRequestId: crypto.randomUUID(),
				visualizationArtifactId: "a".repeat(64),
				revisionId: "b".repeat(64),
				requestedAtMs: 1,
				displayedAtMs: null,
			},
		};
		await act(async () => deliverTaskVisualizationStreamMessage(offeredPreview));
		expect(sidebarVisibility.isFocusViewWorkbenchSidebarHidden).toBe(initiallyHidden);
		await act(async () => deliverTaskVisualizationStreamMessage({ ...offeredPreview, deliveryState: "accepted" }));
		expect(sidebarVisibility.isFocusViewWorkbenchSidebarHidden).toBe(isMobile && initiallyHidden);
		expect(sidebarVisibility.isHomeProjectSidebarHidden).toBe(true);
		expect(localStorage.getItem(LocalStorageKey.FocusViewTaskListSidebarHidden)).toBe(preservedPreferences);
		expect(onDiffExpandedChange).not.toHaveBeenCalled();
		if (!isMobile && !initiallyHidden)
			expect(container.querySelector<HTMLElement>("[data-focus-view-agent-panel]")?.style.display).toBe("none");
	});

	it.each([false, true])("Done 打开完整工作台并展示只读历史，禁用执行入口（mobile=%s）", async (isMobile) => {
		mockUseIsMobile.mockReturnValue(isMobile);
		const selection = createSelection();
		selection.column = { id: "trash", title: "Done", cards: [selection.card] };
		await act(async () =>
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId="workspace-1"
					selectedAgentId="codex"
					sessionSummary={createSessionSummary(selection.card.id, {
						agentId: "codex",
						pid: null,
						turnOwner: "user",
						liveness: "exited",
						userTurnKind: "review",
					})}
					taskSessions={{}}
					exploratoryFindings={[]}
					explorationThreadGraph={{ queryPhase: "idle", view: null, turnSourceUnavailableSessionIds: [] }}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			),
		);
		expect(container.querySelector('[data-testid="read-only-task-history"]')).not.toBeNull();
		expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
		expect(mockAgentConversationChatPanel).not.toHaveBeenCalled();
		expect(container.textContent).toContain("Main session");
		expect(container.textContent).toContain("Relations");
		expect(container.textContent).toContain("Findings");
		if (!isMobile) {
			const maintenanceButton = Array.from(container.querySelectorAll("button")).find((button) =>
				button.textContent?.includes("立即维护"),
			);
			expect(maintenanceButton?.disabled).toBe(true);
		}
		expect(container.querySelector("button[disabled]")?.textContent).toBeTruthy();
		if (isMobile) {
			await act(async () =>
				Array.from(container.querySelectorAll("button"))
					.find((button) => button.textContent === "Prompts")
					?.click(),
			);
		}
		expect(mockPromptLibraryPanel.mock.calls.at(-1)?.[0]).toEqual(
			expect.objectContaining({
				taskId: selection.card.id,
				projectId: "workspace-1",
				isTaskAgentExecutionDisabled: true,
				onQueuePromptForAfterCurrentTurn: undefined,
			}),
		);
	});

	it("Done 卡首帧按会话链接定位，任务归属或主会话变更后不读取之前的会话", async () => {
		const selection = createSelectionInColumn("trash");
		const sideSessionId = "side-session-from-old-project";
		const sideSession = createSessionSummary(sideSessionId, {
			taskConversationSessionMetadata: {
				workspaceTaskId: selection.card.id,
				taskConversationSessionRole: "by_the_way",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: selection.card.id,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: "旧项目侧会话",
			},
		});
		const originalUrl = window.location.href;
		const renderProject = async (projectId: string, expectedSessionId: string, card = selection.card) => {
			mockReadOnlyTaskConversationHistoryPanel.mockClear();
			await act(async () =>
				root.render(
					<CardDetailView
						selection={{ ...selection, card }}
						currentProjectId={projectId}
						sessionSummary={createSessionSummary(selection.card.id)}
						taskSessions={projectId === "old-project" ? { [sideSessionId]: sideSession } : {}}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
					/>,
				),
			);
			expect(mockReadOnlyTaskConversationHistoryPanel).toHaveBeenCalled();
			for (const [props] of mockReadOnlyTaskConversationHistoryPanel.mock.calls) {
				expect(props).toMatchObject({ workspaceId: projectId, taskConversationSessionId: expectedSessionId });
			}
		};
		try {
			window.history.replaceState(null, "", `?conversationSession=${sideSessionId}`);
			await renderProject("old-project", sideSessionId);
			window.history.replaceState(null, "", window.location.pathname);
			await renderProject("new-project", selection.card.id);
			await renderProject("new-project", "new-main", {
				...selection.card,
				mainTaskConversationSessionId: "new-main",
			});
		} finally {
			window.history.replaceState(null, "", originalUrl);
		}
	});

	it.each([false, true])(
		"查卡替换中部与工作栏时保留原任务 Agent 节点，返回后继续使用（mobile=%s）",
		async (isMobile) => {
			mockUseIsMobile.mockReturnValue(isMobile);
			mockAgentTerminalPanel.mockImplementation(() => <div data-testid="agent-terminal-panel" />);
			const render = async (showLookup: boolean) =>
				act(async () =>
					root.render(
						<CardDetailView
							selection={createSelection()}
							currentProjectId="workspace-1"
							selectedAgentId="claude"
							sessionSummary={null}
							taskSessions={{}}
							onSessionSummary={() => {}}
							onMoveToTrash={() => {}}
							bottomTerminalOpen={false}
							bottomTerminalTaskId={null}
							bottomTerminalSummary={null}
							onBottomTerminalClose={() => {}}
							taskLookupWorkbenchContent={
								showLookup ? <section data-testid="task-lookup-replacement">查卡工作台</section> : undefined
							}
						/>,
					),
				);
			await render(false);
			const terminal = container.querySelector('[data-testid="agent-terminal-panel"]');
			expect(terminal).not.toBeNull();
			await render(true);
			expect(container.querySelector('[data-testid="task-lookup-replacement"]')).not.toBeNull();
			expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBe(terminal);
			let hiddenAncestor: HTMLElement | null = terminal as HTMLElement;
			while (hiddenAncestor && hiddenAncestor.style.display !== "none")
				hiddenAncestor = hiddenAncestor.parentElement;
			expect(hiddenAncestor).not.toBeNull();
			await render(false);
			expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBe(terminal);
			expect(container.querySelector('[data-testid="task-lookup-replacement"]')).toBeNull();
		},
	);

	beforeEach(() => {
		window.localStorage.clear();
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRootRenderingInsideTooltipProvider(container);
		mockAgentTerminalPanel.mockClear();
		mockAgentTerminalPanel.mockImplementation(() => null);
		mockReadOnlyTaskConversationHistoryPanel.mockClear();
		mockAgentConversationChatPanel.mockClear();
		mockDiffViewerPanel.mockClear();
		mockClineAppendToDraft.mockClear();
		mockClineSendText.mockClear();
		mockClineFocusAfterShortcutInsertion.mockClear();
		mockTerminalFocusAfterShortcutInsertion.mockClear();
		mockUseIsMobile.mockReturnValue(false);
		mockPromptLibraryPanel.mockClear();
		mockUseAgentRaisedPendingUserDecision.mockReset();
		mockUseAgentRaisedPendingUserDecision.mockReturnValue({
			decision: null,
			isLoading: false,
			isSubmitting: false,
			answer: vi.fn(),
			dismiss: vi.fn(),
		});
		mockAgentRaisedPendingUserDecisionPanel.mockClear();
		mockUseConversationSessionTurnProjection.mockReset();
		mockUseConversationSessionTurnProjection.mockReturnValue({ queryPhase: "idle", projection: null });
		mockUseRuntimeWorkspaceChanges.mockReturnValue({
			changes: {
				files: [
					{
						path: "src/example.ts",
						status: "modified",
						additions: 1,
						deletions: 0,
						oldText: "before\n",
						newText: "after\n",
					},
				],
			},
			error: null,
			queryPhase: "ready",
			isRequestInFlight: false,
			refresh: vi.fn(),
		});
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		mockUseRuntimeWorkspaceChanges.mockReset();
		mockAgentTerminalPanel.mockClear();
		mockAgentConversationChatPanel.mockClear();
		mockDiffViewerPanel.mockClear();
		mockClineAppendToDraft.mockClear();
		mockClineSendText.mockClear();
		mockUseIsMobile.mockReset();
		mockPromptLibraryPanel.mockClear();
		mockUseAgentRaisedPendingUserDecision.mockReset();
		mockAgentRaisedPendingUserDecisionPanel.mockClear();
		mockUseConversationSessionTurnProjection.mockReset();
		vi.restoreAllMocks();
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("defaults to Relations and standalone Queue without collecting workspace changes", async () => {
		const sessionSummary = createSessionSummary();
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="codex"
					sessionSummary={sessionSummary}
					taskSessions={{ "task-1": sessionSummary }}
					onCreateTaskConversationSession={async () => ({ ok: true })}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(mockUseRuntimeWorkspaceChanges.mock.calls.at(-1)?.[0]).toBeNull();
		expect(
			container.querySelector('[data-task-workbench-module="cross_task_relations"]')?.hasAttribute("hidden"),
		).toBe(false);
		expect(container.querySelector('[data-task-workbench-module="prompt_queue"]')?.hasAttribute("hidden")).toBe(
			false,
		);
		expect(container.querySelector('[data-task-workbench-module="task_sessions"]')?.hasAttribute("hidden")).toBe(
			true,
		);
		expect(container.querySelector('[data-task-workbench-module="prompt_tools"]')?.hasAttribute("hidden")).toBe(true);
		// Prompts 内只保留 Prompts / Commands，不再嵌套 Queue 子页签。
		const promptToolsModule = container.querySelector('[data-task-workbench-module="prompt_tools"]');
		expect(promptToolsModule?.querySelector('[data-testid="prompt-library-panel"]')).not.toBeNull();
		expect(promptToolsModule?.textContent).not.toContain("Queue");
		expect(container.querySelector('[data-testid="diff-viewer-panel"]')).toBeNull();
		expect(container.querySelector("[data-mobile-focused-task-card-header]")).toBeNull();
	});

	it("按当前选中的主/By-the-way 会话隔离待答 taskId、实时 hook signal 与 turn sequence", async () => {
		mockUseIsMobile.mockReturnValue(true);
		const mainHookActivity = {
			activityText: "main activity",
			toolName: "Read",
			toolInputSummary: null,
			finalMessage: null,
			hookEventName: "PostToolUse",
			notificationType: null,
			source: "claude",
		};
		const childHookActivity = {
			...mainHookActivity,
			activityText: "child question",
			toolName: "AskUserQuestion",
			hookEventName: "PreToolUse",
		};
		const mainSummary = createSessionSummary("task-1", {
			latestHookActivity: mainHookActivity,
			agentResponseGenerationTurnSequence: 3,
		});
		const childTaskId = "task-conversation-session-child";
		const childSummary = createSessionSummary(childTaskId, {
			latestHookActivity: childHookActivity,
			agentResponseGenerationTurnSequence: 9,
			taskConversationSessionMetadata: {
				workspaceTaskId: "task-1",
				taskConversationSessionRole: "by_the_way",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: 1,
				mainSessionOriginUserMessagePreview: "main prompt",
				latestUserMessagePreview: "side question",
			},
		});
		mockUseAgentRaisedPendingUserDecision.mockImplementation(({ taskId }: { taskId: string }) => ({
			decision:
				taskId === childTaskId
					? {
							decisionId: `${childTaskId}:question-1`,
							taskId: childTaskId,
							agentId: "claude",
							decisionKind: "ordinary_user_question",
							questionMarkdown: "side question",
							options: [],
							allowsFreeformAnswer: true,
							orderedQuestions: [],
							askedAt: 1,
							reclaimedAt: null,
							answerDeliveryState: "not_answered",
							lastAnswerDeliveryFailureReason: null,
						}
					: null,
			isLoading: false,
			isSubmitting: false,
			answer: vi.fn(),
			dismiss: vi.fn(),
		}));

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="claude"
					sessionSummary={mainSummary}
					taskSessions={{ "task-1": mainSummary, [childTaskId]: childSummary }}
					onCreateTaskConversationSession={async () => ({ ok: true })}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});
		expect(mockUseAgentRaisedPendingUserDecision).toHaveBeenLastCalledWith(
			expect.objectContaining({
				workspaceId: "workspace-1",
				taskId: "task-1",
				runtimeSessionLatestHookActivity: mainHookActivity,
			}),
		);

		const byTheWaySessionButton = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes("By the way"),
		);
		expect(byTheWaySessionButton).toBeInstanceOf(HTMLButtonElement);
		await act(async () => {
			byTheWaySessionButton?.click();
		});

		expect(mockUseAgentRaisedPendingUserDecision).toHaveBeenLastCalledWith(
			expect.objectContaining({
				workspaceId: "workspace-1",
				taskId: childTaskId,
				runtimeSessionLatestHookActivity: childHookActivity,
			}),
		);
		expect(mockAgentRaisedPendingUserDecisionPanel.mock.calls.at(-1)?.[0]).toEqual(
			expect.objectContaining({
				decision: expect.objectContaining({ taskId: childTaskId }),
				agentResponseGenerationTurnSequence: 9,
			}),
		);
		await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label='展开任务卡']")!.click());
		const mainTaskCard = container.querySelector("[data-mobile-focused-task-card-header]");
		expect(mainTaskCard?.textContent).toContain("main activity");
		expect(mainTaskCard?.textContent).not.toContain("child question");
	});

	it("手机任务卡在移至 Review 请求中禁用按钮，完成后恢复", async () => {
		mockUseIsMobile.mockReturnValue(true);
		const selection = createSelectionInColumn("in_progress");
		const sessionSummary = createSessionSummary();
		const onMoveCardToReview = vi.fn();
		const renderWithMoveToReviewLoadingById = async (moveToReviewLoadingById: Record<string, boolean>) => {
			await act(async () => {
				root.render(
					<CardDetailView
						selection={selection}
						currentProjectId="workspace-1"
						selectedAgentId="codex"
						sessionSummary={sessionSummary}
						taskSessions={{ "task-1": sessionSummary }}
						onSessionSummary={() => {}}
						onMoveCardToReview={onMoveCardToReview}
						moveToReviewLoadingById={moveToReviewLoadingById}
						onMoveToTrash={() => {}}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
					/>,
				);
			});
		};

		await renderWithMoveToReviewLoadingById({});
		await act(async () => container.querySelector<HTMLButtonElement>("button[aria-label='展开任务卡']")!.click());
		const moveToReviewButton = container.querySelector(
			'[data-mobile-focused-task-card-header] button[aria-label="Move task to review"]',
		);
		expect(moveToReviewButton).toBeInstanceOf(HTMLButtonElement);
		if (!(moveToReviewButton instanceof HTMLButtonElement)) {
			throw new Error("手机任务卡应提供移至 Review 按钮");
		}
		expect(moveToReviewButton.disabled).toBe(false);
		await act(async () => moveToReviewButton.click());
		expect(onMoveCardToReview).toHaveBeenCalledExactlyOnceWith("task-1");

		await renderWithMoveToReviewLoadingById({ "task-1": true });
		expect(moveToReviewButton.disabled).toBe(true);
		await act(async () => moveToReviewButton.click());
		expect(onMoveCardToReview).toHaveBeenCalledTimes(1);

		await renderWithMoveToReviewLoadingById({});
		expect(moveToReviewButton.disabled).toBe(false);
		await act(async () => moveToReviewButton.click());
		expect(onMoveCardToReview).toHaveBeenCalledTimes(2);
	});

	it("keeps mobile Sessions and Prompts reachable without rendering disabled workspace changes", async () => {
		mockUseIsMobile.mockReturnValue(true);
		mockUseRuntimeWorkspaceChanges.mockReturnValue({
			changes: null,
			error: null,
			queryPhase: "disabled",
			isRequestInFlight: false,
			refresh: vi.fn(),
		});
		const sessionSummary = createSessionSummary();

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="codex"
					sessionSummary={sessionSummary}
					taskSessions={{ "task-1": sessionSummary }}
					onCreateTaskConversationSession={async () => ({ ok: true })}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(mockUseRuntimeWorkspaceChanges.mock.calls.at(-1)?.[0]).toBeNull();
		expect(container.querySelector(".kb-skeleton")).toBeNull();
		expect(container.querySelector("[data-mobile-focused-task-card-header]")?.textContent).toContain("Task task-1");
		expect(container.querySelector('[data-verification-anchor="task-detail:task-1"]')).not.toBeNull();
		expect(() => requireButtonWithExactText(container, "Diff")).toThrow();
		expect(() => requireButtonWithExactText(container, "Files")).toThrow();
		const files = requireButtonWithExactText(container, "任务文件");
		await act(async () => files.click());
		expect(files.className).toContain("text-accent");
		expect(container.querySelector('[aria-label="任务相对路径"]')).not.toBeNull();

		const sessionsButton = requireButtonWithExactText(container, "Sessions");
		await act(async () => sessionsButton.click());
		expect(sessionsButton.className).toContain("text-accent");
		expect(container.textContent).toContain("Main session");

		const promptsButton = requireButtonWithExactText(container, "Prompts");
		await act(async () => promptsButton.click());
		expect(promptsButton.className).toContain("text-accent");
		expect(container.querySelector('[data-testid="prompt-library-panel"]')).not.toBeNull();
	});

	it("enables mobile workspace changes tabs and queries the main task when Changes is open", async () => {
		mockUseIsMobile.mockReturnValue(true);
		const sessionSummary = createSessionSummary();

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="codex"
					isTaskChangesSidebarOpen
					sessionSummary={sessionSummary}
					taskSessions={{ "task-1": sessionSummary }}
					onCreateTaskConversationSession={async () => ({ ok: true })}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(mockUseRuntimeWorkspaceChanges.mock.calls.at(-1)?.[0]).toBe("task-1");
		expect(requireButtonWithExactText(container, "Diff")).toBeInstanceOf(HTMLButtonElement);
		expect(requireButtonWithExactText(container, "Files")).toBeInstanceOf(HTMLButtonElement);
		expect(requireButtonWithExactText(container, "Sessions")).toBeInstanceOf(HTMLButtonElement);
		expect(requireButtonWithExactText(container, "Prompts")).toBeInstanceOf(HTMLButtonElement);
	});

	it("keeps the Changes toolbar mounted during an initial request error and retries on demand", async () => {
		const refresh = vi.fn(async () => {});
		mockUseRuntimeWorkspaceChanges.mockReturnValue({
			changes: null,
			error: new Error("temporary changes failure"),
			queryPhase: "initial_error",
			isRequestInFlight: false,
			refresh,
		});

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					isTaskChangesSidebarOpen
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(requireButtonWithExactText(container, "All Changes")).toBeInstanceOf(HTMLButtonElement);
		expect(requireButtonWithExactText(container, "Last Turn")).toBeInstanceOf(HTMLButtonElement);
		expect(container.textContent).toContain("Could not load changes");
		expect(container.textContent).toContain("temporary changes failure");

		await act(async () => requireButtonWithExactText(container, "Retry").click());
		expect(refresh).toHaveBeenCalledTimes(1);
	});

	it("keeps the last successful diff visible with a stale-data warning after a refresh error", async () => {
		mockUseRuntimeWorkspaceChanges.mockReturnValue({
			changes: {
				files: [
					{
						path: "src/last-good.ts",
						status: "modified",
						additions: 1,
						deletions: 0,
						oldText: "before\n",
						newText: "after\n",
					},
				],
			},
			error: new Error("poll failed"),
			queryPhase: "stale_after_refresh_error",
			isRequestInFlight: false,
			refresh: vi.fn(),
		});

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					isTaskChangesSidebarOpen
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(requireButtonWithExactText(container, "All Changes")).toBeInstanceOf(HTMLButtonElement);
		expect(container.textContent).toContain("Changes may be out of date");
		expect(container.textContent).toContain("poll failed");
		expect(container.querySelector('[data-testid="diff-viewer-panel"]')).toBeInstanceOf(HTMLDivElement);
		expect(container.querySelector('[data-testid="file-tree-panel"]')).toBeInstanceOf(HTMLDivElement);
	});

	it("shows a stable unavailable state instead of empty diff and file icons when workspace scope is missing", async () => {
		mockUseRuntimeWorkspaceChanges.mockReturnValue({
			changes: null,
			error: null,
			queryPhase: "missing_workspace_scope",
			isRequestInFlight: false,
			refresh: vi.fn(),
		});

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId={null}
					isTaskChangesSidebarOpen
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(requireButtonWithExactText(container, "All Changes")).toBeInstanceOf(HTMLButtonElement);
		expect(container.textContent).toContain("Workspace changes unavailable");
		expect(container.querySelector('[data-testid="diff-viewer-panel"]')).toBeNull();
		expect(container.querySelector('[data-testid="file-tree-panel"]')).toBeNull();
	});

	it("keeps the mobile Changes toolbar mounted during an initial request error", async () => {
		mockUseIsMobile.mockReturnValue(true);
		mockUseRuntimeWorkspaceChanges.mockReturnValue({
			changes: null,
			error: new Error("mobile changes failure"),
			queryPhase: "initial_error",
			isRequestInFlight: true,
			refresh: vi.fn(),
		});

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					isTaskChangesSidebarOpen
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		await act(async () => requireButtonWithExactText(container, "Diff").click());
		expect(requireButtonWithExactText(container, "All Changes")).toBeInstanceOf(HTMLButtonElement);
		expect(container.textContent).toContain("Could not load changes");
	});

	it("collapses the expanded diff on Escape without closing the detail view", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					isTaskChangesSidebarOpen
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const expandButton = container.querySelector('button[aria-label="Expand split diff view"]');
		expect(expandButton).toBeInstanceOf(HTMLButtonElement);
		if (!(expandButton instanceof HTMLButtonElement)) {
			throw new Error("Expected an expand diff button.");
		}

		await act(async () => {
			expandButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			expandButton.click();
		});

		// 只数用户看得见的按钮：聊天区（含待答问题 / 问答记录栏）在放大 diff 时是 display:none 但仍挂载，
		// 不能按整个容器的按钮顺序断言。
		const toolbarButtons = Array.from(container.querySelectorAll("button")).filter(
			(button) => button.closest('[style*="display: none"]') === null,
		);
		expect(toolbarButtons[0]?.getAttribute("aria-label")).toBe("Collapse expanded diff view");
		expect(toolbarButtons[1]?.textContent?.trim()).toBe("All Changes");
		expect(toolbarButtons[2]?.textContent?.trim()).toBe("Last Turn");
		expect(container.querySelector('button[aria-label="Expand split diff view"]')).toBeNull();

		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});

		expect(container.querySelector('button[aria-label="Collapse expanded diff view"]')).toBeNull();
		expect(container.querySelector('button[aria-label="Expand split diff view"]')).toBeInstanceOf(HTMLButtonElement);
	});

	it("clears stale diff content when switching from all changes to last turn", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					isTaskChangesSidebarOpen
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const lastTurnButton = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent?.trim() === "Last Turn",
		);
		expect(lastTurnButton).toBeInstanceOf(HTMLButtonElement);
		if (!(lastTurnButton instanceof HTMLButtonElement)) {
			throw new Error("Expected a Last Turn button.");
		}

		await act(async () => {
			lastTurnButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			lastTurnButton.click();
		});

		const lastCall = mockUseRuntimeWorkspaceChanges.mock.calls.at(-1);
		expect(lastCall?.[4]).toBe("last_turn");
		expect(lastCall?.[8]).toBe(true);
	});

	it("keeps the active diff mode visually highlighted", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					isTaskChangesSidebarOpen
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const getDiffModeButton = (label: string): HTMLButtonElement => {
			const button = Array.from(container.querySelectorAll("button")).find(
				(candidate) => candidate.textContent?.trim() === label,
			);
			if (!(button instanceof HTMLButtonElement)) {
				throw new Error(`Expected a ${label} button.`);
			}
			return button;
		};

		const allChangesButton = getDiffModeButton("All Changes");
		const lastTurnButton = getDiffModeButton("Last Turn");

		expect(allChangesButton.getAttribute("aria-pressed")).toBe("true");
		expect(allChangesButton.getAttribute("style")).toContain(
			"background-color: color-mix(in srgb, var(--color-surface-3) 80%, var(--color-text-primary))",
		);
		expect(lastTurnButton.getAttribute("aria-pressed")).toBe("false");
		expect(lastTurnButton.style.backgroundColor).toBe("");

		await act(async () => {
			lastTurnButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
			lastTurnButton.click();
		});

		expect(getDiffModeButton("All Changes").getAttribute("aria-pressed")).toBe("false");
		expect(getDiffModeButton("All Changes").style.backgroundColor).toBe("");
		expect(getDiffModeButton("Last Turn").getAttribute("aria-pressed")).toBe("true");
		expect(getDiffModeButton("Last Turn").getAttribute("style")).toContain(
			"background-color: color-mix(in srgb, var(--color-surface-3) 80%, var(--color-text-primary))",
		);
	});

	it("任务工作台不再显示 Comments 页签", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(Array.from(container.querySelectorAll('[role="tab"]')).some((tab) => tab.textContent === "Comments")).toBe(
			false,
		);
		expect(container.querySelector('[aria-label="任务工作台"]')).not.toBeNull();
	});

	it("closes git history before handling other Escape behavior", async () => {
		const onCloseGitHistory = vi.fn();

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					gitHistoryPanel={<div data-testid="git-history-panel">Git history</div>}
					onCloseGitHistory={onCloseGitHistory}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const input = document.createElement("input");
		container.appendChild(input);
		input.focus();

		await act(async () => {
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});

		expect(onCloseGitHistory).toHaveBeenCalledTimes(1);
	});

	it("旧 Cline 卡片可打开并显示退役说明，不挂载可执行聊天面板", async () => {
		const selection = createSelection();
		selection.card.agentId = "cline";
		selection.card.clineSettings = { providerId: "anthropic", modelId: "legacy-model" };
		await act(async () =>
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId="workspace-1"
					selectedAgentId="codex"
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			),
		);
		expect(container.textContent).toContain("Cline agent 已退役");
		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeNull();
		expect(selection.card.agentId).toBe("cline");
		expect(selection.card.clineSettings.modelId).toBe("legacy-model");
	});
	it.each([
		{ label: "移回 Backlog、没有会话在跑", isLive: false, expectedReason: "任务还没开始" },
		{ label: "Backlog 卡上有会话在跑", isLive: true, expectedReason: null },
	])("ACP 聊天面板的发送限制：$label", async ({ isLive, expectedReason }) => {
		mockAgentConversationChatPanel.mockClear();
		const selection = createSelection();
		selection.column = { ...selection.column, id: "backlog" };
		const summary = isLive
			? createSessionSummary(selection.card.id, {
					agentId: "omp",
					sessionTransport: "acp_stdio_subprocess",
					state: "running",
					turnOwner: "agent",
					liveness: "live",
				})
			: null;
		await act(async () => {
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={summary}
					taskSessions={summary ? { [selection.card.id]: summary } : {}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});
		expect(mockAgentConversationChatPanel).toHaveBeenLastCalledWith(
			expect.objectContaining({
				sendBlockedReason: expectedReason === null ? null : expect.stringContaining(expectedReason),
			}),
		);
	});

	function renderSessionCard(
		selection: CardSelection,
		workspaceId: string,
		sessions: Record<string, RuntimeTaskSessionSummary>,
	) {
		const { card } = selection;
		return act(async () =>
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId={workspaceId}
					sessionSummary={sessions[card.mainTaskConversationSessionId ?? card.id] ?? null}
					taskSessions={sessions}
					onCreateTaskConversationSession={async () => ({ ok: true })}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			),
		);
	}

	it.each([
		{ workspaceId: "local", mobile: false, readOnly: false },
		{ workspaceId: "local", mobile: true, readOnly: true },
		{ workspaceId: "kimqcvgglqm5~remote", mobile: false, readOnly: true },
	])(
		"原生对话连续切卡只保留当前面板，首帧就绑定新卡（$workspaceId，mobile=$mobile）",
		async ({ workspaceId, mobile, readOnly }) => {
			mockUseIsMobile.mockReturnValue(mobile);
			const selection = createSelectionWithSiblingCards();
			const cards = selection.column.cards;
			const sessions = Object.fromEntries(
				cards.map(({ id }) => [
					id,
					createSessionSummary(id, {
						sessionTransport: "codex_app_server_subprocess",
						runtimeSessionIncarnationId: id,
					}),
				]),
			);
			const errors = vi.spyOn(console, "error");
			for (const card of [...cards, cards[0]!, cards[0]!]) {
				mockAgentConversationChatPanel.mockClear();
				await renderSessionCard({ ...selection, card }, workspaceId, sessions);
				expect(container.querySelectorAll('[data-testid="agent-conversation-chat-panel"]')).toHaveLength(1);
				expect(mockAgentConversationChatPanel).toHaveBeenCalled();
				for (const [props] of mockAgentConversationChatPanel.mock.calls) {
					expect(props).toMatchObject({
						taskId: card.id,
						isReadOnly: readOnly,
						messageDraftTarget: { workspaceId, taskId: card.id, conversationSessionId: card.id },
					});
				}
			}
			expect(errors.mock.calls.filter(([message]) => String(message).includes("same key"))).toHaveLength(0);
		},
	);

	it("同卡交接主会话后仍能选中浮窗创建的侧会话，切到终端卡再返回时回到新主会话", async () => {
		mockUseIsMobile.mockReturnValue(true);
		const open = vi.spyOn(sideSessionCreation, "openSideSessionCreationWorkbench").mockImplementation(() => {});
		const selection = createSelectionWithSiblingCards();
		const owner = selection.card;
		const terminal = selection.column.cards[0]!;
		const sessionTransport = "codex_app_server_subprocess";
		const metadata = {
			workspaceTaskId: owner.id,
			taskConversationSessionContextSource: "started_from_scratch" as const,
			parentTaskConversationSessionId: owner.id,
			mainSessionOriginTurnNumber: 1,
			mainSessionOriginUserMessagePreview: owner.prompt,
			latestUserMessagePreview: "侧会话",
		};
		const sessions = {
			[owner.id]: createSessionSummary(owner.id, { sessionTransport }),
			[terminal.id]: createSessionSummary(terminal.id, { sessionTransport: "pty_terminal" }),
		};
		const activeSession = () => getLastMockFirstArg<{ taskId: string }>(mockAgentConversationChatPanel).taskId;
		const workspaceId = "workspace-handover";
		await renderSessionCard(selection, workspaceId, sessions);
		const create = Array.from(container.querySelectorAll("button")).find(
			(button) => button.textContent === "新建会话",
		);
		await act(async () => create!.click());
		const onCreated = open.mock.calls[0]![0].onCreated!;

		const handedOver = { ...owner, mainTaskConversationSessionId: "successor" };
		const updatedSessions = {
			...sessions,
			successor: createSessionSummary("successor", {
				sessionTransport,
				taskConversationSessionMetadata: { ...metadata, taskConversationSessionRole: "main" },
			}),
			side: createSessionSummary("side", {
				sessionTransport,
				taskConversationSessionMetadata: { ...metadata, taskConversationSessionRole: "by_the_way" },
			}),
		};
		const render = (card: BoardCard) => renderSessionCard({ ...selection, card }, workspaceId, updatedSessions);
		await render(handedOver);
		expect(activeSession()).toBe("successor");
		await act(async () => onCreated("side"));
		expect(activeSession()).toBe("side");
		await render(terminal);
		expect(mockAgentTerminalPanel).toHaveBeenCalled();
		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeNull();
		await render(handedOver);
		expect(activeSession()).toBe("successor");
		expect(container.querySelectorAll('[data-testid="agent-conversation-chat-panel"]')).toHaveLength(1);
	});

	it.each(["start", "restart", "stop", "fresh"] as const)(
		"本机 Codex 主会话按启动记录与在线状态提供 %s",
		async (action) => {
			const selection = createSelection();
			selection.card.agentId = "codex";
			selection.card.initialSessionTransport = "codex_app_server_subprocess";
			selection.column = { ...selection.column, id: "in_progress" };
			if (action === "fresh")
				selection.card.backlogTaskStartReadinessReview = {
					phase: "waiting_for_evidence",
					operationId: "11111111-2222-4333-8444-555555555555",
					summary: "未确认启动",
					updatedAtEpochMs: 55,
				};
			const fresh = vi.fn(async () => {});
			if (action === "stop" || action === "restart")
				selection.card.mostRecentlyLaunchedAgentSessionAgentId = "codex";
			const summary =
				action === "stop"
					? createSessionSummary(selection.card.id, {
							sessionTransport: "codex_app_server_subprocess",
							runtimeSessionIncarnationId: "gen",
						})
					: null;
			const control = vi.fn().mockResolvedValue({ ok: true });
			const start = vi.fn();
			await act(async () =>
				root.render(
					<CardDetailView
						selection={selection}
						currentProjectId="workspace-1"
						selectedAgentId="codex"
						sessionSummary={summary}
						taskSessions={summary ? { [selection.card.id]: summary } : {}}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						onStartTask={start}
						onControlNativeChatSession={control}
						onStartFreshTaskSessionWithOriginalPrompt={fresh}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
						runtimeStreamSnapshotGeneration={3}
						taskChatGapRevisionByTaskId={{ "task-1": 1 }}
					/>,
				),
			);
			const panel = mockAgentConversationChatPanel.mock.calls.at(-1)?.[0] as {
				sessionControl: { action: string; originalPromptToResend?: string; run: () => Promise<unknown> };
				refreshKey: string;
			};
			expect(panel.refreshKey).toBe("3:1");
			if (action === "fresh") {
				expect(panel.sessionControl.originalPromptToResend).toBe(selection.card.prompt);
				expect(fresh).not.toHaveBeenCalled();
				await panel.sessionControl.run();
				expect(fresh).toHaveBeenCalledWith(selection.card.id);
				expect(start).not.toHaveBeenCalled();
				return;
			}
			expect(panel.sessionControl.action).toBe(action);
			await panel.sessionControl.run();
			if (action === "start") {
				expect(start).toHaveBeenCalledWith(selection.card.id);
				expect(control).not.toHaveBeenCalled();
			} else {
				expect(control).toHaveBeenCalledWith(action);
				expect(start).not.toHaveBeenCalled();
			}
		},
	);

	async function renderSwitchState(
		sourceChat: boolean,
		phase: "waiting" | "switching" | "failed" | null,
		requiresStop = false,
	) {
		const selection = createSelection();
		selection.column = { ...selection.column, id: "in_progress" };
		selection.card.agentId = "codex";
		selection.card.mostRecentlyLaunchedAgentSessionAgentId = "codex";
		const source = sourceChat ? "codex_app_server_subprocess" : "pty_terminal";
		const target = sourceChat ? "pty_terminal" : "codex_app_server_subprocess";
		selection.card.resumeSessionTransport = source;
		if (phase)
			selection.card.sessionTransportSwitch = {
				id: "reservation",
				phase,
				targetSessionTransport: target,
				requiresStop,
			};
		const summary = createSessionSummary(selection.card.id, {
			sessionTransport: phase === "waiting" || !phase ? source : target,
			runtimeSessionIncarnationId: "gen",
		});
		const control = vi.fn().mockResolvedValue({ ok: true });
		await act(async () =>
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId="workspace-1"
					selectedAgentId="codex"
					sessionSummary={summary}
					taskSessions={{ [selection.card.id]: summary }}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					onStartTask={() => {}}
					onControlNativeChatSession={control}
					onStartFreshTaskSessionWithOriginalPrompt={async () => {}}
					onSendAgentConversationChatMessage={async () => ({ ok: true })}
					onCancelAgentConversationChatTurn={async () => ({ ok: true })}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			),
		);
		return control;
	}
	it.each(["switching", "failed"] as const)("目标终端进程 %s 的摘要不取代来源 GUI 或开启目标控制", async (phase) => {
		const control = await renderSwitchState(true, phase);
		expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
		expect(mockAgentConversationChatPanel.mock.calls.at(-1)?.[0]).toMatchObject({
			isReadOnly: true,
			summary: null,
			sessionControl: undefined,
			onSendMessage: undefined,
			onCancelTurn: undefined,
			onResolveUserDecision: undefined,
		});
		expect(control).not.toHaveBeenCalled();
	});
	it.each(["switching", "failed"] as const)("目标 GUI %s 的摘要不取代来源终端，不允许提前续接", async (phase) => {
		await renderSwitchState(false, phase);
		expect(mockAgentConversationChatPanel).not.toHaveBeenCalled();
		expect(mockAgentTerminalPanel.mock.calls.at(-1)?.[0]).toMatchObject({
			terminalEnabled: false,
			disableTerminalInput: true,
			isRestartHotkeyEnabled: false,
			summary: null,
			onStartFreshAgentSessionWithOriginalTaskPrompt: undefined,
		});
	});
	it.each([true, false])("目标进程退出未确认时在来源界面保留停止入口，来源 GUI %s", async (sourceChat) => {
		await renderSwitchState(sourceChat, "failed", true);
		expect(container.textContent).toContain("停止任务（含侧会话）");
		expect(container.textContent).toContain("请先停止任务");
		expect(container.textContent).not.toMatch(/重试切换|返回原界面/);
	});
	it("预约切换期间保留原 GUI 主会话的显式 Stop", async () => {
		const control = await renderSwitchState(true, "waiting");
		const panel = getLastMockFirstArg<{ sessionControl: { action: string; run: () => Promise<unknown> } }>(
			mockAgentConversationChatPanel,
		);
		expect(panel.sessionControl.action).toBe("stop");
		await panel.sessionControl.run();
		expect(control).toHaveBeenCalledWith("stop");
	});
	it("已切回终端的主会话在手机上只读且不连接终端", async () => {
		mockUseIsMobile.mockReturnValue(true);
		await renderSwitchState(false, null);
		expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
		expect(mockTaskConversationTranscriptDocumentReaderPanel).toHaveBeenCalled();
	});
	it("ACP 会话渲染共享聊天面板", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeInstanceOf(HTMLDivElement);
		expect(container.querySelector('[data-testid="agent-terminal-panel"]')).toBeNull();
	});

	it("does not render native chat panel when the task explicitly uses a non-cline agent", async () => {
		const selection = createSelection();
		selection.card.agentId = "codex";

		await act(async () => {
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeNull();
	});

	it("全局选择 Claude 时仍按既有 ACP 会话显示聊天面板", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="claude"
					sessionSummary={{
						taskId: "task-1",
						state: "running",
						agentId: "omp",
						sessionTransport: "acp_stdio_subprocess",
						workspacePath: null,
						pid: null,
						startedAt: null,
						updatedAt: Date.now(),
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						lastHookAt: null,
						latestHookActivity: null,
						warningMessage: null,
					}}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeInstanceOf(HTMLDivElement);
	});

	it("shows terminal panel when task session agentId is claude even if global agent is cline", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={{
						taskId: "task-1",
						state: "running",
						agentId: "claude",
						workspacePath: null,
						pid: null,
						startedAt: null,
						updatedAt: Date.now(),
						lastOutputAt: null,
						reviewReason: null,
						exitCode: null,
						lastHookAt: null,
						latestHookActivity: null,
						warningMessage: null,
					}}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeNull();
		expect(mockAgentTerminalPanel).toHaveBeenCalled();
	});

	it("shows the conversation panel for an omp card pinned to ACP while it has no live session", async () => {
		const selection = createSelection();
		selection.card.agentId = "omp";
		selection.card.ompAgentSessionTransport = "acp_stdio_subprocess";

		await act(async () => {
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					// 全局默认是 TUI（也是 omp 的 catalog 默认）：卡片固化值必须压过它，否则这张卡
					// 下次启动会走 ACP、面板却先渲染成 xterm。
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("pty_terminal")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeInstanceOf(HTMLDivElement);
		expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
	});

	it("shows the terminal panel for an omp card pinned to the TUI while it has no live session", async () => {
		const selection = createSelection();
		selection.card.agentId = "omp";
		selection.card.ompAgentSessionTransport = "pty_terminal";

		await act(async () => {
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					// 反向同理：全局默认已经翻到 ACP，也不能追溯改变这张固化在 TUI 上的卡。
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeNull();
		expect(mockAgentTerminalPanel).toHaveBeenCalled();
	});

	it("falls back to the global omp default when a card has no pinned session transport", async () => {
		const selection = createSelection();
		selection.card.agentId = "omp";

		await act(async () => {
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeInstanceOf(HTMLDivElement);
	});

	it("keeps reading the live session transport instead of the pinned card value", async () => {
		const selection = createSelection();
		selection.card.agentId = "omp";
		selection.card.ompAgentSessionTransport = "acp_stdio_subprocess";

		await act(async () => {
			root.render(
				<CardDetailView
					selection={selection}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					// 这条活会话已经被切回 TUI：固化值只说明「下次启动走哪条」，压不过会话自己盖的章。
					sessionSummary={createSessionSummary("task-1", {
						agentId: "omp",
						sessionTransport: "pty_terminal",
					})}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(container.querySelector('[data-testid="agent-conversation-chat-panel"]')).toBeNull();
		expect(mockAgentTerminalPanel).toHaveBeenCalled();
	});

	it("uses surface-primary colors for the detail terminal panel", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="claude"
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const lastCall = mockAgentTerminalPanel.mock.calls.at(-1);
		expect(lastCall?.[0]).toMatchObject({
			panelBackgroundColor: "var(--color-surface-0)",
			terminalBackgroundColor: TERMINAL_THEME_COLORS.surfacePrimary,
		});
	});

	it("shows a resize handle and default fixed width for the non-cline terminal panel", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="claude"
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(requireResizeSeparator(container)).toBeInstanceOf(HTMLElement);
		expect(requireAgentPanel(container).style.width).toBe(`${DEFAULT_DETAIL_TERMINAL_PANEL_WIDTH_PX}px`);
	});

	it("persists the resized non-cline terminal panel width as pixels", async () => {
		const renderDetail = async (): Promise<void> => {
			await act(async () => {
				root.render(
					<CardDetailView
						selection={createSelection()}
						currentProjectId="workspace-1"
						selectedAgentId="claude"
						sessionSummary={null}
						taskSessions={{}}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
					/>,
				);
			});
		};

		await renderDetail();
		setMainRowWidthForAgentResize(container, 1400);
		const separator = requireResizeSeparator(container);
		const dragHandle = separator.firstElementChild;
		expect(dragHandle).toBeInstanceOf(HTMLDivElement);
		if (!(dragHandle instanceof HTMLDivElement)) {
			throw new Error("Expected a draggable resize handle.");
		}

		await act(async () => {
			dragHandle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 200 }));
			window.dispatchEvent(new MouseEvent("mousemove", { clientX: 480 }));
			window.dispatchEvent(new MouseEvent("mouseup", { clientX: 480 }));
		});

		const savedWidth = window.localStorage.getItem(LocalStorageKey.DetailTerminalPanelWidth);
		expect(savedWidth).toBe("800");
		expect(requireAgentPanel(container).style.width).toBe("800px");

		await act(async () => {
			root.unmount();
			root = createRootRenderingInsideTooltipProvider(container);
		});

		await renderDetail();
		expect(requireAgentPanel(container).style.width).toBe("800px");
	});

	it.each(
		(["pty_terminal", "acp_stdio_subprocess"] as const).flatMap((transport) => [
			[transport, false] as const,
			[transport, true] as const,
		]),
	)(
		"Prompts 填入按 %s 通道保留换行且聚焦当前会话，不发送，侧会话=%s",
		async (sessionTransport, selectsSideSession) => {
			const onAddReviewComments = vi.fn();
			const summary = createSessionSummary("task-1", { agentId: "omp", sessionTransport });
			const targetSessionId = selectsSideSession ? "shortcut-side-session" : "task-1";
			const sideSession = createSessionSummary(targetSessionId, {
				agentId: "omp",
				sessionTransport,
				taskConversationSessionMetadata: {
					workspaceTaskId: "task-1",
					taskConversationSessionRole: "by_the_way",
					taskConversationSessionContextSource: "started_from_scratch",
					parentTaskConversationSessionId: "task-1",
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: "快捷输入侧会话",
				},
			});
			const originalUrl = window.location.href;
			if (selectsSideSession) window.history.replaceState(null, "", `?conversationSession=${targetSessionId}`);
			await act(async () => {
				root.render(
					<CardDetailView
						selection={createSelection()}
						currentProjectId="workspace-1"
						selectedAgentId="omp"
						sessionSummary={summary}
						taskSessions={{
							"task-1": summary,
							...(selectsSideSession ? { [targetSessionId]: sideSession } : {}),
						}}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						onAddReviewComments={onAddReviewComments}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
					/>,
				);
			});
			window.history.replaceState(null, "", originalUrl);
			expect(
				getLastMockFirstArg<{ taskId: string }>(
					sessionTransport === "acp_stdio_subprocess" ? mockAgentConversationChatPanel : mockAgentTerminalPanel,
				).taskId,
			).toBe(targetSessionId);
			const promptProps = getLastMockFirstArg<{ onFillInput: (text: string) => void }>(mockPromptLibraryPanel);
			await act(async () => {
				promptProps.onFillInput("\n提示词\n");
			});
			if (sessionTransport === "acp_stdio_subprocess") {
				expect(mockClineAppendToDraft).toHaveBeenCalledExactlyOnceWith("\n提示词\n", {
					preserveInsertedTextBoundaryWhitespace: true,
				});
				expect(onAddReviewComments).not.toHaveBeenCalled();
				expect(mockClineFocusAfterShortcutInsertion).toHaveBeenCalledOnce();
				expect(mockTerminalFocusAfterShortcutInsertion).not.toHaveBeenCalled();
			} else {
				expect(onAddReviewComments).toHaveBeenCalledExactlyOnceWith(targetSessionId, "\n提示词\n");
				expect(mockClineAppendToDraft).not.toHaveBeenCalled();
				expect(mockTerminalFocusAfterShortcutInsertion).toHaveBeenCalledOnce();
				expect(mockClineFocusAfterShortcutInsertion).not.toHaveBeenCalled();
			}
			expect(mockClineSendText).not.toHaveBeenCalled();
		},
	);

	it("queues Add diff comments into the cline composer without sending them", async () => {
		const onAddReviewComments = vi.fn();

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					isTaskChangesSidebarOpen
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					onAddReviewComments={onAddReviewComments}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const diffProps = getLastMockFirstArg<MockedDiffViewerProps>(mockDiffViewerPanel);
		expect(diffProps.onAddToTerminal).toBeTypeOf("function");

		await act(async () => {
			diffProps.onAddToTerminal?.("src/example.ts:4 | value\n> Add tests");
		});

		expect(onAddReviewComments).not.toHaveBeenCalled();
		expect(mockClineAppendToDraft).toHaveBeenCalledWith("src/example.ts:4 | value\n> Add tests");
	});

	it("routes Send diff comments through the mounted cline panel", async () => {
		const onSendReviewComments = vi.fn();

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					isTaskChangesSidebarOpen
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					onSendReviewComments={onSendReviewComments}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const diffProps = getLastMockFirstArg<MockedDiffViewerProps>(mockDiffViewerPanel);
		expect(diffProps.onSendToTerminal).toBeTypeOf("function");

		await act(async () => {
			diffProps.onSendToTerminal?.("src/example.ts:8 | done\n> Ship this");
			await Promise.resolve();
		});

		expect(onSendReviewComments).not.toHaveBeenCalled();
		expect(mockClineSendText).toHaveBeenCalledWith("src/example.ts:8 | done\n> Ship this");
	});

	it("loads the saved agent-to-diff panel ratio from local storage", async () => {
		window.localStorage.setItem(LocalStorageKey.DetailAgentPanelRatio, "0.62");

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(requireAgentPanel(container).style.width).toBe("62%");
	});

	it("persists the resized agent-to-diff panel ratio globally", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const separator = requireResizeSeparator(container);
		const dragHandle = separator.firstElementChild;
		expect(dragHandle).toBeInstanceOf(HTMLDivElement);
		if (!(dragHandle instanceof HTMLDivElement)) {
			throw new Error("Expected a draggable resize handle.");
		}

		await act(async () => {
			dragHandle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 160 }));
		});
		await act(async () => {
			window.dispatchEvent(new MouseEvent("mousemove", { clientX: 320 }));
			window.dispatchEvent(new MouseEvent("mouseup", { clientX: 320 }));
		});

		const savedRatioRaw = window.localStorage.getItem(LocalStorageKey.DetailAgentPanelRatio);
		expect(savedRatioRaw).not.toBeNull();
		const savedRatio = Number(savedRatioRaw);
		expect(savedRatio).toBeGreaterThan(0.4);
		expect(savedRatio).toBeLessThanOrEqual(0.75);
		expect(requireAgentPanel(container).style.width).not.toBe("40%");
	});

	it("keeps the saved divider position after leaving and reopening task detail", async () => {
		const renderDetail = async (): Promise<void> => {
			await act(async () => {
				root.render(
					<CardDetailView
						selection={createSelection()}
						currentProjectId="workspace-1"
						selectedAgentId="omp"
						runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
						sessionSummary={null}
						taskSessions={{}}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
					/>,
				);
			});
		};

		await renderDetail();

		const separator = requireResizeSeparator(container);
		const dragHandle = separator.firstElementChild;
		expect(dragHandle).toBeInstanceOf(HTMLDivElement);
		if (!(dragHandle instanceof HTMLDivElement)) {
			throw new Error("Expected a draggable resize handle.");
		}

		await act(async () => {
			dragHandle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 200 }));
			window.dispatchEvent(new MouseEvent("mouseup", { clientX: 420 }));
		});

		const expectedRatio = window.localStorage.getItem(LocalStorageKey.DetailAgentPanelRatio);
		expect(expectedRatio).not.toBeNull();

		await act(async () => {
			root.unmount();
			root = createRootRenderingInsideTooltipProvider(container);
		});

		await renderDetail();

		const restoredWidth = requireAgentPanel(container).style.width;
		const restoredRatio = Number.parseFloat(restoredWidth) / 100;
		expect(restoredRatio).toBeCloseTo(Number(expectedRatio), 2);
	});

	it("uses separate file-tree ratios for collapsed and expanded diff layouts", async () => {
		window.localStorage.setItem(LocalStorageKey.DetailDiffFileTreePanelRatio, "0.42");
		window.localStorage.setItem(LocalStorageKey.DetailExpandedDiffFileTreePanelRatio, "0.18");

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelection()}
					currentProjectId="workspace-1"
					isTaskChangesSidebarOpen
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		expect(requireDetailDiffFileTreePanel(container).style.flex).toBe("0 0 42%");

		const expandButton = container.querySelector('button[aria-label="Expand split diff view"]');
		expect(expandButton).toBeInstanceOf(HTMLButtonElement);
		if (!(expandButton instanceof HTMLButtonElement)) {
			throw new Error("Expected an expand diff button.");
		}

		await act(async () => {
			expandButton.click();
		});

		expect(requireDetailDiffFileTreePanel(container).style.flex).toBe("0 0 18%");
	});

	it("hides the agent-panel Move to Validation / Move to Done actions for in-progress cards", async () => {
		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelectionInColumn("in_progress")}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={() => {}}
					onMoveToValidation={() => {}}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const panelProps = getLastMockFirstArg<{
			showMoveToTrash?: boolean;
			showMoveToValidation?: boolean;
		}>(mockAgentConversationChatPanel);
		expect(panelProps.showMoveToTrash).toBe(false);
		expect(panelProps.showMoveToValidation).toBe(false);
	});

	it("forwards the review agent-panel Move to Done to the parent handler (confirmation is centralized)", async () => {
		const onMoveToTrash = vi.fn();
		const onMoveToValidation = vi.fn();

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelectionInColumn("review")}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={onMoveToTrash}
					onMoveToValidation={onMoveToValidation}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const panelProps = getLastMockFirstArg<{
			onMoveToTrash?: () => void;
			showMoveToTrash?: boolean;
			showMoveToValidation?: boolean;
		}>(mockAgentConversationChatPanel);
		expect(panelProps.showMoveToTrash).toBe(true);
		expect(panelProps.showMoveToValidation).toBe(true);

		// The confirmation now lives at the App level (driven by useBoardInteractions), so CardDetailView
		// just forwards the click to the parent handler — no local dialog.
		await act(async () => {
			panelProps.onMoveToTrash?.();
		});
		expect(document.body.textContent).not.toContain("Move directly to Done?");
		expect(onMoveToTrash).toHaveBeenCalledTimes(1);
	});

	it("moves a validation card to Done without confirmation", async () => {
		const onMoveToTrash = vi.fn();

		await act(async () => {
			root.render(
				<CardDetailView
					selection={createSelectionInColumn("validation")}
					currentProjectId="workspace-1"
					selectedAgentId="omp"
					runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
					sessionSummary={null}
					taskSessions={{}}
					onSessionSummary={() => {}}
					onMoveToTrash={onMoveToTrash}
					bottomTerminalOpen={false}
					bottomTerminalTaskId={null}
					bottomTerminalSummary={null}
					onBottomTerminalClose={() => {}}
				/>,
			);
		});

		const panelProps = getLastMockFirstArg<{
			onMoveToTrash?: () => void;
			showMoveToTrash?: boolean;
			showMoveToValidation?: boolean;
		}>(mockAgentConversationChatPanel);
		expect(panelProps.showMoveToTrash).toBe(true);
		expect(panelProps.showMoveToValidation).toBe(false);

		await act(async () => {
			panelProps.onMoveToTrash?.();
		});
		expect(document.body.textContent).not.toContain("Move directly to Done?");
		expect(onMoveToTrash).toHaveBeenCalledTimes(1);
	});

	describe("相邻任务热键的终端接管声明", () => {
		// alt+↑/↓ 的相邻任务导航由 App 层的统一任务视图处理（useViewingSystemFocusViewAdjacentTaskKeyboardNavigation），
		// 详情视图只负责让其中的终端知道自己挂在接管这条热键的视图里。
		it("详情视图里的每个终端面板都声明自己是切卡热键的接管者", async () => {
			// alt+↑/↓ 能不能穿过 xterm，取决于终端知不知道「自己挂在注册了这条热键的视图里」。
			// 这条声明只有详情视图该给：首页底部 shell 终端没有接管者，
			// 它们若也拿到 true，按键就会掉进「xterm 不处理、document 也不接」的两不管地带。
			mockAgentTerminalPanel.mockClear();
			await act(async () => {
				root.render(
					<CardDetailView
						selection={createSelectionWithSiblingCards()}
						currentProjectId="workspace-1"
						selectedAgentId="claude"
						sessionSummary={null}
						taskSessions={{}}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						bottomTerminalOpen
						bottomTerminalTaskId="__detail_terminal__:task-2"
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
					/>,
				);
			});

			expect(mockAgentTerminalPanel).toHaveBeenCalled();
			for (const [panelProps] of mockAgentTerminalPanel.mock.calls) {
				expect(panelProps.isMountedInsideAdjacentTaskCardNavigationHotkeyOwnerView).toBe(true);
			}
		});
	});

	it("左栏只在宿主 context 带统一任务视图模型时渲染 ViewingSystemPanel", async () => {
		const renderView = async (host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue | null) => {
			await act(async () => {
				root.render(
					<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider value={host}>
						<CardDetailView
							selection={createSelectionInColumn("in_progress")}
							currentProjectId="workspace-1"
							sessionSummary={null}
							taskSessions={{}}
							onSessionSummary={() => {}}
							onMoveToTrash={() => {}}
							bottomTerminalOpen={false}
							bottomTerminalTaskId={null}
							bottomTerminalSummary={null}
							onBottomTerminalClose={() => {}}
						/>
					</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>,
				);
			});
		};
		const hostWithoutViewingSystemModel: CrossProjectRecentlyActiveTaskSwitcherHostContextValue = {
			projects: [],
			notificationLogByWorkspaceId: {},
			currentProjectId: "workspace-1",
			isBoardScopeAllProjectsSelected: false,
			focusedTaskInProject: { workspaceId: "workspace-1", taskId: "task-1" },
			onOpenTaskInProject: vi.fn(),
			onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
			onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
			onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
		};

		await renderView(null);
		expect(container.querySelector('[data-testid="viewing-system-panel"]')).toBeNull();

		await renderView(hostWithoutViewingSystemModel);
		expect(container.querySelector('[data-testid="viewing-system-panel"]')).toBeNull();

		await renderView({ ...hostWithoutViewingSystemModel, viewingSystemModel: createViewingSystemModelForTests() });
		const panel = container.querySelector('[data-testid="viewing-system-panel"]');
		expect(panel).not.toBeNull();
		expect(panel?.closest("[data-focus-view-task-list-sidebar]")).not.toBeNull();
	});

	it("turn 投影 refreshKey 只随低频边沿变化：流式 updatedAt 推进不重拉，turnOwner / checkpoint 边沿才重拉", async () => {
		const renderView = async (sessionSummary: RuntimeTaskSessionSummary) => {
			await act(async () => {
				root.render(
					<CardDetailView
						selection={createSelectionInColumn("in_progress")}
						currentProjectId="workspace-1"
						selectedAgentId="omp"
						runtimeConfig={createRuntimeConfigWithOmpSessionTransportDefault("acp_stdio_subprocess")}
						sessionSummary={sessionSummary}
						taskSessions={{ "task-1": sessionSummary }}
						onCreateTaskConversationSession={async () => ({ ok: true })}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
					/>,
				);
			});
		};
		const lastRefreshKey = (): string | null =>
			(mockUseConversationSessionTurnProjection.mock.calls.at(-1)?.[0] as { refreshKey: string | null }).refreshKey;

		// cline 会话（conversation 面板形态）→ refreshKey 非 null，构成为
		// `{checkpoint.turn}:{checkpoint.commit}:{turnOwner}:{liveness}:{streamSnapshotGeneration}`（无 updatedAt；
		// 末段是流重连代数，本测试未传该 prop = 0）。
		await renderView(createSessionSummary("task-1", { agentId: "omp", sessionTransport: "acp_stdio_subprocess" }));
		expect(lastRefreshKey()).toBe("0::agent:live:0");

		// 流式期间 summary 每 ~150ms 批次推进 updatedAt → refreshKey 必须不变（重拉风暴反回归）。
		await renderView(
			createSessionSummary("task-1", { agentId: "omp", sessionTransport: "acp_stdio_subprocess", updatedAt: 2 }),
		);
		expect(lastRefreshKey()).toBe("0::agent:live:0");

		// 回合结束（turnOwner agent→user）→ 边沿重拉（投影 in-progress 判定与该 facet 同源）。
		await renderView(
			createSessionSummary("task-1", {
				agentId: "omp",
				sessionTransport: "acp_stdio_subprocess",
				updatedAt: 3,
				turnOwner: "user",
				userTurnKind: "review",
			}),
		);
		expect(lastRefreshKey()).toBe("0::user:live:0");

		// checkpoint 异步落地（turn/commit 变化）→ 边沿重拉。
		await renderView(
			createSessionSummary("task-1", {
				agentId: "omp",
				sessionTransport: "acp_stdio_subprocess",
				updatedAt: 4,
				turnOwner: "user",
				userTurnKind: "review",
				latestTurnCheckpoint: {
					turn: 1,
					ref: "refs/kanban/checkpoints/task-1/turn/1",
					commit: "commit-1",
					createdAt: 1,
				},
			}),
		);
		expect(lastRefreshKey()).toBe("1:commit-1:user:live:0");
	});

	it("Focus View 连续切卡不产生重复的系统提示词僵尸按钮，纯图标入口在不支持场景保持渲染且置灰不可用", async () => {
		const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const readSystemPromptSpy = vi.spyOn(agentSystemPromptQueries, "readAgentSystemPromptEditor").mockResolvedValue({
			settings: { revision: 0, taskGuidance: null, sidebarGuidance: null, extraAppend: null, nativeBase: null },
			templates: { taskGuidance: "默认任务指导" },
			nextLaunch: {
				kanbanGuidance: "默认任务指导",
				generatedGuidance: [],
				extraAppend: null,
				nativeBase: null,
				explicitBaseSource: null,
				explicitAppendSource: null,
			},
			recordedLaunch: null,
			nativeBaseEvidence: { status: "unrecorded", source: null, text: null },
		});
		mockAgentTerminalPanel.mockImplementation(({ headerInformationContent }) => (
			<div data-testid="agent-terminal-header">{headerInformationContent}</div>
		));
		try {
			const makeSelection = (taskId: string, createdAt: number, agentId: BoardCard["agentId"]): CardSelection => {
				const card = { ...createCard(taskId), createdAt, agentId };
				const columns: BoardColumn[] = [
					{ id: "backlog", title: "Backlog", cards: [] },
					{ id: "in_progress", title: "In Progress", cards: [card] },
					{ id: "review", title: "Review", cards: [] },
					{ id: "validation", title: "Validation", cards: [] },
					{ id: "trash", title: "Done", cards: [] },
				];
				return { card, column: columns[1]!, allColumns: columns };
			};
			const renderTask = async (
				taskId: string,
				createdAt: number,
				agentId: NonNullable<BoardCard["agentId"]>,
				workspaceId = "workspace-1",
				extraSessions: Record<string, RuntimeTaskSessionSummary> = {},
			) => {
				const mainSummary = createSessionSummary(taskId, { agentId });
				await act(async () =>
					root.render(
						<NonModalFloatingFormWindowHostProvider>
							<CardDetailView
								selection={makeSelection(taskId, createdAt, agentId)}
								currentProjectId={workspaceId}
								selectedAgentId={agentId}
								sessionSummary={mainSummary}
								taskSessions={{ [taskId]: mainSummary, ...extraSessions }}
								onSessionSummary={() => {}}
								onMoveToTrash={() => {}}
								bottomTerminalOpen={false}
								bottomTerminalTaskId={null}
								bottomTerminalSummary={null}
								onBottomTerminalClose={() => {}}
							/>
						</NonModalFloatingFormWindowHostProvider>,
					),
				);
			};

			const steps: Array<{
				taskId: string;
				createdAt: number;
				agentId: NonNullable<BoardCard["agentId"]>;
				enabled: boolean;
			}> = [
				{ taskId: "f2b42", createdAt: 1001, agentId: "codex", enabled: true },
				{ taskId: "bda61", createdAt: 1002, agentId: "codex", enabled: true },
				{ taskId: "f2b42", createdAt: 1001, agentId: "codex", enabled: true },
				{ taskId: "ad16b", createdAt: 1003, agentId: "claude", enabled: true },
				{ taskId: "ad0eb", createdAt: 1004, agentId: "antigravity", enabled: true },
				{ taskId: "dr01d", createdAt: 1005, agentId: "droid", enabled: false },
				{ taskId: "ad16b", createdAt: 1003, agentId: "claude", enabled: true },
			];

			for (const step of steps) {
				await renderTask(step.taskId, step.createdAt, step.agentId);
				const header = container.querySelector('[data-testid="agent-terminal-header"]');
				expect(header).not.toBeNull();
				const promptButtons = header?.querySelectorAll<HTMLButtonElement>('button[aria-label="系统提示词"]') ?? [];
				expect(promptButtons).toHaveLength(1);
				expect(promptButtons[0]?.textContent).toBe("");
				expect(promptButtons[0]?.disabled).toBe(!step.enabled);

				const planButtons =
					header?.querySelectorAll<HTMLButtonElement>('button[aria-label="下载主会话 Plan"]') ?? [];
				expect(planButtons).toHaveLength(1);
				expect(planButtons[0]?.textContent).toBe("");
			}

			// 切回 Antigravity 主会话并点击唯一按钮，应可正常打开系统提示词浮窗
			await renderTask("ad0eb", 1004, "antigravity");
			const agButton = container.querySelector<HTMLButtonElement>(
				'[data-testid="agent-terminal-header"] button[aria-label="系统提示词"]',
			);
			expect(agButton?.disabled).toBe(false);
			await act(async () => agButton?.click());
			const floatingDialog = document.querySelector("[data-non-modal-floating-form-window]");
			expect(floatingDialog).not.toBeNull();
			expect(
				floatingDialog?.querySelector('[data-verification-anchor="task-system-prompt:ad0eb"] h2')?.textContent,
			).toBe("Antigravity");

			// 切到另一张卡后关闭旧浮窗，焦点不能错误落到新卡的「系统提示词」按钮上
			await renderTask("ad16b", 1003, "claude");
			const claudeButton = container.querySelector<HTMLButtonElement>(
				'[data-testid="agent-terminal-header"] button[aria-label="系统提示词"]',
			);
			const closeFloatingButton = floatingDialog?.querySelector<HTMLButtonElement>('button[aria-label^="关闭"]');
			expect(closeFloatingButton).not.toBeNull();
			await act(async () => closeFloatingButton?.click());
			expect(document.activeElement).not.toBe(claudeButton);

			// 卡片和会话都未指定 Agent 时，应回退到项目默认 selectedAgentId，避免误置灰
			const inheritedCard = { ...createCard("fresh1"), createdAt: 1006, agentId: undefined };
			const inheritedColumns: BoardColumn[] = [
				{ id: "backlog", title: "Backlog", cards: [] },
				{ id: "in_progress", title: "In Progress", cards: [inheritedCard] },
				{ id: "review", title: "Review", cards: [] },
				{ id: "validation", title: "Validation", cards: [] },
				{ id: "trash", title: "Done", cards: [] },
			];
			const idleSummary = createSessionSummary("fresh1", { agentId: null });
			await act(async () =>
				root.render(
					<NonModalFloatingFormWindowHostProvider>
						<CardDetailView
							selection={{ card: inheritedCard, column: inheritedColumns[1]!, allColumns: inheritedColumns }}
							currentProjectId="workspace-1"
							selectedAgentId="antigravity"
							sessionSummary={idleSummary}
							taskSessions={{ fresh1: idleSummary }}
							onSessionSummary={() => {}}
							onMoveToTrash={() => {}}
							bottomTerminalOpen={false}
							bottomTerminalTaskId={null}
							bottomTerminalSummary={null}
							onBottomTerminalClose={() => {}}
						/>
					</NonModalFloatingFormWindowHostProvider>,
				),
			);
			const inheritedButton = container.querySelector<HTMLButtonElement>(
				'[data-testid="agent-terminal-header"] button[aria-label="系统提示词"]',
			);
			expect(inheritedButton?.disabled).toBe(false);

			// 跨实例任务：保持渲染纯 icon 按钮，但呈不可用态
			await renderTask("ad0eb", 1004, "antigravity", "peer-a~workspace-1");
			const peerButtons = container.querySelectorAll<HTMLButtonElement>(
				'[data-testid="agent-terminal-header"] button[aria-label="系统提示词"]',
			);
			expect(peerButtons).toHaveLength(1);
			expect(peerButtons[0]?.disabled).toBe(true);

			// 手机端：收起态顶栏不占用单行宽度，展开任务卡头后提供系统提示词与 Plan 下载入口
			mockUseIsMobile.mockReturnValue(true);
			await renderTask("ad0eb", 1004, "antigravity");
			const mobileHeader = container.querySelector("[data-mobile-focused-task-card-header]");
			expect(mobileHeader?.querySelector('button[aria-label="系统提示词"]')).toBeNull();
			expect(mobileHeader?.querySelector('button[aria-label="下载主会话 Plan"]')).toBeNull();
			const expandMobileCardButton = mobileHeader?.querySelector<HTMLButtonElement>(
				'button[aria-label="展开任务卡"]',
			);
			expect(expandMobileCardButton).not.toBeNull();
			await act(async () => expandMobileCardButton?.click());
			expect(mobileHeader?.querySelector<HTMLButtonElement>('button[aria-label="系统提示词"]')?.disabled).toBe(
				false,
			);
			expect(mobileHeader?.querySelector<HTMLButtonElement>('button[aria-label="下载主会话 Plan"]')?.disabled).toBe(
				false,
			);

			const duplicateKeyWarnings = consoleErrorSpy.mock.calls.filter((call) =>
				call.some((arg) => typeof arg === "string" && arg.includes("two children with the same key")),
			);
			expect(duplicateKeyWarnings).toHaveLength(0);
		} finally {
			readSystemPromptSpy.mockRestore();
			consoleErrorSpy.mockRestore();
		}
	});

	it("跨实例只读/operate 档位聚焦任务默认直接渲染文档阅读模式且不挂载终端；升至 act_as_user 后切回终端；ACP 只读传 isReadOnly", async () => {
		const card = createCard("peer-task-1");
		const columns: BoardColumn[] = [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: [card] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		];
		const ptySummary = createSessionSummary("peer-task-1", { agentId: "codex", sessionTransport: "pty_terminal" });
		const renderPeer = async (
			grantedPermissionLevel: "read" | "operate" | "act_as_user" | null,
			summary: RuntimeTaskSessionSummary = ptySummary,
			options?: { disconnected?: boolean; grantId?: string; peerProtocolVersionCompatible?: boolean },
		) => {
			await act(async () => {
				root.render(
					<NonModalFloatingFormWindowHostProvider>
						<TooltipProvider>
							<CardDetailView
								selection={{ card, column: columns[1]!, allColumns: columns }}
								currentProjectId="kimqcvgglqm5~cline-kanban"
								selectedAgentId="codex"
								sessionSummary={summary}
								taskSessions={{ "peer-task-1": summary }}
								owningPeerKanbanInstance={{
									persistentKanbanInstanceId: "kimqcvgglqm5",
									displayName: "M4 MM",
									...(options?.grantId !== undefined ? { grantId: options.grantId } : {}),
									reachabilityStatus: options?.disconnected ? "unreachable" : "reachable",
									lastSuccessfulReadAtEpochMs: 1000,
									grantedPermissionLevel,
									acceptsNewTasksFromPeerInstances: false,
									releasesTasksToPeerInstances: false,
									peerProtocolVersionCompatible: options?.peerProtocolVersionCompatible ?? true,
								}}
								isPeerInstanceTemporarilyDisconnected={options?.disconnected ?? false}
								onForceRecheckPeerConnection={() => {}}
								onSessionSummary={() => {}}
								onMoveToTrash={() => {}}
								bottomTerminalOpen={false}
								bottomTerminalTaskId={null}
								bottomTerminalSummary={null}
								onBottomTerminalClose={() => {}}
							/>
						</TooltipProvider>
					</NonModalFloatingFormWindowHostProvider>,
				);
			});
		};

		// read 档位：直接渲染文档阅读器 + 明确单向方向与真实 grantId 升级命令，绝不挂载 AgentTerminalPanel。
		mockAgentTerminalPanel.mockClear();
		mockTaskConversationTranscriptDocumentReaderPanel.mockClear();
		await renderPeer("read", ptySummary, { grantId: "b482e55e-8f97-4e86-9921-a2463ff995de" });
		expect(container.querySelector('[data-testid="task-conversation-transcript-document-reader"]')).not.toBeNull();
		const readNotice = container.querySelector("[data-peer-permission-mode-notice]")?.textContent ?? "";
		expect(readNotice).toContain("授给本机的连接档位");
		expect(readNotice).toContain("只读（read）");
		expect(readNotice).toContain("--grant-id b482e55e-8f97-4e86-9921-a2463ff995de --permission act_as_user");
		expect(mockAgentTerminalPanel).not.toHaveBeenCalled();

		// 缺失 grantId 时安全回退为 <grantId> 占位符。
		await renderPeer("read");
		expect(container.querySelector("[data-peer-permission-mode-notice]")?.textContent).toContain(
			"--grant-id <grantId> --permission act_as_user",
		);

		// operate 档位：同样默认文档阅读模式，不建立终端连接。
		mockAgentTerminalPanel.mockClear();
		await renderPeer("operate", ptySummary, { grantId: "b482e55e-8f97-4e86-9921-a2463ff995de" });
		expect(container.querySelector('[data-testid="task-conversation-transcript-document-reader"]')).not.toBeNull();
		const operateNotice = container.querySelector("[data-peer-permission-mode-notice]")?.textContent ?? "";
		expect(operateNotice).toContain("授给本机的连接档位");
		expect(operateNotice).toContain("操作（operate）");
		expect(operateNotice).toContain("--grant-id b482e55e-8f97-4e86-9921-a2463ff995de --permission act_as_user");
		expect(mockAgentTerminalPanel).not.toHaveBeenCalled();

		// 权限升至 act_as_user 后自动切回实时终端面板。
		mockAgentTerminalPanel.mockClear();
		await renderPeer("act_as_user");
		expect(container.querySelector('[data-testid="task-conversation-transcript-document-reader"]')).toBeNull();
		expect(mockAgentTerminalPanel).toHaveBeenCalled();

		// ACP 会话在 read 档位下保持结构化聊天面板渲染，并透传 isReadOnly=true 禁用输入且不传决策回调。
		mockAgentConversationChatPanel.mockClear();
		const acpSummary = createSessionSummary("peer-task-1", {
			agentId: "omp",
			sessionTransport: "acp_stdio_subprocess",
		});
		await renderPeer("read", acpSummary);
		expect(mockAgentConversationChatPanel).toHaveBeenCalledWith(
			expect.objectContaining({
				isReadOnly: true,
				onResolveUserDecision: undefined,
				readOnlyNotice: expect.stringContaining("只读（read）"),
			}),
		);

		// 失败关闭：权限档位未知（null）或断连期仍留在文档阅读模式，绝不卸载文档并反向挂载 AgentTerminalPanel。
		mockAgentTerminalPanel.mockClear();
		await renderPeer(null, ptySummary, { disconnected: true });
		expect(container.querySelector('[data-testid="task-conversation-transcript-document-reader"]')).not.toBeNull();
		expect(mockAgentTerminalPanel).not.toHaveBeenCalled();

		// act_as_user 远端任务在临时断连期保持终端挂载（保留画面），但透传 disableTerminalInput=true 软禁用写入。
		mockAgentTerminalPanel.mockClear();
		await renderPeer("act_as_user", ptySummary, { disconnected: true });
		expect(mockAgentTerminalPanel).toHaveBeenCalledWith(
			expect.objectContaining({
				terminalEnabled: true,
				disableTerminalInput: true,
			}),
		);

		// 协议版本不兼容：即使授予 act_as_user 或 operate，都必须停用实时终端并退回文档阅读模式，且展示版本不兼容提示而非 set-permission 误导。
		for (const level of ["act_as_user", "operate"] as const) {
			mockAgentTerminalPanel.mockClear();
			await renderPeer(level, ptySummary, {
				grantId: "b482e55e-8f97-4e86-9921-a2463ff995de",
				peerProtocolVersionCompatible: false,
			});
			expect(container.querySelector('[data-testid="task-conversation-transcript-document-reader"]')).not.toBeNull();
			expect(mockAgentTerminalPanel).not.toHaveBeenCalled();
			const incompatibleNotice = container.querySelector("[data-peer-permission-mode-notice]")?.textContent ?? "";
			expect(incompatibleNotice).toContain("协议版本不兼容");
			expect(incompatibleNotice).not.toContain("set-permission");
		}

		// ACP 会话在协议版本不兼容时也应透传版本不兼容只读提示。
		mockAgentConversationChatPanel.mockClear();
		await renderPeer("act_as_user", acpSummary, { peerProtocolVersionCompatible: false });
		expect(mockAgentConversationChatPanel).toHaveBeenCalledWith(
			expect.objectContaining({
				isReadOnly: true,
				readOnlyNotice: expect.stringContaining("协议版本不兼容"),
			}),
		);
	});

	it.each([
		{ label: "其他设备的 ACP 会话临时断连", columnId: "in_progress", isPeer: true, expectedNotice: null },
		{ label: "移回 Backlog 的卡", columnId: "backlog", isPeer: false, expectedNotice: "任务还没开始" },
	] as const)("没发的草稿仍看得到、改得了：$label", async ({ columnId, isPeer, expectedNotice }) => {
		const workspaceId = isPeer ? "kimqcvgglqm5~cline-kanban" : "ws-draft";
		const card = createCard(`draft-visible-${columnId}`);
		const columns: BoardColumn[] = (["backlog", "in_progress", "review", "validation", "trash"] as const).map(
			(id) => ({
				id,
				title: id,
				cards: id === columnId ? [card] : [],
			}),
		);
		const summary = isPeer
			? createSessionSummary(card.id, { agentId: "omp", sessionTransport: "acp_stdio_subprocess" })
			: null;
		taskMessageDraftSession.setText(
			{ workspaceId, taskId: card.id, taskCreatedAtEpochMs: card.createdAt, conversationSessionId: card.id },
			card.title,
			"断连前写到一半",
		);
		await act(async () => {
			root.render(
				<NonModalFloatingFormWindowHostProvider>
					<TooltipProvider>
						<CardDetailView
							selection={{
								card,
								column: columns.find((column) => column.id === columnId) as BoardColumn,
								allColumns: columns,
							}}
							currentProjectId={workspaceId}
							selectedAgentId="codex"
							sessionSummary={summary}
							taskSessions={summary ? { [card.id]: summary } : {}}
							owningPeerKanbanInstance={
								isPeer
									? {
											persistentKanbanInstanceId: "kimqcvgglqm5",
											displayName: "M4 MM",
											reachabilityStatus: "unreachable",
											lastSuccessfulReadAtEpochMs: 1000,
											grantedPermissionLevel: "act_as_user",
											acceptsNewTasksFromPeerInstances: false,
											releasesTasksToPeerInstances: false,
											peerProtocolVersionCompatible: true,
										}
									: null
							}
							isPeerInstanceTemporarilyDisconnected={isPeer}
							onForceRecheckPeerConnection={() => {}}
							onSessionSummary={() => {}}
							onMoveToTrash={() => {}}
							bottomTerminalOpen={false}
							bottomTerminalTaskId={null}
							bottomTerminalSummary={null}
							onBottomTerminalClose={() => {}}
						/>
					</TooltipProvider>
				</NonModalFloatingFormWindowHostProvider>,
			);
		});
		const composer = container.querySelector("[data-testid=task-message-composer]");
		expect(composer?.textContent).toContain("断连前写到一半");
		await act(async () => composer?.querySelector<HTMLButtonElement>("button[aria-expanded=false]")?.click());
		expect(container.querySelector("[data-testid=task-message-composer] textarea")).not.toBeNull();
		if (expectedNotice)
			expect(container.querySelector("[data-testid=task-message-composer]")?.textContent).toContain(expectedNotice);
	});

	it("远端 Backlog 卡未指定 Agent 且未启动时，Focus View 与展开卡只取所属设备 defaultAgentId（未知则留空），绝不套用本机 selectedAgentId", async () => {
		const remoteBacklogCard: BoardCard = {
			...createCard("remote-backlog-1"),
			agentId: undefined,
			mostRecentlyLaunchedAgentSessionAgentId: undefined,
		};
		const columns: BoardColumn[] = [
			{ id: "backlog", title: "Backlog", cards: [remoteBacklogCard] },
			{ id: "in_progress", title: "In Progress", cards: [] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		];
		const idleSummary = createSessionSummary("remote-backlog-1", {
			agentId: null,
			state: "idle",
			pid: null,
			startedAt: null,
			lastOutputAt: null,
			turnOwner: null,
			liveness: "none",
		});

		// 1. Focus View 手机卡头展开：本机 selectedAgentId="antigravity"，所属设备默认 "claude" → 应展示 Claude Code，不展示 Antigravity。
		try {
			mockUseIsMobile.mockReturnValue(true);
			await act(async () => {
				root.render(
					<NonModalFloatingFormWindowHostProvider>
						<TooltipProvider>
							<CardDetailView
								selection={{ card: remoteBacklogCard, column: columns[0]!, allColumns: columns }}
								currentProjectId="kimqcvgglqm5~cline-kanban"
								selectedAgentId="antigravity"
								sessionSummary={idleSummary}
								taskSessions={{ "remote-backlog-1": idleSummary }}
								owningPeerKanbanInstance={{
									persistentKanbanInstanceId: "kimqcvgglqm5",
									displayName: "ws-a",
									reachabilityStatus: "reachable",
									lastSuccessfulReadAtEpochMs: 1000,
									grantedPermissionLevel: "operate",
									acceptsNewTasksFromPeerInstances: true,
									releasesTasksToPeerInstances: true,
									peerProtocolVersionCompatible: true,
									defaultAgentId: "claude",
								}}
								onSessionSummary={() => {}}
								onMoveToTrash={() => {}}
								bottomTerminalOpen={false}
								bottomTerminalTaskId={null}
								bottomTerminalSummary={null}
								onBottomTerminalClose={() => {}}
							/>
						</TooltipProvider>
					</NonModalFloatingFormWindowHostProvider>,
				);
			});
			const expandBtn = container.querySelector<HTMLButtonElement>('button[aria-label="展开任务卡"]');
			await act(async () => expandBtn?.click());
			expect(container.querySelector("[data-agent-badge]")?.getAttribute("aria-label")).toBe(
				"跟随默认 · Claude Code",
			);

			// 所属设备未通告 defaultAgentId（null）时，应保持中性未知态，不得回退到本机 Antigravity。
			await act(async () => {
				root.render(
					<NonModalFloatingFormWindowHostProvider>
						<TooltipProvider>
							<CardDetailView
								selection={{ card: remoteBacklogCard, column: columns[0]!, allColumns: columns }}
								currentProjectId="kimqcvgglqm5~cline-kanban"
								selectedAgentId="antigravity"
								sessionSummary={idleSummary}
								taskSessions={{ "remote-backlog-1": idleSummary }}
								owningPeerKanbanInstance={{
									persistentKanbanInstanceId: "kimqcvgglqm5",
									displayName: "ws-a",
									reachabilityStatus: "reachable",
									lastSuccessfulReadAtEpochMs: 1000,
									grantedPermissionLevel: "operate",
									acceptsNewTasksFromPeerInstances: true,
									releasesTasksToPeerInstances: true,
									peerProtocolVersionCompatible: true,
									defaultAgentId: null,
								}}
								onSessionSummary={() => {}}
								onMoveToTrash={() => {}}
								bottomTerminalOpen={false}
								bottomTerminalTaskId={null}
								bottomTerminalSummary={null}
								onBottomTerminalClose={() => {}}
							/>
						</TooltipProvider>
					</NonModalFloatingFormWindowHostProvider>,
				);
			});
			expect(container.querySelector("[data-agent-badge]")).toBeNull();

			// currentProjectId 为远端限定 ID 但 owningPeerKanbanInstance 瞬态缺失时，也必须 fail-closed 为 null，不得泄露本机默认 Agent。
			await act(async () => {
				root.render(
					<NonModalFloatingFormWindowHostProvider>
						<TooltipProvider>
							<CardDetailView
								selection={{ card: remoteBacklogCard, column: columns[0]!, allColumns: columns }}
								currentProjectId="kimqcvgglqm5~cline-kanban"
								selectedAgentId="antigravity"
								sessionSummary={idleSummary}
								taskSessions={{ "remote-backlog-1": idleSummary }}
								onSessionSummary={() => {}}
								onMoveToTrash={() => {}}
								bottomTerminalOpen={false}
								bottomTerminalTaskId={null}
								bottomTerminalSummary={null}
								onBottomTerminalClose={() => {}}
							/>
						</TooltipProvider>
					</NonModalFloatingFormWindowHostProvider>,
				);
			});
			expect(container.querySelector("[data-agent-badge]")).toBeNull();
		} finally {
			mockUseIsMobile.mockReturnValue(false);
		}

		// 2. Viewing System 展开卡：远端当前项目卡与本机当前项目卡按所属项目分别解析默认 Agent。
		const remoteProject: RuntimeProjectSummary = {
			id: "kimqcvgglqm5~cline-kanban",
			name: "cline-kanban",
			path: "/remote/cline-kanban",
			availability: { status: "available" },
			taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
			inProgressTaskDetails: [],
			crossProjectTaskSwitcherEntries: [],
			owningPeerKanbanInstance: {
				persistentKanbanInstanceId: "kimqcvgglqm5",
				displayName: "ws-a",
				reachabilityStatus: "reachable",
				lastSuccessfulReadAtEpochMs: 1000,
				grantedPermissionLevel: "operate",
				acceptsNewTasksFromPeerInstances: true,
				releasesTasksToPeerInstances: true,
				peerProtocolVersionCompatible: true,
				defaultAgentId: "claude",
			},
		};
		const remoteUnknownDefaultProject: RuntimeProjectSummary = {
			...remoteProject,
			id: "peerunknown1~cline-kanban",
			owningPeerKanbanInstance: {
				...remoteProject.owningPeerKanbanInstance!,
				persistentKanbanInstanceId: "peerunknown1",
				defaultAgentId: null,
			},
		};
		const localProject: RuntimeProjectSummary = {
			id: "local-project",
			name: "local-repo",
			path: "/local/repo",
			availability: { status: "available" },
			taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
			inProgressTaskDetails: [],
			crossProjectTaskSwitcherEntries: [],
		};
		const host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue = {
			projects: [remoteProject, remoteUnknownDefaultProject, localProject],
			notificationLogByWorkspaceId: {},
			currentProjectId: remoteProject.id,
			isBoardScopeAllProjectsSelected: false,
			focusedTaskInProject: null,
			defaultAgentId: "antigravity",
			onOpenTaskInProject: () => {},
			onRequestPinCurrentProjectTaskToTaskPinboard: () => {},
			onUnpinCurrentProjectTaskFromTaskPinboard: () => {},
			onEditCurrentProjectTaskPinboardPinReason: () => {},
		};
		const makeExpandedProps = (workspaceId: string) => ({
			entryInProject: {
				workspaceId,
				projectName: "cline-kanban",
				entry: {
					taskId: remoteBacklogCard.id,
					createdAt: remoteBacklogCard.createdAt,
					title: remoteBacklogCard.title,
					columnId: "backlog" as const,
					agentId: null,
					lastOutputAt: null,
					lastSubstantiveOutputAt: null,
					turnOwner: null,
					liveness: "none" as const,
					userTurnKind: null,
					isParkedAwaitingDispatchedBackgroundWork: false,
					taskDescriptionLastUpdatedAt: remoteBacklogCard.createdAt,
					lastOpenedByUserAt: null,
					pinnedToTaskPinboardAt: null,
					taskPinboardPinReason: null,
				},
			},
			currentProjectId: workspaceId,
			currentProjectTaskCards: {
				currentProjectDisplayedBoard: { columns },
				currentProjectTaskSessions: {},
				currentProjectTaskCardActionHandlers: {},
				currentProjectWorkspacePath: "/repo",
			},
			otherProjectWorkspacePath: null,
			defaultAgentId: "antigravity" as const,
			buildTaskCardActionHandlerBundleForOtherProjectTaskCard: () => ({}),
			rowContext: {
				projectName: null,
				nowMs: 2000,
				inListExpansionState: "kept_expanded_in_list" as const,
				onToggleInListExpansion: () => {},
				isPresentedAsHoveredFromFirstFrame: false,
			},
		});

		await act(async () => {
			root.render(
				<TooltipProvider>
					<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider value={host}>
						<CrossProjectRecentlyActiveTaskSwitcherTaskRowExpandedTaskCard
							{...makeExpandedProps(remoteProject.id)}
						/>
					</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector("[data-agent-badge]")?.getAttribute("aria-label")).toBe("跟随默认 · Claude Code");

		await act(async () => {
			root.render(
				<TooltipProvider>
					<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider value={host}>
						<CrossProjectRecentlyActiveTaskSwitcherTaskRowExpandedTaskCard
							{...makeExpandedProps(remoteUnknownDefaultProject.id)}
						/>
					</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector("[data-agent-badge]")).toBeNull();

		await act(async () => {
			root.render(
				<TooltipProvider>
					<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider value={host}>
						<CrossProjectRecentlyActiveTaskSwitcherTaskRowExpandedTaskCard
							{...makeExpandedProps(localProject.id)}
						/>
					</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
				</TooltipProvider>,
			);
		});
		expect(container.querySelector("[data-agent-badge]")?.getAttribute("aria-label")).toBe(
			"跟随默认 · Google Antigravity",
		);
	});

	it("renders distinct icons for Prompts (FileText) and Commands (SquareTerminal) tabs and CirclePause on contention banner", async () => {
		const card = createCard("task-tabs");
		const columns: BoardColumn[] = [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: [card] },
			{ id: "review", title: "Review", cards: [] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		];
		const summary = createSessionSummary("task-tabs", {
			terminalDeliveryContention: {
				pendingProgrammaticDeliveryCount: 1,
				inputBoxHasUncommittedText: true,
				waitingForHumanBecauseAutomaticPreemptionIsUnavailable: true,
			},
		});

		try {
			mockUseIsMobile.mockReturnValue(true);
			await act(async () => {
				root.render(
					<CardDetailView
						selection={{ card, column: columns[1]!, allColumns: columns }}
						currentProjectId="workspace-1"
						selectedAgentId="codex"
						sessionSummary={summary}
						taskSessions={{ "task-tabs": summary }}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						bottomTerminalOpen={true}
						bottomTerminalTaskId="task-tabs"
						bottomTerminalSummary={summary}
						onBottomTerminalClose={() => {}}
					/>,
				);
			});

			expect(container.querySelector("svg.lucide-circle-pause")).not.toBeNull();
			expect(container.querySelector("svg.lucide-hourglass")).toBeNull();
			expect(container.querySelector("svg.lucide-timer")).toBeNull();

			const mobileTabButtons = Array.from(container.querySelectorAll("[data-mobile-focus-view-detail-tabs] button"));
			const mobilePromptsTab = mobileTabButtons.find((button) => button.textContent?.trim() === "Prompts");
			const mobileCommandsTab = mobileTabButtons.find((button) => button.textContent?.trim() === "Commands");
			expect(mobilePromptsTab).toBeInstanceOf(HTMLButtonElement);
			expect(mobileCommandsTab).toBeInstanceOf(HTMLButtonElement);
			expect(mobilePromptsTab?.querySelector("svg.lucide-file-text")).not.toBeNull();
			expect(mobileCommandsTab?.querySelector("svg.lucide-square-terminal")).not.toBeNull();
			expect(mobileCommandsTab?.querySelector("svg.lucide-file-text")).toBeNull();

			await act(async () => {
				(mobilePromptsTab as HTMLButtonElement).click();
			});

			const utilityTabButtons = Array.from(
				container.querySelectorAll('[data-testid="prompt-library-panel"] button[role="tab"]'),
			);
			const utilityPromptsTab = utilityTabButtons.find((button) => button.textContent?.trim() === "Prompts");
			const utilityCommandsTab = utilityTabButtons.find((button) => button.textContent?.trim() === "Commands");
			expect(utilityPromptsTab).toBeInstanceOf(HTMLButtonElement);
			expect(utilityCommandsTab).toBeInstanceOf(HTMLButtonElement);
			expect(utilityPromptsTab?.querySelector("svg.lucide-file-text")).not.toBeNull();
			expect(utilityCommandsTab?.querySelector("svg.lucide-square-terminal")).not.toBeNull();
			expect(utilityCommandsTab?.querySelector("svg.lucide-file-text")).toBeNull();
		} finally {
			mockUseIsMobile.mockReturnValue(false);
		}
	});

	it("passes isRestartHotkeyEnabled to AgentTerminalPanel and disables it when taskLookupWorkbenchContent or mobile non-chat tab covers the terminal", async () => {
		const selection = createSelection();
		const mainSummary = createSessionSummary("task-1", { agentId: "codex" });
		const renderDetail = async ({
			isMobile = false,
			showTaskLookup = false,
		}: {
			isMobile?: boolean;
			showTaskLookup?: boolean;
		} = {}) => {
			mockUseIsMobile.mockReturnValue(isMobile);
			await act(async () => {
				root.render(
					<CardDetailView
						selection={selection}
						currentProjectId="workspace-1"
						isTaskChangesSidebarOpen
						selectedAgentId="codex"
						sessionSummary={mainSummary}
						taskSessions={{ "task-1": mainSummary }}
						onSessionSummary={() => {}}
						onMoveToTrash={() => {}}
						onSendReviewComments={() => {}}
						bottomTerminalOpen={false}
						bottomTerminalTaskId={null}
						bottomTerminalSummary={null}
						onBottomTerminalClose={() => {}}
						taskLookupWorkbenchContent={
							showTaskLookup ? <section data-testid="task-lookup-replacement">查卡工作台</section> : undefined
						}
					/>,
				);
			});
		};

		try {
			await renderDetail();
			expect(getLastMockFirstArg<AgentTerminalPanelProps>(mockAgentTerminalPanel)).toMatchObject({
				taskId: "task-1",
				isRestartHotkeyEnabled: true,
				taskOverview: {
					title: selection.card.title,
					initialPrompt: selection.card.prompt,
					isSideSession: false,
				},
			});

			await renderDetail({ showTaskLookup: true });
			expect(getLastMockFirstArg<AgentTerminalPanelProps>(mockAgentTerminalPanel)).toMatchObject({
				taskId: "task-1",
				isRestartHotkeyEnabled: false,
			});

			await renderDetail({ isMobile: true });
			expect(getLastMockFirstArg<AgentTerminalPanelProps>(mockAgentTerminalPanel)).toMatchObject({
				taskId: "task-1",
				isRestartHotkeyEnabled: true,
				taskOverview: {
					title: selection.card.title,
					initialPrompt: selection.card.prompt,
					isSideSession: false,
				},
			});
		} finally {
			mockUseIsMobile.mockReturnValue(false);
		}
	});
});
