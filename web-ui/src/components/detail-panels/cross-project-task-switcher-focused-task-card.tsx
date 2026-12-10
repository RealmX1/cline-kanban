import type { ReactNode } from "react";
import { FOCUS_VIEW_TASK_GROUP_HEADER_HEIGHT_PX } from "@/components/task-group-header-geometry";
import { cn } from "@/components/ui/cn";
import { ColumnIndicator } from "@/components/ui/column-indicator";
import { resolveBoardColumnTitle } from "@/data/board-data";
import type { CardSelection } from "@/types";

/** 分组外聚焦任务保底壳体：与列表行 / 组内 Sticky 统一走默认缩略行，支持悬浮展开与手动展开收起。 */
export function CrossProjectTaskSwitcherFocusedTaskCard({
	selection,
	projectName,
	focusedTaskRow,
	isKeptExpandedInList = false,
}: {
	selection: CardSelection | null;
	projectName: string;
	focusedTaskRow: ReactNode | null;
	isKeptExpandedInList?: boolean;
}) {
	return (
		<section
			className={cn(
				"flex min-w-0 flex-col rounded-sm border border-border bg-surface-1",
				isKeptExpandedInList ? "min-h-0 max-h-full" : "shrink-0",
			)}
			aria-label="当前聚焦任务"
		>
			<div
				style={{ height: FOCUS_VIEW_TASK_GROUP_HEADER_HEIGHT_PX }}
				className="flex shrink-0 items-center gap-1.5 border-b border-border/70 bg-surface-2/40 px-1.5 text-[11px] text-text-secondary"
			>
				<span className="shrink-0 font-semibold text-text-primary">当前聚焦任务</span>
				<span className="min-w-0 truncate" title={projectName}>
					{projectName}
				</span>
				{selection ? (
					<span className="ml-auto inline-flex shrink-0 items-center gap-1">
						<ColumnIndicator columnId={selection.column.id} size={11} />
						{resolveBoardColumnTitle(selection.column.id)}
					</span>
				) : null}
			</div>
			<div
				className={cn(
					"min-w-0 px-0.5 py-0.5",
					isKeptExpandedInList && "min-h-0 overflow-y-auto overscroll-contain",
				)}
			>
				{focusedTaskRow ?? (
					<div role="status" className="px-2 py-1.5 text-xs text-text-secondary">
						正在加载目标任务…
					</div>
				)}
			</div>
		</section>
	);
}
