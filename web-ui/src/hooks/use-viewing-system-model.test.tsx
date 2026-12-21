import { findViewingSystemSection, type ViewingSystemSectionId } from "@runtime-viewing-system-task-section-grouping";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SelectedBoardOrSingleProjectScope } from "@/hooks/use-selected-board-or-single-project-scope";
import { useViewingSystemModel, type ViewingSystemModel } from "@/hooks/use-viewing-system-model";
import type {
	RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonRequest,
	RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse,
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeProjectSummary,
} from "@/runtime/types";
import { LocalStorageKey } from "@/storage/local-storage-store";

const fetchExtendedActivityHorizonEntries = vi.hoisted(() =>
	vi.fn<
		(
			currentWorkspaceId: string | null,
			request: RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonRequest,
		) => Promise<RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse>
	>(),
);
vi.mock("@/runtime/cross-project-recently-active-task-switcher-query", () => ({
	fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon: fetchExtendedActivityHorizonEntries,
}));

const loadTopics = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: () => ({ taskTopics: { snapshot: { query: loadTopics } } }),
}));
const NOW_MS = Date.now();
const DAY_MS = 24 * 60 * 60_000;

function entry(taskId: string, overrides: Partial<RuntimeCrossProjectTaskSwitcherEntry> = {}) {
	return {
		taskId,
		title: `Title ${taskId}`,
		agentId: "claude",
		createdAt: NOW_MS - 40 * DAY_MS,
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		turnOwner: null,
		liveness: "none",
		columnId: "review",
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		taskDescriptionLastUpdatedAt: NOW_MS - 60_000,
		lastOpenedByUserAt: null,
		pinnedToTaskPinboardAt: null,
		taskPinboardPinReason: null,
		...overrides,
	} satisfies RuntimeCrossProjectTaskSwitcherEntry;
}

function project(
	id: string,
	entries: RuntimeCrossProjectTaskSwitcherEntry[],
	overrides: Partial<RuntimeProjectSummary> = {},
): RuntimeProjectSummary {
	return {
		id,
		path: `/repos/${id}`,
		name: id,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		availability: { status: "available" },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: entries,
		...overrides,
	};
}

const PEER_INSTANCE = {
	persistentKanbanInstanceId: "peer-m2",
	displayName: "M2",
	reachabilityStatus: "reachable",
	lastSuccessfulReadAtEpochMs: 1,
} as const;

function taskIdsIn(model: ViewingSystemModel, sectionId: ViewingSystemSectionId): string[] {
	return (findViewingSystemSection(model.sections, sectionId)?.entries ?? []).map(
		({ workspaceId, entry }) => `${workspaceId}:${entry.taskId}`,
	);
}

function allMainTaskIds(model: ViewingSystemModel): string[] {
	return model.sections
		.filter((section) => section.membership === "main_exclusive")
		.flatMap((section) => section.entries.map(({ workspaceId, entry }) => `${workspaceId}:${entry.taskId}`))
		.sort();
}

describe("useViewingSystemModel", () => {
	let root: Root;
	let model: ViewingSystemModel;
	let selectedScope: SelectedBoardOrSingleProjectScope;
	let projects: RuntimeProjectSummary[];
	let currentProjectId: string | null;

	function Harness(): null {
		model = useViewingSystemModel({
			isActive: true,
			selectedScope,
			projects,
			currentProjectId,
			notificationLogByWorkspaceId: {},
		});
		return null;
	}
	async function render(): Promise<void> {
		await act(async () => root.render(<Harness />));
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		window.localStorage.clear();
		window.sessionStorage.clear();
		fetchExtendedActivityHorizonEntries.mockReset();
		fetchExtendedActivityHorizonEntries.mockResolvedValue({ activityHorizonMs: null, projects: [] });
		selectedScope = "board_scope_all_projects";
		currentProjectId = "project-a";
		projects = [
			project("project-a", [entry("a-review"), entry("a-backlog", { columnId: "backlog" })]),
			project("project-b", [
				entry("b-running", { turnOwner: "agent", liveness: "live", columnId: "in_progress" }),
				entry("b-validation", { columnId: "validation" }),
			]),
		];
		root = createRoot(document.createElement("div"));
	});

	afterEach(() => {
		act(() => root.unmount());
		vi.unstubAllGlobals();
	});

	it("所有项目与单项目各自记忆分组偏好；在单项目切分组不改范围也不污染所有项目", async () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingModeAllProjects, "task_stage_grouping");
		await render();
		expect(model.groupingMode).toBe("task_stage_grouping");
		expect(model.scopeWorkspaceIds).toEqual(["project-a", "project-b"]);
		selectedScope = "single_project_scope";
		await render();
		expect(model.groupingMode).toBe("task_stage_grouping");
		expect(model.scopeWorkspaceIds).toEqual(["project-a"]);
		act(() => model.setGroupingMode("action_grouping"));
		expect(model.groupingMode).toBe("action_grouping");
		expect(model.selectedScope).toBe("single_project_scope");
		selectedScope = "board_scope_all_projects";
		await render();
		// 切回所有项目时恢复所有项目自己记住的分组。
		expect(model.groupingMode).toBe("task_stage_grouping");
	});

	it("话题组联动聚焦与折叠，保持原代次，筛选不会请求重新归组", async () => {
		loadTopics.mockResolvedValue({
			revision: 1,
			localId: "host",
			topics: [{ id: "x", name: "认领" }],
			members: [
				{
					instanceId: "host",
					workspaceId: "project-a",
					taskId: "a-review",
					createdAt: NOW_MS - 40 * DAY_MS,
					primary: "x",
				},
				{ instanceId: "host", workspaceId: "project-b", taskId: "b-running", createdAt: 1, primary: "x" },
			],
		});
		await render();
		expect(loadTopics).not.toHaveBeenCalled();
		await act(async () => model.setGroupingMode("topic_grouping"));
		const groups = findViewingSystemSection(model.sections, "topics")?.entryGroups;
		expect(groups?.map((g) => [g.title, g.entries.length])).toEqual([
			["认领", 1],
			["未归组", 3],
		]);
		act(() => model.topicMap?.show("x"));
		expect(model.topicMap?.selected).toBe("x");
		act(() => model.topicMap?.toggle("x"));
		expect(taskIdsIn(model, "topics")).toContain("project-a:a-review");
		expect(model.collapsedTopicEntries?.has("project-a:a-review")).toBe(true);
		act(() => model.setExcludedWorkspaceIds(["project-b"]));
		expect(loadTopics).toHaveBeenCalledTimes(1);
		act(() => model.topicMap?.hide());
		expect(model.topicMap?.open).toBe(false);
	});
	it("liveRunningTaskSummary 汇总当前范围的真实运行数、安静运行数与中途打断数", async () => {
		const nowMs = Date.now();
		projects = [
			project("project-a", [
				entry("active-run", {
					columnId: "in_progress",
					turnOwner: "agent",
					liveness: "live",
					lastConversationProgressObservation: {
						observedAtMs: nowMs - 60_000,
						evidenceKind: "agent_lifecycle_hook_event",
					},
				}),
				entry("quiet-run", {
					columnId: "validation",
					turnOwner: "agent",
					liveness: "live",
					agentProcessStartedAt: nowMs - 30 * 60_000,
					lastConversationProgressObservation: {
						observedAtMs: nowMs - 25 * 60_000,
						evidenceKind: "agent_lifecycle_hook_event",
					},
				}),
				entry("interrupted-task", {
					columnId: "in_progress",
					turnOwner: "user",
					liveness: "interrupted",
					userTurnKind: "interrupted",
				}),
			]),
			project("project-b", [
				entry("peer-active", {
					columnId: "review",
					turnOwner: "agent",
					liveness: "live",
					lastConversationProgressObservation: {
						observedAtMs: nowMs - 30_000,
						evidenceKind: "agent_lifecycle_hook_event",
					},
				}),
			]),
		];
		await render();
		expect(model.liveRunningTaskSummary).toEqual({
			totalCount: 3,
			activeCount: 2,
			quietCount: 1,
			startingCount: 0,
		});
		selectedScope = "single_project_scope";
		await render();
		expect(model.liveRunningTaskSummary).toEqual({
			totalCount: 2,
			activeCount: 1,
			quietCount: 1,
			startingCount: 0,
		});
	});

	it("单项目范围 = 当前项目所在的同源组（含其他设备上的成员），行上写项目名", async () => {
		const origin = "git@github.com:org/shared.git";
		projects = [
			project("local-shared", [entry("l1")], { gitRemoteOriginUrl: origin }),
			project("peer~remote-shared", [entry("r1")], {
				gitRemoteOriginUrl: origin,
				owningPeerKanbanInstance: PEER_INSTANCE,
			}),
			project("other", [entry("o1")], { gitRemoteOriginUrl: "git@github.com:org/other.git" }),
		];
		currentProjectId = "local-shared";
		selectedScope = "single_project_scope";
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "task_stage_grouping");
		await render();
		expect([...model.scopeWorkspaceIds].sort()).toEqual(["local-shared", "peer~remote-shared"]);
		expect(model.showsProjectName).toBe(true);
		expect(taskIdsIn(model, "review").sort()).toEqual(["local-shared:l1", "peer~remote-shared:r1"]);
		expect(model.projectDeviceFilterOptions).toHaveLength(1);
		expect(model.projectDeviceFilterOptions[0]?.showsOwningDevices).toBe(true);
	});

	it("同源组里另一台设备掉线不改变范围身份（多选与顺序锁不因此重置）；换项目才改变", async () => {
		const origin = "git@github.com:org/shared.git";
		projects = [
			project("local-shared", [entry("l1")], { gitRemoteOriginUrl: origin }),
			project("peer~remote-shared", [entry("r1")], {
				gitRemoteOriginUrl: origin,
				owningPeerKanbanInstance: PEER_INSTANCE,
			}),
			project("other", [entry("o1")], { gitRemoteOriginUrl: "git@github.com:org/other.git" }),
		];
		currentProjectId = "local-shared";
		selectedScope = "single_project_scope";
		await render();
		const identityWithBothDevices = model.scopeIdentity;
		projects = projects.map((candidate) =>
			candidate.id === "peer~remote-shared"
				? { ...candidate, availability: { status: "unavailable", reason: "project_path_missing" } }
				: candidate,
		);
		await render();
		expect(model.scopeWorkspaceIds).toEqual(["local-shared"]);
		expect(model.scopeIdentity).toBe(identityWithBothDevices);
		currentProjectId = "other";
		await render();
		expect(model.scopeIdentity).not.toBe(identityWithBothDevices);
	});

	it("同设备另有失效的同仓库克隆时，同源组内换设备打开不改变范围身份", async () => {
		const origin = "git@github.com:org/shared.git";
		projects = [
			project("local-shared", [entry("l1")], { gitRemoteOriginUrl: origin }),
			project("local-stale-clone", [], {
				gitRemoteOriginUrl: origin,
				availability: { status: "unavailable", reason: "project_path_missing" },
			}),
			project("peer~remote-shared", [entry("r1")], {
				gitRemoteOriginUrl: origin,
				owningPeerKanbanInstance: PEER_INSTANCE,
			}),
		];
		currentProjectId = "local-shared";
		selectedScope = "single_project_scope";
		await render();
		expect([...model.scopeWorkspaceIds].sort()).toEqual(["local-shared", "peer~remote-shared"]);
		const identityOpenedOnLocalDevice = model.scopeIdentity;
		currentProjectId = "peer~remote-shared";
		await render();
		expect(model.scopeIdentity).toBe(identityOpenedOnLocalDevice);
	});

	it("Stage 与 Action 两种分组取同一批条目，只是分区不同", async () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "task_stage_grouping");
		await render();
		expect(taskIdsIn(model, "backlog")).toEqual(["project-a:a-backlog"]);
		expect(taskIdsIn(model, "in_progress")).toEqual(["project-b:b-running"]);
		const stageMembers = allMainTaskIds(model);
		act(() => model.setGroupingMode("action_grouping"));
		act(() => model.setSelectedRecentTaskStageFilters([]));
		expect(taskIdsIn(model, "running")).toEqual(["project-b:b-running"]);
		expect(allMainTaskIds(model)).toEqual(stageMembers);
	});

	it("项目 / 设备排除作用于所有分区；排除掉范围内全部成员时整体忽略", async () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "action_grouping");
		await render();
		act(() => model.setExcludedWorkspaceIds(["project-b"]));
		expect(model.effectiveExcludedWorkspaceIds).toEqual(new Set(["project-b"]));
		expect(taskIdsIn(model, "running")).toEqual([]);
		expect(allMainTaskIds(model).every((key) => key.startsWith("project-a:"))).toBe(true);
		act(() => model.setExcludedWorkspaceIds(["project-a", "project-b"]));
		expect(model.effectiveExcludedWorkspaceIds.size).toBe(0);
		expect(taskIdsIn(model, "running")).toEqual(["project-b:b-running"]);
		// 过时 ID（不在范围内）无害。
		act(() => model.setExcludedWorkspaceIds(["gone"]));
		expect(model.effectiveExcludedWorkspaceIds.size).toBe(0);
	});

	it("时间窗：7 天不拉快照；切到 30 天 / 全部时按范围拉扩展快照，快照只补广播取景之外的旧任务", async () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "task_stage_grouping");
		projects = [
			project("project-a", [entry("a-review")]),
			project("peer~remote", [entry("r-review")], { owningPeerKanbanInstance: PEER_INSTANCE }),
		];
		const oldEntry = entry("a-old", { taskDescriptionLastUpdatedAt: NOW_MS - 20 * DAY_MS });
		// 广播取景范围内、却不在广播里的快照条目已失效，不补回。
		const staleWithinBroadcastScope = entry("a-stale", { taskDescriptionLastUpdatedAt: NOW_MS - DAY_MS });
		fetchExtendedActivityHorizonEntries.mockResolvedValue({
			activityHorizonMs: 30 * DAY_MS,
			projects: [
				{ workspaceId: "project-a", crossProjectTaskSwitcherEntries: [oldEntry, staleWithinBroadcastScope] },
			],
		});
		await render();
		expect(model.extendedActivityHorizonLoadState).toBe("not_requested");
		expect(fetchExtendedActivityHorizonEntries).not.toHaveBeenCalled();

		await act(async () => model.setActivityWindow("last_30_days"));
		expect(fetchExtendedActivityHorizonEntries).toHaveBeenLastCalledWith("project-a", {
			activityHorizon: "last_30_days",
			workspaceIds: undefined,
			remoteWorkspaceIds: ["peer~remote"],
			omitsEntriesWithinBroadcastActivityScope: true,
		});
		expect(model.extendedActivityHorizonLoadState).toBe("loaded");
		expect(taskIdsIn(model, "review").sort()).toEqual([
			"peer~remote:r-review",
			"project-a:a-old",
			"project-a:a-review",
		]);

		// 单项目范围只请求本机成员。
		selectedScope = "single_project_scope";
		await act(async () => model.setActivityWindow("all_time"));
		await render();
		expect(fetchExtendedActivityHorizonEntries).toHaveBeenLastCalledWith("project-a", {
			activityHorizon: "all_time",
			workspaceIds: ["project-a"],
			omitsEntriesWithinBroadcastActivityScope: true,
		});
	});

	it("扩展快照失败显示可重试，重试成功后转为已加载", async () => {
		fetchExtendedActivityHorizonEntries.mockRejectedValueOnce(new Error("boom"));
		await render();
		await act(async () => model.setActivityWindow("all_time"));
		expect(model.extendedActivityHorizonLoadState).toBe("failed");
		await act(async () => model.retryExtendedActivityHorizonFetch());
		expect(model.extendedActivityHorizonLoadState).toBe("loaded");
	});

	it("窗口外的置顶、搁置任务无条件取景；其余按时间窗截取", async () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "task_stage_grouping");
		const longAgo = NOW_MS - 20 * DAY_MS;
		projects = [
			project("project-a", [
				entry("old-plain", { taskDescriptionLastUpdatedAt: longAgo }),
				entry("old-pinned", { taskDescriptionLastUpdatedAt: longAgo, pinnedToTaskPinboardAt: longAgo }),
				entry("old-shelved", {
					taskDescriptionLastUpdatedAt: longAgo,
					taskShelvingState: { isShelved: true, lastChangedAt: longAgo },
				}),
			]),
		];
		await render();
		expect(taskIdsIn(model, "review")).toEqual(["project-a:old-pinned"]);
		expect(taskIdsIn(model, "pinned")).toEqual(["project-a:old-pinned"]);
		expect(taskIdsIn(model, "shelved")).toEqual(["project-a:old-shelved"]);
	});

	it("排序默认按对话推进，切到最近触达后按最近打开排", async () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "task_stage_grouping");
		projects = [
			project("project-a", [
				entry("progressed", {
					lastConversationProgressObservation: {
						observedAtMs: NOW_MS - 10 * 60_000,
						evidenceKind: "agent_lifecycle_hook_event",
					},
					taskDescriptionLastUpdatedAt: NOW_MS - 2 * DAY_MS,
				}),
				entry("opened", { lastOpenedByUserAt: NOW_MS - 1_000, taskDescriptionLastUpdatedAt: NOW_MS - 3 * DAY_MS }),
			]),
		];
		await render();
		expect(model.timeOrderedSectionOrderingMode).toBe("most_recent_conversation_progress_only");
		expect(taskIdsIn(model, "review")).toEqual(["project-a:progressed", "project-a:opened"]);
		act(() =>
			model.setTimeOrderedSectionOrderingMode(
				"most_recently_touched_by_conversation_progress_or_user_open_or_description_edit",
			),
		);
		expect(taskIdsIn(model, "review")).toEqual(["project-a:opened", "project-a:progressed"]);
	});

	it("展开态按分区 ID 持久化；旧 Pinned / Running / Shelved 键只迁移一次", async () => {
		window.localStorage.setItem(LocalStorageKey.CrossProjectTaskSwitcherPinnedSectionCollapsed, "true");
		window.localStorage.setItem(LocalStorageKey.CrossProjectTaskSwitcherRunningSectionExpanded, "true");
		window.localStorage.setItem(LocalStorageKey.CrossProjectTaskSwitcherShelvedSectionExpanded, "true");
		await render();
		expect(model.isSectionExpanded("pinned")).toBe(false);
		expect(model.isSectionExpanded("running")).toBe(true);
		expect(model.isSectionExpanded("shelved")).toBe(true);
		// 未覆盖的分区取呈现声明的缺省值。
		expect(model.isSectionExpanded("trash")).toBe(false);
		expect(model.isSectionExpanded("review")).toBe(true);
		expect(window.localStorage.getItem(LocalStorageKey.CrossProjectTaskSwitcherPinnedSectionCollapsed)).toBeNull();
		expect(window.localStorage.getItem(LocalStorageKey.CrossProjectTaskSwitcherRunningSectionExpanded)).toBeNull();
		act(() => model.setSectionExpanded("trash", true));
		expect(model.isSectionExpanded("trash")).toBe(true);
		expect(
			JSON.parse(window.localStorage.getItem(LocalStorageKey.ViewingSystemSectionExpandedOverrides) ?? "{}"),
		).toEqual({
			pinned: false,
			running: true,
			shelved: true,
			trash: true,
		});

		// 已迁移过：旧键再出现也不覆盖。
		window.localStorage.setItem(LocalStorageKey.CrossProjectTaskSwitcherRunningSectionExpanded, "false");
		act(() => root.unmount());
		root = createRoot(document.createElement("div"));
		await render();
		expect(model.isSectionExpanded("running")).toBe(true);
	});

	it("指针停在列表内时冻结按时间排序分区的显示顺序；新条目追加到末尾，离开后恢复实时排序", async () => {
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "task_stage_grouping");
		projects = [
			project("project-a", [entry("first", { taskDescriptionLastUpdatedAt: NOW_MS - 1_000 }), entry("second")]),
		];
		await render();
		expect(taskIdsIn(model, "review")).toEqual(["project-a:first", "project-a:second"]);
		act(() => model.beginDisplayOrderLock("pointer_within_list"));
		projects = [
			project("project-a", [
				entry("first", { taskDescriptionLastUpdatedAt: NOW_MS - 1_000 }),
				entry("second", { taskDescriptionLastUpdatedAt: NOW_MS - 10 }),
				entry("newcomer", { taskDescriptionLastUpdatedAt: NOW_MS - 1 }),
			]),
		];
		await render();
		expect(taskIdsIn(model, "review")).toEqual(["project-a:first", "project-a:second", "project-a:newcomer"]);
		act(() => model.endDisplayOrderLock("pointer_within_list"));
		expect(taskIdsIn(model, "review")).toEqual(["project-a:newcomer", "project-a:second", "project-a:first"]);
	});
});

describe("useViewingSystemModel 的活动生命周期（tick 与扩展快照）", () => {
	const INITIAL_NOW_MS = Date.UTC(2026, 11, 1, 8, 0, 0);
	const MINUTE_MS = 60_000;
	let root: Root;
	let model: ViewingSystemModel;
	let isActive: boolean;
	let renderCount: number;
	let projects: RuntimeProjectSummary[];

	function Harness(): null {
		model = useViewingSystemModel({
			isActive,
			selectedScope: "board_scope_all_projects",
			projects,
			currentProjectId: "project-a",
			notificationLogByWorkspaceId: {},
		});
		renderCount += 1;
		return null;
	}
	async function render(nextIsActive = isActive): Promise<void> {
		isActive = nextIsActive;
		await act(async () => root.render(<Harness />));
	}
	async function advanceTime(elapsedMs: number): Promise<void> {
		await act(async () => {
			vi.advanceTimersByTime(elapsedMs);
		});
	}
	function deferred() {
		let resolve!: (value: RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse) => void;
		let reject!: (error: Error) => void;
		const promise = new Promise<RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse>(
			(resolvePromise, rejectPromise) => {
				resolve = resolvePromise;
				reject = rejectPromise;
			},
		);
		return { promise, resolve, reject };
	}
	function snapshotWith(taskId: string): RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse {
		return {
			activityHorizonMs: 30 * DAY_MS,
			projects: [
				{
					workspaceId: "project-a",
					crossProjectTaskSwitcherEntries: [
						entry(taskId, { taskDescriptionLastUpdatedAt: INITIAL_NOW_MS - 20 * DAY_MS }),
					],
				},
			],
		};
	}
	function reviewTaskIds(): string[] {
		return taskIdsIn(model, "review").map((key) => key.split(":")[1] ?? key);
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		vi.setSystemTime(INITIAL_NOW_MS);
		window.localStorage.clear();
		window.sessionStorage.clear();
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, "task_stage_grouping");
		window.sessionStorage.setItem(LocalStorageKey.ViewingSystemActivityWindow, "last_30_days");
		fetchExtendedActivityHorizonEntries.mockReset();
		fetchExtendedActivityHorizonEntries.mockResolvedValue({ activityHorizonMs: 30 * DAY_MS, projects: [] });
		projects = [project("project-a", [entry("fresh", { taskDescriptionLastUpdatedAt: INITIAL_NOW_MS - MINUTE_MS })])];
		isActive = true;
		renderCount = 0;
		root = createRoot(document.createElement("div"));
	});

	afterEach(() => {
		act(() => root.unmount());
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("停用挂载不 tick、不拉快照；启用时立即按当前时间重算并拉一次", async () => {
		await render(false);
		const inactiveRenderCount = renderCount;
		await advanceTime(10 * MINUTE_MS);
		expect(renderCount).toBe(inactiveRenderCount);
		expect(fetchExtendedActivityHorizonEntries).not.toHaveBeenCalled();
		await render(true);
		expect(model.nowMs).toBe(INITIAL_NOW_MS + 10 * MINUTE_MS);
		expect(fetchExtendedActivityHorizonEntries).toHaveBeenCalledTimes(1);
	});

	it("活动期间 30 秒 tick 并刷新快照；快照刷新后已删除的旧任务不复活", async () => {
		fetchExtendedActivityHorizonEntries.mockResolvedValueOnce(snapshotWith("old"));
		await render();
		expect(reviewTaskIds().sort()).toEqual(["fresh", "old"]);
		await advanceTime(30_000);
		expect(model.nowMs).toBe(INITIAL_NOW_MS + 30_000);
		expect(fetchExtendedActivityHorizonEntries).toHaveBeenCalledTimes(2);
		expect(reviewTaskIds()).toEqual(["fresh"]);
	});

	it("周期刷新失败保留上一份快照，不打回可重试状态", async () => {
		fetchExtendedActivityHorizonEntries.mockResolvedValueOnce(snapshotWith("old"));
		await render();
		fetchExtendedActivityHorizonEntries.mockRejectedValueOnce(new Error("周期刷新失败"));
		await advanceTime(30_000);
		expect(model.extendedActivityHorizonLoadState).toBe("loaded");
		expect(reviewTaskIds().sort()).toEqual(["fresh", "old"]);
	});

	it.each(["resolved", "rejected"] as const)("停用前在途的首次请求迟到（%s）不改模型", async (outcome) => {
		const pending = deferred();
		fetchExtendedActivityHorizonEntries.mockReturnValueOnce(pending.promise);
		await render();
		expect(model.extendedActivityHorizonLoadState).toBe("loading");
		await render(false);
		const inactiveRenderCount = renderCount;
		await act(async () => {
			if (outcome === "resolved") pending.resolve(snapshotWith("late"));
			else pending.reject(new Error("停用后才返回的失败"));
		});
		expect(renderCount).toBe(inactiveRenderCount);
		fetchExtendedActivityHorizonEntries.mockResolvedValueOnce(snapshotWith("current"));
		await render(true);
		expect(model.extendedActivityHorizonLoadState).toBe("loaded");
		expect(reviewTaskIds().sort()).toEqual(["current", "fresh"]);
	});

	it("停用前的周期请求在恢复后才返回，不能覆盖恢复时拉到的快照", async () => {
		fetchExtendedActivityHorizonEntries.mockResolvedValueOnce(snapshotWith("initial"));
		await render();
		const pendingPeriodic = deferred();
		fetchExtendedActivityHorizonEntries.mockReturnValueOnce(pendingPeriodic.promise);
		await advanceTime(30_000);
		expect(fetchExtendedActivityHorizonEntries).toHaveBeenCalledTimes(2);
		await render(false);
		await advanceTime(10 * MINUTE_MS);
		expect(fetchExtendedActivityHorizonEntries).toHaveBeenCalledTimes(2);
		fetchExtendedActivityHorizonEntries.mockResolvedValueOnce(snapshotWith("resumed"));
		await render(true);
		expect(fetchExtendedActivityHorizonEntries).toHaveBeenCalledTimes(3);
		await act(async () => pendingPeriodic.resolve(snapshotWith("stale-periodic")));
		expect(reviewTaskIds().sort()).toEqual(["fresh", "resumed"]);
	});

	it("切回 7 天不再拉快照，已拉到的旧任务随即退出取景", async () => {
		fetchExtendedActivityHorizonEntries.mockResolvedValueOnce(snapshotWith("old"));
		await render();
		expect(reviewTaskIds().sort()).toEqual(["fresh", "old"]);
		act(() => model.setActivityWindow("last_7_days"));
		expect(model.extendedActivityHorizonLoadState).toBe("not_requested");
		expect(reviewTaskIds()).toEqual(["fresh"]);
		await advanceTime(30_000);
		expect(fetchExtendedActivityHorizonEntries).toHaveBeenCalledTimes(1);
	});
});
