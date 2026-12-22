import { ArrowDownLeft, ArrowUpRight, Loader2 } from "lucide-react";
import type { MouseEvent } from "react";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { usePeerTaskClaimDialogHost } from "@/components/peer-task-claim/peer-task-claim-dialog-host";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { useLocalPersistentKanbanInstanceId } from "@/hooks/use-local-persistent-kanban-instance-id";
import type { RuntimeTaskPeerInstanceOwnershipTransfer } from "@/runtime/types";
import type { BoardCard } from "@/types";
import {
	describeCopiedTaskSourceReconciliation,
	describeMainSessionContinuation,
	describePeerInstanceReleaseDestination,
	describeWhyClaimingTaskFromPeerInstanceProjectIsUnavailable,
	findProjectOfKanbanInstance,
	findProjectSummary,
	parseRemoteProjectId,
} from "@/utils/peer-task-claim-card-presentation";

// 卡片上的跨实例认领状态（docs/peer-kanban-instance-task-claim.md）。放在卡体里：主看板、Focus View 与它的孪生卡头、置顶板、
// 跨项目切换器的展开卡都渲染同一个卡体，状态与入口在这些宿主里一致（切换器的精简行不显示）。对话框由页面级宿主持有
//（peer-task-claim-dialog-host），卡体只登记要打开哪一个。
// 认领记录存在认领方（B）本机：卡所在的项目是另一台实例的（在统一看板里看别的实例的卡）时，B 侧的进度、关系与对账
// 只能在那台实例上看，这里只显示状态；唯一例外是那张卡正在迁到本机，此时进度就在本机。
// - A（迁出方）：迁出进行中显示「正在迁到 X」，本机项目里给「取消迁出」；已迁出显示「已迁到 X」与跳转。
// - B（认领方）：等待来源确认时显示进度入口；认领来的卡与复制出来的卡带来源徽标，点开是来源详情。

const stop = (event: MouseEvent<HTMLElement>) => {
	event.preventDefault();
	event.stopPropagation();
};

const chipClassName =
	"inline-flex min-w-0 max-w-full items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] leading-tight";

function NoticeChip({
	tone,
	icon,
	children,
	onClick,
	tooltip,
}: {
	tone: "neutral" | "info" | "warning";
	icon?: React.ReactNode;
	children: React.ReactNode;
	onClick?: () => void;
	tooltip?: React.ReactNode;
}): React.ReactElement {
	const className = cn(
		chipClassName,
		tone === "warning"
			? "border-status-orange/30 bg-status-orange/10 text-status-orange"
			: tone === "info"
				? "border-status-blue/30 bg-status-blue/10 text-status-blue"
				: "border-border bg-surface-2 text-text-secondary",
		onClick && "cursor-pointer hover:brightness-125",
	);
	const body = onClick ? (
		<button
			type="button"
			className={className}
			onMouseDown={stop}
			onClick={(event) => {
				stop(event);
				event.currentTarget.focus({ preventScroll: true });
				onClick();
			}}
		>
			{icon}
			<span className="truncate">{children}</span>
		</button>
	) : (
		<span className={className}>
			{icon}
			<span className="truncate">{children}</span>
		</span>
	);
	return tooltip ? (
		<Tooltip side="bottom" content={tooltip}>
			{body}
		</Tooltip>
	) : (
		body
	);
}

export function TaskCardPeerInstanceOwnershipTransferNotice({
	card,
	workspaceId,
	readOnly,
}: {
	card: Pick<BoardCard, "id" | "createdAt" | "taskPeerInstanceOwnershipTransfer">;
	workspaceId: string | null;
	readOnly: boolean;
}): React.ReactElement | null {
	const dialogs = usePeerTaskClaimDialogHost();
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const localInstanceId = useLocalPersistentKanbanInstanceId();
	const transfer = card.taskPeerInstanceOwnershipTransfer;
	if (!transfer) return null;
	const isLocalProject = !!workspaceId && parseRemoteProjectId(workspaceId) === null;
	const owningInstanceDisplayName = isLocalProject
		? null
		: (findProjectSummary(host?.projects ?? [], workspaceId)?.owningPeerKanbanInstance?.displayName ?? null);
	const canOpen = !!dialogs && !readOnly;
	if (transfer.role === "releasing_to_peer_instance") {
		const peerName = transfer.claimingPeerInstance.displayName;
		if (transfer.phase === "released")
			return <MovedOutNotice transfer={transfer} localInstanceId={localInstanceId} />;
		const releasingToThisInstance =
			localInstanceId !== null && transfer.claimingPeerInstance.persistentKanbanInstanceId === localInstanceId;
		return (
			<>
				<NoticeChip
					tone="info"
					icon={<ArrowUpRight size={10} aria-hidden />}
					onClick={
						canOpen && releasingToThisInstance
							? () => dialogs?.open({ kind: "claim_progress", claimId: transfer.claimId })
							: undefined
					}
					tooltip={
						releasingToThisInstance
							? "本机正在认领这张卡。点开看认领进度。"
							: transfer.phase === "requested"
								? `「${peerName}」正在认领这张卡：先停下会话，然后冻结材料。迁移期间这张卡不能执行。`
								: `材料已冻结，等「${peerName}」回读核对后确认。迁移期间这张卡不能执行。`
					}
				>
					{releasingToThisInstance ? "正在迁到本机" : `正在迁到「${peerName}」`}
					{transfer.phase === "requested" ? "（停会话中）" : "（等确认）"}
				</NoticeChip>
				{isLocalProject && canOpen && workspaceId ? (
					<NoticeChip
						tone="neutral"
						onClick={() =>
							dialogs?.open({
								kind: "cancel_release",
								workspaceId,
								claimId: transfer.claimId,
								claimingPeerInstanceDisplayName: peerName,
							})
						}
					>
						取消迁出
					</NoticeChip>
				) : null}
			</>
		);
	}
	const sourceName = transfer.sourcePeerInstance.displayName;
	if (transfer.role === "claimed_from_peer_instance" && transfer.phase === "awaiting_source_release")
		return (
			<NoticeChip
				tone="info"
				icon={<Loader2 size={10} className="animate-spin" aria-hidden />}
				onClick={
					canOpen && isLocalProject
						? () => dialogs?.open({ kind: "claim_progress", claimId: transfer.claimId })
						: undefined
				}
				tooltip={
					isLocalProject
						? "正在从来源认领：来源确认迁出之前这张卡不能执行。点开看进度。"
						: `「${owningInstanceDisplayName ?? "这张卡所在的实例"}」正在从「${sourceName}」认领这张卡；进度在那台设备上看。`
				}
			>
				等「{sourceName}」确认迁出
			</NoticeChip>
		);
	const reconciliation =
		transfer.role === "copied_from_peer_instance_without_release_evidence"
			? describeCopiedTaskSourceReconciliation(transfer)
			: null;
	const openSourceDetails = canOpen
		? () =>
				dialogs?.open({
					kind: "task_source_details",
					transfer,
					claimRecordsAreOnThisInstance: isLocalProject,
					owningInstanceDisplayName,
				})
		: undefined;
	const arrivedAt =
		transfer.role === "claimed_from_peer_instance" ? transfer.lastChangedAtEpochMs : transfer.copiedAtEpochMs;
	return (
		<>
			<NoticeChip
				tone="neutral"
				icon={<ArrowDownLeft size={10} aria-hidden />}
				onClick={openSourceDetails}
				tooltip={
					<span className="block max-w-xs space-y-0.5">
						<span className="block">
							{transfer.role === "claimed_from_peer_instance" ? "从" : "复制自"}「{sourceName}」上的{" "}
							{transfer.sourceTask.taskId}，{new Date(arrivedAt).toLocaleString()}
						</span>
						{describeMainSessionContinuation(transfer) ? (
							<span className="block">{describeMainSessionContinuation(transfer)}</span>
						) : null}
						<span className="block">点开看来源详情与来源实例上的关系。</span>
					</span>
				}
			>
				{transfer.role === "claimed_from_peer_instance" ? "来自" : "复制自"}「{sourceName}」
			</NoticeChip>
			{reconciliation ? (
				<NoticeChip
					tone={reconciliation.tone === "warning" ? "warning" : "neutral"}
					onClick={openSourceDetails}
					tooltip={reconciliation.detail}
				>
					{reconciliation.label}
				</NoticeChip>
			) : null}
		</>
	);
}

function MovedOutNotice({
	transfer,
	localInstanceId,
}: {
	transfer: Extract<RuntimeTaskPeerInstanceOwnershipTransfer, { role: "releasing_to_peer_instance" }>;
	localInstanceId: string | null;
}): React.ReactElement {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const claimed = transfer.claimedTaskOnPeerInstance;
	const peerName = transfer.claimingPeerInstance.displayName;
	const movedToThisInstance =
		localInstanceId !== null && transfer.claimingPeerInstance.persistentKanbanInstanceId === localInstanceId;
	const claimedProject = claimed
		? findProjectOfKanbanInstance(
				host?.projects ?? [],
				transfer.claimingPeerInstance.persistentKanbanInstanceId,
				claimed.workspaceId,
				localInstanceId,
			)
		: null;
	const destination = describePeerInstanceReleaseDestination(transfer, localInstanceId);
	const terminalState = transfer.claimedTaskTerminalState;
	const terminalSuffix =
		terminalState?.terminalKind === "done"
			? " · 已完成"
			: terminalState?.terminalKind === "permanently_deleted"
				? " · 已删除"
				: "";
	const canOpenClaimed = Boolean(
		claimed && claimedProject && host && terminalState?.terminalKind !== "permanently_deleted",
	);
	return (
		<NoticeChip
			tone="neutral"
			icon={<ArrowUpRight size={10} aria-hidden />}
			onClick={
				canOpenClaimed && claimed && claimedProject && host
					? () =>
							host.onOpenTaskInProject(
								claimedProject.id,
								claimed.taskId,
								claimed.taskIncarnationCreatedAtEpochMs,
							)
					: undefined
			}
			tooltip={
				terminalState?.terminalKind === "permanently_deleted"
					? `这张卡已迁到${destination}，并已在对方实例永久删除；本机保留只读墓碑记录。`
					: terminalState?.terminalKind === "done"
						? canOpenClaimed
							? `这张卡已迁到${destination}并已结案（Done）；本机为只读墓碑卡。点击打开对方的已结案卡。`
							: `这张卡已迁到${destination}并已结案（Done）；本机为只读墓碑卡。`
						: claimedProject
							? `这张卡已迁到${destination}继续，这里是只读的已迁出卡。点击打开迁移后的卡。`
							: movedToThisInstance
								? "这张卡已迁到本机继续，这里是只读的已迁出卡；本机找不到迁移后的那张卡（可能已删除）。"
								: `这张卡已迁到「${peerName}」继续，这里是只读的已迁出卡。本机没有与「${peerName}」配对，打不开迁移后的卡。`
			}
		>
			已迁到{destination}
			{terminalSuffix}
		</NoticeChip>
	);
}

// 远端项目里的卡：工具栏上的「认领到本机」。依据本机最近读到的所属实例状态说明为什么不可用（未知时放行）。
// 这张卡正在迁到本机时，按钮打开那条认领的进度（对话框关掉之后从这里找回）。
export function ClaimTaskToThisInstanceToolbarButton({
	card,
	workspaceId,
	readOnly,
}: {
	card: Pick<BoardCard, "id" | "taskPeerInstanceOwnershipTransfer">;
	workspaceId: string | null;
	readOnly: boolean;
}): React.ReactElement | null {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const dialogs = usePeerTaskClaimDialogHost();
	const localInstanceId = useLocalPersistentKanbanInstanceId();
	if (readOnly || !workspaceId || !dialogs) return null;
	const project = findProjectSummary(host?.projects ?? [], workspaceId);
	const transfer = card.taskPeerInstanceOwnershipTransfer;
	const releasingToThisInstance =
		transfer?.role === "releasing_to_peer_instance" &&
		transfer.phase !== "released" &&
		localInstanceId !== null &&
		transfer.claimingPeerInstance.persistentKanbanInstanceId === localInstanceId;
	const unavailableReason = releasingToThisInstance
		? null
		: describeWhyClaimingTaskFromPeerInstanceProjectIsUnavailable(project, card);
	if (unavailableReason === undefined) return null;
	return (
		<Tooltip
			side="bottom"
			content={
				releasingToThisInstance
					? "本机正在认领这张卡：查看认领进度"
					: (unavailableReason ?? "认领到本机：把这张卡连同工作树、会话与执行权迁到本机")
			}
		>
			<Button
				variant="ghost"
				size="xs"
				icon={<ArrowDownLeft size={12} />}
				aria-label={releasingToThisInstance ? "查看认领进度" : "认领到本机"}
				disabled={unavailableReason !== null}
				onMouseDown={stop}
				onClick={(event) => {
					stop(event);
					if (releasingToThisInstance && transfer?.role === "releasing_to_peer_instance")
						dialogs.open({ kind: "claim_progress", claimId: transfer.claimId });
					else dialogs.open({ kind: "claim_to_this_instance", remoteProjectId: workspaceId, taskId: card.id });
				}}
			/>
		</Tooltip>
	);
}
