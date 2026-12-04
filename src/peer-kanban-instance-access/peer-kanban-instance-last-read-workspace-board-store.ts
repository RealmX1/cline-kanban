import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type RuntimeWorkspaceStateResponse, runtimeWorkspaceStateResponseSchema } from "../core/api-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "./peer-kanban-instance-access-json-document-store";
import { onPeerKanbanInstanceAccessTokenRejected } from "./peer-kanban-instance-access-token-rejection-observation";

// 聚合方缓存「上次读到的远端看板」：所属实例离线时，浏览器与 CLI 仍能看到它的任务，并标明读取时间。
//
// - 只缓存真的读到过的看板：浏览器打开远端项目时的轮询，以及 CLI 经转发读到的 workspace.getState。没人看过的项目没有缓存，
//   离线时如实说没有，不为了攒缓存去定期拉所有项目的整板。
// - 缓存只用于展示。任何写操作仍须所属实例在线才能执行；离线时的写操作照常失败。
// - 本机观察到所属实例拒绝访问令牌（撤权）时删掉这个实例的全部缓存：撤权表达的是「不再给你看」，不能继续展示旧数据。
//   移除配对时同样删除。删除之前已经发出、删除之后才返回的读取不会把缓存写回（按对端的清理代次判定）。
// - 落盘按项目节流（两次写盘至少隔 PERSIST_INTERVAL_MS）。最新一份在写盘成功前一直留在内存里，读取先看内存；
//   写盘失败就留在内存里、隔一个节流间隔再写。runtime 在节流窗口内退出时，盘上那份最多旧这么久；读取时间按实际写下的那份标注。

const PERSIST_INTERVAL_MS = 30_000;

const persistedSnapshotSchema = z.object({
	schemaVersion: z.literal(1),
	qualifiedWorkspaceId: z.string(),
	capturedAtEpochMs: z.number(),
	workspaceState: z.unknown(),
});

export interface PeerKanbanInstanceLastReadWorkspaceBoard {
	qualifiedWorkspaceId: string;
	capturedAtEpochMs: number;
	// 已换成带限定的项目 ID，与浏览器在线时收到的看板同形。
	workspaceState: RuntimeWorkspaceStateResponse;
}

// 缓存文件在、却读不出来（权限、磁盘错误）：与「本机没有缓存过」不是一回事，调用方要能如实区分。
export class PeerKanbanInstanceLastReadWorkspaceBoardUnreadableError extends Error {}

export interface PeerKanbanInstanceLastReadWorkspaceBoardStore {
	// 发请求之前取一次，读到之后连同看板交给 record：两者之间发生过清理（撤权、移除配对）时这次读取作废。
	currentPurgeGenerationOfPeer: (persistentKanbanInstanceId: string) => number;
	// 记下一次成功读取（workspaceState 是已换成限定 ID 的看板）。不等写盘。
	record: (qualifiedWorkspaceId: string, workspaceState: unknown, purgeGenerationAtRequestStart: number) => void;
	// 没有缓存（或旧契约的缓存）时返回 null；缓存文件在但读不出来时抛 PeerKanbanInstanceLastReadWorkspaceBoardUnreadableError。
	read: (qualifiedWorkspaceId: string) => Promise<PeerKanbanInstanceLastReadWorkspaceBoard | null>;
	// 删除一个实例的全部缓存（撤权、移除配对）。等正在进行的写盘结束后再删。
	removeAllOfPeer: (persistentKanbanInstanceId: string) => Promise<void>;
	// 把节流中的最新一份立即写盘（测试用）。
	flush: () => Promise<void>;
}

interface PendingEntry {
	capturedAtEpochMs: number;
	workspaceState: unknown;
	// 记录时就定下路径：写盘可能晚于记录，届时的 HOME 不一定还是记录时那个（测试会换 HOME）。
	path: string;
	peerId: string;
	purgeGeneration: number;
}

function snapshotDirectoryOfPeer(storageDirectoryPath: string, persistentKanbanInstanceId: string): string {
	return join(storageDirectoryPath, "peer-workspace-board-snapshots", persistentKanbanInstanceId);
}

function snapshotPathFor(storageDirectoryPath: string, qualifiedWorkspaceId: string): string | null {
	const target = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
	if (!target) return null;
	// 文件名用 workspaceId 的摘要：workspaceId 来自对端，不拿它直接拼路径。
	const fileName = `${createHash("sha256").update(target.workspaceId).digest("hex").slice(0, 32)}.json`;
	return join(snapshotDirectoryOfPeer(storageDirectoryPath, target.persistentKanbanInstanceId), fileName);
}

function parseLastReadBoard(
	qualifiedWorkspaceId: string,
	capturedAtEpochMs: number,
	workspaceState: unknown,
): PeerKanbanInstanceLastReadWorkspaceBoard | null {
	// 契约变了、旧缓存读不了：按没有缓存处理，不让一份旧文件挡住页面。
	const parsed = runtimeWorkspaceStateResponseSchema.safeParse(workspaceState);
	return parsed.success ? { qualifiedWorkspaceId, capturedAtEpochMs, workspaceState: parsed.data } : null;
}

function isFileMissingError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

export function createPeerKanbanInstanceLastReadWorkspaceBoardStore(
	options: { storageDirectoryPath?: () => string; persistIntervalMs?: number } = {},
): PeerKanbanInstanceLastReadWorkspaceBoardStore {
	const storageDirectoryPath = options.storageDirectoryPath ?? getPeerKanbanInstanceAccessStorageDirectoryPath;
	const persistIntervalMs = options.persistIntervalMs ?? PERSIST_INTERVAL_MS;
	const pendingByQualifiedWorkspaceId = new Map<string, PendingEntry>();
	const timerByQualifiedWorkspaceId = new Map<string, NodeJS.Timeout>();
	const lastPersistedAtByQualifiedWorkspaceId = new Map<string, number>();
	const writesInFlightByPeerId = new Map<string, Set<Promise<void>>>();
	const purgesInFlightByPeerId = new Map<string, Set<Promise<void>>>();
	const purgeTailByPeerId = new Map<string, Promise<void>>();
	const persistInFlightByEntry = new WeakMap<PendingEntry, Promise<void>>();
	const purgeGenerationByPeerId = new Map<string, number>();
	const currentPurgeGenerationOfPeer = (peerId: string) => purgeGenerationByPeerId.get(peerId) ?? 0;

	const schedulePersist = (qualifiedWorkspaceId: string, delayMs: number) => {
		if (timerByQualifiedWorkspaceId.has(qualifiedWorkspaceId)) return;
		const timer = setTimeout(() => void persistNow(qualifiedWorkspaceId), delayMs);
		timer.unref();
		timerByQualifiedWorkspaceId.set(qualifiedWorkspaceId, timer);
	};

	const persistNow = (qualifiedWorkspaceId: string): Promise<void> => {
		const timer = timerByQualifiedWorkspaceId.get(qualifiedWorkspaceId);
		if (timer) clearTimeout(timer);
		timerByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
		const entry = pendingByQualifiedWorkspaceId.get(qualifiedWorkspaceId);
		if (!entry) return Promise.resolve();
		const existingPersist = persistInFlightByEntry.get(entry);
		if (existingPersist) return existingPersist;

		const startWriteIfStillCurrent = (): Promise<void> => {
			if (pendingByQualifiedWorkspaceId.get(qualifiedWorkspaceId) !== entry) {
				return Promise.resolve();
			}
			if (entry.purgeGeneration !== currentPurgeGenerationOfPeer(entry.peerId)) {
				pendingByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
				return Promise.resolve();
			}
			lastPersistedAtByQualifiedWorkspaceId.set(qualifiedWorkspaceId, Date.now());
			const write = lockedFileSystem
				.writeJsonFileAtomic(
					entry.path,
					{
						schemaVersion: 1,
						qualifiedWorkspaceId,
						capturedAtEpochMs: entry.capturedAtEpochMs,
						workspaceState: entry.workspaceState,
					} satisfies z.infer<typeof persistedSnapshotSchema>,
					{ fileMode: 0o600 },
				)
				.then(
					() => {
						// 写盘期间又记下了更新的一份：留着它，等下一次写盘。
						if (pendingByQualifiedWorkspaceId.get(qualifiedWorkspaceId) === entry) {
							pendingByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
						}
					},
					() => {
						// 写不进去：留在内存里，隔一个节流间隔再写；离线回落此时仍读得到这一份。
						if (pendingByQualifiedWorkspaceId.get(qualifiedWorkspaceId) === entry) {
							schedulePersist(qualifiedWorkspaceId, persistIntervalMs);
						}
					},
				)
				.finally(() => writesInFlightByPeerId.get(entry.peerId)?.delete(write));
			const writes = writesInFlightByPeerId.get(entry.peerId) ?? new Set<Promise<void>>();
			writes.add(write);
			writesInFlightByPeerId.set(entry.peerId, writes);
			return write;
		};

		const run = async (): Promise<void> => {
			// 等该对端仍在收尾的删目录操作全部结束再写盘，避免新代次写出的快照被并发/尾随的旧删目录抹掉。
			// 注意：此时尚未把本次写盘记入 writesInFlightByPeerId，不会与 removeAllOfPeer 等写盘形成死锁。
			while (true) {
				const purgesInFlight = purgesInFlightByPeerId.get(entry.peerId);
				if (!purgesInFlight || purgesInFlight.size === 0) break;
				await Promise.allSettled([...purgesInFlight]);
				if (pendingByQualifiedWorkspaceId.get(qualifiedWorkspaceId) !== entry) return;
				if (entry.purgeGeneration !== currentPurgeGenerationOfPeer(entry.peerId)) {
					pendingByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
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
		record: (qualifiedWorkspaceId, workspaceState, purgeGenerationAtRequestStart) => {
			const target = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			const path = snapshotPathFor(storageDirectoryPath(), qualifiedWorkspaceId);
			if (!target || !path) return;
			// 请求发出之后清理过：这份看板是撤权或移除配对之前就在路上的，不能写回。
			if (purgeGenerationAtRequestStart !== currentPurgeGenerationOfPeer(target.persistentKanbanInstanceId)) return;
			pendingByQualifiedWorkspaceId.set(qualifiedWorkspaceId, {
				capturedAtEpochMs: Date.now(),
				workspaceState,
				path,
				peerId: target.persistentKanbanInstanceId,
				purgeGeneration: purgeGenerationAtRequestStart,
			});
			if (timerByQualifiedWorkspaceId.has(qualifiedWorkspaceId)) return;
			const sinceLastPersistMs = Date.now() - (lastPersistedAtByQualifiedWorkspaceId.get(qualifiedWorkspaceId) ?? 0);
			if (sinceLastPersistMs >= persistIntervalMs) {
				void persistNow(qualifiedWorkspaceId);
				return;
			}
			schedulePersist(qualifiedWorkspaceId, persistIntervalMs - sinceLastPersistMs);
		},
		read: async (qualifiedWorkspaceId) => {
			const pending = pendingByQualifiedWorkspaceId.get(qualifiedWorkspaceId);
			if (pending)
				return parseLastReadBoard(qualifiedWorkspaceId, pending.capturedAtEpochMs, pending.workspaceState);
			const target = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			if (!target) return null;
			// 撤权或移除配对触发的删目录还在收尾时，盘上残留的是待删旧快照，不再对外返回。
			if ((purgesInFlightByPeerId.get(target.persistentKanbanInstanceId)?.size ?? 0) > 0) return null;
			const path = snapshotPathFor(storageDirectoryPath(), qualifiedWorkspaceId);
			if (!path) return null;
			let text: string;
			try {
				text = await readFile(path, "utf8");
			} catch (error) {
				if (isFileMissingError(error)) return null;
				throw new PeerKanbanInstanceLastReadWorkspaceBoardUnreadableError(
					`本机缓存的旧看板读不出来：${error instanceof Error ? error.message : String(error)}`,
				);
			}
			let parsedJson: unknown;
			try {
				parsedJson = JSON.parse(text);
			} catch {
				// 写到一半的残缺文件（原子写不会留下，但旧版本可能）：按没有缓存处理。
				return null;
			}
			const persisted = persistedSnapshotSchema.safeParse(parsedJson);
			if (!persisted.success || persisted.data.qualifiedWorkspaceId !== qualifiedWorkspaceId) return null;
			return parseLastReadBoard(
				qualifiedWorkspaceId,
				persisted.data.capturedAtEpochMs,
				persisted.data.workspaceState,
			);
		},
		removeAllOfPeer: async (persistentKanbanInstanceId) => {
			// 先换代：此刻之前发出、之后才返回的读取一律不再记录。
			purgeGenerationByPeerId.set(
				persistentKanbanInstanceId,
				currentPurgeGenerationOfPeer(persistentKanbanInstanceId) + 1,
			);
			for (const [qualifiedWorkspaceId, entry] of [...pendingByQualifiedWorkspaceId]) {
				if (entry.peerId !== persistentKanbanInstanceId) continue;
				pendingByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
				const timer = timerByQualifiedWorkspaceId.get(qualifiedWorkspaceId);
				if (timer) clearTimeout(timer);
				timerByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
			}
			const previousPurge = purgeTailByPeerId.get(persistentKanbanInstanceId) ?? Promise.resolve();
			const directory = snapshotDirectoryOfPeer(storageDirectoryPath(), persistentKanbanInstanceId);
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
			await Promise.all([...pendingByQualifiedWorkspaceId.keys()].map((id) => persistNow(id)));
			await Promise.all([...writesInFlightByPeerId.values()].flatMap((writes) => [...writes]));
		},
	};
}

// runtime 进程内唯一的一份：状态流轮询、tRPC 转发、撤权观察与「移除配对」共用。
// 创建时就登记撤权观察：任何路径发现已存令牌被拒，都删掉这个实例的看板缓存。
let sharedStore: PeerKanbanInstanceLastReadWorkspaceBoardStore | null = null;
export function getPeerKanbanInstanceLastReadWorkspaceBoardStore(): PeerKanbanInstanceLastReadWorkspaceBoardStore {
	if (!sharedStore) {
		const store = createPeerKanbanInstanceLastReadWorkspaceBoardStore();
		onPeerKanbanInstanceAccessTokenRejected((persistentKanbanInstanceId) => {
			void store.removeAllOfPeer(persistentKanbanInstanceId).catch(() => undefined);
		});
		sharedStore = store;
	}
	return sharedStore;
}
