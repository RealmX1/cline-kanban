import * as Popover from "@radix-ui/react-popover";
import {
	isAwaitingWorkspaceTrust,
	isCrossProjectTaskSwitcherEntryIdleReclaimed,
	isCrossProjectTaskSwitcherEntryInterruptedMidWork,
	isCrossProjectTaskSwitcherEntryReclamationFailed,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import {
	doesConversationSessionBelongToTask,
	isParkedAwaitingDispatchedBackgroundWork,
	resolveMainTaskConversationSessionId,
	resolveSessionFacets,
} from "@runtime-session-activity";
import {
	harnessFailureKind,
	resolveTaskInterruption,
	taskInterruptionLabels,
	unclaimedAgentTurnInterruption,
} from "@runtime-task-interruption";
import { AlertOctagon, Copy, Moon, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { TaskIncidentHistoryPanel } from "@/components/detail-panels/task-incident-history-panel";
import { resolveAgentDisplayName } from "@/components/ui/agent-brand-icon";
import { cn } from "@/components/ui/cn";
import { useTaskCardPortalWheelScrollForwarding } from "@/hooks/use-task-card-portal-wheel-scroll-forwarding";
import { fetchTaskInterruptionDetails } from "@/runtime/task-interruption-query";
import type {
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeTaskInterruptionDetails,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import type { BoardCard, BoardColumnId } from "@/types";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

type NoticeEntry = Parameters<typeof isCrossProjectTaskSwitcherEntryInterruptedMidWork>[0] &
	Pick<RuntimeCrossProjectTaskSwitcherEntry, "taskId" | "createdAt" | "agentId" | "agentTurnFailureType">;

export type TaskInterruptionNoticeSource = { workspaceId: string; entry: NoticeEntry };

export function hasTaskInterruptionNotice(entry: NoticeEntry) {
	return (
		isAwaitingWorkspaceTrust(entry) ||
		isCrossProjectTaskSwitcherEntryInterruptedMidWork(entry) ||
		isCrossProjectTaskSwitcherEntryIdleReclaimed(entry) ||
		isCrossProjectTaskSwitcherEntryReclamationFailed(entry)
	);
}

// 手机 Focus、关联任务预览与验收卡没有列表条目，复用运行时的主会话分类及列表门控。
export function resolveTaskCardInterruptionNotice(
	workspaceId: string | null,
	card: BoardCard,
	columnId: BoardColumnId,
	summary: RuntimeTaskSessionSummary | undefined,
	noLiveSummary = false,
): TaskInterruptionNoticeSource | null {
	if (
		!workspaceId ||
		!summary ||
		summary.taskId !== resolveMainTaskConversationSessionId(card) ||
		!doesConversationSessionBelongToTask(summary, card.id)
	)
		return null;
	const facets = resolveSessionFacets(summary);
	const lostTrust = noLiveSummary && summary.startupBlocker === "claude_workspace_trust" && facets.liveness === "live";
	const unclaimed = noLiveSummary && (facets.turnOwner === "agent" || lostTrust);
	const displayFacets = unclaimed
		? ({ turnOwner: "user", liveness: "interrupted", userTurnKind: "interrupted" } as const)
		: facets;
	const interruption = lostTrust
		? resolveTaskInterruption({ ...summary, ...displayFacets })
		: unclaimed
			? unclaimedAgentTurnInterruption(summary)
			: resolveTaskInterruption(summary);
	if (!interruption && !summary.startupBlocker) return null;
	const entry: NoticeEntry = {
		...displayFacets,
		taskId: card.id,
		startupBlocker: summary.startupBlocker,
		createdAt: card.createdAt,
		agentId: summary.agentId ?? card.agentId ?? null,
		columnId,
		taskShelvingState: card.taskShelvingState,
		taskPeerInstanceOwnershipTransfer: card.taskPeerInstanceOwnershipTransfer,
		automaticAgentFailureContinuation: unclaimed ? null : summary.automaticAgentFailureContinuation,
		isParkedAwaitingDispatchedBackgroundWork: !unclaimed && isParkedAwaitingDispatchedBackgroundWork(summary),
		interruption,
	};
	return hasTaskInterruptionNotice(entry) ? { workspaceId, entry } : null;
}

function describeNotice(entry: NoticeEntry) {
	if (entry.startupBlocker === "claude_workspace_trust") {
		return { label: "目录信任未完成，Claude 已退出", shortLabel: "目录信任未完成" };
	}
	if (entry.interruption) return { label: entry.interruption.label, shortLabel: entry.interruption.label };
	// 旧端只提供回合分类，有些还提供 harness 失败类型。没有同一轮的标识就不查原文。
	if (entry.userTurnKind === "error" && entry.agentTurnFailureType === "rate_limit")
		return { label: "已达到使用上限", shortLabel: "触限" };
	if (entry.userTurnKind === "error" || entry.liveness === "failed")
		return {
			label: entry.agentTurnFailureType ? `执行出错中断（${entry.agentTurnFailureType}）` : "执行出错中断",
			shortLabel: entry.agentTurnFailureType
				? taskInterruptionLabels[harnessFailureKind(entry.agentTurnFailureType)]
				: "出错",
		};
	return { label: "工作中途被打断", shortLabel: "中断" };
}

// 同一轮可能同时有置顶行、普通行与展开卡。只在这些行仍挂载时共享短标签，绝不缓存错误原文。
const visibleLabels = new Map<string, { label?: string; listeners: Set<() => void> }>();
// 指针从置顶移至原卡时两个面板可能短暂共存。最后一个面板退出即中止读取并释放原文。
const openReads = new Map<
	string,
	{
		controller: AbortController;
		promise: Promise<RuntimeTaskInterruptionDetails>;
		readers: number;
	}
>();

function useVerifiedLabel(identity: string) {
	return useSyncExternalStore(
		useCallback(
			(notify: () => void) => {
				const item = visibleLabels.get(identity) ?? { listeners: new Set<() => void>() };
				visibleLabels.set(identity, item);
				item.listeners.add(notify);
				return () => {
					item.listeners.delete(notify);
					if (!item.listeners.size) visibleLabels.delete(identity);
				};
			},
			[identity],
		),
		() => visibleLabels.get(identity)?.label,
		() => undefined,
	);
}

function publishLabel(identity: string, label: string | undefined) {
	const item = visibleLabels.get(identity);
	if (!item || item.label === label) return;
	item.label = label;
	for (const notify of item.listeners) notify();
}

function TaskInterruptionDetails({
	identity,
	workspaceId,
	entry,
}: TaskInterruptionNoticeSource & { identity: string }) {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const peer = host?.projects.find((project) => project.id === workspaceId)?.owningPeerKanbanInstance;
	const isRemote = !!peer || looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
	const { taskId, createdAt, interruption } = entry;
	const {
		conversationSessionId,
		runtimeSessionIncarnationId,
		turnSequence,
		observedAtMs: observedAt,
	} = interruption ?? {};
	const unavailable =
		peer?.reachabilityStatus === "access_denied"
			? "所属设备拒绝访问，无法读取本轮详情。"
			: peer && peer.reachabilityStatus !== "reachable"
				? "所属设备暂时不可达，恢复连接后可重试。"
				: peer?.peerProtocolVersionCompatible === false
					? "与所属设备的协议不兼容，无法读取本轮详情。"
					: isRemote && !peer?.supportsTaskInterruptionDetails
						? "所属设备未声明支持读取本轮详情。"
						: !interruption
							? "当前摘要未提供本轮标识，无法核实原文。"
							: null;
	const [details, setDetails] = useState<RuntimeTaskInterruptionDetails | null>(null);
	const [failed, setFailed] = useState(false);
	const [copyStatus, setCopyStatus] = useState("");
	useEffect(() => {
		if (
			unavailable ||
			observedAt === undefined ||
			conversationSessionId === undefined ||
			runtimeSessionIncarnationId === undefined ||
			turnSequence === undefined
		) {
			setDetails(null);
			publishLabel(identity, undefined);
			return;
		}
		let read = openReads.get(identity);
		if (!read) {
			const controller = new AbortController();
			read = {
				controller,
				promise: fetchTaskInterruptionDetails(
					workspaceId,
					{
						taskId,
						createdAt,
						conversationSessionId,
						runtimeSessionIncarnationId,
						turnSequence,
						observedAtMs: observedAt,
					},
					controller.signal,
				),
				readers: 0,
			};
			openReads.set(identity, read);
		}
		read.readers++;
		let disposed = false;
		setFailed(false);
		function fail() {
			if (disposed) return;
			// 失败请求不复用。旧浮层稍后关闭也不能删掉别的副本已发起的重试。
			if (openReads.get(identity) === read) openReads.delete(identity);
			setFailed(true);
			publishLabel(identity, undefined);
		}
		void read.promise.then((result) => {
			if (disposed) return;
			setDetails(result);
			if (runtimeSessionIncarnationId) publishLabel(identity, result.label);
		}, fail);
		return () => {
			disposed = true;
			if (--read.readers === 0) {
				if (openReads.get(identity) === read) openReads.delete(identity);
				read.controller.abort();
			}
		};
	}, [
		identity,
		unavailable,
		workspaceId,
		taskId,
		createdAt,
		observedAt,
		conversationSessionId,
		runtimeSessionIncarnationId,
		turnSequence,
	]);

	const observedAtMs = details?.observedAtMs ?? interruption?.observedAtMs;
	const exitCode = details?.exitCode ?? interruption?.exitCode;
	const raw = unavailable ? null : details?.raw;
	return (
		<>
			<div className="flex items-center justify-between gap-2">
				<strong className="text-sm">{details?.label ?? describeNotice(entry).label}</strong>
				<Popover.Close aria-label="关闭详情" className="rounded-sm p-1 text-text-secondary hover:bg-surface-3">
					<X size={14} />
				</Popover.Close>
			</div>
			<div className="flex flex-wrap gap-x-3 gap-y-1 text-text-secondary empty:hidden">
				<span>{resolveAgentDisplayName(entry.agentId)}</span>
				{observedAtMs != null ? <time>{new Date(observedAtMs).toLocaleString()}</time> : null}
				{exitCode != null ? <span>退出码 {exitCode}</span> : null}
				{details?.signal ? <span>信号 {details.signal}</span> : null}
				{details?.phase ? <span>阶段 {details.phase}</span> : null}
				{details?.source && !unavailable ? <span>来源 {details.source}</span> : null}
			</div>
			<p aria-live="polite">
				{unavailable ??
					(failed ? "无法读取本轮详情，重新打开可重试。" : (details?.explanation ?? "正在读取本轮详情…"))}
			</p>
			{raw ? (
				<>
					<div className="flex flex-wrap items-center gap-2 text-text-secondary">
						<span>原文（已脱敏{details?.truncated ? "，已截断" : ""}）</span>
						<button
							type="button"
							className="ml-auto inline-flex items-center gap-1 rounded-sm p-1 text-accent-2 hover:bg-surface-3"
							onClick={async () => {
								try {
									await writeTextToSystemClipboardWithInsecureContextFallback(raw);
									setCopyStatus("已复制");
								} catch {
									setCopyStatus("复制失败，请手动选择原文");
								}
							}}
						>
							<Copy size={12} aria-hidden="true" />
							复制原文
						</button>
						<span role="status" className="empty:hidden">
							{copyStatus}
						</span>
					</div>
					<pre className="m-0 whitespace-pre-wrap rounded bg-surface-1 p-2 font-mono [overflow-wrap:anywhere]">
						{raw}
					</pre>
				</>
			) : null}
			{details?.unavailableReason && !unavailable ? (
				<p className="text-text-secondary">{details.unavailableReason}</p>
			) : null}
			{details && !unavailable ? (
				<TaskIncidentHistoryPanel
					workspaceId={workspaceId}
					taskId={taskId}
					trigger={
						<button type="button" className="text-accent-2 hover:underline">
							查看完整告警历史
						</button>
					}
				/>
			) : null}
		</>
	);
}

function InterruptionButton({
	identity,
	entryInProject,
}: {
	identity: string;
	entryInProject: TaskInterruptionNoticeSource;
}) {
	const { entry } = entryInProject;
	const idle = entry.interruption?.kind === "idle_reclaimed";
	const { label, shortLabel } = describeNotice(entry);
	const verified = useVerifiedLabel(identity);
	const Icon = idle ? Moon : AlertOctagon;
	const triggerRef = useRef<HTMLButtonElement>(null);
	const contentRef = useRef<HTMLDivElement>(null);
	const forwardWheelRef = useTaskCardPortalWheelScrollForwarding(triggerRef, contentRef);
	const [open, setOpen] = useState(false);
	const pinned = useRef(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const cancelTimer = useCallback(() => {
		if (timer.current !== null) clearTimeout(timer.current);
		timer.current = null;
	}, []);
	useEffect(() => cancelTimer, [cancelTimer]);
	const show = () => {
		cancelTimer();
		setOpen(true);
	};
	const scheduleClose = () => {
		cancelTimer();
		if (open && !pinned.current) timer.current = setTimeout(() => setOpen(false), 200);
	};
	const dismiss = () => {
		cancelTimer();
		pinned.current = false;
		setOpen(false);
	};
	const pin = () => {
		cancelTimer();
		pinned.current = true;
	};
	return (
		<>
			<button
				type="button"
				ref={triggerRef}
				className={cn(
					"pointer-events-auto inline-flex cursor-pointer items-center gap-0.5 rounded-sm hover:underline focus-visible:outline-2 focus-visible:outline-accent",
					idle ? "text-text-secondary" : "text-status-red",
				)}
				data-task-card-interruption-trigger=""
				data-task-card-interrupted-notice={
					isCrossProjectTaskSwitcherEntryInterruptedMidWork(entry) ? "" : undefined
				}
				data-task-card-reclamation-failed-notice={
					entry.interruption?.kind === "reclamation_failed" ? "" : undefined
				}
				data-task-card-idle-reclaimed-notice={idle ? "" : undefined}
				aria-label={verified ?? label}
				aria-haspopup="dialog"
				aria-expanded={open}
				title={!open && !entry.interruption ? label : undefined}
				onPointerEnter={(event) => {
					if (event.pointerType === "touch") return;
					cancelTimer();
					if (!open) timer.current = setTimeout(show, 150);
				}}
				onPointerLeave={scheduleClose}
				onFocus={show}
				onBlur={scheduleClose}
				onPointerDown={(event) => event.stopPropagation()}
				onMouseDown={(event) => event.stopPropagation()}
				onClick={(event) => {
					event.stopPropagation();
					pinned.current = true;
					show();
					contentRef.current?.focus();
				}}
				onKeyDown={(event) => {
					event.stopPropagation();
					if (event.key === "Escape") dismiss();
				}}
			>
				<Icon size={10} className="shrink-0" aria-hidden="true" />
				<span>{verified ?? shortLabel}</span>
			</button>
			{open ? (
				<Popover.Root
					open
					onOpenChange={(value) => {
						if (!value) dismiss();
					}}
				>
					<Popover.Anchor virtualRef={triggerRef} />
					<Popover.Portal>
						<Popover.Content
							ref={forwardWheelRef}
							data-task-card-interruption-panel=""
							side="bottom"
							align="start"
							sideOffset={4}
							collisionPadding={8}
							aria-label={
								idle ||
								entry.interruption?.kind === "reclamation_failed" ||
								entry.interruption?.kind === "reclamation_unverified"
									? "回收详情"
									: "中断详情"
							}
							className="z-50 max-h-[min(26rem,70dvh)] w-[min(27rem,calc(100vw-1rem))] select-text space-y-2 overflow-y-auto rounded-md border border-border bg-surface-2 p-3 text-xs leading-relaxed text-text-primary shadow-lg [overflow-wrap:anywhere]"
							onOpenAutoFocus={(event) => {
								if (!pinned.current) event.preventDefault();
							}}
							onCloseAutoFocus={(event) => event.preventDefault()}
							onInteractOutside={(event) => {
								if (event.target instanceof Node && triggerRef.current?.contains(event.target))
									event.preventDefault();
							}}
							onEscapeKeyDown={(event) => {
								// Radix 在 document 捕获阶段分发，必须在整行的冒泡快捷键之前消费悬停态的 Esc。
								event.stopPropagation();
								if (contentRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
							}}
							onPointerEnter={cancelTimer}
							onPointerLeave={scheduleClose}
							onFocus={cancelTimer}
							onBlur={scheduleClose}
							onPointerDown={(event) => {
								pin();
								event.stopPropagation();
							}}
							// 键盘激活告警历史时没有 pointerdown。在关闭按钮执行 dismiss 之前固定，避免冒泡时又设回固定。
							onClickCapture={pin}
							onClick={(event) => event.stopPropagation()}
							onKeyDown={(event) => event.stopPropagation()}
						>
							<TaskInterruptionDetails identity={identity} {...entryInProject} />
						</Popover.Content>
					</Popover.Portal>
				</Popover.Root>
			) : null}
		</>
	);
}

export function TaskInterruptionNotice({ entryInProject }: { entryInProject: TaskInterruptionNoticeSource }) {
	const { workspaceId, entry } = entryInProject;
	if (!hasTaskInterruptionNotice(entry)) return null;
	if (isAwaitingWorkspaceTrust(entry)) {
		return (
			<span className="text-status-orange text-xs" title="打开任务终端，确认是否信任该目录">
				等待目录信任确认
			</span>
		);
	}
	// 摘要换代时卸载旧浮层、终止读取，避免把前一轮原文贴到新卡上。
	const identity = JSON.stringify([
		workspaceId,
		entry.taskId,
		entry.createdAt,
		entry.interruption?.conversationSessionId,
		entry.interruption?.runtimeSessionIncarnationId,
		entry.interruption?.turnSequence,
		entry.interruption?.observedAtMs,
		entry.interruption?.kind ?? entry.userTurnKind,
		entry.interruption?.exitCode,
	]);
	return <InterruptionButton key={identity} identity={identity} entryInProject={entryInProject} />;
}
