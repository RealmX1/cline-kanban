import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { type RuntimeWorkspaceStateResponse, runtimeWorkspaceStateResponseSchema } from "../core/api-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "./peer-kanban-instance-access-json-document-store";

// 聚合方缓存「上次读到的远端看板」：所属实例离线时，浏览器与 CLI 仍能看到它的任务，并标明读取时间。
//
// - 只缓存真的读到过的看板：浏览器打开远端项目时的轮询，以及 CLI 经转发读到的 workspace.getState。没人看过的项目没有缓存，
//   离线时如实说没有，不为了攒缓存去定期拉所有项目的整板。
// - 缓存只用于展示。任何写操作仍须所属实例在线才能执行；离线时的写操作照常失败。
// - 所属实例拒绝了访问令牌（撤权）时删掉这个实例的全部缓存：撤权表达的是「不再给你看」，不能继续展示旧数据。
//   移除配对时同样删除。
// - 落盘按项目节流（两次写盘至少隔 PERSIST_INTERVAL_MS），期间只保留最新一份在内存里，下一次写盘写它。
//   runtime 在节流窗口内退出时，盘上那份最多旧这么久；读取时间按实际写下的那份标注。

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

export interface PeerKanbanInstanceLastReadWorkspaceBoardStore {
	// 记下一次成功读取（workspaceState 是已换成限定 ID 的看板）。不等写盘；写盘失败只是下次离线时少一份旧数据。
	record: (qualifiedWorkspaceId: string, workspaceState: unknown) => void;
	read: (qualifiedWorkspaceId: string) => Promise<PeerKanbanInstanceLastReadWorkspaceBoard | null>;
	// 删除一个实例的全部缓存（撤权、移除配对）。等正在进行的写盘结束后再删，删完不会被迟到的写盘重新写回。
	removeAllOfPeer: (persistentKanbanInstanceId: string) => Promise<void>;
	// 测试与退出前：把节流中的最新一份立即写盘。
	flush: () => Promise<void>;
}

interface PendingEntry {
	capturedAtEpochMs: number;
	workspaceState: unknown;
	// 记录时就定下路径：写盘可能晚于记录，届时的 HOME 不一定还是记录时那个（测试会换 HOME）。
	path: string;
	peerId: string;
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

export function createPeerKanbanInstanceLastReadWorkspaceBoardStore(
	options: { storageDirectoryPath?: () => string; persistIntervalMs?: number } = {},
): PeerKanbanInstanceLastReadWorkspaceBoardStore {
	const storageDirectoryPath = options.storageDirectoryPath ?? getPeerKanbanInstanceAccessStorageDirectoryPath;
	const persistIntervalMs = options.persistIntervalMs ?? PERSIST_INTERVAL_MS;
	const pendingByQualifiedWorkspaceId = new Map<string, PendingEntry>();
	const timerByQualifiedWorkspaceId = new Map<string, NodeJS.Timeout>();
	const lastPersistedAtByQualifiedWorkspaceId = new Map<string, number>();
	const writesInFlightByPeerId = new Map<string, Set<Promise<void>>>();

	const persistNow = (qualifiedWorkspaceId: string): Promise<void> => {
		const timer = timerByQualifiedWorkspaceId.get(qualifiedWorkspaceId);
		if (timer) clearTimeout(timer);
		timerByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
		const entry = pendingByQualifiedWorkspaceId.get(qualifiedWorkspaceId);
		if (!entry) return Promise.resolve();
		pendingByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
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
			.catch(() => undefined)
			.finally(() => writesInFlightByPeerId.get(entry.peerId)?.delete(write));
		const writes = writesInFlightByPeerId.get(entry.peerId) ?? new Set<Promise<void>>();
		writes.add(write);
		writesInFlightByPeerId.set(entry.peerId, writes);
		return write;
	};

	return {
		record: (qualifiedWorkspaceId, workspaceState) => {
			const target = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
			const path = snapshotPathFor(storageDirectoryPath(), qualifiedWorkspaceId);
			if (!target || !path) return;
			pendingByQualifiedWorkspaceId.set(qualifiedWorkspaceId, {
				capturedAtEpochMs: Date.now(),
				workspaceState,
				path,
				peerId: target.persistentKanbanInstanceId,
			});
			if (timerByQualifiedWorkspaceId.has(qualifiedWorkspaceId)) return;
			const sinceLastPersistMs = Date.now() - (lastPersistedAtByQualifiedWorkspaceId.get(qualifiedWorkspaceId) ?? 0);
			if (sinceLastPersistMs >= persistIntervalMs) {
				void persistNow(qualifiedWorkspaceId);
				return;
			}
			const timer = setTimeout(() => void persistNow(qualifiedWorkspaceId), persistIntervalMs - sinceLastPersistMs);
			timer.unref();
			timerByQualifiedWorkspaceId.set(qualifiedWorkspaceId, timer);
		},
		read: async (qualifiedWorkspaceId) => {
			const pending = pendingByQualifiedWorkspaceId.get(qualifiedWorkspaceId);
			if (pending)
				return parseLastReadBoard(qualifiedWorkspaceId, pending.capturedAtEpochMs, pending.workspaceState);
			const path = snapshotPathFor(storageDirectoryPath(), qualifiedWorkspaceId);
			if (!path) return null;
			try {
				const persisted = persistedSnapshotSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
				if (!persisted.success || persisted.data.qualifiedWorkspaceId !== qualifiedWorkspaceId) return null;
				return parseLastReadBoard(
					qualifiedWorkspaceId,
					persisted.data.capturedAtEpochMs,
					persisted.data.workspaceState,
				);
			} catch {
				return null;
			}
		},
		removeAllOfPeer: async (persistentKanbanInstanceId) => {
			// 删除之前记下、尚未写盘的条目一律作废；删除之后再读成功的看板说明访问已恢复，照常记录。
			for (const [qualifiedWorkspaceId, entry] of [...pendingByQualifiedWorkspaceId]) {
				if (entry.peerId !== persistentKanbanInstanceId) continue;
				pendingByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
				const timer = timerByQualifiedWorkspaceId.get(qualifiedWorkspaceId);
				if (timer) clearTimeout(timer);
				timerByQualifiedWorkspaceId.delete(qualifiedWorkspaceId);
			}
			await Promise.all([...(writesInFlightByPeerId.get(persistentKanbanInstanceId) ?? [])]);
			const directory = snapshotDirectoryOfPeer(storageDirectoryPath(), persistentKanbanInstanceId);
			await lockedFileSystem.removePath(directory, {
				lock: { type: "file", path: directory },
				recursive: true,
				force: true,
			});
		},
		flush: async () => {
			await Promise.all([...pendingByQualifiedWorkspaceId.keys()].map((id) => persistNow(id)));
			await Promise.all([...writesInFlightByPeerId.values()].flatMap((writes) => [...writes]));
		},
	};
}

// runtime 进程内唯一的一份：状态流轮询、tRPC 转发与「移除配对」共用。
let sharedStore: PeerKanbanInstanceLastReadWorkspaceBoardStore | null = null;
export function getPeerKanbanInstanceLastReadWorkspaceBoardStore(): PeerKanbanInstanceLastReadWorkspaceBoardStore {
	sharedStore ??= createPeerKanbanInstanceLastReadWorkspaceBoardStore();
	return sharedStore;
}
