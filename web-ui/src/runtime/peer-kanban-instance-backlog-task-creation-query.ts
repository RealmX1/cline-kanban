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

function trpcErrorCodeOf(error: unknown): unknown {
	return error instanceof TRPCClientError ? (error.data as { code?: unknown } | undefined)?.code : undefined;
}

// 写请求发出后结果不明：转发层报「结果未确认」、没等到应答、连接中断。权限、参数、对端明确拒绝不在其列。
function isCreationOutcomeUnconfirmed(error: unknown): boolean {
	if (isRuntimeTrpcTransportFailure(error)) return true;
	const code = trpcErrorCodeOf(error);
	return (
		code === "BAD_GATEWAY" || code === "GATEWAY_TIMEOUT" || code === "TIMEOUT" || code === "INTERNAL_SERVER_ERROR"
	);
}

function errorMessageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// 结果不明时先按原键查：查到就是那张卡；确认没有才用同一个请求再发一次。再不明就抛出，调用方保留原键供下次重试。
// 被拒（FORBIDDEN，例如上次回执丢失之后授权降成了只读）时也先按原键查一次：只读档仍能查，查到就是上次建好的那张卡。
export async function createBacklogTaskCardOnOwningPeerKanbanInstance(
	qualifiedWorkspaceId: string,
	{ legacyFingerprint, ...request }: PeerKanbanInstanceBacklogTaskCreationRequest & { legacyFingerprint?: true },
): Promise<PeerKanbanInstanceBacklogTaskCreationResponse> {
	const client = getRuntimeTrpcClient(qualifiedWorkspaceId);
	const findEarlierCreationWithSameKey = async (): Promise<PeerKanbanInstanceBacklogTaskCreationResponse | null> => {
		const status = await client.workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus.query({
			idempotencyKey: request.idempotencyKey,
		});
		return status.found
			? {
					ok: true,
					createdByEarlierRequestWithSameIdempotencyKey: true,
					taskId: status.taskId,
					taskIncarnationCreatedAtEpochMs: status.taskIncarnationCreatedAtEpochMs ?? undefined,
					createdBacklogTaskCard: status.createdBacklogTaskCard,
				}
			: null;
	};
	// 退役前的完整请求已无法重建。原键只查询，避免按新指纹重投或生成第二张卡。
	if (legacyFingerprint) {
		const earlier = await findEarlierCreationWithSameKey();
		if (!earlier)
			throw new Error("旧建卡请求结果尚未确认，未重新提交。请先到所属设备核对，确需另建时请修改标题或正文。");
		return earlier;
	}
	try {
		return await client.workspace.createBacklogTaskCardForPeerInstance.mutate(request);
	} catch (error) {
		if (trpcErrorCodeOf(error) === "FORBIDDEN") {
			const earlier = await findEarlierCreationWithSameKey().catch(() => null);
			if (earlier) return earlier;
			throw error;
		}
		if (!isCreationOutcomeUnconfirmed(error)) throw error;
		let earlier: PeerKanbanInstanceBacklogTaskCreationResponse | null;
		try {
			earlier = await findEarlierCreationWithSameKey();
		} catch (statusError) {
			// 查也查不到：保留「可能已经建好」这一句，用户才不会以为请求根本没到、改几个字再提交。
			throw new Error(
				`${errorMessageOf(error)}（按原请求查询结果也没有成功：${errorMessageOf(statusError)}）。所属设备可能已经建好这张卡；内容不变再提交一次不会重复建卡。`,
			);
		}
		if (earlier) return earlier;
		return await client.workspace.createBacklogTaskCardForPeerInstance.mutate(request);
	}
}
