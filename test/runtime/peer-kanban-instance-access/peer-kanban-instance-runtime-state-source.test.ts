import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { upsertPairedPeerKanbanInstance } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import type { PeerKanbanInstanceLastReadWorkspaceBoardStore } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";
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

async function startFakeOwningInstance(behavior: { hang: boolean; projectName: string; revoked?: boolean }) {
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
});
