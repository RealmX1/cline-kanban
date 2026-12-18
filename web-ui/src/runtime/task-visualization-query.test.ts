import { beforeEach, expect, it, vi } from "vitest";
import { fetchTaskVisualizationArtifacts } from "@/runtime/task-visualization-query";

const queries = vi.hoisted(() => ({ handshake: vi.fn(), list: vi.fn() }));
vi.mock("@/runtime/trpc-client", () => ({
	getRuntimeTrpcClient: (workspaceId: string | null) =>
		workspaceId === null
			? { peerInstanceAccess: { checkPairedPeer: { query: queries.handshake } } }
			: { taskVisualizationArtifacts: { list: { query: queries.list } } },
}));

beforeEach(() => {
	vi.resetAllMocks();
});
it.each([
	[{ reachable: true, compatibility: "compatible", handshake: {} }, "尚不支持"],
	[{ reachable: true, compatibility: "protocol_version_mismatch", handshake: {} }, "协议版本不一致"],
	[{ reachable: false, failureKind: "access_denied" }, "授权可能已撤销"],
	[{ reachable: false, failureKind: "unreachable" }, "不可达"],
	[
		{ reachable: false, failureKind: "peer_reported_error", failureReasonCode: "tls_certificate_mismatch" },
		"证书指纹",
	],
	[
		{ reachable: false, failureKind: "peer_reported_error", failureReasonCode: "protocol_version_mismatch" },
		"协议版本不一致",
	],
] as const)("握手返回 %j 时明确提示并跳过查询", async (check, reason) => {
	queries.handshake.mockResolvedValue({ check });
	await expect(fetchTaskVisualizationArtifacts("aaaaaaaaaaaa~workspace", "task")).rejects.toThrow(reason);
	expect(queries.list).not.toHaveBeenCalled();
});

it("本机直接读取，已声明能力的对端才查询清单", async () => {
	await fetchTaskVisualizationArtifacts("workspace", "task");
	expect(queries.handshake).not.toHaveBeenCalled();
	queries.handshake.mockResolvedValue({
		check: { reachable: true, compatibility: "compatible", handshake: { supportsTaskVisualizationRead: true } },
	});
	await fetchTaskVisualizationArtifacts("aaaaaaaaaaaa~workspace", "task");
	expect(queries.list).toHaveBeenCalledTimes(2);
});
