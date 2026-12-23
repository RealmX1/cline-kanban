import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	type RuntimeDailyWorkProgressTokenUsageSummary,
	runtimeDailyWorkProgressTokenUsageSummarySchema,
	runtimeDailyWorkProgressWorkDayStartMinuteOfDaySchema,
} from "../core/api-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "./peer-kanban-instance-access-json-document-store";
import { onPeerKanbanInstanceAccessTokenRejected } from "./peer-kanban-instance-access-token-rejection-observation";

// 聚合方缓存「上次读到的对端全局 token 用量摘要」：所属实例离线时，跨机汇总仍能保留其最近快照，
// 并在 UI 上标明离线与截点时间，避免设备休眠/断网时今日 token 用量与 53 周热力图突然回跌。
//
// - 仅缓存 `workspaceId: null`（对端全部项目）的最近一次成功摘要；
// - 落盘按对端节流（默认 30s），最新一份在写盘前保留在内存；
// - 一旦观察到 401 撤权或移除配对，按 purgeGeneration 立即拒绝迟到写入并删除盘上快照；
// - 遵循 Quota-Blind 隔离：只存 token 用量统计摘要，不存任何订阅配额或账号信息。

const PERSIST_INTERVAL_MS = 30_000;

const persistedTokenUsageSnapshotSchema = z.object({
	schemaVersion: z.literal(1),
	persistentKanbanInstanceId: z.string().min(1),
	capturedAtEpochMs: z.number(),
	dateKey: z.iso.date(),
	timeZone: z.string().min(1),
	workDayStartMinuteOfDay: runtimeDailyWorkProgressWorkDayStartMinuteOfDaySchema,
	summary: z.unknown(),
});

export interface PeerKanbanInstanceLastReadTokenUsageSnapshot {
	persistentKanbanInstanceId: string;
	capturedAtEpochMs: number;
	dateKey: string;
	timeZone: string;
	workDayStartMinuteOfDay: number;
	summary: RuntimeDailyWorkProgressTokenUsageSummary;
}

export interface PeerKanbanInstanceLastReadTokenUsageRecordInput {
	dateKey: string;
	timeZone: string;
	workDayStartMinuteOfDay: number;
	summary: RuntimeDailyWorkProgressTokenUsageSummary;
	capturedAtEpochMs?: number;
}

export interface PeerKanbanInstanceLastReadTokenUsageStore {
	currentPurgeGenerationOfPeer: (persistentKanbanInstanceId: string) => number;
	record: (
		persistentKanbanInstanceId: string,
		input: PeerKanbanInstanceLastReadTokenUsageRecordInput,
		purgeGenerationAtRequestStart: number,
	) => void;
	read: (persistentKanbanInstanceId: string) => Promise<PeerKanbanInstanceLastReadTokenUsageSnapshot | null>;
	removeAllOfPeer: (persistentKanbanInstanceId: string) => Promise<void>;
	flush: () => Promise<void>;
}

interface PendingEntry {
	peerId: string;
	capturedAtEpochMs: number;
	dateKey: string;
	timeZone: string;
	workDayStartMinuteOfDay: number;
	summary: RuntimeDailyWorkProgressTokenUsageSummary;
	path: string;
	purgeGeneration: number;
}

function isSafePeerInstanceDirectorySegment(persistentKanbanInstanceId: string): boolean {
	return (
		persistentKanbanInstanceId.length > 0 &&
		persistentKanbanInstanceId !== "." &&
		persistentKanbanInstanceId !== ".." &&
		!persistentKanbanInstanceId.includes("/") &&
		!persistentKanbanInstanceId.includes("\\")
	);
}

function snapshotDirectoryOfPeer(storageDirectoryPath: string, persistentKanbanInstanceId: string): string | null {
	if (!isSafePeerInstanceDirectorySegment(persistentKanbanInstanceId)) return null;
	return join(storageDirectoryPath, "peer-token-usage-snapshots", persistentKanbanInstanceId);
}

function snapshotPathOfPeer(storageDirectoryPath: string, persistentKanbanInstanceId: string): string | null {
	const directory = snapshotDirectoryOfPeer(storageDirectoryPath, persistentKanbanInstanceId);
	return directory ? join(directory, "global-summary.json") : null;
}

function stripPeerAggregationFromSummary(
	summary: RuntimeDailyWorkProgressTokenUsageSummary,
): RuntimeDailyWorkProgressTokenUsageSummary {
	if (summary.peerAggregation === undefined) return summary;
	const { peerAggregation: _omitted, ...singlePeerSummary } = summary;
	return singlePeerSummary;
}

function parseSnapshot(
	persistentKanbanInstanceId: string,
	capturedAtEpochMs: number,
	dateKey: string,
	timeZone: string,
	workDayStartMinuteOfDay: number,
	rawSummary: unknown,
): PeerKanbanInstanceLastReadTokenUsageSnapshot | null {
	const parsed = runtimeDailyWorkProgressTokenUsageSummarySchema.safeParse(rawSummary);
	if (!parsed.success) return null;
	return {
		persistentKanbanInstanceId,
		capturedAtEpochMs,
		dateKey,
		timeZone,
		workDayStartMinuteOfDay,
		summary: stripPeerAggregationFromSummary(parsed.data),
	};
}

export function createPeerKanbanInstanceLastReadTokenUsageStore(
	options: { storageDirectoryPath?: () => string; persistIntervalMs?: number; now?: () => number } = {},
): PeerKanbanInstanceLastReadTokenUsageStore {
	const storageDirectoryPath = options.storageDirectoryPath ?? getPeerKanbanInstanceAccessStorageDirectoryPath;
	const persistIntervalMs = options.persistIntervalMs ?? PERSIST_INTERVAL_MS;
	const now = options.now ?? Date.now;
	const pendingByPeerId = new Map<string, PendingEntry>();
	const timerByPeerId = new Map<string, NodeJS.Timeout>();
	const lastPersistedAtByPeerId = new Map<string, number>();
	const writesInFlightByPeerId = new Map<string, Set<Promise<void>>>();
	const purgesInFlightByPeerId = new Map<string, Set<Promise<void>>>();
	const purgeTailByPeerId = new Map<string, Promise<void>>();
	const persistInFlightByEntry = new WeakMap<PendingEntry, Promise<void>>();
	const purgeGenerationByPeerId = new Map<string, number>();
	const currentPurgeGenerationOfPeer = (peerId: string) => purgeGenerationByPeerId.get(peerId) ?? 0;

	const schedulePersist = (peerId: string, delayMs: number) => {
		if (timerByPeerId.has(peerId)) return;
		const timer = setTimeout(() => void persistNow(peerId), Math.max(0, delayMs));
		timer.unref();
		timerByPeerId.set(peerId, timer);
	};

	const persistNow = (peerId: string): Promise<void> => {
		const timer = timerByPeerId.get(peerId);
		if (timer) clearTimeout(timer);
		timerByPeerId.delete(peerId);
		const entry = pendingByPeerId.get(peerId);
		if (!entry) return Promise.resolve();
		const existingPersist = persistInFlightByEntry.get(entry);
		if (existingPersist) return existingPersist;

		const startWriteIfStillCurrent = (): Promise<void> => {
			if (pendingByPeerId.get(peerId) !== entry) {
				return Promise.resolve();
			}
			if (entry.purgeGeneration !== currentPurgeGenerationOfPeer(peerId)) {
				pendingByPeerId.delete(peerId);
				return Promise.resolve();
			}
			lastPersistedAtByPeerId.set(peerId, now());
			const write = lockedFileSystem
				.writeJsonFileAtomic(
					entry.path,
					{
						schemaVersion: 1,
						persistentKanbanInstanceId: peerId,
						capturedAtEpochMs: entry.capturedAtEpochMs,
						dateKey: entry.dateKey,
						timeZone: entry.timeZone,
						workDayStartMinuteOfDay: entry.workDayStartMinuteOfDay,
						summary: entry.summary,
					} satisfies z.infer<typeof persistedTokenUsageSnapshotSchema>,
					{ fileMode: 0o600 },
				)
				.then(
					() => {
						if (pendingByPeerId.get(peerId) === entry) {
							pendingByPeerId.delete(peerId);
						}
					},
					() => {
						if (pendingByPeerId.get(peerId) === entry) {
							schedulePersist(peerId, persistIntervalMs);
						}
					},
				)
				.finally(() => writesInFlightByPeerId.get(peerId)?.delete(write));
			const writes = writesInFlightByPeerId.get(peerId) ?? new Set<Promise<void>>();
			writes.add(write);
			writesInFlightByPeerId.set(peerId, writes);
			return write;
		};

		const run = async (): Promise<void> => {
			while (true) {
				const purgesInFlight = purgesInFlightByPeerId.get(peerId);
				if (!purgesInFlight || purgesInFlight.size === 0) break;
				await Promise.allSettled([...purgesInFlight]);
				if (pendingByPeerId.get(peerId) !== entry) return;
				if (entry.purgeGeneration !== currentPurgeGenerationOfPeer(peerId)) {
					pendingByPeerId.delete(peerId);
					return;
				}
			}
			await startWriteIfStillCurrent();
		};

		const persistPromise = run().finally(() => {
			if (persistInFlightByEntry.get(entry) === persistPromise) {
				persistInFlightByEntry.delete(entry);
			}
		});
		persistInFlightByEntry.set(entry, persistPromise);
		return persistPromise;
	};

	return {
		currentPurgeGenerationOfPeer,
		record: (persistentKanbanInstanceId, input, purgeGenerationAtRequestStart) => {
			const path = snapshotPathOfPeer(storageDirectoryPath(), persistentKanbanInstanceId);
			if (!path) return;
			if (purgeGenerationAtRequestStart !== currentPurgeGenerationOfPeer(persistentKanbanInstanceId)) return;
			pendingByPeerId.set(persistentKanbanInstanceId, {
				peerId: persistentKanbanInstanceId,
				capturedAtEpochMs: input.capturedAtEpochMs ?? now(),
				dateKey: input.dateKey,
				timeZone: input.timeZone,
				workDayStartMinuteOfDay: input.workDayStartMinuteOfDay,
				summary: stripPeerAggregationFromSummary(input.summary),
				path,
				purgeGeneration: purgeGenerationAtRequestStart,
			});
			if (timerByPeerId.has(persistentKanbanInstanceId)) return;
			const sinceLastPersistMs = now() - (lastPersistedAtByPeerId.get(persistentKanbanInstanceId) ?? -Infinity);
			if (sinceLastPersistMs >= persistIntervalMs) {
				void persistNow(persistentKanbanInstanceId);
				return;
			}
			schedulePersist(persistentKanbanInstanceId, persistIntervalMs - sinceLastPersistMs);
		},
		read: async (persistentKanbanInstanceId) => {
			const purgeGenerationAtStart = currentPurgeGenerationOfPeer(persistentKanbanInstanceId);
			const pending = pendingByPeerId.get(persistentKanbanInstanceId);
			if (pending) {
				if (pending.purgeGeneration !== purgeGenerationAtStart) return null;
				return parseSnapshot(
					persistentKanbanInstanceId,
					pending.capturedAtEpochMs,
					pending.dateKey,
					pending.timeZone,
					pending.workDayStartMinuteOfDay,
					pending.summary,
				);
			}
			if ((purgesInFlightByPeerId.get(persistentKanbanInstanceId)?.size ?? 0) > 0) return null;
			const path = snapshotPathOfPeer(storageDirectoryPath(), persistentKanbanInstanceId);
			if (!path) return null;
			let text: string;
			try {
				text = await readFile(path, "utf8");
			} catch {
				return null;
			}
			// 读盘期间发生撤权或移除配对：放弃刚读出的旧文件，防止已清理数据回流。
			if (
				currentPurgeGenerationOfPeer(persistentKanbanInstanceId) !== purgeGenerationAtStart ||
				(purgesInFlightByPeerId.get(persistentKanbanInstanceId)?.size ?? 0) > 0
			) {
				return null;
			}
			let parsedJson: unknown;
			try {
				parsedJson = JSON.parse(text);
			} catch {
				return null;
			}
			const persisted = persistedTokenUsageSnapshotSchema.safeParse(parsedJson);
			if (!persisted.success || persisted.data.persistentKanbanInstanceId !== persistentKanbanInstanceId) {
				return null;
			}
			return parseSnapshot(
				persistentKanbanInstanceId,
				persisted.data.capturedAtEpochMs,
				persisted.data.dateKey,
				persisted.data.timeZone,
				persisted.data.workDayStartMinuteOfDay,
				persisted.data.summary,
			);
		},
		removeAllOfPeer: async (persistentKanbanInstanceId) => {
			purgeGenerationByPeerId.set(
				persistentKanbanInstanceId,
				currentPurgeGenerationOfPeer(persistentKanbanInstanceId) + 1,
			);
			pendingByPeerId.delete(persistentKanbanInstanceId);
			const timer = timerByPeerId.get(persistentKanbanInstanceId);
			if (timer) clearTimeout(timer);
			timerByPeerId.delete(persistentKanbanInstanceId);
			lastPersistedAtByPeerId.delete(persistentKanbanInstanceId);

			const directory = snapshotDirectoryOfPeer(storageDirectoryPath(), persistentKanbanInstanceId);
			if (!directory) return;
			const previousPurge = purgeTailByPeerId.get(persistentKanbanInstanceId) ?? Promise.resolve();
			const purges = purgesInFlightByPeerId.get(persistentKanbanInstanceId) ?? new Set<Promise<void>>();
			purgesInFlightByPeerId.set(persistentKanbanInstanceId, purges);
			let tail: Promise<void> | null = null;
			const purge = (async () => {
				await previousPurge;
				await Promise.all([...(writesInFlightByPeerId.get(persistentKanbanInstanceId) ?? [])]);
				await lockedFileSystem.removePath(directory, {
					lock: { type: "file", path: directory },
					recursive: true,
					force: true,
				});
			})().finally(() => {
				purges.delete(purge);
				if (purges.size === 0) {
					purgesInFlightByPeerId.delete(persistentKanbanInstanceId);
				}
				if (tail && purgeTailByPeerId.get(persistentKanbanInstanceId) === tail) {
					purgeTailByPeerId.delete(persistentKanbanInstanceId);
				}
			});
			purges.add(purge);
			tail = purge.catch(() => undefined);
			purgeTailByPeerId.set(persistentKanbanInstanceId, tail);
			await purge;
		},
		flush: async () => {
			await Promise.all([...pendingByPeerId.keys()].map((peerId) => persistNow(peerId)));
			await Promise.all([...writesInFlightByPeerId.values()].flatMap((writes) => [...writes]));
		},
	};
}

let sharedTokenUsageStore: PeerKanbanInstanceLastReadTokenUsageStore | null = null;
export function getPeerKanbanInstanceLastReadTokenUsageStore(): PeerKanbanInstanceLastReadTokenUsageStore {
	if (!sharedTokenUsageStore) {
		const store = createPeerKanbanInstanceLastReadTokenUsageStore();
		onPeerKanbanInstanceAccessTokenRejected((persistentKanbanInstanceId) => {
			void store.removeAllOfPeer(persistentKanbanInstanceId).catch(() => undefined);
		});
		sharedTokenUsageStore = store;
	}
	return sharedTokenUsageStore;
}
