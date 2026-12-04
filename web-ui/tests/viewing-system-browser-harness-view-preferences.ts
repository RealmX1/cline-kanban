import type {
	ViewingSystemGroupingMode,
	ViewingSystemTimeOrderedSectionOrderingMode,
} from "../../src/core/viewing-system-task-section-grouping";
import { writePerBrowserTabPersistedPreferenceOfThisBrowserTab } from "../src/hooks/use-per-browser-tab-persisted-preference";
import type { SelectedBoardOrSingleProjectScope } from "../src/hooks/use-selected-board-or-single-project-scope";
import { LocalStorageKey } from "../src/storage/local-storage-store";

/**
 * 隔离浏览器 harness 在挂载 React 之前写好本标签页的统一任务视图偏好（与生产同一份 sessionStorage 键），
 * 由 URL 参数选择：`grouping=stage|action`、`scope=single|all`、`ordering=touched|progress`。
 * 分组的生产缺省由范围一次性推出（单项目 → Stage），harness 不依赖这条推导，显式写入。
 */
export function presetViewingSystemViewPreferencesOfIsolatedBrowserHarness(defaults: {
	groupingMode: ViewingSystemGroupingMode;
	selectedScope: SelectedBoardOrSingleProjectScope;
	timeOrderedSectionOrderingMode?: ViewingSystemTimeOrderedSectionOrderingMode;
}): {
	groupingMode: ViewingSystemGroupingMode;
	selectedScope: SelectedBoardOrSingleProjectScope;
} {
	const parameters = new URLSearchParams(location.search);
	const grouping = parameters.get("grouping");
	const groupingMode: ViewingSystemGroupingMode =
		grouping === "stage" ? "task_stage_grouping" : grouping === "action" ? "action_grouping" : defaults.groupingMode;
	const scope = parameters.get("scope");
	const selectedScope: SelectedBoardOrSingleProjectScope =
		scope === "single"
			? "single_project_scope"
			: scope === "all"
				? "board_scope_all_projects"
				: defaults.selectedScope;
	const ordering = parameters.get("ordering");
	const timeOrderedSectionOrderingMode: ViewingSystemTimeOrderedSectionOrderingMode | undefined =
		ordering === "touched"
			? "most_recently_touched_by_conversation_progress_or_user_open_or_description_edit"
			: ordering === "progress"
				? "most_recent_conversation_progress_only"
				: defaults.timeOrderedSectionOrderingMode;
	writePerBrowserTabPersistedPreferenceOfThisBrowserTab(LocalStorageKey.ViewingSystemGroupingMode, groupingMode);
	writePerBrowserTabPersistedPreferenceOfThisBrowserTab(
		LocalStorageKey.SelectedBoardOrSingleProjectScope,
		selectedScope,
	);
	if (timeOrderedSectionOrderingMode) {
		writePerBrowserTabPersistedPreferenceOfThisBrowserTab(
			LocalStorageKey.ViewingSystemTimeOrderedSectionOrderingMode,
			timeOrderedSectionOrderingMode,
		);
	}
	return { groupingMode, selectedScope };
}
