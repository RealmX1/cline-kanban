import { ExternalLink } from "lucide-react";
import { useEffect, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { PeerTaskClaimConfirmDialog } from "@/components/peer-task-claim/peer-task-claim-confirm-dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { useLocalPersistentKanbanInstanceId } from "@/hooks/use-local-persistent-kanban-instance-id";
import {
	type PeerTaskClaimSourceRelationNeighborhoodSnapshotResponse,
	readPeerTaskClaimSourceRelationNeighborhoodSnapshot,
	stopPeerTaskClaimCopyReconciliationFromExplicitUserGesture,
} from "@/runtime/peer-task-claim-query";
import {
	type ClaimedOrCopiedTaskPeerInstanceOwnershipTransfer,
	describeCopiedTaskSourceReconciliation,
	describeMainSessionContinuation,
	findProjectOfKanbanInstance,
} from "@/utils/peer-task-claim-card-presentation";

const STOP_CONFIRM_LABEL = "停止对账";

// 认领来的卡与复制出来的卡的「来源详情」：来源实例与任务、主会话续接方式、来源实例上的关系（冻结时的快照）、复制卡的对账
// 与停止对账、打开来源上的卡。认领记录与关系快照存在卡所在的那台实例上：在别的实例的统一看板里查看时只给静态信息。
export function PeerTaskClaimSourceDetailsDialog({
	transfer,
	claimRecordsAreOnThisInstance,
	owningInstanceDisplayName,
	onClose,
}: {
	transfer: ClaimedOrCopiedTaskPeerInstanceOwnershipTransfer;
	claimRecordsAreOnThisInstance: boolean;
	owningInstanceDisplayName: string | null;
	onClose: () => void;
}): React.ReactElement {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const localInstanceId = useLocalPersistentKanbanInstanceId();
	const [relations, setRelations] = useState<PeerTaskClaimSourceRelationNeighborhoodSnapshotResponse | null>(null);
	const [isStopConfirmOpen, setIsStopConfirmOpen] = useState(false);
	const sourceName = transfer.sourcePeerInstance.displayName;
	const sourceProject = findProjectOfKanbanInstance(
		host?.projects ?? [],
		transfer.sourcePeerInstance.persistentKanbanInstanceId,
		transfer.sourceTask.workspaceId,
		localInstanceId,
	);
	const reconciliation =
		transfer.role === "copied_from_peer_instance_without_release_evidence"
			? describeCopiedTaskSourceReconciliation(transfer)
			: null;
	useEffect(() => {
		if (!claimRecordsAreOnThisInstance) return;
		let cancelled = false;
		void readPeerTaskClaimSourceRelationNeighborhoodSnapshot(transfer.claimId)
			.then((response) => {
				if (!cancelled) setRelations(response);
			})
			.catch(() => {
				if (!cancelled) setRelations({ state: "unreadable", snapshot: null });
			});
		return () => {
			cancelled = true;
		};
	}, [claimRecordsAreOnThisInstance, transfer.claimId]);
	return (
		<Dialog size="reading" expandable open onOpenChange={(open) => !open && onClose()}>
			<DialogHeader title={transfer.role === "claimed_from_peer_instance" ? "认领来源" : "复制来源"} />
			<DialogBody>
				<div className="space-y-3 text-[13px]">
					<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[12px] text-text-secondary">
						<dt>来源实例</dt>
						<dd className="text-text-primary">「{sourceName}」</dd>
						<dt>来源任务</dt>
						<dd className="font-mono text-text-primary">{transfer.sourceTask.taskId}</dd>
						<dt>{transfer.role === "claimed_from_peer_instance" ? "迁入" : "复制"}于</dt>
						<dd>
							{new Date(
								transfer.role === "claimed_from_peer_instance"
									? transfer.lastChangedAtEpochMs
									: transfer.copiedAtEpochMs,
							).toLocaleString()}
						</dd>
						{describeMainSessionContinuation(transfer) ? (
							<>
								<dt>主会话</dt>
								<dd>{describeMainSessionContinuation(transfer)}</dd>
							</>
						) : null}
						<dt>发起</dt>
						<dd>
							{transfer.claimInitiator.initiatorKind === "web_ui_user"
								? "界面"
								: transfer.claimInitiator.initiatorKind === "kanban_work_unit"
									? "任务或会话（经 CLI）"
									: "未识别的客户端"}
						</dd>
					</dl>
					{transfer.role === "copied_from_peer_instance_without_release_evidence" ? (
						<p className="text-text-secondary">
							这是来源联系不上时复制出来的独立任务，没有来源的迁出证据，来源上的那张卡可能还在。
						</p>
					) : null}
					{reconciliation ? (
						<div
							className={cn(
								"rounded border px-2 py-1",
								reconciliation.tone === "warning"
									? "border-status-orange/30 bg-status-orange/10 text-status-orange"
									: "border-border bg-surface-2 text-text-secondary",
							)}
						>
							<p className="text-text-primary">{reconciliation.label}</p>
							{reconciliation.detail ? <p className="text-[12px]">{reconciliation.detail}</p> : null}
						</div>
					) : null}
					<div className="space-y-1">
						<p className="text-text-primary">来源实例上的关系（迁移时的快照）</p>
						{!claimRecordsAreOnThisInstance ? (
							<p className="text-[12px] text-text-tertiary">
								快照保存在{owningInstanceDisplayName ? `「${owningInstanceDisplayName}」` : "这张卡所在的实例"}
								上，请在那台设备上查看。
							</p>
						) : !relations ? (
							<p className="text-[12px] text-text-tertiary">正在读取…</p>
						) : relations.state === "stored" && relations.snapshot ? (
							<pre className="overflow-auto whitespace-pre-wrap rounded bg-surface-2 p-2 text-[11px] text-text-secondary">
								{relations.snapshot.renderedNeighborhoodSummaryText || "来源卡没有记录到关系。"}
							</pre>
						) : (
							<p className="text-[12px] text-text-tertiary">
								{relations.state === "unreadable" ? "快照读不出来。" : "迁移时没有带上来源的关系。"}
							</p>
						)}
					</div>
				</div>
			</DialogBody>
			<DialogFooter>
				{reconciliation?.canStop && claimRecordsAreOnThisInstance ? (
					<Button onClick={() => setIsStopConfirmOpen(true)}>{STOP_CONFIRM_LABEL}…</Button>
				) : null}
				<Button
					variant="primary"
					icon={<ExternalLink size={12} aria-hidden />}
					disabled={!sourceProject || !host}
					onClick={() => {
						if (!sourceProject || !host) return;
						onClose();
						host.onOpenTaskInProject(
							sourceProject.id,
							transfer.sourceTask.taskId,
							transfer.sourceTask.taskIncarnationCreatedAtEpochMs,
						);
					}}
				>
					{sourceProject ? "打开来源上的卡" : `本机看不到「${sourceName}」的这个项目`}
				</Button>
			</DialogFooter>
			<PeerTaskClaimConfirmDialog
				open={isStopConfirmOpen}
				onOpenChange={setIsStopConfirmOpen}
				title="停止与来源对账？"
				description={
					<p>
						本机不再查来源，并请来源解除围栏（来源不可达时由它的租约到期解除）；之后两边的卡各自独立，不会再自动转为正常认领。来源其实已经确认迁出的，这张卡照样转为正常认领。
					</p>
				}
				confirmLabel={STOP_CONFIRM_LABEL}
				onConfirm={async (confirmLabel) => {
					const result = await stopPeerTaskClaimCopyReconciliationFromExplicitUserGesture(
						transfer.claimId,
						confirmLabel,
					).catch((error: unknown) => ({
						stopped: false,
						upgradedToClaim: false,
						message: error instanceof Error ? error.message : String(error),
					}));
					showAppToast({
						intent: result.stopped || result.upgradedToClaim ? "success" : "warning",
						message: result.message,
					});
					onClose();
				}}
			/>
		</Dialog>
	);
}
