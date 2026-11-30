import * as Popover from "@radix-ui/react-popover";
import type {
	CrossProjectTaskSwitcherEntryInProject,
	CrossProjectTaskSwitcherRecentTaskStageFilter,
	CrossProjectTaskSwitcherRemainingSectionOrderingMode,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { isCrossProjectTaskSwitcherEntryPreparingAgentStartup } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import {
	Activity,
	Archive,
	ChevronDown,
	ChevronRight,
	ChevronUp,
	Flame,
	History,
	Pin,
	SlidersHorizontal,
	TimerReset,
	UnfoldHorizontal,
} from "lucide-react";
import type {
	MutableRefObject,
	ReactElement,
	ReactNode,
	PointerEvent as ReactPointerEvent,
	UIEvent as ReactUIEvent,
} from "react";
import { Children } from "react";
import type { CrossProjectTaskSwitcherTaskRowSection } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row";
import { CrossProjectTaskSwitcherRecentProjectMultiSelectFilter } from "@/components/detail-panels/cross-project-task-switcher-recent-project-multi-select-filter";
import { FocusViewGroupHeader } from "@/components/detail-panels/focus-view-group-header";
import { useFocusViewPinnedSectionOwnScrollbarSlot } from "@/components/detail-panels/focus-view-group-header-rails";
import type { FocusViewGroupHeaderPresentation } from "@/components/detail-panels/stage-header-rail-geometry";
import { BOARD_TASK_GROUP_HEADER_HEIGHT_PX } from "@/components/task-group-header-geometry";
import { cn } from "@/components/ui/cn";
import { NativeSelect } from "@/components/ui/native-select";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { getTaskGroupSemanticColorStyle } from "@/data/task-group-semantic-color-style";
import type { CrossProjectRecentlyActiveTaskSwitcherSectionsModel } from "@/hooks/use-cross-project-recently-active-task-switcher-sections";
import { collectVisibleCrossProjectTaskSwitcherSectionEntries } from "@/state/cross-project-task-switcher-focus-view-visible-task-rows";

/**
 * 同一组分区（docs/context-cross-project-recently-active-task-switcher.md）的两种呈现：
 * - stacked_section_in_focus_view_left_column_panel：Focus View 左栏面板里自上而下堆叠，整个面板一个滚动容器。
 *   Pinned 可折叠、默认露 5 条；Running 遵循 localStorage 里的收起偏好。
 * - section_column_on_board_scope_all_projects_home_page：All projects 首页横排成列，每列的内容容器自己滚动。
 *   Pinned 全量显示、不折叠；Running 始终列出行。
 * Cache warm 与 Recent 默认展开；两种呈现共用展开态，首页收起时呈现窄列。
 */
export type CrossProjectTaskSwitcherSectionBlockPresentation =
	| "stacked_section_in_focus_view_left_column_panel"
	| "section_column_on_board_scope_all_projects_home_page";

const REMAINING_SECTION_ORDERING_MODE_LABELS: Record<CrossProjectTaskSwitcherRemainingSectionOrderingMode, string> = {
	most_recently_touched_by_conversation_progress_or_user_open_or_description_edit: "Recently touched",
	most_recent_conversation_progress_only: "Conversation progress",
};

/**
 * 首页列呈现时，这一列的滚动容器就是分区的内容容器本身（行是它的直接子节点），由列容器持有 ref、
 * hover 原地展开与滚动位置记忆。堆叠呈现不给：整个面板才是滚动容器。
 */
export interface CrossProjectTaskSwitcherSectionColumnScrollContainerBinding {
	sectionColumnScrollContainerRef: MutableRefObject<HTMLDivElement | null>;
	onSectionColumnScroll: (event: ReactUIEvent<HTMLDivElement>) => void;
	onSectionColumnPointerEnter: () => void;
	onSectionColumnPointerLeave: (event: ReactPointerEvent<HTMLDivElement>) => void;
	// 记下沿这一列 React 子树传播的 pointerdown：卡上弹出的 portal 弹窗（DOM 在 body 下）里的按下不算「列外按下」。
	onSectionColumnPointerDownCapture: (event: ReactPointerEvent<HTMLDivElement>) => void;
}

interface CrossProjectTaskSwitcherSectionHeaderNavigation {
	onJumpToSection: () => void;
	onToggleExpanded?: () => void;
}

export interface CrossProjectTaskSwitcherSectionBlockProps {
	waitingSection?: "waiting_automatic_recovery" | "waiting_owned_background_work";
	headerNavigation?: CrossProjectTaskSwitcherSectionHeaderNavigation;
	rendersGroupHeaderRailEntry?: boolean;
	headerPresentation?: FocusViewGroupHeaderPresentation;
	focusedCardContent?: ReactNode;
	sectionBlockPresentation: CrossProjectTaskSwitcherSectionBlockPresentation;
	sectionsModel: CrossProjectRecentlyActiveTaskSwitcherSectionsModel;
	// 已绑定到这一区所在滚动容器的 hover 原地展开（见 use-cross-project-task-switcher-section-row-rendering-shared-across-scroll-containers）。
	renderRowInHostingScrollContainer: (
		entryInProject: CrossProjectTaskSwitcherEntryInProject,
		section: CrossProjectTaskSwitcherTaskRowSection,
	) => ReactElement;
	sectionColumnScrollContainerBinding?: CrossProjectTaskSwitcherSectionColumnScrollContainerBinding;
	/** 只在 Focus View 保留这一定位行，不改变分组数量或持久化展开偏好。 */
	focusedTaskRowToKeepMounted?: { entryKey: string; section: CrossProjectTaskSwitcherTaskRowSection } | null;
}

function CrossProjectTaskSwitcherSectionFrame({
	header,
	controls,
	children,
	testIdSuffix,
	sectionBlockPresentation,
	sectionColumnScrollContainerBinding,
	isSectionColumnCollapsed = false,
	rendersGroupHeaderRailEntry = false,
	focusedCardContent,
}: {
	header: ReactNode;
	controls?: ReactNode;
	children?: ReactNode;
	testIdSuffix: string;
	sectionBlockPresentation: CrossProjectTaskSwitcherSectionBlockPresentation;
	sectionColumnScrollContainerBinding?: CrossProjectTaskSwitcherSectionColumnScrollContainerBinding;
	isSectionColumnCollapsed?: boolean;
	rendersGroupHeaderRailEntry?: boolean;
	focusedCardContent?: ReactNode;
}): ReactElement {
	const pinnedScrollbarSlot = useFocusViewPinnedSectionOwnScrollbarSlot();
	const taskGroupSemanticColorStyle = getTaskGroupSemanticColorStyle(testIdSuffix.replaceAll("-", "_"));
	const reservesPinnedScrollbarSlot =
		testIdSuffix === "pinned" && sectionBlockPresentation === "stacked_section_in_focus_view_left_column_panel";
	if (rendersGroupHeaderRailEntry)
		return (
			<section
				className="kb-task-group min-w-0"
				style={taskGroupSemanticColorStyle}
				data-focus-view-group-header-rail-entry={testIdSuffix.replaceAll("-", "_")}
			>
				{header}
				{focusedCardContent}
			</section>
		);
	if (sectionBlockPresentation === "section_column_on_board_scope_all_projects_home_page") {
		return (
			<section
				className={cn(
					"kb-task-group flex min-h-0 flex-col",
					isSectionColumnCollapsed ? "w-10 shrink-0" : "min-w-[260px] flex-1 basis-0",
				)}
				style={taskGroupSemanticColorStyle}
				data-testid={`cross-project-task-switcher-section-${testIdSuffix}`}
				data-verification-anchor={`cross-project-task-switcher-section:${testIdSuffix}`}
			>
				{/* 列 header 固定在滚动区之外。 */}
				<div
					style={isSectionColumnCollapsed ? undefined : { height: BOARD_TASK_GROUP_HEADER_HEIGHT_PX }}
					className={cn(
						"kb-task-group-header flex",
						isSectionColumnCollapsed ? "min-h-0 flex-1" : "shrink-0 items-center gap-2 px-2",
					)}
				>
					{header}
				</div>
				{controls}
				<div
					ref={sectionColumnScrollContainerBinding?.sectionColumnScrollContainerRef}
					onScroll={sectionColumnScrollContainerBinding?.onSectionColumnScroll}
					onPointerEnter={sectionColumnScrollContainerBinding?.onSectionColumnPointerEnter}
					onPointerLeave={sectionColumnScrollContainerBinding?.onSectionColumnPointerLeave}
					onPointerDownCapture={sectionColumnScrollContainerBinding?.onSectionColumnPointerDownCapture}
					// overflow-anchor: none —— 与 Focus View 左栏同理，异步快照不触发浏览器滚动锚定补偿。
					// 这个容器的可视区也是悬浮卡片定位、向上避让与内部滚动的边界。
					className={cn(
						"flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto overscroll-contain px-0.5 pb-1.5 [overflow-anchor:none]",
						isSectionColumnCollapsed && "hidden",
					)}
					data-testid={`cross-project-task-switcher-section-column-scroll-container-${testIdSuffix}`}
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
				testIdSuffix === "pinned"
					? "ml-0.5 mr-[calc(2px+var(--kb-focus-view-column-scrollbar-width,0px))] mt-1 min-h-0 max-h-[50%]"
					: "shrink-0",
			)}
			style={taskGroupSemanticColorStyle}
			data-focus-view-group-section-id={testIdSuffix.replaceAll("-", "_")}
			data-testid={`cross-project-task-switcher-section-${testIdSuffix}`}
			data-verification-anchor={`cross-project-task-switcher-section:${testIdSuffix}`}
		>
			{header}
			{controls}
			{Children.toArray(children).length > 0 ? (
				<div
					ref={(element) => {
						if (reservesPinnedScrollbarSlot) pinnedScrollbarSlot.ref(element);
						const scrollContainerRef = sectionColumnScrollContainerBinding?.sectionColumnScrollContainerRef;
						if (scrollContainerRef) scrollContainerRef.current = element;
					}}
					style={reservesPinnedScrollbarSlot ? pinnedScrollbarSlot.style : undefined}
					onScroll={sectionColumnScrollContainerBinding?.onSectionColumnScroll}
					onPointerEnter={sectionColumnScrollContainerBinding?.onSectionColumnPointerEnter}
					onPointerLeave={sectionColumnScrollContainerBinding?.onSectionColumnPointerLeave}
					onPointerDownCapture={sectionColumnScrollContainerBinding?.onSectionColumnPointerDownCapture}
					className={cn(
						"flex flex-col gap-0.5 px-0.5 pb-1.5 empty:hidden",
						testIdSuffix === "pinned" && "min-h-0 overflow-y-auto overscroll-contain",
					)}
				>
					{children}
				</div>
			) : null}
		</section>
	);
}

function CrossProjectTaskSwitcherSectionTitle({ title, count }: { title: string; count: ReactNode }): ReactElement {
	return (
		<>
			<span className="truncate text-sm font-semibold text-text-primary">{title}</span>
			<span className="text-xs text-text-tertiary">{count}</span>
		</>
	);
}

/** 同一展开动作在首页窄列与竖排组头中使用一致的键盘和可访问语义。 */
function CrossProjectTaskSwitcherSectionExpansionButton({
	title,
	count,
	isExpanded,
	setIsExpanded,
	isSectionColumnCollapsed,
	isStackedSection = false,
	headerNavigation,
	headerPresentation,
	icon,
	actions,
}: {
	title: string;
	count: number;
	isExpanded: boolean;
	setIsExpanded: (expanded: boolean) => void;
	isSectionColumnCollapsed: boolean;
	isStackedSection?: boolean;
	headerNavigation?: CrossProjectTaskSwitcherSectionHeaderNavigation;
	headerPresentation?: FocusViewGroupHeaderPresentation;
	icon?: ReactNode;
	actions?: ReactNode;
}): ReactElement {
	if (isStackedSection)
		return (
			<FocusViewGroupHeader
				presentation={headerPresentation}
				title={title}
				count={count}
				icon={icon}
				isExpanded={isExpanded}
				onToggleExpanded={headerNavigation?.onToggleExpanded ?? (() => setIsExpanded(!isExpanded))}
				onJumpToSection={headerNavigation?.onJumpToSection}
				actions={actions}
			/>
		);
	return (
		<button
			type="button"
			onClick={() => setIsExpanded(!isExpanded)}
			aria-expanded={isExpanded}
			aria-label={`${isExpanded ? "Collapse" : "Expand"} ${title}`}
			className={cn(
				"flex min-w-0 flex-1 cursor-pointer border-none bg-transparent text-left text-inherit rounded-md hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent",
				isSectionColumnCollapsed ? "min-h-0 flex-col items-center gap-2 py-3" : "h-8 items-center gap-2",
			)}
		>
			{isSectionColumnCollapsed ? (
				<>
					<UnfoldHorizontal size={14} aria-hidden className="shrink-0 text-text-secondary" />
					<span className="text-xs text-text-tertiary">{count}</span>
					<span className="text-sm font-semibold text-text-primary whitespace-nowrap [writing-mode:vertical-rl]">
						{title}
					</span>
				</>
			) : (
				<>
					{isExpanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
					<CrossProjectTaskSwitcherSectionTitle title={title} count={count} />
				</>
			)}
		</button>
	);
}

/** Pinned 区（可与下面重复）。没有置顶时整区不渲染。 */
export function CrossProjectTaskSwitcherPinnedSectionBlock({
	sectionBlockPresentation,
	sectionsModel,
	renderRowInHostingScrollContainer,
	sectionColumnScrollContainerBinding,
	focusedTaskRowToKeepMounted,
	headerNavigation,
	rendersGroupHeaderRailEntry,
	focusedCardContent,
	headerPresentation,
}: CrossProjectTaskSwitcherSectionBlockProps): ReactElement | null {
	const {
		sections,
		showsAllPinnedEntries,
		setShowsAllPinnedEntries,
		isPinnedSectionCollapsed,
		setIsPinnedSectionCollapsed,
	} = sectionsModel;
	if (sections.pinnedEntries.length === 0) {
		return null;
	}
	if (sectionBlockPresentation === "section_column_on_board_scope_all_projects_home_page") {
		// 首页一列放得下：全量显示、不折叠，也不读左栏的折叠 / 只露 5 条偏好。
		return (
			<CrossProjectTaskSwitcherSectionFrame
				rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
				focusedCardContent={focusedCardContent}
				testIdSuffix="pinned"
				sectionBlockPresentation={sectionBlockPresentation}
				sectionColumnScrollContainerBinding={sectionColumnScrollContainerBinding}
				header={
					<>
						<Pin size={13} className="shrink-0 text-accent" />
						<CrossProjectTaskSwitcherSectionTitle title="Pinned" count={sections.pinnedEntries.length} />
					</>
				}
			>
				{sections.pinnedEntries.map((entryInProject) =>
					renderRowInHostingScrollContainer(entryInProject, "pinned"),
				)}
			</CrossProjectTaskSwitcherSectionFrame>
		);
	}
	const visiblePinnedEntries = collectVisibleCrossProjectTaskSwitcherSectionEntries(
		sections.pinnedEntries,
		"pinned",
		sectionsModel,
		focusedTaskRowToKeepMounted,
		true,
	);
	const hiddenPinnedEntryCount = sections.pinnedEntries.length - visiblePinnedEntries.length;
	return (
		<CrossProjectTaskSwitcherSectionFrame
			rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
			focusedCardContent={focusedCardContent}
			testIdSuffix="pinned"
			sectionBlockPresentation={sectionBlockPresentation}
			sectionColumnScrollContainerBinding={sectionColumnScrollContainerBinding}
			header={
				<FocusViewGroupHeader
					presentation={headerPresentation}
					title="Pinned"
					count={sections.pinnedEntries.length}
					icon={<Pin size={13} className="text-accent" />}
					isExpanded={!isPinnedSectionCollapsed}
					onToggleExpanded={
						headerNavigation?.onToggleExpanded ?? (() => setIsPinnedSectionCollapsed(!isPinnedSectionCollapsed))
					}
					onJumpToSection={headerNavigation?.onJumpToSection}
				/>
			}
		>
			{visiblePinnedEntries.length === 0 ? null : (
				<>
					{visiblePinnedEntries.map((entryInProject) =>
						renderRowInHostingScrollContainer(entryInProject, "pinned"),
					)}
					{!isPinnedSectionCollapsed && (hiddenPinnedEntryCount > 0 || showsAllPinnedEntries) ? (
						<button
							type="button"
							onClick={() => setShowsAllPinnedEntries(!showsAllPinnedEntries)}
							className="flex cursor-pointer items-center justify-center gap-1 rounded-md border-none bg-transparent py-1 text-xs text-text-tertiary hover:bg-surface-3 hover:text-text-secondary"
						>
							{showsAllPinnedEntries ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
							{showsAllPinnedEntries ? "Show less" : `Show ${hiddenPinnedEntryCount} more`}
						</button>
					) : null}
				</>
			)}
		</CrossProjectTaskSwitcherSectionFrame>
	);
}

/** Running 区：agent 正持有回合的任务。堆叠呈现默认收起，首页列始终列出。 */
export function CrossProjectTaskSwitcherRunningSectionBlock({
	sectionBlockPresentation,
	sectionsModel,
	renderRowInHostingScrollContainer,
	sectionColumnScrollContainerBinding,
	focusedTaskRowToKeepMounted,
	headerNavigation,
	rendersGroupHeaderRailEntry,
	focusedCardContent,
	headerPresentation,
}: CrossProjectTaskSwitcherSectionBlockProps): ReactElement {
	const { sections, isRunningSectionExpanded, setIsRunningSectionExpanded } = sectionsModel;
	const startupCount = sections.runningEntries.filter(({ entry }) =>
		isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry),
	).length;
	const runningCount = (
		<>
			{sections.runningEntries.length - startupCount} 运行中{startupCount > 0 ? ` · ${startupCount} 正在启动` : ""}
		</>
	);

	if (sectionBlockPresentation === "section_column_on_board_scope_all_projects_home_page") {
		return (
			<CrossProjectTaskSwitcherSectionFrame
				rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
				focusedCardContent={focusedCardContent}
				testIdSuffix="running"
				sectionBlockPresentation={sectionBlockPresentation}
				sectionColumnScrollContainerBinding={sectionColumnScrollContainerBinding}
				header={
					<>
						<Activity size={13} className="shrink-0 text-status-blue" />
						<CrossProjectTaskSwitcherSectionTitle title="Running" count={runningCount} />
					</>
				}
			>
				{sections.runningEntries.length > 0 ? (
					sections.runningEntries.map((entryInProject) =>
						renderRowInHostingScrollContainer(entryInProject, "running"),
					)
				) : (
					<div className="px-2 py-1.5 text-xs text-text-tertiary">No agents running.</div>
				)}
			</CrossProjectTaskSwitcherSectionFrame>
		);
	}
	return (
		<CrossProjectTaskSwitcherSectionFrame
			rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
			focusedCardContent={focusedCardContent}
			testIdSuffix="running"
			sectionBlockPresentation={sectionBlockPresentation}
			header={
				<FocusViewGroupHeader
					presentation={headerPresentation}
					title="Running"
					count={
						<span title={`${sections.runningEntries.length - startupCount} 运行中，${startupCount} 正在启动`}>
							{sections.runningEntries.length}
							{startupCount > 0 ? ` · 启动 ${startupCount}` : ""}
						</span>
					}
					icon={<Activity size={13} className="text-status-blue" />}
					isExpanded={isRunningSectionExpanded}
					isExpansionDisabled={sections.runningEntries.length === 0}
					onToggleExpanded={
						headerNavigation?.onToggleExpanded ?? (() => setIsRunningSectionExpanded(!isRunningSectionExpanded))
					}
					onJumpToSection={headerNavigation?.onJumpToSection}
				/>
			}
		>
			{collectVisibleCrossProjectTaskSwitcherSectionEntries(
				sections.runningEntries,
				"running",
				sectionsModel,
				focusedTaskRowToKeepMounted,
				true,
			).map((entryInProject) => renderRowInHostingScrollContainer(entryInProject, "running"))}
		</CrossProjectTaskSwitcherSectionFrame>
	);
}

/** 等待分组仅在有任务时显示，始终展开。 */
export function CrossProjectTaskSwitcherWaitingSectionBlock({
	waitingSection = "waiting_automatic_recovery",
	sectionBlockPresentation,
	sectionsModel,
	renderRowInHostingScrollContainer,
	sectionColumnScrollContainerBinding,
	headerNavigation,
	rendersGroupHeaderRailEntry,
	focusedCardContent,
	headerPresentation,
}: CrossProjectTaskSwitcherSectionBlockProps): ReactElement | null {
	const isOwnedBackgroundWork = waitingSection === "waiting_owned_background_work";
	const entries = isOwnedBackgroundWork
		? sectionsModel.sections.ownedBackgroundWorkWaitingEntries
		: sectionsModel.sections.automaticRecoveryWaitingEntries;
	const title = isOwnedBackgroundWork ? "等待所属后台工作" : "等待自动恢复";
	if (entries.length === 0) return null;
	return (
		<CrossProjectTaskSwitcherSectionFrame
			rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
			focusedCardContent={focusedCardContent}
			testIdSuffix={waitingSection.replaceAll("_", "-")}
			sectionBlockPresentation={sectionBlockPresentation}
			sectionColumnScrollContainerBinding={sectionColumnScrollContainerBinding}
			header={
				sectionBlockPresentation === "stacked_section_in_focus_view_left_column_panel" ? (
					<FocusViewGroupHeader
						presentation={headerPresentation}
						title={title}
						icon={<TimerReset size={13} className="text-status-orange" />}
						count={entries.length}
						onJumpToSection={headerNavigation?.onJumpToSection}
					/>
				) : (
					<CrossProjectTaskSwitcherSectionTitle title={title} count={entries.length} />
				)
			}
		>
			{entries.map((entry) => renderRowInHostingScrollContainer(entry, waitingSection))}
		</CrossProjectTaskSwitcherSectionFrame>
	);
}

/** Cache warm · your turn 区：按失效时刻升序，支持独立展开与收起。 */
export function CrossProjectTaskSwitcherPromptCacheWarmAwaitingUserSectionBlock({
	sectionBlockPresentation,
	sectionsModel,
	renderRowInHostingScrollContainer,
	sectionColumnScrollContainerBinding,
	focusedTaskRowToKeepMounted,
	headerNavigation,
	rendersGroupHeaderRailEntry,
	focusedCardContent,
	headerPresentation,
}: CrossProjectTaskSwitcherSectionBlockProps): ReactElement {
	const { sections, isPromptCacheWarmSectionExpanded, setIsPromptCacheWarmSectionExpanded } = sectionsModel;
	const isSectionColumnCollapsed =
		sectionBlockPresentation === "section_column_on_board_scope_all_projects_home_page" &&
		!isPromptCacheWarmSectionExpanded;
	return (
		<CrossProjectTaskSwitcherSectionFrame
			rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
			focusedCardContent={focusedCardContent}
			testIdSuffix="prompt-cache-warm"
			sectionBlockPresentation={sectionBlockPresentation}
			sectionColumnScrollContainerBinding={sectionColumnScrollContainerBinding}
			isSectionColumnCollapsed={isSectionColumnCollapsed}
			header={
				<>
					{!isSectionColumnCollapsed &&
					sectionBlockPresentation !== "stacked_section_in_focus_view_left_column_panel" ? (
						<Flame size={13} aria-hidden className="shrink-0 text-status-orange" />
					) : null}
					<CrossProjectTaskSwitcherSectionExpansionButton
						headerPresentation={headerPresentation}
						headerNavigation={headerNavigation}
						title="Cache warm · your turn"
						icon={<Flame size={13} className="text-status-orange" />}
						count={sections.promptCacheWarmAwaitingUserEntries.length}
						isExpanded={isPromptCacheWarmSectionExpanded}
						setIsExpanded={setIsPromptCacheWarmSectionExpanded}
						isSectionColumnCollapsed={isSectionColumnCollapsed}
						isStackedSection={sectionBlockPresentation === "stacked_section_in_focus_view_left_column_panel"}
					/>
				</>
			}
		>
			{isPromptCacheWarmSectionExpanded && sections.promptCacheWarmAwaitingUserEntries.length === 0 ? (
				<div className="px-2 py-1.5 text-xs text-text-tertiary">No warm prompt caches waiting on you.</div>
			) : (
				collectVisibleCrossProjectTaskSwitcherSectionEntries(
					sections.promptCacheWarmAwaitingUserEntries,
					"prompt_cache_warm",
					sectionsModel,
					focusedTaskRowToKeepMounted,
					sectionBlockPresentation === "stacked_section_in_focus_view_left_column_panel",
				).map((entryInProject) => renderRowInHostingScrollContainer(entryInProject, "prompt_cache_warm"))
			)}
		</CrossProjectTaskSwitcherSectionFrame>
	);
}

const RECENT_TASK_STAGE_FILTER_LABELS: Record<
	Exclude<CrossProjectTaskSwitcherRecentTaskStageFilter, "moved_out_to_peer_instance">,
	string
> = {
	in_progress_and_review: "In progress / Review",
	backlog: "Backlog",
	validation: "Validation",
	done: "已结案",
};

// 「已迁出」不是 Stage（见 section-assignment）：放在阶段项之后，只在时间窗与项目筛选内确有已迁出的卡、
// 或它已被选中时出现——从不迁移的人看不到它，已选中的也总能点掉。
const RECENT_MOVED_OUT_TO_PEER_INSTANCE_FILTER: CrossProjectTaskSwitcherRecentTaskStageFilter =
	"moved_out_to_peer_instance";

/** Recent：阶段筛选取并集，排序不改变候选集合，可按需扩展到 30 天。 */
export function CrossProjectTaskSwitcherRemainingRecentSectionBlock({
	sectionBlockPresentation,
	sectionsModel,
	renderRowInHostingScrollContainer,
	sectionColumnScrollContainerBinding,
	focusedTaskRowToKeepMounted,
	headerNavigation,
	rendersGroupHeaderRailEntry,
	focusedCardContent,
	headerPresentation,
}: CrossProjectTaskSwitcherSectionBlockProps): ReactElement {
	const {
		sections,
		remainingSectionOrderingMode,
		setRemainingSectionOrderingMode,
		isRecentSectionExpanded,
		setIsRecentSectionExpanded,
		selectedRecentTaskStageFilters,
		setSelectedRecentTaskStageFilters,
		showsOnlyRecentTasksWithWorktreeChanges,
		setShowsOnlyRecentTasksWithWorktreeChanges,
		recentTaskWorktreeChangesFilterPendingCount,
		recentTaskWorktreeChangesFilterUnavailableCount,
		extendedActivityHorizonLoadState,
		requestEntriesWithinExtendedActivityHorizon,
	} = sectionsModel;
	const entries = sections.remainingSection.entries;
	const movedOutToPeerInstanceCandidateCount = sections.remainingSection.movedOutToPeerInstanceCandidateCount;
	const isRecentMovedOutFilterSelected = selectedRecentTaskStageFilters.includes(
		RECENT_MOVED_OUT_TO_PEER_INSTANCE_FILTER,
	);
	const isSectionColumnCollapsed =
		sectionBlockPresentation === "section_column_on_board_scope_all_projects_home_page" && !isRecentSectionExpanded;
	const filterButtonClassName = (isSelected: boolean) =>
		cn(
			"cursor-pointer rounded-md border px-2 py-1 text-[11px] focus-visible:outline-2 focus-visible:outline-accent",
			isSelected
				? "border-accent bg-accent/15 text-text-primary"
				: "border-border bg-surface-2 text-text-secondary hover:bg-surface-3",
		);
	const recentFilterControls = (
		<div className="flex shrink-0 flex-col gap-2 border-b border-border px-2 pb-2">
			<div className="flex flex-wrap items-center gap-2">
				<NativeSelect
					size="sm"
					aria-label="Order recent tasks by"
					title={
						remainingSectionOrderingMode === "most_recent_conversation_progress_only"
							? "按对话进展倒序；无对话记录的任务排在末尾，并按 Description 更新时间倒序。"
							: "按对话进展、最近打开或 Description 更新时间中的最新时间倒序。"
					}
					containerClassName="min-w-0"
					value={remainingSectionOrderingMode}
					onChange={(event) =>
						setRemainingSectionOrderingMode(
							event.target.value as CrossProjectTaskSwitcherRemainingSectionOrderingMode,
						)
					}
				>
					{Object.entries(REMAINING_SECTION_ORDERING_MODE_LABELS).map(([mode, label]) => (
						<option key={mode} value={mode}>
							{label}
						</option>
					))}
				</NativeSelect>
				<CrossProjectTaskSwitcherRecentProjectMultiSelectFilter
					projectOptions={sectionsModel.recentProjectFilterOptions}
					selectedProjectWorkspaceIds={sectionsModel.selectedRecentProjectWorkspaceIds}
					onSelectedProjectWorkspaceIdsChange={sectionsModel.setSelectedRecentProjectWorkspaceIds}
				/>
			</div>
			<div role="group" aria-label="Filter recent tasks by stage" className="flex flex-wrap gap-1">
				<button
					type="button"
					aria-pressed={selectedRecentTaskStageFilters.length === 0}
					onClick={() => setSelectedRecentTaskStageFilters([])}
					className={filterButtonClassName(selectedRecentTaskStageFilters.length === 0)}
				>
					All
				</button>
				{Object.entries(RECENT_TASK_STAGE_FILTER_LABELS).map(([filter, label]) => {
					const stageFilter = filter as CrossProjectTaskSwitcherRecentTaskStageFilter;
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
							{label}
						</button>
					);
				})}
				{isRecentMovedOutFilterSelected || movedOutToPeerInstanceCandidateCount > 0 ? (
					<button
						type="button"
						aria-pressed={isRecentMovedOutFilterSelected}
						title="已迁到另一台实例的卡（只读；迁移后的卡在对方实例上）。默认不显示，与其他阶段项取并集。"
						onClick={() =>
							setSelectedRecentTaskStageFilters(
								isRecentMovedOutFilterSelected
									? selectedRecentTaskStageFilters.filter(
											(selectedFilter) => selectedFilter !== RECENT_MOVED_OUT_TO_PEER_INSTANCE_FILTER,
										)
									: [...selectedRecentTaskStageFilters, RECENT_MOVED_OUT_TO_PEER_INSTANCE_FILTER],
							)
						}
						className={filterButtonClassName(isRecentMovedOutFilterSelected)}
					>
						已迁出 <span className="tabular-nums">{movedOutToPeerInstanceCandidateCount}</span>
					</button>
				) : null}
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
	const activeRecentConditionCount =
		selectedRecentTaskStageFilters.length +
		sectionsModel.selectedRecentProjectWorkspaceIds.length +
		Number(showsOnlyRecentTasksWithWorktreeChanges) +
		Number(remainingSectionOrderingMode === "most_recent_conversation_progress_only");
	const recentFilterPopover = (
		<Popover.Root>
			<Tooltip content={`Recent 筛选与排序，${activeRecentConditionCount} 项生效`} side="top">
				<Popover.Trigger asChild>
					<button
						type="button"
						aria-label={`Recent 筛选与排序，${activeRecentConditionCount} 项生效`}
						className={cn(
							"inline-flex items-center gap-1 rounded-sm text-xs text-text-secondary hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent",
							headerPresentation === "compact" ? "h-5 w-5 justify-center" : "h-6 px-1",
						)}
					>
						<SlidersHorizontal size={14} />
						{headerPresentation !== "compact" ? (
							<span className="tabular-nums">{activeRecentConditionCount}</span>
						) : null}
					</button>
				</Popover.Trigger>
			</Tooltip>
			<Popover.Portal>
				<Popover.Content
					aria-label="Recent 筛选与排序"
					align="end"
					sideOffset={4}
					data-mobile-focus-view-idle-collapse-suspension=""
					className="z-50 max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-md border border-border-bright bg-surface-1 p-2 text-text-primary"
				>
					{recentFilterControls}
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
	return (
		<CrossProjectTaskSwitcherSectionFrame
			rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
			focusedCardContent={focusedCardContent}
			testIdSuffix="remaining"
			sectionBlockPresentation={sectionBlockPresentation}
			sectionColumnScrollContainerBinding={sectionColumnScrollContainerBinding}
			isSectionColumnCollapsed={isSectionColumnCollapsed}
			header={
				<>
					{!isSectionColumnCollapsed &&
					sectionBlockPresentation !== "stacked_section_in_focus_view_left_column_panel" ? (
						<History size={13} aria-hidden className="shrink-0 text-text-secondary" />
					) : null}
					<CrossProjectTaskSwitcherSectionExpansionButton
						headerPresentation={headerPresentation}
						headerNavigation={headerNavigation}
						title="Recent"
						icon={<History size={13} className="text-text-secondary" />}
						actions={recentFilterPopover}
						count={entries.length}
						isExpanded={isRecentSectionExpanded}
						setIsExpanded={setIsRecentSectionExpanded}
						isSectionColumnCollapsed={isSectionColumnCollapsed}
						isStackedSection={sectionBlockPresentation === "stacked_section_in_focus_view_left_column_panel"}
					/>
				</>
			}
			controls={
				sectionBlockPresentation === "section_column_on_board_scope_all_projects_home_page" &&
				isRecentSectionExpanded
					? recentFilterControls
					: null
			}
		>
			{isRecentSectionExpanded &&
			entries.length === 0 &&
			recentTaskWorktreeChangesFilterPendingCount === 0 &&
			recentTaskWorktreeChangesFilterUnavailableCount === 0 ? (
				<div className="px-2 py-1.5 text-xs text-text-tertiary">No recent tasks match these filters.</div>
			) : (
				collectVisibleCrossProjectTaskSwitcherSectionEntries(
					entries,
					"remaining",
					sectionsModel,
					focusedTaskRowToKeepMounted,
					sectionBlockPresentation === "stacked_section_in_focus_view_left_column_panel",
				).map((entryInProject) => renderRowInHostingScrollContainer(entryInProject, "remaining"))
			)}
			{!isRecentSectionExpanded || extendedActivityHorizonLoadState === "loaded" ? null : (
				<button
					type="button"
					onClick={requestEntriesWithinExtendedActivityHorizon}
					disabled={extendedActivityHorizonLoadState === "loading"}
					className="mt-1 flex cursor-pointer items-center justify-center gap-1.5 rounded-md border-none bg-transparent py-1 text-xs text-text-tertiary hover:bg-surface-3 hover:text-text-secondary disabled:cursor-default"
				>
					{extendedActivityHorizonLoadState === "loading" ? <Spinner size={12} /> : null}
					{extendedActivityHorizonLoadState === "failed"
						? "Could not load older tasks · Retry"
						: "Show older (last 30 days)"}
				</button>
			)}
		</CrossProjectTaskSwitcherSectionFrame>
	);
}

/** 搁置优先于其他归属，默认收起；定位到该组时仍保留唯一焦点卡。 */
export function CrossProjectTaskSwitcherShelvedSectionBlock({
	sectionBlockPresentation,
	sectionsModel,
	renderRowInHostingScrollContainer,
	sectionColumnScrollContainerBinding,
	focusedTaskRowToKeepMounted,
	headerNavigation,
	rendersGroupHeaderRailEntry,
	focusedCardContent,
	headerPresentation,
}: CrossProjectTaskSwitcherSectionBlockProps): ReactElement {
	const { sections, isShelvedSectionExpanded, setIsShelvedSectionExpanded } = sectionsModel;
	const isSectionColumnCollapsed =
		sectionBlockPresentation === "section_column_on_board_scope_all_projects_home_page" && !isShelvedSectionExpanded;
	const entries = collectVisibleCrossProjectTaskSwitcherSectionEntries(
		sections.shelvedEntries,
		"shelved",
		sectionsModel,
		focusedTaskRowToKeepMounted,
		true,
	);
	return (
		<CrossProjectTaskSwitcherSectionFrame
			rendersGroupHeaderRailEntry={rendersGroupHeaderRailEntry}
			focusedCardContent={focusedCardContent}
			testIdSuffix="shelved"
			sectionBlockPresentation={sectionBlockPresentation}
			sectionColumnScrollContainerBinding={sectionColumnScrollContainerBinding}
			isSectionColumnCollapsed={isSectionColumnCollapsed}
			header={
				<CrossProjectTaskSwitcherSectionExpansionButton
					headerPresentation={headerPresentation}
					headerNavigation={headerNavigation}
					title="Shelved"
					icon={<Archive size={13} className="text-text-secondary" />}
					count={sections.shelvedEntries.length}
					isExpanded={isShelvedSectionExpanded}
					setIsExpanded={setIsShelvedSectionExpanded}
					isSectionColumnCollapsed={isSectionColumnCollapsed}
					isStackedSection={sectionBlockPresentation === "stacked_section_in_focus_view_left_column_panel"}
				/>
			}
		>
			{entries.map((entryInProject) => renderRowInHostingScrollContainer(entryInProject, "shelved"))}
			{isShelvedSectionExpanded && entries.length === 0 ? (
				<div className="px-2 py-1.5 text-xs text-text-secondary">没有搁置任务。</div>
			) : null}
		</CrossProjectTaskSwitcherSectionFrame>
	);
}
