import * as Popover from "@radix-ui/react-popover";
import {
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
	type CrossProjectTaskSwitcherRecentTaskStageFilter,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import type { ViewingSystemSection, ViewingSystemSectionId } from "@runtime-viewing-system-task-section-grouping";
import { BellRing, ChevronDown, ChevronUp, Network, SlidersHorizontal, UnfoldHorizontal } from "lucide-react";
import {
	type MutableRefObject,
	type ReactElement,
	type ReactNode,
	type PointerEvent as ReactPointerEvent,
	type UIEvent as ReactUIEvent,
	useEffect,
} from "react";
import { FocusViewGroupHeader } from "@/components/detail-panels/focus-view-group-header";
import { useFocusViewPinnedSectionOwnScrollbarSlot } from "@/components/detail-panels/focus-view-group-header-rails";
import type { FocusViewGroupHeaderPresentation } from "@/components/detail-panels/stage-header-rail-geometry";
import { LoadMoreTasksSentinel } from "@/components/load-more-tasks-sentinel";
import { viewingSystemSectionAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import { BOARD_TASK_GROUP_HEADER_HEIGHT_PX } from "@/components/task-group-header-geometry";
import { TopicHeading } from "@/components/topic-map/heading";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { getTaskGroupSemanticColorStyle } from "@/data/task-group-semantic-color-style";
import {
	VIEWING_SYSTEM_SECTION_PRESENTATION,
	viewingSystemSectionTestIdSuffix,
} from "@/data/viewing-system-section-presentation";
import { useProgressiveRenderCount } from "@/hooks/use-progressive-render-count";
import type { ViewingSystemModel } from "@/hooks/use-viewing-system-model";
import {
	collectVisibleViewingSystemSectionEntries,
	isViewingSystemSectionListingRows,
	VIEWING_SYSTEM_SECTION_INITIAL_RENDERED_ROW_COUNT,
	type ViewingSystemFocusedTaskRowToKeepMounted,
	type ViewingSystemSectionBlockPresentation,
} from "@/state/viewing-system-visible-section-rows";

/**
 * 统一任务视图的一个分区（docs/viewing-system-scope-grouping-and-activity-window.md）。所有分区共用这一个组件，
 * 差异只来自分区成员（core 分组纯函数）与按分区 ID 声明的呈现（viewing-system-section-presentation）。
 * 两种呈现：
 * - stacked_section_in_focus_view_left_column_panel：Focus View 左栏 / 手机首页里自上而下堆叠，整个面板一个滚动容器
 *   （Pinned 另有自己的限高滚动区）。
 * - section_column_on_board_scope_all_projects_home_page：桌面首页横排成列，每列的内容容器自己滚动；收起的分区呈现窄列。
 */

// 首页列滚动容器与 Focus View 面板滚动容器都带这个属性：渐进渲染的哨兵以它为 IntersectionObserver 的 root。
export const VIEWING_SYSTEM_SCROLL_ROOT_ATTRIBUTE = "data-viewing-system-scroll-root";
const getViewingSystemScrollRoot = (sentinel: HTMLElement): HTMLElement | null =>
	sentinel.closest<HTMLElement>(`[${VIEWING_SYSTEM_SCROLL_ROOT_ATTRIBUTE}]`);
// 精简行很矮，一批多挂一些；超长分区（「全部」时间窗）靠触底追加。
const VIEWING_SYSTEM_SECTION_RENDERED_ROW_BATCH_INCREMENT = 40;

/**
 * 首页列呈现时，这一列的滚动容器就是分区的内容容器本身（行是它的直接子节点），由列容器持有 ref、
 * hover 原地展开与滚动位置记忆。Focus View 竖排里只有 Pinned 给：它有自己的限高滚动区。
 */
export interface ViewingSystemSectionScrollContainerBinding {
	sectionColumnScrollContainerRef: MutableRefObject<HTMLDivElement | null>;
	onSectionColumnScroll: (event: ReactUIEvent<HTMLDivElement>) => void;
	onSectionColumnPointerEnter: () => void;
	onSectionColumnPointerLeave: (event: ReactPointerEvent<HTMLDivElement>) => void;
	// 记下沿这一列 React 子树传播的 pointerdown：卡上弹出的 portal 弹窗（DOM 在 body 下）里的按下不算「列外按下」。
	onSectionColumnPointerDownCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

export interface ViewingSystemSectionHeaderNavigation {
	onJumpToSection: () => void;
	onToggleExpanded?: () => void;
}

export interface ViewingSystemSectionBlockProps {
	section: ViewingSystemSection;
	presentation: ViewingSystemSectionBlockPresentation;
	model: ViewingSystemModel;
	// 已绑定到这一区所在滚动容器的 hover 原地展开。
	renderRowInHostingScrollContainer: (
		entryInProject: CrossProjectTaskSwitcherEntryInProject,
		sectionId: ViewingSystemSectionId,
	) => ReactElement;
	sectionScrollContainerBinding?: ViewingSystemSectionScrollContainerBinding;
	/** 只在 Focus View 保留这一定位行，不改变分组数量或持久化展开偏好。 */
	focusedTaskRowToKeepMounted?: ViewingSystemFocusedTaskRowToKeepMounted | null;
	headerNavigation?: ViewingSystemSectionHeaderNavigation;
	rendersGroupHeaderRailEntry?: boolean;
	headerPresentation?: FocusViewGroupHeaderPresentation;
	focusedCardContent?: ReactNode;
	// 报告这一区此刻渲染了几行（渐进渲染追加后变大）；git 元数据轮询只查已渲染的行。
	// 报本分区实际渲染的行数（git 元数据只轮询已渲染的行）；卸载时报 null 撤回。
	onRenderedRowCountChange?: (sectionId: ViewingSystemSectionId, renderedRowCount: number | null) => void;
}

function ViewingSystemSectionFrame({
	sectionId,
	header,
	controls,
	children,
	presentation,
	sectionScrollContainerBinding,
	isSectionColumnCollapsed = false,
	rendersGroupHeaderRailEntry = false,
	focusedCardContent,
}: {
	sectionId: ViewingSystemSectionId;
	header: ReactNode;
	controls?: ReactNode;
	children?: ReactNode;
	presentation: ViewingSystemSectionBlockPresentation;
	sectionScrollContainerBinding?: ViewingSystemSectionScrollContainerBinding;
	isSectionColumnCollapsed?: boolean;
	rendersGroupHeaderRailEntry?: boolean;
	focusedCardContent?: ReactNode;
}): ReactElement {
	const pinnedScrollbarSlot = useFocusViewPinnedSectionOwnScrollbarSlot();
	const testIdSuffix = viewingSystemSectionTestIdSuffix(sectionId);
	const taskGroupSemanticColorStyle = getTaskGroupSemanticColorStyle(sectionId);
	const hasOwnBoundedScrollArea =
		sectionId === "pinned" && presentation === "stacked_section_in_focus_view_left_column_panel";
	if (rendersGroupHeaderRailEntry)
		return (
			<section
				className="kb-task-group min-w-0"
				style={taskGroupSemanticColorStyle}
				data-focus-view-group-header-rail-entry={sectionId}
			>
				{header}
				{focusedCardContent}
			</section>
		);
	if (presentation === "section_column_on_board_scope_all_projects_home_page") {
		return (
			<section
				className={cn(
					"kb-task-group flex min-h-0 flex-col",
					isSectionColumnCollapsed ? "w-10 shrink-0" : "min-w-[260px] flex-1 basis-0",
				)}
				style={taskGroupSemanticColorStyle}
				data-testid={`cross-project-task-switcher-section-${testIdSuffix}`}
				data-verification-anchor={viewingSystemSectionAnchorKey(sectionId)}
				data-viewing-system-section-id={sectionId}
			>
				{/* 列 header 固定在滚动区之外。 */}
				<div
					style={isSectionColumnCollapsed ? undefined : { height: BOARD_TASK_GROUP_HEADER_HEIGHT_PX }}
					className={cn(
						"kb-task-group-header flex",
						isSectionColumnCollapsed ? "min-h-0 flex-1" : "shrink-0 items-center gap-1.5 px-1.5",
					)}
				>
					{header}
				</div>
				{controls}
				<div
					ref={sectionScrollContainerBinding?.sectionColumnScrollContainerRef}
					onScroll={sectionScrollContainerBinding?.onSectionColumnScroll}
					onPointerEnter={sectionScrollContainerBinding?.onSectionColumnPointerEnter}
					onPointerLeave={sectionScrollContainerBinding?.onSectionColumnPointerLeave}
					onPointerDownCapture={sectionScrollContainerBinding?.onSectionColumnPointerDownCapture}
					// overflow-anchor: none —— 与 Focus View 左栏同理，异步快照不触发浏览器滚动锚定补偿。
					// 这个容器的可视区也是悬浮卡片定位、向上避让与内部滚动的边界。
					className={cn(
						"flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-0.5 pb-1.5 [overflow-anchor:none]",
						isSectionColumnCollapsed && "hidden",
					)}
					data-testid={`cross-project-task-switcher-section-column-scroll-container-${testIdSuffix}`}
					{...{ [VIEWING_SYSTEM_SCROLL_ROOT_ATTRIBUTE]: "" }}
				>
					{children}
				</div>
			</section>
		);
	}
	return (
		<section
			className={cn(
				"kb-task-group flex min-w-0 flex-col",
				hasOwnBoundedScrollArea
					? "ml-0.5 mr-[calc(2px+var(--kb-focus-view-column-scrollbar-width,0px))] mt-1 min-h-0 max-h-[50%]"
					: "shrink-0",
			)}
			style={taskGroupSemanticColorStyle}
			data-focus-view-group-section-id={sectionId}
			data-viewing-system-section-id={sectionId}
			data-testid={`cross-project-task-switcher-section-${testIdSuffix}`}
			data-verification-anchor={viewingSystemSectionAnchorKey(sectionId)}
		>
			{header}
			{controls}
			{children ? (
				<div
					ref={(element) => {
						if (hasOwnBoundedScrollArea) pinnedScrollbarSlot.ref(element);
						const scrollContainerRef = sectionScrollContainerBinding?.sectionColumnScrollContainerRef;
						if (scrollContainerRef) scrollContainerRef.current = element;
					}}
					style={hasOwnBoundedScrollArea ? pinnedScrollbarSlot.style : undefined}
					onScroll={sectionScrollContainerBinding?.onSectionColumnScroll}
					onPointerEnter={sectionScrollContainerBinding?.onSectionColumnPointerEnter}
					onPointerLeave={sectionScrollContainerBinding?.onSectionColumnPointerLeave}
					onPointerDownCapture={sectionScrollContainerBinding?.onSectionColumnPointerDownCapture}
					className={cn(
						"flex flex-col gap-0.5 px-0.5 pb-1.5 empty:hidden",
						hasOwnBoundedScrollArea && "min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:none]",
					)}
					{...(hasOwnBoundedScrollArea ? { [VIEWING_SYSTEM_SCROLL_ROOT_ATTRIBUTE]: "" } : {})}
				>
					{children}
				</div>
			) : null}
		</section>
	);
}

/** 首页列头：不可折叠的分区只有图标与标题；可折叠的是展开按钮，收起时整列变成竖排窄列。 */
function ViewingSystemHomePageColumnHeader({
	title,
	icon,
	count,
	isCollapsible,
	isExpanded,
	onToggleExpanded,
	actions,
}: {
	title: string;
	icon: ReactNode;
	count: ReactNode;
	isCollapsible: boolean;
	isExpanded: boolean;
	onToggleExpanded: () => void;
	actions?: ReactNode;
}): ReactElement {
	const titleAndCount = (
		<>
			<span className="truncate text-[13px] font-semibold text-text-primary">{title}</span>
			<span className="text-xs text-text-tertiary">{count}</span>
		</>
	);
	if (!isCollapsible) {
		return (
			<>
				<span className="inline-flex shrink-0" aria-hidden>
					{icon}
				</span>
				{titleAndCount}
				{actions ? <span className="ml-auto inline-flex shrink-0">{actions}</span> : null}
			</>
		);
	}
	// 收起与展开是同一个按钮元素（只换内容）：点击后按钮不重挂载，键盘焦点留在原处。
	return (
		<>
			<button
				type="button"
				onClick={onToggleExpanded}
				aria-expanded={isExpanded}
				aria-label={`${isExpanded ? "Collapse" : "Expand"} ${title}`}
				className={cn(
					"flex min-w-0 flex-1 cursor-pointer rounded-md border-none bg-transparent text-left text-inherit hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent",
					isExpanded ? "h-6 items-center gap-1.5" : "min-h-0 flex-col items-center gap-2 py-3",
				)}
			>
				{isExpanded ? (
					<>
						<ChevronDown size={12} aria-hidden className="shrink-0" />
						<span className="inline-flex shrink-0" aria-hidden>
							{icon}
						</span>
						{titleAndCount}
					</>
				) : (
					<>
						<UnfoldHorizontal size={14} aria-hidden className="shrink-0 text-text-secondary" />
						<span className="text-xs text-text-tertiary">{count}</span>
						<span className="text-[13px] font-semibold text-text-primary whitespace-nowrap [writing-mode:vertical-rl]">
							{title}
						</span>
					</>
				)}
			</button>
			{isExpanded && actions ? <span className="inline-flex shrink-0">{actions}</span> : null}
		</>
	);
}

const RECENT_TASK_STAGE_FILTER_LABELS: Record<CrossProjectTaskSwitcherRecentTaskStageFilter, string> = {
	in_progress_and_review: "In progress / Review",
	backlog: "Backlog",
	validation: "Validation",
	done: "已结案",
};

/** Action 分组「Recent」分区自带的筛选：阶段多选（取并集）与工作树改动。排序与时间窗在视图级控件里。 */
function ViewingSystemRecentSectionFilterControls({ model }: { model: ViewingSystemModel }): ReactElement {
	const {
		selectedRecentTaskStageFilters,
		setSelectedRecentTaskStageFilters,
		showsOnlyRecentTasksWithWorktreeChanges,
		setShowsOnlyRecentTasksWithWorktreeChanges,
		recentTaskWorktreeChangesFilterPendingCount,
		recentTaskWorktreeChangesFilterUnavailableCount,
	} = model;
	const filterButtonClassName = (isSelected: boolean) =>
		cn(
			"cursor-pointer rounded-md border px-2 py-1 text-[11px] focus-visible:outline-2 focus-visible:outline-accent",
			isSelected
				? "border-accent bg-accent/15 text-text-primary"
				: "border-border bg-surface-2 text-text-secondary hover:bg-surface-3",
		);
	return (
		<div className="flex shrink-0 flex-col gap-2 border-b border-border px-2 pb-2">
			<div role="group" aria-label="Filter recent tasks by stage" className="flex flex-wrap gap-1">
				<button
					type="button"
					aria-pressed={selectedRecentTaskStageFilters.length === 0}
					onClick={() => setSelectedRecentTaskStageFilters([])}
					className={filterButtonClassName(selectedRecentTaskStageFilters.length === 0)}
				>
					All
				</button>
				{(Object.keys(RECENT_TASK_STAGE_FILTER_LABELS) as CrossProjectTaskSwitcherRecentTaskStageFilter[]).map(
					(stageFilter) => {
						const isSelected = selectedRecentTaskStageFilters.includes(stageFilter);
						return (
							<button
								key={stageFilter}
								type="button"
								aria-pressed={isSelected}
								onClick={() =>
									setSelectedRecentTaskStageFilters(
										isSelected
											? selectedRecentTaskStageFilters.filter(
													(selectedFilter) => selectedFilter !== stageFilter,
												)
											: [...selectedRecentTaskStageFilters, stageFilter],
									)
								}
								className={filterButtonClassName(isSelected)}
							>
								{RECENT_TASK_STAGE_FILTER_LABELS[stageFilter]}
							</button>
						);
					},
				)}
			</div>
			<div className="flex flex-wrap items-center gap-2">
				<button
					type="button"
					aria-pressed={showsOnlyRecentTasksWithWorktreeChanges}
					title="仅显示工作树有未提交改动，或相对任务本地 base 有独有提交的任务；任一条件成立即可。"
					onClick={() => setShowsOnlyRecentTasksWithWorktreeChanges(!showsOnlyRecentTasksWithWorktreeChanges)}
					className={filterButtonClassName(showsOnlyRecentTasksWithWorktreeChanges)}
				>
					未提交改动 / 独有提交
				</button>
				{showsOnlyRecentTasksWithWorktreeChanges &&
				(recentTaskWorktreeChangesFilterPendingCount > 0 || recentTaskWorktreeChangesFilterUnavailableCount > 0) ? (
					<span role="status" className="text-xs text-text-secondary">
						{recentTaskWorktreeChangesFilterPendingCount > 0
							? `正在检查 ${recentTaskWorktreeChangesFilterPendingCount} 个任务的工作树状态。`
							: null}
						{recentTaskWorktreeChangesFilterUnavailableCount > 0
							? `${recentTaskWorktreeChangesFilterUnavailableCount} 个任务的工作树状态暂不可用，将自动重试。`
							: null}
					</span>
				) : null}
			</div>
		</div>
	);
}

function ViewingSystemRecentSectionFilterPopover({
	model,
	headerPresentation,
}: {
	model: ViewingSystemModel;
	headerPresentation?: FocusViewGroupHeaderPresentation;
}): ReactElement {
	const activeRecentConditionCount =
		model.selectedRecentTaskStageFilters.length + Number(model.showsOnlyRecentTasksWithWorktreeChanges);
	return (
		<Popover.Root>
			<Tooltip content={`Recent 筛选，${activeRecentConditionCount} 项生效`} side="top">
				<Popover.Trigger asChild>
					<button
						type="button"
						aria-label={`Recent 筛选，${activeRecentConditionCount} 项生效`}
						className={cn(
							"inline-flex items-center gap-1 rounded-sm text-xs text-text-secondary hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent",
							headerPresentation === "compact" ? "h-[18px] w-[18px] justify-center" : "h-5 px-1",
						)}
					>
						<SlidersHorizontal size={headerPresentation === "compact" ? 11 : 12} />
						{headerPresentation !== "compact" ? (
							<span className="tabular-nums">{activeRecentConditionCount}</span>
						) : null}
					</button>
				</Popover.Trigger>
			</Tooltip>
			<Popover.Portal>
				<Popover.Content
					aria-label="Recent 筛选"
					align="end"
					sideOffset={4}
					data-mobile-focus-view-idle-collapse-suspension=""
					className="z-50 max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-md border border-border-bright bg-surface-1 p-2 text-text-primary"
				>
					<ViewingSystemRecentSectionFilterControls model={model} />
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}

export function ViewingSystemSectionBlock({
	section,
	presentation,
	model,
	renderRowInHostingScrollContainer,
	sectionScrollContainerBinding,
	focusedTaskRowToKeepMounted,
	headerNavigation,
	rendersGroupHeaderRailEntry,
	headerPresentation,
	focusedCardContent,
	onRenderedRowCountChange,
}: ViewingSystemSectionBlockProps): ReactElement | null {
	const sectionPresentation = VIEWING_SYSTEM_SECTION_PRESENTATION[section.id];
	const isStacked = presentation === "stacked_section_in_focus_view_left_column_panel";
	const isExpanded = model.isSectionExpanded(section.id);
	const isListingRows = isViewingSystemSectionListingRows(section.id, model, presentation);
	const visibleEntries = collectVisibleViewingSystemSectionEntries(
		section.id,
		section.entries,
		model,
		presentation,
		focusedTaskRowToKeepMounted,
	);
	const focusedRowIndex = focusedTaskRowToKeepMounted
		? visibleEntries.findIndex(
				({ workspaceId, entry }) =>
					buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId) ===
					focusedTaskRowToKeepMounted.entryKey,
			)
		: -1;
	const { visibleCount, hasMore, remainingCount, loadMoreSentinelRef, revealMore } = useProgressiveRenderCount({
		totalCount: visibleEntries.length,
		getScrollRoot: getViewingSystemScrollRoot,
		enabled: !rendersGroupHeaderRailEntry,
		initialCount: VIEWING_SYSTEM_SECTION_INITIAL_RENDERED_ROW_COUNT,
		batchIncrement: VIEWING_SYSTEM_SECTION_RENDERED_ROW_BATCH_INCREMENT,
		ensureVisibleIndex: focusedRowIndex >= 0 ? focusedRowIndex : undefined,
	});
	const renderedRowCount = isListingRows ? Math.min(visibleCount, visibleEntries.length) : 0;
	useEffect(() => {
		// 顶轨上的孪生组头只是卡头的副本、不列行：它不报，免得覆盖行内分区已渐进加载的行数。
		if (rendersGroupHeaderRailEntry) return;
		onRenderedRowCountChange?.(section.id, renderedRowCount);
	}, [onRenderedRowCountChange, renderedRowCount, rendersGroupHeaderRailEntry, section.id]);
	// 分区卸载（换分组、分区隐藏）时撤回上报：下次挂载重新从首批行数起算，不按残留的大行数轮询一轮。
	useEffect(() => {
		if (rendersGroupHeaderRailEntry) return;
		return () => onRenderedRowCountChange?.(section.id, null);
	}, [onRenderedRowCountChange, rendersGroupHeaderRailEntry, section.id]);
	if (section.entries.length === 0 && sectionPresentation.hiddenWhenEmpty) return null;

	const count =
		section.id === "topics"
			? (section.entryGroups?.reduce((n, g) => n + g.entries.length, 0) ?? 0)
			: (sectionPresentation.describeCount?.(
					section.entries,
					isStacked ? "stacked" : "home_page_column",
					model.nowMs,
				) ?? section.entries.length);
	const toggleExpanded =
		headerNavigation?.onToggleExpanded ?? (() => model.setSectionExpanded(section.id, !isExpanded));
	const recentFilterPopover =
		sectionPresentation.hasRecentFilterControls && isStacked ? (
			<ViewingSystemRecentSectionFilterPopover model={model} headerPresentation={headerPresentation} />
		) : undefined;
	const isSectionColumnCollapsed = !isStacked && !isListingRows;
	const header = isStacked ? (
		<FocusViewGroupHeader
			presentation={headerPresentation}
			title={sectionPresentation.title}
			count={count}
			icon={sectionPresentation.icon}
			isExpanded={sectionPresentation.isCollapsible ? isExpanded : undefined}
			isExpansionDisabled={section.id === "running" && section.entries.length === 0}
			onToggleExpanded={sectionPresentation.isCollapsible ? toggleExpanded : undefined}
			onJumpToSection={headerNavigation?.onJumpToSection}
			actions={
				section.id === "topics" && model.topicMap ? (
					<Tooltip content="话题地图" side="top">
						<button
							type="button"
							aria-label="话题地图"
							className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded text-accent hover:bg-surface-3"
							onClick={() => model.topicMap?.show()}
						>
							<Network size={13} aria-hidden="true" />
						</button>
					</Tooltip>
				) : (
					recentFilterPopover
				)
			}
		/>
	) : (
		<ViewingSystemHomePageColumnHeader
			title={sectionPresentation.title}
			icon={sectionPresentation.icon}
			count={count}
			isCollapsible={sectionPresentation.isCollapsible && !sectionPresentation.alwaysListsRowsInHomePageColumn}
			isExpanded={isListingRows}
			onToggleExpanded={toggleExpanded}
		/>
	);
	const hiddenPreviewRowCount =
		isStacked && isListingRows && sectionPresentation.previewRowLimitInFocusView !== undefined
			? section.entries.length - visibleEntries.length
			: 0;
	const showsPreviewToggle =
		isStacked &&
		isListingRows &&
		sectionPresentation.previewRowLimitInFocusView !== undefined &&
		// 「Show less」只在条目确实多于预览上限时有意义：取消置顶降回上限内后不再显示。
		section.entries.length > sectionPresentation.previewRowLimitInFocusView &&
		(hiddenPreviewRowCount > 0 || model.showsAllPinnedEntries);
	const rows = visibleEntries.slice(0, visibleCount);
	const showsEmptyText =
		isListingRows &&
		!section.entryGroups?.length &&
		section.entries.length === 0 &&
		sectionPresentation.emptyText !== "";
	const isRecentWorktreeFilterStillChecking =
		sectionPresentation.hasRecentFilterControls &&
		(model.recentTaskWorktreeChangesFilterPendingCount > 0 ||
			model.recentTaskWorktreeChangesFilterUnavailableCount > 0);
	const hasBody =
		(section.id === "topics" && isListingRows && Boolean(section.entryGroups?.length)) ||
		rows.length > 0 ||
		showsEmptyText ||
		showsPreviewToggle ||
		hasMore;
	const renderedEntryKeys = new Set(
		rows.map(({ workspaceId, entry }) => buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId)),
	);
	const renderedEntryGroups = section.entryGroups
		?.map((group) => ({
			...group,
			allRows: group.entries,
			pinnedEntryCount: group.entries.length,
			entries: group.entries.filter(({ workspaceId, entry }) =>
				renderedEntryKeys.has(buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId)),
			),
		}))
		.filter(
			(group) =>
				group.entries.length > 0 ||
				(section.id === "topics" && isListingRows && model.topicMap?.collapsed.has(group.id)),
		);
	const renderedRows = renderedEntryGroups
		? renderedEntryGroups.map((group) => (
				<div
					key={group.id}
					data-viewing-system-initiative-row-group={group.id}
					className="flex min-w-0 flex-col gap-0.5"
				>
					{section.id === "topics" && model.topicMap ? (
						<TopicHeading
							map={model.topicMap}
							id={group.id}
							title={group.title}
							rows={group.allRows}
							now={model.nowMs}
						/>
					) : (
						<div className="flex min-w-0 items-baseline gap-1.5 px-2 pb-0.5 pt-1.5 text-[11px] text-text-secondary">
							<span className="truncate font-medium text-text-primary" title={group.title}>
								{group.title}
							</span>
							<span className="shrink-0 tabular-nums">{group.pinnedEntryCount}</span>
							{group.dueEntryCount > 0 ? (
								<span
									role="img"
									className="inline-flex shrink-0 items-center gap-0.5 text-status-orange"
									aria-label={`需 revisit ${group.dueEntryCount}`}
									title={`需 revisit ${group.dueEntryCount} 项`}
								>
									<BellRing size={10} aria-hidden="true" />
									<span>{group.dueEntryCount}</span>
								</span>
							) : null}
						</div>
					)}
					{group.entries.map((entryInProject) => renderRowInHostingScrollContainer(entryInProject, section.id))}
				</div>
			))
		: rows.map((entryInProject) => renderRowInHostingScrollContainer(entryInProject, section.id));
	return (
		<ViewingSystemSectionFrame
			sectionId={section.id}
			rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
			focusedCardContent={focusedCardContent}
			presentation={presentation}
			sectionScrollContainerBinding={sectionScrollContainerBinding}
			isSectionColumnCollapsed={isSectionColumnCollapsed}
			header={header}
			controls={
				sectionPresentation.hasRecentFilterControls && !isStacked && isListingRows ? (
					<ViewingSystemRecentSectionFilterControls model={model} />
				) : null
			}
		>
			{hasBody || !isStacked ? (
				<>
					{renderedRows}
					{hasMore ? (
						<LoadMoreTasksSentinel
							ref={loadMoreSentinelRef}
							remainingCount={remainingCount}
							onReveal={revealMore}
						/>
					) : null}
					{showsEmptyText && !isRecentWorktreeFilterStillChecking ? (
						<div className="px-2 py-1.5 text-xs text-text-tertiary">{sectionPresentation.emptyText}</div>
					) : null}
					{showsPreviewToggle ? (
						<button
							type="button"
							onClick={() => model.setShowsAllPinnedEntries(!model.showsAllPinnedEntries)}
							className="flex cursor-pointer items-center justify-center gap-1 rounded-md border-none bg-transparent py-1 text-xs text-text-tertiary hover:bg-surface-3 hover:text-text-secondary"
						>
							{model.showsAllPinnedEntries ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
							{model.showsAllPinnedEntries ? "Show less" : `Show ${hiddenPreviewRowCount} more`}
						</button>
					) : null}
				</>
			) : null}
		</ViewingSystemSectionFrame>
	);
}
