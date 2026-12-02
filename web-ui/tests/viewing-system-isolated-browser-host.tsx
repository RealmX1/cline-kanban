import type { ReactElement } from "react";
import {
	type CrossProjectRecentlyActiveTaskSwitcherHostContextValue,
	CrossProjectRecentlyActiveTaskSwitcherHostContextProvider,
} from "../src/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import type { CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion } from "../src/components/detail-panels/cross-project-recently-active-task-switcher-task-row-expanded-task-card";
import { ViewingSystemPanel } from "../src/components/detail-panels/viewing-system-panel";
import { KanbanInstanceDeviceLabelProvider } from "../src/components/kanban-instance-device-label";
import { ViewingSystemHomePage } from "../src/components/viewing-system-home-page";
import type { SelectedBoardOrSingleProjectScope } from "../src/hooks/use-selected-board-or-single-project-scope";
import { useViewingSystemModel } from "../src/hooks/use-viewing-system-model";
import type { RuntimeAgentId } from "../src/runtime/types";
import { LocalStorageKey } from "../src/storage/local-storage-store";

export type IsolatedViewingSystemGroupingMode = "task_stage_grouping" | "action_grouping";

// 分组模式是本标签页的独立状态（sessionStorage）。必须在首次渲染前写入，模型初始化时才会读到。
export function presetViewingSystemGroupingModeOfThisBrowserTab(groupingMode: IsolatedViewingSystemGroupingMode): void {
	window.sessionStorage.setItem(LocalStorageKey.ViewingSystemGroupingMode, groupingMode);
}

/**
 * 隔离浏览器里的统一任务视图宿主：与 App 同口径，用真实 `useViewingSystemModel` 从 projects 广播算出分区，
 * 再交给首页（横排列，手机宽度回落竖排）或 Focus View 左栏面板渲染。范围由调用方传入，分组读本标签页存储。
 */
export function IsolatedViewingSystemView({
	presentation,
	selectedScope,
	host,
	currentProjectTaskCards,
	defaultAgentId = "codex",
}: {
	presentation: "home_page" | "focus_view_panel";
	selectedScope: SelectedBoardOrSingleProjectScope;
	host: Omit<CrossProjectRecentlyActiveTaskSwitcherHostContextValue, "viewingSystemModel" | "isBoardScopeAllProjectsSelected">;
	currentProjectTaskCards: CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion | null;
	defaultAgentId?: RuntimeAgentId | null;
}): ReactElement {
	const viewingSystemModel = useViewingSystemModel({
		isActive: true,
		selectedScope,
		projects: host.projects,
		notificationLogByWorkspaceId: host.notificationLogByWorkspaceId,
		currentProjectId: host.currentProjectId,
	});
	const hostWithModel: CrossProjectRecentlyActiveTaskSwitcherHostContextValue = {
		...host,
		isBoardScopeAllProjectsSelected: selectedScope === "board_scope_all_projects",
		viewingSystemModel,
		currentProjectTaskCardsForRowExpansion: currentProjectTaskCards,
	};
	return (
		<KanbanInstanceDeviceLabelProvider projects={host.projects}>
			<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider value={hostWithModel}>
				{presentation === "home_page" ? (
					<ViewingSystemHomePage
						host={hostWithModel}
						currentProjectTaskCards={currentProjectTaskCards}
						defaultAgentId={defaultAgentId}
					/>
				) : (
					<ViewingSystemPanel
						host={hostWithModel}
						currentProjectTaskCards={currentProjectTaskCards}
						defaultAgentId={defaultAgentId}
					/>
				)}
			</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
		</KanbanInstanceDeviceLabelProvider>
	);
}
