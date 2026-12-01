import type { DropResult } from "@hello-pangea/dnd";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useSameRepositoryMergedBoardForCurrentProject } from "@/hooks/use-same-repository-merged-board-for-current-project";
import type { SameRepositoryMergedBoardViewPreferences } from "@/hooks/use-same-repository-merged-board-view-preferences";
import type { RuntimeProjectSummary, RuntimeWorkspaceStateResponse } from "@/runtime/types";
import { formatSameRepositorySiblingMergedTaskCardId } from "@/state/same-repository-merged-board";
import { resetPendingTaskCardCommandBoardOverlayStore } from "@/stores/pending-task-card-command-board-overlay-store";
import type { BoardCard, BoardData } from "@/types";

const notifyError = vi.hoisted(() => vi.fn());
vi.mock("@/components/app-toaster", async (importOriginal) => ({
	...(await importOriginal<object>()),
	notifyError,
}));
const fetchWorkspaceState = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/workspace-state-query", () => ({ fetchWorkspaceState }));
const moveTaskCardBetweenNonTrashColumnsThroughRuntime = vi.hoisted(() =>
	vi.fn(
		async (): Promise<
			| { taskCardActionCommandExecutionOutcome: "command_completed_by_runtime" }
			| { taskCardActionCommandExecutionOutcome: "command_failed"; commandFailureMessage: string }
		> => ({ taskCardActionCommandExecutionOutcome: "command_completed_by_runtime" }),
	),
);
vi.mock("@/state/task-card-action-commands-for-any-workspace", () => ({
	moveTaskCardBetweenNonTrashColumnsThroughRuntime,
}));

const base = {
	path: "/repos/cline-kanban",
	availability: { status: "available" as const },
	taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
	inProgressTaskDetails: [],
	crossProjectTaskSwitcherEntries: [],
};
const localKanban: RuntimeProjectSummary = {
	...base,
	id: "cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "git@github.com:example/cline-kanban.git",
};
const m2Kanban: RuntimeProjectSummary = {
	...base,
	id: "m2m2m2m2m2m2~cline-kanban",
	name: "cline-kanban",
	gitRemoteOriginUrl: "https://github.com/example/cline-kanban",
	owningPeerKanbanInstance: {
		persistentKanbanInstanceId: "m2m2m2m2m2m2",
		displayName: "M2",
		reachabilityStatus: "reachable",
		lastSuccessfulReadAtEpochMs: 1,
	},
};
const otherProject: RuntimeProjectSummary = {
	...base,
	id: "other",
	name: "other",
	gitRemoteOriginUrl: "git@github.com:example/other.git",
};

function card(id: string, updatedAt: number): BoardCard {
	return { id, title: id, prompt: id, startInPlanMode: false, baseRef: "main", createdAt: 1, updatedAt };
}

function boardWith(inProgress: BoardCard[]): BoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: inProgress },
			{ id: "review", title: "Review", cards: [] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
}

function m2Response(): RuntimeWorkspaceStateResponse {
	return {
		repoPath: "/m2/cline-kanban",
		statePath: "/m2/state",
		git: { currentBranch: "main", defaultBranch: "main", branches: [] },
		board: boardWith([card("abcde", 5)]),
		sessions: {},
		revision: 1,
	} as unknown as RuntimeWorkspaceStateResponse;
}

const viewPreferences: SameRepositoryMergedBoardViewPreferences = {
	cardOrdering: "interleaved_by_recent_update",
	setCardOrdering: vi.fn(),
	hiddenDevicesByRepository: {},
	toggleDeviceVisibility: vi.fn(),
	showAllDevices: vi.fn(),
};

type HookResult = ReturnType<typeof useSameRepositoryMergedBoardForCurrentProject>;

describe("useSameRepositoryMergedBoardForCurrentProject", () => {
	let container: HTMLDivElement;
	let root: Root;
	let latest: HookResult | null = null;
	const buildBundle = vi.fn(() => ({ onStartTask: vi.fn() }));
	const onOpenTaskInProject = vi.fn();
	const primaryBoard = boardWith([card("p0001", 1)]);

	function Harness(props: { projects: RuntimeProjectSummary[]; currentProjectId: string; isEnabled?: boolean }) {
		latest = useSameRepositoryMergedBoardForCurrentProject({
			projects: props.projects,
			currentProjectId: props.currentProjectId,
			isEnabled: props.isEnabled ?? true,
			primaryBoard,
			primarySessions: {},
			primaryWorkspacePath: "/repos/cline-kanban",
			selectedTaskId: null,
			viewPreferences,
			buildTaskCardActionHandlerBundleForOtherProjectTaskCard: buildBundle,
			onOpenTaskInProject,
			defaultAgentId: null,
		});
		return null;
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		fetchWorkspaceState.mockReset();
		fetchWorkspaceState.mockResolvedValue(m2Response());
		moveTaskCardBetweenNonTrashColumnsThroughRuntime.mockClear();
		notifyError.mockReset();
		buildBundle.mockClear();
		onOpenTaskInProject.mockReset();
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
		resetPendingTaskCardCommandBoardOverlayStore();
		latest = null;
	});

	async function flush() {
		await act(async () => {
			await Promise.resolve();
			await Promise.resolve();
		});
	}

	it("当前项目不在跨设备同源组里，或未启用时，不合成、不读其他项目", async () => {
		await act(async () =>
			root.render(<Harness projects={[localKanban, otherProject]} currentProjectId={localKanban.id} />),
		);
		expect(latest?.mergedBoard).toBeNull();
		expect(latest?.siblingTaskCardsContextValue).toBeNull();
		await act(async () =>
			root.render(
				<Harness projects={[localKanban, m2Kanban]} currentProjectId={localKanban.id} isEnabled={false} />,
			),
		);
		expect(latest?.mergedBoard).toBeNull();
		expect(fetchWorkspaceState).not.toHaveBeenCalled();
	});

	it("读到其他设备的看板后合进同一组列；首次读取前那台设备也列在筛选里（读取中）", async () => {
		let resolveRead: (value: RuntimeWorkspaceStateResponse) => void = () => undefined;
		fetchWorkspaceState.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveRead = resolve;
				}),
		);
		await act(async () =>
			root.render(<Harness projects={[localKanban, m2Kanban]} currentProjectId={localKanban.id} />),
		);
		expect(latest?.viewControls?.devices.map((device) => [device.deviceKey, device.readStatus])).toEqual([
			["local", "loaded"],
			["peer:m2m2m2m2m2m2", "loading"],
		]);
		await act(async () => resolveRead(m2Response()));
		await flush();
		const mergedId = formatSameRepositorySiblingMergedTaskCardId(m2Kanban.id, "abcde");
		const inProgress = latest?.mergedBoard?.board.columns.find((column) => column.id === "in_progress");
		expect(inProgress?.cards.map((card) => card.id)).toEqual([mergedId, "p0001"]);
		expect(latest?.resolveSelectedCardOnMergedBoard(mergedId)?.taskCard.id).toBe("abcde");
		expect(latest?.resolveSelectedCardOnMergedBoard("p0001")).toBeNull();
		expect(latest?.viewControls?.devices.find((device) => !device.isPrimary)?.readStatus).toBe("loaded");

		// 单击兄弟卡：打开那台设备上的项目里的这张卡（真实任务号与代次）。
		const sibling = latest?.mergedBoard?.siblingTaskCardsByMergedId.get(mergedId);
		if (sibling) latest?.siblingTaskCardsContextValue?.onActivateSiblingTaskCard(sibling);
		expect(onOpenTaskInProject).toHaveBeenCalledWith(m2Kanban.id, "abcde", 1);
	});

	it("拖放：主成员的卡换算到自己的看板交给原处理；兄弟卡移列走那台设备的服务端命令", async () => {
		await act(async () =>
			root.render(<Harness projects={[localKanban, m2Kanban]} currentProjectId={localKanban.id} />),
		);
		await flush();
		const mergedId = formatSameRepositorySiblingMergedTaskCardId(m2Kanban.id, "abcde");
		const primaryDragEnd = vi.fn();
		const drop = (draggableId: string, sourceIndex: number): DropResult => ({
			draggableId,
			type: "CARD",
			source: { droppableId: "in_progress", index: sourceIndex },
			destination: { droppableId: "validation", index: 0 },
			reason: "DROP",
			mode: "FLUID",
			combine: null,
		});

		// 合成列 [M2 abcde, 本机 p0001]：p0001 在合成列里是第 2 张，在本机看板里是第 1 张。
		act(() => latest?.routeDragEndOnMergedBoard(drop("p0001", 1), primaryDragEnd));
		expect(primaryDragEnd).toHaveBeenCalledWith(
			expect.objectContaining({ draggableId: "p0001", source: { droppableId: "in_progress", index: 0 } }),
		);
		expect(moveTaskCardBetweenNonTrashColumnsThroughRuntime).not.toHaveBeenCalled();

		act(() => latest?.routeDragEndOnMergedBoard(drop(mergedId, 0), primaryDragEnd));
		expect(primaryDragEnd).toHaveBeenCalledTimes(1);
		expect(moveTaskCardBetweenNonTrashColumnsThroughRuntime).toHaveBeenCalledWith(
			expect.objectContaining({
				workspaceId: m2Kanban.id,
				taskId: "abcde",
				expectedTaskIncarnationCreatedAtEpochMs: 1,
				targetBoardColumnId: "validation",
			}),
		);
	});

	it("兄弟卡移列失败时提示；拖进 Done 等走按卡动作时带上换算后的落点", async () => {
		await act(async () =>
			root.render(<Harness projects={[localKanban, m2Kanban]} currentProjectId={localKanban.id} />),
		);
		await flush();
		const mergedId = formatSameRepositorySiblingMergedTaskCardId(m2Kanban.id, "abcde");
		const dropInto = (destination: string): DropResult => ({
			draggableId: mergedId,
			type: "CARD",
			source: { droppableId: "in_progress", index: 0 },
			destination: { droppableId: destination, index: 0 },
			reason: "DROP",
			mode: "FLUID",
			combine: null,
		});
		moveTaskCardBetweenNonTrashColumnsThroughRuntime.mockResolvedValueOnce({
			taskCardActionCommandExecutionOutcome: "command_failed",
			commandFailureMessage: "对端拒绝",
		});
		await act(async () => {
			latest?.routeDragEndOnMergedBoard(dropInto("validation"), vi.fn());
			await Promise.resolve();
		});
		expect(notifyError).toHaveBeenCalledWith(expect.stringContaining("对端拒绝"));

		act(() => latest?.routeDragEndOnMergedBoard(dropInto("trash"), vi.fn()));
		expect(buildBundle).toHaveBeenLastCalledWith(
			expect.objectContaining({ workspaceId: m2Kanban.id, insertAtIndexWithinTargetBoardColumnForDragGesture: 0 }),
		);
	});

	it("对端撤销了本机的访问：已读到的那台设备的卡不再显示，筛选里标为暂不可读", async () => {
		await act(async () =>
			root.render(<Harness projects={[localKanban, m2Kanban]} currentProjectId={localKanban.id} />),
		);
		await flush();
		expect(latest?.mergedBoard?.siblingTaskCardsByMergedId.size).toBe(1);

		const revoked: RuntimeProjectSummary = {
			...m2Kanban,
			owningPeerKanbanInstance: { ...m2Kanban.owningPeerKanbanInstance!, reachabilityStatus: "access_denied" },
		};
		await act(async () =>
			root.render(<Harness projects={[localKanban, revoked]} currentProjectId={localKanban.id} />),
		);
		await flush();
		expect(latest?.mergedBoard?.siblingTaskCardsByMergedId.size).toBe(0);
		expect(latest?.viewControls?.devices.find((device) => device.workspaceId === m2Kanban.id)).toMatchObject({
			readStatus: "paused",
			isReadOnly: true,
		});
	});

	it("当前打开的是只读的远端项目时，设备筛选里它也标为只读；设备顺序本机在前，与有没有快照无关", async () => {
		fetchWorkspaceState.mockReturnValue(new Promise(() => {}));
		const readOnlyM2: RuntimeProjectSummary = {
			...m2Kanban,
			owningPeerKanbanInstance: { ...m2Kanban.owningPeerKanbanInstance!, grantedPermissionLevel: "read" },
		};
		await act(async () =>
			root.render(<Harness projects={[localKanban, readOnlyM2]} currentProjectId={readOnlyM2.id} />),
		);
		await flush();
		expect(
			latest?.viewControls?.devices.map((device) => [device.workspaceId, device.isPrimary, device.isReadOnly]),
		).toEqual([
			[localKanban.id, false, false],
			[readOnlyM2.id, true, true],
		]);
	});
});
