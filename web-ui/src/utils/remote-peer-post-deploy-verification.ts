import {
	buildPeerKanbanInstanceQualifiedWorkspaceId,
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "@runtime-peer-kanban-instance-qualified-workspace-id";

export const REMOTE_PEER_POST_DEPLOY_VERIFICATION_READ_ONLY_NOTICE =
	"该任务位于其他设备：部署后验证勾选、增删核对项与脚本运行仅能在所属设备上执行；你可以在此只读核对清单，并继续填写未完成原因以结案。";

export const REMOTE_PEER_POST_DEPLOY_VERIFICATION_GATE_REQUIRES_UPGRADE_OR_OWNING_DEVICE_MESSAGE =
	"该任务在所属设备上有未完成的部署后验证项，但所属设备暂不支持跨设备查看核对清单；请升级所属设备后重试，或直接在所属设备上核对结案。";

export const REMOTE_PEER_POST_DEPLOY_VERIFICATION_STATE_UNAVAILABLE_NOTICE =
	"所属设备暂不支持跨设备读取部署后验证状态（验证状态未知）；提交后将由所属设备服务端门禁权威校验。";

export function isRemotePeerPostDeployVerificationWorkspace(workspaceId: string | null | undefined): boolean {
	return Boolean(workspaceId && looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId));
}

function readTrpcErrorCodeAndMessage(error: unknown): { code: string | null; message: string } {
	if (typeof error === "string") {
		return { code: null, message: error };
	}
	const codeRaw = (error as { data?: { code?: unknown } | null } | null)?.data?.code;
	const code = typeof codeRaw === "string" ? codeRaw : null;
	const messageRaw = (error as { message?: unknown } | null)?.message;
	const message = typeof messageRaw === "string" ? messageRaw : error instanceof Error ? error.message : String(error);
	return { code, message };
}

/**
 * 判定远端项目在结案前读取部署后验证状态时，是否因所属实例尚未升级（未放行只读 PDV 查询）而被拒绝。
 * 权限档位不足（如 read 档）、网络不可达、超时或服务端内部错误绝不判为不支持。
 */
export function isRemotePeerPostDeployVerificationReadUnsupportedError(
	workspaceId: string | null | undefined,
	error: unknown,
): boolean {
	if (!isRemotePeerPostDeployVerificationWorkspace(workspaceId) || error == null) return false;
	const { code, message } = readTrpcErrorCodeAndMessage(error);
	if (message.includes("这个操作不对其他实例开放")) {
		return code === null || code === "FORBIDDEN";
	}
	if (message.includes("这个功能暂不支持其他设备上的项目")) {
		return code === null || code === "BAD_REQUEST";
	}
	return false;
}

/**
 * 校验结案表单中的承接项目 ID 与被结案任务处于同一台设备，口径与 CLI `resolveClosureSuccessorWorkspaceIdForTarget` 保持一致：
 * - 留空默认沿用被结案任务所在项目；
 * - 含 `~` 但不合法的限定 ID 一律失败关闭；
 * - 远端任务填写裸项目 ID 时自动限定到同一所属实例；
 * - 本机任务禁止指向任何含 `~` 的远端项目 ID。
 */
export function resolveClosureSuccessorWorkspaceIdForUi(
	rawSuccessorWorkspaceId: string,
	taskWorkspaceId: string,
): string {
	const trimmed = rawSuccessorWorkspaceId.trim();
	if (!trimmed) return taskWorkspaceId;
	const taskLooksRemote = looksLikePeerKanbanInstanceQualifiedWorkspaceId(taskWorkspaceId);
	if (!taskLooksRemote) {
		if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(trimmed)) {
			throw new Error("本机任务结案时，承接任务不能指向其他设备上的项目。");
		}
		return trimmed;
	}
	const taskPeer = parsePeerKanbanInstanceQualifiedWorkspaceId(taskWorkspaceId);
	if (!taskPeer) {
		throw new Error("当前项目的跨设备限定 ID 不合法，无法解析承接项目。");
	}
	if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(trimmed)) {
		const successorPeer = parsePeerKanbanInstanceQualifiedWorkspaceId(trimmed);
		if (!successorPeer || successorPeer.persistentKanbanInstanceId !== taskPeer.persistentKanbanInstanceId) {
			throw new Error("跨设备结案时，承接任务必须位于同一台所属设备上的项目。");
		}
		return trimmed;
	}
	return buildPeerKanbanInstanceQualifiedWorkspaceId({
		persistentKanbanInstanceId: taskPeer.persistentKanbanInstanceId,
		workspaceId: trimmed,
	});
}
