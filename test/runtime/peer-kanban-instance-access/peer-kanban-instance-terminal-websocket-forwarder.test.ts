import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN,
	PEER_TERMINAL_WS_CLOSE_CODE_NOT_FOUND,
	PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
	PEER_TERMINAL_WS_CLOSE_CODE_PROTOCOL_MISMATCH,
	PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED,
} from "../../../src/core/peer-kanban-instance-terminal-websocket-close-codes";
import { upsertPairedPeerKanbanInstance } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { onPeerKanbanInstanceAccessTokenRejected } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import { forwardTerminalWebSocketUpgradeToOwningPeerKanbanInstance } from "../../../src/server/peer-kanban-instance-terminal-websocket-forwarder";
import { createTerminalWebSocketBridge } from "../../../src/terminal/ws-server";
import { createTempDir } from "../../utilities/temp-dir";

const servers: Server[] = [];
const wsServers: WebSocketServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
	for (const ws of sockets.splice(0)) ws.terminate();
	await Promise.all(wsServers.splice(0).map((wss) => new Promise<void>((resolve) => wss.close(() => resolve()))));
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve());
					server.closeAllConnections();
				}),
		),
	);
	vi.unstubAllEnvs();
});

async function startProxyServerForPeerTarget(peerId: string): Promise<number> {
	const proxyServer = createServer();
	proxyServer.on("upgrade", (request, socket, head) => {
		const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
		void forwardTerminalWebSocketUpgradeToOwningPeerKanbanInstance({
			request,
			socket: socket as Socket,
			head,
			requestUrl,
			target: { persistentKanbanInstanceId: peerId, workspaceId: "proj" },
		});
	});
	servers.push(proxyServer);
	await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
	return (proxyServer.address() as AddressInfo).port;
}

describe("跨实例终端 WebSocket 转发器与懒加载", () => {
	it.each([
		[401, PEER_TERMINAL_WS_CLOSE_CODE_UNAUTHORIZED],
		[403, PEER_TERMINAL_WS_CLOSE_CODE_FORBIDDEN],
		[404, PEER_TERMINAL_WS_CLOSE_CODE_NOT_FOUND],
		[426, PEER_TERMINAL_WS_CLOSE_CODE_PROTOCOL_MISMATCH],
		[502, PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE],
	] as const)(
		"上游返回 HTTP %d 时，转发器完成本地升级并以确定性关闭码 %d 关闭",
		async (httpStatus, expectedCloseCode) => {
			const home = createTempDir("kanban-peer-term-fwd-");
			vi.stubEnv("HOME", home.path);
			vi.stubEnv("USERPROFILE", home.path);

			const rejectedPeers: string[] = [];
			const unregisterObserver = onPeerKanbanInstanceAccessTokenRejected((peerId) => {
				rejectedPeers.push(peerId);
			});
			try {
				const upstream = createServer();
				upstream.on("upgrade", (_request, socket) => {
					socket.end(`HTTP/1.1 ${httpStatus} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
				});
				servers.push(upstream);
				await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
				const upstreamPort = (upstream.address() as AddressInfo).port;

				await upsertPairedPeerKanbanInstance({
					persistentKanbanInstanceId: "aaaaaaaaaaaa",
					displayName: "M4 MM",
					ingressBaseUrl: `http://127.0.0.1:${upstreamPort}`,
					grantId: "grant-1",
					accessToken: "t".repeat(43),
					addedAtEpochMs: 1,
				});

				const proxyPort = await startProxyServerForPeerTarget("aaaaaaaaaaaa");
				const ws = new WebSocket(
					`ws://127.0.0.1:${proxyPort}/api/terminal/control?taskId=t1&workspaceId=aaaaaaaaaaaa~proj`,
				);
				sockets.push(ws);

				const closeEvent = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
					ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
					ws.once("error", reject);
				});
				expect(closeEvent.code).toBe(expectedCloseCode);
				expect(closeEvent.reason.length).toBeGreaterThan(0);
				if (httpStatus === 401) {
					expect(rejectedPeers).toContain("aaaaaaaaaaaa");
				} else {
					expect(rejectedPeers).toEqual([]);
				}
			} finally {
				unregisterObserver();
			}
		},
	);

	it("上游返回 101 时，双向帧透明透传", async () => {
		const home = createTempDir("kanban-peer-term-fwd-101-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const upstreamWss = new WebSocketServer({ noServer: true });
		wsServers.push(upstreamWss);
		const upstream = createServer();
		upstream.on("upgrade", (request, socket, head) => {
			upstreamWss.handleUpgrade(request, socket, head, (ws) => {
				ws.on("message", (data) => ws.send(`echo:${String(data)}`));
			});
		});
		servers.push(upstream);
		await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
		const upstreamPort = (upstream.address() as AddressInfo).port;

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: "aaaaaaaaaaaa",
			displayName: "M4 MM",
			ingressBaseUrl: `http://127.0.0.1:${upstreamPort}`,
			grantId: "grant-1",
			accessToken: "t".repeat(43),
			addedAtEpochMs: 1,
		});

		const proxyPort = await startProxyServerForPeerTarget("aaaaaaaaaaaa");
		const ws = new WebSocket(`ws://127.0.0.1:${proxyPort}/api/terminal/io?taskId=t1&workspaceId=aaaaaaaaaaaa~proj`);
		sockets.push(ws);

		const echoed = await new Promise<string>((resolve, reject) => {
			ws.once("open", () => ws.send("hello"));
			ws.once("message", (data) => resolve(String(data)));
			ws.once("error", reject);
		});
		expect(echoed).toBe("echo:hello");
	});

	it("终端桥支持异步懒加载，发给旧端的控制帧降级路由失败分类", async () => {
		const dummyMainServer = createServer();
		const ingressServer = createServer();
		servers.push(dummyMainServer, ingressServer);
		let resolvedCount = 0;
		const summary: RuntimeTaskSessionSummary = {
			...createDefaultAcpSummary("t1", "omp"),
			interruptionEvidence: {
				kind: "routing_failed",
				observedAtMs: 71,
				runtimeSessionIncarnationId: null,
				turnSequence: 0,
			},
		};
		const fakeManager = {
			attach: (_id: string, listener: { onState?: (value: RuntimeTaskSessionSummary) => void }) => {
				listener.onState?.(summary);
				return () => undefined;
			},
			recoverStaleSession: () => undefined,
			onOutput: () => () => undefined,
			onSummary: () => () => undefined,
			onExit: () => () => undefined,
			getSummary: () => null,
			getRestoreSnapshot: async () => ({ snapshot: null, isMirrorCurrent: () => true }),
			writeInput: () => true,
			resize: () => true,
			pauseOutput: () => undefined,
			resumeOutput: () => undefined,
			listSummaries: () => [],
		};
		const bridge = createTerminalWebSocketBridge({
			server: dummyMainServer,
			resolveTerminalManager: async (workspaceId) => {
				expect(workspaceId).toBe("lazy-project");
				resolvedCount += 1;
				await new Promise((resolve) => setTimeout(resolve, 15));
				return fakeManager as never;
			},
			isTerminalIoWebSocketPath: (pathname) => pathname === "/api/terminal/io",
			isTerminalControlWebSocketPath: (pathname) => pathname === "/api/terminal/control",
		});
		ingressServer.on("upgrade", (request, socket, head) => {
			bridge.acceptAuthenticatedUpgradeFromPeerKanbanInstanceIngress(request, socket as Socket, head, {
				clientIdPrefix: "peer-aaaaaaaaaaaa-",
			});
		});
		await new Promise<void>((resolve) => ingressServer.listen(0, "127.0.0.1", resolve));
		const port = (ingressServer.address() as AddressInfo).port;

		const ws = new WebSocket(
			`ws://127.0.0.1:${port}/api/terminal/control?taskId=t1&workspaceId=lazy-project&clientId=c1`,
		);
		sockets.push(ws);
		try {
			const frame = await new Promise<unknown>((resolve, reject) => {
				ws.once("message", (data) => resolve(JSON.parse(data.toString())));
				ws.once("error", reject);
			});
			expect(resolvedCount).toBe(1);
			expect(frame).toMatchObject({ type: "state", summary: { interruptionEvidence: { kind: "unknown" } } });
			expect(summary.interruptionEvidence?.kind).toBe("routing_failed");
		} finally {
			ws.close();
			await bridge.close();
		}
	});

	it("所属实例查不到项目 TerminalSessionManager 时返回 HTTP 404，转发器映射为确定性 4404 而非 4502", async () => {
		const home = createTempDir("kanban-peer-ws-fwd-404-manager-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const dummyMainServer = createServer();
		const ingressServer = createServer();
		servers.push(dummyMainServer, ingressServer);
		const bridge = createTerminalWebSocketBridge({
			server: dummyMainServer,
			resolveTerminalManager: async () => null,
			isTerminalIoWebSocketPath: (pathname) => pathname === "/api/terminal/io",
			isTerminalControlWebSocketPath: (pathname) => pathname === "/api/terminal/control",
		});
		ingressServer.on("upgrade", (request, socket, head) => {
			bridge.acceptAuthenticatedUpgradeFromPeerKanbanInstanceIngress(request, socket as Socket, head, {
				clientIdPrefix: "peer-aaaaaaaaaaaa-",
			});
		});
		await new Promise<void>((resolve) => ingressServer.listen(0, "127.0.0.1", resolve));
		const ingressPort = (ingressServer.address() as AddressInfo).port;
		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: "aaaaaaaaaaaa",
			displayName: "M4 MM",
			ingressBaseUrl: `http://127.0.0.1:${ingressPort}`,
			grantId: "grant-1",
			accessToken: "t".repeat(43),
			addedAtEpochMs: 1,
		});

		const proxyPort = await startProxyServerForPeerTarget("aaaaaaaaaaaa");
		try {
			const ws = new WebSocket(
				`ws://127.0.0.1:${proxyPort}/api/terminal/io?taskId=t1&workspaceId=aaaaaaaaaaaa~missing-proj`,
			);
			sockets.push(ws);
			const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
				ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
				ws.once("error", reject);
			});
			expect(closed.code).toBe(PEER_TERMINAL_WS_CLOSE_CODE_NOT_FOUND);
		} finally {
			await bridge.close();
		}
	});
});
