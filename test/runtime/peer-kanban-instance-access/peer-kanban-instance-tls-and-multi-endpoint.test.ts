import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import {
	connect as connectTcp,
	createServer as createNetServer,
	type Server as NetServer,
	type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
	decodePeerKanbanInstancePairingCode,
	describePeerKanbanInstanceIngressListenerExposureWarnings,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
} from "../../../src/core/peer-kanban-instance-access-contract";
import { PEER_KANBAN_INSTANCE_STATE_STREAM_PATH } from "../../../src/core/peer-kanban-instance-state-stream-contract";
import {
	PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE,
	PEER_TERMINAL_WS_CLOSE_CODE_TLS_MISMATCH,
} from "../../../src/core/peer-kanban-instance-terminal-websocket-close-codes";
import {
	listPairedPeerKanbanInstances,
	removePairedPeerKanbanInstance,
	upsertPairedPeerKanbanInstance,
} from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	checkPairedPeerKanbanInstanceByNameOrId,
	issuePeerKanbanInstanceAccessGrantWithPairingCode,
	pairWithOwningKanbanInstanceUsingPairingCode,
	probePairedPeerKanbanInstanceEndpointsByNameOrId,
	updatePairedPeerKanbanInstanceEndpoints,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import { onPeerKanbanInstanceAccessTokenRejected } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import {
	clearRuntimePeerKanbanInstanceTracking,
	getRuntimeActiveIngressEndpointIdForPeer,
	getRuntimePeerKanbanInstanceLiveObservation,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import {
	generateSelfSignedPeerIngressTlsMaterial,
	loadConfiguredPeerIngressTlsMaterial,
	readOrCreateSelfSignedPeerIngressTlsMaterial,
	rotateSelfSignedPeerIngressTlsMaterial,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-tls-certificate";
import {
	buildPeerKanbanInstanceStateStreamWebSocketOptions,
	PeerKanbanInstanceInsecureDowngradeRejectedError,
	PeerKanbanInstanceTlsCertificateMismatchError,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-tls-transport";
import { readPeerKanbanInstanceProjectCatalog } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-project-catalog";
import {
	readPeerKanbanInstanceAccessLocalSettings,
	updatePeerKanbanInstanceAccessLocalSettings,
} from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import {
	createPeerKanbanInstanceRuntimeStateSource,
	PeerKanbanInstanceWorkspaceStateUnavailableError,
} from "../../../src/server/peer-kanban-instance-runtime-state-source";
import { createPeerKanbanInstanceStateStreamClientManager } from "../../../src/server/peer-kanban-instance-state-stream-client";
import { forwardTerminalWebSocketUpgradeToOwningPeerKanbanInstance } from "../../../src/server/peer-kanban-instance-terminal-websocket-forwarder";

async function findFreeLoopbackPort(): Promise<number> {
	const server = createNetServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	await new Promise<void>((resolve) => server.close(() => resolve()));
	if (!address || typeof address === "string") throw new Error("未取得空闲端口");
	return address.port;
}

async function closeServer(server: HttpServer | HttpsServer | NetServer): Promise<void> {
	await new Promise<void>((resolve) => {
		server.close(() => resolve());
		if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
			server.closeAllConnections();
		}
	});
}

function createFakeOwningPeerHttpsServer(input: {
	owningInstanceId: string;
	owningDisplayName: string;
	expectedToken: string;
	certPem: string;
	keyPem: string;
	projects?: Array<{ id: string; name: string; path: string }>;
	onRequest?: (url: string) => void;
}): {
	server: HttpsServer;
	requestCount: () => number;
	setFailWith401: (fail: boolean) => void;
} {
	let count = 0;
	let fail401 = false;
	const projects = input.projects ?? [{ id: "proj-a", name: "proj-a", path: "/tmp/proj-a" }];
	const server = createHttpsServer({ cert: input.certPem, key: input.keyPem, minVersion: "TLSv1.2" }, (req, res) => {
		count += 1;
		input.onRequest?.(req.url ?? "/");
		if (fail401 || req.headers.authorization !== `Bearer ${input.expectedToken}`) {
			res.writeHead(401, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		const pathname = new URL(req.url ?? "/", "https://localhost").pathname;
		if (pathname === "/api/trpc/peerInstanceAccess.handshakeWithOwningInstance") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					result: {
						data: {
							owningPersistentKanbanInstanceId: input.owningInstanceId,
							owningDisplayName: input.owningDisplayName,
							owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
							owningKanbanRuntimeCodeVersion: "0.1.68",
							grantId: "grant-test-1",
							grantedPermissionLevel: "operate",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
						},
					},
				}),
			);
			return;
		}
		if (pathname === "/api/trpc/projects.list") {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					result: {
						data: {
							projects: projects.map((project) => ({
								id: project.id,
								name: project.name,
								path: project.path,
								taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							})),
						},
					},
				}),
			);
			return;
		}
		res.writeHead(404, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error: "not found" }));
	});
	return {
		server,
		requestCount: () => count,
		setFailWith401: (fail: boolean) => {
			fail401 = fail;
		},
	};
}

describe("对端入口端到端 TLS、单对端多端点热切换与细粒度故障归因", () => {
	let tempHome: string;
	let previousHome: string | undefined;
	let previousUserProfile: string | undefined;
	const serversToClose: Array<HttpServer | HttpsServer | NetServer> = [];
	const netSocketsToDestroy: Socket[] = [];
	const socketsToClose: WebSocket[] = [];
	const trackedPeerIds: string[] = [];

	beforeEach(() => {
		tempHome = mkdtempSync(join(tmpdir(), "kanban-peer-tls-multi-endpoint-"));
		previousHome = process.env.HOME;
		previousUserProfile = process.env.USERPROFILE;
		process.env.HOME = tempHome;
		process.env.USERPROFILE = tempHome;
	});

	afterEach(async () => {
		for (const ws of socketsToClose.splice(0)) {
			try {
				ws.terminate();
			} catch {
				// 忽略已关闭连接。
			}
		}
		for (const socket of netSocketsToDestroy.splice(0)) {
			try {
				socket.destroy();
			} catch {
				// 忽略已销毁连接。
			}
		}
		for (const server of serversToClose.splice(0)) {
			await closeServer(server);
		}
		for (const peerId of trackedPeerIds.splice(0)) {
			clearRuntimePeerKanbanInstanceTracking(peerId);
		}
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		if (previousUserProfile === undefined) delete process.env.USERPROFILE;
		else process.env.USERPROFILE = previousUserProfile;
		rmSync(tempHome, { recursive: true, force: true });
	});

	it("自签 X.509 v3 证书零外部依赖生成、持久化复用与主动轮换", async () => {
		const first = await readOrCreateSelfSignedPeerIngressTlsMaterial("inst12345678");
		const second = await readOrCreateSelfSignedPeerIngressTlsMaterial("inst12345678");
		expect(first.sha256Fingerprint).toMatch(/^[0-9a-f]{64}$/u);
		expect(second.sha256Fingerprint).toBe(first.sha256Fingerprint);
		expect(second.certPem).toBe(first.certPem);

		const x509 = new X509Certificate(first.certPem);
		expect(x509.subject).toContain("cline-kanban-peer-inst12345678");
		expect(x509.ca).toBe(false);
		expect(x509.subjectAltName).toContain("DNS:localhost");

		const rotated = await rotateSelfSignedPeerIngressTlsMaterial("inst12345678");
		expect(rotated.sha256Fingerprint).toMatch(/^[0-9a-f]{64}$/u);
		expect(rotated.sha256Fingerprint).not.toBe(first.sha256Fingerprint);
		const afterRotate = await readOrCreateSelfSignedPeerIngressTlsMaterial("inst12345678");
		expect(afterRotate.sha256Fingerprint).toBe(rotated.sha256Fingerprint);

		// 开启 TLS 后绑定非尾网地址不再报明文 HTTP 风险。
		expect(
			describePeerKanbanInstanceIngressListenerExposureWarnings({
				host: "0.0.0.0",
				port: 3611,
				tls: { mode: "self_signed" },
			}),
		).toEqual([]);
		expect(
			describePeerKanbanInstanceIngressListenerExposureWarnings({
				host: "0.0.0.0",
				port: 3611,
			}),
		).toHaveLength(1);

		// 开启 self_signed 后签发的一次性配对码自动携带当前证书指纹。
		await updatePeerKanbanInstanceAccessLocalSettings({
			ingressListener: { host: "127.0.0.1", port: 3611, tls: { mode: "self_signed" } },
		});
		const issued = await issuePeerKanbanInstanceAccessGrantWithPairingCode({
			accessorDisplayName: "M2",
			permissionLevel: "operate",
		});
		const decoded = decodePeerKanbanInstancePairingCode(issued.pairingCode);
		expect(decoded.tlsCertificateSha256Fingerprint).toMatch(/^[0-9a-f]{64}$/u);
	});

	it("Pinned TLS 指纹校验在发送 Bearer 令牌前阻断 MITM 伪造证书，且拒绝静默降级明文 HTTP", async () => {
		const legitCert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "own111111111" });
		const mitmCert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "own111111111" });
		const token = "a".repeat(48);

		const legit = createFakeOwningPeerHttpsServer({
			owningInstanceId: "own111111111",
			owningDisplayName: "ws-a",
			expectedToken: token,
			certPem: legitCert.certPem,
			keyPem: legitCert.keyPem,
		});
		const mitm = createFakeOwningPeerHttpsServer({
			owningInstanceId: "own111111111",
			owningDisplayName: "ws-a",
			expectedToken: token,
			certPem: mitmCert.certPem,
			keyPem: mitmCert.keyPem,
		});
		serversToClose.push(legit.server, mitm.server);
		await new Promise<void>((resolve) => legit.server.listen(0, "127.0.0.1", resolve));
		await new Promise<void>((resolve) => mitm.server.listen(0, "127.0.0.1", resolve));
		const legitPort = (legit.server.address() as { port: number }).port;
		const mitmPort = (mitm.server.address() as { port: number }).port;

		// 正确指纹：同一自签证书经 127.0.0.1 与 localhost 均可无缝通过。
		for (const host of ["127.0.0.1", "localhost"]) {
			const client = createPeerKanbanInstanceIngressTrpcClient({
				ingressBaseUrl: `https://${host}:${legitPort}`,
				accessToken: token,
				tlsCertificateSha256Fingerprint: legitCert.sha256Fingerprint,
			});
			const list = await client.projects.list.query();
			expect(list.projects).toHaveLength(1);
		}
		expect(legit.requestCount()).toBe(2);

		// MITM 伪造证书：在写入任何 HTTP 请求头之前直接阻断，MITM 端收到 0 个请求。
		const mitmClient = createPeerKanbanInstanceIngressTrpcClient({
			ingressBaseUrl: `https://127.0.0.1:${mitmPort}`,
			accessToken: token,
			tlsCertificateSha256Fingerprint: legitCert.sha256Fingerprint,
		});
		let caughtMitmError: unknown;
		try {
			await mitmClient.projects.list.query();
		} catch (error) {
			caughtMitmError = error;
		}
		expect(mitm.requestCount()).toBe(0);
		const classifiedMitm = classifyPeerKanbanInstanceIngressRequestFailure(caughtMitmError, {
			ingressBaseUrl: `https://127.0.0.1:${mitmPort}`,
		});
		expect(classifiedMitm.kind).toBe("peer_reported_error");
		expect(classifiedMitm.reasonCode).toBe("tls_certificate_mismatch");

		// 已固定指纹时尝试拨明文 http:// 必须当场拒绝。
		const downgradeClient = createPeerKanbanInstanceIngressTrpcClient({
			ingressBaseUrl: `http://127.0.0.1:${legitPort}`,
			accessToken: token,
			tlsCertificateSha256Fingerprint: legitCert.sha256Fingerprint,
		});
		let downgradeError: unknown;
		try {
			await downgradeClient.projects.list.query();
		} catch (error) {
			downgradeError = error;
		}
		expect(downgradeError).toBeDefined();
		expect((downgradeError as { cause?: unknown }).cause).toBeInstanceOf(
			PeerKanbanInstanceInsecureDowngradeRejectedError,
		);
		expect(classifyPeerKanbanInstanceIngressRequestFailure(downgradeError).reasonCode).toBe("tls_handshake_failed");
	});

	it("终端 WebSocket 转发器验证端到端 TLS 指纹并在不匹配时返回 4504 且零字节泄露令牌", async () => {
		const legitCert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "term11111111" });
		const mitmCert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "term11111111" });
		const token = "b".repeat(48);
		let mitmSawUpgrade = false;

		const upstreamWss = new WebSocketServer({ noServer: true });
		const mitmHttps = createHttpsServer({ cert: mitmCert.certPem, key: mitmCert.keyPem, minVersion: "TLSv1.2" });
		mitmHttps.on("upgrade", (req, socket, head) => {
			mitmSawUpgrade = true;
			upstreamWss.handleUpgrade(req, socket, head, (ws) => ws.close(1000));
		});
		serversToClose.push(mitmHttps);
		await new Promise<void>((resolve) => mitmHttps.listen(0, "127.0.0.1", resolve));
		const mitmPort = (mitmHttps.address() as { port: number }).port;

		trackedPeerIds.push("term11111111");
		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: "term11111111",
			displayName: "ws-a",
			ingressBaseUrl: `https://127.0.0.1:${mitmPort}`,
			tlsCertificateSha256Fingerprint: legitCert.sha256Fingerprint,
			grantId: "grant-term",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});

		const localForwarder = createHttpServer();
		localForwarder.on("upgrade", (request, socket, head) => {
			void forwardTerminalWebSocketUpgradeToOwningPeerKanbanInstance({
				request,
				socket: socket as Socket,
				head,
				requestUrl: new URL(request.url ?? "/", "http://127.0.0.1"),
				target: { persistentKanbanInstanceId: "term11111111", workspaceId: "proj-a" },
			});
		});
		serversToClose.push(localForwarder);
		await new Promise<void>((resolve) => localForwarder.listen(0, "127.0.0.1", resolve));
		const forwarderPort = (localForwarder.address() as { port: number }).port;

		const closed = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
			const ws = new WebSocket(
				`ws://127.0.0.1:${forwarderPort}/api/terminal/io?workspaceId=term11111111~proj-a&taskId=t1`,
			);
			socketsToClose.push(ws);
			ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
			ws.once("error", reject);
		});
		expect(mitmSawUpgrade).toBe(false);
		expect(closed.code).toBe(PEER_TERMINAL_WS_CLOSE_CODE_TLS_MISMATCH);
		expect(closed.reason).toContain("指纹");

		// 本地转发端口未监听时返回 4502 且 reason 明确区分本机转发端口未监听。
		const unusedPort = await findFreeLoopbackPort();
		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: "term11111111",
			displayName: "ws-a",
			ingressBaseUrl: `https://127.0.0.1:${unusedPort}`,
			tlsCertificateSha256Fingerprint: legitCert.sha256Fingerprint,
			grantId: "grant-term",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});
		const closedTunnelDown = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
			const ws = new WebSocket(
				`ws://127.0.0.1:${forwarderPort}/api/terminal/io?workspaceId=term11111111~proj-a&taskId=t1`,
			);
			socketsToClose.push(ws);
			ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
			ws.once("error", reject);
		});
		expect(closedTunnelDown.code).toBe(PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE);
		expect(closedTunnelDown.reason).toContain("本机转发端口");
		expect(closedTunnelDown.reason).toContain("未监听");
	});

	it("细粒度故障归因准确区分本机转发端口未监听、隧道远端不可达、远端端口拒绝与超时", () => {
		const connRefused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:13611"), { code: "ECONNREFUSED" });
		const localTunnelRefused = classifyPeerKanbanInstanceIngressRequestFailure(connRefused, {
			ingressBaseUrl: "https://127.0.0.1:13611",
		});
		expect(localTunnelRefused.kind).toBe("unreachable");
		expect(localTunnelRefused.reasonCode).toBe("local_tunnel_port_not_listening");
		expect(localTunnelRefused.message).toContain("本机转发端口");

		const remoteRefused = classifyPeerKanbanInstanceIngressRequestFailure(
			Object.assign(new Error("connect ECONNREFUSED 100.96.53.77:3611"), { code: "ECONNREFUSED" }),
			{ ingressBaseUrl: "https://100.96.53.77:3611" },
		);
		expect(remoteRefused.reasonCode).toBe("remote_port_refused");

		const tunnelReset = classifyPeerKanbanInstanceIngressRequestFailure(
			Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
			{ ingressBaseUrl: "https://127.0.0.1:13611" },
		);
		expect(tunnelReset.reasonCode).toBe("tunnel_upstream_unreachable");

		const timeoutErr = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
		expect(
			classifyPeerKanbanInstanceIngressRequestFailure(timeoutErr, { ingressBaseUrl: "https://127.0.0.1:13611" })
				.reasonCode,
		).toBe("tunnel_upstream_unreachable");
		expect(
			classifyPeerKanbanInstanceIngressRequestFailure(timeoutErr, { ingressBaseUrl: "https://100.96.53.77:3611" })
				.reasonCode,
		).toBe("connection_timeout");

		const mismatchErr = new PeerKanbanInstanceTlsCertificateMismatchError("a".repeat(64), "b".repeat(64));
		expect(classifyPeerKanbanInstanceIngressRequestFailure(mismatchErr).reasonCode).toBe("tls_certificate_mismatch");
	});

	it("单对端多端点：auto_failover 在隧道断开时自动切备用直连、隧道恢复后自动回切，manual 模式则锁定并精确归因", async () => {
		const cert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "wsa222222222" });
		const token = "c".repeat(48);
		const peerId = "wsa222222222";
		trackedPeerIds.push(peerId);

		// 后端真实 HTTPS 所属实例（代表 ws-a）
		const owning = createFakeOwningPeerHttpsServer({
			owningInstanceId: peerId,
			owningDisplayName: "ws-a",
			expectedToken: token,
			certPem: cert.certPem,
			keyPem: cert.keyPem,
		});
		serversToClose.push(owning.server);
		await new Promise<void>((resolve) => owning.server.listen(0, "127.0.0.1", resolve));
		const directPort = (owning.server.address() as { port: number }).port;

		// 预占一个空闲端口模拟尚未开启的本地隧道端口（ECONNREFUSED）
		const tunnelPort = await findFreeLoopbackPort();

		// 先经直连端口完成配对，再免重配对追加隧道端点并设为最高优先级
		const pairingCode = Buffer.from(
			JSON.stringify({
				pairingCodeVersion: 1,
				owningPersistentKanbanInstanceId: peerId,
				owningDisplayName: "ws-a",
				grantId: "grant-test-1",
				accessToken: token,
				tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			}),
			"utf8",
		).toString("base64url");

		const paired = await pairWithOwningKanbanInstanceUsingPairingCode({
			ingressBaseUrl: `https://127.0.0.1:${directPort}`,
			pairingCode,
			endpointId: "tailscale-direct",
			endpointLabel: "Tailscale 直连",
			endpointKind: "tailnet_direct",
		});
		expect(paired.peer.tlsCertificateSha256Fingerprint).toBe(cert.sha256Fingerprint);

		// 免重配对配置双端点：[1: zorocloud-tunnel (未启动), 2: tailscale-direct (可用)]
		await updatePairedPeerKanbanInstanceEndpoints({
			instance: peerId,
			ingressEndpoints: [
				{
					id: "zorocloud-tunnel",
					label: "ZoroCloud 隧道",
					baseUrl: `https://127.0.0.1:${tunnelPort}`,
					kind: "local_tunnel",
				},
				{
					id: "tailscale-direct",
					label: "Tailscale 直连",
					baseUrl: `https://127.0.0.1:${directPort}`,
					kind: "tailnet_direct",
				},
			],
			activeIngressEndpointId: "zorocloud-tunnel",
			endpointSelectionMode: "auto_failover",
			skipHandshakeVerification: true,
		});

		// 并行探测全部候选端点：清晰区分隧道端口未监听 vs 备用端点可达。
		const probed = await probePairedPeerKanbanInstanceEndpointsByNameOrId("ws-a");
		expect(probed.probes).toHaveLength(2);
		const tunnelProbe = probed.probes.find((item) => item.endpoint.id === "zorocloud-tunnel");
		const directProbe = probed.probes.find((item) => item.endpoint.id === "tailscale-direct");
		expect(tunnelProbe).toBeDefined();
		expect(directProbe).toBeDefined();
		if (!tunnelProbe || !directProbe) return;
		expect(tunnelProbe.check.reachable).toBe(false);
		if (!tunnelProbe.check.reachable) {
			expect(tunnelProbe.check.failureReasonCode).toBe("local_tunnel_port_not_listening");
		}
		expect(directProbe.check.reachable).toBe(true);
		if (directProbe.check.reachable) {
			expect(directProbe.check.transportSecurityMode).toBe("tls_pinned_cert");
		}

		// 启动状态源（关闭 WS 状态流以确定性测试 HTTP 目录 + failover + 自动回切）。
		const stateSource = createPeerKanbanInstanceRuntimeStateSource({
			timing: {
				enablePeerStateStreamWebSocket: false,
				primaryEndpointRecoveryProbeIntervalMs: 60,
				primaryEndpointRecoveryConsecutiveSuccessesRequired: 2,
				consecutiveTransientFailuresBeforeUnreachable: 1,
			},
		});
		try {
			await stateSource.refreshProjectCatalogs();
			// 主端点未监听 -> auto_failover 自动切到备用端点 tailscale-direct，保持 reachable！
			const summariesAfterFailover = stateSource.listPeerProjectSummaries();
			expect(summariesAfterFailover).toHaveLength(1);
			expect(summariesAfterFailover[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityStatus: "reachable",
				activeIngressEndpointId: "tailscale-direct",
				activeIngressEndpointLabel: "Tailscale 直连",
				configuredIngressEndpointCount: 2,
				transportSecurityMode: "tls_pinned_cert",
				activeStateTransport: "http_polling",
			});

			// 此时启动本地 TCP 转发器（监听 tunnelPort 转发到 directPort），模拟隧道恢复！
			const tcpTunnel = createNetServer((clientSocket) => {
				const upstream = connectTcp({ host: "127.0.0.1", port: directPort });
				clientSocket.pipe(upstream);
				upstream.pipe(clientSocket);
				clientSocket.on("error", () => upstream.destroy());
				upstream.on("error", () => clientSocket.destroy());
			});
			serversToClose.push(tcpTunnel);
			await new Promise<void>((resolve) => tcpTunnel.listen(tunnelPort, "127.0.0.1", resolve));

			// 等待后台恢复探测连续 2 次成功后自动平滑回切到最高优先级主端点 zorocloud-tunnel。
			const deadline = Date.now() + 5_000;
			while (Date.now() < deadline) {
				const live = getRuntimePeerKanbanInstanceLiveObservation(peerId);
				if (live?.activeEndpointId === "zorocloud-tunnel") break;
				await new Promise((resolve) => setTimeout(resolve, 40));
			}
			expect(getRuntimePeerKanbanInstanceLiveObservation(peerId)?.activeEndpointId).toBe("zorocloud-tunnel");
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.activeIngressEndpointId).toBe(
				"zorocloud-tunnel",
			);

			// 停掉隧道并切到 manual 模式锁定 zorocloud-tunnel：绝不自动切备用，准确报告 local_tunnel_port_not_listening。
			await closeServer(tcpTunnel);
			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				activeIngressEndpointId: "zorocloud-tunnel",
				endpointSelectionMode: "manual",
				skipHandshakeVerification: true,
			});
			await stateSource.forceRecheckPeer?.(peerId);
			const summariesInManual = stateSource.listPeerProjectSummaries();
			expect(summariesInManual[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityStatus: "unreachable",
				reachabilityFailureReasonCode: "local_tunnel_port_not_listening",
				activeIngressEndpointId: "zorocloud-tunnel",
			});

			// 校验 listPairedPeerKanbanInstances 保留了原始 grant 且从未重新配对。
			const listed = await listPairedPeerKanbanInstances();
			expect(listed[0]?.grantId).toBe("grant-test-1");
			const checkManual = await checkPairedPeerKanbanInstanceByNameOrId("ws-a");
			expect(checkManual.check.reachable).toBe(false);
			if (!checkManual.check.reachable) {
				expect(checkManual.check.failureReasonCode).toBe("local_tunnel_port_not_listening");
			}
		} finally {
			stateSource.close?.();
		}
	});

	it("挂起 TLS 握手在超时/中止时立刻销毁底层 socket（HTTPS 与 WSS），本地回环直接 FIN 归因隧道上游不可达", async () => {
		const cert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "hang11111111" });
		const token = "d".repeat(48);

		// 1) 黑洞 TCP 服务：接受连接、消费 ClientHello 但永不回复 ServerHello，验证客户端超时中止并销毁底层 socket（F-01）。
		let closedCount = 0;
		const blackhole = createNetServer((socket) => {
			netSocketsToDestroy.push(socket);
			socket.resume();
			socket.on("close", () => {
				closedCount += 1;
			});
		});
		serversToClose.push(blackhole);
		await new Promise<void>((resolve) => blackhole.listen(0, "127.0.0.1", resolve));
		const blackholePort = (blackhole.address() as { port: number }).port;

		const startedAt = Date.now();
		const hangingClient = createPeerKanbanInstanceIngressTrpcClient(
			{
				ingressBaseUrl: `https://127.0.0.1:${blackholePort}`,
				accessToken: token,
				tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			},
			{ requestTimeoutMs: 180 },
		);
		await expect(hangingClient.projects.list.query()).rejects.toThrow();
		expect(Date.now() - startedAt).toBeLessThan(2_500);

		// 确认黑洞侧也收到了连接关闭（底层 tlsSocket 已被销毁而非泄漏）。
		const closeDeadline = Date.now() + 2_000;
		while (closedCount < 1 && Date.now() < closeDeadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		expect(closedCount).toBeGreaterThanOrEqual(1);

		// WSS 路径同样在 handshakeTimeout 到期后销毁挂起的 tlsSocket。
		const wsClosedBefore = closedCount;
		const wsStartedAt = Date.now();
		await new Promise<void>((resolve) => {
			const wsUrl = `wss://127.0.0.1:${blackholePort}${PEER_KANBAN_INSTANCE_STATE_STREAM_PATH}`;
			const wsOptions = buildPeerKanbanInstanceStateStreamWebSocketOptions({
				wsUrl,
				tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
				headers: { authorization: `Bearer ${token}` },
				handshakeTimeoutMs: 180,
			});
			const ws = new WebSocket(wsUrl, wsOptions);
			socketsToClose.push(ws);
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				resolve();
			};
			ws.once("error", finish);
			ws.once("close", finish);
		});
		expect(Date.now() - wsStartedAt).toBeLessThan(2_500);
		const wsCloseDeadline = Date.now() + 2_000;
		while (closedCount <= wsClosedBefore && Date.now() < wsCloseDeadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		expect(closedCount).toBeGreaterThan(wsClosedBefore);

		// 2) 回环 TCP 服务接受后立刻发干净 TCP FIN（模拟 frpc 监听但远端断连），必须归因 tunnel_upstream_unreachable（F-16）。
		const finServer = createNetServer((socket) => {
			netSocketsToDestroy.push(socket);
			socket.resume();
			socket.end();
		});
		serversToClose.push(finServer);
		await new Promise<void>((resolve) => finServer.listen(0, "127.0.0.1", resolve));
		const finPort = (finServer.address() as { port: number }).port;
		const finClient = createPeerKanbanInstanceIngressTrpcClient(
			{
				ingressBaseUrl: `https://127.0.0.1:${finPort}`,
				accessToken: token,
				tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			},
			{ requestTimeoutMs: 1_500 },
		);
		let finError: unknown;
		try {
			await finClient.projects.list.query();
		} catch (error) {
			finError = error;
		}
		expect(finError).toBeDefined();
		expect(
			classifyPeerKanbanInstanceIngressRequestFailure(finError, {
				ingressBaseUrl: `https://127.0.0.1:${finPort}`,
			}).reasonCode,
		).toBe("tunnel_upstream_unreachable");
	});

	it("端点更新安全守卫：禁止 null+http 静默降级、校验误返 401 不触发撤权清缓存、归一化混合大小写 ID 且优先校验新增端点", async () => {
		const cert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "sec111111111" });
		const otherCert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "oth999999999" });
		const token = "e".repeat(48);
		const peerId = "sec111111111";
		trackedPeerIds.push(peerId);

		const primary = createFakeOwningPeerHttpsServer({
			owningInstanceId: peerId,
			owningDisplayName: "ws-sec",
			expectedToken: token,
			certPem: cert.certPem,
			keyPem: cert.keyPem,
		});
		const backup = createFakeOwningPeerHttpsServer({
			owningInstanceId: peerId,
			owningDisplayName: "ws-sec",
			expectedToken: token,
			certPem: cert.certPem,
			keyPem: cert.keyPem,
		});
		const unrelated401 = createFakeOwningPeerHttpsServer({
			owningInstanceId: "oth999999999",
			owningDisplayName: "other",
			expectedToken: "z".repeat(48),
			certPem: otherCert.certPem,
			keyPem: otherCert.keyPem,
		});
		unrelated401.setFailWith401(true);
		serversToClose.push(primary.server, backup.server, unrelated401.server);
		await Promise.all([
			new Promise<void>((resolve) => primary.server.listen(0, "127.0.0.1", resolve)),
			new Promise<void>((resolve) => backup.server.listen(0, "127.0.0.1", resolve)),
			new Promise<void>((resolve) => unrelated401.server.listen(0, "127.0.0.1", resolve)),
		]);
		const primaryPort = (primary.server.address() as { port: number }).port;
		const backupPort = (backup.server.address() as { port: number }).port;
		const unrelatedPort = (unrelated401.server.address() as { port: number }).port;

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: peerId,
			displayName: "ws-sec",
			ingressBaseUrl: `https://127.0.0.1:${primaryPort}`,
			ingressEndpoints: [
				{
					id: "primary",
					label: "主端点",
					baseUrl: `https://127.0.0.1:${primaryPort}`,
					kind: "local_tunnel",
				},
			],
			activeIngressEndpointId: "primary",
			tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			grantId: "grant-sec",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});

		// F-02: 传 tlsCertificateSha256Fingerprint: null + http:// 且未显式 allowInsecureHttpDowngrade 必须被拒。
		await expect(
			updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				ingressEndpoints: [
					{
						id: "plain",
						label: "明文降级尝试",
						baseUrl: `http://127.0.0.1:${primaryPort}`,
						kind: "custom",
					},
				],
				activeIngressEndpointId: "plain",
				tlsCertificateSha256Fingerprint: null,
				skipHandshakeVerification: true,
			}),
		).rejects.toThrow("allowInsecureHttpDowngrade");

		// F-06: 误填返回 401 的第三方地址校验失败时，不得触发本机撤权观察（避免误删原对端离线缓存）。
		const rejectedPeerIds: string[] = [];
		const unsubscribeRejected = onPeerKanbanInstanceAccessTokenRejected((id) => rejectedPeerIds.push(id));
		try {
			await expect(
				updatePairedPeerKanbanInstanceEndpoints({
					instance: peerId,
					ingressEndpoints: [
						{
							id: "primary",
							label: "主端点",
							baseUrl: `https://127.0.0.1:${primaryPort}`,
							kind: "local_tunnel",
						},
						{
							id: "wrong-target",
							label: "误填地址",
							baseUrl: `https://127.0.0.1:${unrelatedPort}`,
							kind: "custom",
						},
					],
					tlsCertificateSha256Fingerprint: otherCert.sha256Fingerprint,
				}),
			).rejects.toThrow();
			expect(rejectedPeerIds).toEqual([]);
		} finally {
			unsubscribeRejected();
		}

		// F-12: 混合大小写端点 ID 与 activeIngressEndpointId 协同归一化。
		const normalizedRes = await updatePairedPeerKanbanInstanceEndpoints({
			instance: peerId,
			ingressEndpoints: [
				{
					id: "primary",
					label: "主端点",
					baseUrl: `https://127.0.0.1:${primaryPort}`,
					kind: "local_tunnel",
				},
				{
					id: "Backup-Direct",
					label: "备用直连",
					baseUrl: `https://127.0.0.1:${backupPort}`,
					kind: "tailnet_direct",
				},
			],
			activeIngressEndpointId: "Backup-Direct",
		});
		expect(normalizedRes.peer.activeIngressEndpointId).toBe("backup-direct");

		// F-13: 停掉旧主端点并切回指向已死主端点后，不激活地追加新的可用端点仍能通过校验；追加坏端点则被拒。
		await closeServer(primary.server);
		await updatePairedPeerKanbanInstanceEndpoints({
			instance: peerId,
			ingressEndpoints: [
				{
					id: "dead-primary",
					label: "离线主端点",
					baseUrl: `https://127.0.0.1:${primaryPort}`,
					kind: "local_tunnel",
				},
			],
			activeIngressEndpointId: "dead-primary",
			skipHandshakeVerification: true,
		});
		const addedGoodBackup = await updatePairedPeerKanbanInstanceEndpoints({
			instance: peerId,
			ingressEndpoints: [
				{
					id: "dead-primary",
					label: "离线主端点",
					baseUrl: `https://127.0.0.1:${primaryPort}`,
					kind: "local_tunnel",
				},
				{
					id: "live-backup",
					label: "可用备用",
					baseUrl: `https://127.0.0.1:${backupPort}`,
					kind: "tailnet_direct",
				},
			],
			activeIngressEndpointId: "dead-primary",
		});
		expect(addedGoodBackup.peer.ingressEndpoints).toHaveLength(2);

		const deadUnusedPort = await findFreeLoopbackPort();
		await expect(
			updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				ingressEndpoints: [
					{
						id: "dead-primary",
						label: "离线主端点",
						baseUrl: `https://127.0.0.1:${primaryPort}`,
						kind: "local_tunnel",
					},
					{
						id: "live-backup",
						label: "可用备用",
						baseUrl: `https://127.0.0.1:${backupPort}`,
						kind: "tailnet_direct",
					},
					{
						id: "broken-backup",
						label: "坏备用",
						baseUrl: `https://127.0.0.1:${deadUnusedPort}`,
						kind: "custom",
					},
				],
				activeIngressEndpointId: "dead-primary",
			}),
		).rejects.toThrow();
	});

	it("DER BasicConstraints 符合 RFC 5280、custom_files 拒绝过期证书、证书损坏时 grant issue fail-closed、目录返回延迟", async () => {
		// F-18: DER BasicConstraints (OID 2.5.29.19 = 06 03 55 1d 13) 编码空序列 30 00，不编码 DEFAULT FALSE (01 01 00)。
		const fresh = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "der111111111" });
		const x509 = new X509Certificate(fresh.certPem);
		const bcMarker = Buffer.from([0x06, 0x03, 0x55, 0x1d, 0x13, 0x01, 0x01, 0xff, 0x04, 0x02, 0x30, 0x00]);
		expect(x509.raw.includes(bcMarker)).toBe(true);

		// F-18: custom_files 拒绝已过期证书。
		const expired = generateSelfSignedPeerIngressTlsMaterial({
			persistentKanbanInstanceId: "exp111111111",
			now: new Date("2020-01-01T00:00:00Z"),
			validityYears: 1,
		});
		const expiredCertPath = join(tempHome, "expired-cert.pem");
		const expiredKeyPath = join(tempHome, "expired-key.pem");
		writeFileSync(expiredCertPath, expired.certPem, "utf8");
		writeFileSync(expiredKeyPath, expired.keyPem, "utf8");
		await expect(
			loadConfiguredPeerIngressTlsMaterial(
				{ mode: "custom_files", certFilePath: expiredCertPath, keyFilePath: expiredKeyPath },
				"exp111111111",
			),
		).rejects.toThrow("已过期");

		// F-14: 启用 TLS 但证书缺失/过期时，签发配对码必须 fail-closed 报错而非吐出无指纹配对码。
		await updatePeerKanbanInstanceAccessLocalSettings({
			ingressListener: {
				host: "127.0.0.1",
				port: 3611,
				tls: { mode: "custom_files", certFilePath: expiredCertPath, keyFilePath: expiredKeyPath },
			},
		});
		await expect(
			issuePeerKanbanInstanceAccessGrantWithPairingCode({
				accessorDisplayName: "M2",
				permissionLevel: "operate",
			}),
		).rejects.toThrow("已过期");

		// F-18: readPeerKanbanInstanceProjectCatalog 在 reachable 分支填充 roundTripLatencyMs。
		const token = "f".repeat(48);
		const server = createFakeOwningPeerHttpsServer({
			owningInstanceId: "der111111111",
			owningDisplayName: "ws-der",
			expectedToken: token,
			certPem: fresh.certPem,
			keyPem: fresh.keyPem,
		});
		serversToClose.push(server.server);
		await new Promise<void>((resolve) => server.server.listen(0, "127.0.0.1", resolve));
		const port = (server.server.address() as { port: number }).port;
		const catalog = await readPeerKanbanInstanceProjectCatalog({
			persistentKanbanInstanceId: "der111111111",
			displayName: "ws-der",
			ingressBaseUrl: `https://127.0.0.1:${port}`,
			tlsCertificateSha256Fingerprint: fresh.sha256Fingerprint,
			grantId: "grant-der",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});
		expect(catalog.reachability.status).toBe("reachable");
		if (catalog.reachability.status === "reachable") {
			expect(typeof catalog.reachability.roundTripLatencyMs).toBe("number");
			expect(catalog.reachability.roundTripLatencyMs).toBeGreaterThanOrEqual(0);
		}
	});

	it("端点切换主动断开已有活跃终端连接（4502），且回环上游早断归因隧道上游关闭", async () => {
		const cert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "term22222222" });
		const token = "g".repeat(48);
		const peerId = "term22222222";
		trackedPeerIds.push(peerId);

		const upstreamWss = new WebSocketServer({ noServer: true });
		const upstreamHttps = createHttpsServer({ cert: cert.certPem, key: cert.keyPem, minVersion: "TLSv1.2" });
		upstreamHttps.on("upgrade", (req, socket, head) => {
			upstreamWss.handleUpgrade(req, socket, head, (ws) => {
				ws.on("message", (msg) => ws.send(msg));
			});
		});
		serversToClose.push(upstreamHttps);
		await new Promise<void>((resolve) => upstreamHttps.listen(0, "127.0.0.1", resolve));
		const upstreamPort = (upstreamHttps.address() as { port: number }).port;

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: peerId,
			displayName: "ws-term",
			ingressBaseUrl: `https://127.0.0.1:${upstreamPort}`,
			ingressEndpoints: [
				{ id: "ep-1", label: "主端点", baseUrl: `https://127.0.0.1:${upstreamPort}`, kind: "local_tunnel" },
				{ id: "ep-2", label: "备端点", baseUrl: `https://localhost:${upstreamPort}`, kind: "tailnet_direct" },
			],
			activeIngressEndpointId: "ep-1",
			tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			grantId: "grant-term2",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});

		const localForwarder = createHttpServer();
		localForwarder.on("upgrade", (request, socket, head) => {
			void forwardTerminalWebSocketUpgradeToOwningPeerKanbanInstance({
				request,
				socket: socket as Socket,
				head,
				requestUrl: new URL(request.url ?? "/", "http://127.0.0.1"),
				target: { persistentKanbanInstanceId: peerId, workspaceId: "proj-a" },
			});
		});
		serversToClose.push(localForwarder);
		await new Promise<void>((resolve) => localForwarder.listen(0, "127.0.0.1", resolve));
		const forwarderPort = (localForwarder.address() as { port: number }).port;

		// F-11: 建立活终端连接后手动切换端点，旧管道必须以 4502 主动关闭以触发自动重连。
		const liveWs = new WebSocket(
			`ws://127.0.0.1:${forwarderPort}/api/terminal/io?workspaceId=${peerId}~proj-a&taskId=t1`,
		);
		socketsToClose.push(liveWs);
		const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
			liveWs.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
		});
		await new Promise<void>((resolve, reject) => {
			liveWs.once("open", () => resolve());
			liveWs.once("error", reject);
		});
		await updatePairedPeerKanbanInstanceEndpoints({
			instance: peerId,
			activeIngressEndpointId: "ep-2",
			skipHandshakeVerification: true,
		});
		const closedBySwitch = await closedPromise;
		expect(closedBySwitch.code).toBe(PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE);
		expect(closedBySwitch.reason).toContain("切换");

		// F-16: 本地回环接受 TCP 后立即 FIN（无 TLS ServerHello），终端关闭原因须明确指向隧道远端。
		const finServer = createNetServer((socket) => {
			netSocketsToDestroy.push(socket);
			socket.resume();
			socket.end();
		});
		serversToClose.push(finServer);
		await new Promise<void>((resolve) => finServer.listen(0, "127.0.0.1", resolve));
		const finPort = (finServer.address() as { port: number }).port;
		await updatePairedPeerKanbanInstanceEndpoints({
			instance: peerId,
			ingressEndpoints: [
				{ id: "fin-ep", label: "早断隧道", baseUrl: `https://127.0.0.1:${finPort}`, kind: "local_tunnel" },
			],
			activeIngressEndpointId: "fin-ep",
			skipHandshakeVerification: true,
		});
		const closedFin = await new Promise<{ code: number; reason: string }>((resolve, reject) => {
			const ws = new WebSocket(
				`ws://127.0.0.1:${forwarderPort}/api/terminal/io?workspaceId=${peerId}~proj-a&taskId=t1`,
			);
			socketsToClose.push(ws);
			ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
			ws.once("error", reject);
		});
		expect(closedFin.code).toBe(PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE);
		expect(closedFin.reason).toContain("隧道");
		upstreamWss.close();
	});

	it("状态源容错边界：单次超时滞回不早切、备用指纹不匹配不被主端点超时覆盖、手动选中非首位端点不被回切、移除最后对端立即清空且 readWorkspaceState 切换失败封装受控错误", async () => {
		const cert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "hys111111111" });
		const mitmCert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "hys111111111" });
		const token = "h".repeat(48);
		const peerId = "hys111111111";
		trackedPeerIds.push(peerId);

		// 可控主端点（先健康建立基线，再切入挂起超时模拟跨洋抖动）与健康备用端点。
		let hangSlowPrimary = false;
		const slowPrimary = createHttpsServer(
			{ cert: cert.certPem, key: cert.keyPem, minVersion: "TLSv1.2" },
			(req, res) => {
				if (hangSlowPrimary) {
					return;
				}
				const pathname = new URL(req.url ?? "/", "https://localhost").pathname;
				if (pathname === "/api/trpc/peerInstanceAccess.handshakeWithOwningInstance") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							result: {
								data: {
									owningPersistentKanbanInstanceId: peerId,
									owningDisplayName: "ws-hys",
									owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
									owningKanbanRuntimeCodeVersion: "0.1.68",
									grantId: "grant-hys",
									grantedPermissionLevel: "operate",
									acceptsNewTasksFromPeerInstances: false,
									releasesTasksToPeerInstances: false,
								},
							},
						}),
					);
					return;
				}
				if (pathname === "/api/trpc/projects.list") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							result: {
								data: {
									projects: [
										{
											id: "proj-a",
											name: "proj-a",
											path: "/tmp/proj-a",
											taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
											availability: { status: "available" },
										},
									],
								},
							},
						}),
					);
					return;
				}
				res.writeHead(404);
				res.end();
			},
		);
		const healthyBackup = createFakeOwningPeerHttpsServer({
			owningInstanceId: peerId,
			owningDisplayName: "ws-hys",
			expectedToken: token,
			certPem: cert.certPem,
			keyPem: cert.keyPem,
		});
		const mitmBackup = createFakeOwningPeerHttpsServer({
			owningInstanceId: peerId,
			owningDisplayName: "ws-hys",
			expectedToken: token,
			certPem: mitmCert.certPem,
			keyPem: mitmCert.keyPem,
		});
		serversToClose.push(slowPrimary, healthyBackup.server, mitmBackup.server);
		await Promise.all([
			new Promise<void>((resolve) => slowPrimary.listen(0, "127.0.0.1", resolve)),
			new Promise<void>((resolve) => healthyBackup.server.listen(0, "127.0.0.1", resolve)),
			new Promise<void>((resolve) => mitmBackup.server.listen(0, "127.0.0.1", resolve)),
		]);
		const slowPort = (slowPrimary.address() as { port: number }).port;
		const backupPort = (healthyBackup.server.address() as { port: number }).port;
		const mitmPort = (mitmBackup.server.address() as { port: number }).port;

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: peerId,
			displayName: "ws-hys",
			ingressBaseUrl: `https://127.0.0.1:${slowPort}`,
			ingressEndpoints: [
				{ id: "slow-primary", label: "慢主端点", baseUrl: `https://127.0.0.1:${slowPort}`, kind: "local_tunnel" },
				{
					id: "healthy-backup",
					label: "健康备用",
					baseUrl: `https://127.0.0.1:${backupPort}`,
					kind: "tailnet_direct",
				},
			],
			activeIngressEndpointId: "slow-primary",
			endpointSelectionMode: "auto_failover",
			tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			grantId: "grant-hys",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});

		const stateSource = createPeerKanbanInstanceRuntimeStateSource({
			timing: {
				enablePeerStateStreamWebSocket: false,
				catalogReadTimeoutMs: 140,
				handshakeProbeTimeoutMs: 140,
				workspaceStateReadTimeoutMs: 140,
				consecutiveTransientFailuresBeforeUnreachable: 2,
				primaryEndpointRecoveryProbeIntervalMs: 40,
				primaryEndpointRecoveryConsecutiveSuccessesRequired: 1,
			},
		});
		try {
			// 先在主端点建立健康基线，随后模拟跨洋单次超时抖动。
			await stateSource.refreshProjectCatalogs();
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityStatus: "reachable",
				activeIngressEndpointId: "slow-primary",
			});
			hangSlowPrimary = true;

			// F-09: 已健康端点第一次超时未达滞回阈值(2)，绝不提前切到备用端点。
			await stateSource.refreshProjectCatalogs();
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityStatus: "reachable",
				activeIngressEndpointId: "slow-primary",
			});
			expect(healthyBackup.requestCount()).toBe(0);

			// 第二次超时达到滞回阈值(2)，此时触发 failover 切到健康备用端点并恢复 reachable。
			await stateSource.refreshProjectCatalogs();
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityStatus: "reachable",
				activeIngressEndpointId: "healthy-backup",
			});

			// F-10: 主端点未监听 + 备用端点呈现 MITM 证书时，最终状态必须保持 tls_certificate_mismatch 不被覆盖。
			const unusedPort = await findFreeLoopbackPort();
			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				ingressEndpoints: [
					{
						id: "dead-tunnel",
						label: "未监听隧道",
						baseUrl: `https://127.0.0.1:${unusedPort}`,
						kind: "local_tunnel",
					},
					{
						id: "mitm-backup",
						label: "MITM 备用",
						baseUrl: `https://127.0.0.1:${mitmPort}`,
						kind: "tailnet_direct",
					},
				],
				activeIngressEndpointId: "dead-tunnel",
				endpointSelectionMode: "auto_failover",
				skipHandshakeVerification: true,
			});
			await stateSource.forceRecheckPeer?.(peerId);
			expect(
				stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityFailureReasonCode,
			).toBe("tls_certificate_mismatch");

			// F-15: auto_failover 下用户主动 endpoints use 切到非首位健康端点，后台恢复探针绝不自动改回首位！
			const primaryHealthy = createFakeOwningPeerHttpsServer({
				owningInstanceId: peerId,
				owningDisplayName: "ws-hys",
				expectedToken: token,
				certPem: cert.certPem,
				keyPem: cert.keyPem,
			});
			serversToClose.push(primaryHealthy.server);
			await new Promise<void>((resolve) => primaryHealthy.server.listen(0, "127.0.0.1", resolve));
			const primaryHealthyPort = (primaryHealthy.server.address() as { port: number }).port;
			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				ingressEndpoints: [
					{
						id: "ep-first",
						label: "首位",
						baseUrl: `https://127.0.0.1:${primaryHealthyPort}`,
						kind: "local_tunnel",
					},
					{ id: "ep-second", label: "次位", baseUrl: `https://127.0.0.1:${backupPort}`, kind: "tailnet_direct" },
				],
				activeIngressEndpointId: "ep-second",
				endpointSelectionMode: "auto_failover",
				skipHandshakeVerification: true,
			});
			await stateSource.forceRecheckPeer?.(peerId);
			await new Promise((resolve) => setTimeout(resolve, 180));
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.activeIngressEndpointId).toBe(
				"ep-second",
			);

			// F-07: readWorkspaceState 触发 failover 后若备用端点返回 401，必须抛出受控 UnavailableError 并标记 access_denied。
			healthyBackup.setFailWith401(true);
			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				ingressEndpoints: [
					{
						id: "dead-tunnel",
						label: "未监听隧道",
						baseUrl: `https://127.0.0.1:${unusedPort}`,
						kind: "local_tunnel",
					},
					{
						id: "revoked-backup",
						label: "撤权备用",
						baseUrl: `https://127.0.0.1:${backupPort}`,
						kind: "tailnet_direct",
					},
				],
				activeIngressEndpointId: "dead-tunnel",
				endpointSelectionMode: "auto_failover",
				skipHandshakeVerification: true,
			});
			let readErr: unknown;
			try {
				await stateSource.readWorkspaceState(`${peerId}~proj-a`);
			} catch (error) {
				readErr = error;
			}
			expect(readErr).toBeInstanceOf(PeerKanbanInstanceWorkspaceStateUnavailableError);
			expect((readErr as PeerKanbanInstanceWorkspaceStateUnavailableError).unavailableReason).toBe(
				"owning_peer_kanban_instance_access_denied",
			);

			// F-17: 移除最后一个已配对实例后调用 forceRecheckPeer，listPeerProjectSummaries 必须立即清空。
			await removePairedPeerKanbanInstance(peerId);
			await stateSource.forceRecheckPeer?.(peerId);
			expect(stateSource.listPeerProjectSummaries()).toEqual([]);
		} finally {
			stateSource.close?.();
		}
	});

	it("F-08 配置代次守护：在途慢目录读遇用户手动切换端点时不阻塞新重检且落盘不覆写新端点", async () => {
		const cert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "gen111111111" });
		const token = "j".repeat(48);
		const peerId = "gen111111111";
		trackedPeerIds.push(peerId);

		const slowGate = { release: (): void => undefined };
		let slowSawProjectsList = false;
		const slowServer = createHttpsServer(
			{ cert: cert.certPem, key: cert.keyPem, minVersion: "TLSv1.2" },
			(req, res) => {
				const pathname = new URL(req.url ?? "/", "https://localhost").pathname;
				if (pathname === "/api/trpc/projects.list") {
					slowSawProjectsList = true;
					void new Promise<void>((resolve) => {
						slowGate.release = resolve;
					}).then(() => {
						res.writeHead(500, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ error: "stale slow failure" }));
					});
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						result: {
							data: {
								owningPersistentKanbanInstanceId: peerId,
								owningDisplayName: "ws-gen",
								owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
								owningKanbanRuntimeCodeVersion: "0.1.68",
								grantId: "grant-gen",
								grantedPermissionLevel: "operate",
								acceptsNewTasksFromPeerInstances: false,
								releasesTasksToPeerInstances: false,
							},
						},
					}),
				);
			},
		);
		const fastBackup = createFakeOwningPeerHttpsServer({
			owningInstanceId: peerId,
			owningDisplayName: "ws-gen",
			expectedToken: token,
			certPem: cert.certPem,
			keyPem: cert.keyPem,
		});
		serversToClose.push(slowServer, fastBackup.server);
		await Promise.all([
			new Promise<void>((resolve) => slowServer.listen(0, "127.0.0.1", resolve)),
			new Promise<void>((resolve) => fastBackup.server.listen(0, "127.0.0.1", resolve)),
		]);
		const slowPort = (slowServer.address() as { port: number }).port;
		const fastPort = (fastBackup.server.address() as { port: number }).port;

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: peerId,
			displayName: "ws-gen",
			ingressBaseUrl: `https://127.0.0.1:${slowPort}`,
			ingressEndpoints: [
				{ id: "slow-ep", label: "慢端点", baseUrl: `https://127.0.0.1:${slowPort}`, kind: "local_tunnel" },
				{ id: "fast-ep", label: "快端点", baseUrl: `https://127.0.0.1:${fastPort}`, kind: "tailnet_direct" },
			],
			activeIngressEndpointId: "slow-ep",
			endpointSelectionMode: "manual",
			tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			grantId: "grant-gen",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});

		const stateSource = createPeerKanbanInstanceRuntimeStateSource({
			timing: {
				enablePeerStateStreamWebSocket: false,
				catalogReadTimeoutMs: 5_000,
				consecutiveTransientFailuresBeforeUnreachable: 1,
			},
		});
		try {
			const staleRefreshPromise = stateSource.refreshProjectCatalogs();
			const waitSlowDeadline = Date.now() + 3_000;
			while (!slowSawProjectsList && Date.now() < waitSlowDeadline) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(slowSawProjectsList).toBe(true);

			// 在旧慢请求仍在途时手动切到 fast-ep 并触发重检：必须绕开旧在途读取立即成功。
			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				activeIngressEndpointId: "fast-ep",
				skipHandshakeVerification: true,
			});
			await stateSource.forceRecheckPeer?.(peerId);
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityStatus: "reachable",
				activeIngressEndpointId: "fast-ep",
			});

			// 释放旧慢请求并等待它完成：其迟到失败绝不能覆盖已切换的新端点状态。
			slowGate.release();
			await staleRefreshPromise;
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityStatus: "reachable",
				activeIngressEndpointId: "fast-ep",
			});
		} finally {
			slowGate.release();
			stateSource.close?.();
		}
	});

	it("真实 HTTPS /api/peer-state/ws（WSS）Pinned TLS 端到端推送与 MITM 零泄露阻断", async () => {
		const legitCert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "wss111111111" });
		const mitmCert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "wss111111111" });
		const token = "w".repeat(48);
		const peerId = "wss111111111";
		trackedPeerIds.push(peerId);

		const legitWss = new WebSocketServer({ noServer: true });
		const legitHttps = createHttpsServer({ cert: legitCert.certPem, key: legitCert.keyPem, minVersion: "TLSv1.2" });
		legitHttps.on("upgrade", (req, socket, head) => {
			if (req.headers.authorization !== `Bearer ${token}`) {
				socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
				socket.destroy();
				return;
			}
			legitWss.handleUpgrade(req, socket, head, (ws) => {
				const advertisedAccess = {
					grantedPermissionLevel: "operate" as const,
					acceptsNewTasksFromPeerInstances: true,
					releasesTasksToPeerInstances: false,
					peerProtocolVersionCompatible: true,
				};
				ws.send(
					JSON.stringify({
						type: "peer_stream_hello",
						runtimeGenerationId: "gen-wss-1",
						owningInstanceAdvertisedAccess: advertisedAccess,
					}),
				);
				ws.send(
					JSON.stringify({
						type: "peer_projects_updated",
						projects: [
							{
								id: "proj-wss",
								name: "proj-wss",
								path: "/tmp/proj-wss",
								taskCounts: { backlog: 2, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							},
						],
						owningInstanceAdvertisedAccess: advertisedAccess,
					}),
				);
			});
		});

		let mitmUpgrades = 0;
		const mitmHttps = createHttpsServer({ cert: mitmCert.certPem, key: mitmCert.keyPem, minVersion: "TLSv1.2" });
		mitmHttps.on("upgrade", (_req, socket) => {
			mitmUpgrades += 1;
			socket.destroy();
		});

		serversToClose.push(legitHttps, mitmHttps);
		await Promise.all([
			new Promise<void>((resolve) => legitHttps.listen(0, "127.0.0.1", resolve)),
			new Promise<void>((resolve) => mitmHttps.listen(0, "127.0.0.1", resolve)),
		]);
		const legitPort = (legitHttps.address() as { port: number }).port;
		const mitmPort = (mitmHttps.address() as { port: number }).port;

		const connectedPeers: string[] = [];
		const updatedProjectIds: string[] = [];
		const tlsMismatchPeers: string[] = [];

		const manager = createPeerKanbanInstanceStateStreamClientManager({
			onConnected: (id) => connectedPeers.push(id),
			onProjectsUpdated: (_id, projects) => updatedProjectIds.push(...projects.map((p) => p.id)),
			onWorkspaceStateUpdated: () => undefined,
			onTaskSessionSummariesUpdated: () => undefined,
			onWorkspaceUnavailable: () => undefined,
			onAccessDenied: () => undefined,
			onProtocolMismatch: () => undefined,
			onTlsCertificateMismatch: (id) => tlsMismatchPeers.push(id),
			onStreamUnsupported: () => undefined,
			onDisconnected: () => undefined,
		});
		try {
			manager.setActive(true);
			manager.syncPairedPeers([
				{
					persistentKanbanInstanceId: peerId,
					displayName: "ws-wss",
					ingressBaseUrl: `https://127.0.0.1:${legitPort}`,
					ingressEndpoints: [
						{ id: "primary", label: "主端点", baseUrl: `https://127.0.0.1:${legitPort}`, kind: "local_tunnel" },
					],
					activeIngressEndpointId: "primary",
					endpointSelectionMode: "auto_failover",
					tlsCertificateSha256Fingerprint: legitCert.sha256Fingerprint,
					grantId: "grant-wss",
					accessToken: token,
					addedAtEpochMs: Date.now(),
				},
			]);

			const connectDeadline = Date.now() + 5_000;
			while (updatedProjectIds.length === 0 && Date.now() < connectDeadline) {
				await new Promise((resolve) => setTimeout(resolve, 30));
			}
			expect(connectedPeers).toContain(peerId);
			expect(updatedProjectIds).toContain(`${peerId}~proj-wss`);

			// 切换指向 MITM HTTPS 端但保持 legitCert 指纹：必须零升级泄露并触发 onTlsCertificateMismatch。
			manager.syncPairedPeers([
				{
					persistentKanbanInstanceId: peerId,
					displayName: "ws-wss",
					ingressBaseUrl: `https://127.0.0.1:${mitmPort}`,
					ingressEndpoints: [
						{ id: "mitm", label: "MITM", baseUrl: `https://127.0.0.1:${mitmPort}`, kind: "local_tunnel" },
					],
					activeIngressEndpointId: "mitm",
					endpointSelectionMode: "auto_failover",
					tlsCertificateSha256Fingerprint: legitCert.sha256Fingerprint,
					grantId: "grant-wss",
					accessToken: token,
					addedAtEpochMs: Date.now(),
				},
			]);
			const mismatchDeadline = Date.now() + 5_000;
			while (tlsMismatchPeers.length === 0 && Date.now() < mismatchDeadline) {
				await new Promise((resolve) => setTimeout(resolve, 30));
			}
			expect(tlsMismatchPeers).toContain(peerId);
			expect(mitmUpgrades).toBe(0);
		} finally {
			manager.close();
			legitWss.close();
		}
	});

	it("修复复审回归（FR-01/05/06）：文件锁内原子保留 TLS、改第三端点不打断已恢复的备用路由、失败备用探测不篡改活跃路由标识", async () => {
		// FR-01: 文件锁内原子保留 TLS（仅更新 host/port 省略 tls 不降级；ingressListenerTls 原子仅切 TLS）。
		await updatePeerKanbanInstanceAccessLocalSettings({
			ingressListener: { host: "127.0.0.1", port: 3611, tls: { mode: "self_signed" } },
		});
		const afterPortChange = await updatePeerKanbanInstanceAccessLocalSettings({
			ingressListener: { host: "127.0.0.1", port: 3612 },
		});
		expect(afterPortChange.ingressListener).toEqual({
			host: "127.0.0.1",
			port: 3612,
			tls: { mode: "self_signed" },
		});
		const afterTlsOnly = await updatePeerKanbanInstanceAccessLocalSettings({
			ingressListenerTls: { mode: "none" },
		});
		expect(afterTlsOnly.ingressListener).toEqual({
			host: "127.0.0.1",
			port: 3612,
			tls: { mode: "none" },
		});
		expect((await readPeerKanbanInstanceAccessLocalSettings()).ingressListener?.port).toBe(3612);

		// FR-05 & FR-06: 准备故障主端点 + 健康备用 + 未使用第三端点 + MITM 备用。
		const cert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "fr5611111111" });
		const mitmCert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "fr5611111111" });
		const token = "k".repeat(48);
		const peerId = "fr5611111111";
		trackedPeerIds.push(peerId);

		const [unusedPort, thirdPortA, thirdPortB] = await Promise.all([
			findFreeLoopbackPort(),
			findFreeLoopbackPort(),
			findFreeLoopbackPort(),
		]);
		const healthyBackup = createFakeOwningPeerHttpsServer({
			owningInstanceId: peerId,
			owningDisplayName: "ws-fr56",
			expectedToken: token,
			certPem: cert.certPem,
			keyPem: cert.keyPem,
		});
		const mitmBackup = createFakeOwningPeerHttpsServer({
			owningInstanceId: peerId,
			owningDisplayName: "ws-fr56",
			expectedToken: token,
			certPem: mitmCert.certPem,
			keyPem: mitmCert.keyPem,
		});
		serversToClose.push(healthyBackup.server, mitmBackup.server);
		await Promise.all([
			new Promise<void>((resolve) => healthyBackup.server.listen(0, "127.0.0.1", resolve)),
			new Promise<void>((resolve) => mitmBackup.server.listen(0, "127.0.0.1", resolve)),
		]);
		const backupPort = (healthyBackup.server.address() as { port: number }).port;
		const mitmPort = (mitmBackup.server.address() as { port: number }).port;

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: peerId,
			displayName: "ws-fr56",
			ingressBaseUrl: `https://127.0.0.1:${unusedPort}`,
			ingressEndpoints: [
				{ id: "dead-primary", label: "主隧道", baseUrl: `https://127.0.0.1:${unusedPort}`, kind: "local_tunnel" },
				{
					id: "live-backup",
					label: "健康备用",
					baseUrl: `https://127.0.0.1:${backupPort}`,
					kind: "tailnet_direct",
				},
				{ id: "unused-third", label: "第三端点", baseUrl: `https://127.0.0.1:${thirdPortA}`, kind: "custom" },
			],
			activeIngressEndpointId: "dead-primary",
			endpointSelectionMode: "auto_failover",
			tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			grantId: "grant-fr56",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});

		const stateSource = createPeerKanbanInstanceRuntimeStateSource({
			timing: { enablePeerStateStreamWebSocket: false, consecutiveTransientFailuresBeforeUnreachable: 1 },
		});
		try {
			await stateSource.refreshProjectCatalogs();
			expect(getRuntimeActiveIngressEndpointIdForPeer(peerId)).toBe("live-backup");

			// FR-05: 仅编辑未使用的第三端点（省略 activeIngressEndpointId）时，已恢复的运行态 live-backup 必须保留不被切回故障主端点！
			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				ingressEndpoints: [
					{
						id: "dead-primary",
						label: "主隧道",
						baseUrl: `https://127.0.0.1:${unusedPort}`,
						kind: "local_tunnel",
					},
					{
						id: "live-backup",
						label: "健康备用",
						baseUrl: `https://127.0.0.1:${backupPort}`,
						kind: "tailnet_direct",
					},
					{ id: "unused-third", label: "第三端点", baseUrl: `https://127.0.0.1:${thirdPortB}`, kind: "custom" },
				],
				skipHandshakeVerification: true,
			});
			expect(getRuntimeActiveIngressEndpointIdForPeer(peerId)).toBe("live-backup");

			// FR-06: 主端点离线且备用端点探测报 tls_certificate_mismatch 时，活跃路由标识仍指向实际路由 dead-primary 而非失败备用 mitm-backup。
			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				ingressEndpoints: [
					{
						id: "dead-primary",
						label: "主隧道",
						baseUrl: `https://127.0.0.1:${unusedPort}`,
						kind: "local_tunnel",
					},
					{
						id: "mitm-backup",
						label: "MITM 备用",
						baseUrl: `https://127.0.0.1:${mitmPort}`,
						kind: "tailnet_direct",
					},
				],
				activeIngressEndpointId: "dead-primary",
				endpointSelectionMode: "auto_failover",
				skipHandshakeVerification: true,
			});
			await stateSource.forceRecheckPeer?.(peerId);
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityFailureReasonCode: "tls_certificate_mismatch",
				activeIngressEndpointId: "dead-primary",
			});
			expect(getRuntimePeerKanbanInstanceLiveObservation(peerId)?.activeEndpointId).toBe("dead-primary");
		} finally {
			stateSource.close?.();
		}
	});

	it("修复复审回归（FR-02/03）：旧端点迟到 401 与作废的自动探测均不得覆写切换后的健康新端点", async () => {
		const cert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "fr2311111111" });
		const token = "m".repeat(48);
		const peerId = "fr2311111111";
		trackedPeerIds.push(peerId);

		// 旧端点：workspace.getState 挂起直到测试放行后返回 401；handshakeWithOwningInstance 挂起直到放行后返回 500。
		const gate401 = { release: (): void => undefined };
		let sawGetStateOnOld = false;
		const gateFailover = { release: (): void => undefined };
		let sawHandshakeOnSlowCandidate = false;

		const oldGated401 = createHttpsServer(
			{ cert: cert.certPem, key: cert.keyPem, minVersion: "TLSv1.2" },
			(req, res) => {
				const pathname = new URL(req.url ?? "/", "https://localhost").pathname;
				if (pathname === "/api/trpc/workspace.getState") {
					sawGetStateOnOld = true;
					void new Promise<void>((resolve) => {
						gate401.release = resolve;
					}).then(() => {
						res.writeHead(401, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ error: "stale 401" }));
					});
					return;
				}
				if (pathname === "/api/trpc/peerInstanceAccess.handshakeWithOwningInstance") {
					sawHandshakeOnSlowCandidate = true;
					void new Promise<void>((resolve) => {
						gateFailover.release = resolve;
					}).then(() => {
						res.writeHead(500, { "Content-Type": "application/json" });
						res.end(JSON.stringify({ error: "stale failover failure" }));
					});
					return;
				}
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(
					JSON.stringify({
						result: {
							data: {
								projects: [
									{
										id: "proj-a",
										name: "proj-a",
										path: "/tmp/proj-a",
										taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
										availability: { status: "available" },
									},
								],
							},
						},
					}),
				);
			},
		);

		const healthyNew = createHttpsServer(
			{ cert: cert.certPem, key: cert.keyPem, minVersion: "TLSv1.2" },
			(req, res) => {
				const pathname = new URL(req.url ?? "/", "https://localhost").pathname;
				if (pathname === "/api/trpc/peerInstanceAccess.handshakeWithOwningInstance") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							result: {
								data: {
									owningPersistentKanbanInstanceId: peerId,
									owningDisplayName: "ws-fr23",
									owningPeerProtocolVersion: PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
									owningKanbanRuntimeCodeVersion: "0.1.68",
									grantId: "grant-fr23",
									grantedPermissionLevel: "operate",
									acceptsNewTasksFromPeerInstances: false,
									releasesTasksToPeerInstances: false,
								},
							},
						}),
					);
					return;
				}
				if (pathname === "/api/trpc/projects.list") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							result: {
								data: {
									projects: [
										{
											id: "proj-a",
											name: "proj-a",
											path: "/tmp/proj-a",
											taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
											availability: { status: "available" },
										},
									],
								},
							},
						}),
					);
					return;
				}
				if (pathname === "/api/trpc/workspace.getState") {
					res.writeHead(200, { "Content-Type": "application/json" });
					res.end(
						JSON.stringify({
							result: {
								data: {
									repoPath: "/tmp/proj-a",
									statePath: "/tmp/proj-a/state.json",
									git: { currentBranch: "main", defaultBranch: "main", branches: [] },
									board: { columns: [] },
									sessions: {},
									revision: 7,
								},
							},
						}),
					);
					return;
				}
				res.writeHead(404);
				res.end();
			},
		);

		serversToClose.push(oldGated401, healthyNew);
		await Promise.all([
			new Promise<void>((resolve) => oldGated401.listen(0, "127.0.0.1", resolve)),
			new Promise<void>((resolve) => healthyNew.listen(0, "127.0.0.1", resolve)),
		]);
		const oldPort = (oldGated401.address() as { port: number }).port;
		const healthyPort = (healthyNew.address() as { port: number }).port;
		const unusedPort = await findFreeLoopbackPort();

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: peerId,
			displayName: "ws-fr23",
			ingressBaseUrl: `https://127.0.0.1:${oldPort}`,
			ingressEndpoints: [
				{ id: "old-ep", label: "旧端点", baseUrl: `https://127.0.0.1:${oldPort}`, kind: "local_tunnel" },
				{ id: "new-ep", label: "健康新端点", baseUrl: `https://127.0.0.1:${healthyPort}`, kind: "tailnet_direct" },
			],
			activeIngressEndpointId: "old-ep",
			endpointSelectionMode: "manual",
			tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			grantId: "grant-fr23",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});

		const rejectedEvents: string[] = [];
		const unsubscribe = onPeerKanbanInstanceAccessTokenRejected((id) => rejectedEvents.push(id));
		const stateSource = createPeerKanbanInstanceRuntimeStateSource({
			timing: {
				enablePeerStateStreamWebSocket: false,
				workspaceStateReadTimeoutMs: 5_000,
				handshakeProbeTimeoutMs: 5_000,
				consecutiveTransientFailuresBeforeUnreachable: 1,
			},
		});
		try {
			// FR-02: 旧端点 workspace.getState 在途期间手动切换到健康新端点，新读取不复用旧在途且旧 401 释放后不触发撤权。
			const staleReadPromise = stateSource.readWorkspaceState(`${peerId}~proj-a`).catch(() => null);
			const waitOldDeadline = Date.now() + 3_000;
			while (!sawGetStateOnOld && Date.now() < waitOldDeadline) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(sawGetStateOnOld).toBe(true);

			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				activeIngressEndpointId: "new-ep",
				skipHandshakeVerification: true,
			});
			await stateSource.forceRecheckPeer?.(peerId);
			const freshState = await stateSource.readWorkspaceState(`${peerId}~proj-a`);
			expect(freshState.revision).toBe(7);

			gate401.release();
			await staleReadPromise;
			expect(rejectedEvents).toEqual([]);
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe(
				"reachable",
			);

			// FR-03: 主端点离线触发 failover 探针挂起期间，手动切到健康新端点；旧探测放行失败后绝不能把新端点覆写为 unreachable。
			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				ingressEndpoints: [
					{ id: "dead-ep", label: "离线主端点", baseUrl: `https://127.0.0.1:${unusedPort}`, kind: "local_tunnel" },
					{ id: "slow-cand", label: "挂起候选", baseUrl: `https://127.0.0.1:${oldPort}`, kind: "custom" },
					{
						id: "new-ep",
						label: "健康新端点",
						baseUrl: `https://127.0.0.1:${healthyPort}`,
						kind: "tailnet_direct",
					},
				],
				activeIngressEndpointId: "dead-ep",
				endpointSelectionMode: "auto_failover",
				skipHandshakeVerification: true,
			});
			const staleFailoverRefresh = stateSource.refreshProjectCatalogs();
			const waitFailoverDeadline = Date.now() + 3_000;
			while (!sawHandshakeOnSlowCandidate && Date.now() < waitFailoverDeadline) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(sawHandshakeOnSlowCandidate).toBe(true);

			await updatePairedPeerKanbanInstanceEndpoints({
				instance: peerId,
				activeIngressEndpointId: "new-ep",
				endpointSelectionMode: "manual",
				skipHandshakeVerification: true,
			});
			await stateSource.forceRecheckPeer?.(peerId);
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityStatus: "reachable",
				activeIngressEndpointId: "new-ep",
			});

			gateFailover.release();
			await staleFailoverRefresh;
			expect(stateSource.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance).toMatchObject({
				reachabilityStatus: "reachable",
				activeIngressEndpointId: "new-ep",
			});
		} finally {
			gate401.release();
			gateFailover.release();
			unsubscribe();
			stateSource.close?.();
		}
	});

	it("修复复审回归（FR-04）：终端上游半帧传输期间热切换端点，浏览器仍稳定收到完整 4502 关闭码", async () => {
		const cert = generateSelfSignedPeerIngressTlsMaterial({ persistentKanbanInstanceId: "fr0411111111" });
		const token = "n".repeat(48);
		const peerId = "fr0411111111";
		trackedPeerIds.push(peerId);

		let upstreamSentHalfFrame = false;
		const rawUpstreamHttps = createHttpsServer({ cert: cert.certPem, key: cert.keyPem, minVersion: "TLSv1.2" });
		rawUpstreamHttps.on("upgrade", (req, socket) => {
			netSocketsToDestroy.push(socket as Socket);
			const key = req.headers["sec-websocket-key"];
			const accept = createHash("sha1")
				.update(`${String(key ?? "")}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			socket.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			// 发送一个声明 200 字节负载的未掩码文本帧头 + 仅前 40 字节负载（故意半帧停住，模拟大块 PTY 输出传输中）。
			const partialFrame = Buffer.concat([Buffer.from([0x81, 126, 0x00, 200]), Buffer.alloc(40, 0x41)]);
			socket.write(partialFrame, () => {
				upstreamSentHalfFrame = true;
			});
		});
		serversToClose.push(rawUpstreamHttps);
		await new Promise<void>((resolve) => rawUpstreamHttps.listen(0, "127.0.0.1", resolve));
		const upstreamPort = (rawUpstreamHttps.address() as { port: number }).port;

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: peerId,
			displayName: "ws-fr04",
			ingressBaseUrl: `https://127.0.0.1:${upstreamPort}`,
			ingressEndpoints: [
				{ id: "ep-a", label: "端点 A", baseUrl: `https://127.0.0.1:${upstreamPort}`, kind: "local_tunnel" },
				{ id: "ep-b", label: "端点 B", baseUrl: `https://localhost:${upstreamPort}`, kind: "tailnet_direct" },
			],
			activeIngressEndpointId: "ep-a",
			tlsCertificateSha256Fingerprint: cert.sha256Fingerprint,
			grantId: "grant-fr04",
			accessToken: token,
			addedAtEpochMs: Date.now(),
		});

		const localForwarder = createHttpServer();
		localForwarder.on("upgrade", (request, socket, head) => {
			void forwardTerminalWebSocketUpgradeToOwningPeerKanbanInstance({
				request,
				socket: socket as Socket,
				head,
				requestUrl: new URL(request.url ?? "/", "http://127.0.0.1"),
				target: { persistentKanbanInstanceId: peerId, workspaceId: "proj-a" },
			});
		});
		serversToClose.push(localForwarder);
		await new Promise<void>((resolve) => localForwarder.listen(0, "127.0.0.1", resolve));
		const forwarderPort = (localForwarder.address() as { port: number }).port;

		const ws = new WebSocket(
			`ws://127.0.0.1:${forwarderPort}/api/terminal/io?workspaceId=${peerId}~proj-a&taskId=t1`,
		);
		socketsToClose.push(ws);
		const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
			ws.once("close", (code, reason) => resolve({ code, reason: reason.toString("utf8") }));
		});
		await new Promise<void>((resolve, reject) => {
			ws.once("open", () => resolve());
			ws.once("error", reject);
		});
		const halfFrameDeadline = Date.now() + 2_000;
		while (!upstreamSentHalfFrame && Date.now() < halfFrameDeadline) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		// 稍等让半帧到达转发器缓存，然后立刻触发端点热切换。
		await new Promise((resolve) => setTimeout(resolve, 40));
		await updatePairedPeerKanbanInstanceEndpoints({
			instance: peerId,
			activeIngressEndpointId: "ep-b",
			skipHandshakeVerification: true,
		});
		const closed = await closedPromise;
		expect(closed.code).toBe(PEER_TERMINAL_WS_CLOSE_CODE_PEER_UNREACHABLE);
		expect(closed.reason).toContain("切换");
	});
});
