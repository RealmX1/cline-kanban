import type { KanbanBoardCardWorkUnitQualifiedReference } from "@runtime-inter-work-unit-relation-ledger-event-contract";
import { createContext, useContext } from "react";
import type { CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-expanded-task-card";
import type { OpenTaskInProject } from "@/hooks/use-cross-project-task-open-in-project";
import type { TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher } from "@/hooks/use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher";
import type { ViewingSystemModel } from "@/hooks/use-viewing-system-model";
import type { RuntimeAgentId, RuntimeNotificationFeedEntry, RuntimeProjectSummary } from "@/runtime/types";

/**
 * 统一任务视图（docs/viewing-system-scope-grouping-and-activity-window.md）的呈现面从 App 组合根拿的东西。
 *
 * 用 context 而不是沿 `CardDetailView → ViewingSystemPanel` 逐层透传：面板只依赖全局数据（projects 广播、
 * 通知日志）与几个跨项目动作，和详情页本身的几十个 props 无关；而且跨项目跳转在途时它还要在详情页之外
 * 渲染（见 FocusViewCrossProjectTaskOpenInTransitShell），两处宿主读同一份。
 */
export interface CrossProjectRecentlyActiveTaskSwitcherHostContextValue {
	// 只消费跨项目打开能力的宿主可省略；渲染视图时必须提供，与动作导航共享同一份模型。
	viewingSystemModel?: ViewingSystemModel;
	// 当前项目的行展开成完整卡片时用的数据与动作（带 overlay 的 board、推流 session、当前项目的卡片动作），
	// 由 App 单点组装，首页与 Focus View 共用。board 还没对上当前项目时为 null，展开行改读服务端。
	currentProjectTaskCardsForRowExpansion?: CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion | null;
	otherProjectTaskCardActionHandlers?: TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher;
	defaultAgentId?: RuntimeAgentId | null;
	projects: RuntimeProjectSummary[];
	notificationLogByWorkspaceId: Record<string, RuntimeNotificationFeedEntry[]>;
	peerUnreadHandoffTaskIdsByWorkspaceId?: Record<string, string[]>;
	currentProjectId: string | null;
	// 顶栏项目切换器选中了 Board Scope（All projects）。只表达范围语义（例如建卡目标、标题）；视图怎么分组与此无关。
	// 范围只有一份状态，由 App 持有（use-selected-board-or-single-project-scope）。
	isBoardScopeAllProjectsSelected: boolean;
	// Focus View 此刻对准的任务：当前项目里选中的卡，或跨项目跳转在途的目标。行高亮据此判断。
	focusedTaskInProject: { workspaceId: string; taskId: string } | null;
	// 同项目直接选中；跨项目先切 workspace，目标 board 加载出该任务后再打开（App 的 pendingCrossProjectTaskOpen）。
	// 关联预览始终传被预览任务的完整一世身份，作为前台关系图的根。
	onOpenRelationsVisualizationForTask?: (task: KanbanBoardCardWorkUnitQualifiedReference) => void;
	// 从卡片关联任务浮层快捷新建与该任务关联的新任务；返回 false 表示被拦未开窗；缺省（单测宿主）时不显示按钮。
	onRequestCreateRelatedTask?: (sourceTask: KanbanBoardCardWorkUnitQualifiedReference) => boolean | undefined;
	onOpenTaskInProject: OpenTaskInProject;
	// 普通 Backlog 在 Focus View 之上原地打开编辑对话框，项目和焦点任务不变。
	// 缺省（单测宿主）时 backlog 行退回 onOpenTaskInProject。
	onOpenBacklogTaskEditorInProject?: (workspaceId: string, taskId: string, createdAt?: number) => void;
	// 面板顶部「Create task (c)」：Board Scope 建卡框（带目标项目字段，默认上下文项目）。缺省时不显示按钮。
	onRequestCreateTaskInBoardScope?: () => void;
	// 当前项目的卡沿用浏览器既有链路（打开置顶原因对话框 → setBoard → saveState）；其他项目的卡由面板自己走
	// runtime 的 setTaskPinboardPinStateOfTaskCard。两条路改写的是同一组纯函数（src/core/task-pinboard-pinning.ts）。
	onRequestPinCurrentProjectTaskToTaskPinboard: (taskId: string) => void;
	onUnpinCurrentProjectTaskFromTaskPinboard: (taskId: string) => void;
	onEditCurrentProjectTaskPinboardPinReason: (taskId: string) => void;
}

const CrossProjectRecentlyActiveTaskSwitcherHostContext =
	createContext<CrossProjectRecentlyActiveTaskSwitcherHostContextValue | null>(null);

export const CrossProjectRecentlyActiveTaskSwitcherHostContextProvider =
	CrossProjectRecentlyActiveTaskSwitcherHostContext.Provider;

// null = 没有宿主（单测 / 独立挂载的详情页）：左栏不渲染统一任务视图。
export function useCrossProjectRecentlyActiveTaskSwitcherHostContext(): CrossProjectRecentlyActiveTaskSwitcherHostContextValue | null {
	return useContext(CrossProjectRecentlyActiveTaskSwitcherHostContext);
}
