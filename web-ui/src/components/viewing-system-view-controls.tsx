import * as Popover from "@radix-ui/react-popover";
import type {
	ViewingSystemActivityWindow,
	ViewingSystemGroupingMode,
	ViewingSystemTimeOrderedSectionOrderingMode,
} from "@runtime-viewing-system-task-section-grouping";
import { LayoutList } from "lucide-react";
import type { ReactElement } from "react";
import { InitiativeManagerDialog } from "@/components/initiative-manager-dialog";
import { viewingSystemViewControlsAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import type { ViewingSystemModel } from "@/hooks/use-viewing-system-model";

/**
 * 统一任务视图的 View 控件（docs/viewing-system-scope-grouping-and-activity-window.md）：分组模式、时间窗、
 * 按时间排序分区的排序方式。三者与项目范围平行，切范围不会改变它们。
 */

const GROUPING_MODE_LABELS: Record<ViewingSystemGroupingMode, { text: string; shortText: string; title: string }> = {
	task_stage_grouping: {
		text: "Stage",
		shortText: "Stage",
		title: "按任务阶段分组：Backlog / In Progress / Review / Validation / Done",
	},
	topic_grouping: { text: "Topic", shortText: "Topic", title: "按话题查看任务状态和跨组关系" },
	action_grouping: {
		text: "Action",
		shortText: "Action",
		title: "按要做的事分组：Running / 等待 / Cache warm · your turn / Recent",
	},
};

const ACTIVITY_WINDOW_LABELS: Record<ViewingSystemActivityWindow, { text: string; shortText: string }> = {
	last_7_days: { text: "7 天", shortText: "7d" },
	last_30_days: { text: "30 天", shortText: "30d" },
	all_time: { text: "全部", shortText: "All" },
};

const ORDERING_MODE_LABELS: Record<ViewingSystemTimeOrderedSectionOrderingMode, { text: string; title: string }> = {
	most_recent_conversation_progress_only: {
		text: "Conversation progress",
		title: "按对话推进倒序；没有对话记录的任务排在末尾，并按 Description 更新时间倒序。",
	},
	most_recently_touched_by_conversation_progress_or_user_open_or_description_edit: {
		text: "Recently touched",
		title: "按对话推进、最近打开或 Description 更新时间中的最新时间倒序。",
	},
};

function SegmentedChoice<TValue extends string>({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: TValue;
	options: readonly { value: TValue; text: string; title?: string }[];
	onChange: (value: TValue) => void;
}): ReactElement {
	return (
		<div className="flex flex-col gap-1">
			<span className="text-[11px] text-text-secondary">{label}</span>
			<div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1">
				{options.map((option) => (
					<button
						key={option.value}
						type="button"
						role="radio"
						aria-checked={option.value === value}
						title={option.title}
						onClick={() => onChange(option.value)}
						className={cn(
							"cursor-pointer rounded-md border px-2 py-1 text-[11px] focus-visible:outline-2 focus-visible:outline-accent",
							option.value === value
								? "border-accent bg-accent/15 text-text-primary"
								: "border-border bg-surface-2 text-text-secondary hover:bg-surface-3",
						)}
					>
						{option.text}
					</button>
				))}
			</div>
		</div>
	);
}

export function ViewingSystemViewControls({
	model,
	className,
}: {
	model: ViewingSystemModel;
	className?: string;
}): ReactElement {
	const {
		groupingMode,
		setGroupingMode,
		activityWindow,
		setActivityWindow,
		timeOrderedSectionOrderingMode,
		setTimeOrderedSectionOrderingMode,
		extendedActivityHorizonLoadState,
		retryExtendedActivityHorizonFetch,
	} = model;
	const triggerSummary = `${GROUPING_MODE_LABELS[groupingMode].shortText} · ${ACTIVITY_WINDOW_LABELS[activityWindow].shortText}`;
	return (
		<span className="inline-flex shrink-0 flex-wrap items-center gap-1">
			<Popover.Root>
				<Popover.Trigger asChild>
					<button
						type="button"
						aria-label={`View: ${GROUPING_MODE_LABELS[groupingMode].text} grouping, ${ACTIVITY_WINDOW_LABELS[activityWindow].text}`}
						data-testid="viewing-system-view-controls"
						data-verification-anchor={viewingSystemViewControlsAnchorKey()}
						data-viewing-system-grouping-mode={groupingMode}
						data-viewing-system-activity-window={activityWindow}
						className={cn(
							"inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border-bright bg-surface-2 px-1.5 text-[11px] text-text-primary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent",
							className,
						)}
					>
						{extendedActivityHorizonLoadState === "loading" ? (
							<Spinner size={11} />
						) : (
							<LayoutList size={12} aria-hidden />
						)}
						<span className="whitespace-nowrap">{triggerSummary}</span>
					</button>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content
						align="end"
						sideOffset={5}
						collisionPadding={8}
						aria-label="View options"
						data-mobile-focus-view-idle-collapse-suspension=""
						className="z-50 flex w-72 max-w-[calc(100vw-2rem)] flex-col gap-3 rounded-lg border border-border bg-surface-2 p-3 text-xs text-text-primary"
					>
						<SegmentedChoice
							label="分组"
							value={groupingMode}
							onChange={setGroupingMode}
							options={(["task_stage_grouping", "action_grouping", "topic_grouping"] as const).map((value) => ({
								value,
								text: GROUPING_MODE_LABELS[value].text,
								title: GROUPING_MODE_LABELS[value].title,
							}))}
						/>
						<div className="flex flex-col gap-1">
							<SegmentedChoice
								label="时间窗（置顶、搁置、运行中与正在启动的任务不受限）"
								value={activityWindow}
								onChange={setActivityWindow}
								options={(["last_7_days", "last_30_days", "all_time"] as const).map((value) => ({
									value,
									text: ACTIVITY_WINDOW_LABELS[value].text,
								}))}
							/>
							{extendedActivityHorizonLoadState === "loading" ? (
								<span role="status" className="inline-flex items-center gap-1.5 text-text-secondary">
									<Spinner size={12} />
									正在读取更早的任务…
								</span>
							) : extendedActivityHorizonLoadState === "failed" ? (
								<button
									type="button"
									onClick={retryExtendedActivityHorizonFetch}
									className="self-start cursor-pointer rounded-md border-none bg-transparent px-0 py-0.5 text-status-orange hover:underline"
								>
									读取更早的任务失败 · Retry
								</button>
							) : null}
						</div>
						<SegmentedChoice
							label="排序（阶段、话题与 Recent）"
							value={timeOrderedSectionOrderingMode}
							onChange={setTimeOrderedSectionOrderingMode}
							options={(
								[
									"most_recent_conversation_progress_only",
									"most_recently_touched_by_conversation_progress_or_user_open_or_description_edit",
								] as const
							).map((value) => ({
								value,
								text: ORDERING_MODE_LABELS[value].text,
								title: ORDERING_MODE_LABELS[value].title,
							}))}
						/>
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
			<InitiativeManagerDialog />
		</span>
	);
}
