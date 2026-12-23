import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeDailyWorkProgressTokenUsageSummary } from "../../../src/core/api-contract";
import { createPeerKanbanInstanceLastReadTokenUsageStore } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-last-read-token-usage-store";
import { createTempDir } from "../../utilities/temp-dir";

const PEER_A = "aaaaaaaaaaaa";
const PEER_B = "bbbbbbbbbbbb";

function makeSummary(totalTokens: number): RuntimeDailyWorkProgressTokenUsageSummary {
	return {
		status: "ready",
		unavailableReason: null,
		generatedAtEpochMs: 1_000,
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
			requestCount: 1,
			estimatedCostUsd: 1,
			unpricedTokens: 0,
		},
		todayByProvider: [],
		sevenDayAverage: null,
		recentMinuteBuckets: [],
		dailySeries: [],
		coverageStartDateKey: "2026-12-23",
		priceSnapshot: { asOfDate: "2026-12-23", sources: [] },
		unpricedModelIds: [],
		coverage: { status: "complete", warnings: [] },
		peerAggregation: {
			scope: "all_devices",
			localInstanceDisplayName: "unexpected-nested",
			peers: [],
		},
	};
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function createRoot() {
	const temp = createTempDir("kanban-peer-token-usage-store-");
	cleanups.push(temp.cleanup);
	return temp.path;
}

describe("peer-kanban-instance-last-read-token-usage-store", () => {
	it("按 0600 落盘并支持重启重读，且剔除嵌套 peerAggregation", async () => {
		const root = createRoot();
		const store = createPeerKanbanInstanceLastReadTokenUsageStore({
			storageDirectoryPath: () => root,
			now: () => 5_000,
		});
		store.record(
			PEER_A,
			{
				dateKey: "2026-12-23",
				timeZone: "UTC",
				workDayStartMinuteOfDay: 240,
				summary: makeSummary(123),
			},
			store.currentPurgeGenerationOfPeer(PEER_A),
		);
		await store.flush();

		const filePath = join(root, "peer-token-usage-snapshots", PEER_A, "global-summary.json");
		expect((await stat(filePath)).mode & 0o777).toBe(0o600);

		const afterRestart = createPeerKanbanInstanceLastReadTokenUsageStore({ storageDirectoryPath: () => root });
		const loaded = await afterRestart.read(PEER_A);
		expect(loaded?.capturedAtEpochMs).toBe(5_000);
		expect(loaded?.summary.today.totalTokens).toBe(123);
		expect(loaded?.summary.peerAggregation).toBeUndefined();
	});

	it("节流期内内存保留最新份，flush 后落盘；removeAllOfPeer 清理目标对端且拒绝迟到写入", async () => {
		const root = createRoot();
		let clock = 10_000;
		const store = createPeerKanbanInstanceLastReadTokenUsageStore({
			storageDirectoryPath: () => root,
			persistIntervalMs: 60_000,
			now: () => clock,
		});
		const genBefore = store.currentPurgeGenerationOfPeer(PEER_A);
		store.record(
			PEER_A,
			{ dateKey: "2026-12-23", timeZone: "UTC", workDayStartMinuteOfDay: 240, summary: makeSummary(100) },
			genBefore,
		);
		store.record(
			PEER_B,
			{ dateKey: "2026-12-23", timeZone: "UTC", workDayStartMinuteOfDay: 240, summary: makeSummary(200) },
			store.currentPurgeGenerationOfPeer(PEER_B),
		);
		await store.flush();

		clock = 15_000;
		store.record(
			PEER_A,
			{ dateKey: "2026-12-23", timeZone: "UTC", workDayStartMinuteOfDay: 240, summary: makeSummary(150) },
			genBefore,
		);
		expect((await store.read(PEER_A))?.summary.today.totalTokens).toBe(150);

		await store.removeAllOfPeer(PEER_A);
		// 撤权前的在途响应迟到到达：必须被旧 purgeGeneration 拒收。
		store.record(
			PEER_A,
			{ dateKey: "2026-12-23", timeZone: "UTC", workDayStartMinuteOfDay: 240, summary: makeSummary(999) },
			genBefore,
		);
		await store.flush();
		expect(await store.read(PEER_A)).toBeNull();
		await expect(readdir(join(root, "peer-token-usage-snapshots", PEER_A))).rejects.toThrow();
		// 其他对端不受影响。
		expect((await store.read(PEER_B))?.summary.today.totalTokens).toBe(200);
	});

	it("拒绝路径穿越 peerId", async () => {
		const root = createRoot();
		const store = createPeerKanbanInstanceLastReadTokenUsageStore({ storageDirectoryPath: () => root });
		store.record(
			"../escape",
			{ dateKey: "2026-12-23", timeZone: "UTC", workDayStartMinuteOfDay: 240, summary: makeSummary(1) },
			0,
		);
		await store.flush();
		expect(await store.read("../escape")).toBeNull();
	});

	it("异步读盘期间若并发发生 removeAllOfPeer，必须放弃已读旧数据并返回 null", async () => {
		const root = createRoot();
		const store = createPeerKanbanInstanceLastReadTokenUsageStore({ storageDirectoryPath: () => root });
		store.record(
			PEER_A,
			{ dateKey: "2026-12-23", timeZone: "UTC", workDayStartMinuteOfDay: 240, summary: makeSummary(777) },
			store.currentPurgeGenerationOfPeer(PEER_A),
		);
		await store.flush();
		// 从盘上发起读取的同时立刻撤权删除，不等待读完再删：read 必须在读盘返回后复检 purgeGeneration。
		const readPromise = store.read(PEER_A);
		const purgePromise = store.removeAllOfPeer(PEER_A);
		const [readResult] = await Promise.all([readPromise, purgePromise]);
		expect(readResult).toBeNull();
	});
});
