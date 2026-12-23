import type { CrossProjectTaskSwitcherEntryInProject } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import {
	groupViewingSystemEntries,
	type ViewingSystemGroupingMode,
	type ViewingSystemSection,
	type ViewingSystemSectionId,
} from "@runtime-viewing-system-task-section-grouping";

import { VIEWING_SYSTEM_SECTION_PRESENTATION } from "@/data/viewing-system-section-presentation";
import {
	summarizeLiveRunningTasksInViewingSystemSections,
	type ViewingSystemModel,
} from "@/hooks/use-viewing-system-model";

// 测试用的统一任务视图模型：分区由 core 的分组纯函数从给定条目算出（与运行时同一口径），其余状态取默认值，
// 回调都是空操作。需要断言回调时用 overrides 注入 vi.fn()。
export function createViewingSystemModelForTests(
	input: {
		entriesInProjects?: readonly CrossProjectTaskSwitcherEntryInProject[];
		groupingMode?: ViewingSystemGroupingMode;
		nowMs?: number;
		sections?: readonly ViewingSystemSection[];
		expandedSectionIds?: readonly ViewingSystemSectionId[];
	} & Partial<ViewingSystemModel> = {},
): ViewingSystemModel {
	const {
		entriesInProjects = [],
		groupingMode = "action_grouping",
		nowMs = Date.now(),
		expandedSectionIds,
		sections: givenSections,
		...overrides
	} = input;
	const sections =
		givenSections ??
		groupViewingSystemEntries({
			groupingMode,
			entriesInProjects,
			nowMs,
			activityHorizonMs: null,
			timeOrderedSectionOrderingMode: "most_recent_conversation_progress_only",
		});
	const scopeWorkspaceIds = [...new Set(entriesInProjects.map((entryInProject) => entryInProject.workspaceId))];
	const expandedSectionIdSet = expandedSectionIds ? new Set(expandedSectionIds) : null;
	return {
		selectedScope: "board_scope_all_projects",
		scopeWorkspaceIds,
		showsProjectName: scopeWorkspaceIds.length > 1,
		scopeIdentity: "board_scope_all_projects",
		entriesInProjects,
		groupingMode,
		setGroupingMode: () => {},
		creationFilter: "all",
		setCreationFilter: () => {},
		filteredAwaitingUserTaskCount: null,
		creationFilterLoading: false,
		creationFilterDisconnected: false,
		creationFilterFailed: false,
		retryCreationFilter: () => {},
		activityWindow: "last_7_days",
		setActivityWindow: () => {},
		timeOrderedSectionOrderingMode: "most_recent_conversation_progress_only",
		setTimeOrderedSectionOrderingMode: () => {},
		excludedWorkspaceIds: [],
		effectiveExcludedWorkspaceIds: new Set(),
		setExcludedWorkspaceIds: () => {},
		projectDeviceFilterOptions: [],
		memberBoardReadStatusByWorkspaceId: new Map(),
		sections,
		sectionsBeforeRecentWorktreeChangesFilter: sections,
		liveRunningTaskSummary: summarizeLiveRunningTasksInViewingSystemSections(sections, nowMs),
		nowMs,
		unreadHandoffEntryKeys: new Set(),
		isSectionExpanded: (sectionId) =>
			expandedSectionIdSet
				? expandedSectionIdSet.has(sectionId)
				: VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId].defaultExpanded,
		setSectionExpanded: () => {},
		showsAllPinnedEntries: false,
		setShowsAllPinnedEntries: () => {},
		beginDisplayOrderLock: () => {},
		endDisplayOrderLock: () => {},
		selectedRecentTaskStageFilters: [],
		setSelectedRecentTaskStageFilters: () => {},
		showsOnlyRecentTasksWithWorktreeChanges: false,
		setShowsOnlyRecentTasksWithWorktreeChanges: () => {},
		recentTaskWorktreeChangesFilterPendingCount: 0,
		recentTaskWorktreeChangesFilterUnavailableCount: 0,
		extendedActivityHorizonLoadState: "not_requested",
		retryExtendedActivityHorizonFetch: () => {},
		...overrides,
	};
}
