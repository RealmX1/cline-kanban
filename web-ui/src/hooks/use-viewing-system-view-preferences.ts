import { CROSS_PROJECT_TASK_SWITCHER_REMAINING_SECTION_ORDERING_MODES } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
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
import { usePerBrowserTabPersistedPreference } from "@/hooks/use-per-browser-tab-persisted-preference";
import {
	readSelectedBoardOrSingleProjectScopeStoredForThisBrowserTab,
	type SelectedBoardOrSingleProjectScope,
} from "@/hooks/use-selected-board-or-single-project-scope";
import { LocalStorageKey, readLocalStorageItem } from "@/storage/local-storage-store";

/**
 * 统一任务视图的视图维度（docs/viewing-system-scope-grouping-and-activity-window.md），与项目范围平行、互不影响：
 * 切换范围不改分组、时间窗、排序或筛选，也不按范围分别记忆。持久化与范围同一方式（每个标签页一份）。
 */

function normalizeFromList<TValue extends string>(list: readonly TValue[]) {
	return (raw: string): TValue | null => list.find((value) => value === raw) ?? null;
}

const normalizeViewingSystemGroupingMode = normalizeFromList(VIEWING_SYSTEM_GROUPING_MODES);

export function deriveViewingSystemGroupingModeFromSelectedScope(
	scope: SelectedBoardOrSingleProjectScope,
): ViewingSystemGroupingMode {
	// 部署前两种范围各自绑定一种分组：所有项目 = Action，单项目 = Stage。只用于一次性推出初值，之后完全独立。
	return scope === "board_scope_all_projects" ? "action_grouping" : "task_stage_grouping";
}

// 页面加载那一刻本标签页存着的范围（范围 hook 初始化前读）：有值说明这个标签页在新版本之前就开着，
// 它的分组初值按它自己的范围推出，保证上线那一刻画面不跳；新开的标签页才用 localStorage 里的默认分组。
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

export function useViewingSystemGroupingMode(): {
	groupingMode: ViewingSystemGroupingMode;
	setGroupingMode: (groupingMode: ViewingSystemGroupingMode) => void;
} {
	const [groupingMode, setGroupingMode] = usePerBrowserTabPersistedPreference({
		key: LocalStorageKey.ViewingSystemGroupingMode,
		normalize: normalizeViewingSystemGroupingMode,
		defaultValue: "task_stage_grouping",
		resolveFallbackWhenThisBrowserTabHasNoValue: () =>
			resolveInitialViewingSystemGroupingModeWhenThisBrowserTabHasNone({
				selectedScopeStoredForThisBrowserTabBeforePageLoad:
					SELECTED_SCOPE_STORED_FOR_THIS_BROWSER_TAB_BEFORE_PAGE_LOAD,
				groupingModeDefaultForNewlyOpenedBrowserTabs: normalizeViewingSystemGroupingMode(
					readLocalStorageItem(LocalStorageKey.ViewingSystemGroupingMode) ?? "",
				),
				selectedScopeDefaultForNewlyOpenedBrowserTabs:
					readLocalStorageItem(LocalStorageKey.SelectedBoardOrSingleProjectScope) === "board_scope_all_projects"
						? "board_scope_all_projects"
						: "single_project_scope",
			}),
	});
	return { groupingMode, setGroupingMode };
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
