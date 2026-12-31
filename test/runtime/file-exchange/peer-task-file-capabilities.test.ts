import { createServer, type RequestListener } from "node:http";
import { afterEach, expect, it } from "vitest";
import { PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION } from "../../../src/core/peer-kanban-instance-access-contract";
import {
	openPeerTaskFileStream,
	type PeerFileExchangeOutboundEndpoint,
} from "../../../src/peer-kanban-instance-access/peer-file-exchange-transport";

const close: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.all(close.splice(0).map((fn) => fn()));
});

async function endpoint(listener: RequestListener): Promise<PeerFileExchangeOutboundEndpoint> {
	const server = createServer(listener);
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
	close.push(
		() =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	);
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error("没有本地测试端口");
	return {
		ingressBaseUrl: `http://127.0.0.1:${addr.port}`,
		endpointId: String(addr.port),
		endpointLabel: "test",
		accessToken: "a".repeat(40),
		persistentKanbanInstanceId: "legacyinst01",
		displayName: "Legacy Peer",
		grantId: "legacy-grant",
		tlsCertificateSha256Fingerprint: null,
	};
}

it.each([
	{ supports: undefined, level: "act_as_user", code: "PEER_UPGRADE_REQUIRED", status: 501, fallback: false },
	{ supports: false, level: "act_as_user", code: "PEER_UPGRADE_REQUIRED", status: 501, fallback: true },
	{ supports: true, level: "operate", code: "PEER_PERMISSION_DENIED", status: 403, fallback: false },
])(
	"工作区文件握手能力 $supports、权限 $level、备用端点 $fallback 时，不投递 GET 或 HEAD 下载请求",
	async ({ supports, level, code, status, fallback }) => {
		const requests: string[] = [];
		const peer = await endpoint((req, res) => {
			req.resume();
			requests.push(req.url ?? "");
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					result: {
						data: {
							owningPersistentKanbanInstanceId: "legacyinst01",
							owningDisplayName: "Legacy Peer",
							owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
							owningKanbanRuntimeCodeVersion: "0.1.60",
							grantId: "legacy-grant",
							grantedPermissionLevel: level,
							acceptsNewTasksFromPeerInstances: true,
							releasesTasksToPeerInstances: false,
							supportsTaskWorkspaceFiles: supports,
						},
					},
				}),
			);
		});
		const source = fallback
			? { ...(await endpoint((req) => req.socket.destroy())), fallbackEndpoints: [peer] }
			: peer;
		for (const method of ["GET", "HEAD"] as const) {
			await expect(
				openPeerTaskFileStream({
					endpoint: source,
					workspaceId: "w",
					query: new URLSearchParams({ path: "test.md" }),
					method,
					headers: {},
					signal: new AbortController().signal,
				}),
			).rejects.toMatchObject({ code, httpStatus: status });
		}
		expect(requests).toHaveLength(2);
		expect(requests.some((url) => url.includes("peer-task-file-download"))).toBe(false);
	},
);
