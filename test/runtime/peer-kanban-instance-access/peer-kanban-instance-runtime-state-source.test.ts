import { readdir } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	upsertPairedPeerKanbanInstance,
} from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-json-document-store";
import {
	checkPairedPeerKanbanInstanceRecord,
	performPeerKanbanInstanceIngressHandshakeAsAccessor,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration";
import {
	getPeerKanbanInstanceLastReadWorkspaceBoardStore,
	type PeerKanbanInstanceLastReadWorkspaceBoardStore,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
import {
	readPeerKanbanInstanceProjectCatalog,
	removePeerKanbanInstanceProjectCatalogSnapshot,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-project-catalog";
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
	// 看板读取被拒：tRPC 层按档位拒绝（带 tRPC 错误信封的 403），或入口自己拒绝（正文 `{ error: "<说明>" }`）。
	getStateRejection?: "trpc_forbidden" | "ingress_level_forbidden";
	advertised?: { grantedPermissionLevel: string; acceptsNewTasksFromPeerInstances: boolean };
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
		const hanging = { hang: false, projectName: "hanging" };
		const suspended = await startFakeOwningInstance(hanging);
		await pair("aaaaaaaaaaaa", "healthy", healthy.url);
		await pair("cccccccccccc", "suspended", suspended.url);
		const source = createPeerKanbanInstanceRuntimeStateSource();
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
		const behavior = { hang: false, projectName: "owner", revoked: false };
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

		behavior.revoked = true;
		await expect(source.readWorkspaceState("aaaaaaaaaaaa~proj")).rejects.toMatchObject({
			unavailableReason: "owning_peer_kanban_instance_access_denied",
		});
		expect(removedPeers).toContain("aaaaaaaaaaaa");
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
		const source = createPeerKanbanInstanceRuntimeStateSource();
		await source.refreshProjectCatalogs();
		const owners = Object.fromEntries(
			source.listPeerProjectSummaries().map((project) => [project.id, project.owningPeerKanbanInstance]),
		);
		expect(owners["aaaaaaaaaaaa~proj"]).toMatchObject({
			grantedPermissionLevel: "operate",
			acceptsNewTasksFromPeerInstances: false,
		});
		expect(owners["cccccccccccc~proj"]).toMatchObject({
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
});
