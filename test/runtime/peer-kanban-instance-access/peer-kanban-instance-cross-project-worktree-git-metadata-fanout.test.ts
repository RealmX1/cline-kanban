import { TRPCClientError } from "@trpc/client";
import { describe, expect, it, vi } from "vitest";
import type { RuntimeCrossProjectTaskWorktreeGitMetadata } from "../../../src/core/api-contract";
import type { PairedPeerKanbanInstanceRecordWithAccessToken } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-cross-project-worktree-git-metadata-fanout";
import {
	PeerKanbanInstanceIngressAccessTokenRejectedError,
	PeerKanbanInstanceIngressRejectedRequestError,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";

const PEER_A = "aaaaaaaaaaaa";
const PEER_B = "bbbbbbbbbbbb";

function makePairedPeer(peerId: string, port: number): PairedPeerKanbanInstanceRecordWithAccessToken {
	return {
		persistentKanbanInstanceId: peerId,
		displayName: `Peer-${peerId.slice(0, 4)}`,
		ingressBaseUrl: `http://127.0.0.1:${port}`,
		ingressEndpoints: [
			{
				id: `ep-${peerId}`,
				label: "Direct",
				baseUrl: `http://127.0.0.1:${port}`,
				kind: "direct_network",
			},
		],
		grantId: `grant-${peerId}`,
		accessToken: `token-${peerId}`,
		addedAtEpochMs: 1_000,
		tlsCertificateSha256Fingerprint: null,
	};
}

function makeAvailableMetadata(
	workspaceId: string,
	taskId: string,
	changedFiles = 2,
): RuntimeCrossProjectTaskWorktreeGitMetadata {
	return {
		workspaceId,
		taskId,
		availability: "available",
		taskIncarnationCreatedAtEpochMs: 10_000,
		taskWorkspaceMetadata: {
			taskId,
			path: `/remote/${workspaceId}/.worktrees/${taskId}`,
			exists: true,
			baseRef: "main",
			baseCommit: null,
			branch: `task/${taskId}`,
			isDetached: false,
			headCommit: "abc1234",
			changedFiles,
			additions: 15,
			deletions: 3,
			commitsAheadOfBaseRef: 1,
			commitsBehindBaseRef: 0,
			stateVersion: 1,
			workspaceGitStatus: {
				baseRef: "main",
				commitsAheadOfBaseRef: 1,
				commitsBehindBaseRef: 0,
				taskCommitsIntegratedIntoBaseRef: 0,
				taskCommitIntegrationTrackingStatus: "complete",
				observationSource: "live_worktree",
				observedAt: 10_000,
			},
		},
	};
}

describe("peer-kanban-instance-cross-project-worktree-git-metadata-fanout", () => {
	it("将混批拆分为本机与多对端并行查询，完成双向 workspaceId 改写，并拦截非法限定 ID", async () => {
		const readLocalMetadata = vi.fn(async (request) =>
			request.tasks.map(({ workspaceId, taskId }: { workspaceId: string; taskId: string }) =>
				makeAvailableMetadata(workspaceId, taskId, 1),
			),
		);
		const peerRequests: Array<{ peerId: string; tasks: Array<{ workspaceId: string; taskId: string }> }> = [];
		const fanout = createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout({
			readLocalMetadata,
			findPairedPeer: async (peerId) => {
				if (peerId === PEER_A) return makePairedPeer(PEER_A, 4101);
				if (peerId === PEER_B) return makePairedPeer(PEER_B, 4102);
				return null;
			},
			getConfigurationGeneration: () => 1,
			readPeerMetadata: async (endpoint, request) => {
				peerRequests.push({ peerId: endpoint.persistentKanbanInstanceId ?? "", tasks: request.tasks });
				return {
					tasks: request.tasks.map(({ workspaceId, taskId }) =>
						makeAvailableMetadata(workspaceId, taskId, endpoint.persistentKanbanInstanceId === PEER_A ? 4 : 7),
					),
				};
			},
		});

		const results = await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [
				{ workspaceId: "local-repo", taskId: "l1" },
				{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" },
				{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }, // 重复项应去重
				{ workspaceId: `${PEER_B}~repo-b`, taskId: "b1" },
				{ workspaceId: "BAD~INVALID", taskId: "bad1" },
			],
		});

		// 非法限定 ID 与远端 ID 绝不传给本机 cache。
		expect(readLocalMetadata).toHaveBeenCalledTimes(1);
		expect(readLocalMetadata).toHaveBeenCalledWith({
			tasks: [{ workspaceId: "local-repo", taskId: "l1" }],
		});
		// 发给对端的请求使用裸 workspaceId。
		expect(peerRequests).toEqual(
			expect.arrayContaining([
				{ peerId: PEER_A, tasks: [{ workspaceId: "repo-a", taskId: "a1" }] },
				{ peerId: PEER_B, tasks: [{ workspaceId: "repo-b", taskId: "b1" }] },
			]),
		);
		// 返回结果中远端 workspaceId 已重新限定化，非法 ID 返回 project_not_registered。
		expect(results).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ workspaceId: "local-repo", taskId: "l1", availability: "available" }),
				expect.objectContaining({
					workspaceId: `${PEER_A}~repo-a`,
					taskId: "a1",
					availability: "available",
					taskWorkspaceMetadata: expect.objectContaining({ changedFiles: 4 }),
				}),
				expect.objectContaining({
					workspaceId: `${PEER_B}~repo-b`,
					taskId: "b1",
					availability: "available",
					taskWorkspaceMetadata: expect.objectContaining({ changedFiles: 7 }),
				}),
				{
					workspaceId: "BAD~INVALID",
					taskId: "bad1",
					availability: "unavailable",
					unavailableReason: "project_not_registered",
				},
			]),
		);
	});

	it("单对端超时或报错仅降级该对端，不拖垮本机及其他在线对端", async () => {
		const fanout = createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout({
			readLocalMetadata: async (request) =>
				request.tasks.map(({ workspaceId, taskId }) => makeAvailableMetadata(workspaceId, taskId, 2)),
			findPairedPeer: async (peerId) =>
				peerId === PEER_A ? makePairedPeer(PEER_A, 4101) : makePairedPeer(PEER_B, 4102),
			getConfigurationGeneration: () => 1,
			readPeerMetadata: async (endpoint, request) => {
				if (endpoint.persistentKanbanInstanceId === PEER_B) {
					throw new Error("ETIMEDOUT");
				}
				return {
					tasks: request.tasks.map(({ workspaceId, taskId }) => makeAvailableMetadata(workspaceId, taskId, 3)),
				};
			},
		});

		const results = await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [
				{ workspaceId: "local-repo", taskId: "l1" },
				{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" },
				{ workspaceId: `${PEER_B}~repo-b`, taskId: "b1" },
			],
		});

		expect(results).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ workspaceId: "local-repo", taskId: "l1", availability: "available" }),
				expect.objectContaining({ workspaceId: `${PEER_A}~repo-a`, taskId: "a1", availability: "available" }),
				{
					workspaceId: `${PEER_B}~repo-b`,
					taskId: "b1",
					availability: "unavailable",
					unavailableReason: "git_metadata_probe_failed",
				},
			]),
		);
	});

	it("老版对端返回 403/NOT_FOUND 时进入内存冷却避免每 5s 重打，配置代次变更或离线重连后立即失效重探", async () => {
		let nowMs = 1_000_000;
		let configGeneration = 1;
		let peerKnownUnavailable = false;
		let shouldFailWithForbidden = true;
		const readPeerMetadata = vi.fn(async (_endpoint, request) => {
			if (shouldFailWithForbidden) {
				throw new TRPCClientError("FORBIDDEN", {
					result: { error: { code: -32003, message: "forbidden", data: { code: "FORBIDDEN" } } },
				});
			}
			return {
				tasks: request.tasks.map(({ workspaceId, taskId }: { workspaceId: string; taskId: string }) =>
					makeAvailableMetadata(workspaceId, taskId, 5),
				),
			};
		});

		const fanout = createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout({
			readLocalMetadata: async () => [],
			findPairedPeer: async () => makePairedPeer(PEER_A, 4101),
			getConfigurationGeneration: () => configGeneration,
			isPeerKnownUnavailable: () => peerKnownUnavailable,
			readPeerMetadata,
			now: () => nowMs,
			unsupportedCooldownMs: 60_000,
		});

		// 第 1 次命中老版 403，进入冷却。
		const first = await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(first[0]).toMatchObject({ availability: "unavailable", unavailableReason: "git_metadata_probe_failed" });
		expect(readPeerMetadata).toHaveBeenCalledTimes(1);

		// 冷却期内第 2 次不发网络请求。
		nowMs += 5_000;
		await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(readPeerMetadata).toHaveBeenCalledTimes(1);

		// 配置代次变化后立即失效冷却并重探成功。
		shouldFailWithForbidden = false;
		configGeneration = 2;
		const afterConfigBump = await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(readPeerMetadata).toHaveBeenCalledTimes(2);
		expect(afterConfigBump[0]).toMatchObject({ availability: "available" });

		// HTTP 404 入口拒绝也触发冷却，对端离线后再上线（isPeerKnownUnavailable true -> false）自动清冷却。
		readPeerMetadata.mockRejectedValueOnce(new PeerKanbanInstanceIngressRejectedRequestError(404, "not found"));
		await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(readPeerMetadata).toHaveBeenCalledTimes(3);

		peerKnownUnavailable = true;
		await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(readPeerMetadata).toHaveBeenCalledTimes(3);

		peerKnownUnavailable = false;
		const afterReconnect = await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(readPeerMetadata).toHaveBeenCalledTimes(4);
		expect(afterReconnect[0]).toMatchObject({ availability: "available" });
	});

	it("401 拒绝不写入老版不支持冷却，并传递带配置代次守卫的 shouldObserveAccessTokenRejection", async () => {
		let configGeneration = 3;
		let capturedGuard: (() => boolean) | undefined;
		const readPeerMetadata = vi.fn(async (endpoint) => {
			capturedGuard = endpoint.shouldObserveAccessTokenRejection;
			throw new PeerKanbanInstanceIngressAccessTokenRejectedError();
		});
		const fanout = createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout({
			readLocalMetadata: async () => [],
			findPairedPeer: async () => makePairedPeer(PEER_A, 4101),
			getConfigurationGeneration: () => configGeneration,
			readPeerMetadata,
		});

		await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(capturedGuard?.()).toBe(true);
		configGeneration = 4;
		expect(capturedGuard?.()).toBe(false);

		// 401 不进入老版不支持冷却，下一次允许继续受守卫保护地请求。
		await fanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(readPeerMetadata).toHaveBeenCalledTimes(2);
	});

	it("RVF 回归：findPairedPeer 期间配置代次递增会立即作废旧读取；单对端读盘/脏数据绝不拖垮本机；cause 包装 404 触发冷却且连接代次递增立刻清冷却", async () => {
		let configGeneration = 1;
		let connectionGeneration = 1;
		const readPeerMetadata = vi.fn(async () => ({ tasks: [] }));
		const staleConfigFanout = createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout({
			readLocalMetadata: async (request) =>
				request.tasks.map(({ workspaceId, taskId }) => makeAvailableMetadata(workspaceId, taskId, 1)),
			findPairedPeer: async () => {
				configGeneration = 2;
				return makePairedPeer(PEER_A, 4101);
			},
			getConfigurationGeneration: () => configGeneration,
			readPeerMetadata,
		});
		const staleResults = await staleConfigFanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(readPeerMetadata).not.toHaveBeenCalled();
		expect(staleResults[0]).toMatchObject({
			availability: "unavailable",
			unavailableReason: "git_metadata_probe_failed",
		});

		// findPairedPeer 抛异常和对端返回非法 schema 条目仅降级该对端，不影响本机及其他条目。
		const resilientFanout = createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout({
			readLocalMetadata: async (request) =>
				request.tasks.map(({ workspaceId, taskId }) => makeAvailableMetadata(workspaceId, taskId, 2)),
			findPairedPeer: async (peerId) => {
				if (peerId === PEER_A) throw new Error("disk read failed");
				return makePairedPeer(PEER_B, 4102);
			},
			getConfigurationGeneration: () => 1,
			readPeerMetadata: async () => ({
				tasks: [
					{
						workspaceId: "repo-b",
						taskId: "b1",
						availability: "unknown_enum_from_future",
					} as unknown as RuntimeCrossProjectTaskWorktreeGitMetadata,
				],
			}),
		});
		const resilientResults = await resilientFanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [
				{ workspaceId: "local-repo", taskId: "l1" },
				{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" },
				{ workspaceId: `${PEER_B}~repo-b`, taskId: "b1" },
			],
		});
		expect(resilientResults).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ workspaceId: "local-repo", taskId: "l1", availability: "available" }),
				expect.objectContaining({ workspaceId: `${PEER_A}~repo-a`, taskId: "a1", availability: "unavailable" }),
				expect.objectContaining({ workspaceId: `${PEER_B}~repo-b`, taskId: "b1", availability: "unavailable" }),
			]),
		);

		// TRPCClientError 把 404 入口拒绝包装在 cause 中时触发冷却，connectionGeneration 递增后立刻重探。
		const wrapped404Read = vi
			.fn()
			.mockRejectedValueOnce(
				new TRPCClientError("wrapped", {
					cause: new PeerKanbanInstanceIngressRejectedRequestError(404, "not found"),
				}),
			)
			.mockResolvedValueOnce({ tasks: [makeAvailableMetadata("repo-a", "a1", 9)] });
		const connGenFanout = createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout({
			readLocalMetadata: async () => [],
			findPairedPeer: async () => makePairedPeer(PEER_A, 4101),
			getConfigurationGeneration: () => 1,
			getPeerConnectionGeneration: () => connectionGeneration,
			readPeerMetadata: wrapped404Read,
			unsupportedCooldownMs: 60_000,
		});
		await connGenFanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		await connGenFanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(wrapped404Read).toHaveBeenCalledTimes(1);

		connectionGeneration = 2;
		const recovered = await connGenFanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" }],
		});
		expect(wrapped404Read).toHaveBeenCalledTimes(2);
		expect(recovered[0]).toMatchObject({ availability: "available" });

		// R2：多对端混批中，快对端 A 返回后、慢对端 B 完成前 A 发生重新配对，最终交付前必须作废 A 的旧数据。
		let peerAConfigGen = 1;
		const mixedBatchFanout = createPeerKanbanInstanceCrossProjectWorktreeGitMetadataFanout({
			readLocalMetadata: async () => [],
			findPairedPeer: async (peerId) =>
				peerId === PEER_A ? makePairedPeer(PEER_A, 4101) : makePairedPeer(PEER_B, 4102),
			getConfigurationGeneration: (peerId) => (peerId === PEER_A ? peerAConfigGen : 1),
			readPeerMetadata: async (endpoint, request) => {
				if (endpoint.persistentKanbanInstanceId === PEER_A) {
					return {
						tasks: request.tasks.map(({ workspaceId, taskId }) => makeAvailableMetadata(workspaceId, taskId, 3)),
					};
				}
				await new Promise((resolve) => setTimeout(resolve, 15));
				peerAConfigGen = 2;
				return {
					tasks: request.tasks.map(({ workspaceId, taskId }) => makeAvailableMetadata(workspaceId, taskId, 4)),
				};
			},
		});
		const mixedResults = await mixedBatchFanout.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries({
			tasks: [
				{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" },
				{ workspaceId: `${PEER_B}~repo-b`, taskId: "b1" },
			],
		});
		expect(mixedResults).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					workspaceId: `${PEER_A}~repo-a`,
					taskId: "a1",
					availability: "unavailable",
					unavailableReason: "git_metadata_probe_failed",
				}),
				expect.objectContaining({ workspaceId: `${PEER_B}~repo-b`, taskId: "b1", availability: "available" }),
			]),
		);
	});
});
