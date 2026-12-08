import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { z } from "zod";
import { type NativeTranscriptReadHandle, openCodexTranscriptReadSource } from "./codex-transcript-read-source";

const TRANSCRIPT_PREFIX_HASH_CHUNK_BYTES = 1024 * 1024;
const TRANSCRIPT_NEWLINE_SCAN_CHUNK_BYTES = 64 * 1024;
const PREFIX_HASH_MEMO_MIN_BYTES = 256 * 1024;
const PREFIX_HASH_MEMO_MAX_ENTRIES = 128;
const PREFIX_HASH_EDGE_SAMPLE_BYTES = 64;
const PREFIX_HASH_MEMO_RECENT_WRITE_COOLDOWN_MS = 1000;

interface PrefixHashMemoEntry {
	sha256: string;
	edgeSampleHex: string | null;
}

const prefixHashLruMemo = new Map<string, PrefixHashMemoEntry>();

function touchPrefixHashMemo(key: string): PrefixHashMemoEntry | undefined {
	const existing = prefixHashLruMemo.get(key);
	if (!existing) return undefined;
	prefixHashLruMemo.delete(key);
	prefixHashLruMemo.set(key, existing);
	return existing;
}

function storePrefixHashMemo(key: string, entry: PrefixHashMemoEntry): void {
	if (prefixHashLruMemo.has(key)) {
		prefixHashLruMemo.delete(key);
	}
	prefixHashLruMemo.set(key, entry);
	while (prefixHashLruMemo.size > PREFIX_HASH_MEMO_MAX_ENTRIES) {
		const oldestKey = prefixHashLruMemo.keys().next().value;
		if (oldestKey === undefined) break;
		prefixHashLruMemo.delete(oldestKey);
	}
}

async function readPrefixEdgeSampleHex(
	handle: NativeTranscriptReadHandle,
	endByteOffset: number,
): Promise<string | null> {
	if (handle.streamingRangeReads || endByteOffset < PREFIX_HASH_EDGE_SAMPLE_BYTES * 2) {
		return null;
	}
	const head = Buffer.allocUnsafe(PREFIX_HASH_EDGE_SAMPLE_BYTES);
	const tail = Buffer.allocUnsafe(PREFIX_HASH_EDGE_SAMPLE_BYTES);
	const headRead = await handle.read(head, 0, PREFIX_HASH_EDGE_SAMPLE_BYTES, 0);
	const tailRead = await handle.read(
		tail,
		0,
		PREFIX_HASH_EDGE_SAMPLE_BYTES,
		endByteOffset - PREFIX_HASH_EDGE_SAMPLE_BYTES,
	);
	if (headRead.bytesRead !== PREFIX_HASH_EDGE_SAMPLE_BYTES || tailRead.bytesRead !== PREFIX_HASH_EDGE_SAMPLE_BYTES) {
		throw new NativeTranscriptSnapshotInvalidError();
	}
	return `${head.toString("hex")}:${tail.toString("hex")}`;
}
export const nativeTranscriptFilePrefixSnapshotSchema = z.object({
	deviceId: z.number(),
	inodeId: z.number(),
	createdAtMs: z.number(),
	endByteOffset: z.number().int().nonnegative(),
	observedFileByteLength: z.number().int().nonnegative().optional(),
	prefixSha256: z.string().regex(/^[a-f0-9]{64}$/),
	codexLogicalContent: z.literal(true).optional(),
});
type NativeTranscriptFilePrefixSnapshot = z.infer<typeof nativeTranscriptFilePrefixSnapshotSchema>;

export class NativeTranscriptSnapshotInvalidError extends Error {
	constructor() {
		super("会话快照的来源已被替换、截断或改写，请刷新到最新后重试。");
	}
}

function matchesSnapshotFile(metadata: Stats, snapshot: NativeTranscriptFilePrefixSnapshot): boolean {
	return (
		metadata.isFile() &&
		metadata.dev === snapshot.deviceId &&
		metadata.ino === snapshot.inodeId &&
		metadata.birthtimeMs === snapshot.createdAtMs &&
		metadata.size >= snapshot.endByteOffset
	);
}

async function hashTranscriptFilePrefixUncached(
	handle: NativeTranscriptReadHandle,
	endByteOffset: number,
): Promise<string> {
	if (handle.hashPrefix) return handle.hashPrefix(endByteOffset);
	const hash = createHash("sha256");
	if (endByteOffset === 0) return hash.digest("hex");
	const chunk = Buffer.alloc(Math.min(TRANSCRIPT_PREFIX_HASH_CHUNK_BYTES, endByteOffset));
	for (let position = 0; position < endByteOffset; ) {
		const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, endByteOffset - position), position);
		if (bytesRead === 0) throw new NativeTranscriptSnapshotInvalidError();
		hash.update(chunk.subarray(0, bytesRead));
		position += bytesRead;
	}
	return hash.digest("hex");
}

async function hashTranscriptFilePrefix(handle: NativeTranscriptReadHandle, endByteOffset: number): Promise<string> {
	if (endByteOffset < PREFIX_HASH_MEMO_MIN_BYTES) {
		return hashTranscriptFilePrefixUncached(handle, endByteOffset);
	}
	const metadata = await handle.stat();
	if (metadata.size < endByteOffset) {
		throw new NativeTranscriptSnapshotInvalidError();
	}
	// 刚写入的活跃文件（mtime 距今不足 1s）跳过前缀哈希内存缓存，避免粗粒度 mtime 同 tick 原地覆写误命中。
	if (Math.abs(Date.now() - metadata.mtimeMs) < PREFIX_HASH_MEMO_RECENT_WRITE_COOLDOWN_MS) {
		return hashTranscriptFilePrefixUncached(handle, endByteOffset);
	}
	const memoKey = `${metadata.dev}:${metadata.ino}:${metadata.birthtimeMs}:${metadata.mtimeMs}:${metadata.ctimeMs}:${metadata.size}:${endByteOffset}:${Boolean(handle.hashPrefix)}`;
	const edgeSampleHex = await readPrefixEdgeSampleHex(handle, endByteOffset);
	const cached = touchPrefixHashMemo(memoKey);
	if (cached && cached.edgeSampleHex === edgeSampleHex) {
		return cached.sha256;
	}
	const sha256 = await hashTranscriptFilePrefixUncached(handle, endByteOffset);
	const metadataAfter = await handle.stat();
	if (
		metadataAfter.dev === metadata.dev &&
		metadataAfter.ino === metadata.ino &&
		metadataAfter.birthtimeMs === metadata.birthtimeMs &&
		metadataAfter.mtimeMs === metadata.mtimeMs &&
		metadataAfter.ctimeMs === metadata.ctimeMs &&
		metadataAfter.size === metadata.size
	) {
		storePrefixHashMemo(memoKey, { sha256, edgeSampleHex });
	}
	return sha256;
}

export async function findLastCompleteTranscriptLineEndByteOffset(
	handle: NativeTranscriptReadHandle,
	maxEndByteOffset?: number,
): Promise<number> {
	const metadata = await handle.stat();
	let endByteOffset = maxEndByteOffset ?? metadata.size;
	if (endByteOffset > metadata.size) throw new NativeTranscriptSnapshotInvalidError();
	const chunk = Buffer.alloc(TRANSCRIPT_NEWLINE_SCAN_CHUNK_BYTES);
	while (endByteOffset > 0) {
		const start = Math.max(0, endByteOffset - chunk.length);
		const length = endByteOffset - start;
		const { bytesRead } = await handle.read(chunk, 0, length, start);
		if (bytesRead !== length) throw new NativeTranscriptSnapshotInvalidError();
		const newlineIndex = chunk.subarray(0, bytesRead).lastIndexOf(10);
		if (newlineIndex >= 0) {
			return start + newlineIndex + 1;
		}
		endByteOffset = start;
	}
	return 0;
}

export async function captureNativeTranscriptFilePrefixSnapshot(
	handle: NativeTranscriptReadHandle,
	fixedEndByteOffset?: number,
	codexLogicalContent = false,
) {
	const metadata = await handle.stat();
	let endByteOffset = fixedEndByteOffset ?? metadata.size;
	if (endByteOffset > metadata.size) throw new NativeTranscriptSnapshotInvalidError();
	if (fixedEndByteOffset !== undefined && endByteOffset > 0) {
		const boundary = Buffer.alloc(1);
		await handle.read(boundary, 0, 1, endByteOffset - 1);
		if (boundary[0] !== 10) throw new NativeTranscriptSnapshotInvalidError();
	}
	// 原生进程可能尚未写完最后一行；只有 LF 之前的完整记录属于当前快照。
	if (fixedEndByteOffset === undefined) {
		endByteOffset = await findLastCompleteTranscriptLineEndByteOffset(handle, endByteOffset);
	}
	return {
		deviceId: metadata.dev,
		inodeId: metadata.ino,
		createdAtMs: metadata.birthtimeMs,
		endByteOffset,
		observedFileByteLength: metadata.size,
		prefixSha256: await hashTranscriptFilePrefix(handle, endByteOffset),
		...(codexLogicalContent ? { codexLogicalContent: true as const } : {}),
	};
}

export async function assertNativeTranscriptFilePrefixSnapshot(
	handle: NativeTranscriptReadHandle,
	path: string,
	snapshot: NativeTranscriptFilePrefixSnapshot,
	allowEquivalentCodexContent = false,
): Promise<void> {
	if (allowEquivalentCodexContent || snapshot.codexLogicalContent) {
		const handleStats = await handle.stat();
		if (
			handleStats.size < snapshot.endByteOffset ||
			(await hashTranscriptFilePrefix(handle, snapshot.endByteOffset)) !== snapshot.prefixSha256
		)
			throw new NativeTranscriptSnapshotInvalidError();
		// 未压缩普通 .jsonl：若哈希前后路径仍指向同一物理 inode 且未发生任何写入（dev/ino/birthtime/mtime/ctime/size 均未变），
		// 直接复用刚完成的哈希结论，避免对同一个未压缩大文件重开再做第二遍全量 SHA-256。
		// 哈希期间若发生任何写入（含同长原位改写，POSIX ctimeMs 无法被普通进程 utimes 伪造）、路径切换为 .jsonl.zst 或 inode 变化，
		// 一律回退到 openCodexTranscriptReadSource 复核最新逻辑内容。
		const isUncompressedPlainHandle = !handle.hashPrefix && !handle.nativePath?.endsWith(".jsonl.zst");
		if (isUncompressedPlainHandle && handleStats.isFile() && handleStats.ino !== 0) {
			try {
				const pathStats = await stat(path);
				if (
					pathStats.isFile() &&
					pathStats.dev === handleStats.dev &&
					pathStats.ino === handleStats.ino &&
					pathStats.birthtimeMs === handleStats.birthtimeMs &&
					pathStats.mtimeMs === handleStats.mtimeMs &&
					pathStats.ctimeMs === handleStats.ctimeMs &&
					pathStats.size === handleStats.size &&
					pathStats.size >= snapshot.endByteOffset
				) {
					return;
				}
			} catch {
				// 路径可能已切换为 .jsonl.zst 或被替换，回退至逻辑内容核验。
			}
		}
		const current = await openCodexTranscriptReadSource(path, undefined, "history_pagination");
		try {
			if (
				(await current.stat()).size < snapshot.endByteOffset ||
				(await hashTranscriptFilePrefix(current, snapshot.endByteOffset)) !== snapshot.prefixSha256
			)
				throw new NativeTranscriptSnapshotInvalidError();
		} finally {
			await current.close();
		}
		return;
	}
	if (
		!matchesSnapshotFile(await handle.stat(), snapshot) ||
		!matchesSnapshotFile(await stat(path), snapshot) ||
		(await hashTranscriptFilePrefix(handle, snapshot.endByteOffset)) !== snapshot.prefixSha256
	)
		throw new NativeTranscriptSnapshotInvalidError();
	if (!matchesSnapshotFile(await handle.stat(), snapshot) || !matchesSnapshotFile(await stat(path), snapshot))
		throw new NativeTranscriptSnapshotInvalidError();
}
