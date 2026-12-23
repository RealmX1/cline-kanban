import {
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
	estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn,
	isCrossProjectTaskSwitcherEntryCountedAsLiveRunning,
	isCrossProjectTaskSwitcherEntryHeldOutsidePromptCacheWarmAwaitingUser,
	isTaskCardBoardColumnEligibleForPromptCacheWarmAwaitingUserSection,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries } from "@runtime-cross-project-task-switcher-entry-projection";
import type { ViewingSystemSectionEntry, ViewingSystemSectionId } from "@runtime-viewing-system-task-section-grouping";
import { Activity, Plus } from "lucide-react";
import { type ReactElement, type ReactNode, useEffect, useMemo, useRef } from "react";
import { BacklogTaskCardBatchStartSelectionBar } from "@/components/backlog-task-card-batch-start-selection";
import type { CrossProjectRecentlyActiveTaskSwitcherHostContextValue } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import type { CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-expanded-task-card";
import { CrossProjectTaskSwitcherFocusedTaskCard } from "@/components/detail-panels/cross-project-task-switcher-focused-task-card";
import { FocusViewGroupHeaderRails } from "@/components/detail-panels/focus-view-group-header-rails";
import { computeFocusViewGroupHeaderRailHeight } from "@/components/detail-panels/stage-header-rail-geometry";
import {
	VIEWING_SYSTEM_SCROLL_ROOT_ATTRIBUTE,
	ViewingSystemSectionBlock,
	type ViewingSystemSectionBlockProps,
} from "@/components/detail-panels/viewing-system-section-block";
import { crossProjectTaskSwitcherFocusedTaskVisibilityPanelAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import { TaskMessageRecoveryMenu } from "@/components/task-message-draft/task-message-recovery-menu";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { DeletedTaskHistoryIcon } from "@/components/ui/deleted-task-history-icon";
import { Tooltip } from "@/components/ui/tooltip";
import { ViewingSystemCreationFilter } from "@/components/viewing-system-creation-filter";
import { ViewingSystemProjectDeviceFilter } from "@/components/viewing-system-project-device-filter";
import { ViewingSystemViewControls } from "@/components/viewing-system-view-controls";
import { VIEWING_SYSTEM_SECTION_PRESENTATION } from "@/data/viewing-system-section-presentation";
import { useCrossProjectTaskSwitcherFocusedTaskVisibility } from "@/hooks/use-cross-project-task-switcher-focused-task-visibility";
import { useCrossProjectTaskSwitcherRowHoverExpansionInPlace } from "@/hooks/use-cross-project-task-switcher-row-hover-expansion-in-place";
import { useCrossProjectTaskSwitcherSectionRowRenderingSharedAcrossScrollContainers } from "@/hooks/use-cross-project-task-switcher-section-row-rendering-shared-across-scroll-containers";
import { useFocusViewCardPosition } from "@/hooks/use-focus-view-card-position";
import { useFocusViewGroupSectionNavigation } from "@/hooks/use-focus-view-group-section-navigation";
import { useStageHeaderPinLayout } from "@/hooks/use-stage-header-pin-layout";
import type { RuntimeAgentId } from "@/runtime/types";
import {
	findViewingSystemSectionEntry,
	isViewingSystemSectionRendered,
} from "@/state/viewing-system-visible-section-rows";
import { writeCrossProjectTaskSwitcherPanelViewContinuity } from "@/stores/cross-project-task-switcher-panel-view-continuity-store";
import { useMeasure } from "@/utils/react-use";

/**
 * 统一任务视图（docs/viewing-system-scope-grouping-and-activity-window.md）的竖排呈现：Focus View 左栏、手机首页、
 * 跨项目打开在途的过渡外壳都渲染它。分区成员与顺序来自 core 的分组纯函数，呈现按分区 ID 查表；
 * 两种范围、两种分组走同一份代码。副本分区（Pinned）在面板顶部有自己的限高滚动区，收起后进入顶部 rail。
 */
export function ViewingSystemPanel({
	sidebarVisibilityButton,
	host,
	currentProjectTaskCards = null,
	defaultAgentId = null,
	onOpenPermanentlyDeletedTaskHistory,
	showsCreateTaskButton = true,
}: {
	sidebarVisibilityButton?: ReactNode;
	host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue;
	// 当前项目的展开行与 Focus View 同数据、同动作；过渡外壳里没有，当前项目的展开行改读服务端。
	currentProjectTaskCards?: CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion | null;
	defaultAgentId?: RuntimeAgentId | null;
	onOpenPermanentlyDeletedTaskHistory?: () => void;
	showsCreateTaskButton?: boolean;
}): ReactElement {
	const {
		model,
		renderCrossProjectTaskSwitcherSectionRow,
		renderOutsideSectionsFocusedTaskRow,
		isEntryKeptExpandedInList,
		reportRenderedRowCountOfSection,
		pinReasonDialogAndOtherProjectConfirmationDialogs,
	} = useCrossProjectTaskSwitcherSectionRowRenderingSharedAcrossScrollContainers({
		host,
		currentProjectTaskCards,
		defaultAgentId,
		sectionBlockPresentation: "stacked_section_in_focus_view_left_column_panel",
	});
	const panelRootContainerRef = useRef<HTMLDivElement | null>(null);
	const panelScrollContainerRef = useRef<HTMLDivElement | null>(null);
	const pinnedScrollContainerRef = useRef<HTMLDivElement | null>(null);
	const focusedTaskStickyScrollContainerRef = useRef<HTMLDivElement | null>(null);
	const outsideSectionsFocusedTaskContainerRef = useRef<HTMLDivElement | null>(null);
	const rowHoverExpansionOfPinnedScrollContainer = useCrossProjectTaskSwitcherRowHoverExpansionInPlace({
		panelScrollContainerRef: pinnedScrollContainerRef,
	});
	const rowHoverExpansionOfPanelScrollContainer = useCrossProjectTaskSwitcherRowHoverExpansionInPlace({
		panelScrollContainerRef,
	});
	const rowHoverExpansionOfFocusedTaskStickyScrollContainer = useCrossProjectTaskSwitcherRowHoverExpansionInPlace({
		panelScrollContainerRef: focusedTaskStickyScrollContainerRef,
	});
	const rowHoverExpansionOfOutsideSectionsFocusedTask = useCrossProjectTaskSwitcherRowHoverExpansionInPlace({
		panelScrollContainerRef: outsideSectionsFocusedTaskContainerRef,
	});
	const focusedTaskVisibility = useCrossProjectTaskSwitcherFocusedTaskVisibility({
		host,
		currentProjectTaskCards,
		sections: model.sections,
		scrollRootRef: panelScrollContainerRef,
		pinnedScrollRootRef: pinnedScrollContainerRef,
	});
	const { focusedTaskEntryKey, focusedTaskSelection, focusedTaskSourceSection, focusedTaskPinState } =
		focusedTaskVisibility;
	const renderedSections = model.sections.filter(isViewingSystemSectionRendered);
	// 副本分区（Pinned）放在面板顶部自己的限高滚动区；展开态由同一份分区展开记忆决定。
	const copySection = renderedSections.find((section) => section.membership === "copy_of_main_rows");
	const navigableSections = renderedSections.filter((section) => section.membership === "main_exclusive");
	// 副本分区收起、且焦点行不在它里面时，它作为固定分组进入顶部 rail。
	const fixedTopGroupIds = useMemo(
		() =>
			copySection && !model.isSectionExpanded(copySection.id) && focusedTaskSourceSection !== copySection.id
				? [copySection.id]
				: [],
		[copySection, model, focusedTaskSourceSection],
	);
	const focusedTaskProjectName =
		host.projects.find((project) => project.id === focusedTaskVisibility.focusedTaskInProject?.workspaceId)?.name ??
		"";
	const focusedTaskEntryInProject = findViewingSystemSectionEntry(
		model.sections,
		focusedTaskSourceSection,
		focusedTaskEntryKey,
	);
	const outsideSectionsFocusedTaskEntryInProject = useMemo<ViewingSystemSectionEntry | null>(() => {
		if (
			!focusedTaskEntryKey ||
			focusedTaskSourceSection !== null ||
			!focusedTaskSelection ||
			!currentProjectTaskCards ||
			!focusedTaskVisibility.focusedTaskInProject
		) {
			return null;
		}
		const workspaceId = focusedTaskVisibility.focusedTaskInProject.workspaceId;
		const projectSummary = host.projects.find((project) => project.id === workspaceId);
		const [entry] = collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries({
			board: {
				columns: [
					{
						id: focusedTaskSelection.column.id,
						title: focusedTaskSelection.column.title,
						cards: [focusedTaskSelection.card],
					},
				],
			},
			sessionSummariesByTaskId: currentProjectTaskCards.currentProjectTaskSessions,
			directoryEntriesOfSameProject: projectSummary?.crossProjectTaskSwitcherEntries ?? [],
			nowMs: model.nowMs,
		});
		if (!entry) return null;
		const promptCacheWarmthEstimate =
			isTaskCardBoardColumnEligibleForPromptCacheWarmAwaitingUserSection(entry.columnId) &&
			!isCrossProjectTaskSwitcherEntryHeldOutsidePromptCacheWarmAwaitingUser(entry)
				? estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn(entry, model.nowMs)
				: undefined;
		return {
			workspaceId,
			projectName: projectSummary?.name ?? "",
			entry,
			...(promptCacheWarmthEstimate ? { promptCacheWarmthEstimate } : {}),
		};
	}, [
		focusedTaskEntryKey,
		focusedTaskSourceSection,
		focusedTaskSelection,
		currentProjectTaskCards,
		focusedTaskVisibility.focusedTaskInProject,
		host.projects,
		model.nowMs,
	]);
	const isOutsideSectionsFocusedTaskKeptExpandedInList =
		focusedTaskEntryKey !== null &&
		focusedTaskSourceSection === null &&
		outsideSectionsFocusedTaskEntryInProject !== null &&
		isEntryKeptExpandedInList(focusedTaskEntryKey);
	const isOutsideSectionsFocusedTaskHoverExpanded =
		!isOutsideSectionsFocusedTaskKeptExpandedInList &&
		rowHoverExpansionOfOutsideSectionsFocusedTask.rowExpandedInPlaceByHover !== null;

	const focusedTaskScrollAnchorKeyOfRow = (
		entryInProject: CrossProjectTaskSwitcherEntryInProject,
		sectionId: ViewingSystemSectionId,
	) =>
		sectionId === focusedTaskSourceSection &&
		buildCrossProjectTaskSwitcherEntryKey(entryInProject.workspaceId, entryInProject.entry.taskId) ===
			focusedTaskEntryKey
			? (focusedTaskEntryKey ?? undefined)
			: undefined;
	const sharedSectionBlockProps: Omit<ViewingSystemSectionBlockProps, "section"> = {
		presentation: "stacked_section_in_focus_view_left_column_panel",
		model,
		onRenderedRowCountChange: reportRenderedRowCountOfSection,
		focusedTaskRowToKeepMounted:
			focusedTaskEntryKey && focusedTaskSourceSection
				? { entryKey: focusedTaskEntryKey, sectionId: focusedTaskSourceSection }
				: null,
		renderRowInHostingScrollContainer: (entryInProject, sectionId) =>
			renderCrossProjectTaskSwitcherSectionRow(
				entryInProject,
				sectionId,
				rowHoverExpansionOfPanelScrollContainer,
				focusedTaskScrollAnchorKeyOfRow(entryInProject, sectionId),
			),
	};

	const isNavigableSectionExpanded = (sectionId: string) =>
		!VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId as ViewingSystemSectionId].isCollapsible ||
		model.isSectionExpanded(sectionId as ViewingSystemSectionId);
	const [measureFocusedCardClone, focusedCardCloneBounds] = useMeasure<HTMLDivElement>();
	const groupIds = navigableSections.map(({ id }) => id);
	const groupNavigation = useFocusViewGroupSectionNavigation({
		scrollRootRef: panelScrollContainerRef,
		orderedColumnIds: groupIds,
		fixedTopGroupIds,
		focusedColumnId: focusedTaskSelection ? (focusedTaskSourceSection ?? "") : "",
		focusedCardElementSelector: focusedTaskVisibility.focusedTaskScrollAnchorSelector,
		focusedCardCloneHeightPx: focusedCardCloneBounds.height,
		sectionElementAttributeName: "data-focus-view-group-section-id",
		isStageSectionExpanded: isNavigableSectionExpanded,
		setStageSectionExpanded: (groupId, expanded) => {
			const sectionId = groupId as ViewingSystemSectionId;
			if (VIEWING_SYSTEM_SECTION_PRESENTATION[sectionId]?.isCollapsible)
				model.setSectionExpanded(sectionId, expanded);
		},
	});
	const headerPinLayout = useStageHeaderPinLayout({
		scrollRootRef: panelScrollContainerRef,
		columnIds: groupIds,
		fixedTopGroupIds,
		focusedColumnId: focusedTaskSelection ? (focusedTaskSourceSection ?? "") : "",
		focusedTaskId: host.focusedTaskInProject?.taskId ?? "",
		focusedCardElementSelector: focusedTaskVisibility.focusedTaskScrollAnchorSelector,
		focusedCardCloneHeightPx: focusedCardCloneBounds.height,
		sectionElementAttributeName: "data-focus-view-group-section-id",
		focusedCardPinState: focusedTaskPinState,
	});
	useFocusViewCardPosition({
		panelRef: panelRootContainerRef,
		scrollRootRef: focusedTaskSourceSection === "pinned" ? pinnedScrollContainerRef : panelScrollContainerRef,
		model,
		isEntryKeptExpandedInList,
		anchorSelector: focusedTaskVisibility.focusedTaskScrollAnchorSelector,
		sourceSection:
			focusedTaskSelection && headerPinLayout.focusedCardRailEdge === "hidden" ? focusedTaskSourceSection : null,
	});
	const { collapseRowExpandedInPlaceByHover: collapseFocusedTaskStickyHoverExpansion } =
		rowHoverExpansionOfFocusedTaskStickyScrollContainer;
	useEffect(() => {
		collapseFocusedTaskStickyHoverExpansion();
	}, [focusedTaskEntryKey, headerPinLayout.focusedCardRailEdge, collapseFocusedTaskStickyHoverExpansion]);
	const { collapseRowExpandedInPlaceByHover: collapseOutsideSectionsFocusedTaskHoverExpansion } =
		rowHoverExpansionOfOutsideSectionsFocusedTask;
	useEffect(() => {
		collapseOutsideSectionsFocusedTaskHoverExpansion();
	}, [focusedTaskEntryKey, focusedTaskSourceSection, collapseOutsideSectionsFocusedTaskHoverExpansion]);
	// 指针停在列表里时冻结按时间排序分区的显示顺序（新条目追加末尾，失效的立即移除）；离开即恢复实时排序。
	const { beginDisplayOrderLock, endDisplayOrderLock } = model;
	useEffect(() => () => endDisplayOrderLock("pointer_within_list"), [endDisplayOrderLock]);
	const liveRunningSummary = model.liveRunningTaskSummary;
	const firstLiveRunningTarget = useMemo(() => {
		for (const section of navigableSections) {
			const hit = section.entries.find(({ workspaceId, entry }) =>
				isCrossProjectTaskSwitcherEntryCountedAsLiveRunning(entry, model.nowMs, workspaceId),
			);
			if (hit) {
				return {
					sectionId: section.id,
					workspaceId: hit.workspaceId,
					taskId: hit.entry.taskId,
				};
			}
		}
		return null;
	}, [model.nowMs, navigableSections]);
	const handleJumpToLiveRunningTasks = () => {
		if (!firstLiveRunningTarget) return;
		const {
			sectionId: targetSectionId,
			workspaceId: targetWorkspaceId,
			taskId: targetTaskId,
		} = firstLiveRunningTarget;
		if (
			VIEWING_SYSTEM_SECTION_PRESENTATION[targetSectionId].isCollapsible &&
			!model.isSectionExpanded(targetSectionId)
		) {
			model.setSectionExpanded(targetSectionId, true);
		}
		if (targetSectionId === "topics" && model.topicMap) {
			const group = model.sections
				.find((s) => s.id === "topics")
				?.entryGroups?.find((g) =>
					g.entries.some((row) => row.workspaceId === targetWorkspaceId && row.entry.taskId === targetTaskId),
				);
			if (group && model.topicMap.collapsed.has(group.id)) model.topicMap.toggle(group.id);
		}
		groupNavigation.jumpToStageSectionBelowTopRail(targetSectionId);
		if (typeof window !== "undefined") {
			window.requestAnimationFrame(() => {
				const rootEl = panelRootContainerRef.current;
				if (!rootEl) return;
				// 仅在目标主分区容器内定位任务行，避免命中位于顶部的 Pinned 副本行。
				const sectionEl = rootEl.querySelector<HTMLElement>(
					`[data-viewing-system-section-id="${CSS.escape(targetSectionId)}"]`,
				);
				const searchScope = sectionEl ?? rootEl;
				const candidateRows = searchScope.querySelectorAll<HTMLElement>(
					`[data-cross-project-task-switcher-task-id="${CSS.escape(targetTaskId)}"]`,
				);
				const exactRow =
					Array.from(candidateRows).find(
						(row) => row.dataset.crossProjectTaskSwitcherWorkspaceId === targetWorkspaceId,
					) ?? candidateRows[0];
				exactRow?.scrollIntoView({ block: "nearest" });
			});
		}
	};
	return (
		<div
			ref={panelRootContainerRef}
			onPointerEnter={() => {
				beginDisplayOrderLock("pointer_within_list");
				rowHoverExpansionOfPanelScrollContainer.panelPointerHandlers.onPointerEnter();
			}}
			onPointerLeave={(event) => {
				endDisplayOrderLock("pointer_within_list");
				rowHoverExpansionOfPanelScrollContainer.panelPointerHandlers.onPointerLeave(event);
			}}
			onPointerDownCapture={rowHoverExpansionOfPanelScrollContainer.panelPointerHandlers.onPointerDownCapture}
			className="relative flex min-h-0 flex-1 flex-col overflow-clip"
			data-cross-project-focused-task-visibility-panel=""
			data-focus-view-column-scroll-boundary=""
			data-viewing-system-grouping-mode={model.groupingMode}
			data-verification-anchor={crossProjectTaskSwitcherFocusedTaskVisibilityPanelAnchorKey()}
		>
			<div
				className="flex shrink-0 flex-wrap items-center gap-1 px-1.5 pt-1"
				data-testid="viewing-system-panel-toolbar"
			>
				{/* min-w-fit 保留自然宽度，让窄侧栏在装不下「动作组 + 筛选组」时由外层 flex-wrap 稳定折行，避免挤压 新任务。 */}
				<div className="flex min-w-fit max-w-full flex-1 items-center gap-1">
					{sidebarVisibilityButton}
					{showsCreateTaskButton && host.onRequestCreateTaskInBoardScope ? (
						<Button
							size="compact"
							icon={<Plus size={12} className="shrink-0" />}
							aria-label="新任务"
							className="min-w-0 flex-1 overflow-hidden whitespace-nowrap"
							onClick={host.onRequestCreateTaskInBoardScope}
						>
							新任务
							<span aria-hidden className="hidden text-text-secondary sm:inline">
								(c)
							</span>
						</Button>
					) : (
						<span className="min-w-0 flex-1" />
					)}
					{onOpenPermanentlyDeletedTaskHistory ? (
						<Tooltip content="已删除 Task" side="top">
							<Button
								size="compact"
								icon={<DeletedTaskHistoryIcon size={14} />}
								aria-label="已删除 Task"
								className="w-6 shrink-0 px-0!"
								onClick={onOpenPermanentlyDeletedTaskHistory}
								data-verification-anchor="permanently-deleted-task-history-focus-view-entry"
							/>
						</Tooltip>
					) : null}
				</div>
				<div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
					{liveRunningSummary && liveRunningSummary.totalCount > 0 ? (
						<Tooltip
							content={
								liveRunningSummary.quietCount > 0 || liveRunningSummary.startingCount > 0
									? `运行中 ${liveRunningSummary.totalCount} 个（${liveRunningSummary.activeCount} 活跃，${liveRunningSummary.quietCount} 静默${liveRunningSummary.startingCount > 0 ? `，${liveRunningSummary.startingCount} 启动中` : ""}）· 点击定位`
									: `当前范围有 ${liveRunningSummary.totalCount} 个任务运行中 · 点击定位`
							}
							side="top"
						>
							<button
								type="button"
								onClick={handleJumpToLiveRunningTasks}
								disabled={!firstLiveRunningTarget}
								aria-label={
									liveRunningSummary.quietCount > 0 || liveRunningSummary.startingCount > 0
										? `运行中 ${liveRunningSummary.totalCount} 个（${liveRunningSummary.activeCount} 活跃，${liveRunningSummary.quietCount} 静默${liveRunningSummary.startingCount > 0 ? `，${liveRunningSummary.startingCount} 启动中` : ""}）`
										: `运行中 ${liveRunningSummary.totalCount} 个`
								}
								data-testid="viewing-system-panel-live-running-pill"
								className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full bg-status-blue/15 px-2 text-[11px] font-medium tabular-nums text-status-blue hover:bg-status-blue/25 disabled:cursor-default disabled:opacity-60"
							>
								<Activity size={11} className="shrink-0" aria-hidden />
								<span>{`${liveRunningSummary.totalCount} live`}</span>
							</button>
						</Tooltip>
					) : null}
					<TaskMessageRecoveryMenu host={host} />
					<ViewingSystemProjectDeviceFilter model={model} />
					<ViewingSystemCreationFilter model={model} />
					<ViewingSystemViewControls model={model} />
				</div>
			</div>
			{copySection && fixedTopGroupIds.length === 0 ? (
				<ViewingSystemSectionBlock
					{...sharedSectionBlockProps}
					section={copySection}
					sectionScrollContainerBinding={{
						sectionColumnScrollContainerRef: pinnedScrollContainerRef,
						onSectionColumnScroll: () => {},
						onSectionColumnPointerEnter:
							rowHoverExpansionOfPinnedScrollContainer.panelPointerHandlers.onPointerEnter,
						onSectionColumnPointerLeave:
							rowHoverExpansionOfPinnedScrollContainer.panelPointerHandlers.onPointerLeave,
						onSectionColumnPointerDownCapture:
							rowHoverExpansionOfPinnedScrollContainer.panelPointerHandlers.onPointerDownCapture,
					}}
					renderRowInHostingScrollContainer={(entryInProject, sectionId) =>
						renderCrossProjectTaskSwitcherSectionRow(
							entryInProject,
							sectionId,
							rowHoverExpansionOfPinnedScrollContainer,
							focusedTaskScrollAnchorKeyOfRow(entryInProject, sectionId),
						)
					}
				/>
			) : null}
			{focusedTaskEntryKey && focusedTaskSourceSection === null ? (
				<div
					ref={outsideSectionsFocusedTaskContainerRef}
					onPointerEnter={rowHoverExpansionOfOutsideSectionsFocusedTask.panelPointerHandlers.onPointerEnter}
					onPointerLeave={rowHoverExpansionOfOutsideSectionsFocusedTask.panelPointerHandlers.onPointerLeave}
					onPointerDownCapture={
						rowHoverExpansionOfOutsideSectionsFocusedTask.panelPointerHandlers.onPointerDownCapture
					}
					className={cn(
						"mx-0.5 mt-1",
						isOutsideSectionsFocusedTaskHoverExpanded && "relative z-20",
						isOutsideSectionsFocusedTaskKeptExpandedInList
							? copySection && fixedTopGroupIds.length === 0
								? "flex min-h-0 max-h-[25%] flex-col"
								: "flex min-h-0 max-h-[45%] flex-col"
							: "shrink-0",
					)}
					data-cross-project-focused-task-outside-sections=""
					data-cross-project-focused-task-scroll-anchor={focusedTaskEntryKey}
				>
					<CrossProjectTaskSwitcherFocusedTaskCard
						selection={focusedTaskSelection}
						projectName={focusedTaskProjectName}
						focusedTaskRow={
							outsideSectionsFocusedTaskEntryInProject
								? renderOutsideSectionsFocusedTaskRow(
										outsideSectionsFocusedTaskEntryInProject,
										rowHoverExpansionOfOutsideSectionsFocusedTask,
										panelRootContainerRef,
									)
								: null
						}
						isKeptExpandedInList={isOutsideSectionsFocusedTaskKeptExpandedInList}
					/>
				</div>
			) : null}
			<div className="relative mt-1 flex min-h-0 flex-1 flex-col overflow-clip">
				<div
					ref={panelScrollContainerRef}
					data-task-card-column-scroll-container=""
					onScroll={(event) =>
						writeCrossProjectTaskSwitcherPanelViewContinuity({ panelScrollTopPx: event.currentTarget.scrollTop })
					}
					className="isolate flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain px-0.5 pb-2 [overflow-anchor:none]"
					data-testid="cross-project-recently-active-task-switcher-panel"
					data-cross-project-focused-task-pin-state={headerPinLayout.focusedCardRailEdge}
					{...{ [VIEWING_SYSTEM_SCROLL_ROOT_ATTRIBUTE]: "" }}
				>
					{fixedTopGroupIds.length > 0 ? (
						<div
							aria-hidden="true"
							className="shrink-0"
							style={{
								height: computeFocusViewGroupHeaderRailHeight({
									groupIds: fixedTopGroupIds,
									compactGroupIds: headerPinLayout.compactGroupIds,
									columnCount: headerPinLayout.columnCount,
								}),
							}}
						/>
					) : null}
					{navigableSections.map((section) => (
						<ViewingSystemSectionBlock
							key={section.id}
							{...sharedSectionBlockProps}
							section={section}
							headerNavigation={{
								onJumpToSection: () => groupNavigation.jumpToStageSectionBelowTopRail(section.id),
							}}
						/>
					))}
				</div>
				<FocusViewGroupHeaderRails
					scrollRootRef={panelScrollContainerRef}
					topPinnedGroupIds={headerPinLayout.topPinnedColumnIds}
					bottomPinnedGroupIds={headerPinLayout.bottomPinnedColumnIds}
					compactGroupIds={headerPinLayout.compactGroupIds}
					columnCount={headerPinLayout.columnCount}
					focusedGroupId={
						headerPinLayout.focusedCardRailEdge !== "hidden" ? (focusedTaskSourceSection ?? undefined) : undefined
					}
					focusedCardContentMaximumHeight={headerPinLayout.focusedCardContentMaximumHeight}
					renderEntry={(groupId, edge, presentation) => {
						const section = renderedSections.find(({ id }) => id === groupId);
						if (!section) return null;
						if (section.membership === "copy_of_main_rows")
							return (
								<ViewingSystemSectionBlock
									{...sharedSectionBlockProps}
									section={section}
									headerPresentation={presentation}
									rendersGroupHeaderRailEntry
								/>
							);
						const showsFocusedCard =
							groupId === focusedTaskSourceSection && headerPinLayout.focusedCardRailEdge === edge;
						return (
							<ViewingSystemSectionBlock
								key={groupId}
								{...sharedSectionBlockProps}
								section={section}
								headerPresentation={presentation}
								rendersGroupHeaderRailEntry
								headerNavigation={{
									onJumpToSection: () => groupNavigation.jumpToStageSectionBelowTopRail(groupId),
									onToggleExpanded: () =>
										groupNavigation.toggleStageSectionExpandedFromStageHeaderRail(groupId, edge),
								}}
								focusedCardContent={
									showsFocusedCard && focusedTaskEntryInProject && focusedTaskSourceSection ? (
										<div
											ref={focusedTaskStickyScrollContainerRef}
											className="max-h-[var(--kb-focused-card-rail-maximum-height)] overflow-y-auto overscroll-contain px-0.5 pb-1"
											data-cross-project-focused-task-sticky-edge={edge === "pinTop" ? "top" : "bottom"}
											onPointerEnter={
												rowHoverExpansionOfFocusedTaskStickyScrollContainer.panelPointerHandlers
													.onPointerEnter
											}
											onPointerLeave={
												rowHoverExpansionOfFocusedTaskStickyScrollContainer.panelPointerHandlers
													.onPointerLeave
											}
											onPointerDownCapture={
												rowHoverExpansionOfFocusedTaskStickyScrollContainer.panelPointerHandlers
													.onPointerDownCapture
											}
										>
											{/* 测量自然内容盒；外层限高与 padding 不回灌分类和跳转。 */}
											<div ref={measureFocusedCardClone}>
												{renderCrossProjectTaskSwitcherSectionRow(
													focusedTaskEntryInProject,
													focusedTaskSourceSection,
													rowHoverExpansionOfFocusedTaskStickyScrollContainer,
													undefined,
													focusedTaskVisibility.revealFocusedTaskScrollAnchor,
												)}
											</div>
										</div>
									) : null
								}
							/>
						);
					}}
				/>
			</div>
			<BacklogTaskCardBatchStartSelectionBar className="mx-0.5 mb-1 mt-1" />
			{pinReasonDialogAndOtherProjectConfirmationDialogs}
		</div>
	);
}
