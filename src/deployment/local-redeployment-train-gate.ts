import {
	assertDeployFollowAuthorization,
	DeployFollowAuthorizationChanged,
} from "../cross-device-sync/deploy-follow-state";
import { isTrainConflictReason, trainConflictBlocker, trainDeploymentBlocker } from "../cross-device-sync/train-lease";
import { LocalRedeploymentIdentityMismatch, type LocalRedeploymentRequest } from "./local-redeployment-preparation";

const identityPrefix = "LocalRedeploymentIdentityMismatch: ";
const unreadableDispatch = "切版前无法核对自动跟进派发和授权，请重新核验。";

/** 三个检查点均由现有授权判据确定是否自动跟进；只有自动跟进要求完整证明。 */
export async function assertNoDeploymentTrainConflict(
	request: LocalRedeploymentRequest,
	deployedOid: string | null,
	phase: "preflight" | "publication" = "preflight",
) {
	const requireProof = await assertDeployFollowAuthorization({
		repoPath: request.sourceCheckoutPath,
		taskId: request.taskId,
		workspaceId: request.workspaceId,
		candidateOid: request.candidateSourceCommit,
		deployedOid,
		...request.authorization,
	}).catch((error: unknown) => {
		if (error instanceof DeployFollowAuthorizationChanged) throw new LocalRedeploymentIdentityMismatch(error.message);
		// 预检读取失败时尚未预留，允许等待再读。终检无法确认授权，终止本次执行并核验无写入原件。
		if (phase === "publication") throw new LocalRedeploymentIdentityMismatch(unreadableDispatch);
		throw error;
	});
	if (requireProof && request.emergencyAuthorizationUtteranceId)
		throw new LocalRedeploymentIdentityMismatch("自动跟进不能使用紧急发布授权");
	if (request.emergencyAuthorizationUtteranceId) return;
	const blocker = await (requireProof ? trainDeploymentBlocker : trainConflictBlocker)(
		request.sourceCheckoutPath,
		"main",
		request.candidateSourceCommit,
	);
	if (blocker) throw new LocalRedeploymentIdentityMismatch(blocker);
}

/** 原件由冻结的旧执行器生成，不能只按异常类或模糊匹配解除共享阻塞。 */
export function trainConflictFromPublicationError(error: string) {
	if (!error.startsWith(identityPrefix)) return null;
	const reason = error.slice(identityPrefix.length);
	return isTrainConflictReason(reason) ? reason : null;
}

/** 仅用于当前尝试和提示。历史预算恢复不采信授权问题。 */
export function currentTrainRefusal(error: unknown) {
	if (typeof error !== "string") return null;
	for (const detail of [DeployFollowAuthorizationChanged.reason, unreadableDispatch]) {
		if (error === identityPrefix + detail) return detail;
	}
	return trainConflictFromPublicationError(error);
}
export function trainRefusalAction(error: unknown) {
	const reason = currentTrainRefusal(error);
	if (reason === DeployFollowAuthorizationChanged.reason || reason === unreadableDispatch) return reason;
	return reason === null
		? null
		: reason +
				"。本次执行已停止。同一候选须等列车冲突解除、证明可核验后再试。换候选按新候选核对，请在授权范围内用新执行 ID 和新目录重新准备。";
}
