import { TRPCClientError } from "@trpc/client";
import type { TRPCError } from "@trpc/server";
import { describe, expect, it, vi } from "vitest";
import type {
	RuntimeTaskEstimatedCostBatchResponse,
	RuntimeTaskEstimatedCostDetailResponse,
	RuntimeTaskEstimatedCostSessionBreakdown,
	RuntimeTaskEstimatedCostSummary,
	RuntimeTaskEstimatedCostUsage,
} from "../../../src/core/api-contract";
import type { PeerKanbanInstanceAccessorPrincipal } from "../../../src/core/peer-kanban-instance-access-contract";
import {
	decidePeerKanbanInstanceIngressProcedureAccess,
	isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId,
} from "../../../src/core/peer-kanban-instance-ingress-procedure-classification";
import type { PairedPeerKanbanInstanceRecordWithAccessToken } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	PeerKanbanInstanceIngressRejectedRequestError,
	PeerKanbanInstanceProtocolVersionMismatchError,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { createPeerKanbanInstanceTaskEstimatedCostFanout } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-task-estimated-cost-fanout";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";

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

function makeSummary(
	workspaceId: string,
	taskId: string,
	totalEstimatedCostUsd = 3.5,
): RuntimeTaskEstimatedCostSummary {
	return {
		workspaceId,
		taskId,
		taskIncarnationCreatedAtEpochMs: 1_000,
		scope: "direct_managed_sessions",
		pricingSnapshotAsOfDate: "2026-12-16",
		generatedAtEpochMs: 2_000,
		recentWindowMinutes: 60,
		totalEstimatedCostUsd,
		recentWindowEstimatedCostUsd: 0.75,
		totalRequestCount: 10,
		recentWindowRequestCount: 3,
		lastUsageObservedAtEpochMs: 1_900,
		costBoundKind: "exact_catalog_estimate",
		coverage: {
			directManagedSessionCount: 1,
			coveredSessionCount: 1,
			totalTokens: 100_000,
			recentWindowTokens: 20_000,
			unpricedTokens: 0,
			recentWindowUnpricedTokens: 0,
			unpricedModelIds: [],
			unsupportedAgentIds: [],
			missingTranscriptSessionCount: 0,
			unreadableTranscriptSessionCount: 0,
			oversizedLinesSkipped: 0,
			isBackfillPending: false,
		},
	};
}

function makeBatchResponse(
	items: RuntimeTaskEstimatedCostSummary[],
	overrides: Partial<RuntimeTaskEstimatedCostBatchResponse> = {},
): RuntimeTaskEstimatedCostBatchResponse {
	return {
		status: "ready",
		unavailableReason: null,
		generatedAtEpochMs: 2_000,
		recentWindowMinutes: 60,
		pricingSnapshotAsOfDate: "2026-12-16",
		items,
		...overrides,
	};
}

function makeDetailResponse(
	summary: RuntimeTaskEstimatedCostSummary | null,
	overrides: Partial<RuntimeTaskEstimatedCostDetailResponse> = {},
): RuntimeTaskEstimatedCostDetailResponse {
	return {
		status: "ready",
		unavailableReason: null,
		generatedAtEpochMs: 2_000,
		recentWindowMinutes: 60,
		pricingSnapshotAsOfDate: "2026-12-16",
		summary,
		...overrides,
	};
}

describe("peer-kanban-instance-task-estimated-cost-fanout", () => {
	it("将混批拆分为本机与多对端并行查询，完成双向 workspaceId 改写，并过滤非法与越权项目 ID", async () => {
		const readLocalBatch = vi.fn(async (request) =>
			makeBatchResponse((request.workspaceIds ?? []).map((wsId: string) => makeSummary(wsId, "l1", 1.25))),
		);
		const readLocalDetail = vi.fn(async () => makeDetailResponse(null));
		const peerBatchCalls: Array<{ peerId: string; workspaceIds?: string[] }> = [];

		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch,
			readLocalDetail,
			findPairedPeer: async (peerId) => {
				if (peerId === PEER_A) return makePairedPeer(PEER_A, 4101);
				if (peerId === PEER_B) return makePairedPeer(PEER_B, 4102);
				return null;
			},
			getConfigurationGeneration: () => 1,
			readPeerBatch: async (endpoint, request) => {
				const peerId = endpoint.persistentKanbanInstanceId ?? "";
				peerBatchCalls.push({ peerId, workspaceIds: request.workspaceIds });
				if (peerId === PEER_A) {
					return makeBatchResponse([
						makeSummary("repo-a", "a1", 4.5),
						// 模拟异常对端返回未请求的仓库或伪造另一实例前缀，必须被过滤掉。
						makeSummary("other-repo", "a2", 9.9),
						makeSummary(`${PEER_B}~spoofed`, "a3", 8.8),
					]);
				}
				return makeBatchResponse([makeSummary("repo-b", "b1", 6.25)]);
			},
		});

		const response = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: ["local-repo", `${PEER_A}~repo-a`, `${PEER_A}~repo-a`, `${PEER_B}~repo-b`, "BAD~INVALID"],
			recentWindowMinutes: 60,
		});

		expect(response.status).toBe("ready");
		expect(readLocalBatch).toHaveBeenCalledTimes(1);
		expect(readLocalBatch).toHaveBeenCalledWith({ workspaceIds: ["local-repo"], recentWindowMinutes: 60 });
		expect(peerBatchCalls).toEqual(
			expect.arrayContaining([
				{ peerId: PEER_A, workspaceIds: ["repo-a"] },
				{ peerId: PEER_B, workspaceIds: ["repo-b"] },
			]),
		);
		expect(response.items.map((item) => [item.workspaceId, item.taskId, item.totalEstimatedCostUsd])).toEqual([
			["local-repo", "l1", 1.25],
			[`${PEER_A}~repo-a`, "a1", 4.5],
			[`${PEER_B}~repo-b`, "b1", 6.25],
		]);
	});

	it("透传新版对端的子代理小计；旧版对端缺该字段时仍保留整条成本，不补零", async () => {
		const agentSpawnedSubagentUsage: RuntimeTaskEstimatedCostUsage = {
			totalEstimatedCostUsd: 12.37,
			recentWindowEstimatedCostUsd: 0,
			totalTokens: 40_000,
			recentWindowTokens: 0,
			unpricedTokens: 0,
			recentWindowUnpricedTokens: 0,
			totalRequestCount: 6,
			recentWindowRequestCount: 0,
			lastUsageObservedAtEpochMs: 1_500,
			unpricedModelIds: [],
		};
		const sessionBreakdown: RuntimeTaskEstimatedCostSessionBreakdown = {
			...agentSpawnedSubagentUsage,
			conversationSessionId: "a1",
			role: "main",
			agentId: "claude",
			costBoundKind: "exact_catalog_estimate",
		};
		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch: vi.fn(async () => makeBatchResponse([])),
			readLocalDetail: vi.fn(async () => makeDetailResponse(null)),
			findPairedPeer: async (peerId) => makePairedPeer(peerId, peerId === PEER_A ? 4101 : 4102),
			getConfigurationGeneration: () => 1,
			readPeerBatch: async (endpoint) =>
				makeBatchResponse([
					endpoint.persistentKanbanInstanceId === PEER_A
						? { ...makeSummary("repo-a", "a1", 52.87), agentSpawnedSubagentUsage }
						: makeSummary("repo-b", "b1", 6.25),
				]),
			readPeerDetail: async (endpoint) =>
				makeDetailResponse(
					endpoint.persistentKanbanInstanceId === PEER_A
						? {
								...makeSummary("repo-a", "a1", 52.87),
								agentSpawnedSubagentUsage,
								sessions: [{ ...sessionBreakdown, agentSpawnedSubagentUsage }],
							}
						: { ...makeSummary("repo-b", "b1", 6.25), sessions: [sessionBreakdown] },
				),
		});

		const response = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: [`${PEER_A}~repo-a`, `${PEER_B}~repo-b`],
			recentWindowMinutes: 60,
		});

		expect(response.items).toHaveLength(2);
		expect(response.items[0]?.totalEstimatedCostUsd).toBe(52.87);
		expect(response.items[0]?.agentSpawnedSubagentUsage).toEqual(agentSpawnedSubagentUsage);
		expect(response.items[1]?.totalEstimatedCostUsd).toBe(6.25);
		expect(response.items[1]?.agentSpawnedSubagentUsage).toBeUndefined();

		const [newPeerDetail, oldPeerDetail] = await Promise.all(
			[
				{ workspaceId: `${PEER_A}~repo-a`, taskId: "a1" },
				{ workspaceId: `${PEER_B}~repo-b`, taskId: "b1" },
			].map((target) => fanout.getTaskEstimatedCostDetail({ ...target, recentWindowMinutes: 60 })),
		);
		expect(newPeerDetail?.summary?.agentSpawnedSubagentUsage).toEqual(agentSpawnedSubagentUsage);
		expect(newPeerDetail?.summary?.sessions?.[0]?.agentSpawnedSubagentUsage).toEqual(agentSpawnedSubagentUsage);
		expect(oldPeerDetail?.summary?.sessions).toHaveLength(1);
		expect(oldPeerDetail?.summary?.agentSpawnedSubagentUsage).toBeUndefined();
		expect(oldPeerDetail?.summary?.sessions?.[0]?.agentSpawnedSubagentUsage).toBeUndefined();
	});

	it("未传 workspaceIds 时并行汇总本机与全部已配对在线对端，且本机 disabled 时仍返回在线对端估价", async () => {
		const readLocalBatch = vi.fn(async () =>
			makeBatchResponse([], { status: "disabled", unavailableReason: "本机已关闭" }),
		);
		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch,
			readLocalDetail: vi.fn(async () => makeDetailResponse(null)),
			listPairedPeers: async () => [makePairedPeer(PEER_A, 4101), makePairedPeer(PEER_B, 4102)],
			findPairedPeer: async (peerId) => {
				if (peerId === PEER_A) return makePairedPeer(PEER_A, 4101);
				if (peerId === PEER_B) return makePairedPeer(PEER_B, 4102);
				return null;
			},
			isPeerKnownUnavailable: (peerId) => peerId === PEER_B,
			getConfigurationGeneration: () => 1,
			readPeerBatch: async (_endpoint, request) => {
				expect(request.workspaceIds).toBeUndefined();
				return makeBatchResponse([makeSummary("repo-a", "a1", 12)]);
			},
		});

		const response = await fanout.getTaskEstimatedCostBatch({ recentWindowMinutes: 60 });
		expect(response.status).toBe("ready");
		expect(response.localScopeCleared).toBe(true);
		expect(response.preservedUnavailablePeerInstanceIds).toEqual([PEER_B]);
		expect(response.items).toHaveLength(1);
		expect(response.items[0]?.workspaceId).toBe(`${PEER_A}~repo-a`);
		expect(response.items[0]?.totalEstimatedCostUsd).toBe(12);
	});

	it("老版对端返回 403/404/426 时静默降级并冷却，对端重连或升级（connectionGeneration 变化）后立即重探", async () => {
		let currentTimeMs = 10_000;
		let connectionGeneration = 1;
		let peerUpgraded = false;
		const readPeerBatch = vi.fn(async () => {
			if (!peerUpgraded) {
				throw new PeerKanbanInstanceIngressRejectedRequestError(403, "FORBIDDEN");
			}
			return makeBatchResponse([makeSummary("repo-a", "a1", 5)]);
		});

		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch: vi.fn(async () => makeBatchResponse([])),
			readLocalDetail: vi.fn(async () => makeDetailResponse(null)),
			findPairedPeer: async () => makePairedPeer(PEER_A, 4101),
			getConfigurationGeneration: () => 1,
			getPeerConnectionGeneration: () => connectionGeneration,
			readPeerBatch,
			now: () => currentTimeMs,
			unsupportedCooldownMs: 300_000,
		});

		// 第一次探测命中 403：纯远端批次降级为 unavailable（绝非 disabled）并写冷却。
		const first = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: [`${PEER_A}~repo-a`],
			recentWindowMinutes: 60,
		});
		expect(first.status).toBe("unavailable");
		expect(first.unavailableReason).toContain("版本暂不支持");
		expect(readPeerBatch).toHaveBeenCalledTimes(1);

		// 冷却期内再次请求不再发起网络探测。
		currentTimeMs += 60_000;
		const second = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: [`${PEER_A}~repo-a`],
			recentWindowMinutes: 60,
		});
		expect(second.status).toBe("unavailable");
		expect(readPeerBatch).toHaveBeenCalledTimes(1);

		// 对端升级并重连：connectionGeneration 递增后冷却立刻失效并重新拉通。
		peerUpgraded = true;
		connectionGeneration = 2;
		const third = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: [`${PEER_A}~repo-a`],
			recentWindowMinutes: 60,
		});
		expect(third.status).toBe("ready");
		expect(third.items[0]?.workspaceId).toBe(`${PEER_A}~repo-a`);
		expect(readPeerBatch).toHaveBeenCalledTimes(2);
	});

	it("详情查询按限定 ID 派发至所属对端并重写响应，协议不匹配或对端关闭统计时规范降级为 unavailable", async () => {
		const readLocalDetail = vi.fn(async (request) =>
			makeDetailResponse(makeSummary(request.workspaceId, request.taskId, 2)),
		);
		let mode: "ready" | "protocol_mismatch" | "disabled" | "spoofed" = "ready";
		const readPeerDetail = vi.fn(async (_endpoint, request) => {
			if (mode === "protocol_mismatch") {
				throw new PeerKanbanInstanceProtocolVersionMismatchError();
			}
			if (mode === "disabled") {
				return makeDetailResponse(null, { status: "disabled", unavailableReason: "对端关闭" });
			}
			if (mode === "spoofed") {
				return makeDetailResponse(makeSummary("other-ws", request.taskId, 9));
			}
			return makeDetailResponse(makeSummary(request.workspaceId, request.taskId, 11.2));
		});

		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch: vi.fn(async () => makeBatchResponse([])),
			readLocalDetail,
			findPairedPeer: async (peerId) => (peerId === PEER_A ? makePairedPeer(PEER_A, 4101) : null),
			getConfigurationGeneration: () => 1,
			readPeerDetail,
		});

		const localDetail = await fanout.getTaskEstimatedCostDetail({
			workspaceId: "local-ws",
			taskId: "t1",
			recentWindowMinutes: 60,
		});
		expect(localDetail.status).toBe("ready");
		expect(localDetail.summary?.workspaceId).toBe("local-ws");

		const peerDetail = await fanout.getTaskEstimatedCostDetail({
			workspaceId: `${PEER_A}~repo-a`,
			taskId: "a1",
			recentWindowMinutes: 60,
		});
		expect(peerDetail.status).toBe("ready");
		expect(peerDetail.summary?.workspaceId).toBe(`${PEER_A}~repo-a`);
		expect(peerDetail.summary?.totalEstimatedCostUsd).toBe(11.2);
		expect(readPeerDetail).toHaveBeenCalledWith(
			expect.objectContaining({ persistentKanbanInstanceId: PEER_A }),
			expect.objectContaining({ workspaceId: "repo-a", taskId: "a1" }),
		);

		mode = "spoofed";
		const spoofed = await fanout.getTaskEstimatedCostDetail({
			workspaceId: `${PEER_A}~repo-a`,
			taskId: "a1",
			recentWindowMinutes: 60,
		});
		expect(spoofed.status).toBe("unavailable");
		expect(spoofed.summary).toBeNull();

		mode = "disabled";
		const disabled = await fanout.getTaskEstimatedCostDetail({
			workspaceId: `${PEER_A}~repo-a`,
			taskId: "a1",
			recentWindowMinutes: 60,
		});
		expect(disabled.status).toBe("unavailable");
		expect(disabled.unavailableReason).toBe("对端关闭");

		mode = "protocol_mismatch";
		const mismatch = await fanout.getTaskEstimatedCostDetail({
			workspaceId: `${PEER_A}~repo-a`,
			taskId: "a1",
			recentWindowMinutes: 60,
		});
		expect(mismatch.status).toBe("unavailable");
		expect(mismatch.unavailableReason).toContain("版本暂不支持");
	});

	it("对端在请求在途被重新配对（configGeneration 变化）时丢弃旧响应且不触发撤权观察", async () => {
		let configGeneration = 1;
		let capturedShouldObserve: (() => boolean) | undefined;
		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch: vi.fn(async () => makeBatchResponse([])),
			readLocalDetail: vi.fn(async () => makeDetailResponse(null)),
			findPairedPeer: async () => makePairedPeer(PEER_A, 4101),
			getConfigurationGeneration: () => configGeneration,
			readPeerBatch: async (endpoint) => {
				capturedShouldObserve = endpoint.shouldObserveAccessTokenRejection;
				configGeneration = 2;
				return makeBatchResponse([makeSummary("repo-a", "a1", 8)]);
			},
		});

		const response = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: [`${PEER_A}~repo-a`],
			recentWindowMinutes: 60,
		});
		expect(response.status).toBe("unavailable");
		expect(response.items).toEqual([]);
		expect(capturedShouldObserve?.()).toBe(false);
	});

	it("TRPCClientError(NOT_FOUND) 同样触发老版不支持冷却", async () => {
		const readPeerDetail = vi.fn(async () => {
			throw new TRPCClientError("No procedure", {
				result: { error: { message: "No procedure", code: -32004, data: { code: "NOT_FOUND" } } },
			});
		});
		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch: vi.fn(async () => makeBatchResponse([])),
			readLocalDetail: vi.fn(async () => makeDetailResponse(null)),
			findPairedPeer: async () => makePairedPeer(PEER_A, 4101),
			getConfigurationGeneration: () => 1,
			readPeerDetail,
		});

		await fanout.getTaskEstimatedCostDetail({
			workspaceId: `${PEER_A}~repo-a`,
			taskId: "a1",
			recentWindowMinutes: 60,
		});
		await fanout.getTaskEstimatedCostDetail({
			workspaceId: `${PEER_A}~repo-a`,
			taskId: "a1",
			recentWindowMinutes: 60,
		});
		expect(readPeerDetail).toHaveBeenCalledTimes(1);
	});

	it("RVF F1/F5：全项目查询与本机真正并行启动，始终按最新代次读取配对令牌，且本机抛错不拖垮健康对端", async () => {
		let configGeneration = 1;
		let currentToken = "token-v1";
		let releaseLocalBatch!: () => void;
		let peerStartedBeforeLocalResolved = false;
		const observedTokens: string[] = [];

		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch: async () => {
				await new Promise<void>((resolve) => {
					releaseLocalBatch = resolve;
				});
				throw new Error("local sqlite error");
			},
			readLocalDetail: vi.fn(async () => makeDetailResponse(null)),
			listPairedPeers: async () => [{ ...makePairedPeer(PEER_A, 4101), accessToken: "stale-list-token" }],
			findPairedPeer: async () => ({ ...makePairedPeer(PEER_A, 4101), accessToken: currentToken }),
			getConfigurationGeneration: () => configGeneration,
			readPeerBatch: async (endpoint) => {
				peerStartedBeforeLocalResolved = true;
				observedTokens.push(endpoint.accessToken);
				return makeBatchResponse([makeSummary("repo-a", "a1", 9.5)]);
			},
		});

		// 在 listPairedPeers 之前模拟重新配对更新了令牌与代次；扇出器须在捕取代次后再通过 findPairedPeer 读取最新令牌。
		configGeneration = 2;
		currentToken = "token-v2";
		const promise = fanout.getTaskEstimatedCostBatch({ recentWindowMinutes: 60 });
		await vi.waitFor(() => {
			expect(peerStartedBeforeLocalResolved).toBe(true);
		});
		releaseLocalBatch();
		const response = await promise;
		expect(observedTokens).toEqual(["token-v2"]);
		expect(response.status).toBe("ready");
		expect(response.preservedUnavailableLocalScope).toBe(true);
		expect(response.items).toHaveLength(1);
		expect(response.items[0]?.workspaceId).toBe(`${PEER_A}~repo-a`);
	});

	it("RVF F2/F3/F8/F9：部分失败与显式关闭分道提示、连接代次/离线复核拦截旧响应、单对端元数据保真与详情严格校验", async () => {
		let connectionGeneration = 1;
		let peerBUnavailable = false;
		let detailMode: "wrong_window" | "wrong_incarnation" | "connection_changed" | "went_unavailable" = "wrong_window";

		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch: vi.fn(async () => makeBatchResponse([makeSummary("local-ws", "l1", 1)])),
			readLocalDetail: vi.fn(async () => makeDetailResponse(null)),
			findPairedPeer: async (peerId) => {
				if (peerId === PEER_A) return makePairedPeer(PEER_A, 4101);
				if (peerId === PEER_B) return makePairedPeer(PEER_B, 4102);
				return null;
			},
			getConfigurationGeneration: () => 1,
			getPeerConnectionGeneration: () => connectionGeneration,
			isPeerKnownUnavailable: (peerId) => peerId === PEER_B && peerBUnavailable,
			readPeerBatch: async (endpoint) => {
				if (endpoint.persistentKanbanInstanceId === PEER_A) {
					return makeBatchResponse([makeSummary("repo-a", "a1", 7)], {
						pricingSnapshotAsOfDate: "2026-12-10",
						generatedAtEpochMs: 9_876,
					});
				}
				return makeBatchResponse([], { status: "disabled", unavailableReason: "Peer B 关闭统计" });
			},
			readPeerDetail: async () => {
				if (detailMode === "wrong_window") {
					return makeDetailResponse({ ...makeSummary("repo-a", "a1", 5), recentWindowMinutes: 30 });
				}
				if (detailMode === "wrong_incarnation") {
					return makeDetailResponse({ ...makeSummary("repo-a", "a1", 5), taskIncarnationCreatedAtEpochMs: 9_999 });
				}
				if (detailMode === "connection_changed") {
					connectionGeneration = 2;
					return makeDetailResponse(makeSummary("repo-a", "a1", 5));
				}
				peerBUnavailable = true;
				return makeDetailResponse(makeSummary("repo-b", "b1", 5));
			},
		});

		// 混批：Peer A 成功，Peer B 显式 disabled -> clearedPeerInstanceIds 含 PEER_B。
		const mixed = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: ["local-ws", `${PEER_A}~repo-a`, `${PEER_B}~repo-b`],
			recentWindowMinutes: 60,
		});
		expect(mixed.status).toBe("ready");
		expect(mixed.clearedPeerInstanceIds).toEqual([PEER_B]);
		expect(mixed.items.map((item) => item.workspaceId)).toEqual(["local-ws", `${PEER_A}~repo-a`]);

		// 纯单对端 disabled：返回 unavailable 且带 clearedPeerInstanceIds，供前端清掉旧卡片药丸。
		const disabledPeerOnly = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: [`${PEER_B}~repo-b`],
			recentWindowMinutes: 60,
		});
		expect(disabledPeerOnly.status).toBe("unavailable");
		expect(disabledPeerOnly.clearedPeerInstanceIds).toEqual([PEER_B]);

		// F9：纯单对端 ready 保留所属对端的价目快照日期与生成时间。
		const singlePeerReady = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: [`${PEER_A}~repo-a`],
			recentWindowMinutes: 60,
		});
		expect(singlePeerReady.status).toBe("ready");
		expect(singlePeerReady.pricingSnapshotAsOfDate).toBe("2026-12-10");
		expect(singlePeerReady.generatedAtEpochMs).toBe(9_876);

		// F8 & F3：详情窗口不匹配、代次不匹配、请求期间连接代次变化均被拒绝；但陈旧离线标记不阻断实时直查。
		for (const mode of ["wrong_window", "wrong_incarnation", "connection_changed"] as const) {
			detailMode = mode;
			const detail = await fanout.getTaskEstimatedCostDetail({
				workspaceId: `${PEER_A}~repo-a`,
				taskId: "a1",
				taskIncarnationCreatedAtEpochMs: 1_000,
				recentWindowMinutes: 60,
			});
			expect(detail.status, mode).toBe("unavailable");
			expect(detail.summary, mode).toBeNull();
		}
		detailMode = "went_unavailable";
		const directDetailDespiteStaleCatalog = await fanout.getTaskEstimatedCostDetail({
			workspaceId: `${PEER_B}~repo-b`,
			taskId: "b1",
			taskIncarnationCreatedAtEpochMs: 1_000,
			recentWindowMinutes: 60,
		});
		expect(directDetailDespiteStaleCatalog.status).toBe("ready");
		expect(directDetailDespiteStaleCatalog.summary?.workspaceId).toBe(`${PEER_B}~repo-b`);
	});

	it("RVF FR1/FR2/FR4：陈旧离线标记不拦显式对端查询、无就绪源时不伪装 ready、已解配对端进清理列表", async () => {
		let localStatus: "unavailable" | "disabled" = "unavailable";
		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch: async () =>
				makeBatchResponse([], {
					status: localStatus,
					unavailableReason: localStatus === "disabled" ? "本机关闭统计" : "本机库故障",
				}),
			readLocalDetail: vi.fn(async () => makeDetailResponse(null)),
			listPairedPeers: async () => [makePairedPeer(PEER_A, 4101)],
			findPairedPeer: async (peerId) => (peerId === PEER_A ? makePairedPeer(PEER_A, 4101) : null),
			isPeerKnownUnavailable: () => true,
			readPeerBatch: async () => makeBatchResponse([], { status: "disabled", unavailableReason: "对端关闭统计" }),
			readPeerDetail: async (_endpoint, request) =>
				makeDetailResponse(makeSummary(request.workspaceId, request.taskId, 4.2)),
		});

		// FR1：即使目录缓存记为不可达，显式详情直查与显式单对端批次仍直连对端。
		const directDetail = await fanout.getTaskEstimatedCostDetail({
			workspaceId: `${PEER_A}~repo-a`,
			taskId: "a1",
			recentWindowMinutes: 60,
		});
		expect(directDetail.status).toBe("ready");
		expect(directDetail.summary?.totalEstimatedCostUsd).toBe(4.2);

		// FR2：本机 unavailable + 对端 disabled（无任何 ready 源）返回 unavailable 并保留本机故障原因，而非 ready。
		const noReadySource = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: ["local-ws", `${PEER_A}~repo-a`],
			recentWindowMinutes: 60,
		});
		expect(noReadySource.status).toBe("unavailable");
		expect(noReadySource.unavailableReason).toBe("本机库故障");
		expect(noReadySource.clearedPeerInstanceIds).toEqual([PEER_A]);
		expect(noReadySource.preservedUnavailableLocalScope).toBe(true);

		// FR2：本机与全部参与对端均显式 disabled 时返回 disabled。
		localStatus = "disabled";
		const allDisabled = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: ["local-ws", `${PEER_A}~repo-a`],
			recentWindowMinutes: 60,
		});
		expect(allDisabled.status).toBe("disabled");
		expect(allDisabled.localScopeCleared).toBe(true);
		expect(allDisabled.clearedPeerInstanceIds).toEqual([PEER_A]);

		// FR4：已移除配对的对端归入 clearedPeerInstanceIds，通知前端清掉旧金额。
		const unpairedPeer = await fanout.getTaskEstimatedCostBatch({
			workspaceIds: [`${PEER_B}~repo-b`],
			recentWindowMinutes: 60,
		});
		expect(unpairedPeer.status).toBe("unavailable");
		expect(unpairedPeer.clearedPeerInstanceIds).toEqual([PEER_B]);
	});

	it("RVF F7：空 workspaceIds 显式请求仅查本机，绝不扇出对端", async () => {
		const readLocalBatch = vi.fn(async () =>
			makeBatchResponse([], { status: "disabled", unavailableReason: "本机已关闭" }),
		);
		const listPairedPeers = vi.fn(async () => [makePairedPeer(PEER_A, 4101)]);
		const fanout = createPeerKanbanInstanceTaskEstimatedCostFanout({
			readLocalBatch,
			readLocalDetail: vi.fn(async () => makeDetailResponse(null)),
			listPairedPeers,
		});
		const response = await fanout.getTaskEstimatedCostBatch({ workspaceIds: [], recentWindowMinutes: 60 });
		expect(response.status).toBe("disabled");
		expect(readLocalBatch).toHaveBeenCalledTimes(1);
		expect(listPairedPeers).not.toHaveBeenCalled();
	});
});

describe("对端入口估价白名单与路由防线", () => {
	const readPrincipal: PeerKanbanInstanceAccessorPrincipal = {
		grantId: "grant-read",
		permissionLevel: "read",
		accessorPersistentKanbanInstanceId: PEER_A,
		accessorDisplayName: "Peer-A",
	};

	it("仅开放任务估价 batch(instance) 与 detail(instance) 只读入口，统一经扇出器承接并继续拒绝日进展汇总与写接口", () => {
		expect(
			decidePeerKanbanInstanceIngressProcedureAccess(
				"read",
				"dailyWorkProgressStatistics.getTaskEstimatedCostBatch",
			),
		).toMatchObject({ allowed: true, classification: { minimumPermissionLevel: "read", scope: "instance" } });
		expect(
			decidePeerKanbanInstanceIngressProcedureAccess(
				"read",
				"dailyWorkProgressStatistics.getTaskEstimatedCostDetail",
			),
		).toMatchObject({ allowed: true, classification: { minimumPermissionLevel: "read", scope: "instance" } });
		expect(
			isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(
				"dailyWorkProgressStatistics.getTaskEstimatedCostDetail",
			),
		).toBe(false);
		expect(
			isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(
				"dailyWorkProgressStatistics.getTaskEstimatedCostBatch",
			),
		).toBe(false);
		expect(
			decidePeerKanbanInstanceIngressProcedureAccess("act_as_user", "dailyWorkProgressStatistics.getSummary"),
		).toMatchObject({ allowed: false });
		expect(
			decidePeerKanbanInstanceIngressProcedureAccess("read", "dailyWorkProgressStatistics.getTokenUsageSummary"),
		).toMatchObject({ allowed: true, classification: { minimumPermissionLevel: "read", scope: "instance" } });
		expect(
			isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(
				"dailyWorkProgressStatistics.getTokenUsageSummary",
			),
		).toBe(false);
		expect(
			decidePeerKanbanInstanceIngressProcedureAccess("act_as_user", "dailyWorkProgressStatistics.claimCelebrations"),
		).toMatchObject({ allowed: false });
		expect(
			decidePeerKanbanInstanceIngressProcedureAccess("act_as_user", "dailyWorkProgressStatistics.setWorkDayStart"),
		).toMatchObject({ allowed: false });
	});

	it("来访实例调用估价入口时拒绝含 ~ 的限定项目 ID 及与作用域头不一致的 detail 请求", async () => {
		const getTaskEstimatedCostBatch = vi.fn(async () => makeBatchResponse([]));
		const getTaskEstimatedCostDetail = vi.fn(async () => makeDetailResponse(null));
		const createCaller = (requestedWorkspaceId: string | null) =>
			runtimeAppRouter.createCaller({
				requestedWorkspaceId,
				workspaceScope: null,
				peerKanbanInstanceAccessorPrincipal: readPrincipal,
				kanbanRequestOriginActorEvidence: {
					decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
					webUiPageLoadRequestOriginNonceVerificationStatus: "absent",
				},
				dailyWorkProgressStatisticsApi: {
					getTaskEstimatedCostBatch,
					getTaskEstimatedCostDetail,
				},
			} as unknown as RuntimeTrpcContext);

		await expect(
			createCaller(null).dailyWorkProgressStatistics.getTaskEstimatedCostBatch({
				workspaceIds: [`${PEER_B}~repo-b`],
				recentWindowMinutes: 60,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" } satisfies Partial<TRPCError>);

		await expect(
			createCaller("repo-a").dailyWorkProgressStatistics.getTaskEstimatedCostDetail({
				workspaceId: `${PEER_B}~repo-b`,
				taskId: "t1",
				recentWindowMinutes: 60,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" } satisfies Partial<TRPCError>);

		await expect(
			createCaller("repo-a").dailyWorkProgressStatistics.getTaskEstimatedCostDetail({
				workspaceId: "repo-other",
				taskId: "t1",
				recentWindowMinutes: 60,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" } satisfies Partial<TRPCError>);

		expect(getTaskEstimatedCostBatch).not.toHaveBeenCalled();
		expect(getTaskEstimatedCostDetail).not.toHaveBeenCalled();

		await createCaller("repo-a").dailyWorkProgressStatistics.getTaskEstimatedCostDetail({
			workspaceId: "repo-a",
			taskId: "t1",
			recentWindowMinutes: 60,
		});
		expect(getTaskEstimatedCostDetail).toHaveBeenCalledTimes(1);
	});
});
