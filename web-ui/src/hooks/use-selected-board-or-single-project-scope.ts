import {
	readInitialPerBrowserTabPersistedPreference,
	readPerBrowserTabPersistedPreferenceOfThisBrowserTab,
	usePerBrowserTabPersistedPreference,
} from "@/hooks/use-per-browser-tab-persisted-preference";
import {
	LocalStorageKey,
	readLocalStorageItem,
	removeLocalStorageItem,
	writeLocalStorageItem,
} from "@/storage/local-storage-store";

/**
 * 顶栏项目切换器选中的项目范围（docs/context-board-scope-all-projects-and-single-project-scope.md 的 Board Scope / Project Scope）。
 * 它是统一任务视图的维度之一，只决定「看哪些项目」，不决定分组（分组模式是平行的另一份状态，见 use-viewing-system-view-preferences）：
 *   board_scope_all_projects —— 切换器首行「All projects」：全部已登记项目。从视图里跨项目打开任务时范围不变，
 *                               变的只是当前项目（焦点任务所属的项目）。
 *   single_project_scope     —— 切换器里选了某个项目：当前项目所在的同源组（同一仓库在各设备上的项目）。
 *
 * 只能有一份状态：由 App 持有、经 props / 宿主 context 下发。
 *
 * 每个标签页各存一份（sessionStorage，重载与 Chrome 丢弃后恢复都保留）；localStorage 只记「最后一次选的」，
 * 给新开的标签页当默认值。若两边共用 localStorage，重载时每个标签页都会继承最后写入者的范围——
 * 多标签页下「没做任何操作，范围自己变了」。
 */
export type SelectedBoardOrSingleProjectScope = "board_scope_all_projects" | "single_project_scope";

function normalizeSelectedBoardOrSingleProjectScope(value: string): SelectedBoardOrSingleProjectScope | null {
	return value === "board_scope_all_projects" || value === "single_project_scope" ? value : null;
}

// 旧键（Focus View 左栏的两段切换）只迁移一次：新键还没有时按旧值落一份，然后删掉旧键。
function migrateLegacyFocusViewLeftColumnTaskListScopeIntoSelectedBoardOrSingleProjectScope(): void {
	const legacyValue = readLocalStorageItem(
		LocalStorageKey.LegacyFocusViewLeftColumnTaskListScopeMigratedIntoSelectedBoardOrSingleProjectScope,
	);
	if (legacyValue === null) {
		return;
	}
	if (readLocalStorageItem(LocalStorageKey.SelectedBoardOrSingleProjectScope) === null) {
		writeLocalStorageItem(
			LocalStorageKey.SelectedBoardOrSingleProjectScope,
			legacyValue === "all_projects_recently_active_task_switcher"
				? "board_scope_all_projects"
				: "single_project_scope",
		);
	}
	removeLocalStorageItem(
		LocalStorageKey.LegacyFocusViewLeftColumnTaskListScopeMigratedIntoSelectedBoardOrSingleProjectScope,
	);
}

export function readInitialSelectedBoardOrSingleProjectScopeOfThisBrowserTab(): SelectedBoardOrSingleProjectScope {
	migrateLegacyFocusViewLeftColumnTaskListScopeIntoSelectedBoardOrSingleProjectScope();
	return readInitialPerBrowserTabPersistedPreference({
		key: LocalStorageKey.SelectedBoardOrSingleProjectScope,
		normalize: normalizeSelectedBoardOrSingleProjectScope,
		defaultValue: "single_project_scope",
	});
}

// 本标签页此刻存着的范围（不做初始化写入）。统一视图的分组模式首次推导时读它，判断这是不是部署前就开着的标签页。
export function readSelectedBoardOrSingleProjectScopeStoredForThisBrowserTab(): SelectedBoardOrSingleProjectScope | null {
	return normalizeSelectedBoardOrSingleProjectScope(
		readPerBrowserTabPersistedPreferenceOfThisBrowserTab(LocalStorageKey.SelectedBoardOrSingleProjectScope) ?? "",
	);
}

export function useSelectedBoardOrSingleProjectScope(): {
	selectedBoardOrSingleProjectScope: SelectedBoardOrSingleProjectScope;
	setSelectedBoardOrSingleProjectScope: (scope: SelectedBoardOrSingleProjectScope) => void;
} {
	const [selectedBoardOrSingleProjectScope, setSelectedBoardOrSingleProjectScope] =
		usePerBrowserTabPersistedPreference({
			key: LocalStorageKey.SelectedBoardOrSingleProjectScope,
			normalize: normalizeSelectedBoardOrSingleProjectScope,
			defaultValue: "single_project_scope",
			resolveFallbackWhenThisBrowserTabHasNoValue: () => {
				migrateLegacyFocusViewLeftColumnTaskListScopeIntoSelectedBoardOrSingleProjectScope();
				return null;
			},
		});
	return { selectedBoardOrSingleProjectScope, setSelectedBoardOrSingleProjectScope };
}
