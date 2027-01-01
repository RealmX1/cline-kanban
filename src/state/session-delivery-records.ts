import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import type { QueuedTaskPromptDeliveryEntry } from "../core/api-contract";
import {
	getQueuedTaskPromptDeliveryHistoryArchivePath,
	readQueuedTaskPromptDeliveryHistoryPage,
} from "./queued-task-prompt-delivery-history-archive";
import {
	getWorkspaceQueuedTaskPromptDeliveriesPath,
	readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus,
} from "./queued-task-prompt-delivery-store";

type Entry = QueuedTaskPromptDeliveryEntry;

async function revision(path: string) {
	try {
		const file = await stat(path, { bigint: true });
		return [file.dev, file.ino, file.size, file.ctimeNs, file.mtimeNs].join("-");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
		throw error;
	}
}

// 同一次搜索可能涉及数百个会话。仅缓存少量热快照的读取，身份随原子换代变化，绝不按时间猜测仍然有效。
const hotFiles = new Map<string, ReturnType<typeof readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus>>();
const hotEntryDigests = new WeakMap<Entry[], string>();
async function readHot(workspaceId: string) {
	const path = getWorkspaceQueuedTaskPromptDeliveriesPath(workspaceId);
	const key = `${path}\0${await revision(path)}`;
	let promise = hotFiles.get(key);
	if (!promise) {
		promise = readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus(workspaceId);
		if (hotFiles.size >= 4) hotFiles.delete(hotFiles.keys().next().value ?? "");
		hotFiles.set(key, promise);
	}
	try {
		const result = await promise;
		if (result.filePresentButUnreadable) hotFiles.delete(key);
		return result;
	} catch (error) {
		hotFiles.delete(key);
		throw error;
	}
}

export async function sessionDeliveryRevision(workspaceId: string, sessionId: string): Promise<string> {
	const archivePath = getQueuedTaskPromptDeliveryHistoryArchivePath(workspaceId, sessionId);
	const [hot, archive] = await Promise.all([readHot(workspaceId), revision(archivePath)]);
	if (hot.filePresentButUnreadable) throw new Error("无法读取投递登记");
	const entries = hot.snapshot.entriesByTaskId[sessionId];
	let digest = entries && hotEntryDigests.get(entries);
	if (entries && digest === undefined) {
		const relevant = entries
			.filter((entry) => entry.deliveryAttemptCount > 0)
			.sort((a, b) => a.queueEntryId.localeCompare(b.queueEntryId));
		const hash = createHash("sha256");
		for (const entry of relevant) {
			const meta = entry.managedDelivery;
			hash.update(
				JSON.stringify([
					entry.queueEntryId,
					entry.workspaceTaskId,
					entry.targetTaskCreatedAt,
					entry.text,
					entry.provenance,
					entry.contextPrefix,
					entry.startupWireSha256,
					entry.mergedDeliveryIds,
					entry.dispatchIdempotencyKey,
					entry.enqueuedAt,
					entry.deliveryAttemptCount,
					entry.lastAttemptedAt,
					entry.settledAt,
					entry.deliveryState,
					entry.targetNativeSessionId,
					meta?.targetNativeSessionId,
					meta?.messageType,
					meta?.deliveryStrategy,
					meta?.terminalDeliveryReceipt,
					meta?.matchedHumanNativeInput,
					entry.programmaticInjectionLedgerReceiptLink?.waitTarget,
					entry.programmaticInjectionLedgerReceiptLink?.settledTerminalDeliveryReceipt,
				]),
			);
		}
		digest = relevant.length ? hash.digest("hex") : "";
		hotEntryDigests.set(entries, digest);
	}
	return createHash("sha256")
		.update(archive)
		.update(digest ?? "")
		.digest("hex");
}

/** 按会话、投递 ID 对热记录和只追加归档去重。保留失败项用于排除可疑输入，不能当作送达证据。 */
export async function readSessionDeliveryRecords(workspaceId: string, sessionIds: Iterable<string>) {
	const entries: Entry[] = [];
	let unreadableReason: string | null = null;
	try {
		const hot = await readHot(workspaceId);
		if (hot.filePresentButUnreadable) unreadableReason = "看板的投递登记文件在，但读不出来";
		for (const sessionId of new Set(sessionIds)) {
			const byId = new Map<string, Entry>();
			for (const entry of hot.snapshot.entriesByTaskId[sessionId] ?? [])
				if (entry.taskId === sessionId) byId.set(entry.queueEntryId, entry);
			// 归档读取会按 ID 取最后一次改判；整文件解析一次，沿用原话索引每会话一万条的上限。
			const history = await readQueuedTaskPromptDeliveryHistoryPage({
				workspaceId,
				taskId: sessionId,
				limit: 10_000,
			});
			for (const { entry } of history.records)
				if (entry.taskId === sessionId && !byId.has(entry.queueEntryId)) byId.set(entry.queueEntryId, entry);
			if (history.nextCursor) unreadableReason ??= "投递归档太长，没有读完";
			entries.push(...byId.values());
		}
	} catch (error) {
		unreadableReason = `读投递登记出错：${error instanceof Error ? error.message : String(error)}`;
	}
	return { entries, unreadableReason };
}
