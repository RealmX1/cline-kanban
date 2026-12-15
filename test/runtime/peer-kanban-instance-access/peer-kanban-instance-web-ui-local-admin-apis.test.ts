import { mkdir, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { connect, createServer as createNetServer, type Server as NetServer, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PEER_TASK_RELEASE_BINARY_MATERIAL_STREAM_PATH_PREFIX } from "../../../src/core/peer-task-claim-protocol-contract";
import {
	bindPeerKanbanInstanceAccessGrantToAccessorInstance,
	issuePeerKanbanInstanceAccessGrant,
} from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import { upsertPairedPeerKanbanInstance } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { onPeerKanbanInstanceAccessTokenRejected } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import {
	clearRuntimePeerKanbanInstanceTracking,
	getRuntimeActiveIngressEndpointIdForPeer,
	registerPairedPeerConfigurationChangedNotifier,
	registerPeerKanbanInstanceForceRecheckHandler,
	setRuntimeActiveIngressEndpointIdForPeer,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	flushPeerKanbanInstanceIngressAccessLog,
	readRecentPeerKanbanInstanceIngressAccessLogEntries,
	recordPeerKanbanInstanceIngressAccess,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-access-log";
import {
	getLastPeerKanbanInstanceIngressListenerFailure,
	recordActivePeerKanbanInstanceIngressListener,
	recordPeerKanbanInstanceIngressListenerFailure,
	registerPeerKanbanInstanceActiveIncomingConnectionsReader,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-listener-status";
import { updatePeerKanbanInstanceAccessLocalSettings } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import {
	createPeerKanbanInstanceIngressServerManager,
	type PeerKanbanInstanceIngressServerManager,
} from "../../../src/server/peer-kanban-instance-ingress-server";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import { createTempDir } from "../../utilities/temp-dir";

const httpServers: HttpServer[] = [];
const netServers: NetServer[] = [];
const ingressManagers: PeerKanbanInstanceIngressServerManager[] = [];
const sockets: Socket[] = [];
const trackedPeerIds: string[] = [];
const tempDirs: Array<{ cleanup: () => void }> = [];

function registerTempHomeDir(prefix: string) {
	const dir = createTempDir(prefix);
	tempDirs.push(dir);
	return dir;
}

async function destroySocketAndAwaitClose(socket: Socket): Promise<void> {
	if (socket.closed) return;
	await new Promise<void>((resolveClose) => {
		socket.once("close", () => resolveClose());
		socket.destroy();
	});
}

function createLocalAdminContext(): RuntimeTrpcContext {
	return {
		requestedWorkspaceId: null,
		workspaceScope: null,
		peerKanbanInstanceAccessorPrincipal: null,
		hasBrowserRequestOriginHeaders: true,
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
			webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
		},
	} as unknown as RuntimeTrpcContext;
}

async function findFreePort(): Promise<number> {
	const server = createNetServer();
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}

afterEach(async () => {
	// 严格按序回收：先销毁客户端 socket 并等待关闭 → 关闭入口服务器（内部同步等待服务端 socket close 触发审计入队）
	// → 关闭其他测试服务器 → flush 全部异步来访日志写入 → 最后才清理临时 HOME 目录并恢复环境变量，彻底消除 ENOTEMPTY 竞态。
	await Promise.all(sockets.splice(0).map((socket) => destroySocketAndAwaitClose(socket)));
	for (const manager of ingressManagers.splice(0)) await manager.close();
	await Promise.all(
		httpServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
	);
	await Promise.all(
		netServers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
	);
	await flushPeerKanbanInstanceIngressAccessLog();
	for (const dir of tempDirs.splice(0)) dir.cleanup();
	for (const peerId of trackedPeerIds.splice(0)) clearRuntimePeerKanbanInstanceTracking(peerId);
	registerPairedPeerConfigurationChangedNotifier(null);
	registerPeerKanbanInstanceForceRecheckHandler(null);
	registerPeerKanbanInstanceActiveIncomingConnectionsReader(null);
	recordActivePeerKanbanInstanceIngressListener(null, null);
	recordPeerKanbanInstanceIngressListenerFailure(null);
	vi.unstubAllEnvs();
});

describe("83e8f 跨实例 Web UI 本机控制面后端增强（B1–B4）", () => {
	it("B1: listIngressAccessLog 按 grantId 在截断 limit 前过滤并按新到旧返回", async () => {
		const home = createTempDir("kanban-peer-b1-access-log-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const issuedTarget = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M4-mini",
			permissionLevel: "operate",
		});
		const issuedOther = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "Other-Mac",
			permissionLevel: "read",
		});
		const targetGrantId = issuedTarget.grant.grantId;
		const otherGrantId = issuedOther.grant.grantId;

		recordPeerKanbanInstanceIngressAccess({
			grantId: targetGrantId,
			accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
			accessorDisplayName: "M4-mini",
			grantedPermissionLevel: "operate",
			event: "procedure_call",
			procedurePath: "runtime.sendTaskChatMessage",
			workspaceId: "ws-1",
			taskId: "t1",
			forwardedActorAsDeclaredByAccessor: null,
			outcome: "succeeded",
			failureCode: null,
			terminalChannel: null,
			terminalInboundByteCount: null,
		});
		for (let i = 0; i < 4; i += 1) {
			recordPeerKanbanInstanceIngressAccess({
				grantId: otherGrantId,
				accessorPersistentKanbanInstanceId: "bbbbbbbbbbbb",
				accessorDisplayName: "Other-Mac",
				grantedPermissionLevel: "read",
				event: "procedure_call",
				procedurePath: "runtime.sendTaskChatMessage",
				workspaceId: "ws-1",
				taskId: `other-${i}`,
				forwardedActorAsDeclaredByAccessor: null,
				outcome: "failed",
				failureCode: "FORBIDDEN",
				terminalChannel: null,
				terminalInboundByteCount: null,
			});
		}
		recordPeerKanbanInstanceIngressAccess({
			grantId: targetGrantId,
			accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
			accessorDisplayName: "M4-mini",
			grantedPermissionLevel: "act_as_user",
			event: "terminal_connected",
			procedurePath: null,
			workspaceId: "ws-1",
			taskId: "t2",
			forwardedActorAsDeclaredByAccessor: null,
			outcome: null,
			failureCode: null,
			terminalChannel: "io",
			terminalInboundByteCount: null,
		});
		await flushPeerKanbanInstanceIngressAccessLog();

		const caller = runtimeAppRouter.createCaller(createLocalAdminContext());
		const allLimited = await caller.peerInstanceAccess.listIngressAccessLog({ limit: 3 });
		expect(allLimited.entries).toHaveLength(3);
		expect(allLimited.entries[0]?.taskId).toBe("t2");

		// 即使中间有 4 条其他 grant 的记录，按 grantId 过滤 limit=2 仍能找回早先的 t1。
		const filtered = await caller.peerInstanceAccess.listIngressAccessLog({
			limit: 2,
			grantId: targetGrantId,
		});
		expect(filtered.entries.map((entry) => entry.taskId)).toEqual(["t2", "t1"]);

		// F8: listGrants 返回未截断、不受日志筛选影响的 latestAccessAtEpochMsByGrantId，供每个 Grant 卡片稳定展示最近来访时间。
		const grantsList = await caller.peerInstanceAccess.listGrants();
		expect(grantsList.latestAccessAtEpochMsByGrantId?.[targetGrantId]).toBeTypeOf("number");
		expect(grantsList.latestAccessAtEpochMsByGrantId?.[otherGrantId]).toBeTypeOf("number");

		// FR2: 单个不可读月度日志文件（例如 EISDIR 或并发轮转删除）绝不阻断 listGrants 或 listIngressAccessLog。
		await mkdir(
			join(home.path, ".cline", "kanban", "peer-kanban-instance-access", "ingress-access-log", "2099-01.jsonl"),
			{ recursive: true },
		);
		const resilientGrants = await caller.peerInstanceAccess.listGrants();
		expect(resilientGrants.grants).toHaveLength(2);
		expect(resilientGrants.latestAccessAtEpochMsByGrantId?.[targetGrantId]).toBeTypeOf("number");
		const resilientLogs = await caller.peerInstanceAccess.listIngressAccessLog({ limit: 5 });
		expect(resilientLogs.entries.length).toBeGreaterThan(0);
		home.cleanup();
	});

	it("B2 & B3: 修改对端本地显示名后不被端点握手覆写，保留远端自报名只读提示，且 recheckPairedPeer 触发强制重检", async () => {
		const home = createTempDir("kanban-peer-b2-b3-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const owningPeerId = "peer12345678";
		trackedPeerIds.push(owningPeerId);
		const stubServer = createHttpServer((request, response) => {
			if ((request.url ?? "").startsWith("/api/trpc/peerInstanceAccess.handshakeWithOwningInstance")) {
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(
					JSON.stringify({
						result: {
							data: {
								owningPersistentKanbanInstanceId: owningPeerId,
								owningDisplayName: "Remote-Self-Name",
								owningPeerProtocolVersion: 1,
								owningKanbanRuntimeCodeVersion: "test-version",
								grantId: "grant-remote-1",
								grantedPermissionLevel: "operate",
								acceptsNewTasksFromPeerInstances: true,
								releasesTasksToPeerInstances: false,
							},
						},
					}),
				);
				return;
			}
			response.writeHead(404);
			response.end();
		});
		httpServers.push(stubServer);
		await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", resolve));
		const { port } = stubServer.address() as { port: number };
		const baseUrl = `http://127.0.0.1:${port}`;

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: owningPeerId,
			displayName: "Initial-Remote-Name",
			ingressBaseUrl: baseUrl,
			ingressEndpoints: [{ id: "primary", label: "主端点", baseUrl, kind: "local_tunnel" }],
			activeIngressEndpointId: "primary",
			endpointSelectionMode: "auto_failover",
			tlsCertificateSha256Fingerprint: null,
			grantId: "grant-remote-1",
			accessToken: "t".repeat(48),
			addedAtEpochMs: Date.now(),
		});

		const notifiedPeers: Array<string | null> = [];
		const forcedRecheckPeers: Array<string | null> = [];
		registerPairedPeerConfigurationChangedNotifier(async (peerId) => {
			notifiedPeers.push(peerId);
		});
		registerPeerKanbanInstanceForceRecheckHandler(async (peerId) => {
			forcedRecheckPeers.push(peerId);
			return true;
		});

		const caller = runtimeAppRouter.createCaller(createLocalAdminContext());

		// 1. 重命名对端显示名
		const renamed = await caller.peerInstanceAccess.setPairedPeerDisplayName({
			instance: owningPeerId,
			displayName: "  客厅 Mac mini  ",
		});
		expect(renamed.peer.displayName).toBe("客厅 Mac mini");
		expect(notifiedPeers).toContain(owningPeerId);

		// 2. 更新端点触发握手：远端返回 "Remote-Self-Name"，但本地显示名保持 "客厅 Mac mini" 不被覆写！
		const updated = await caller.peerInstanceAccess.updatePairedPeerEndpoints({
			instance: owningPeerId,
			endpointSelectionMode: "manual",
			requireVerifiedWebUiPageLoadNonce: true,
		});
		expect(updated.peer.displayName).toBe("客厅 Mac mini");
		expect(updated.handshake?.owningDisplayName).toBe("Remote-Self-Name");

		// 3. listPairedPeersWithLiveStatus 透出只读 lastObservedOwningDisplayName 供差异轻提示
		const liveList = await caller.peerInstanceAccess.listPairedPeersWithLiveStatus();
		expect(liveList.peers).toHaveLength(1);
		expect(liveList.peers[0]?.peer.displayName).toBe("客厅 Mac mini");
		expect(liveList.peers[0]?.lastObservedOwningDisplayName).toBe("Remote-Self-Name");

		// 4. B3 & F11: recheckPairedPeer 触发强制重检回调并返回握手诊断；即使 handler 返回 false（0 项目 / 摘要无变化），
		//    只要运行态处理器已触发即应报告 recheckTriggeredInRuntime=true，未注册时报告 false。
		const rechecked = await caller.peerInstanceAccess.recheckPairedPeer({ instance: owningPeerId });
		expect(forcedRecheckPeers).toEqual([owningPeerId]);
		expect(rechecked.recheckTriggeredInRuntime).toBe(true);
		expect(rechecked.check.reachable).toBe(true);

		registerPeerKanbanInstanceForceRecheckHandler(async (peerId) => {
			forcedRecheckPeers.push(peerId);
			return false;
		});
		const recheckedUnchanged = await caller.peerInstanceAccess.recheckPairedPeer({ instance: owningPeerId });
		expect(recheckedUnchanged.recheckTriggeredInRuntime).toBe(true);

		registerPeerKanbanInstanceForceRecheckHandler(null);
		const recheckedNoHandler = await caller.peerInstanceAccess.recheckPairedPeer({ instance: owningPeerId });
		expect(recheckedNoHandler.recheckTriggeredInRuntime).toBe(false);
		home.cleanup();
	});

	it("B4: 记录端口冲突监听失败诊断并在恢复后清空，同时准确统计状态流/终端/6b908 材料流活跃数", async () => {
		const home = registerTempHomeDir("kanban-peer-b4-diagnostics-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const busyPort = await findFreePort();
		const blocker = createNetServer();
		netServers.push(blocker);
		await new Promise<void>((resolve) => blocker.listen(busyPort, "127.0.0.1", resolve));

		await updatePeerKanbanInstanceAccessLocalSettings({
			ingressListener: { host: "127.0.0.1", port: busyPort, tls: { mode: "none" } },
		});

		const warnings: string[] = [];
		const createDeferred = () => {
			let resolve!: () => void;
			const promise = new Promise<void>((res) => {
				resolve = res;
			});
			return { promise, resolve };
		};
		const materialStreamRelease = createDeferred();
		const materialStreamEntered = createDeferred();
		const blobFilePath = join(home.path, "blob.bin");
		await writeFile(blobFilePath, Buffer.alloc(64, 0x61));

		const manager = createPeerKanbanInstanceIngressServerManager({
			acceptAuthenticatedPeerStateStreamWebSocketUpgrade: (_req, socket) => {
				socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
			},
			acceptAuthenticatedTerminalWebSocketUpgrade: (_req, socket) => {
				socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
			},
			createTrpcContextForPeerKanbanInstanceAccessor: async (_req, principal) =>
				({
					workspaceScope: { workspaceId: "ws-1", workspacePath: home.path },
					kanbanRequestOriginActorEvidence: {
						decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
						webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
						peerKanbanInstanceRequestOrigin: {
							originPersistentKanbanInstanceId: principal.accessorPersistentKanbanInstanceId ?? "aaaaaaaaaaaa",
							originKanbanInstanceDisplayName: principal.accessorDisplayName,
							peerKanbanInstanceAccessGrantId: principal.grantId,
							actorAsResolvedByOriginKanbanInstance: null,
						},
					},
					peerTaskReleaseApi: {
						resolveMaterialBlobForStream: async () => {
							materialStreamEntered.resolve();
							await materialStreamRelease.promise;
							return { filePath: blobFilePath, byteLength: 64 };
						},
					},
				}) as unknown as RuntimeTrpcContext,
			warn: (msg) => warnings.push(msg),
			timing: { listenRetryInitialDelayMs: 60_000 },
		});
		ingressManagers.push(manager);
		registerPeerKanbanInstanceActiveIncomingConnectionsReader(manager.getActiveIncomingConnections);

		const caller = runtimeAppRouter.createCaller(createLocalAdminContext());

		// 1. 端口被占时 reconcile 失败，overview 报告 ingressListenerLastFailure 且 activeIngressListener 为 null
		await manager.reconcileWithPersistedSettings();
		const failedOverview = await caller.peerInstanceAccess.getLocalInstanceOverview();
		expect(failedOverview.activeIngressListenerInThisRuntimeProcess).toBeNull();
		expect(failedOverview.ingressListenerLastFailure).not.toBeNull();
		expect(failedOverview.ingressListenerLastFailure?.message).toMatch(/EADDRINUSE/i);
		expect(failedOverview.ingressListenerLastFailure?.nextRetryAtEpochMs).toBeTypeOf("number");
		expect(failedOverview.storageDirectoryPath).toBe(
			join(home.path, ".cline", "kanban", "peer-kanban-instance-access"),
		);
		expect(failedOverview.isUsingDefaultHomeStorageRoot).toBe(false);

		// 2. 释放占用端口并 reconcile 成功后，失败诊断自动清空
		await new Promise<void>((resolve) => blocker.close(() => resolve()));
		netServers.pop();
		await manager.reconcileWithPersistedSettings();
		const recoveredOverview = await caller.peerInstanceAccess.getLocalInstanceOverview();
		expect(recoveredOverview.activeIngressListenerInThisRuntimeProcess?.port).toBe(busyPort);
		expect(recoveredOverview.ingressListenerLastFailure).toBeNull();

		// 3. 建立 1 条状态流 + 1 条终端 + 1 条 6b908 二进制材料流，验证统计完全对齐
		const { grant, accessToken } = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2-Max",
			permissionLevel: "act_as_user",
		});
		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: grant.grantId,
			accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
			accessorDisplayName: "M2-Max",
		});

		const openUpgrade = async (path: string) => {
			const socket = connect({ host: "127.0.0.1", port: busyPort });
			sockets.push(socket);
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", resolve);
				socket.once("error", reject);
			});
			socket.write(
				[
					`GET ${path} HTTP/1.1`,
					`Host: 127.0.0.1:${busyPort}`,
					"Upgrade: websocket",
					"Connection: Upgrade",
					"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
					"Sec-WebSocket-Version: 13",
					`Authorization: Bearer ${accessToken}`,
					"x-kanban-peer-instance-access-protocol-version: 1",
					"",
					"",
				].join("\r\n"),
			);
			await new Promise<void>((resolve) => {
				socket.once("data", () => resolve());
			});
			return socket;
		};

		await openUpgrade("/api/peer-state/ws");
		await openUpgrade("/api/terminal/io?workspaceId=ws-1&taskId=task1");

		const claimId = "11111111-1111-1111-1111-111111111111";
		const blobSha = "a".repeat(64);
		const materialStreamResponsePromise = fetch(
			`http://127.0.0.1:${busyPort}${PEER_TASK_RELEASE_BINARY_MATERIAL_STREAM_PATH_PREFIX}${claimId}/${blobSha}`,
			{
				headers: {
					Authorization: `Bearer ${accessToken}`,
					"x-kanban-peer-instance-access-protocol-version": "1",
					"x-kanban-workspace-id": "ws-1",
				},
			},
		);
		await materialStreamEntered.promise;

		const liveOverview = await caller.peerInstanceAccess.getLocalInstanceOverview();
		expect(liveOverview.activeIncomingConnections).toEqual({
			stateStreamCount: 1,
			terminalCount: 1,
			materialStreamCount: 1,
			byGrantId: {
				[grant.grantId]: {
					stateStreamCount: 1,
					terminalCount: 1,
					materialStreamCount: 1,
				},
			},
		});

		materialStreamRelease.resolve();
		const materialResponse = await materialStreamResponsePromise;
		expect(materialResponse.status).toBe(200);
		await materialResponse.arrayBuffer();
		// 显式按序停机后再清理，确保与异步来访审计日志写入零竞态（afterEach 亦会兜底）
		await Promise.all(sockets.splice(0).map((socket) => destroySocketAndAwaitClose(socket)));
		for (const activeManager of ingressManagers.splice(0)) await activeManager.close();
		await flushPeerKanbanInstanceIngressAccessLog();
		home.cleanup();
		const idx = tempDirs.indexOf(home);
		if (idx >= 0) tempDirs.splice(idx, 1);
	});

	it("B4-teardown 回归：终端升级连接关闭与异步来访日志写入落盘前不提前删除 HOME（零 ENOTEMPTY）", async () => {
		const home = registerTempHomeDir("kanban-peer-b4-teardown-race-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const port = await findFreePort();
		await updatePeerKanbanInstanceAccessLocalSettings({
			ingressListener: { host: "127.0.0.1", port, tls: { mode: "none" } },
		});
		const manager = createPeerKanbanInstanceIngressServerManager({
			acceptAuthenticatedPeerStateStreamWebSocketUpgrade: (_req, socket) => {
				socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
			},
			acceptAuthenticatedTerminalWebSocketUpgrade: (_req, socket) => {
				socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
			},
			createTrpcContextForPeerKanbanInstanceAccessor: async () => ({}) as unknown as RuntimeTrpcContext,
			warn: () => {},
			timing: { listenRetryInitialDelayMs: 60_000 },
		});
		ingressManagers.push(manager);
		await manager.reconcileWithPersistedSettings();

		const { grant, accessToken } = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "Race-Check-Peer",
			permissionLevel: "act_as_user",
		});
		await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: grant.grantId,
			accessorPersistentKanbanInstanceId: "bbbbbbbbbbbb",
			accessorDisplayName: "Race-Check-Peer",
		});

		// 并发建立多条终端升级连接以放大 terminal_connected / terminal_disconnected 审计追加写入窗口，并严格断言返回 HTTP 101
		for (let i = 0; i < 4; i += 1) {
			const socket = connect({ host: "127.0.0.1", port });
			sockets.push(socket);
			await new Promise<void>((resolve, reject) => {
				socket.once("connect", resolve);
				socket.once("error", reject);
			});
			socket.write(
				[
					`GET /api/terminal/io?workspaceId=ws-race&taskId=task-${i} HTTP/1.1`,
					`Host: 127.0.0.1:${port}`,
					"Upgrade: websocket",
					"Connection: Upgrade",
					"Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
					"Sec-WebSocket-Version: 13",
					`Authorization: Bearer ${accessToken}`,
					"x-kanban-peer-instance-access-protocol-version: 1",
					"",
					"",
				].join("\r\n"),
			);
			const responseText = await new Promise<string>((resolve) => {
				socket.once("data", (chunk) => resolve(chunk.toString("utf8")));
			});
			expect(responseText).toMatch(/^HTTP\/1\.1 101 Switching Protocols/u);
		}

		// 故意直接关闭 manager（服务端主动销毁已升级连接并触发 terminal_disconnected 审计写入）
		await manager.close();
		ingressManagers.splice(ingressManagers.indexOf(manager), 1);
		await Promise.all(sockets.splice(0).map((socket) => destroySocketAndAwaitClose(socket)));
		await flushPeerKanbanInstanceIngressAccessLog();

		const logged = await readRecentPeerKanbanInstanceIngressAccessLogEntries({ limit: 20, grantId: grant.grantId });
		expect(logged.filter((e) => e.event === "terminal_connected")).toHaveLength(4);
		expect(logged.filter((e) => e.event === "terminal_disconnected")).toHaveLength(4);

		// 若存在未排空的异步审计写盘，此处同步 rmSync 会触发 ENOTEMPTY
		expect(() => home.cleanup()).not.toThrow();
		const idx = tempDirs.indexOf(home);
		if (idx >= 0) tempDirs.splice(idx, 1);
	});

	it("F4: 失败态（active=null）下停用对端入口立即清空失败诊断，启动配置读取失败时也会记录诊断", async () => {
		const home = createTempDir("kanban-peer-f4-reconcile-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const busyPort = await findFreePort();
		const blocker = createNetServer();
		netServers.push(blocker);
		await new Promise<void>((resolve) => blocker.listen(busyPort, "127.0.0.1", resolve));

		await updatePeerKanbanInstanceAccessLocalSettings({
			ingressListener: { host: "127.0.0.1", port: busyPort, tls: { mode: "none" } },
		});

		const manager = createPeerKanbanInstanceIngressServerManager({
			acceptAuthenticatedPeerStateStreamWebSocketUpgrade: () => {},
			acceptAuthenticatedTerminalWebSocketUpgrade: () => {},
			createTrpcContextForPeerKanbanInstanceAccessor: async () => ({}) as unknown as RuntimeTrpcContext,
			warn: () => {},
			timing: { listenRetryInitialDelayMs: 60_000 },
		});
		ingressManagers.push(manager);

		const caller = runtimeAppRouter.createCaller(createLocalAdminContext());

		// 1. 端口占用失败后，active=null 且有失败诊断
		await manager.reconcileWithPersistedSettings();
		const failedOverview = await caller.peerInstanceAccess.getLocalInstanceOverview();
		expect(failedOverview.activeIngressListenerInThisRuntimeProcess).toBeNull();
		expect(failedOverview.ingressListenerLastFailure?.message).toMatch(/EADDRINUSE/i);

		// 2. 用户直接把对端入口改为停用（ingressListener: null）：此时 active=null 且 wanted=null，仍必须清空陈旧失败诊断
		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: null });
		await manager.reconcileWithPersistedSettings();
		const disabledOverview = await caller.peerInstanceAccess.getLocalInstanceOverview();
		expect(disabledOverview.activeIngressListenerInThisRuntimeProcess).toBeNull();
		expect(disabledOverview.ingressListenerLastFailure).toBeNull();

		// 3. F4 & FR4: 若持久化设置文件损坏（active=null 且 wanted=null），reconcile 记录诊断且 getLocalInstanceOverview 降级返回可读诊断与告警
		await writeFile(
			join(
				home.path,
				".cline",
				"kanban",
				"peer-kanban-instance-access",
				"peer-kanban-instance-access-local-settings.json",
			),
			"{broken json",
			"utf8",
		);
		await manager.reconcileWithPersistedSettings();
		expect(getLastPeerKanbanInstanceIngressListenerFailure()?.message).toContain("对端入口设置无法读取");
		const corruptOverview = await caller.peerInstanceAccess.getLocalInstanceOverview();
		expect(corruptOverview.activeIngressListenerInThisRuntimeProcess).toBeNull();
		expect(corruptOverview.ingressListenerLastFailure?.message).toContain("对端入口设置无法读取");
		expect(corruptOverview.warnings.some((warning) => warning.includes("配置文件损坏或不可读"))).toBe(true);
		home.cleanup();
	});

	it("F5 & F10: 探测返回 401 的陈旧备用端点不误触发撤权清理；编辑未用第三端点保留运行态 auto_failover 覆盖", async () => {
		const home = createTempDir("kanban-peer-f5-f10-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);

		const owningPeerId = "peerf5101234";
		trackedPeerIds.push(owningPeerId);

		// 健康端点返回合法握手
		const healthyServer = createHttpServer((request, response) => {
			if ((request.url ?? "").startsWith("/api/trpc/peerInstanceAccess.handshakeWithOwningInstance")) {
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(
					JSON.stringify({
						result: {
							data: {
								owningPersistentKanbanInstanceId: owningPeerId,
								owningDisplayName: "Healthy-Peer",
								owningPeerProtocolVersion: 1,
								owningKanbanRuntimeCodeVersion: "test-version",
								grantId: "grant-healthy",
								grantedPermissionLevel: "operate",
								acceptsNewTasksFromPeerInstances: true,
								releasesTasksToPeerInstances: false,
							},
						},
					}),
				);
				return;
			}
			response.writeHead(404);
			response.end();
		});
		httpServers.push(healthyServer);
		await new Promise<void>((resolve) => healthyServer.listen(0, "127.0.0.1", resolve));
		const healthyPort = (healthyServer.address() as { port: number }).port;

		// 陈旧备用端点返回 401（模拟指向已吊销或另一台服务器的旧转发端口）
		const stale401Server = createHttpServer((_request, response) => {
			response.writeHead(401, { "Content-Type": "application/json" });
			response.end(JSON.stringify({ error: "Unauthorized" }));
		});
		httpServers.push(stale401Server);
		await new Promise<void>((resolve) => stale401Server.listen(0, "127.0.0.1", resolve));
		const stalePort = (stale401Server.address() as { port: number }).port;

		const healthyUrl = `http://127.0.0.1:${healthyPort}`;
		const staleUrl = `http://127.0.0.1:${stalePort}`;

		await upsertPairedPeerKanbanInstance({
			persistentKanbanInstanceId: owningPeerId,
			displayName: "Multi-Endpoint-Peer",
			ingressBaseUrl: healthyUrl,
			ingressEndpoints: [
				{ id: "primary", label: "主端点", baseUrl: healthyUrl, kind: "local_tunnel" },
				{ id: "backup", label: "备用端点", baseUrl: staleUrl, kind: "direct_network" },
			],
			activeIngressEndpointId: "primary",
			endpointSelectionMode: "auto_failover",
			tlsCertificateSha256Fingerprint: null,
			grantId: "grant-healthy",
			accessToken: "x".repeat(48),
			addedAtEpochMs: Date.now(),
		});

		const rejectedPeerIds: string[] = [];
		const unsubscribe = onPeerKanbanInstanceAccessTokenRejected((peerId) => {
			rejectedPeerIds.push(peerId);
		});

		try {
			const caller = runtimeAppRouter.createCaller(createLocalAdminContext());

			// F10: probePairedPeerEndpoints 探测到 backup 返 401 时，绝不触发全对端撤权清理通知
			const probeResult = await caller.peerInstanceAccess.probePairedPeerEndpoints({ instance: owningPeerId });
			expect(probeResult.probes).toHaveLength(2);
			expect(probeResult.probes.find((item) => item.endpoint.id === "primary")?.check.reachable).toBe(true);
			expect(probeResult.probes.find((item) => item.endpoint.id === "backup")?.check.reachable).toBe(false);
			expect(rejectedPeerIds).toEqual([]);

			// F5: 模拟运行态 auto_failover 当前覆盖在 "backup"（未变），此时只增补第三候选端点且未传 activeIngressEndpointId，
			//     运行态覆盖应保持为 "backup"，不强行回切。
			setRuntimeActiveIngressEndpointIdForPeer(owningPeerId, "backup");
			await caller.peerInstanceAccess.updatePairedPeerEndpoints({
				instance: owningPeerId,
				ingressEndpoints: [
					{ id: "primary", label: "主端点", baseUrl: healthyUrl, kind: "local_tunnel" },
					{ id: "backup", label: "备用端点", baseUrl: staleUrl, kind: "direct_network" },
					{ id: "extra", label: "第三端点", baseUrl: "http://127.0.0.1:65432", kind: "custom" },
				],
				skipHandshakeVerification: true,
				requireVerifiedWebUiPageLoadNonce: true,
			});
			expect(getRuntimeActiveIngressEndpointIdForPeer(owningPeerId)).toBe("backup");
		} finally {
			unsubscribe();
			home.cleanup();
		}
	});
});
