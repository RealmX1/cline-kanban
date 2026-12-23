import {
	type CrossProjectTaskSwitcherEntryInProject,
	isCrossProjectTaskSwitcherEntryCountedAsLiveRunning,
	isCrossProjectTaskSwitcherEntryInterruptedMidWork,
	isCrossProjectTaskSwitcherEntryPreparingAgentStartup,
	resolveRunningTaskEntryQuietState,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import type { ViewingSystemSectionId } from "@runtime-viewing-system-task-section-grouping";
import {
	Activity,
	AlertOctagon,
	AlertTriangle,
	Archive,
	ArrowUpRight,
	Flame,
	History,
	Hourglass,
	LoaderCircle,
	Moon,
	Pin,
	TimerReset,
} from "lucide-react";
import type { ReactNode } from "react";
import { ColumnIndicator } from "@/components/ui/column-indicator";

/**
 * 统一任务视图（docs/viewing-system-scope-grouping-and-activity-window.md）各分区的呈现声明：只按分区 ID 查表，
 * 不按「范围 × 分组」组合分支。分区成员与顺序由 core 的分组纯函数给出，这里只决定怎么画。
 *
 * 行上的信息原则上由条目事实决定（缓存倒计时看条目自己的缓存估计、Codex 核验提示看条目是否在运行）；
 * 只有「与分区标题重复」或「只对副本行有意义」的信息才在这里按分区声明。
 */
export interface ViewingSystemSectionPresentation {
	title: string;
	icon: ReactNode;
	// 分区默认展开（用户没改过时）。展开态按分区 ID 统一持久化，Focus View 竖排与首页列共用。
	defaultExpanded: boolean;
	// 可否折叠：不可折叠的分区始终列出行（等待分区）。
	isCollapsible: boolean;
	// 首页列始终列出行、不收成窄列（首页一列放得下；展开态只作用于 Focus View 竖排）。
	alwaysListsRowsInHomePageColumn: boolean;
	// 没有条目时整个分区不渲染；否则显示 emptyText。
	hiddenWhenEmpty: boolean;
	emptyText: string;
	// Focus View 竖排时默认只露前几条（「Show N more」展开全部）。
	previewRowLimitInFocusView?: number;
	// 行上显示阶段标签：分区本身不是阶段，且成员跨阶段（Pinned / Shelved / 已迁出）。
	rowsShowStageLabel: boolean;
	// 副本分区（Pinned）：行上不挂验证锚点（锚点在主行）、不画「已置顶」小标、显示置顶理由与编辑入口。
	rowsAreCopiesOfMainRows: boolean;
	// Recent 自带阶段多选与工作树筛选（Action 分组的「其余」分区）。
	hasRecentFilterControls: boolean;
	// 计数的写法；缺省为条目数。
	describeCount?: (
		entries: readonly CrossProjectTaskSwitcherEntryInProject[],
		presentation: "stacked" | "home_page_column",
		nowMs?: number,
	) => ReactNode;
}

function describeRunningSectionCount(
	entries: readonly CrossProjectTaskSwitcherEntryInProject[],
	presentation: "stacked" | "home_page_column",
	nowMs = Date.now(),
): ReactNode {
	let startupCount = 0;
	let quietCount = 0;
	for (const { workspaceId, entry } of entries) {
		if (isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry, workspaceId)) {
			startupCount += 1;
		} else if (resolveRunningTaskEntryQuietState(entry, nowMs).isQuiet) {
			quietCount += 1;
		}
	}
	const activeCount = entries.length - startupCount - quietCount;
	if (presentation === "home_page_column") {
		if (quietCount > 0) {
			return (
				<span
					title={`${activeCount} 活跃运行，${quietCount} 静默（超过 15 分钟无有效对话推进），${startupCount} 正在启动`}
				>
					{`${activeCount} 活跃 · ${quietCount} 静默${startupCount > 0 ? ` · ${startupCount} 启动中` : ""}`}
				</span>
			);
		}
		return `${entries.length - startupCount} 运行中${startupCount > 0 ? ` · ${startupCount} 正在启动` : ""}`;
	}
	if (quietCount > 0) {
		return (
			<span
				className="inline-flex items-center gap-1.5"
				title={`${activeCount} 活跃运行，${quietCount} 静默（超过 15 分钟无有效对话推进），${startupCount} 正在启动`}
			>
				<span>{entries.length}</span>
				<span className="inline-flex items-center gap-0.5 text-status-blue">
					<Activity size={10} aria-hidden="true" />
					<span className="sr-only"> 活跃 </span>
					<span>{activeCount}</span>
				</span>
				<span className="inline-flex items-center gap-0.5 text-status-orange">
					<Moon size={10} aria-hidden="true" />
					<span className="sr-only"> 静默 </span>
					<span>{quietCount}</span>
				</span>
				{startupCount > 0 ? (
					<span className="inline-flex items-center gap-0.5 text-text-secondary">
						<LoaderCircle size={10} aria-hidden="true" />
						<span className="sr-only"> 启动中 </span>
						<span>{startupCount}</span>
					</span>
				) : null}
			</span>
		);
	}
	return (
		<span
			className="inline-flex items-center gap-1.5"
			title={`${entries.length - startupCount} 运行中，${startupCount} 正在启动`}
		>
			<span>{entries.length}</span>
			{startupCount > 0 ? (
				<span className="inline-flex items-center gap-0.5 text-text-secondary">
					<LoaderCircle size={10} aria-hidden="true" />
					<span className="sr-only"> 启动中 </span>
					<span>{startupCount}</span>
				</span>
			) : null}
		</span>
	);
}

function describeStageSectionCountWithRuntimeBreakdown(
	entries: readonly CrossProjectTaskSwitcherEntryInProject[],
	_presentation: "stacked" | "home_page_column",
	nowMs = Date.now(),
): ReactNode {
	let runningCount = 0;
	let quietCount = 0;
	let startingCount = 0;
	let interruptedCount = 0;
	for (const { workspaceId, entry } of entries) {
		if (isCrossProjectTaskSwitcherEntryCountedAsLiveRunning(entry, nowMs, workspaceId)) {
			runningCount += 1;
			if (isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry, workspaceId)) {
				startingCount += 1;
			} else if (resolveRunningTaskEntryQuietState(entry, nowMs).isQuiet) {
				quietCount += 1;
			}
		} else if (isCrossProjectTaskSwitcherEntryInterruptedMidWork(entry)) {
			interruptedCount += 1;
		}
	}
	if (runningCount === 0 && interruptedCount === 0) {
		return entries.length;
	}
	const activeRunningCount = runningCount - quietCount - startingCount;
	const tooltipParts = [`共 ${entries.length} 个任务`];
	if (runningCount > 0) {
		tooltipParts.push(
			quietCount > 0 || startingCount > 0
				? `${runningCount} 个运行中（${activeRunningCount} 活跃 / ${quietCount} 静默${startingCount > 0 ? ` / ${startingCount} 启动中` : ""}）`
				: `${runningCount} 个运行中`,
		);
	}
	if (interruptedCount > 0) {
		tooltipParts.push(`${interruptedCount} 个工作中途被打断`);
	}
	return (
		<span className="inline-flex items-center gap-1.5" title={tooltipParts.join("，")}>
			<span>{entries.length}</span>
			{runningCount > 0 ? (
				<span
					className="inline-flex items-center gap-0.5 text-status-blue"
					data-stage-section-running-count={runningCount}
				>
					<Activity size={10} aria-hidden="true" />
					<span className="sr-only"> 运行中 </span>
					<span>{runningCount}</span>
				</span>
			) : null}
			{interruptedCount > 0 ? (
				<span
					className="inline-flex items-center gap-0.5 text-status-red"
					data-stage-section-interrupted-count={interruptedCount}
				>
					<AlertOctagon size={10} aria-hidden="true" />
					<span className="sr-only"> 中断 </span>
					<span>{interruptedCount}</span>
				</span>
			) : null}
		</span>
	);
}

function stageSectionPresentation(
	title: string,
	columnId: "backlog" | "in_progress" | "review" | "validation" | "trash",
	overrides: Partial<ViewingSystemSectionPresentation> = {},
): ViewingSystemSectionPresentation {
	return {
		title,
		icon: <ColumnIndicator columnId={columnId} size={12} />,
		defaultExpanded: true,
		isCollapsible: true,
		alwaysListsRowsInHomePageColumn: false,
		hiddenWhenEmpty: false,
		emptyText: "No tasks.",
		rowsShowStageLabel: false,
		rowsAreCopiesOfMainRows: false,
		hasRecentFilterControls: false,
		...overrides,
	};
}

export const VIEWING_SYSTEM_SECTION_PRESENTATION: Record<ViewingSystemSectionId, ViewingSystemSectionPresentation> = {
	topics: {
		...stageSectionPresentation("话题", "in_progress"),
		icon: <Activity size={13} className="text-accent" />,
		rowsShowStageLabel: true,
		emptyText: "当前筛选下没有任务",
	},
	pinned: {
		title: "Pinned",
		icon: <Pin size={13} className="text-accent" />,
		defaultExpanded: true,
		isCollapsible: true,
		alwaysListsRowsInHomePageColumn: true,
		hiddenWhenEmpty: true,
		emptyText: "",
		previewRowLimitInFocusView: 5,
		rowsShowStageLabel: true,
		rowsAreCopiesOfMainRows: true,
		hasRecentFilterControls: false,
	},
	running: {
		title: "Running",
		icon: <Activity size={13} className="text-status-blue" />,
		defaultExpanded: false,
		isCollapsible: true,
		alwaysListsRowsInHomePageColumn: true,
		hiddenWhenEmpty: false,
		emptyText: "No agents running.",
		rowsShowStageLabel: false,
		rowsAreCopiesOfMainRows: false,
		hasRecentFilterControls: false,
		describeCount: describeRunningSectionCount,
	},
	waiting_automatic_recovery: {
		title: "等待自动恢复",
		icon: <TimerReset size={13} className="text-status-orange" />,
		defaultExpanded: true,
		isCollapsible: false,
		alwaysListsRowsInHomePageColumn: true,
		hiddenWhenEmpty: true,
		emptyText: "",
		rowsShowStageLabel: false,
		rowsAreCopiesOfMainRows: false,
		hasRecentFilterControls: false,
	},
	waiting_owned_background_work: {
		title: "等待所属后台工作",
		icon: <Hourglass size={13} className="text-status-purple" />,
		defaultExpanded: true,
		isCollapsible: false,
		alwaysListsRowsInHomePageColumn: true,
		hiddenWhenEmpty: true,
		emptyText: "",
		rowsShowStageLabel: false,
		rowsAreCopiesOfMainRows: false,
		hasRecentFilterControls: false,
	},
	interrupted: {
		title: "Interrupted",
		icon: <AlertTriangle size={13} className="text-status-red" />,
		defaultExpanded: true,
		isCollapsible: true,
		alwaysListsRowsInHomePageColumn: true,
		hiddenWhenEmpty: true,
		emptyText: "",
		rowsShowStageLabel: true,
		rowsAreCopiesOfMainRows: false,
		hasRecentFilterControls: false,
	},
	prompt_cache_warm: {
		title: "Cache warm · your turn",
		icon: <Flame size={13} className="text-status-orange" />,
		defaultExpanded: true,
		isCollapsible: true,
		alwaysListsRowsInHomePageColumn: false,
		hiddenWhenEmpty: false,
		emptyText: "No warm prompt caches waiting on you.",
		rowsShowStageLabel: false,
		rowsAreCopiesOfMainRows: false,
		hasRecentFilterControls: false,
	},
	remaining: {
		title: "Recent",
		icon: <History size={13} className="text-text-secondary" />,
		defaultExpanded: true,
		isCollapsible: true,
		alwaysListsRowsInHomePageColumn: false,
		hiddenWhenEmpty: false,
		emptyText: "No recent tasks match these filters.",
		rowsShowStageLabel: false,
		rowsAreCopiesOfMainRows: false,
		hasRecentFilterControls: true,
	},
	backlog: stageSectionPresentation("Backlog", "backlog"),
	in_progress: stageSectionPresentation("In Progress", "in_progress", {
		describeCount: describeStageSectionCountWithRuntimeBreakdown,
	}),
	review: stageSectionPresentation("Review", "review", {
		describeCount: describeStageSectionCountWithRuntimeBreakdown,
	}),
	validation: stageSectionPresentation("Validation", "validation", {
		describeCount: describeStageSectionCountWithRuntimeBreakdown,
	}),
	trash: stageSectionPresentation("Done", "trash", { defaultExpanded: false }),
	shelved: {
		title: "Shelved",
		icon: <Archive size={13} className="text-text-secondary" />,
		defaultExpanded: false,
		isCollapsible: true,
		alwaysListsRowsInHomePageColumn: false,
		hiddenWhenEmpty: false,
		emptyText: "没有搁置任务。",
		rowsShowStageLabel: true,
		rowsAreCopiesOfMainRows: false,
		hasRecentFilterControls: false,
	},
	peer_moved_out: {
		title: "已迁出",
		icon: <ArrowUpRight size={13} className="text-text-secondary" />,
		defaultExpanded: false,
		isCollapsible: true,
		alwaysListsRowsInHomePageColumn: false,
		hiddenWhenEmpty: true,
		emptyText: "",
		rowsShowStageLabel: true,
		rowsAreCopiesOfMainRows: false,
		hasRecentFilterControls: false,
	},
};

// 测试 ID 与验证锚点的后缀沿用旧写法（下划线换连字符）：`cross-project-task-switcher-section-<suffix>`。
export function viewingSystemSectionTestIdSuffix(sectionId: ViewingSystemSectionId): string {
	return sectionId.replaceAll("_", "-");
}
