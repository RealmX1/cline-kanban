import { CROSS_PROJECT_TASK_SWITCHER_REMAINING_SECTION_ORDERING_MODES } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { TASK_CREATION_SOURCES, type TaskCreationSource } from "@runtime-task-creation-origin-contract";
import {
	VIEWING_SYSTEM_ACTIVITY_WINDOWS,
	VIEWING_SYSTEM_DEFAULT_ACTIVITY_WINDOW,
	VIEWING_SYSTEM_DEFAULT_TIME_ORDERED_SECTION_ORDERING_MODE,
	VIEWING_SYSTEM_GROUPING_MODES,
	type ViewingSystemActivityWindow,
	type ViewingSystemGroupingMode,
	type ViewingSystemTimeOrderedSectionOrderingMode,
} from "@runtime-viewing-system-task-section-grouping";
import { useCallback, useMemo } from "react";
import {
	readPerBrowserTabPersistedPreferenceOfThisBrowserTab,
	usePerBrowserTabPersistedPreference,
} from "@/hooks/use-per-browser-tab-persisted-preference";
import {
	readSelectedBoardOrSingleProjectScopeStoredForThisBrowserTab,
	type SelectedBoardOrSingleProjectScope,
} from "@/hooks/use-selected-board-or-single-project-scope";
import { LocalStorageKey, readLocalStorageItem } from "@/storage/local-storage-store";

/**
 * 统一任务视图的视图维度（docs/viewing-system-scope-grouping-and-activity-window.md）：
 * 核心分组纯函数与渲染器保持完全正交（不含范围×分组分支）；仅分组偏好按项目范围分别记忆
 * （所有项目默认 Action、单项目默认 Stage，各自独立持久化），其余时间窗/排序/排除集保持全局平行。
 */

function normalizeFromList<TValue extends string>(list: readonly TValue[]) {
	return (raw: string): TValue | null => list.find((value) => value === raw) ?? null;
}

const normalizeViewingSystemGroupingMode = normalizeFromList(VIEWING_SYSTEM_GROUPING_MODES);

export function deriveViewingSystemGroupingModeFromSelectedScope(
	scope: SelectedBoardOrSingleProjectScope,
): ViewingSystemGroupingMode {
	return scope === "board_scope_all_projects" ? "action_grouping" : "task_stage_grouping";
}

// 页面加载那一刻本标签页存着的范围（范围 hook 初始化前读）：仅用于无按范围键时的一次性旧键迁移推导。
const SELECTED_SCOPE_STORED_FOR_THIS_BROWSER_TAB_BEFORE_PAGE_LOAD =
	typeof window === "undefined" ? null : readSelectedBoardOrSingleProjectScopeStoredForThisBrowserTab();

export function resolveInitialViewingSystemGroupingModeWhenThisBrowserTabHasNone(input: {
	selectedScopeStoredForThisBrowserTabBeforePageLoad: SelectedBoardOrSingleProjectScope | null;
	groupingModeDefaultForNewlyOpenedBrowserTabs: ViewingSystemGroupingMode | null;
	selectedScopeDefaultForNewlyOpenedBrowserTabs: SelectedBoardOrSingleProjectScope;
}): ViewingSystemGroupingMode {
	if (input.selectedScopeStoredForThisBrowserTabBeforePageLoad) {
		return deriveViewingSystemGroupingModeFromSelectedScope(input.selectedScopeStoredForThisBrowserTabBeforePageLoad);
	}
	return (
		input.groupingModeDefaultForNewlyOpenedBrowserTabs ??
		deriveViewingSystemGroupingModeFromSelectedScope(input.selectedScopeDefaultForNewlyOpenedBrowserTabs)
	);
}

function readLegacyViewingSystemGroupingModeStoredForThisBrowserTab(): ViewingSystemGroupingMode | null {
	return normalizeViewingSystemGroupingMode(
		readPerBrowserTabPersistedPreferenceOfThisBrowserTab(LocalStorageKey.ViewingSystemGroupingMode) ?? "",
	);
}

export function useViewingSystemGroupingMode(selectedScope?: SelectedBoardOrSingleProjectScope): {
	groupingMode: ViewingSystemGroupingMode;
	setGroupingMode: (groupingMode: ViewingSystemGroupingMode) => void;
} {
	const effectiveScope: SelectedBoardOrSingleProjectScope =
		selectedScope ??
		SELECTED_SCOPE_STORED_FOR_THIS_BROWSER_TAB_BEFORE_PAGE_LOAD ??
		(readLocalStorageItem(LocalStorageKey.SelectedBoardOrSingleProjectScope) === "board_scope_all_projects"
			? "board_scope_all_projects"
			: "single_project_scope");
	const [allProjectsGroupingMode, setAllProjectsGroupingMode] = usePerBrowserTabPersistedPreference({
		key: LocalStorageKey.ViewingSystemGroupingModeAllProjects,
		normalize: normalizeViewingSystemGroupingMode,
		defaultValue: "action_grouping",
		resolveFallbackWhenThisBrowserTabHasNoValue: () =>
			(effectiveScope === "board_scope_all_projects"
				? readLegacyViewingSystemGroupingModeStoredForThisBrowserTab()
				: null) ??
			normalizeViewingSystemGroupingMode(
				readLocalStorageItem(LocalStorageKey.ViewingSystemGroupingModeAllProjects) ?? "",
			),
	});
	const [singleProjectGroupingMode, setSingleProjectGroupingMode] = usePerBrowserTabPersistedPreference({
		key: LocalStorageKey.ViewingSystemGroupingModeSingleProject,
		normalize: normalizeViewingSystemGroupingMode,
		defaultValue: "task_stage_grouping",
		resolveFallbackWhenThisBrowserTabHasNoValue: () =>
			(effectiveScope === "single_project_scope"
				? readLegacyViewingSystemGroupingModeStoredForThisBrowserTab()
				: null) ??
			normalizeViewingSystemGroupingMode(
				readLocalStorageItem(LocalStorageKey.ViewingSystemGroupingModeSingleProject) ?? "",
			),
	});
	if (effectiveScope === "board_scope_all_projects") {
		return { groupingMode: allProjectsGroupingMode, setGroupingMode: setAllProjectsGroupingMode };
	}
	return { groupingMode: singleProjectGroupingMode, setGroupingMode: setSingleProjectGroupingMode };
}

export type ViewingSystemCreationFilter = "all" | readonly TaskCreationSource[];

// 固定枚举按显示顺序存储，沿用已有的 all 和 manual。无效或空选择回到全部。
function normalizeCreationFilter(raw: string) {
	if (raw === "all") return raw;
	const values = raw.split(",");
	if (!values.every((value) => TASK_CREATION_SOURCES.some((source) => source === value))) return null;
	const selected = TASK_CREATION_SOURCES.filter((source) => values.includes(source));
	return selected.length === TASK_CREATION_SOURCES.length ? "all" : selected.join(",");
}

export function useViewingSystemCreationFilter() {
	const [stored, setStored] = usePerBrowserTabPersistedPreference({
		key: LocalStorageKey.ViewingSystemCreationFilter,
		normalize: normalizeCreationFilter,
		defaultValue: "all",
	});
	const selected = useMemo<ViewingSystemCreationFilter>(
		() => (stored === "all" ? "all" : TASK_CREATION_SOURCES.filter((source) => stored.split(",").includes(source))),
		[stored],
	);
	const setSelected = useCallback(
		(value: ViewingSystemCreationFilter) => {
			setStored(value === "all" ? "all" : (normalizeCreationFilter(value.join(",")) ?? "all"));
		},
		[setStored],
	);
	return [selected, setSelected] as const;
}

export function useViewingSystemActivityWindow(): {
	activityWindow: ViewingSystemActivityWindow;
	setActivityWindow: (activityWindow: ViewingSystemActivityWindow) => void;
} {
	const [activityWindow, setActivityWindow] = usePerBrowserTabPersistedPreference({
		key: LocalStorageKey.ViewingSystemActivityWindow,
		normalize: normalizeFromList(VIEWING_SYSTEM_ACTIVITY_WINDOWS),
		defaultValue: VIEWING_SYSTEM_DEFAULT_ACTIVITY_WINDOW,
	});
	return { activityWindow, setActivityWindow };
}

export function useViewingSystemTimeOrderedSectionOrderingMode(): {
	timeOrderedSectionOrderingMode: ViewingSystemTimeOrderedSectionOrderingMode;
	setTimeOrderedSectionOrderingMode: (orderingMode: ViewingSystemTimeOrderedSectionOrderingMode) => void;
} {
	const [timeOrderedSectionOrderingMode, setTimeOrderedSectionOrderingMode] = usePerBrowserTabPersistedPreference({
		key: LocalStorageKey.ViewingSystemTimeOrderedSectionOrderingMode,
		normalize: normalizeFromList(CROSS_PROJECT_TASK_SWITCHER_REMAINING_SECTION_ORDERING_MODES),
		defaultValue: VIEWING_SYSTEM_DEFAULT_TIME_ORDERED_SECTION_ORDERING_MODE,
	});
	return { timeOrderedSectionOrderingMode, setTimeOrderedSectionOrderingMode };
}

// 排除集按 JSON 数组存（workspaceId 可能带 `~`，不用分隔符拼）。坏值按空集处理。
export function parseViewingSystemExcludedWorkspaceIds(raw: string): string | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		return Array.isArray(parsed) && parsed.every((value) => typeof value === "string") ? raw : null;
	} catch {
		return null;
	}
}

export function useViewingSystemExcludedWorkspaceIds(): {
	excludedWorkspaceIds: readonly string[];
	setExcludedWorkspaceIds: (workspaceIds: readonly string[]) => void;
} {
	const [serializedExcludedWorkspaceIds, setSerializedExcludedWorkspaceIds] = usePerBrowserTabPersistedPreference({
		key: LocalStorageKey.ViewingSystemExcludedWorkspaceIds,
		normalize: parseViewingSystemExcludedWorkspaceIds,
		defaultValue: "[]",
	});
	const excludedWorkspaceIds = useMemo(
		() => JSON.parse(serializedExcludedWorkspaceIds) as string[],
		[serializedExcludedWorkspaceIds],
	);
	const setExcludedWorkspaceIds = useCallback(
		(workspaceIds: readonly string[]) =>
			setSerializedExcludedWorkspaceIds(JSON.stringify([...new Set(workspaceIds)].sort())),
		[setSerializedExcludedWorkspaceIds],
	);
	return { excludedWorkspaceIds, setExcludedWorkspaceIds };
}
