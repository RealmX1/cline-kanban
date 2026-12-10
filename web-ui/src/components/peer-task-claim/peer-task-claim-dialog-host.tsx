import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { ClaimProjectToThisInstanceDialog } from "@/components/peer-task-claim/claim-project-to-this-instance-dialog";
import { ClaimTaskToThisInstanceDialog } from "@/components/peer-task-claim/claim-task-to-this-instance-dialog";
import { PeerTaskClaimConfirmDialog } from "@/components/peer-task-claim/peer-task-claim-confirm-dialog";
import { PeerTaskClaimProgressView } from "@/components/peer-task-claim/peer-task-claim-progress-view";
import { PeerTaskClaimSourceDetailsDialog } from "@/components/peer-task-claim/peer-task-claim-source-details-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogFooter, DialogHeader } from "@/components/ui/dialog";
import { cancelPeerTaskReleaseAsOwningUserFromExplicitUserGesture } from "@/runtime/peer-task-claim-query";
import type { ClaimedOrCopiedTaskPeerInstanceOwnershipTransfer } from "@/utils/peer-task-claim-card-presentation";

// 跨实例认领的对话框由页面级宿主持有（同「独立填写窗由页面级宿主持有」）：入口在卡体里，但卡会随迁移进度换角色、
// 被移进默认折叠的「已迁出」组而卸载，对话框挂在卡上就会在用户盯着进度时突然消失。卡体只登记要打开哪一个。

export type PeerTaskClaimDialogRequest =
	| { kind: "claim_to_this_instance"; remoteProjectId: string; taskId: string }
	| { kind: "claim_project_to_this_instance"; remoteProjectId: string }
	| { kind: "claim_progress"; claimId: string }
	| {
			kind: "task_source_details";
			transfer: ClaimedOrCopiedTaskPeerInstanceOwnershipTransfer;
			claimRecordsAreOnThisInstance: boolean;
			owningInstanceDisplayName: string | null;
	  }
	| { kind: "cancel_release"; workspaceId: string; claimId: string; claimingPeerInstanceDisplayName: string };

interface PeerTaskClaimDialogHost {
	open: (request: PeerTaskClaimDialogRequest) => void;
}

const PeerTaskClaimDialogHostContext = createContext<PeerTaskClaimDialogHost | null>(null);

// null = 没有宿主（单测或独立挂载的卡体）：卡上的状态照常显示，只是不给打开对话框的入口。
export function usePeerTaskClaimDialogHost(): PeerTaskClaimDialogHost | null {
	return useContext(PeerTaskClaimDialogHostContext);
}

export function PeerTaskClaimDialogHostProvider({ children }: { children: ReactNode }): React.ReactElement {
	const [request, setRequest] = useState<PeerTaskClaimDialogRequest | null>(null);
	const host = useMemo<PeerTaskClaimDialogHost>(() => ({ open: setRequest }), []);
	const close = () => setRequest(null);
	return (
		<PeerTaskClaimDialogHostContext.Provider value={host}>
			{children}
			{request?.kind === "claim_to_this_instance" ? (
				<ClaimTaskToThisInstanceDialog
					key={`${request.remoteProjectId}:${request.taskId}`}
					open
					onOpenChange={(open) => !open && close()}
					remoteProjectId={request.remoteProjectId}
					taskId={request.taskId}
				/>
			) : null}
			{request?.kind === "claim_project_to_this_instance" ? (
				<ClaimProjectToThisInstanceDialog
					key={request.remoteProjectId}
					remoteProjectId={request.remoteProjectId}
					onClose={close}
				/>
			) : null}
			{request?.kind === "claim_progress" ? (
				<Dialog key={request.claimId} open onOpenChange={(open) => !open && close()}>
					<DialogHeader title="认领进度" />
					<DialogBody>
						<PeerTaskClaimProgressView claimId={request.claimId} />
					</DialogBody>
					<DialogFooter>
						<Button onClick={close}>关闭（认领在后台继续）</Button>
					</DialogFooter>
				</Dialog>
			) : null}
			{request?.kind === "task_source_details" ? (
				<PeerTaskClaimSourceDetailsDialog
					transfer={request.transfer}
					claimRecordsAreOnThisInstance={request.claimRecordsAreOnThisInstance}
					owningInstanceDisplayName={request.owningInstanceDisplayName}
					onClose={close}
				/>
			) : null}
			{request?.kind === "cancel_release" ? (
				<PeerTaskClaimConfirmDialog
					open
					onOpenChange={(open) => !open && close()}
					title="取消这次迁出？"
					description={
						<p>
							解除围栏，这张卡留在本机继续做；「{request.claimingPeerInstanceDisplayName}
							」那边的认领会随之丢弃。对方已经确认迁出的就不能再取消。
						</p>
					}
					confirmLabel="取消迁出"
					destructive
					onConfirm={async () => {
						const response = await cancelPeerTaskReleaseAsOwningUserFromExplicitUserGesture(
							request.workspaceId,
							request.claimId,
						).catch((error: unknown) => ({
							outcome: "failed" as const,
							message: error instanceof Error ? error.message : String(error),
						}));
						showAppToast({
							intent: response.outcome === "aborted" ? "success" : "warning",
							message:
								response.outcome === "aborted"
									? "已取消迁出，这张卡留在本机。"
									: response.outcome === "already_released"
										? "对方已经确认迁出，不能再取消。"
										: "message" in response
											? `没能取消：${response.message}`
											: "没能取消：本机找不到这次迁出。",
						});
					}}
				/>
			) : null}
		</PeerTaskClaimDialogHostContext.Provider>
	);
}
