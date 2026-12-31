import { Plus } from "lucide-react";
import { type ReactElement, type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { BacklogTaskCardBatchStartSelectionBar } from "@/components/backlog-task-card-batch-start-selection";
import type { CrossProjectRecentlyActiveTaskSwitcherHostContextValue } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import type { CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-expanded-task-card";
import { ViewingSystemPanel } from "@/components/detail-panels/viewing-system-panel";
import { TaskMessageRecoveryMenu } from "@/components/task-message-draft/task-message-recovery-menu";
import {
	deriveAwaitingUserTaskCount,
	deriveLiveAgentTaskCount,
} from "@/components/top-bar-project-switcher/project-switcher-session-activity-counts";
import { TopicMap } from "@/components/topic-map/map";
import { Button } from "@/components/ui/button";
import { ViewingSystemCreationFilter } from "@/components/viewing-system-creation-filter";
import { ViewingSystemProjectDeviceFilter } from "@/components/viewing-system-project-device-filter";
import { ViewingSystemSectionColumnWithOwnRowHoverExpansion } from "@/components/viewing-system-section-column-with-own-row-hover-expansion";
import { ViewingSystemViewControls } from "@/components/viewing-system-view-controls";
import { useCrossProjectTaskSwitcherSectionRowRenderingSharedAcrossScrollContainers } from "@/hooks/use-cross-project-task-switcher-section-row-rendering-shared-across-scroll-containers";
import { useIsMobile } from "@/hooks/use-is-mobile";
import type { ViewingSystemModel } from "@/hooks/use-viewing-system-model";
import type { RuntimeAgentId } from "@/runtime/types";
import { isViewingSystemSectionRendered } from "@/state/viewing-system-visible-section-rows";
import {
	readCrossProjectTaskSwitcherPanelViewContinuity,
	writeCrossProjectTaskSwitcherPanelViewContinuity,
} from "@/stores/cross-project-task-switcher-panel-view-continuity-store";

interface ViewingSystemHomePageProps {
	host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue;
	// 当前项目的展开行与 Focus View 同数据、同动作（App 组装，带 overlay）；没有时当前项目的展开行改读服务端。
	currentProjectTaskCards: CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion | null;
	defaultAgentId: RuntimeAgentId | null;
	// 页头左侧的额外入口（例如收起的项目侧栏按钮）。
	leadingHeaderAccessory?: ReactNode;
}

function requireViewingSystemModel(host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue): ViewingSystemModel {
	if (!host.viewingSystemModel) throw new Error("统一任务视图缺少共享模型");
	return host.viewingSystemModel;
}

// 单项目范围是一个同源组：多个成员是同一仓库在几台设备上，按设备计；所有项目范围按项目计。
function describeScopeMemberCount(selectedScope: ViewingSystemModel["selectedScope"], memberCount: number): string {
	if (selectedScope !== "board_scope_all_projects" && memberCount > 1) return `${memberCount} devices`;
	return `${memberCount} ${memberCount === 1 ? "project" : "projects"}`;
}

function ViewingSystemHomePageHeader({
	host,
	model,
	leadingHeaderAccessory,
}: {
	host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue;
	model: ViewingSystemModel;
	leadingHeaderAccessory?: ReactNode;
}): ReactElement {
	// 计数只表达当前生效范围（已应用项目/设备排除与跨实例去重），与分组模式正交。
	const scopeWorkspaceIdSet = new Set(model.scopeWorkspaceIds);
	const scopeProjects = host.projects.filter((project) => scopeWorkspaceIdSet.has(project.id));
	const effectiveProjects = scopeProjects.filter((project) => !model.effectiveExcludedWorkspaceIds.has(project.id));
	const liveRunningSummary = model.liveRunningTaskSummary;
	const liveAgentTaskCount =
		liveRunningSummary !== undefined
			? liveRunningSummary.totalCount
			: effectiveProjects.reduce((total, project) => total + deriveLiveAgentTaskCount(project, model.nowMs), 0);
	const awaitingUserTaskCount =
		model.filteredAwaitingUserTaskCount ??
		effectiveProjects.reduce((total, project) => total + deriveAwaitingUserTaskCount(project), 0);
	const summaryTooltip =
		liveRunningSummary && (liveRunningSummary.quietCount > 0 || liveRunningSummary.startingCount > 0)
			? `运行中 ${liveRunningSummary.totalCount} 个：${liveRunningSummary.activeCount} 活跃，${liveRunningSummary.quietCount} 静默（超过 15 分钟无有效对话推进）${liveRunningSummary.startingCount > 0 ? `，${liveRunningSummary.startingCount} 启动中` : ""}`
			: undefined;
	return (
		<header className="flex shrink-0 flex-wrap items-center gap-1.5 px-2 py-1">
			<div className="flex min-w-0 flex-wrap items-center gap-1.5">
				{leadingHeaderAccessory}
				<span
					className="truncate text-xs text-text-tertiary"
					data-testid="board-scope-all-projects-home-page-summary"
					title={summaryTooltip}
				>
					{`${describeScopeMemberCount(model.selectedScope, scopeProjects.length)} · ${liveAgentTaskCount} live · ${awaitingUserTaskCount} awaiting you${model.filteredAwaitingUserTaskCount === null ? "" : " (filtered)"}`}
				</span>
				<ViewingSystemProjectDeviceFilter model={model} />
				<ViewingSystemCreationFilter model={model} />
			</div>
			<div className="ml-auto flex shrink-0 flex-wrap items-center justify-end gap-1">
				<TaskMessageRecoveryMenu host={host} />
				<ViewingSystemViewControls model={model} />
				{/* 建卡：对话框带目标项目字段（Task Creation Target Project），默认上下文项目，不切项目。 */}
				{host.onRequestCreateTaskInBoardScope ? (
					<Button
						icon={<Plus size={12} className="shrink-0" />}
						aria-label="新任务"
						size="compact"
						className="shrink-0 whitespace-nowrap"
						onClick={host.onRequestCreateTaskInBoardScope}
					>
						<span className="inline-flex items-center gap-1">
							<span>新任务</span>
							<span aria-hidden className="text-text-secondary">
								(c)
							</span>
						</span>
					</Button>
				) : null}
			</div>
		</header>
	);
}

function ViewingSystemHomePageSectionColumns({
	host,
	currentProjectTaskCards,
	defaultAgentId,
	leadingHeaderAccessory,
}: ViewingSystemHomePageProps): ReactElement {
	const sharedSectionRowRendering = useCrossProjectTaskSwitcherSectionRowRenderingSharedAcrossScrollContainers({
		host,
		currentProjectTaskCards,
		defaultAgentId,
		sectionBlockPresentation: "section_column_on_board_scope_all_projects_home_page",
	});
	const { model } = sharedSectionRowRendering;
	// 空分区按声明不挂（连列包装器一起：包装器的 hover 原地展开 hook、还原 scrollTop 的 layout effect 要与列 DOM
	// 同生命周期，否则分区从无到有时不还原记住的 scrollTop，清空时 hover 展开状态也留在 hook 里）。
	const renderedSections = model.sections.filter(isViewingSystemSectionRendered);
	const { beginDisplayOrderLock, endDisplayOrderLock } = model;
	const columns = useRef<HTMLDivElement>(null);
	const columnCount = renderedSections.length;
	const restoringLeft = useRef<number | null>(null);
	useLayoutEffect(() => {
		const element = columns.current;
		if (!element || !columnCount) return;
		const left = readCrossProjectTaskSwitcherPanelViewContinuity().boardScrollLeftPx;
		element.scrollLeft = left;
		restoringLeft.current = element.scrollLeft < left ? element.scrollLeft : null;
	}, [columnCount]);
	// 首页常在指针还在列里时卸载（点行进 Focus View、打开 git history），收不到 pointerleave：卸载即释放，
	// 否则顺序锁会一直留在 App 持有的模型里。
	useEffect(() => () => endDisplayOrderLock("pointer_within_list"), [endDisplayOrderLock]);
	return (
		<div
			className="flex flex-1 min-h-0 min-w-0 flex-col bg-surface-0"
			data-testid="board-scope-all-projects-home-page-cross-project-task-switcher-section-columns-board"
			data-viewing-system-grouping-mode={model.groupingMode}
		>
			<ViewingSystemHomePageHeader host={host} model={model} leadingHeaderAccessory={leadingHeaderAccessory} />
			{/* 列不够宽时整排横向滚动，列本身不压到 260px 以下。指针停在列里时冻结按时间排序分区的显示顺序。 */}
			<div
				ref={columns}
				onScroll={(event) => {
					const left = event.currentTarget.scrollLeft;
					if (restoringLeft.current === left) return;
					restoringLeft.current = null;
					writeCrossProjectTaskSwitcherPanelViewContinuity({ boardScrollLeftPx: left });
				}}
				className="flex flex-1 min-h-0 min-w-0 gap-1 overflow-x-auto px-0.5 pb-3"
				onPointerEnter={() => beginDisplayOrderLock("pointer_within_list")}
				onPointerLeave={() => endDisplayOrderLock("pointer_within_list")}
			>
				{renderedSections.map((section) => (
					<ViewingSystemSectionColumnWithOwnRowHoverExpansion
						key={section.id}
						section={section}
						sharedSectionRowRendering={sharedSectionRowRendering}
					/>
				))}
			</div>
			<BacklogTaskCardBatchStartSelectionBar className="mx-2 mb-2" />
			{sharedSectionRowRendering.pinReasonDialogAndOtherProjectConfirmationDialogs}
		</div>
	);
}

/**
 * 统一任务视图的首页（没有聚焦任务时；docs/viewing-system-scope-grouping-and-activity-window.md）：分区横排成列，
 * 各列独立滚动，行与 hover 原地展开的完整卡片和 Focus View 竖排同款。两种范围、两种分组走同一份代码。
 *
 * 移动端放不下多列：直接渲染竖排面板。
 */
export function ViewingSystemHomePage({
	host,
	currentProjectTaskCards,
	defaultAgentId,
	leadingHeaderAccessory,
}: ViewingSystemHomePageProps): ReactElement {
	const isMobile = useIsMobile();
	const topics = requireViewingSystemModel(host).topicMap;
	if (topics)
		return (
			<div className="flex min-h-0 min-w-0 flex-1 bg-surface-0">
				{(!isMobile || !topics.open) && (
					<div
						data-testid={isMobile ? "board-scope-all-projects-home-page-stacked-panel-on-mobile" : undefined}
						className={
							isMobile
								? "flex min-w-0 flex-1 flex-col [&_[data-focus-view-group-header]]:text-xs"
								: "flex w-[clamp(280px,27vw,460px)] flex-col border-r border-border"
						}
					>
						<ViewingSystemPanel
							sidebarVisibilityButton={leadingHeaderAccessory}
							host={host}
							currentProjectTaskCards={currentProjectTaskCards}
							defaultAgentId={defaultAgentId}
						/>
					</div>
				)}
				{(!isMobile || topics.open) && <TopicMap map={topics} host={host} back={isMobile ? "列表" : undefined} />}
			</div>
		);
	if (isMobile) {
		return (
			<div
				className="flex flex-1 min-h-0 min-w-0 flex-col bg-surface-0 [&_[data-focus-view-group-header]]:text-xs"
				data-testid="board-scope-all-projects-home-page-stacked-panel-on-mobile"
			>
				<ViewingSystemPanel
					sidebarVisibilityButton={leadingHeaderAccessory}
					host={host}
					currentProjectTaskCards={currentProjectTaskCards}
					defaultAgentId={defaultAgentId}
				/>
			</div>
		);
	}
	return (
		<ViewingSystemHomePageSectionColumns
			host={host}
			currentProjectTaskCards={currentProjectTaskCards}
			defaultAgentId={defaultAgentId}
			leadingHeaderAccessory={leadingHeaderAccessory}
		/>
	);
}
