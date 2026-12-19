import { access, mkdir, readdir, writeFile } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { type AddressInfo, connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { getRuntimeGlobalConfigPath } from "../../../src/config/runtime-config";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION,
	PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME,
} from "../../../src/core/peer-kanban-instance-access-contract";
import { PEER_KANBAN_INSTANCE_STATE_STREAM_PATH } from "../../../src/core/peer-kanban-instance-state-stream-contract";
import { buildRuntimeStateEntityUpdate } from "../../../src/core/runtime-state-stream-entity-synchronization";
import {
	bindPeerKanbanInstanceAccessGrantToAccessorInstance,
	issuePeerKanbanInstanceAccessGrant,
} from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	upsertPairedPeerKanbanInstance,
} from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-json-document-store";
import {
	checkPairedPeerKanbanInstanceRecord,
	invalidateLocalKanbanInstanceAdvertisedAgentSettingsCache,
	performPeerKanbanInstanceIngressHandshakeAsAccessor,
	readLocalKanbanInstanceAdvertisedAgentSettings,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import { bumpPeerKanbanInstanceConfigurationGeneration } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	getPeerKanbanInstanceLastReadWorkspaceBoardStore,
	type PeerKanbanInstanceLastReadWorkspaceBoardStore,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import {
	readPeerKanbanInstanceProjectCatalog,
	removePeerKanbanInstanceProjectCatalogSnapshot,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-project-catalog";
import { updatePeerKanbanInstanceAccessLocalSettings } from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { createPeerKanbanInstanceIngressServerManager } from "../../../src/server/peer-kanban-instance-ingress-server";
import {
	createPeerKanbanInstanceRuntimeStateSource,
	PeerKanbanInstanceWorkspaceStateUnavailableError,
} from "../../../src/server/peer-kanban-instance-runtime-state-source";
import { createTempDir } from "../../utilities/temp-dir";

// 聚合方状态源对慢对端、挂起对端的隔离：用真实 HTTP 的假所属实例入口，按路径计数并可让某个对端挂起。

const servers: Server[] = [];
afterEach(async () => {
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

function trpcResult(response: ServerResponse, data: unknown) {
	response.writeHead(200, { "content-type": "application/json" });
	response.end(JSON.stringify({ result: { data } }));
}

async function startFakeOwningInstance(behavior: {
	hang: boolean;
	projectName: string;
	revoked?: boolean;
	trainWarning?: boolean;
	// 看板读取被拒：tRPC 层按档位拒绝（带 tRPC 错误信封的 403），或入口自己拒绝（正文 `{ error: "<说明>" }`）。
	getStateRejection?: "trpc_forbidden" | "ingress_level_forbidden";
	advertised?: {
		grantedPermissionLevel: string;
		acceptsNewTasksFromPeerInstances: boolean;
		defaultAgentId?: string | null;
		installedAgentIds?: string[];
	};
}) {
	const requestCountsByPath = new Map<string, number>();
	const server = createServer((request, response) => {
		const path = new URL(request.url ?? "/", "http://localhost").pathname.replace("/api/trpc/", "");
		requestCountsByPath.set(path, (requestCountsByPath.get(path) ?? 0) + 1);
		// 挂起：收下请求，永远不回。
		if (behavior.hang) return;
		// 撤权：入口在进 tRPC 之前拒绝令牌。
		if (behavior.revoked) {
			response.writeHead(401).end();
			return;
		}
		if (path === "projects.list") {
			trpcResult(response, {
				currentProjectId: null,
				projects: [
					{
						id: "proj",
						path: `/owner/${behavior.projectName}`,
						name: behavior.projectName,
						mainlineTestTrainWarnings: behavior.trainWarning
							? [{ baseRef: "main", platformKey: "darwin-arm64-node22", reason: "fallback", sinceMs: 10 }]
							: undefined,
						taskCounts: { backlog: 0, in_progress: 0, review: 0, done: 0, trash: 0 },
						availability: { status: "available" },
					},
				],
			});
			return;
		}
		if (path === "peerInstanceAccess.handshakeWithOwningInstance" && behavior.advertised) {
			trpcResult(response, {
				owningPersistentKanbanInstanceId: "aaaaaaaaaaaa",
				owningDisplayName: behavior.projectName,
				owningPeerProtocolVersion: 1,
				owningKanbanRuntimeCodeVersion: "0.0.0",
				grantId: "grant-aaaaaaaaaaaa",
				...behavior.advertised,
			});
			return;
		}
		if (path === "workspace.getState" && behavior.getStateRejection) {
			response.writeHead(403, { "content-type": "application/json" });
			response.end(
				JSON.stringify(
					behavior.getStateRejection === "trpc_forbidden"
						? { error: { message: "档位不够", code: -32003, data: { code: "FORBIDDEN", httpStatus: 403 } } }
						: { error: "带 Origin 的请求一律拒绝。" },
				),
			);
			return;
		}
		if (path === "workspace.getState") {
			trpcResult(response, { repoPath: `/owner/${behavior.projectName}`, board: { columns: [] }, sessions: {} });
			return;
		}
		response.writeHead(404).end();
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requestCountsByPath };
}

async function pair(persistentKanbanInstanceId: string, displayName: string, ingressBaseUrl: string) {
	await upsertPairedPeerKanbanInstance({
		persistentKanbanInstanceId,
		displayName,
		ingressBaseUrl,
		grantId: `grant-${persistentKanbanInstanceId}`,
		accessToken: "t".repeat(43),
		addedAtEpochMs: 1,
	});
}

describe("聚合方状态源", () => {
	it("一台对端挂起不拖慢另一台；挂起的对端此后不再每轮读看板，目录按退避重试", async () => {
		const home = createTempDir("kanban-peer-state-source-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const healthy = await startFakeOwningInstance({ hang: false, projectName: "healthy" });
		const hanging = { hang: false, projectName: "hanging", trainWarning: true };
		const suspended = await startFakeOwningInstance(hanging);
		await pair("aaaaaaaaaaaa", "healthy", healthy.url);
		await pair("cccccccccccc", "suspended", suspended.url);
		const source = createPeerKanbanInstanceRuntimeStateSource({
			timing: {
				workspaceStateReadTimeoutMs: 400,
				handshakeProbeTimeoutMs: 150,
				consecutiveTransientFailuresBeforeUnreachable: 1,
				enablePeerStateStreamWebSocket: false,
			},
		});
		let changeNotifications = 0;
		source.setProjectCatalogsChangedListener(() => {
			changeNotifications += 1;
		});

		await source.refreshProjectCatalogs();
		expect(source.listPeerProjectSummaries().map((project) => project.id)).toEqual([
			"aaaaaaaaaaaa~proj",
			"cccccccccccc~proj",
		]);
		const notificationsAfterFirstRead = changeNotifications;
		expect(notificationsAfterFirstRead).toBeGreaterThan(0);

		// 对端在线时目录只有读取时间在变：不算变化。
		expect(await source.refreshProjectCatalogs()).toBe(false);
		expect(changeNotifications).toBe(notificationsAfterFirstRead);

		hanging.hang = true;
		// 健康对端的看板读取不受挂起对端影响。
		const startedAt = Date.now();
		await expect(source.readWorkspaceState("aaaaaaaaaaaa~proj")).resolves.toMatchObject({
			repoPath: "/owner/healthy",
		});
		expect(Date.now() - startedAt).toBeLessThan(2_000);

		// 挂起对端的看板读取：第一次等到超时后失败，并把这台对端标成读不到。
		await expect(source.readWorkspaceState("cccccccccccc~proj")).rejects.toBeInstanceOf(
			PeerKanbanInstanceWorkspaceStateUnavailableError,
		);
		expect(
			source.listPeerProjectSummaries().find((project) => project.id === "cccccccccccc~proj")
				?.owningPeerKanbanInstance?.reachabilityStatus,
		).toBe("unreachable");
		expect(
			source.listPeerProjectSummaries().find((project) => project.id === "cccccccccccc~proj")
				?.mainlineTestTrainWarnings,
		).toMatchObject([{ reason: "fallback" }]);
		expect(changeNotifications).toBeGreaterThan(notificationsAfterFirstRead);

		// 此后直接短路：不发请求，立刻给出离线原因。
		const getStateRequestsBefore = suspended.requestCountsByPath.get("workspace.getState") ?? 0;
		const shortCircuitStartedAt = Date.now();
		await expect(source.readWorkspaceState("cccccccccccc~proj")).rejects.toMatchObject({
			unavailableReason: "owning_peer_kanban_instance_unreachable",
		});
		expect(Date.now() - shortCircuitStartedAt).toBeLessThan(200);
		expect(suspended.requestCountsByPath.get("workspace.getState") ?? 0).toBe(getStateRequestsBefore);

		// 目录刷新：挂起的对端在退避期内被跳过，健康对端照常读、立即返回。
		const listRequestsBefore = suspended.requestCountsByPath.get("projects.list") ?? 0;
		const catalogStartedAt = Date.now();
		await source.refreshProjectCatalogs();
		expect(Date.now() - catalogStartedAt).toBeLessThan(2_000);
		expect(suspended.requestCountsByPath.get("projects.list") ?? 0).toBe(listRequestsBefore);
	}, 30_000);

	it("读到的看板记进缓存；所属实例拒绝令牌（撤权）后删掉这个实例的缓存", async () => {
		const home = createTempDir("kanban-peer-state-source-cache-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const behavior = { hang: false, projectName: "owner", revoked: false, trainWarning: true };
		const owner = await startFakeOwningInstance(behavior);
		await pair("aaaaaaaaaaaa", "owner", owner.url);
		const recorded: string[] = [];
		const removedPeers: string[] = [];
		const lastReadWorkspaceBoardStore: PeerKanbanInstanceLastReadWorkspaceBoardStore = {
			currentPurgeGenerationOfPeer: () => 0,
			record: (qualifiedWorkspaceId) => recorded.push(qualifiedWorkspaceId),
			read: async () => null,
			removeAllOfPeer: async (peerId) => {
				removedPeers.push(peerId);
			},
			flush: async () => undefined,
		};
		const source = createPeerKanbanInstanceRuntimeStateSource({ lastReadWorkspaceBoardStore });
		await source.refreshProjectCatalogs();
		await source.readWorkspaceState("aaaaaaaaaaaa~proj");
		expect(recorded).toEqual(["aaaaaaaaaaaa~proj"]);
		expect(removedPeers).toEqual([]);
		expect(source.listPeerProjectSummaries()[0]?.mainlineTestTrainWarnings).toMatchObject([{ reason: "fallback" }]);
		behavior.trainWarning = false;
		await source.refreshProjectCatalogs();
		expect(source.listPeerProjectSummaries()[0]?.mainlineTestTrainWarnings).toBeUndefined();
		behavior.trainWarning = true;
		await source.refreshProjectCatalogs();
		expect(source.listPeerProjectSummaries()[0]?.mainlineTestTrainWarnings).toHaveLength(1);

		behavior.revoked = true;
		await expect(source.readWorkspaceState("aaaaaaaaaaaa~proj")).rejects.toMatchObject({
			unavailableReason: "owning_peer_kanban_instance_access_denied",
		});
		expect(removedPeers).toContain("aaaaaaaaaaaa");
		expect(source.listPeerProjectSummaries()[0]?.mainlineTestTrainWarnings).toBeUndefined();
		expect(recorded).toEqual(["aaaaaaaaaaaa~proj"]);
	}, 30_000);

	it("目录读取顺带握手：项目摘要带上所属实例给的档位与「接收新任务」开关；握手不成功时为未知", async () => {
		const home = createTempDir("kanban-peer-state-source-advertised-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const advertising = await startFakeOwningInstance({
			hang: false,
			projectName: "advertising",
			advertised: { grantedPermissionLevel: "operate", acceptsNewTasksFromPeerInstances: false },
		});
		const silent = await startFakeOwningInstance({ hang: false, projectName: "silent" });
		await pair("aaaaaaaaaaaa", "advertising", advertising.url);
		await pair("cccccccccccc", "silent", silent.url);
		const source = createPeerKanbanInstanceRuntimeStateSource({
			timing: {
				workspaceStateReadTimeoutMs: 400,
				handshakeProbeTimeoutMs: 150,
				consecutiveTransientFailuresBeforeUnreachable: 1,
				enablePeerStateStreamWebSocket: false,
			},
		});
		await source.refreshProjectCatalogs();
		const owners = Object.fromEntries(
			source.listPeerProjectSummaries().map((project) => [project.id, project.owningPeerKanbanInstance]),
		);
		expect(owners["aaaaaaaaaaaa~proj"]).toMatchObject({
			grantId: "grant-aaaaaaaaaaaa",
			grantedPermissionLevel: "operate",
			acceptsNewTasksFromPeerInstances: false,
		});
		expect(owners["cccccccccccc~proj"]).toMatchObject({
			grantId: "grant-cccccccccccc",
			grantedPermissionLevel: null,
			acceptsNewTasksFromPeerInstances: null,
		});
	}, 30_000);

	it("只用 CLI 的路径（目录读取、peer check）观察到撤权也删看板缓存；配对时新令牌被拒不删", async () => {
		const home = createTempDir("kanban-peer-revocation-observed-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const behavior = { hang: false, projectName: "owner", revoked: false };
		const owner = await startFakeOwningInstance(behavior);
		await pair("aaaaaaaaaaaa", "owner", owner.url);
		const record = await findPairedPeerKanbanInstanceRecordWithAccessToken("aaaaaaaaaaaa");
		if (!record) throw new Error("配对夹具缺失");
		const store = getPeerKanbanInstanceLastReadWorkspaceBoardStore();
		const board = {
			repoPath: "/owner/x",
			statePath: "/owner/state",
			git: { currentBranch: "main", defaultBranch: "main", branches: [] },
			revision: 1,
			board: { columns: [] },
			sessions: {},
		};
		const recordBoard = async () => {
			store.record("aaaaaaaaaaaa~proj", board, store.currentPurgeGenerationOfPeer("aaaaaaaaaaaa"));
			await store.flush();
			expect(await store.read("aaaaaaaaaaaa~proj")).not.toBeNull();
		};
		// 删除是异步的（等在途写盘结束再删目录）：等到盘上的目录也没了再往下走。
		const boardSnapshotDirectory = join(
			getPeerKanbanInstanceAccessStorageDirectoryPath(),
			"peer-workspace-board-snapshots",
			"aaaaaaaaaaaa",
		);
		const waitUntilCacheIsGone = async () => {
			const directoryExists = () =>
				readdir(boardSnapshotDirectory).then(
					() => true,
					() => false,
				);
			for (let attempt = 0; attempt < 100 && (await directoryExists()); attempt += 1) {
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			expect(await directoryExists()).toBe(false);
			expect(await store.read("aaaaaaaaaaaa~proj")).toBeNull();
		};
		behavior.revoked = true;

		// 配对用的是新配对码里的令牌：被拒说明不了已有配对被撤，不删。
		await recordBoard();
		await expect(
			performPeerKanbanInstanceIngressHandshakeAsAccessor({
				ingressBaseUrl: owner.url,
				accessToken: "x".repeat(43),
			}),
		).rejects.toThrow();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(await store.read("aaaaaaaaaaaa~proj")).not.toBeNull();

		const catalog = await readPeerKanbanInstanceProjectCatalog(record);
		expect(catalog.reachability.status).toBe("access_denied");
		await waitUntilCacheIsGone();

		await recordBoard();
		const check = await checkPairedPeerKanbanInstanceRecord(record);
		expect(check).toMatchObject({ reachable: false, failureKind: "access_denied" });
		await waitUntilCacheIsGone();
	}, 30_000);

	it("tRPC 层的 403 与入口自己拒绝的请求都不算撤权：归为对端报错，不删缓存", async () => {
		const home = createTempDir("kanban-peer-forbidden-is-not-revocation-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		for (const getStateRejection of ["trpc_forbidden", "ingress_level_forbidden"] as const) {
			const owner = await startFakeOwningInstance({ hang: false, projectName: "owner", getStateRejection });
			await pair("aaaaaaaaaaaa", "owner", owner.url);
			const removedPeers: string[] = [];
			const source = createPeerKanbanInstanceRuntimeStateSource({
				lastReadWorkspaceBoardStore: {
					currentPurgeGenerationOfPeer: () => 0,
					record: () => undefined,
					read: async () => null,
					removeAllOfPeer: async (peerId) => {
						removedPeers.push(peerId);
					},
					flush: async () => undefined,
				},
			});
			await source.refreshProjectCatalogs();
			await expect(source.readWorkspaceState("aaaaaaaaaaaa~proj")).rejects.toMatchObject({
				unavailableReason: "owning_peer_kanban_instance_reported_error",
			});
			expect(removedPeers).toEqual([]);
		}
	}, 30_000);

	it("移除配对时目录快照确实删掉", async () => {
		const home = createTempDir("kanban-peer-catalog-snapshot-removal-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const owner = await startFakeOwningInstance({ hang: false, projectName: "owner" });
		await pair("aaaaaaaaaaaa", "owner", owner.url);
		const record = await findPairedPeerKanbanInstanceRecordWithAccessToken("aaaaaaaaaaaa");
		if (!record) throw new Error("配对夹具缺失");
		await readPeerKanbanInstanceProjectCatalog(record);
		const snapshotDirectory = join(
			getPeerKanbanInstanceAccessStorageDirectoryPath(),
			"peer-project-catalog-snapshots",
		);
		expect(await readdir(snapshotDirectory)).toEqual(["aaaaaaaaaaaa.json"]);
		await removePeerKanbanInstanceProjectCatalogSnapshot("aaaaaaaaaaaa");
		expect(await readdir(snapshotDirectory)).toEqual([]);
	}, 30_000);

	it("滞回判离线：大看板超时但轻量握手成功时不翻为 unreachable；连续三次临时失败才标离线，forceRecheckPeer 可穿透退避", async () => {
		const home = createTempDir("kanban-peer-hysteresis-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		let hangGetState = false;
		let hangHandshake = false;
		const server = createServer((request, response) => {
			const path = new URL(request.url ?? "/", "http://localhost").pathname.replace("/api/trpc/", "");
			if (path === "projects.list") {
				trpcResult(response, {
					currentProjectId: null,
					projects: [
						{
							id: "proj",
							path: "/owner/proj",
							name: "proj",
							taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
							availability: { status: "available" },
						},
					],
				});
				return;
			}
			if (path === "peerInstanceAccess.handshakeWithOwningInstance") {
				if (hangHandshake) return;
				trpcResult(response, {
					owningPersistentKanbanInstanceId: "aaaaaaaaaaaa",
					owningDisplayName: "owner",
					owningPeerProtocolVersion: 1,
					owningKanbanRuntimeCodeVersion: "0.0.0",
					grantId: "grant-aaaaaaaaaaaa",
					grantedPermissionLevel: "read",
					acceptsNewTasksFromPeerInstances: false,
					releasesTasksToPeerInstances: false,
				});
				return;
			}
			if (path === "workspace.getState") {
				if (hangGetState) return;
				trpcResult(response, {
					repoPath: "/owner/proj",
					statePath: "/owner/state",
					git: { currentBranch: "main", defaultBranch: "main", branches: [] },
					revision: 1,
					board: { columns: [] },
					sessions: {},
				});
				return;
			}
			response.writeHead(404).end();
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await pair("aaaaaaaaaaaa", "owner", url);

		const source = createPeerKanbanInstanceRuntimeStateSource({
			timing: {
				workspaceStateReadTimeoutMs: 250,
				handshakeProbeTimeoutMs: 150,
				consecutiveTransientFailuresBeforeUnreachable: 3,
				activeCatalogRetryInitialDelayMs: 60_000,
				idleCatalogRetryInitialDelayMs: 60_000,
				enablePeerStateStreamWebSocket: false,
			},
		});
		try {
			await source.refreshProjectCatalogs();
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe("reachable");

			// 仅 workspace.getState 超时，但轻量 handshake 仍成功：对端在线但繁忙，保持 reachable。
			hangGetState = true;
			await expect(source.readWorkspaceState("aaaaaaaaaaaa~proj")).rejects.toBeInstanceOf(
				PeerKanbanInstanceWorkspaceStateUnavailableError,
			);
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe("reachable");

			// 连 handshake 也超时：前两次临时失败仍保留 reachable（滞回），第三次才翻转 unreachable。
			hangHandshake = true;
			await expect(source.readWorkspaceState("aaaaaaaaaaaa~proj")).rejects.toBeInstanceOf(
				PeerKanbanInstanceWorkspaceStateUnavailableError,
			);
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe("reachable");
			await expect(source.readWorkspaceState("aaaaaaaaaaaa~proj")).rejects.toBeInstanceOf(
				PeerKanbanInstanceWorkspaceStateUnavailableError,
			);
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe("reachable");
			await expect(source.readWorkspaceState("aaaaaaaaaaaa~proj")).rejects.toBeInstanceOf(
				PeerKanbanInstanceWorkspaceStateUnavailableError,
			);
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe("unreachable");
			expect(source.listPeerProjectSummaries().map((project) => project.id)).toEqual(["aaaaaaaaaaaa~proj"]);

			// 恢复后普通 refresh 仍在 60s 退避期，但 forceRecheckPeer 立即穿透退避恢复在线。
			hangGetState = false;
			hangHandshake = false;
			await source.refreshProjectCatalogs();
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe("unreachable");
			await source.forceRecheckPeer?.("aaaaaaaaaaaa~proj");
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe("reachable");
		} finally {
			source.close?.();
		}
	}, 30_000);

	it("对端状态流 WebSocket：实时推送目录、基线快照与增量 delta，readWorkspaceState 零 HTTP 命中；401 立即撤权清缓存", async () => {
		const home = createTempDir("kanban-peer-state-stream-ws-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const wss = new WebSocketServer({ noServer: true });
		let httpGetStateCount = 0;
		let rejectNextWsWith401 = false;
		const activePeerSocketRef: { current: WebSocket | null } = { current: null };
		const baseBoard = {
			repoPath: "/owner/proj",
			statePath: "/owner/state",
			git: { currentBranch: "main", defaultBranch: "main", branches: [] },
			revision: 1,
			board: {
				columns: [
					{
						id: "in_progress",
						title: "In Progress",
						cards: [],
					},
				],
			},
			sessions: {},
		};
		const updatedBoard = {
			...baseBoard,
			revision: 2,
			board: {
				columns: [
					{
						id: "in_progress",
						title: "In Progress",
						cards: [
							{
								id: "task1",
								title: "流推送新卡",
								prompt: "测试流增量",
								startInPlanMode: false,
								autoReviewEnabled: false,
								autoReviewMode: "commit",
								baseRef: "main",
								createdAt: 100,
								updatedAt: 100,
							},
						],
					},
				],
			},
		};
		const server = createServer((request, response) => {
			const path = new URL(request.url ?? "/", "http://localhost").pathname.replace("/api/trpc/", "");
			if (path === "workspace.getState") httpGetStateCount += 1;
			response.writeHead(404).end();
		});
		server.on("upgrade", (request, socket, head) => {
			const url = new URL(request.url ?? "/", "http://localhost");
			if (url.pathname !== PEER_KANBAN_INSTANCE_STATE_STREAM_PATH) {
				socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
				return;
			}
			if (rejectNextWsWith401) {
				socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				return;
			}
			wss.handleUpgrade(request, socket, head, (ws) => {
				activePeerSocketRef.current = ws;
				ws.send(
					JSON.stringify({
						type: "peer_stream_hello",
						runtimeGenerationId: "gen-1",
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
				ws.send(
					JSON.stringify({
						type: "peer_projects_updated",
						projects: [
							{
								id: "proj",
								path: "/owner/proj",
								name: "proj",
								taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							},
						],
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
				ws.on("message", (raw) => {
					const msg = JSON.parse(String(raw)) as { type: string; workspaceIds?: string[] };
					if (msg.type === "subscribe_workspaces" && msg.workspaceIds?.includes("proj")) {
						ws.send(
							JSON.stringify({
								type: "peer_workspace_snapshot",
								workspaceId: "proj",
								sequenceNumber: 1,
								workspaceState: baseBoard,
							}),
						);
						const delta = buildRuntimeStateEntityUpdate(
							{
								type: "snapshot",
								currentProjectId: "proj",
								projects: [],
								workspaceState: baseBoard as never,
								workspaceMetadata: null,
								notificationLog: [],
							},
							{
								type: "workspace_state_updated",
								workspaceId: "proj",
								workspaceState: updatedBoard as never,
							},
						);
						if (delta) {
							ws.send(
								JSON.stringify({
									type: "peer_workspace_delta",
									workspaceId: "proj",
									previousSequenceNumber: 1,
									sequenceNumber: 2,
									update: delta,
								}),
							);
						}
					}
				});
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await pair("aaaaaaaaaaaa", "owner", url);

		const removedPeers: string[] = [];
		const pushedRevisions: number[] = [];
		const source = createPeerKanbanInstanceRuntimeStateSource({
			lastReadWorkspaceBoardStore: {
				currentPurgeGenerationOfPeer: () => 0,
				record: () => undefined,
				read: async () => null,
				removeAllOfPeer: async (peerId) => {
					removedPeers.push(peerId);
				},
				flush: async () => undefined,
			},
		});
		try {
			source.setWorkspaceStateUpdatedListener?.((_workspaceId, workspaceState) => {
				pushedRevisions.push(workspaceState.revision);
			});
			source.setWatchedPeerWorkspaceIds?.(new Set(["aaaaaaaaaaaa~proj"]));
			source.setActiveStreamConsumption?.(true);
			await vi.waitFor(() => {
				expect(pushedRevisions).toContain(2);
			});
			const syncedState = await source.readWorkspaceState("aaaaaaaaaaaa~proj");
			expect(syncedState.revision).toBe(2);
			expect(syncedState.board.columns[0]?.cards[0]?.title).toBe("流推送新卡");
			expect(httpGetStateCount).toBe(0);

			// 模拟对端撤权：关流后重连返回 401，立即标 access_denied 并清缓存。
			rejectNextWsWith401 = true;
			activePeerSocketRef.current?.close(1008, "grant_revoked");
			await vi.waitFor(
				() => {
					expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe(
						"access_denied",
					);
				},
				{ timeout: 4_000 },
			);
			expect(removedPeers).toContain("aaaaaaaaaaaa");
		} finally {
			source.close?.();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
		}
	}, 30_000);

	it("迟到的 HTTP 目录响应不覆盖已确认的 401 撤权，且在途旧 revision HTTP 看板不倒退状态流新 revision", async () => {
		const home = createTempDir("kanban-peer-state-stream-races-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const wss = new WebSocketServer({ noServer: true });
		const releaseSlowCatalogHttpRef: { current: (() => void) | null } = { current: null };
		const releaseSlowBoardHttpRef: { current: (() => void) | null } = { current: null };
		const activeSocketRef: { current: WebSocket | null } = { current: null };
		let rejectWs401 = false;

		const boardRev1 = {
			repoPath: "/owner/proj",
			statePath: "/owner/state",
			git: { currentBranch: "main", defaultBranch: "main", branches: [] },
			revision: 1,
			board: { columns: [{ id: "in_progress", title: "In Progress", cards: [] }] },
			sessions: {},
		};
		const boardRev2 = {
			...boardRev1,
			revision: 2,
		};

		const server = createServer((request, response) => {
			const path = new URL(request.url ?? "/", "http://localhost").pathname.replace("/api/trpc/", "");
			if (path === "projects.list") {
				releaseSlowCatalogHttpRef.current = () =>
					trpcResult(response, {
						currentProjectId: null,
						projects: [
							{
								id: "proj",
								path: "/owner/proj",
								name: "proj",
								taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							},
						],
					});
				return;
			}
			if (path === "peerInstanceAccess.handshakeWithOwningInstance") {
				return trpcResult(response, {
					owningPersistentKanbanInstanceId: "aaaaaaaaaaaa",
					owningDisplayName: "owner",
					owningPeerProtocolVersion: 1,
					owningKanbanRuntimeCodeVersion: "0.0.0",
					grantId: "grant-aaaaaaaaaaaa",
					grantedPermissionLevel: "read",
					acceptsNewTasksFromPeerInstances: false,
					releasesTasksToPeerInstances: false,
				});
			}
			if (path === "workspace.getState") {
				releaseSlowBoardHttpRef.current = () => trpcResult(response, boardRev1);
				return;
			}
			response.writeHead(404).end();
		});
		server.on("upgrade", (request, socket, head) => {
			if (rejectWs401) {
				socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
				return;
			}
			wss.handleUpgrade(request, socket, head, (ws) => {
				activeSocketRef.current = ws;
				ws.send(
					JSON.stringify({
						type: "peer_stream_hello",
						runtimeGenerationId: "gen-1",
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
				ws.send(
					JSON.stringify({
						type: "peer_projects_updated",
						projects: [
							{
								id: "proj",
								path: "/owner/proj",
								name: "proj",
								taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							},
						],
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
				ws.on("message", (raw) => {
					const msg = JSON.parse(String(raw)) as { type: string; workspaceIds?: string[] };
					if (msg.type === "subscribe_workspaces" && msg.workspaceIds?.includes("proj")) {
						ws.send(
							JSON.stringify({
								type: "peer_workspace_snapshot",
								workspaceId: "proj",
								sequenceNumber: 1,
								workspaceState: boardRev2,
							}),
						);
					}
				});
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await pair("aaaaaaaaaaaa", "owner", url);

		const source = createPeerKanbanInstanceRuntimeStateSource({
			timing: { streamDisconnectGraceMs: 120 },
		});
		try {
			// 先发起挂起的 HTTP 目录读取与 HTTP 看板读取（返回 rev 1）。
			const slowCatalogRead = source.refreshProjectCatalogs();
			const slowBoardRead = source.readWorkspaceState("aaaaaaaaaaaa~proj");
			await vi.waitFor(() => {
				expect(releaseSlowCatalogHttpRef.current).not.toBeNull();
				expect(releaseSlowBoardHttpRef.current).not.toBeNull();
			});

			// 在 HTTP 尚未返回期间激活状态流并推送 rev 2。
			source.setWatchedPeerWorkspaceIds?.(new Set(["aaaaaaaaaaaa~proj"]));
			source.setActiveStreamConsumption?.(true);
			await vi.waitFor(() => {
				expect(source.isWorkspaceSyncedByPeerStateStream?.("aaaaaaaaaaaa~proj")).toBe(true);
			});

			// 释放旧 HTTP rev 1 响应：返回值不得倒退到 rev 1。
			releaseSlowBoardHttpRef.current?.();
			const boardResult = await slowBoardRead;
			expect(boardResult.revision).toBe(2);

			// 再发一次挂起的 HTTP 看板读取（在撤权前发起、撤权后返回）：必须抛出 access_denied 且不得把目录退回 unreachable。
			const resetSlowBoardRelease = () => {
				releaseSlowBoardHttpRef.current = null;
			};
			resetSlowBoardRelease();
			const slowBoardReadBeforeRevoke = source.readWorkspaceState("aaaaaaaaaaaa~proj-2");
			await vi.waitFor(() => {
				expect(releaseSlowBoardHttpRef.current).not.toBeNull();
			});

			// 触发 WS 401 撤权。
			rejectWs401 = true;
			activeSocketRef.current?.close(1008, "grant_revoked");
			await vi.waitFor(
				() => {
					expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe(
						"access_denied",
					);
				},
				{ timeout: 4_000 },
			);

			// 释放撤权前发出的 HTTP 看板读取：应按 access_denied 拒绝且目录仍保持 access_denied。
			releaseSlowBoardHttpRef.current?.();
			await expect(slowBoardReadBeforeRevoke).rejects.toMatchObject({
				unavailableReason: "owning_peer_kanban_instance_access_denied",
			});
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe(
				"access_denied",
			);

			// 释放撤权前已发出的旧 HTTP 目录成功响应：不得将 access_denied 改回 reachable。
			releaseSlowCatalogHttpRef.current?.();
			await slowCatalogRead;
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe(
				"access_denied",
			);
		} finally {
			source.close?.();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
		}
	}, 30_000);

	it("状态流断连宽限期到期保留已知权限档位，forceRecheckPeer 保持心跳，404 自动回退 HTTP 且 426 在升级后恢复", async () => {
		const home = createTempDir("kanban-peer-state-stream-lifecycle-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const wss = new WebSocketServer({ noServer: true });
		let upgradeMode: "accept" | "404" | "426" | "drop" = "accept";
		let pingReceivedCount = 0;
		const activeSocketRef: { current: WebSocket | null } = { current: null };

		const server = createServer((request, response) => {
			const path = new URL(request.url ?? "/", "http://localhost").pathname.replace("/api/trpc/", "");
			if (path === "projects.list") {
				return trpcResult(response, {
					currentProjectId: null,
					projects: [
						{
							id: "proj",
							path: "/owner/proj",
							name: "proj",
							taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
							availability: { status: "available" },
						},
					],
				});
			}
			if (path === "peerInstanceAccess.handshakeWithOwningInstance") {
				return trpcResult(response, {
					owningPersistentKanbanInstanceId: "aaaaaaaaaaaa",
					owningDisplayName: "owner",
					owningPeerProtocolVersion: 1,
					owningKanbanRuntimeCodeVersion: "0.0.0",
					grantId: "grant-aaaaaaaaaaaa",
					grantedPermissionLevel: "read",
					acceptsNewTasksFromPeerInstances: false,
					releasesTasksToPeerInstances: false,
				});
			}
			response.writeHead(404).end();
		});
		server.on("upgrade", (request, socket, head) => {
			if (upgradeMode === "404") {
				socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
				return;
			}
			if (upgradeMode === "426") {
				socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
				return;
			}
			if (upgradeMode === "drop") {
				socket.destroy();
				return;
			}
			wss.handleUpgrade(request, socket, head, (ws) => {
				activeSocketRef.current = ws;
				ws.on("ping", () => {
					pingReceivedCount += 1;
				});
				ws.send(
					JSON.stringify({
						type: "peer_stream_hello",
						runtimeGenerationId: "gen-1",
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
				ws.send(
					JSON.stringify({
						type: "peer_projects_updated",
						projects: [
							{
								id: "proj",
								path: "/owner/proj",
								name: "proj",
								taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							},
						],
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await pair("aaaaaaaaaaaa", "owner", url);

		const source = createPeerKanbanInstanceRuntimeStateSource({
			timing: {
				streamDisconnectGraceMs: 80,
				consecutiveTransientFailuresBeforeUnreachable: 1,
			},
		});
		try {
			source.setActiveStreamConsumption?.(true);
			await vi.waitFor(() => {
				expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.grantedPermissionLevel).toBe("read");
			});

			// forceRecheckPeer 在已连接状态下不能停掉 ping 心跳。
			const beforePings = pingReceivedCount;
			await source.forceRecheckPeer?.("aaaaaaaaaaaa");
			expect(activeSocketRef.current?.readyState).toBe(1);
			expect(pingReceivedCount).toBeGreaterThanOrEqual(beforePings);

			// 断流并在宽限期内无法重连：翻为 unreachable，但保留已知的 read 权限档位，不清空为 null。
			upgradeMode = "drop";
			activeSocketRef.current?.terminate();
			await vi.waitFor(
				() => {
					expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe(
						"unreachable",
					);
				},
				{ timeout: 3_000 },
			);
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.grantedPermissionLevel).toBe("read");

			// 模拟旧对端返回 404：通过 HTTP 仍可恢复为 reachable。
			upgradeMode = "404";
			await source.forceRecheckPeer?.("aaaaaaaaaaaa");
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe("reachable");

			// 模拟 426 协议不兼容后对端升级恢复：HTTP 发现兼容后自动重建 WS 状态流。
			upgradeMode = "426";
			await source.forceRecheckPeer?.("aaaaaaaaaaaa");
			await vi.waitFor(() => {
				expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.peerProtocolVersionCompatible).toBe(
					false,
				);
			});
			upgradeMode = "accept";
			await source.refreshProjectCatalogs();
			await vi.waitFor(
				() => {
					expect(
						source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.peerProtocolVersionCompatible,
					).toBe(true);
				},
				{ timeout: 3_000 },
			);
		} finally {
			source.close?.();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
		}
	}, 30_000);

	it("握手回报的默认 Agent 与已安装列表透传到项目摘要，旧对端缺省时保持兼容", async () => {
		const home = createTempDir("kanban-peer-advertised-agents-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const peerBehavior: Parameters<typeof startFakeOwningInstance>[0] = {
			hang: false,
			projectName: "ws-a",
			advertised: {
				grantedPermissionLevel: "operate",
				acceptsNewTasksFromPeerInstances: true,
				defaultAgentId: "claude",
				installedAgentIds: ["claude", "antigravity"],
			},
		};
		const peer = await startFakeOwningInstance(peerBehavior);
		await pair("aaaaaaaaaaaa", "ws-a", peer.url);
		const source = createPeerKanbanInstanceRuntimeStateSource({
			timing: { enablePeerStateStreamWebSocket: false },
		});
		try {
			await source.refreshProjectCatalogs();
			const summary = source.listPeerProjectSummaries()[0];
			expect(summary?.owningPeerKanbanInstance?.defaultAgentId).toBe("claude");
			expect(summary?.owningPeerKanbanInstance?.installedAgentIds).toEqual(["claude", "antigravity"]);

			peerBehavior.advertised = {
				grantedPermissionLevel: "operate",
				acceptsNewTasksFromPeerInstances: true,
			};
			await source.forceRecheckPeer?.("aaaaaaaaaaaa");
			const legacySummary = source.listPeerProjectSummaries()[0];
			expect(legacySummary?.owningPeerKanbanInstance?.defaultAgentId).toBeNull();
			expect(legacySummary?.owningPeerKanbanInstance?.installedAgentIds).toBeUndefined();

			// 较新对端回报未知 Agent ID，或旧配置残留已退役/不可启动 Agent ID（cline / gemini / opencode）时，
			// 均向前兼容降级，不丢弃整份通告授权与权限档位。
			peerBehavior.advertised = {
				grantedPermissionLevel: "operate",
				acceptsNewTasksFromPeerInstances: true,
				defaultAgentId: "future_agent_v99",
				installedAgentIds: ["claude", "future_agent_v99", "cline", "gemini", "opencode", "claude"],
			};
			await source.forceRecheckPeer?.("aaaaaaaaaaaa");
			const futureSummary = source.listPeerProjectSummaries()[0];
			expect(futureSummary?.owningPeerKanbanInstance?.grantedPermissionLevel).toBe("operate");
			expect(futureSummary?.owningPeerKanbanInstance?.acceptsNewTasksFromPeerInstances).toBe(true);
			expect(futureSummary?.owningPeerKanbanInstance?.defaultAgentId).toBeNull();
			expect(futureSummary?.owningPeerKanbanInstance?.installedAgentIds).toEqual(["claude"]);

			for (const nonLaunchableDefault of ["cline", "gemini", "opencode"]) {
				peerBehavior.advertised = {
					grantedPermissionLevel: "operate",
					acceptsNewTasksFromPeerInstances: true,
					defaultAgentId: nonLaunchableDefault,
					installedAgentIds: [],
				};
				await source.forceRecheckPeer?.("aaaaaaaaaaaa");
				const degraded = source.listPeerProjectSummaries()[0];
				expect(degraded?.owningPeerKanbanInstance?.defaultAgentId).toBeNull();
				// 合法的空数组 []（对端确实装了 0 个可启动 Agent）与缺省 undefined（探测失败/旧对端）保持区分。
				expect(degraded?.owningPeerKanbanInstance?.installedAgentIds).toEqual([]);
			}
		} finally {
			source.close?.();
			home.cleanup();
		}
	});

	it("本机对外通告 Agent 设置只读不写盘，命令探测失败返回 undefined（不冒充 []），且入口周期复查能感知外部配置变更", async () => {
		const home = createTempDir("kanban-peer-advertised-readonly-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		vi.stubEnv("PATH", "");
		invalidateLocalKanbanInstanceAdvertisedAgentSettingsCache();
		const configPath = getRuntimeGlobalConfigPath();

		// 1. 全新 HOME 没有 config.json：只读解析不得写盘；空 PATH 返回 [] 而非 undefined。
		const freshAdvertised = await readLocalKanbanInstanceAdvertisedAgentSettings();
		expect(freshAdvertised.installedAgentIds).toEqual([]);
		expect(freshAdvertised.defaultAgentId).toBe("codex");
		await expect(access(configPath)).rejects.toThrow();

		// 2. 自定义 detectInstalledCommands 绕过热缓存且不污染全局缓存；
		// 命令探测抛错且 config.json 未显式配置时，返回 installedAgentIds: undefined 且 defaultAgentId: null（不二次扫描 PATH 或硬编码 codex）。
		const probeErrorAdvertised = await readLocalKanbanInstanceAdvertisedAgentSettings({
			detectInstalledCommands: () => {
				throw new Error("PATH scan failed");
			},
		});
		expect(probeErrorAdvertised).toEqual({
			defaultAgentId: null,
			installedAgentIds: undefined,
		});
		const recoveredAdvertised = await readLocalKanbanInstanceAdvertisedAgentSettings({
			detectInstalledCommands: () => ["claude"],
		});
		expect(recoveredAdvertised).toEqual({
			defaultAgentId: "claude",
			installedAgentIds: ["claude"],
		});
		// 未传入自定义探测器时仍命中第 1 步的热缓存，验证自定义探测器既跳过读缓存也不回写污染全局缓存。
		const stillCachedAdvertised = await readLocalKanbanInstanceAdvertisedAgentSettings();
		expect(stillCachedAdvertised).toEqual(freshAdvertised);

		// 3. 外部直接编辑 config.json 改变 selectedAgentId（不经 runtime.saveConfig）：
		// 即使命令探测失败，显式配置的可启动 selectedAgentId 仍应保留；
		// 缓存失效后，对端入口的周期策略签名复查应触发 onPeerAccessSettingsChanged 推送更新。
		const freeServer = createServer();
		await new Promise<void>((resolve) => freeServer.listen(0, "127.0.0.1", resolve));
		const ingressPort = (freeServer.address() as AddressInfo).port;
		await new Promise<void>((resolve) => freeServer.close(() => resolve()));

		await mkdir(dirname(configPath), { recursive: true });
		await writeFile(configPath, JSON.stringify({ selectedAgentId: "claude" }), "utf8");
		const explicitConfigWithProbeError = await readLocalKanbanInstanceAdvertisedAgentSettings({
			detectInstalledCommands: () => {
				throw new Error("PATH scan failed");
			},
		});
		expect(explicitConfigWithProbeError).toEqual({
			defaultAgentId: "claude",
			installedAgentIds: undefined,
		});
		invalidateLocalKanbanInstanceAdvertisedAgentSettingsCache();
		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port: ingressPort } });

		let settingsChangedCount = 0;
		const openSockets: Socket[] = [];
		const manager = createPeerKanbanInstanceIngressServerManager({
			acceptAuthenticatedPeerStateStreamWebSocketUpgrade: (_request, socket) => {
				socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
			},
			onPeerAccessSettingsChanged: () => {
				settingsChangedCount += 1;
			},
			createTrpcContextForPeerKanbanInstanceAccessor: async () => {
				throw new Error("unexpected tRPC call");
			},
			warn: () => undefined,
			timing: { liveConnectionGrantRecheckIntervalMs: 60_000, listenRetryInitialDelayMs: 50 },
		});
		try {
			await manager.reconcileWithPersistedSettings();
			const { grant, accessToken } = await issuePeerKanbanInstanceAccessGrant({
				accessorDisplayName: "M2",
				permissionLevel: "read",
			});
			await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
				grantId: grant.grantId,
				accessorPersistentKanbanInstanceId: "bbbbbbbbbbbb",
				accessorDisplayName: "M2",
			});
			const socket = connect(ingressPort, "127.0.0.1");
			openSockets.push(socket);
			await new Promise<void>((resolve, reject) => {
				socket.once("error", reject);
				socket.once("connect", () => {
					socket.write(
						[
							`GET ${PEER_KANBAN_INSTANCE_STATE_STREAM_PATH} HTTP/1.1`,
							`Host: 127.0.0.1:${ingressPort}`,
							"Upgrade: websocket",
							"Connection: Upgrade",
							`Authorization: Bearer ${accessToken}`,
							`${PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION_REQUEST_HEADER_NAME}: ${PEER_KANBAN_INSTANCE_ACCESS_PROTOCOL_VERSION}`,
							"\r\n",
						].join("\r\n"),
					);
				});
				let headerBuffer = "";
				const onData = (chunk: Buffer) => {
					headerBuffer += chunk.toString("utf8");
					if (headerBuffer.includes("\r\n\r\n")) {
						socket.off("data", onData);
						expect(headerBuffer).toContain("101");
						resolve();
					}
				};
				socket.on("data", onData);
			});

			const countBeforeExternalEdit = settingsChangedCount;
			await writeFile(configPath, JSON.stringify({ selectedAgentId: "codex" }), "utf8");
			invalidateLocalKanbanInstanceAdvertisedAgentSettingsCache();
			await manager.disconnectLiveConnectionsNoLongerPermittedByTheirGrant();
			expect(settingsChangedCount).toBe(countBeforeExternalEdit + 1);
		} finally {
			for (const socket of openSockets) socket.destroy();
			await manager.close();
			invalidateLocalKanbanInstanceAdvertisedAgentSettingsCache();
			home.cleanup();
		}
	});

	it("readWorkspaceStatePreferringPeerStateStream 优先经已连接暖 WS 取首帧（零 HTTP 命中），不可用直抛且断连平滑回退 HTTP", async () => {
		const home = createTempDir("kanban-peer-stream-first-snapshot-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const wss = new WebSocketServer({ noServer: true });
		let httpWorkspaceGetStateHits = 0;
		let streamModeForProj3: "unavailable" | "drop" = "unavailable";
		const minimalWorkspaceState = (repoPath: string, revision: number) => ({
			repoPath,
			statePath: `${repoPath}/workspace.json`,
			revision,
			git: { currentBranch: "main", defaultBranch: "main", branches: [] },
			board: {
				columns: [
					{ id: "backlog", title: "Backlog", cards: [] },
					{ id: "in_progress", title: "In Progress", cards: [] },
					{ id: "review", title: "Review", cards: [] },
					{ id: "validation", title: "Validation", cards: [] },
					{ id: "trash", title: "Done", cards: [] },
				],
			},
			sessions: {},
		});

		const server = createServer((request, response) => {
			const path = new URL(request.url ?? "/", "http://localhost").pathname.replace("/api/trpc/", "");
			if (path === "projects.list") {
				return trpcResult(response, {
					currentProjectId: null,
					projects: [
						{
							id: "proj-2",
							path: "/owner/proj-2",
							name: "proj-2",
							taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
							availability: { status: "available" },
						},
						{
							id: "proj-3",
							path: "/owner/proj-3",
							name: "proj-3",
							taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
							availability: { status: "available" },
						},
					],
				});
			}
			if (path === "peerInstanceAccess.handshakeWithOwningInstance") {
				return trpcResult(response, {
					owningPersistentKanbanInstanceId: "aaaaaaaaaaaa",
					owningDisplayName: "owner",
					owningPeerProtocolVersion: 1,
					owningKanbanRuntimeCodeVersion: "0.0.0",
					grantId: "grant-aaaaaaaaaaaa",
					grantedPermissionLevel: "read",
					acceptsNewTasksFromPeerInstances: false,
					releasesTasksToPeerInstances: false,
				});
			}
			if (path === "workspace.getState") {
				httpWorkspaceGetStateHits += 1;
				return trpcResult(response, minimalWorkspaceState("/owner/http-fallback", 42));
			}
			response.writeHead(404).end();
		});
		server.on("upgrade", (request, socket, head) => {
			wss.handleUpgrade(request, socket, head, (ws) => {
				ws.on("message", (raw) => {
					const message = JSON.parse(String(raw)) as {
						type: string;
						workspaceIds?: string[];
						workspaceId?: string;
					};
					const requestedIds =
						message.type === "subscribe_workspaces"
							? (message.workspaceIds ?? [])
							: message.type === "request_workspace_snapshot" && message.workspaceId
								? [message.workspaceId]
								: [];
					for (const workspaceId of requestedIds) {
						if (workspaceId === "proj-2") {
							ws.send(
								JSON.stringify({
									type: "peer_workspace_snapshot",
									workspaceId: "proj-2",
									sequenceNumber: 1,
									workspaceState: minimalWorkspaceState("/owner/proj-2", 7),
								}),
							);
						} else if (workspaceId === "proj-3") {
							if (streamModeForProj3 === "unavailable") {
								ws.send(
									JSON.stringify({
										type: "peer_workspace_unavailable",
										workspaceId: "proj-3",
										reason: "project_path_missing",
										message: "项目目录不存在",
									}),
								);
							} else {
								ws.close(1011, "drop_for_http_fallback");
							}
						}
					}
				});
				ws.send(
					JSON.stringify({
						type: "peer_stream_hello",
						runtimeGenerationId: "gen-stream-first",
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
				ws.send(
					JSON.stringify({
						type: "peer_projects_updated",
						projects: [
							{
								id: "proj-2",
								path: "/owner/proj-2",
								name: "proj-2",
								taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							},
							{
								id: "proj-3",
								path: "/owner/proj-3",
								name: "proj-3",
								taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							},
						],
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await pair("aaaaaaaaaaaa", "owner", url);

		const source = createPeerKanbanInstanceRuntimeStateSource();
		try {
			source.setActiveStreamConsumption?.(true);
			await vi.waitFor(() => {
				expect(source.listPeerProjectSummaries()).toHaveLength(2);
			});

			// 1. 暖 WS 直接订阅并拿回 proj-2 快照：零 HTTP 命中。
			const streamState = await source.readWorkspaceStatePreferringPeerStateStream?.("aaaaaaaaaaaa~proj-2", {
				streamWaitTimeoutMs: 2_000,
			});
			expect(streamState?.revision).toBe(7);
			expect(httpWorkspaceGetStateHits).toBe(0);

			// 2. 对端经暖 WS 报告 proj-3 路径缺失：直接抛不可用错误，不再徒劳打 HTTP。
			await expect(
				source.readWorkspaceStatePreferringPeerStateStream?.("aaaaaaaaaaaa~proj-3", {
					streamWaitTimeoutMs: 2_000,
				}),
			).rejects.toMatchObject({ unavailableReason: "project_path_missing" });
			expect(httpWorkspaceGetStateHits).toBe(0);

			// 3. 暖 WS 等待快照期间断连：立即无缝回退 HTTP 拿到看板。
			streamModeForProj3 = "drop";
			const fallbackState = await source.readWorkspaceStatePreferringPeerStateStream?.("aaaaaaaaaaaa~proj-3", {
				streamWaitTimeoutMs: 2_000,
			});
			expect(fallbackState?.revision).toBe(42);
			expect(httpWorkspaceGetStateHits).toBe(1);
		} finally {
			source.close?.();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
			home.cleanup();
		}
	});

	it("活跃 state_stream_ws 在线时单次 HTTP readWorkspaceState 超时不额外发冷握手也不把整机误判为 unreachable", async () => {
		const home = createTempDir("kanban-peer-stream-alive-timeout-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const wss = new WebSocketServer({ noServer: true });
		let handshakeHits = 0;

		const server = createServer((request, response) => {
			const path = new URL(request.url ?? "/", "http://localhost").pathname.replace("/api/trpc/", "");
			if (path === "peerInstanceAccess.handshakeWithOwningInstance") {
				handshakeHits += 1;
				return trpcResult(response, {
					owningPersistentKanbanInstanceId: "aaaaaaaaaaaa",
					owningDisplayName: "owner",
					owningPeerProtocolVersion: 1,
					owningKanbanRuntimeCodeVersion: "0.0.0",
					grantId: "grant-aaaaaaaaaaaa",
					grantedPermissionLevel: "read",
					acceptsNewTasksFromPeerInstances: false,
					releasesTasksToPeerInstances: false,
				});
			}
			if (path === "workspace.getState") {
				// 故意挂起让单次大读超时，触发存活复核路径。
				return;
			}
			response.writeHead(404).end();
		});
		server.on("upgrade", (request, socket, head) => {
			wss.handleUpgrade(request, socket, head, (ws) => {
				ws.send(
					JSON.stringify({
						type: "peer_stream_hello",
						runtimeGenerationId: "gen-alive",
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
				ws.send(
					JSON.stringify({
						type: "peer_projects_updated",
						projects: [
							{
								id: "proj",
								path: "/owner/proj",
								name: "proj",
								taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							},
						],
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await pair("aaaaaaaaaaaa", "owner", url);

		const source = createPeerKanbanInstanceRuntimeStateSource({
			timing: {
				workspaceStateReadTimeoutMs: 60,
				consecutiveTransientFailuresBeforeUnreachable: 1,
			},
		});
		try {
			source.setActiveStreamConsumption?.(true);
			await vi.waitFor(() => {
				expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.activeStateTransport).toBe(
					"state_stream_ws",
				);
			});

			await expect(source.readWorkspaceState("aaaaaaaaaaaa~proj")).rejects.toMatchObject({
				unavailableReason: "owning_peer_kanban_instance_unreachable",
			});
			expect(handshakeHits).toBe(0);
			expect(source.listPeerProjectSummaries()[0]?.owningPeerKanbanInstance?.reachabilityStatus).toBe("reachable");
		} finally {
			source.close?.();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
			home.cleanup();
		}
	});

	it("F8/F2：先 watch 再按需拉流不重复发 request_workspace_snapshot，且配置代次变更后旧端点迟到响应被拒绝", async () => {
		const home = createTempDir("kanban-peer-stream-dedup-and-stale-config-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const wss = new WebSocketServer({ noServer: true });
		let subscribeHitsForProj2 = 0;
		let explicitSnapshotRequestHitsForProj2 = 0;
		let releaseWsSnapshotForProj2!: () => void;
		let releaseSlowHttpState!: () => void;
		const minimalBoard = (repoPath: string, revision: number) => ({
			repoPath,
			statePath: `${repoPath}/workspace.json`,
			revision,
			git: { currentBranch: "main", defaultBranch: "main", branches: [] },
			board: {
				columns: [
					{ id: "backlog", title: "Backlog", cards: [] },
					{ id: "in_progress", title: "In Progress", cards: [] },
					{ id: "review", title: "Review", cards: [] },
					{ id: "validation", title: "Validation", cards: [] },
					{ id: "trash", title: "Done", cards: [] },
				],
			},
			sessions: {},
		});

		const server = createServer((request, response) => {
			const path = new URL(request.url ?? "/", "http://localhost").pathname.replace("/api/trpc/", "");
			if (path === "workspace.getState") {
				releaseSlowHttpState = () => trpcResult(response, minimalBoard("/owner/stale", 99));
				return;
			}
			response.writeHead(404).end();
		});
		server.on("upgrade", (request, socket, head) => {
			wss.handleUpgrade(request, socket, head, (ws) => {
				ws.on("message", (raw) => {
					const message = JSON.parse(String(raw)) as {
						type: string;
						workspaceIds?: string[];
						workspaceId?: string;
					};
					if (message.type === "subscribe_workspaces" && message.workspaceIds?.includes("proj-2")) {
						subscribeHitsForProj2 += 1;
						releaseWsSnapshotForProj2 = () => {
							ws.send(
								JSON.stringify({
									type: "peer_workspace_snapshot",
									workspaceId: "proj-2",
									sequenceNumber: 1,
									workspaceState: minimalBoard("/owner/proj-2", 5),
								}),
							);
						};
					} else if (message.type === "request_workspace_snapshot" && message.workspaceId === "proj-2") {
						explicitSnapshotRequestHitsForProj2 += 1;
					}
				});
				ws.send(
					JSON.stringify({
						type: "peer_stream_hello",
						runtimeGenerationId: "gen-dedup",
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
				ws.send(
					JSON.stringify({
						type: "peer_projects_updated",
						projects: [
							{
								id: "proj-2",
								path: "/owner/proj-2",
								name: "proj-2",
								taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
								availability: { status: "available" },
							},
						],
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await pair("aaaaaaaaaaaa", "owner", url);

		const source = createPeerKanbanInstanceRuntimeStateSource();
		try {
			source.setActiveStreamConsumption?.(true);
			await vi.waitFor(() => {
				expect(source.listPeerProjectSummaries()).toHaveLength(1);
			});

			// F8：先 setWatchedPeerWorkspaceIds 订阅 proj-2（发 subscribe_workspaces），紧接着按需拉流：
			// 因为首份快照已在途，不得再补发重复的 request_workspace_snapshot。
			source.setWatchedPeerWorkspaceIds?.(new Set(["aaaaaaaaaaaa~proj-2"]));
			const pendingStreamRead = source.readWorkspaceStatePreferringPeerStateStream?.("aaaaaaaaaaaa~proj-2", {
				streamWaitTimeoutMs: 2_000,
			});
			await vi.waitFor(() => {
				expect(subscribeHitsForProj2).toBe(1);
			});
			expect(explicitSnapshotRequestHitsForProj2).toBe(0);
			releaseWsSnapshotForProj2();
			const state = await pendingStreamRead;
			expect(state?.revision).toBe(5);
			expect(explicitSnapshotRequestHitsForProj2).toBe(0);

			// F2：在途 HTTP readWorkspaceState 期间配置代次变更，迟到成功响应必须作废（抛不可用错而非返回旧看板）。
			const slowHttpRead = source.readWorkspaceState("aaaaaaaaaaaa~proj-stale");
			await vi.waitFor(() => {
				expect(releaseSlowHttpState).toBeTypeOf("function");
			});
			bumpPeerKanbanInstanceConfigurationGeneration("aaaaaaaaaaaa");
			releaseSlowHttpState();
			await expect(slowHttpRead).rejects.toBeInstanceOf(PeerKanbanInstanceWorkspaceStateUnavailableError);
		} finally {
			source.close?.();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
			home.cleanup();
		}
	});

	it("R4/R6：仅收到 WS 握手但尚未收到目录时仍视为目录待定；首份 WS 快照超时后后续重试可主动补发 request_workspace_snapshot", async () => {
		const home = createTempDir("kanban-peer-r4-r6-");
		vi.stubEnv("HOME", home.path);
		vi.stubEnv("USERPROFILE", home.path);
		const wss = new WebSocketServer({ noServer: true });
		let failInitialHttpCatalog = true;
		let sendPeerProjectsUpdated!: () => void;
		let explicitSnapshotRequestCount = 0;
		const minimalBoard = (repoPath: string, revision: number) => ({
			repoPath,
			statePath: `${repoPath}/workspace.json`,
			revision,
			git: { currentBranch: "main", defaultBranch: "main", branches: [] },
			board: {
				columns: [
					{ id: "backlog", title: "Backlog", cards: [] },
					{ id: "in_progress", title: "In Progress", cards: [] },
					{ id: "review", title: "Review", cards: [] },
					{ id: "validation", title: "Validation", cards: [] },
					{ id: "trash", title: "Done", cards: [] },
				],
			},
			sessions: {},
		});

		const server = createServer((request, response) => {
			const path = new URL(request.url ?? "/", "http://localhost").pathname.replace("/api/trpc/", "");
			if (path === "projects.list" && failInitialHttpCatalog) {
				response.writeHead(503).end();
				return;
			}
			if (path === "workspace.getState") {
				response.writeHead(503).end();
				return;
			}
			response.writeHead(404).end();
		});
		server.on("upgrade", (request, socket, head) => {
			wss.handleUpgrade(request, socket, head, (ws) => {
				ws.on("message", (raw) => {
					const message = JSON.parse(String(raw)) as { type: string; workspaceId?: string };
					// 故意忽略首次 subscribe_workspaces 制造首份快照丢失超时，仅在显式 request_workspace_snapshot 时返回快照。
					if (message.type === "request_workspace_snapshot" && message.workspaceId === "proj-r6") {
						explicitSnapshotRequestCount += 1;
						ws.send(
							JSON.stringify({
								type: "peer_workspace_snapshot",
								workspaceId: "proj-r6",
								sequenceNumber: 1,
								workspaceState: minimalBoard("/owner/proj-r6", 3),
							}),
						);
					}
				});
				ws.send(
					JSON.stringify({
						type: "peer_stream_hello",
						runtimeGenerationId: "gen-r4-r6",
						owningInstanceAdvertisedAccess: {
							grantedPermissionLevel: "read",
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							peerProtocolVersionCompatible: true,
						},
					}),
				);
				sendPeerProjectsUpdated = () => {
					ws.send(
						JSON.stringify({
							type: "peer_projects_updated",
							projects: [
								{
									id: "proj-r6",
									path: "/owner/proj-r6",
									name: "proj-r6",
									taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
									availability: { status: "available" },
								},
							],
							owningInstanceAdvertisedAccess: {
								grantedPermissionLevel: "read",
								acceptsNewTasksFromPeerInstances: false,
								releasesTasksToPeerInstances: false,
								peerProtocolVersionCompatible: true,
							},
						}),
					);
				};
			});
		});
		servers.push(server);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await pair("aaaaaaaaaaaa", "owner", url);

		const source = createPeerKanbanInstanceRuntimeStateSource({
			timing: { consecutiveTransientFailuresBeforeUnreachable: 1 },
		});
		try {
			// R4：首次 HTTP 目录读取失败，写入 lastSuccessfulReadAtEpochMs=null 的空记录。
			await source.refreshProjectCatalogs();
			expect(source.isPeerProjectDirectoryPending?.("aaaaaaaaaaaa~proj-r6")).toBe(true);

			// 激活 WS：仅收到 peer_stream_hello（未收到 peer_projects_updated）时仍必须判定目录待定！
			source.setActiveStreamConsumption?.(true);
			await vi.waitFor(() => {
				expect(sendPeerProjectsUpdated).toBeTypeOf("function");
			});
			expect(source.isPeerProjectDirectoryPending?.("aaaaaaaaaaaa~proj-r6")).toBe(true);

			// 真正收到 peer_projects_updated 后，目录不再待定。
			failInitialHttpCatalog = false;
			sendPeerProjectsUpdated();
			await vi.waitFor(() => {
				expect(source.isPeerProjectDirectoryPending?.("aaaaaaaaaaaa~proj-r6")).toBe(false);
			});

			// R6：先持续订阅 proj-r6（subscribe_workspaces 首份快照无回执），第一次按需拉流超时（回退 HTTP 503 失败），
			// 超时应清除在途去重标记，因此第二次按需拉流必须主动补发 request_workspace_snapshot 并成功返回！
			source.setWatchedPeerWorkspaceIds?.(new Set(["aaaaaaaaaaaa~proj-r6"]));
			await expect(
				source.readWorkspaceStatePreferringPeerStateStream?.("aaaaaaaaaaaa~proj-r6", {
					streamWaitTimeoutMs: 40,
				}),
			).rejects.toBeInstanceOf(PeerKanbanInstanceWorkspaceStateUnavailableError);
			expect(explicitSnapshotRequestCount).toBe(0);

			const retriedState = await source.readWorkspaceStatePreferringPeerStateStream?.("aaaaaaaaaaaa~proj-r6", {
				streamWaitTimeoutMs: 1_000,
			});
			expect(explicitSnapshotRequestCount).toBe(1);
			expect(retriedState?.revision).toBe(3);
		} finally {
			source.close?.();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
			home.cleanup();
		}
	});
});
