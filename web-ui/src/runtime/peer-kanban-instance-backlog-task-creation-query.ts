import { TRPCClientError } from "@trpc/client";
import { getRuntimeTrpcClient, isRuntimeTrpcTransportFailure } from "@/runtime/trpc-client";

// 在另一台已配对设备的项目里建卡：经本机 runtime 转发给所属实例受理（与 CLI 的 `task create --instance` 同一个入口）。
// 所属实例按「grant + 幂等键」去重，有效设置按它自己的仓库与配置解析。

type RuntimeTrpcClient = ReturnType<typeof getRuntimeTrpcClient>;
export type PeerKanbanInstanceBacklogTaskCreationRequest = Parameters<
	RuntimeTrpcClient["workspace"]["createBacklogTaskCardForPeerInstance"]["mutate"]
>[0];
export type PeerKanbanInstanceBacklogTaskCreationResponse = Awaited<
	ReturnType<RuntimeTrpcClient["workspace"]["createBacklogTaskCardForPeerInstance"]["mutate"]>
>;

// 写请求发出后结果不明：转发层报「结果未确认」、没等到应答、连接中断。权限、参数、对端明确拒绝不在其列。
function isCreationOutcomeUnconfirmed(error: unknown): boolean {
	if (isRuntimeTrpcTransportFailure(error)) return true;
	if (!(error instanceof TRPCClientError)) return false;
	const code = (error.data as { code?: unknown } | undefined)?.code;
	return (
		code === "BAD_GATEWAY" || code === "GATEWAY_TIMEOUT" || code === "TIMEOUT" || code === "INTERNAL_SERVER_ERROR"
	);
}

// 结果不明时先按原键查：查到就是那张卡；确认没有才用同一个请求再发一次。再不明就抛出，调用方保留原键供下次重试。
export async function createBacklogTaskCardOnOwningPeerKanbanInstance(
	qualifiedWorkspaceId: string,
	request: PeerKanbanInstanceBacklogTaskCreationRequest,
): Promise<PeerKanbanInstanceBacklogTaskCreationResponse> {
	const client = getRuntimeTrpcClient(qualifiedWorkspaceId);
	try {
		return await client.workspace.createBacklogTaskCardForPeerInstance.mutate(request);
	} catch (error) {
		if (!isCreationOutcomeUnconfirmed(error)) throw error;
		const status = await client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query({
			idempotencyKey: request.idempotencyKey,
		});
		if (status.found) {
			return {
				ok: true,
				createdByEarlierRequestWithSameIdempotencyKey: true,
				taskId: status.taskId,
				taskIncarnationCreatedAtEpochMs: status.taskIncarnationCreatedAtEpochMs ?? undefined,
				createdBacklogTaskCard: status.createdBacklogTaskCard,
			};
		}
		return await client.workspace.createBacklogTaskCardForPeerInstance.mutate(request);
	}
}
