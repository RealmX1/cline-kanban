// 任务告警与失败历史：会话告警、异常退出、自动续跑、回收失败、worktree 改动没能恢复等，新到旧。
// 这些原因在 summary 上都是单槽、toast 几秒就消失；档案把每一次都留下来（见 src/task-incident-event-archive/）。
// 只读：不提供任何会改变任务状态的操作；Done 卡的只读工作台同样可用。
import * as Popover from "@radix-ui/react-popover";
import { RotateCw, TriangleAlert } from "lucide-react";
import { type ReactElement, useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { useTaskIncidentHistory } from "@/hooks/use-task-incident-history";
import type { RuntimeTaskIncidentEvent, RuntimeTaskIncidentEventSeverity } from "@/runtime/types";

const TASK_INCIDENT_KIND_LABEL: Readonly<Record<string, string>> = {
	session_warning_raised: "会话告警",
	session_warning_changed: "会话告警（原因变化）",
	session_warning_cleared: "告警清除",
	session_review_reason_entered: "转入审查",
	session_process_exited_nonzero: "异常退出",
	session_liveness_failed: "启动或运行失败",
	session_liveness_interrupted: "会话中断",
	session_connection_retry_started: "连接中断，开始重试",
	session_connection_retry_ended: "连接重试结束",
	automatic_failure_continuation_phase_changed: "自动失败续跑",
	session_runtime_reclamation_failed: "会话回收失败",
	native_conversation_persistence_observation_changed: "对话未落进 agent 存储",
	native_conversation_held_by_harness_background_session: "对话被后台会话占用",
	task_worktree_saved_changes_restore_failed: "保存的改动没能恢复",
	board_card_automatic_move_abandoned: "自动挪列放弃",
	task_message_injection_outcome_persistence_failed: "投递结果写入失败",
	incident_events_suppressed_by_rate_limit: "告警过多，已合并",
};

const TASK_INCIDENT_SEVERITY_TONE_CLASS: Readonly<Record<RuntimeTaskIncidentEventSeverity, string>> = {
	error: "bg-status-red/10 text-status-red",
	warning: "bg-status-orange/10 text-status-orange",
	info: "bg-surface-2 text-text-secondary",
};

function TaskIncidentHistoryEntryRow({ entry }: { entry: RuntimeTaskIncidentEvent }): ReactElement {
	const [isDetailsExpanded, setIsDetailsExpanded] = useState(false);
	const hasDetails = Object.keys(entry.details).length > 0;
	return (
		<article className="space-y-1 rounded-md border border-border bg-surface-1 px-2.5 py-2 text-xs">
			<header className="flex flex-wrap items-center gap-1.5 text-[11px]">
				<span className={`rounded px-1.5 py-0.5 font-medium ${TASK_INCIDENT_SEVERITY_TONE_CLASS[entry.severity]}`}>
					{TASK_INCIDENT_KIND_LABEL[entry.kind] ?? entry.kind}
				</span>
				{entry.code ? <span className="text-text-secondary">{entry.code}</span> : null}
				<time className="text-text-tertiary" dateTime={new Date(entry.occurredAt).toISOString()}>
					{new Date(entry.occurredAt).toLocaleString()}
				</time>
				{entry.agentId ? <span className="text-text-tertiary">· {entry.agentId}</span> : null}
				{entry.conversationSessionId && entry.conversationSessionId !== entry.taskId ? (
					<span className="text-text-tertiary">· 侧会话 {entry.conversationSessionId}</span>
				) : null}
			</header>
			<p className="whitespace-pre-wrap break-words text-text-primary">{entry.message}</p>
			{hasDetails ? (
				<>
					<button
						type="button"
						className="cursor-pointer text-[11px] text-accent-2 hover:underline"
						onClick={() => setIsDetailsExpanded((value) => !value)}
					>
						{isDetailsExpanded ? "收起详情" : "展开详情"}
					</button>
					{isDetailsExpanded ? (
						<pre className="max-h-48 overflow-auto rounded bg-surface-2 px-2 py-1 text-[11px] text-text-secondary">
							{JSON.stringify(entry.details, null, 2)}
						</pre>
					) : null}
				</>
			) : null}
		</article>
	);
}

export function TaskIncidentHistoryPanel({
	workspaceId,
	taskId,
}: {
	workspaceId: string | null;
	/** 卡片 task ID：侧会话的告警也归到宿主卡片下。 */
	taskId: string;
}): ReactElement {
	const queryIdentity = JSON.stringify([workspaceId, taskId]);
	const [visibleIdentity, setVisibleIdentity] = useState<string | null>(null);
	const isVisible = visibleIdentity === queryIdentity;
	useEffect(() => setVisibleIdentity(null), [queryIdentity]);
	const { entries, totalCount, hasOlderEntries, errorMessage, isLoading, refresh, loadOlder } = useTaskIncidentHistory(
		{ workspaceId, taskId, isVisible },
	);
	const countSuffix = totalCount !== null ? `（${totalCount}）` : "";
	return (
		<Popover.Root open={isVisible} onOpenChange={(open) => setVisibleIdentity(open ? queryIdentity : null)}>
			<Popover.Trigger asChild>
				<button
					type="button"
					aria-label={isVisible ? "收起告警与失败记录" : "展开告警与失败记录"}
					className="inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-sm px-2 text-xs text-text-secondary hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent max-[769px]:h-11 max-[769px]:w-11 max-[769px]:px-0"
				>
					<TriangleAlert size={14} />
					<span className="max-[769px]:hidden">告警{countSuffix}</span>
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					aria-label="告警与失败记录"
					align="start"
					sideOffset={4}
					data-mobile-focus-view-idle-collapse-suspension=""
					className="z-50 max-h-[min(70dvh,var(--radix-popover-content-available-height))] w-[32rem] max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain rounded-md border border-border-bright bg-surface-1 text-text-primary max-[769px]:[&_button]:min-h-11 max-[769px]:[&_button]:min-w-11"
				>
					<div className="flex items-center justify-between px-3 py-1 text-xs">
						<span>告警与失败记录{countSuffix}</span>
						<Button
							variant="ghost"
							size="xs"
							icon={<RotateCw size={12} />}
							disabled={isLoading}
							onClick={() => void refresh()}
							aria-label="刷新告警与失败记录"
						/>
					</div>
					<div className="space-y-2 border-t border-border px-3 py-2">
						{errorMessage ? <p className="text-xs text-status-red">读取失败：{errorMessage}</p> : null}
						{entries === null ? (
							<p className="text-xs text-text-secondary">正在读取告警与失败记录…</p>
						) : entries.length === 0 && !errorMessage ? (
							<p className="text-xs text-text-secondary">这个任务还没有记录过告警或失败。</p>
						) : (
							entries.map((entry) => <TaskIncidentHistoryEntryRow key={entry.eventId} entry={entry} />)
						)}
						{hasOlderEntries ? (
							<Button variant="ghost" size="xs" disabled={isLoading} onClick={() => void loadOlder()}>
								加载更早的记录
							</Button>
						) : null}
					</div>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
