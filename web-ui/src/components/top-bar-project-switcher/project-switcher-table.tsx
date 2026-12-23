import { Activity, Bell, Clock, Hash, LayoutList } from "lucide-react";
import type { ProjectSwitcherRow } from "@/components/top-bar-project-switcher/project-switcher-row-ordering";
import type { ProjectSwitcherTableColumnVisibility } from "@/components/top-bar-project-switcher/project-switcher-table-column-definitions";
import { ProjectSwitcherTableRow } from "@/components/top-bar-project-switcher/project-switcher-table-row";
import { Tooltip } from "@/components/ui/tooltip";
import type { ProjectNumericSlotGroupNumber } from "@/hooks/use-project-numeric-slot-group-assignments";

export function ProjectSwitcherTable({
	boardScopeAllProjectsPseudoRow,
	rows,
	currentProjectId,
	activeRowIndex,
	columnVisibility,
	nowEpochMs,
	projectNameByNumericSlotGroupNumber,
	onSelectProject,
	onActiveRowIndexChange,
	onAssignProjectToNumericSlotGroupNumber,
	onClearNumericSlotGroupNumber,
}: {
	// 首行「All projects」伪行（Board Scope）；被过滤掉时为 null。它占键盘高亮索引的第 0 行，
	// 下面的 activeRowIndex / onActiveRowIndexChange 只按项目行计（调用方负责换算）。
	boardScopeAllProjectsPseudoRow: React.ReactElement | null;
	rows: readonly ProjectSwitcherRow[];
	currentProjectId: string | null;
	activeRowIndex: number;
	columnVisibility: ProjectSwitcherTableColumnVisibility;
	nowEpochMs: number;
	projectNameByNumericSlotGroupNumber: ReadonlyMap<ProjectNumericSlotGroupNumber, string>;
	onSelectProject: (projectId: string) => void;
	onActiveRowIndexChange: (rowIndex: number) => void;
	onAssignProjectToNumericSlotGroupNumber: (
		slotNumber: ProjectNumericSlotGroupNumber,
		targetProjectId: string,
	) => void;
	onClearNumericSlotGroupNumber: (slotNumber: ProjectNumericSlotGroupNumber) => void;
}): React.ReactElement {
	// 2 = 必有列（项目名 + Live），其余额外列按各自可见性计入，空态行的 colSpan 才不会串列。
	const visibleColumnCount =
		2 +
		(columnVisibility.numeric_slot_group ? 1 : 0) +
		(columnVisibility.awaiting_user_task_count ? 1 : 0) +
		(columnVisibility.task_distribution_badges ? 1 : 0) +
		(columnVisibility.last_visited ? 1 : 0);

	return (
		// 宽表必须在自己的容器里横向滚动，绝不能让 popover 面板本身横向滚动。
		<div className="overflow-x-auto">
			<table className="w-full border-collapse text-left">
				<thead>
					<tr className="text-[10px] font-medium uppercase tracking-[0.02em] text-text-tertiary">
						<th scope="col" className="px-2 pb-1 font-medium">
							Project
						</th>
						{columnVisibility.numeric_slot_group ? (
							<th scope="col" className="px-2 pb-1 font-medium">
								<Tooltip content="Slot" side="top">
									<span className="inline-flex items-center">
										<Hash size={12} aria-hidden="true" />
										<span className="sr-only">Slot</span>
									</span>
								</Tooltip>
							</th>
						) : null}
						<th scope="col" className="px-2 pb-1 text-center font-medium">
							<Tooltip content="Live (tasks with a live agent)" side="top">
								<span className="inline-flex items-center justify-center">
									<Activity size={12} aria-hidden="true" />
									<span className="sr-only">Live</span>
								</span>
							</Tooltip>
						</th>
						{columnVisibility.awaiting_user_task_count ? (
							<th scope="col" className="px-2 pb-1 text-center font-medium">
								<Tooltip content="Awaiting you" side="top">
									<span className="inline-flex items-center justify-center">
										<Bell size={12} aria-hidden="true" />
										<span className="sr-only">Awaiting you</span>
									</span>
								</Tooltip>
							</th>
						) : null}
						{columnVisibility.task_distribution_badges ? (
							<th scope="col" className="px-2 pb-1 font-medium">
								<Tooltip content="Tasks" side="top">
									<span className="inline-flex items-center">
										<LayoutList size={12} aria-hidden="true" />
										<span className="sr-only">Tasks</span>
									</span>
								</Tooltip>
							</th>
						) : null}
						{columnVisibility.last_visited ? (
							<th scope="col" className="px-2 pb-1 text-right font-medium">
								<Tooltip content="Last visited" side="top">
									<span className="inline-flex items-center justify-end">
										<Clock size={12} aria-hidden="true" />
										<span className="sr-only">Last visited</span>
									</span>
								</Tooltip>
							</th>
						) : null}
					</tr>
				</thead>
				<tbody>
					{boardScopeAllProjectsPseudoRow}
					{rows.length === 0 ? (
						<tr>
							<td colSpan={visibleColumnCount} className="px-2 py-3 text-[13px] text-text-tertiary">
								No matching projects
							</td>
						</tr>
					) : (
						rows.map((row, rowIndex) => (
							<ProjectSwitcherTableRow
								key={row.project.id}
								row={row}
								isCurrentProject={row.project.id === currentProjectId}
								isActiveRow={rowIndex === activeRowIndex}
								columnVisibility={columnVisibility}
								nowEpochMs={nowEpochMs}
								projectNameByNumericSlotGroupNumber={projectNameByNumericSlotGroupNumber}
								onSelectProject={onSelectProject}
								onActivateRow={() => onActiveRowIndexChange(rowIndex)}
								onAssignProjectToNumericSlotGroupNumber={onAssignProjectToNumericSlotGroupNumber}
								onClearNumericSlotGroupNumber={onClearNumericSlotGroupNumber}
							/>
						))
					)}
				</tbody>
			</table>
		</div>
	);
}
