import type { ViewingSystemSectionEntry } from "@runtime-viewing-system-task-section-grouping";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { TopicMapModel } from "@/hooks/use-topic-map";
import { statusOf, topicColor } from "./status";

export function TopicHeading({
	map,
	id,
	title,
	rows,
	now,
}: {
	map: TopicMapModel;
	id: string;
	title: string;
	rows: readonly ViewingSystemSectionEntry[];
	now: number;
}) {
	const statuses = rows.map((row) => statusOf(row, now));
	const collapsed = map.collapsed.has(id);
	const Chevron = collapsed ? ChevronRight : ChevronDown;
	return (
		<div className="flex items-center gap-1 border-t border-border py-1 text-xs text-text-secondary">
			<button
				className="rounded p-1.5 hover:bg-surface-2"
				type="button"
				aria-label={(collapsed ? "展开" : "折叠") + title}
				aria-expanded={!collapsed}
				onClick={() => map.toggle(id)}
			>
				<Chevron size={14} />
			</button>
			<button
				type="button"
				title={`在地图中查看${title}`}
				className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-1 text-left hover:bg-surface-2"
				onClick={() => map.show(id === "new_during_display_order_lock" ? null : id)}
			>
				<span className="size-2 shrink-0 rounded-full" style={{ background: topicColor(id) }} />
				<span className="truncate font-medium text-text-primary">{title}</span>
				<span>{rows.length}</span>
				<span className="ml-auto flex gap-1 text-[10px]">
					{(["运行中", "已中断", "待处理"] as const).map((s, i) => {
						const count = statuses.filter((x) => x === s).length;
						return count > 0 ? (
							<span key={s} className={["text-status-blue", "text-status-red", "text-status-orange"][i]}>
								{["运行", "中断", "待办"][i]} {count}
							</span>
						) : null;
					})}
				</span>
			</button>
		</div>
	);
}
