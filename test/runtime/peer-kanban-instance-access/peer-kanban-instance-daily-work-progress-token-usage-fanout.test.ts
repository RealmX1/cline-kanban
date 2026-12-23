import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	RuntimeDailyWorkProgressRequest,
	RuntimeDailyWorkProgressTokenUsageSummary,
} from "../../../src/core/api-contract";
import type { PeerKanbanInstanceAccessorPrincipal } from "../../../src/core/peer-kanban-instance-access-contract";
import {
	decidePeerKanbanInstanceIngressProcedureAccess,
	isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId,
} from "../../../src/core/peer-kanban-instance-ingress-procedure-classification";
import type { PairedPeerKanbanInstanceRecordWithAccessToken } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-daily-work-progress-token-usage-fanout";
import {
	PeerKanbanInstanceIngressAccessTokenRejectedError,
	PeerKanbanInstanceProtocolVersionMismatchError,
} from "../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { createPeerKanbanInstanceLastReadTokenUsageStore } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-token-usage-store";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import { createTempDir } from "../../utilities/temp-dir";

const PEER_A = "aaaaaaaaaaaa";
const PEER_B = "bbbbbbbbbbbb";
const BASE_NOW = Date.parse("2026-12-23T12:00:00Z");

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function createStore(nowFn: () => number) {
	const temp = createTempDir("kanban-peer-token-fanout-");
	cleanups.push(temp.cleanup);
	return createPeerKanbanInstanceLastReadTokenUsageStore({
		storageDirectoryPath: () => temp.path,
		now: nowFn,
	});
}

function makePairedPeer(
	peerId: string,
	displayName: string,
	port: number,
): PairedPeerKanbanInstanceRecordWithAccessToken {
	return {
		persistentKanbanInstanceId: peerId,
		displayName,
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
	totalTokens: number,
	overrides: Partial<RuntimeDailyWorkProgressTokenUsageSummary> = {},
): RuntimeDailyWorkProgressTokenUsageSummary {
	return {
		status: "ready",
		unavailableReason: null,
		generatedAtEpochMs: BASE_NOW,
		dateKey: "2026-12-23",
		timeZone: "UTC",
		workDayStartMinuteOfDay: 240,
		workspaceId: null,
		today: {
			inputTokens: totalTokens,
			cacheWriteInputTokens: 0,
			cacheReadInputTokens: 0,
			outputTokens: 0,
			reasoningOutputTokens: 0,
			totalTokens,
			requestCount: totalTokens > 0 ? 1 : 0,
			estimatedCostUsd: totalTokens / 1_000,
			unpricedTokens: 0,
		},
		todayByProvider:
			totalTokens > 0
				? [
						{
							providerId: "anthropic",
							providerDisplayName: "Anthropic",
							planLabel: "",
							inputTokens: totalTokens,
							cacheWriteInputTokens: 0,
							cacheReadInputTokens: 0,
							outputTokens: 0,
							reasoningOutputTokens: 0,
							totalTokens,
							requestCount: 1,
							estimatedCostUsd: totalTokens / 1_000,
							unpricedTokens: 0,
						},
					]
				: [],
		sevenDayAverage: null,
		recentMinuteBuckets: [],
		dailySeries:
			totalTokens > 0
				? [
						{
							dateKey: overrides.dateKey ?? "2026-12-23",
							totalTokens,
							inputOutputTokens: totalTokens,
							estimatedCostUsd: totalTokens / 1_000,
							unpricedTokens: 0,
						},
					]
				: [],
		coverageStartDateKey: overrides.dateKey ?? "2026-12-23",
		priceSnapshot: {
			asOfDate: "2026-12-23",
			sources: [{ providerId: "anthropic", displayName: "Anthropic", sourceUrl: "https://example.invalid/a" }],
		},
		unpricedModelIds: [],
		coverage: { status: "complete", warnings: [] },
		...overrides,
	};
}

describe("peer-kanban-instance-daily-work-progress-token-usage-fanout", () => {
	it("白名单归类为 instance 级 read 且不走 workspace 转发器；对端入口拒绝限定项目 ID", async () => {
		expect(
			decidePeerKanbanInstanceIngressProcedureAccess("read", "dailyWorkProgressStatistics.getTokenUsageSummary"),
		).toEqual({ allowed: true, classification: { scope: "instance", minimumPermissionLevel: "read" } });
		expect(
			isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(
				"dailyWorkProgressStatistics.getTokenUsageSummary",
			),
		).toBe(false);

		const getTokenUsageSummary = vi.fn(async () => makeSummary(100));
		const caller = runtimeAppRouter.createCaller({
			peerKanbanInstanceAccessorPrincipal: {
				grantId: "g1",
				accessorDisplayName: "MBP",
				accessorPersistentKanbanInstanceId: PEER_A,
				permissionLevel: "read",
			} satisfies PeerKanbanInstanceAccessorPrincipal,
			dailyWorkProgressStatisticsApi: {
				getSummary: vi.fn(),
				getTokenUsageSummary,
				getTaskEstimatedCostBatch: vi.fn(),
				getTaskEstimatedCostDetail: vi.fn(),
				claimCelebrations: vi.fn(),
				setWorkDayStart: vi.fn(),
			},
		} as unknown as RuntimeTrpcContext);

		await expect(
			caller.dailyWorkProgressStatistics.getTokenUsageSummary({
				workspaceId: `${PEER_B}~repo`,
				dateKey: "2026-12-23",
				timeZone: "UTC",
			}),
		).rejects.toThrow("裸项目 ID");
		expect(getTokenUsageSummary).not.toHaveBeenCalled();

		await expect(
			caller.dailyWorkProgressStatistics.getTokenUsageSummary({
				workspaceId: null,
				dateKey: "2026-12-23",
				timeZone: "UTC",
				workDayStartMinuteOfDay: 180,
			}),
		).resolves.toMatchObject({ status: "ready" });
		expect(getTokenUsageSummary).toHaveBeenCalledTimes(1);
	});

	it("并行扇出所有对端、统一传入聚合方日界线、15 秒短缓存与并发在途合并生效；includePeerInstances=false 零网络请求", async () => {
		let clock = BASE_NOW;
		const store = createStore(() => clock);
		const peerRequests: Array<{ peerId: string; request: RuntimeDailyWorkProgressRequest }> = [];
		const fanout = createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout({
			readLocalSummary: async () => makeSummary(100, { workDayStartMinuteOfDay: 180 }),
			readLocalInstanceDisplayName: () => "M2-Max MBP",
			listPairedPeers: async () => [makePairedPeer(PEER_A, "ws-a", 4101), makePairedPeer(PEER_B, "M4 MM", 4102)],
			findPairedPeer: async (peerId) =>
				peerId === PEER_A
					? makePairedPeer(PEER_A, "ws-a", 4101)
					: peerId === PEER_B
						? makePairedPeer(PEER_B, "M4 MM", 4102)
						: null,
			getConfigurationGeneration: () => 1,
			lastReadTokenUsageStore: store,
			now: () => clock,
			shortCacheTtlMs: 15_000,
			readPeerSummary: async (endpoint, request) => {
				const peerId = endpoint.persistentKanbanInstanceId ?? "";
				peerRequests.push({ peerId, request });
				await new Promise((resolve) => setTimeout(resolve, 15));
				return makeSummary(peerId === PEER_A ? 400 : 250, {
					workDayStartMinuteOfDay: request.workDayStartMinuteOfDay ?? 240,
				});
			},
		});

		const baseRequest: RuntimeDailyWorkProgressRequest = {
			workspaceId: null,
			dateKey: "2026-12-23",
			timeZone: "UTC",
		};
		// 并发两次请求：对端调用被合并为各 1 次。
		const [first, concurrent] = await Promise.all([
			fanout.getTokenUsageSummary(baseRequest),
			fanout.getTokenUsageSummary(baseRequest),
		]);
		expect(first.today.totalTokens).toBe(750);
		expect(concurrent.today.totalTokens).toBe(750);
		expect(peerRequests).toHaveLength(2);
		expect(peerRequests.every((entry) => entry.request.workDayStartMinuteOfDay === 180)).toBe(true);

		// 15 秒内再次查询：命中短缓存，不再发起对端请求。
		clock += 5_000;
		const cached = await fanout.getTokenUsageSummary(baseRequest);
		expect(cached.today.totalTokens).toBe(750);
		expect(peerRequests).toHaveLength(2);

		// 切到仅本机：零对端请求，保留 peerAggregation.peers 供 UI 切回全部设备。
		clock += 20_000;
		const localOnly = await fanout.getTokenUsageSummary({ ...baseRequest, includePeerInstances: false });
		expect(localOnly.today.totalTokens).toBe(100);
		expect(localOnly.peerAggregation).toMatchObject({
			scope: "local_only",
			localInstanceDisplayName: "M2-Max MBP",
		});
		expect(localOnly.peerAggregation?.peers).toHaveLength(2);
		expect(peerRequests).toHaveLength(2);
	});

	it("对端离线回退到离线快照（同日计入今日，跨日仅计入历史）；HTTP 401 清缓存且绝不回退旧快照", async () => {
		let clock = BASE_NOW;
		const store = createStore(() => clock);
		let peerMode: "online" | "offline" | "unauthorized" = "online";
		const fanout = createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout({
			readLocalSummary: async (req) => makeSummary(100, { dateKey: req.dateKey }),
			readLocalInstanceDisplayName: () => "M2-Max MBP",
			listPairedPeers: async () => [makePairedPeer(PEER_A, "ws-a", 4101)],
			findPairedPeer: async (peerId) => (peerId === PEER_A ? makePairedPeer(PEER_A, "ws-a", 4101) : null),
			getConfigurationGeneration: () => 1,
			lastReadTokenUsageStore: store,
			now: () => clock,
			shortCacheTtlMs: 0,
			readPeerSummary: async (_endpoint, req) => {
				if (peerMode === "offline") throw new Error("ECONNREFUSED");
				if (peerMode === "unauthorized") {
					throw new PeerKanbanInstanceIngressAccessTokenRejectedError();
				}
				return makeSummary(500, {
					dateKey: req.dateKey,
					workDayStartMinuteOfDay: req.workDayStartMinuteOfDay ?? 240,
				});
			},
		});

		const live = await fanout.getTokenUsageSummary({ workspaceId: null, dateKey: "2026-12-23", timeZone: "UTC" });
		expect(live.today.totalTokens).toBe(600);
		expect(live.peerAggregation?.peers[0]?.status).toBe("live");
		await store.flush();

		// 同日离线：沿用离线快照。
		peerMode = "offline";
		clock += 60_000;
		const sameDayOffline = await fanout.getTokenUsageSummary({
			workspaceId: null,
			dateKey: "2026-12-23",
			timeZone: "UTC",
		});
		expect(sameDayOffline.today.totalTokens).toBe(600);
		expect(sameDayOffline.peerAggregation?.peers[0]).toMatchObject({
			status: "cached_offline",
			capturedAtEpochMs: BASE_NOW,
		});

		// 跨工作日离线（来到 12-24）：昨日快照不计入今日，但保留 12-23 历史序列。
		const nextDayOffline = await fanout.getTokenUsageSummary({
			workspaceId: null,
			dateKey: "2026-12-24",
			timeZone: "UTC",
		});
		expect(nextDayOffline.today.totalTokens).toBe(100);
		expect(nextDayOffline.dailySeries.find((d) => d.dateKey === "2026-12-23")?.totalTokens).toBe(500);
		expect(nextDayOffline.peerAggregation?.peers[0]?.status).toBe("cached_offline");

		// HTTP 401 撤权：立刻删除快照且不回退旧数据。
		peerMode = "unauthorized";
		const revoked = await fanout.getTokenUsageSummary({ workspaceId: null, dateKey: "2026-12-23", timeZone: "UTC" });
		expect(revoked.today.totalTokens).toBe(100);
		expect(revoked.peerAggregation?.peers[0]?.status).toBe("unavailable");
		expect(await store.read(PEER_A)).toBeNull();
	});

	it("老版对端返回 403/404/426 进入 5 分钟冷却，连接代次变化后自动立即重探", async () => {
		let clock = BASE_NOW;
		let connectionGeneration = 1;
		let legacyError: Error | null = new PeerKanbanInstanceProtocolVersionMismatchError();
		const readPeerSummary = vi.fn(async (_endpoint, req: RuntimeDailyWorkProgressRequest) => {
			if (legacyError) throw legacyError;
			return makeSummary(300, { workDayStartMinuteOfDay: req.workDayStartMinuteOfDay ?? 240 });
		});
		const fanout = createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout({
			readLocalSummary: async () => makeSummary(50),
			listPairedPeers: async () => [makePairedPeer(PEER_A, "ws-a", 4101)],
			findPairedPeer: async () => makePairedPeer(PEER_A, "ws-a", 4101),
			getConfigurationGeneration: () => 1,
			getPeerConnectionGeneration: () => connectionGeneration,
			lastReadTokenUsageStore: createStore(() => clock),
			now: () => clock,
			shortCacheTtlMs: 0,
			unsupportedCooldownMs: 5 * 60_000,
			readPeerSummary,
		});
		const req: RuntimeDailyWorkProgressRequest = { workspaceId: null, dateKey: "2026-12-23", timeZone: "UTC" };

		const first = await fanout.getTokenUsageSummary(req);
		expect(first.peerAggregation?.peers[0]?.status).toBe("unsupported");
		expect(readPeerSummary).toHaveBeenCalledTimes(1);

		// 冷却期内不再发网络请求。
		clock += 60_000;
		const cooled = await fanout.getTokenUsageSummary(req);
		expect(cooled.peerAggregation?.peers[0]?.status).toBe("unsupported");
		expect(readPeerSummary).toHaveBeenCalledTimes(1);

		// 对端升级并重连（connectionGeneration 递增）：立即重探并恢复在线。
		legacyError = null;
		connectionGeneration = 2;
		const recovered = await fanout.getTokenUsageSummary(req);
		expect(recovered.today.totalTokens).toBe(350);
		expect(recovered.peerAggregation?.peers[0]?.status).toBe("live");
		expect(readPeerSummary).toHaveBeenCalledTimes(2);
	});

	it("单项目限定 ID（<peerId>~<workspaceId>）单跳路由至所属对端并重写返回 workspaceId", async () => {
		const readLocalSummary = vi.fn(async () => makeSummary(10));
		const readPeerSummary = vi.fn(async (_endpoint, req: RuntimeDailyWorkProgressRequest) =>
			makeSummary(420, {
				workspaceId: req.workspaceId,
				workDayStartMinuteOfDay: req.workDayStartMinuteOfDay ?? 240,
			}),
		);
		const fanout = createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout({
			readLocalSummary,
			readLocalWorkDayStartMinuteOfDay: async () => 180,
			readLocalInstanceDisplayName: () => "M2-Max MBP",
			findPairedPeer: async (peerId) => (peerId === PEER_A ? makePairedPeer(PEER_A, "ws-a", 4101) : null),
			getConfigurationGeneration: () => 1,
			lastReadTokenUsageStore: createStore(() => BASE_NOW),
			now: () => BASE_NOW,
			readPeerSummary,
		});

		const result = await fanout.getTokenUsageSummary({
			workspaceId: `${PEER_A}~repo-x`,
			dateKey: "2026-12-23",
			timeZone: "UTC",
		});
		expect(readLocalSummary).not.toHaveBeenCalled();
		expect(readPeerSummary).toHaveBeenCalledWith(
			expect.objectContaining({ persistentKanbanInstanceId: PEER_A }),
			expect.objectContaining({ workspaceId: "repo-x", workDayStartMinuteOfDay: 180 }),
		);
		expect(result.workspaceId).toBe(`${PEER_A}~repo-x`);
		expect(result.today.totalTokens).toBe(420);
		expect(result.peerAggregation?.scope).toBe("single_peer");
	});

	it("RVF 回归：并发汇总中对端 A 已被撤权时，合并前复检必须丢弃 A 的已返回结果；单项目在途撤权亦然", async () => {
		const store = createStore(() => BASE_NOW);
		let releasePeerB!: () => void;
		const peerBReady = new Promise<void>((resolve) => {
			releasePeerB = resolve;
		});
		let peerAResolved!: () => void;
		const peerADone = new Promise<void>((resolve) => {
			peerAResolved = resolve;
		});
		let peerAConfigGen = 1;
		const fanout = createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout({
			readLocalSummary: async () => makeSummary(100),
			peekLocalWorkDayStartMinuteOfDay: () => 240,
			listPairedPeers: async () => [makePairedPeer(PEER_A, "ws-a", 4101), makePairedPeer(PEER_B, "M4 MM", 4102)],
			findPairedPeer: async (peerId) =>
				peerId === PEER_A
					? makePairedPeer(PEER_A, "ws-a", 4101)
					: peerId === PEER_B
						? makePairedPeer(PEER_B, "M4 MM", 4102)
						: null,
			getConfigurationGeneration: (peerId) => (peerId === PEER_A ? peerAConfigGen : 1),
			lastReadTokenUsageStore: store,
			now: () => BASE_NOW,
			shortCacheTtlMs: 0,
			readPeerSummary: async (endpoint, req) => {
				const peerId = endpoint.persistentKanbanInstanceId ?? "";
				if (peerId === PEER_A) {
					peerAResolved();
					return makeSummary(400, { workspaceId: req.workspaceId });
				}
				await peerBReady;
				return makeSummary(250, { workspaceId: req.workspaceId });
			},
		});

		const pendingAll = fanout.getTokenUsageSummary({ workspaceId: null, dateKey: "2026-12-23", timeZone: "UTC" });
		await peerADone;
		// A 已返回但 B 仍在途：此时撤销 A 授权并删快照。
		await store.removeAllOfPeer(PEER_A);
		peerAConfigGen = 2;
		releasePeerB();

		const merged = await pendingAll;
		// 本机 100 + B 250 = 350（绝不能再含已撤权的 A 的 400）。
		expect(merged.today.totalTokens).toBe(350);
		expect(merged.peerAggregation?.peers.find((p) => p.persistentKanbanInstanceId === PEER_A)?.status).toBe(
			"unavailable",
		);
	});

	it("RVF 回归：HTTP 401 进入按配置代次隔离的冷却不重复发请求；对端返回 disabled 清旧快照防离线复活", async () => {
		let clock = BASE_NOW;
		const store = createStore(() => clock);
		let configGen = 1;
		let mode: "live" | "disabled" | "offline" | "unauthorized" = "live";
		const readPeerSummary = vi.fn(async (_endpoint, req: RuntimeDailyWorkProgressRequest) => {
			if (mode === "unauthorized") throw new PeerKanbanInstanceIngressAccessTokenRejectedError();
			if (mode === "offline") throw new Error("ECONNREFUSED");
			if (mode === "disabled") {
				return makeSummary(0, { status: "disabled", unavailableReason: "对端已关闭" });
			}
			return makeSummary(400, { workDayStartMinuteOfDay: req.workDayStartMinuteOfDay ?? 240 });
		});
		const fanout = createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout({
			readLocalSummary: async () => makeSummary(100),
			peekLocalWorkDayStartMinuteOfDay: () => 240,
			listPairedPeers: async () => [makePairedPeer(PEER_A, "ws-a", 4101)],
			findPairedPeer: async () => makePairedPeer(PEER_A, "ws-a", 4101),
			getConfigurationGeneration: () => configGen,
			lastReadTokenUsageStore: store,
			now: () => clock,
			shortCacheTtlMs: 0,
			readPeerSummary,
		});
		const req: RuntimeDailyWorkProgressRequest = { workspaceId: null, dateKey: "2026-12-23", timeZone: "UTC" };

		expect((await fanout.getTokenUsageSummary(req)).today.totalTokens).toBe(500);
		await store.flush();

		// 明确关闭统计后立刻清除快照，随后离线不得把旧 400 复活。
		mode = "disabled";
		const disabledRes = await fanout.getTokenUsageSummary(req);
		expect(disabledRes.today.totalTokens).toBe(100);
		expect(disabledRes.peerAggregation?.peers[0]?.status).toBe("disabled");
		expect(await store.read(PEER_A)).toBeNull();

		mode = "offline";
		const offlineAfterDisable = await fanout.getTokenUsageSummary(req);
		expect(offlineAfterDisable.today.totalTokens).toBe(100);
		expect(offlineAfterDisable.peerAggregation?.peers[0]?.status).toBe("unavailable");

		// 401 后进入冷却：同一配置代次下连续查询不会反复打对端。
		mode = "unauthorized";
		const callsBefore401 = readPeerSummary.mock.calls.length;
		const first401 = await fanout.getTokenUsageSummary(req);
		expect(first401.peerAggregation?.peers[0]?.status).toBe("unavailable");
		expect(readPeerSummary).toHaveBeenCalledTimes(callsBefore401 + 1);

		clock += 5_000;
		fanout.invalidatePeer(PEER_A);
		await fanout.getTokenUsageSummary(req);
		expect(readPeerSummary).toHaveBeenCalledTimes(callsBefore401 + 1);

		// 重新配对（configGen 递增）后解除 401 冷却。
		configGen = 2;
		mode = "live";
		const recovered = await fanout.getTokenUsageSummary(req);
		expect(recovered.today.totalTokens).toBe(500);
		expect(readPeerSummary).toHaveBeenCalledTimes(callsBefore401 + 2);
	});

	it("RVF 回归：已知日界线时本机与对端真正并行启动；非 401 错误遇并发清理不误报 401", async () => {
		const store = createStore(() => BASE_NOW);
		let releaseLocal!: () => void;
		let peerStartedBeforeLocalFinished = false;
		let localFinished = false;
		const fanout = createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout({
			readLocalSummary: async () => {
				await new Promise<void>((resolve) => {
					releaseLocal = resolve;
				});
				localFinished = true;
				return makeSummary(100);
			},
			peekLocalWorkDayStartMinuteOfDay: () => 240,
			listPairedPeers: async () => [makePairedPeer(PEER_A, "ws-a", 4101)],
			findPairedPeer: async () => makePairedPeer(PEER_A, "ws-a", 4101),
			getConfigurationGeneration: () => 1,
			lastReadTokenUsageStore: store,
			now: () => BASE_NOW,
			shortCacheTtlMs: 0,
			readPeerSummary: async () => {
				if (!localFinished) peerStartedBeforeLocalFinished = true;
				await store.removeAllOfPeer(PEER_A);
				releaseLocal();
				throw new Error("ETIMEDOUT");
			},
		});

		const result = await fanout.getTokenUsageSummary({ workspaceId: null, dateKey: "2026-12-23", timeZone: "UTC" });
		expect(peerStartedBeforeLocalFinished).toBe(true);
		expect(result.peerAggregation?.peers[0]?.status).toBe("unavailable");
		expect(result.peerAggregation?.peers[0]?.reason).not.toContain("访问令牌");
	});

	it("复审回归：同配对下连接代次推进不误杀在途 200 OK 响应；disabled 结果命中 15 秒短缓存且无旧快照时不重复推高 purgeGeneration", async () => {
		let clock = BASE_NOW;
		const store = createStore(() => clock);
		let connectionGeneration = 1;
		let mode: "live" | "disabled" = "live";
		const readPeerSummary = vi.fn(async (_endpoint, req: RuntimeDailyWorkProgressRequest) => {
			if (mode === "live") {
				// 请求飞行期间模拟后台状态流建连推进 connectionGeneration（configGeneration 不变）。
				connectionGeneration = 2;
				return makeSummary(400, { workDayStartMinuteOfDay: req.workDayStartMinuteOfDay ?? 240 });
			}
			return makeSummary(0, { status: "disabled", unavailableReason: "已关闭" });
		});
		const fanout = createPeerKanbanInstanceDailyWorkProgressTokenUsageFanout({
			readLocalSummary: async () => makeSummary(100),
			peekLocalWorkDayStartMinuteOfDay: () => 240,
			listPairedPeers: async () => [makePairedPeer(PEER_A, "ws-a", 4101)],
			findPairedPeer: async () => makePairedPeer(PEER_A, "ws-a", 4101),
			getConfigurationGeneration: () => 1,
			getPeerConnectionGeneration: () => connectionGeneration,
			lastReadTokenUsageStore: store,
			now: () => clock,
			shortCacheTtlMs: 15_000,
			readPeerSummary,
		});
		const req: RuntimeDailyWorkProgressRequest = { workspaceId: null, dateKey: "2026-12-23", timeZone: "UTC" };

		const liveRes = await fanout.getTokenUsageSummary(req);
		expect(liveRes.today.totalTokens).toBe(500);
		expect(liveRes.peerAggregation?.peers[0]?.status).toBe("live");
		await store.flush();

		// 切到 disabled：首次清掉旧快照后缓存 15s；第二次命中缓存不打对端，过期后无旧快照不再推进 purgeGeneration。
		mode = "disabled";
		clock += 20_000;
		const disabledFirst = await fanout.getTokenUsageSummary(req);
		expect(disabledFirst.peerAggregation?.peers[0]?.status).toBe("disabled");
		const callsAfterFirstDisabled = readPeerSummary.mock.calls.length;
		const purgeGenAfterFirstDisabled = store.currentPurgeGenerationOfPeer(PEER_A);

		clock += 5_000;
		const disabledCached = await fanout.getTokenUsageSummary(req);
		expect(disabledCached.peerAggregation?.peers[0]?.status).toBe("disabled");
		expect(readPeerSummary).toHaveBeenCalledTimes(callsAfterFirstDisabled);

		clock += 20_000;
		const disabledRecheck = await fanout.getTokenUsageSummary(req);
		expect(disabledRecheck.peerAggregation?.peers[0]?.status).toBe("disabled");
		expect(readPeerSummary).toHaveBeenCalledTimes(callsAfterFirstDisabled + 1);
		expect(store.currentPurgeGenerationOfPeer(PEER_A)).toBe(purgeGenAfterFirstDisabled);
	});
});
