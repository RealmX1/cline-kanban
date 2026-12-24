import {
	buildCrossProjectTaskSwitcherEntryKey,
	CROSS_PROJECT_TASK_SWITCHER_DEFAULT_REMAINING_SECTION_ACTIVITY_HORIZON_MS,
	type CrossProjectTaskSwitcherEntryInProject,
	type CrossProjectTaskSwitcherRecentTaskStageFilter,
	isCrossProjectTaskSwitcherEntryCountedAsLiveRunning,
	isCrossProjectTaskSwitcherEntryPreparingAgentStartup,
	isTaskCardWithinCrossProjectTaskSwitcherActivityScope,
	partitionCrossProjectTaskSwitcherEntriesShownOnlyAsMovedOutToPeerInstance,
	resolveRunningTaskEntryQuietState,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { isSessionReadyForUserOrOrchestratorReview } from "@runtime-session-activity";
import {
	groupViewingSystemEntries,
	resolveViewingSystemActivityWindowHorizonMs,
	resolveViewingSystemEffectiveExcludedWorkspaceIds,
	selectViewingSystemEntriesWithinScopeAndActivityWindow,
	type ViewingSystemActivityWindow,
	type ViewingSystemGroupingMode,
	type ViewingSystemSection,
	type ViewingSystemSectionEntryGroup,
	type ViewingSystemSectionId,
	type ViewingSystemTimeOrderedSectionOrderingMode,
} from "@runtime-viewing-system-task-section-grouping";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { deriveLiveAgentTaskCount } from "@/components/top-bar-project-switcher/project-switcher-session-activity-counts";
import { VIEWING_SYSTEM_SECTION_PRESENTATION } from "@/data/viewing-system-section-presentation";
import { useRecentTaskWorktreeChangesFilter } from "@/hooks/use-recent-task-worktree-changes-filter";
import type { SameRepositoryMemberBoardReadStatus } from "@/hooks/use-same-repository-member-boards-read-from-runtime";
import type { SelectedBoardOrSingleProjectScope } from "@/hooks/use-selected-board-or-single-project-scope";
import { useTaskCreationSourceFilter } from "@/hooks/use-task-creation-source-filter";
import { type TopicMapModel, useTopicMap } from "@/hooks/use-topic-map";
import {
	useViewingSystemActivityWindow,
	useViewingSystemCreationFilter,
	useViewingSystemExcludedWorkspaceIds,
	useViewingSystemGroupingMode,
	useViewingSystemTimeOrderedSectionOrderingMode,
	type ViewingSystemCreationFilter,
} from "@/hooks/use-viewing-system-view-preferences";
import { fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon } from "@/runtime/cross-project-recently-active-task-switcher-query";
import type {
	RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse,
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeNotificationFeedEntry,
	RuntimeProjectSummary,
} from "@/runtime/types";
import {
	LocalStorageKey,
	readLocalStorageItem,
	removeLocalStorageItem,
	writeLocalStorageItem,
} from "@/storage/local-storage-store";
import {
	readCrossProjectTaskSwitcherPanelViewContinuity,
	writeCrossProjectTaskSwitcherPanelViewContinuity,
} from "@/stores/cross-project-task-switcher-panel-view-continuity-store";
import { buildDisplayNameByPeerKanbanInstanceId } from "@/utils/peer-task-claim-card-presentation";
import { useInterval } from "@/utils/react-use";
import {
	groupProjectsBySameRepositoryAcrossKanbanInstances,
	type SameRepositoryProjectGroup,
} from "@/utils/same-repository-projects-across-kanban-instances";

/**
 * 统一任务视图（Viewing System，docs/viewing-system-scope-grouping-and-activity-window.md）的唯一模型，由 App 持有，
 * 经宿主 context 下发给所有呈现面（首页横排、Focus View 竖排、手机竖排、过渡外壳）。
 *
 *   跨项目条目（唯一数据源）→ 范围过滤 → 项目 / 设备排除 → 时间窗取景 → 分组纯函数 → 通用分区渲染器
 *
 * 项目范围、分组模式、时间窗、排序、项目 / 设备筛选是互相独立的参数：这里不出现任何「某种范围 × 某种分组」的分支。
 */

// 区归属随时间漂移（Running 的 5 分钟窗、缓存倒计时到期、时间窗滑动），广播不会为此专门推送，故本地 tick 重算。
// 30 秒与卡片头部的 tick 同口径。时间窗不是 7 天时同一 tick 也重新拉取扩展快照：广播取景之外的旧任务
// 状态变化（阶段变化 / 删除）只能靠它收敛。
const VIEWING_SYSTEM_SECTION_REASSIGNMENT_TICK_MS = 30_000;

export type ViewingSystemExtendedActivityHorizonLoadState = "not_requested" | "loading" | "loaded" | "failed";

// 顺序锁的来源：键盘 Option 导航期间，以及指针停在列表里时。任一来源在场就冻结显示顺序。
export type ViewingSystemDisplayOrderLockReason = "keyboard_navigation" | "pointer_within_list";

export interface ViewingSystemProjectDeviceFilterOption {
	// 同一仓库在多台设备上的项目合成一个选项；memberProjects 是组内（且在范围内）的全部项目。
	groupKey: string;
	primaryProject: RuntimeProjectSummary;
	memberProjects: readonly RuntimeProjectSummary[];
	showsOwningDevices: boolean;
}

export interface ViewingSystemLiveRunningTaskSummary {
	totalCount: number;
	activeCount: number;
	quietCount: number;
	startingCount: number;
}

export function summarizeLiveRunningTasksInViewingSystemSections(
	sections: readonly ViewingSystemSection[],
	nowMs: number,
	legacyOnlyFallbackLiveCount = 0,
): ViewingSystemLiveRunningTaskSummary {
	let totalCount = legacyOnlyFallbackLiveCount;
	let quietCount = 0;
	let startingCount = 0;
	for (const section of sections) {
		if (section.membership !== "main_exclusive" || section.id === "peer_moved_out" || section.id === "shelved") {
			continue;
		}
		for (const { workspaceId, entry } of section.entries) {
			if (!isCrossProjectTaskSwitcherEntryCountedAsLiveRunning(entry, nowMs, workspaceId)) continue;
			totalCount += 1;
			if (isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry, workspaceId)) {
				startingCount += 1;
			} else if (resolveRunningTaskEntryQuietState(entry, nowMs).isQuiet) {
				quietCount += 1;
			}
		}
	}
	return {
		totalCount,
		activeCount: totalCount - quietCount - startingCount,
		quietCount,
		startingCount,
	};
}

export interface ViewingSystemModel {
	collapsedTopicEntries?: ReadonlySet<string>;
	topicMap?: TopicMapModel;
	selectedScope: SelectedBoardOrSingleProjectScope;
	// 范围内的项目（已排除不可用的）：所有项目 = 全部已登记项目；单项目 = 当前项目所在的同源组。
	scopeWorkspaceIds: readonly string[];
	// 范围内多于一个项目时，行上写项目名。
	showsProjectName: boolean;
	// 范围身份：选了哪种范围、单项目时是哪个同源组。成员变得不可用、或在同一组内换设备打开都不改变它；
	// 顺序锁与多选发起按它判断「换了范围」。
	scopeIdentity: string;
	groupingMode: ViewingSystemGroupingMode;
	setGroupingMode: (groupingMode: ViewingSystemGroupingMode) => void;
	creationFilter: ViewingSystemCreationFilter;
	setCreationFilter: (value: ViewingSystemCreationFilter) => void;
	filteredAwaitingUserTaskCount: number | null;
	creationFilterLoading: boolean;
	creationFilterDisconnected: boolean;
	creationFilterFailed: boolean;
	retryCreationFilter: () => void;
	activityWindow: ViewingSystemActivityWindow;
	setActivityWindow: (activityWindow: ViewingSystemActivityWindow) => void;
	timeOrderedSectionOrderingMode: ViewingSystemTimeOrderedSectionOrderingMode;
	setTimeOrderedSectionOrderingMode: (orderingMode: ViewingSystemTimeOrderedSectionOrderingMode) => void;
	// 项目 / 设备筛选：存的是排除集合，新项目、新设备默认可见；会把范围内成员全部藏起来时整体忽略。
	excludedWorkspaceIds: readonly string[];
	effectiveExcludedWorkspaceIds: ReadonlySet<string>;
	setExcludedWorkspaceIds: (workspaceIds: readonly string[]) => void;
	projectDeviceFilterOptions: readonly ViewingSystemProjectDeviceFilterOption[];
	// 数据源层合并后的全部条目（取景之前：广播 ∪ 扩展快照 ∪ 浏览器侧投影的远端整板）。
	entriesInProjects: readonly CrossProjectTaskSwitcherEntryInProject[];
	// 浏览器另读整板的远端成员的读取状态（筛选控件的设备 chip 旁显示「读取中」「读取失败，显示上一份」等）。
	memberBoardReadStatusByWorkspaceId: ReadonlyMap<string, SameRepositoryMemberBoardReadStatus>;
	sections: readonly ViewingSystemSection[];
	sectionsBeforeRecentWorktreeChangesFilter: readonly ViewingSystemSection[];
	// 当前生效范围（已应用项目/设备排除与跨实例去重）内的运行中统计，与分组模式正交。
	liveRunningTaskSummary: ViewingSystemLiveRunningTaskSummary;
	nowMs: number;
	unreadHandoffEntryKeys: ReadonlySet<string>;
	isSectionExpanded: (sectionId: ViewingSystemSectionId) => boolean;
	setSectionExpanded: (sectionId: ViewingSystemSectionId, expanded: boolean) => void;
	showsAllPinnedEntries: boolean;
	setShowsAllPinnedEntries: (showsAll: boolean) => void;
	beginDisplayOrderLock: (reason: ViewingSystemDisplayOrderLockReason) => void;
	endDisplayOrderLock: (reason: ViewingSystemDisplayOrderLockReason) => void;
	selectedRecentTaskStageFilters: readonly CrossProjectTaskSwitcherRecentTaskStageFilter[];
	setSelectedRecentTaskStageFilters: (filters: readonly CrossProjectTaskSwitcherRecentTaskStageFilter[]) => void;
	showsOnlyRecentTasksWithWorktreeChanges: boolean;
	setShowsOnlyRecentTasksWithWorktreeChanges: (showsOnly: boolean) => void;
	recentTaskWorktreeChangesFilterPendingCount: number;
	recentTaskWorktreeChangesFilterUnavailableCount: number;
	extendedActivityHorizonLoadState: ViewingSystemExtendedActivityHorizonLoadState;
	retryExtendedActivityHorizonFetch: () => void;
}

// 未读交接 = 本机通知中心里该 (workspaceId, taskId) 还有 visitedAt 为空的条目，或远端实例独立通道推送的未读交棒任务。
export function collectUnreadHandoffEntryKeysFromNotificationLog(
	notificationLogByWorkspaceId: Record<string, RuntimeNotificationFeedEntry[]>,
	peerUnreadHandoffTaskIdsByWorkspaceId?: Record<string, string[]>,
): Set<string> {
	const unreadHandoffEntryKeys = new Set<string>();
	for (const entries of Object.values(notificationLogByWorkspaceId)) {
		for (const entry of entries) {
			if (entry.visitedAt === null) {
				unreadHandoffEntryKeys.add(buildCrossProjectTaskSwitcherEntryKey(entry.workspaceId, entry.taskId));
			}
		}
	}
	if (peerUnreadHandoffTaskIdsByWorkspaceId) {
		for (const [workspaceId, taskIds] of Object.entries(peerUnreadHandoffTaskIdsByWorkspaceId)) {
			for (const taskId of taskIds) {
				unreadHandoffEntryKeys.add(buildCrossProjectTaskSwitcherEntryKey(workspaceId, taskId));
			}
		}
	}
	return unreadHandoffEntryKeys;
}

// 数据源：按 workspace 取最新、最全的条目。
// - 广播条目（新鲜）优先；扩展快照只补**广播取景范围之外**的旧任务。快照是拉取那一刻的状态，它里面落在广播取景
//   范围内、却不在广播里的条目说明已失效（取消置顶 / 已删除），不得按旧状态补回。取景判据与服务端投影共用 core 的
//   单一判据；broadcastActivityScopeEvaluatedAtMs 应不早于广播的计算时刻。
// - entriesOverridingProjectSummaryByWorkspaceId：浏览器持有整板的项目（远端当前项目、同源组里其他设备的成员）在浏览器
//   侧投影出的条目，整体取代目录里的同名条目（目录只是 10 秒一刷的远端快照）。
// 不可用的项目（路径没了 / 不是 git 仓库）不进视图：点进去也打不开。
export function collectViewingSystemEntriesInProjects(
	projects: readonly RuntimeProjectSummary[],
	entriesWithinExtendedActivityHorizon: RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse | null,
	broadcastActivityScopeEvaluatedAtMs: number,
	entriesOverridingProjectSummaryByWorkspaceId: ReadonlyMap<
		string,
		readonly RuntimeCrossProjectTaskSwitcherEntry[]
	> = new Map(),
): CrossProjectTaskSwitcherEntryInProject[] {
	const broadcastActivityHorizonStartAt =
		broadcastActivityScopeEvaluatedAtMs - CROSS_PROJECT_TASK_SWITCHER_DEFAULT_REMAINING_SECTION_ACTIVITY_HORIZON_MS;
	const entriesInProjects: CrossProjectTaskSwitcherEntryInProject[] = [];
	const seenEntryKeys = new Set<string>();
	const availableProjectNameByWorkspaceId = new Map<string, string>();
	for (const project of projects) {
		if (project.availability.status === "unavailable") {
			continue;
		}
		availableProjectNameByWorkspaceId.set(project.id, project.name);
		const entries =
			entriesOverridingProjectSummaryByWorkspaceId.get(project.id) ?? project.crossProjectTaskSwitcherEntries;
		for (const entry of entries) {
			seenEntryKeys.add(buildCrossProjectTaskSwitcherEntryKey(project.id, entry.taskId));
			entriesInProjects.push({ workspaceId: project.id, projectName: project.name, entry });
		}
	}
	for (const projectEntries of entriesWithinExtendedActivityHorizon?.projects ?? []) {
		const projectName = availableProjectNameByWorkspaceId.get(projectEntries.workspaceId);
		if (projectName === undefined) {
			continue;
		}
		for (const entry of projectEntries.crossProjectTaskSwitcherEntries) {
			const entryKey = buildCrossProjectTaskSwitcherEntryKey(projectEntries.workspaceId, entry.taskId);
			if (seenEntryKeys.has(entryKey)) {
				continue;
			}
			if (isTaskCardWithinCrossProjectTaskSwitcherActivityScope(entry, broadcastActivityHorizonStartAt)) {
				continue;
			}
			seenEntryKeys.add(entryKey);
			entriesInProjects.push({ workspaceId: projectEntries.workspaceId, projectName, entry });
		}
	}
	return entriesInProjects;
}

/**
 * 范围内的项目：所有项目 = 全部可用项目；单项目 = 当前项目所在的同源组（同一仓库在各设备上的项目）。
 * 当前项目不在列表里（刚删除、还没加载）时单项目范围为空。
 */
export function resolveViewingSystemScopeProjectGroups(
	projects: readonly RuntimeProjectSummary[],
	selectedScope: SelectedBoardOrSingleProjectScope,
	currentProjectId: string | null,
): SameRepositoryProjectGroup<RuntimeProjectSummary>[] {
	const availableProjects = projects
		.filter((project) => project.availability.status !== "unavailable")
		.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
	const groups = groupProjectsBySameRepositoryAcrossKanbanInstances(availableProjects, {
		preferredPrimaryProjectId: currentProjectId,
	});
	if (selectedScope === "board_scope_all_projects") {
		// 分组后按显示名重排：同一仓库在各设备上的目录名可能不同，选项位置跟着显示出来的名字走。
		return groups.sort((left, right) => left.primaryMember.name.localeCompare(right.primaryMember.name));
	}
	return groups.filter((group) => group.members.some((member) => member.id === currentProjectId));
}

// 单项目范围的身份：当前项目所在同源组的分组键。可见范围（剔除不可用项目后分组）已把它并进同源组时用它；可见
// 成员只剩它自己时，再看不剔除不可用项目的分组——同源组里另一台设备掉线，可见分组键会从 repository:… 变成
// project:…，不能当成换了范围（清空多选、作废顺序锁）。反过来，同设备上另有一个失效的同仓库克隆时，不剔除的
// 分组不并组、可见分组却并了，所以优先看可见分组，两边才在同一组内换设备时保持一致。
function resolveSingleProjectScopeIdentityGroupKey(
	projects: readonly RuntimeProjectSummary[],
	visibleScopeProjectGroup: SameRepositoryProjectGroup<RuntimeProjectSummary> | undefined,
	currentProjectId: string | null,
): string {
	if (!currentProjectId) return "";
	if (visibleScopeProjectGroup && visibleScopeProjectGroup.members.length > 1)
		return visibleScopeProjectGroup.groupKey;
	const registeredGroup = groupProjectsBySameRepositoryAcrossKanbanInstances(projects, {
		preferredPrimaryProjectId: currentProjectId,
	}).find((group) => group.members.some((member) => member.id === currentProjectId));
	if (registeredGroup && registeredGroup.members.length > 1) return registeredGroup.groupKey;
	return visibleScopeProjectGroup?.groupKey ?? registeredGroup?.groupKey ?? "";
}

interface ViewingSystemDisplayOrderLock {
	configurationKey: string;
	entryKeysInDisplayOrderBySectionId: Partial<Record<ViewingSystemSectionId, readonly string[]>>;
	entryGroupIdsInDisplayOrderBySectionId?: Partial<Record<ViewingSystemSectionId, readonly string[]>>;
	entryGroupIdByEntryKey?: Readonly<Record<string, string>>;
	entryGroupPresentationById?: Readonly<Record<string, ViewingSystemSectionEntryGroup>>;
}

// 时间排序分区与 Pinned 的 Initiative / revisit 动态排序都受顺序锁约束。
const TIME_ORDERED_SECTION_IDS: ReadonlySet<ViewingSystemSectionId> = new Set([
	"pinned",
	"topics",
	"remaining",
	"backlog",
	"in_progress",
	"review",
	"validation",
	"trash",
]);

function lockKey(sectionId: ViewingSystemSectionId, row: CrossProjectTaskSwitcherEntryInProject) {
	const key = buildCrossProjectTaskSwitcherEntryKey(row.workspaceId, row.entry.taskId);
	return sectionId === "topics" ? `topics/${key}` : key;
}
function entryKeysOf(section: ViewingSystemSection): string[] {
	return section.entries.map(({ workspaceId, entry }) =>
		buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId),
	);
}

export function applyViewingSystemDisplayOrderLock(
	sections: readonly ViewingSystemSection[],
	lock: ViewingSystemDisplayOrderLock | null,
	configurationKey: string,
): readonly ViewingSystemSection[] {
	if (!lock || lock.configurationKey !== configurationKey) return sections;
	return sections.map((section) => {
		const lockedKeys = lock.entryKeysInDisplayOrderBySectionId[section.id];
		if (!lockedKeys) return section;
		const rankByEntryKey = new Map(lockedKeys.map((key, index) => [key, index]));
		const rank = ({ workspaceId, entry }: CrossProjectTaskSwitcherEntryInProject) =>
			rankByEntryKey.get(buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId)) ?? rankByEntryKey.size;
		// 稳定排序：锁之后才出现的条目都排在末尾，彼此保持实时顺序。
		const entries = [...section.entries].sort((left, right) => rank(left) - rank(right));
		if (!section.entryGroups) return { ...section, entries };
		const currentGroupsById = new Map(section.entryGroups.map((group) => [group.id, group]));
		const lockedGroupIds = lock.entryGroupIdsInDisplayOrderBySectionId?.[section.id] ?? [];
		const lockedGroups = lockedGroupIds.flatMap((groupId) => {
			const group = currentGroupsById.get(groupId) ?? lock.entryGroupPresentationById?.[groupId];
			if (!group) return [];
			const groupEntries = entries.filter(
				(entryInProject) => lock.entryGroupIdByEntryKey?.[lockKey(section.id, entryInProject)] === groupId,
			);
			return groupEntries.length > 0
				? [
						{
							...group,
							entries: groupEntries,
							dueEntryCount: groupEntries.filter((entry) => entry.taskPinboardPinRevisitState?.isDue).length,
						},
					]
				: [];
		});
		const newEntries = entries.filter((entryInProject) => {
			const key = lockKey(section.id, entryInProject);
			return lock.entryGroupIdByEntryKey?.[key] === undefined;
		});
		const entryGroups = [
			...lockedGroups,
			...(newEntries.length > 0
				? [
						{
							id: "new_during_display_order_lock",
							title: "New during lock",
							initiative: null,
							entries: newEntries,
							dueEntryCount: newEntries.filter((entry) => entry.taskPinboardPinRevisitState?.isDue).length,
						},
					]
				: []),
		];
		return { ...section, entries: entryGroups.flatMap((group) => group.entries), entryGroups };
	});
}

// 分区展开态的显式覆盖（按分区 ID）。旧的 Pinned 折叠 / Running 展开 / Shelved 展开三个键只迁移一次。
function readInitialSectionExpandedOverrides(): Partial<Record<ViewingSystemSectionId, boolean>> {
	const stored = readLocalStorageItem(LocalStorageKey.ViewingSystemSectionExpandedOverrides);
	if (stored !== null) {
		try {
			const parsed: unknown = JSON.parse(stored);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return Object.fromEntries(
					Object.entries(parsed).filter(
						([sectionId, expanded]) =>
							sectionId in VIEWING_SYSTEM_SECTION_PRESENTATION && typeof expanded === "boolean",
					),
				) as Partial<Record<ViewingSystemSectionId, boolean>>;
			}
		} catch {
			// 坏值按没有覆盖处理。
		}
		return {};
	}
	const migratedOverrides: Partial<Record<ViewingSystemSectionId, boolean>> = {};
	const legacyPinnedCollapsed = readLocalStorageItem(LocalStorageKey.CrossProjectTaskSwitcherPinnedSectionCollapsed);
	if (legacyPinnedCollapsed !== null) migratedOverrides.pinned = legacyPinnedCollapsed !== "true";
	const legacyRunningExpanded = readLocalStorageItem(LocalStorageKey.CrossProjectTaskSwitcherRunningSectionExpanded);
	if (legacyRunningExpanded !== null) migratedOverrides.running = legacyRunningExpanded === "true";
	const legacyShelvedExpanded = readLocalStorageItem(LocalStorageKey.CrossProjectTaskSwitcherShelvedSectionExpanded);
	if (legacyShelvedExpanded !== null) migratedOverrides.shelved = legacyShelvedExpanded === "true";
	writeLocalStorageItem(LocalStorageKey.ViewingSystemSectionExpandedOverrides, JSON.stringify(migratedOverrides));
	removeLocalStorageItem(LocalStorageKey.CrossProjectTaskSwitcherPinnedSectionCollapsed);
	removeLocalStorageItem(LocalStorageKey.CrossProjectTaskSwitcherRunningSectionExpanded);
	removeLocalStorageItem(LocalStorageKey.CrossProjectTaskSwitcherShelvedSectionExpanded);
	return migratedOverrides;
}

function useViewingSystemSectionExpansion(): Pick<ViewingSystemModel, "isSectionExpanded" | "setSectionExpanded"> {
	const [sectionExpandedOverrides, setSectionExpandedOverrides] = useState(readInitialSectionExpandedOverrides);
	const isSectionExpanded = useCallback(
		(sectionId: ViewingSystemSectionId) =>
			sectionExpandedOverrides[sectionId] ?? VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId].defaultExpanded,
		[sectionExpandedOverrides],
	);
	const setSectionExpanded = useCallback((sectionId: ViewingSystemSectionId, expanded: boolean) => {
		setSectionExpandedOverrides((previous) => {
			if (previous[sectionId] === expanded) return previous;
			const next = { ...previous, [sectionId]: expanded };
			writeLocalStorageItem(LocalStorageKey.ViewingSystemSectionExpandedOverrides, JSON.stringify(next));
			return next;
		});
	}, []);
	return { isSectionExpanded, setSectionExpanded };
}

const EMPTY_MEMBER_BOARD_READ_STATUS_BY_WORKSPACE_ID: ReadonlyMap<string, SameRepositoryMemberBoardReadStatus> =
	new Map();

export function useViewingSystemModel({
	isActive,
	selectedScope,
	projects,
	notificationLogByWorkspaceId,
	peerUnreadHandoffTaskIdsByWorkspaceId,
	currentProjectId,
	localPersistentKanbanInstanceId = null,
	entriesOverridingProjectSummaryByWorkspaceId,
	memberBoardReadStatusByWorkspaceId = EMPTY_MEMBER_BOARD_READ_STATUS_BY_WORKSPACE_ID,
}: {
	// 已连接 runtime 时才 tick 与拉取扩展快照。
	isActive: boolean;
	selectedScope: SelectedBoardOrSingleProjectScope;
	projects: readonly RuntimeProjectSummary[];
	notificationLogByWorkspaceId: Record<string, RuntimeNotificationFeedEntry[]>;
	peerUnreadHandoffTaskIdsByWorkspaceId?: Record<string, string[]>;
	currentProjectId: string | null;
	// 本机的持久实例 ID（还没读到时为 null）：认出来源就是本机项目的跨实例认领接续关系。
	localPersistentKanbanInstanceId?: string | null;
	entriesOverridingProjectSummaryByWorkspaceId?: ReadonlyMap<string, readonly RuntimeCrossProjectTaskSwitcherEntry[]>;
	memberBoardReadStatusByWorkspaceId?: ReadonlyMap<string, SameRepositoryMemberBoardReadStatus>;
}): ViewingSystemModel {
	const { groupingMode, setGroupingMode } = useViewingSystemGroupingMode(selectedScope);
	const topicMap = useTopicMap(isActive && groupingMode === "topic_grouping");
	const [creationFilter, setCreationFilter] = useViewingSystemCreationFilter();
	const { activityWindow, setActivityWindow } = useViewingSystemActivityWindow();
	const { timeOrderedSectionOrderingMode, setTimeOrderedSectionOrderingMode } =
		useViewingSystemTimeOrderedSectionOrderingMode();
	const { excludedWorkspaceIds, setExcludedWorkspaceIds } = useViewingSystemExcludedWorkspaceIds();
	const { isSectionExpanded, setSectionExpanded } = useViewingSystemSectionExpansion();
	const [nowMs, setNowMs] = useState(() => Date.now());
	const [showsAllPinnedEntries, setShowsAllPinnedEntriesState] = useState(
		() => readCrossProjectTaskSwitcherPanelViewContinuity().showsAllPinnedEntries,
	);
	const setShowsAllPinnedEntries = useCallback((showsAll: boolean) => {
		writeCrossProjectTaskSwitcherPanelViewContinuity({ showsAllPinnedEntries: showsAll });
		setShowsAllPinnedEntriesState(showsAll);
	}, []);
	const [selectedRecentTaskStageFilters, setSelectedRecentTaskStageFilters] = useState<
		readonly CrossProjectTaskSwitcherRecentTaskStageFilter[]
	>(["in_progress_and_review"]);
	const [showsOnlyRecentTasksWithWorktreeChanges, setShowsOnlyRecentTasksWithWorktreeChanges] = useState(false);

	const scopeProjectGroups = useMemo(
		() => resolveViewingSystemScopeProjectGroups(projects, selectedScope, currentProjectId),
		[projects, selectedScope, currentProjectId],
	);
	const scopeWorkspaceIds = useMemo(
		() => scopeProjectGroups.flatMap((group) => group.members.map((member) => member.id)),
		[scopeProjectGroups],
	);
	const projectDeviceFilterOptions = useMemo(
		() =>
			scopeProjectGroups.map(
				(group): ViewingSystemProjectDeviceFilterOption => ({
					groupKey: group.groupKey,
					primaryProject: group.primaryMember,
					memberProjects: group.members,
					showsOwningDevices:
						group.spansMultipleKanbanInstances || group.members.some((member) => member.owningPeerKanbanInstance),
				}),
			),
		[scopeProjectGroups],
	);
	const effectiveExcludedWorkspaceIds = useMemo(
		() => resolveViewingSystemEffectiveExcludedWorkspaceIds(scopeWorkspaceIds, excludedWorkspaceIds),
		[scopeWorkspaceIds, excludedWorkspaceIds],
	);

	// 扩展快照按需拉取范围内的本机项目和已授权远端项目。
	// 键 = (时间窗, 本机范围成员)；切换后立即重拉，旧响应作废。
	const localScopeWorkspaceIds = useMemo(() => {
		const localWorkspaceIdSet = new Set(
			projects.filter((project) => !project.owningPeerKanbanInstance).map((project) => project.id),
		);
		return scopeWorkspaceIds.filter((workspaceId) => localWorkspaceIdSet.has(workspaceId));
	}, [projects, scopeWorkspaceIds]);
	const remoteScopeWorkspaceIds = useMemo(
		() =>
			scopeWorkspaceIds.filter(
				(id) =>
					id.includes("~") &&
					projects.some((p) => p.id === id && p.owningPeerKanbanInstance?.reachabilityStatus === "reachable"),
			),
		[scopeWorkspaceIds, projects],
	);
	const extendedActivityHorizonRequestKey =
		activityWindow === "last_7_days" ||
		(selectedScope !== "board_scope_all_projects" &&
			localScopeWorkspaceIds.length === 0 &&
			remoteScopeWorkspaceIds.length === 0)
			? null
			: JSON.stringify([
					activityWindow,
					selectedScope === "board_scope_all_projects" ? null : localScopeWorkspaceIds,
					remoteScopeWorkspaceIds,
				]);
	const [entriesWithinExtendedActivityHorizon, setEntriesWithinExtendedActivityHorizon] = useState<{
		requestKey: string;
		response: RuntimeCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizonResponse;
	} | null>(null);
	const [extendedActivityHorizonFetchState, setExtendedActivityHorizonFetchState] = useState<{
		requestKey: string;
		state: "loading" | "failed";
	} | null>(null);
	const latestExtendedActivityHorizonFetchSequenceNumberRef = useRef(0);
	const fetchEntriesWithinExtendedActivityHorizon = useCallback(
		(fetchTrigger: "request_key_changed_or_retry" | "periodic_refresh") => {
			if (!isActive || extendedActivityHorizonRequestKey === null) return;
			const requestKey = extendedActivityHorizonRequestKey;
			latestExtendedActivityHorizonFetchSequenceNumberRef.current += 1;
			const fetchSequenceNumber = latestExtendedActivityHorizonFetchSequenceNumberRef.current;
			if (fetchTrigger === "request_key_changed_or_retry") {
				setExtendedActivityHorizonFetchState({ requestKey, state: "loading" });
			}
			void fetchCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon(currentProjectId, {
				activityHorizon: activityWindow === "all_time" ? "all_time" : "last_30_days",
				workspaceIds: selectedScope === "board_scope_all_projects" ? undefined : [...localScopeWorkspaceIds],
				omitsEntriesWithinBroadcastActivityScope: true,
				...(remoteScopeWorkspaceIds.length ? { remoteWorkspaceIds: remoteScopeWorkspaceIds } : {}),
			})
				.then((response) => {
					if (fetchSequenceNumber !== latestExtendedActivityHorizonFetchSequenceNumberRef.current) return;
					setEntriesWithinExtendedActivityHorizon({ requestKey, response });
					setExtendedActivityHorizonFetchState(response.incomplete ? { requestKey, state: "failed" } : null);
				})
				.catch(() => {
					if (fetchSequenceNumber !== latestExtendedActivityHorizonFetchSequenceNumberRef.current) return;
					// 定期刷新失败保留上一份快照、下个 tick 重试，不把已加载的视图打回「Retry」。
					if (fetchTrigger === "request_key_changed_or_retry") {
						setExtendedActivityHorizonFetchState({ requestKey, state: "failed" });
					}
				});
		},
		[
			activityWindow,
			currentProjectId,
			extendedActivityHorizonRequestKey,
			isActive,
			localScopeWorkspaceIds,
			remoteScopeWorkspaceIds,
			selectedScope,
		],
	);
	const latestFetchEntriesWithinExtendedActivityHorizonRef = useRef(fetchEntriesWithinExtendedActivityHorizon);
	latestFetchEntriesWithinExtendedActivityHorizonRef.current = fetchEntriesWithinExtendedActivityHorizon;
	useEffect(() => {
		if (!isActive) return;
		// 恢复活动时立即纠正时间，并按当前键重新拉取（停用期间旧快照可能失效）。
		setNowMs(Date.now());
		latestFetchEntriesWithinExtendedActivityHorizonRef.current("request_key_changed_or_retry");
		return () => {
			// 停用、换键或卸载都作废在途请求，迟到结果不能改模型。
			latestExtendedActivityHorizonFetchSequenceNumberRef.current += 1;
		};
	}, [isActive, extendedActivityHorizonRequestKey]);
	useInterval(
		() => {
			setNowMs(Date.now());
			fetchEntriesWithinExtendedActivityHorizon("periodic_refresh");
		},
		isActive ? VIEWING_SYSTEM_SECTION_REASSIGNMENT_TICK_MS : null,
	);
	const retryExtendedActivityHorizonFetch = useCallback(() => {
		fetchEntriesWithinExtendedActivityHorizon("request_key_changed_or_retry");
	}, [fetchEntriesWithinExtendedActivityHorizon]);
	const currentEntriesWithinExtendedActivityHorizon =
		entriesWithinExtendedActivityHorizon?.requestKey === extendedActivityHorizonRequestKey
			? entriesWithinExtendedActivityHorizon.response
			: null;
	const extendedActivityHorizonLoadState: ViewingSystemExtendedActivityHorizonLoadState =
		extendedActivityHorizonRequestKey === null
			? "not_requested"
			: extendedActivityHorizonFetchState?.requestKey === extendedActivityHorizonRequestKey
				? extendedActivityHorizonFetchState.state
				: currentEntriesWithinExtendedActivityHorizon
					? "loaded"
					: "loading";

	const unreadHandoffEntryKeys = useMemo(
		() =>
			collectUnreadHandoffEntryKeysFromNotificationLog(
				notificationLogByWorkspaceId,
				peerUnreadHandoffTaskIdsByWorkspaceId,
			),
		[notificationLogByWorkspaceId, peerUnreadHandoffTaskIdsByWorkspaceId],
	);
	// 广播取景范围按合并这一刻判（而非 tick 的 nowMs）：tick 最多落后 30 秒，比它新的广播已把刚滑出 7 天窗的
	// 任务剔掉，按 tick 判会把它们误当「范围内失效」藏起来。广播与快照每次更新都会重算这里。
	const entriesInProjects = useMemo(
		() =>
			collectViewingSystemEntriesInProjects(
				projects,
				currentEntriesWithinExtendedActivityHorizon,
				Date.now(),
				entriesOverridingProjectSummaryByWorkspaceId,
			),
		[projects, currentEntriesWithinExtendedActivityHorizon, entriesOverridingProjectSummaryByWorkspaceId],
	);
	const displayNameByPeerKanbanInstanceId = useMemo(
		() => buildDisplayNameByPeerKanbanInstanceId(projects),
		[projects],
	);
	const activityHorizonMs = resolveViewingSystemActivityWindowHorizonMs(activityWindow);
	const candidates = useMemo(
		() =>
			selectViewingSystemEntriesWithinScopeAndActivityWindow({
				entriesInProjects,
				scopeWorkspaceIds,
				excludedWorkspaceIds,
				activityHorizonStartAt: activityHorizonMs === null ? null : nowMs - activityHorizonMs,
			}),
		[entriesInProjects, scopeWorkspaceIds, excludedWorkspaceIds, activityHorizonMs, nowMs],
	);
	const {
		filtered,
		loading: creationFilterLoading,
		disconnected: creationFilterDisconnected,
		failed: creationFilterFailed,
		retry: retryCreationFilter,
	} = useTaskCreationSourceFilter(candidates, creationFilter, isActive, projects);
	// 首页摘要不随分组或 Recent 局部筛选变化。与服务端项目计数一致，将已交还用户的 in_progress 计入待审。
	const filteredAwaitingUserTaskCount = useMemo(() => {
		if (creationFilter === "all") return null;
		const { otherEntries } = partitionCrossProjectTaskSwitcherEntriesShownOnlyAsMovedOutToPeerInstance(filtered, {
			localPersistentKanbanInstanceId,
			displayNameByPeerKanbanInstanceId,
			peerClaimSuccessorEvidenceEntriesInProjects: entriesInProjects,
		});
		return otherEntries.filter(
			({ entry }) =>
				!entry.taskShelvingState?.isShelved &&
				(entry.columnId === "review" ||
					(entry.columnId === "in_progress" && isSessionReadyForUserOrOrchestratorReview(entry))),
		).length;
	}, [
		creationFilter,
		filtered,
		entriesInProjects,
		localPersistentKanbanInstanceId,
		displayNameByPeerKanbanInstanceId,
	]);
	const sectionsBeforeRecentWorktreeChangesFilter = useMemo(
		() =>
			groupViewingSystemEntries({
				topicForEntry: topicMap.topicForEntry,
				groupingMode,
				entriesInProjects: filtered,
				// 接续卡可能被范围、筛选或时间窗排除：认出已被取代的来源卡要看取景前的全部条目。
				peerClaimSuccessorEvidenceEntriesInProjects: entriesInProjects,
				nowMs,
				activityHorizonMs,
				timeOrderedSectionOrderingMode,
				selectedRecentTaskStageFilters,
				localPersistentKanbanInstanceId,
				displayNameByPeerKanbanInstanceId,
			}),
		[
			activityHorizonMs,
			displayNameByPeerKanbanInstanceId,
			entriesInProjects,
			topicMap.topicForEntry,
			filtered,
			groupingMode,
			localPersistentKanbanInstanceId,
			nowMs,
			selectedRecentTaskStageFilters,
			timeOrderedSectionOrderingMode,
		],
	);
	const recentSectionEntriesBeforeWorktreeChangesFilter = useMemo(
		() => sectionsBeforeRecentWorktreeChangesFilter.find((section) => section.id === "remaining")?.entries ?? [],
		[sectionsBeforeRecentWorktreeChangesFilter],
	);
	const recentTaskWorktreeChangesFilter = useRecentTaskWorktreeChangesFilter({
		entries: recentSectionEntriesBeforeWorktreeChangesFilter,
		currentProjectId,
		isEnabled: showsOnlyRecentTasksWithWorktreeChanges,
	});
	const liveSections = useMemo(
		() =>
			showsOnlyRecentTasksWithWorktreeChanges
				? sectionsBeforeRecentWorktreeChangesFilter.map((section) =>
						section.id === "remaining"
							? {
									...section,
									entries: section.entries.filter(({ workspaceId, entry }) =>
										recentTaskWorktreeChangesFilter.matchingEntryKeys.has(
											buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId),
										),
									),
								}
							: section,
					)
				: sectionsBeforeRecentWorktreeChangesFilter,
		[
			sectionsBeforeRecentWorktreeChangesFilter,
			showsOnlyRecentTasksWithWorktreeChanges,
			recentTaskWorktreeChangesFilter,
		],
	);

	// 显示顺序锁：Option 导航与指针停在列表里时冻结按时间排序分区的顺序（新条目追加末尾、失效的立即移除）。
	// 视图参数一变（分组、排序、筛选、时间窗、范围）锁就作废，按新参数实时排序。范围只认「选了哪种范围、单项目时是
	// 哪个同源组」：成员变得不可用只是剔除它的行（与删除同一处理），在同一组内换设备打开也不算换范围。
	const scopeIdentity = useMemo(
		() =>
			selectedScope === "board_scope_all_projects"
				? selectedScope
				: `${selectedScope}:${resolveSingleProjectScopeIdentityGroupKey(projects, scopeProjectGroups[0], currentProjectId)}`,
		[currentProjectId, projects, scopeProjectGroups, selectedScope],
	);
	const displayOrderConfigurationKey = JSON.stringify([
		groupingMode,
		timeOrderedSectionOrderingMode,
		activityWindow,
		creationFilter,
		scopeIdentity,
		excludedWorkspaceIds,
		selectedRecentTaskStageFilters,
		showsOnlyRecentTasksWithWorktreeChanges,
	]);
	const [displayOrderLock, setDisplayOrderLock] = useState<ViewingSystemDisplayOrderLock | null>(null);
	const activeDisplayOrderLockReasonsRef = useRef(new Set<ViewingSystemDisplayOrderLockReason>());
	const lockedSections = useMemo(
		() => applyViewingSystemDisplayOrderLock(liveSections, displayOrderLock, displayOrderConfigurationKey),
		[liveSections, displayOrderLock, displayOrderConfigurationKey],
	);
	const sections = lockedSections;
	const collapsedTopicEntries = useMemo(() => {
		const keys = new Set<string>();
		for (const group of sections.find((s) => s.id === "topics")?.entryGroups ?? [])
			if (topicMap.collapsed.has(group.id)) {
				for (const row of group.entries)
					keys.add(buildCrossProjectTaskSwitcherEntryKey(row.workspaceId, row.entry.taskId));
			}
		return keys;
	}, [sections, topicMap.collapsed]);
	const latestSectionsRef = useRef(lockedSections);
	latestSectionsRef.current = lockedSections;
	const captureDisplayOrderLock = useCallback(
		(): ViewingSystemDisplayOrderLock => ({
			configurationKey: displayOrderConfigurationKey,
			entryKeysInDisplayOrderBySectionId: Object.fromEntries(
				latestSectionsRef.current
					.filter((section) => TIME_ORDERED_SECTION_IDS.has(section.id))
					.map((section) => [section.id, entryKeysOf(section)]),
			),
			entryGroupIdsInDisplayOrderBySectionId: Object.fromEntries(
				latestSectionsRef.current
					.filter((section) => section.entryGroups)
					.map((section) => [section.id, section.entryGroups?.map((group) => group.id) ?? []]),
			),
			entryGroupIdByEntryKey: Object.fromEntries(
				latestSectionsRef.current.flatMap((section) =>
					(section.entryGroups ?? []).flatMap((group) =>
						group.entries.map((entryInProject) => [lockKey(section.id, entryInProject), group.id]),
					),
				),
			),
			entryGroupPresentationById: Object.fromEntries(
				latestSectionsRef.current.flatMap((section) =>
					(section.entryGroups ?? []).map((group) => [group.id, { ...group, entries: [] }]),
				),
			),
		}),
		[displayOrderConfigurationKey],
	);
	const beginDisplayOrderLock = useCallback(
		(reason: ViewingSystemDisplayOrderLockReason) => {
			activeDisplayOrderLockReasonsRef.current.add(reason);
			setDisplayOrderLock((previous) =>
				previous?.configurationKey === displayOrderConfigurationKey ? previous : captureDisplayOrderLock(),
			);
		},
		[captureDisplayOrderLock, displayOrderConfigurationKey],
	);
	const endDisplayOrderLock = useCallback((reason: ViewingSystemDisplayOrderLockReason) => {
		activeDisplayOrderLockReasonsRef.current.delete(reason);
		if (activeDisplayOrderLockReasonsRef.current.size === 0) setDisplayOrderLock(null);
	}, []);
	// 失焦或页面隐藏时解除全部锁：指针离开窗口时可能收不到 pointerleave，松开 Option 时也可能不在本页。
	useEffect(() => {
		const releaseAllDisplayOrderLocks = () => {
			activeDisplayOrderLockReasonsRef.current.clear();
			setDisplayOrderLock(null);
		};
		const releaseWhenHidden = () => {
			if (document.visibilityState === "hidden") releaseAllDisplayOrderLocks();
		};
		window.addEventListener("blur", releaseAllDisplayOrderLocks);
		document.addEventListener("visibilitychange", releaseWhenHidden);
		return () => {
			window.removeEventListener("blur", releaseAllDisplayOrderLocks);
			document.removeEventListener("visibilitychange", releaseWhenHidden);
		};
	}, []);
	useLayoutEffect(() => {
		if (!displayOrderLock) return;
		if (displayOrderLock.configurationKey !== displayOrderConfigurationKey) {
			// 参数变了：锁内来源仍在场就按新参数重新捕获，否则解除。
			setDisplayOrderLock(activeDisplayOrderLockReasonsRef.current.size > 0 ? captureDisplayOrderLock() : null);
			return;
		}
		// 新条目追加后也获得固定位置；删除、移组和不可用项目仍立即采用实时投影。
		let hasAdditionalKeys = false;
		const nextEntryKeysBySectionId: Partial<Record<ViewingSystemSectionId, readonly string[]>> = {};
		for (const section of sections) {
			const lockedKeys = displayOrderLock.entryKeysInDisplayOrderBySectionId[section.id];
			if (!lockedKeys) continue;
			const knownKeys = new Set(lockedKeys);
			const additionalKeys = entryKeysOf(section).filter((key) => !knownKeys.has(key));
			if (additionalKeys.length > 0) hasAdditionalKeys = true;
			nextEntryKeysBySectionId[section.id] =
				additionalKeys.length > 0 ? [...lockedKeys, ...additionalKeys] : lockedKeys;
		}
		if (hasAdditionalKeys) {
			setDisplayOrderLock({ ...displayOrderLock, entryKeysInDisplayOrderBySectionId: nextEntryKeysBySectionId });
		}
	}, [captureDisplayOrderLock, displayOrderLock, displayOrderConfigurationKey, sections]);

	const legacyOnlyFallbackLiveCount = useMemo(() => {
		if (creationFilter !== "all") return 0;
		const scopeWorkspaceIdSet = new Set(scopeWorkspaceIds);
		let count = 0;
		for (const project of projects) {
			if (!scopeWorkspaceIdSet.has(project.id) || effectiveExcludedWorkspaceIds.has(project.id)) continue;
			// 已有完整看板覆盖条目时，分区已直接使用最新条目，不再叠算可能过时的目录 inProgressTaskDetails。
			if (entriesOverridingProjectSummaryByWorkspaceId?.has(project.id)) continue;
			if (project.crossProjectTaskSwitcherEntries.length === 0 && project.inProgressTaskDetails.length > 0) {
				count += deriveLiveAgentTaskCount(project, nowMs);
			}
		}
		return count;
	}, [
		creationFilter,
		effectiveExcludedWorkspaceIds,
		entriesOverridingProjectSummaryByWorkspaceId,
		nowMs,
		projects,
		scopeWorkspaceIds,
	]);

	const liveRunningTaskSummary = useMemo(
		() =>
			summarizeLiveRunningTasksInViewingSystemSections(
				sectionsBeforeRecentWorktreeChangesFilter,
				nowMs,
				legacyOnlyFallbackLiveCount,
			),
		[legacyOnlyFallbackLiveCount, sectionsBeforeRecentWorktreeChangesFilter, nowMs],
	);

	return {
		selectedScope,
		scopeWorkspaceIds,
		collapsedTopicEntries,
		topicMap: groupingMode === "topic_grouping" ? topicMap : undefined,
		showsProjectName: scopeWorkspaceIds.length > 1,
		scopeIdentity,
		entriesInProjects,
		groupingMode,
		setGroupingMode,
		creationFilter,
		setCreationFilter,
		filteredAwaitingUserTaskCount,
		creationFilterLoading,
		creationFilterDisconnected,
		creationFilterFailed,
		retryCreationFilter,
		activityWindow,
		setActivityWindow,
		timeOrderedSectionOrderingMode,
		setTimeOrderedSectionOrderingMode,
		excludedWorkspaceIds,
		effectiveExcludedWorkspaceIds,
		setExcludedWorkspaceIds,
		projectDeviceFilterOptions,
		memberBoardReadStatusByWorkspaceId,
		sections,
		sectionsBeforeRecentWorktreeChangesFilter,
		liveRunningTaskSummary,
		nowMs,
		unreadHandoffEntryKeys,
		isSectionExpanded,
		setSectionExpanded,
		showsAllPinnedEntries,
		setShowsAllPinnedEntries,
		beginDisplayOrderLock,
		endDisplayOrderLock,
		selectedRecentTaskStageFilters,
		setSelectedRecentTaskStageFilters,
		showsOnlyRecentTasksWithWorktreeChanges,
		setShowsOnlyRecentTasksWithWorktreeChanges,
		recentTaskWorktreeChangesFilterPendingCount: recentTaskWorktreeChangesFilter.pendingCount,
		recentTaskWorktreeChangesFilterUnavailableCount: recentTaskWorktreeChangesFilter.unavailableCount,
		extendedActivityHorizonLoadState,
		retryExtendedActivityHorizonFetch,
	};
}
