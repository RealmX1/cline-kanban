import * as Popover from "@radix-ui/react-popover";
import { PenLine } from "lucide-react";
import { type ReactElement, useMemo, useState } from "react";
import type { CrossProjectRecentlyActiveTaskSwitcherHostContextValue } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { useTaskMessageDraftIndex } from "@/hooks/use-task-message-draft";
import {
	buildTaskMessageDispatchPreview,
	isTaskMessageAwaitingUserDecision,
	type TaskMessageDraftIndexEntry,
} from "@/state/task-message-draft-session";
import { formatCompactElapsedSince } from "@/utils/format-compact-elapsed";

const RECENT_DISPATCH_WINDOW_MS = 48 * 60 * 60_000;
const MAXIMUM_RECENT_DISPATCHES = 8;

interface RecoveryRow {
	rowKey: string;
	workspaceId: string;
	taskId: string;
	taskCreatedAtEpochMs: number;
	taskTitle: string;
	projectName: string | null;
	detail: string;
	elapsed: string | null;
}

function buildRecoveryRows(
	index: readonly TaskMessageDraftIndexEntry[],
	projects: CrossProjectRecentlyActiveTaskSwitcherHostContextValue["projects"],
	nowMs: number,
): { unsent: RecoveryRow[]; recentlyDispatched: RecoveryRow[] } {
	const toRow = (entry: TaskMessageDraftIndexEntry, detail: string, sinceEpochMs: number | null): RecoveryRow => {
		const project = projects.find((candidate) => candidate.id === entry.key.workspaceId);
		const currentTitle = project?.crossProjectTaskSwitcherEntries.find(
			(task) => task.taskId === entry.key.taskId && task.createdAt === entry.key.taskCreatedAtEpochMs,
		)?.title;
		return {
			rowKey: JSON.stringify(entry.key),
			workspaceId: entry.key.workspaceId,
			taskId: entry.key.taskId,
			taskCreatedAtEpochMs: entry.key.taskCreatedAtEpochMs,
			taskTitle: currentTitle || entry.taskTitle || entry.key.taskId,
			projectName: project?.name ?? null,
			detail,
			elapsed: sinceEpochMs === null ? null : formatCompactElapsedSince(sinceEpochMs, nowMs),
		};
	};
	const unsent: RecoveryRow[] = [];
	const dispatched: { row: RecoveryRow; taskIdentity: string; atEpochMs: number }[] = [];
	for (const entry of index) {
		const unsettled = entry.outgoingMessages.find(isTaskMessageAwaitingUserDecision);
		if (unsettled) {
			const label = unsettled.phase === "not_delivered" ? "没有送达" : "不确定是否送达";
			unsent.push(toRow(entry, `${label}：${buildTaskMessageDispatchPreview(unsettled.text)}`, null));
		} else if (entry.text.trim().length > 0)
			unsent.push(toRow(entry, buildTaskMessageDispatchPreview(entry.text), null));
		const latestOutgoing = entry.outgoingMessages.at(-1);
		const atEpochMs = latestOutgoing?.submittedAtEpochMs ?? entry.lastDispatch?.dispatchedAtEpochMs;
		if (atEpochMs === undefined || nowMs - atEpochMs > RECENT_DISPATCH_WINDOW_MS) continue;
		dispatched.push({
			atEpochMs,
			taskIdentity: JSON.stringify([entry.key.workspaceId, entry.key.taskId, entry.key.taskCreatedAtEpochMs]),
			row: toRow(
				entry,
				latestOutgoing
					? `发送中：${buildTaskMessageDispatchPreview(latestOutgoing.text)}`
					: entry.lastDispatch?.kind === "task_created"
						? "新建的任务"
						: (entry.lastDispatch?.textPreview ?? ""),
				atEpochMs,
			),
		});
	}
	// 同一张卡的几个会话只留最近那条。
	const seenTasks = new Set<string>();
	const recentlyDispatched = dispatched
		.sort((first, second) => second.atEpochMs - first.atEpochMs)
		.filter(({ taskIdentity }) => !seenTasks.has(taskIdentity) && seenTasks.add(taskIdentity))
		.slice(0, MAXIMUM_RECENT_DISPATCHES)
		.map(({ row }) => row);
	return { unsent, recentlyDispatched };
}

function RecoveryRows({
	heading,
	rows,
	onOpen,
}: {
	heading: string;
	rows: readonly RecoveryRow[];
	onOpen: (row: RecoveryRow) => void;
}): ReactElement | null {
	if (rows.length === 0) return null;
	return (
		<section className="flex flex-col">
			<h3 className="m-0 px-2 py-1 text-[11px] font-medium text-text-secondary">{heading}</h3>
			{rows.map((row) => (
				<button
					key={row.rowKey}
					type="button"
					className="flex w-full min-w-0 cursor-pointer flex-col gap-0.5 rounded-md px-2 py-1.5 text-left hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent max-md:min-h-11"
					onClick={() => onOpen(row)}
				>
					<span className="flex min-w-0 items-baseline gap-2 text-xs text-text-primary">
						<span className="min-w-0 flex-1 truncate">{row.taskTitle}</span>
						{row.elapsed ? (
							<span className="shrink-0 text-[11px] tabular-nums text-text-secondary">{row.elapsed}</span>
						) : null}
					</span>
					<span className="min-w-0 truncate text-[11px] text-text-secondary">
						{row.projectName ? `${row.projectName} · ` : ""}
						{row.detail}
					</span>
				</button>
			))}
		</section>
	);
}

/**
 * 任务视图顶部的找回入口：哪些卡有没发的草稿、最近把消息或新任务发给了哪些卡，点一行直接打开。
 * 不受项目范围、时间窗和分组影响：卡片被它们挡在列表外时，草稿仍要找得到。
 */
export function TaskMessageRecoveryMenu({
	host,
	className,
}: {
	host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue;
	className?: string;
}): ReactElement | null {
	const index = useTaskMessageDraftIndex();
	const [isOpen, setIsOpen] = useState(false);
	const { unsent, recentlyDispatched } = useMemo(
		() => buildRecoveryRows(index, host.projects, Date.now()),
		// 打开时重算一次，「多久以前」才是此刻的。
		[index, host.projects, isOpen],
	);
	if (unsent.length === 0 && recentlyDispatched.length === 0) return null;
	const openRow = (row: RecoveryRow) => {
		setIsOpen(false);
		host.onOpenTaskInProject(row.workspaceId, row.taskId, row.taskCreatedAtEpochMs);
	};
	return (
		<Popover.Root open={isOpen} onOpenChange={setIsOpen}>
			<Popover.Trigger asChild>
				<Button
					size="compact"
					icon={<PenLine size={12} className={cn("shrink-0", unsent.length > 0 && "text-accent")} />}
					className={cn("shrink-0 whitespace-nowrap", className)}
					data-testid="task-message-recovery-menu-trigger"
					title="没发的草稿，以及最近发出的消息和新任务"
				>
					{unsent.length > 0 ? `草稿 ${unsent.length}` : "刚发出"}
				</Button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					align="end"
					sideOffset={4}
					collisionPadding={8}
					data-testid="task-message-recovery-menu"
					className="z-50 flex max-h-[min(28rem,var(--radix-popover-content-available-height))] w-[min(22rem,calc(100vw-1rem))] flex-col gap-1 overflow-y-auto rounded-lg border border-border-bright bg-surface-1 p-1.5 shadow-xl"
				>
					<RecoveryRows heading="没发的草稿" rows={unsent} onOpen={openRow} />
					<RecoveryRows heading="刚发出" rows={recentlyDispatched} onOpen={openRow} />
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
