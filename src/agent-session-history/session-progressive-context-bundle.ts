import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readdir, realpath, rm, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
	materializeProgressiveContextBundle,
	type ProgressiveContextBundleManifest,
} from "deterministic-session-context-core/bundle";
import type { ProjectionOptions, SessionExtractionTrace } from "deterministic-session-context-core/core";
import { decompressStream } from "zstd-stream";
import {
	type ActivityGroupTimelineNode,
	buildAgentConversationTimelineNodes,
	type SecondaryTimelineItem,
} from "../agent-conversation/agent-conversation-timeline-grouping";
import type {
	MessageProvenance,
	RuntimeTaskChatMessage,
	RuntimeTaskConversationHistoryBodyLocator,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import {
	getSessionProgressiveContextBundlesRootDirectoryPath,
	resolveValidatedExtractedContextBundleDirectoryPath,
} from "../state/extracted-context-bundle-path-guard";
import { parseTranscriptJsonRecord, readTranscriptRecord } from "./bounded-agent-transcript-reader";
import {
	parseTranscriptToSessionExtractionTrace,
	toSessionContextCoreHarnessKind,
} from "./session-context-core-transcript-bridge";
import { loadSessionProvenance, type SessionProvenance } from "./session-provenance";
import {
	pruneTreeStructuredTranscriptJsonlToActiveBranch,
	readVerifiedCanonicalSessionTranscriptFromSummary,
} from "./verified-canonical-session-transcript-reader";

export const DEFAULT_EXTRACTED_CONTEXT_PROFILE = "progressive_v2_condensed_default";
const MAX_READABLE_TRANSCRIPT_BYTES = 32 * 1024 * 1024; // 32 MiB safety cap

export { getSessionProgressiveContextBundlesRootDirectoryPath, resolveValidatedExtractedContextBundleDirectoryPath };

export async function removeReadOnlyProgressiveContextBundleDirectory(directoryPath: string): Promise<void> {
	const restoreWritable = async (dir: string): Promise<void> => {
		try {
			await chmod(dir, 0o700);
		} catch {
			return;
		}
		let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }> = [];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				await restoreWritable(full);
			} else if (entry.isFile()) {
				await chmod(full, 0o600).catch(() => undefined);
			}
		}
	};
	await restoreWritable(directoryPath);
	await rm(directoryPath, { recursive: true, force: true }).catch(() => undefined);
}

export function buildSideSessionProgressiveContextBundleDirectoryPath(input: {
	workspaceId: string;
	taskId: string;
	bundleId?: string;
}): string {
	return join(
		getSessionProgressiveContextBundlesRootDirectoryPath(),
		encodeURIComponent(input.workspaceId),
		encodeURIComponent(input.taskId),
		input.bundleId ?? randomUUID(),
	);
}

export interface CanonicalSessionTranscriptReadResult {
	jsonlText: string;
	inheritedLineCount?: number;
	agentId: string;
	nativeSessionId: string | null;
	sourceFilePaths: string[];
	totalBytes: number;
	truncated: boolean;
	omittedPrefixBytes: number;
	missingHistoryNotices: string[];
}

const ZSTD_MAGIC_BYTES = [0x28, 0xb5, 0x2f, 0xfd] as const;

export function hasZstdMagicBytes(buffer: Buffer): boolean {
	return (
		buffer.length >= 4 &&
		buffer[0] === ZSTD_MAGIC_BYTES[0] &&
		buffer[1] === ZSTD_MAGIC_BYTES[1] &&
		buffer[2] === ZSTD_MAGIC_BYTES[2] &&
		buffer[3] === ZSTD_MAGIC_BYTES[3]
	);
}

export async function isZstdCompressedFile(filePath: string): Promise<boolean> {
	const handle = await open(filePath, "r");
	try {
		const header = Buffer.alloc(4);
		const { bytesRead } = await handle.read(header, 0, 4, 0);
		return bytesRead === 4 && hasZstdMagicBytes(header);
	} finally {
		await handle.close();
	}
}

function sliceTailBufferToUtf8Jsonl(
	buffer: Buffer,
	wasHeadTruncated: boolean,
): { text: string; extraSkippedBytes: number } {
	if (!wasHeadTruncated) {
		return { text: buffer.toString("utf8"), extraSkippedBytes: 0 };
	}
	const nlIdx = buffer.indexOf(10);
	if (nlIdx < 0) {
		return { text: "", extraSkippedBytes: buffer.length };
	}
	const start = nlIdx + 1;
	return { text: buffer.subarray(start).toString("utf8"), extraSkippedBytes: start };
}

/**
 * 读取可能是明文或 Zstandard 压缩（按 4 字节魔数识别，不依赖 `.zst` 扩展名）的转录文件，
 * 支持可选的逻辑字节上限 `endByteOffset` 与保留尾部的最大字节预算 `maxBytes`。
 */
export async function readTranscriptTailMaybeCompressed(input: {
	filePath: string;
	maxBytes?: number;
	endByteOffset?: number | null;
	abortSignal?: AbortSignal;
}): Promise<{ text: string; logicalEndBytes: number; truncated: boolean; omittedPrefixBytes: number } | null> {
	input.abortSignal?.throwIfAborted();
	const maxBytes = input.maxBytes ?? MAX_READABLE_TRANSCRIPT_BYTES;
	const compressed = await isZstdCompressedFile(input.filePath);
	if (!compressed) {
		const handle = await open(input.filePath, "r");
		try {
			const fileStat = await handle.stat();
			const effectiveEnd =
				input.endByteOffset != null ? Math.min(fileStat.size, Math.max(0, input.endByteOffset)) : fileStat.size;
			if (effectiveEnd <= 0) return null;
			const bytesToRead = Math.min(effectiveEnd, maxBytes);
			const startOffset = effectiveEnd - bytesToRead;
			const buffer = Buffer.allocUnsafe(bytesToRead);
			let filled = 0;
			while (filled < bytesToRead) {
				input.abortSignal?.throwIfAborted();
				const chunk = await handle.read(buffer, filled, bytesToRead - filled, startOffset + filled);
				if (chunk.bytesRead <= 0) break;
				filled += chunk.bytesRead;
			}
			const actualBuffer = buffer.subarray(0, filled);
			const wasHeadTruncated = startOffset > 0;
			const { text, extraSkippedBytes } = sliceTailBufferToUtf8Jsonl(actualBuffer, wasHeadTruncated);
			return {
				text,
				logicalEndBytes: effectiveEnd,
				truncated: wasHeadTruncated,
				omittedPrefixBytes: wasHeadTruncated ? startOffset + extraSkippedBytes : 0,
			};
		} finally {
			await handle.close();
		}
	}

	// Zstandard 流式解压：使用自定义 Web ReadableStream 避免 Node 22 Readable.toWeb 提前取消重复关闭 controller；
	// 按需截断到 endByteOffset，并仅在内存中滚动保留最后 maxBytes 字节。
	const fileHandle = await open(input.filePath, "r");
	const chunkSize = 64 * 1024;
	let physicalOffset = 0;
	let cancelled = false;
	let totalDecodedBytes = 0;
	const tailChunks: Buffer[] = [];
	let tailBufferedBytes = 0;
	let droppedPrefixBytes = 0;
	const endLimit = input.endByteOffset != null ? Math.max(0, input.endByteOffset) : null;

	const webInput = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					if (cancelled) return;
					const buf = Buffer.allocUnsafe(chunkSize);
					const { bytesRead } = await fileHandle.read(buf, 0, chunkSize, physicalOffset);
					if (cancelled) return;
					if (bytesRead <= 0) {
						controller.close();
						return;
					}
					physicalOffset += bytesRead;
					controller.enqueue(buf.subarray(0, bytesRead));
				} catch (error) {
					if (!cancelled) controller.error(error);
				}
			},
			cancel() {
				cancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);

	let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	try {
		const decompressedStream = await decompressStream(webInput, { highWaterMark: chunkSize });
		reader = decompressedStream.getReader();
		while (true) {
			input.abortSignal?.throwIfAborted();
			const { done, value } = await reader.read();
			if (done || !value) break;
			let chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
			if (endLimit !== null) {
				const remainingUntilEnd = endLimit - totalDecodedBytes;
				if (remainingUntilEnd <= 0) break;
				if (chunk.length > remainingUntilEnd) {
					chunk = chunk.subarray(0, remainingUntilEnd);
				}
			}
			totalDecodedBytes += chunk.length;
			tailChunks.push(chunk);
			tailBufferedBytes += chunk.length;
			while (tailBufferedBytes > maxBytes && tailChunks.length > 0) {
				const excess = tailBufferedBytes - maxBytes;
				const head = tailChunks[0];
				if (!head) break;
				if (head.length <= excess) {
					tailChunks.shift();
					tailBufferedBytes -= head.length;
					droppedPrefixBytes += head.length;
				} else {
					tailChunks[0] = head.subarray(excess);
					tailBufferedBytes -= excess;
					droppedPrefixBytes += excess;
				}
			}
			if (endLimit !== null && totalDecodedBytes >= endLimit) {
				break;
			}
		}
	} finally {
		cancelled = true;
		if (reader) {
			try {
				await reader.cancel();
			} catch {
				// ignore cancel errors during cleanup
			} finally {
				reader.releaseLock();
			}
		}
		await fileHandle.close().catch(() => undefined);
	}
	if (totalDecodedBytes <= 0) return null;
	const combined = Buffer.concat(tailChunks, tailBufferedBytes);
	const wasHeadTruncated = droppedPrefixBytes > 0;
	const { text, extraSkippedBytes } = sliceTailBufferToUtf8Jsonl(combined, wasHeadTruncated);
	return {
		text,
		logicalEndBytes: totalDecodedBytes,
		truncated: wasHeadTruncated,
		omittedPrefixBytes: wasHeadTruncated ? droppedPrefixBytes + extraSkippedBytes : 0,
	};
}

const MAX_CODEX_SESSION_META_LINE_BYTES = 8 * 1024 * 1024;

async function readFirstCompleteLineMaybeCompressed(
	filePath: string,
	abortSignal?: AbortSignal,
): Promise<string | null> {
	abortSignal?.throwIfAborted();
	const compressed = await isZstdCompressedFile(filePath);
	if (!compressed) {
		const handle = await open(filePath, "r");
		try {
			const chunkSize = 64 * 1024;
			const parts: Buffer[] = [];
			let total = 0;
			let position = 0;
			while (total < MAX_CODEX_SESSION_META_LINE_BYTES) {
				abortSignal?.throwIfAborted();
				const buf = Buffer.allocUnsafe(chunkSize);
				const { bytesRead } = await handle.read(buf, 0, chunkSize, position);
				if (bytesRead <= 0) break;
				position += bytesRead;
				const slice = buf.subarray(0, bytesRead);
				const nlIdx = slice.indexOf(10);
				if (nlIdx >= 0) {
					parts.push(slice.subarray(0, nlIdx));
					return Buffer.concat(parts).toString("utf8");
				}
				parts.push(slice);
				total += bytesRead;
			}
			return parts.length > 0 ? Buffer.concat(parts).toString("utf8") : null;
		} finally {
			await handle.close();
		}
	}

	const fileHandle = await open(filePath, "r");
	const chunkSize = 64 * 1024;
	let physicalOffset = 0;
	let cancelled = false;
	const parts: Buffer[] = [];
	let total = 0;
	const webInput = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				try {
					if (cancelled) return;
					const buf = Buffer.allocUnsafe(chunkSize);
					const { bytesRead } = await fileHandle.read(buf, 0, chunkSize, physicalOffset);
					if (cancelled) return;
					if (bytesRead <= 0) {
						controller.close();
						return;
					}
					physicalOffset += bytesRead;
					controller.enqueue(buf.subarray(0, bytesRead));
				} catch (error) {
					if (!cancelled) controller.error(error);
				}
			},
			cancel() {
				cancelled = true;
			},
		},
		{ highWaterMark: 0 },
	);
	let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	try {
		const decompressed = await decompressStream(webInput, { highWaterMark: chunkSize });
		reader = decompressed.getReader();
		while (total < MAX_CODEX_SESSION_META_LINE_BYTES) {
			abortSignal?.throwIfAborted();
			const { done, value } = await reader.read();
			if (done || !value) break;
			const slice = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
			const nlIdx = slice.indexOf(10);
			if (nlIdx >= 0) {
				parts.push(slice.subarray(0, nlIdx));
				return Buffer.concat(parts).toString("utf8");
			}
			parts.push(slice);
			total += slice.length;
		}
		return parts.length > 0 ? Buffer.concat(parts).toString("utf8") : null;
	} finally {
		cancelled = true;
		if (reader) {
			try {
				await reader.cancel();
			} catch {
				// ignore cancel errors during cleanup
			} finally {
				reader.releaseLock();
			}
		}
		await fileHandle.close().catch(() => undefined);
	}
}

async function readCodexSessionMetaHeaderFromFile(
	filePath: string,
	abortSignal?: AbortSignal,
): Promise<{
	sessionId: string | null;
	historyMode: string | null;
	historyBaseThreadId: string | null;
	historyBaseEndByteOffset: number | null;
} | null> {
	const firstLine = await readFirstCompleteLineMaybeCompressed(filePath, abortSignal);
	if (!firstLine || !firstLine.trim()) return null;
	const rec = parseTranscriptJsonRecord(firstLine);
	if (!rec || rec.type !== "session_meta") return null;
	const payload = readTranscriptRecord(rec.payload);
	const historyBase = readTranscriptRecord(payload?.history_base);
	return {
		sessionId: typeof payload?.id === "string" ? payload.id : null,
		historyMode: typeof payload?.history_mode === "string" ? payload.history_mode : null,
		historyBaseThreadId: typeof historyBase?.thread_id === "string" ? historyBase.thread_id : null,
		historyBaseEndByteOffset:
			typeof historyBase?.end_byte_offset === "number" && Number.isFinite(historyBase.end_byte_offset)
				? historyBase.end_byte_offset
				: null,
	};
}

function originalFilenameMatchesCodexThreadId(originalPath: string, threadId: string): boolean {
	const normalizedName = basename(originalPath).replace(/\.zst$/i, "");
	return (
		normalizedName.endsWith(`-${threadId}.jsonl`) ||
		normalizedName.endsWith(`_${threadId}.jsonl`) ||
		normalizedName === `${threadId}.jsonl`
	);
}

export async function readCanonicalSessionTranscriptJsonlFromPaths(input: {
	transcriptPaths: readonly string[];
	originalPaths?: readonly string[];
	agentId: string;
	nativeSessionId?: string | null;
	abortSignal?: AbortSignal;
	maxBytes?: number;
}): Promise<CanonicalSessionTranscriptReadResult | null> {
	const indexedInputs = input.transcriptPaths
		.map((path, idx) => ({ path, originalPath: input.originalPaths?.[idx] ?? path }))
		.filter((item) => Boolean(item.path));
	if (indexedInputs.length === 0) return null;
	const maxBytes = input.maxBytes ?? MAX_READABLE_TRANSCRIPT_BYTES;

	// 针对 Codex 多段快照（如交接快照按最新段→祖先段顺序收集）：
	// 通过 session_meta 的 history_base 与原始路径文件名解析父段字节截断点，并按「最早祖先→最新子段」正序拼接。
	const segmentsNewestFirst: Array<{ path: string; endByteOffset: number | null }> = [];
	const missingHistoryNotices: string[] = [];
	if (input.agentId === "codex" && indexedInputs.length > 1) {
		const metas = await Promise.all(
			indexedInputs.map(async (item, idx) => ({
				path: item.path,
				originalPath: item.originalPath,
				meta: await readCodexSessionMetaHeaderFromFile(item.path, input.abortSignal).catch(() => null),
				idx,
			})),
		);
		type IndexedSnapshotMeta = (typeof metas)[number];
		const ordered: Array<{ path: string; endByteOffset: number | null }> = [];
		const used = new Set<number>();
		let current: IndexedSnapshotMeta | undefined = metas[0];
		if (current) {
			ordered.push({ path: current.path, endByteOffset: null });
			used.add(current.idx);
			while (current?.meta?.historyMode === "paginated" && current.meta.historyBaseThreadId) {
				const targetThreadId: string = current.meta.historyBaseThreadId;
				const cutoffBytes: number | null = current.meta.historyBaseEndByteOffset;
				const nextParent: IndexedSnapshotMeta | undefined =
					metas.find(
						(candidate) =>
							!used.has(candidate.idx) &&
							originalFilenameMatchesCodexThreadId(candidate.originalPath, targetThreadId),
					) ?? metas.find((candidate) => !used.has(candidate.idx) && candidate.meta?.sessionId === targetThreadId);
				if (!nextParent) {
					missingHistoryNotices.push(`未在交接快照中匹配到父分段 ${targetThreadId}，已停止拼接更早分段。`);
					break;
				}
				ordered.push({ path: nextParent.path, endByteOffset: cutoffBytes });
				used.add(nextParent.idx);
				current = nextParent;
			}
		}
		segmentsNewestFirst.push(...ordered);
	} else {
		for (let i = indexedInputs.length - 1; i >= 0; i -= 1) {
			const item = indexedInputs[i];
			if (item) segmentsNewestFirst.push({ path: item.path, endByteOffset: null });
		}
	}

	let remainingBudget = maxBytes;
	let truncated = false;
	let omittedPrefixBytes = 0;
	const keptNewestFirst: Array<{ text: string; path: string }> = [];
	let inheritedLineCount = 0;

	for (const seg of segmentsNewestFirst) {
		input.abortSignal?.throwIfAborted();
		if (remainingBudget <= 0) {
			truncated = true;
			const skippedSize =
				seg.endByteOffset ??
				(await stat(seg.path)
					.then((st) => st.size)
					.catch(() => 0));
			omittedPrefixBytes += skippedSize;
			continue;
		}
		try {
			const readRes = await readTranscriptTailMaybeCompressed({
				filePath: seg.path,
				maxBytes: remainingBudget,
				endByteOffset: seg.endByteOffset,
				abortSignal: input.abortSignal,
			});
			if (!readRes || !readRes.text.trim()) continue;
			if (readRes.truncated) {
				truncated = true;
				omittedPrefixBytes += readRes.omittedPrefixBytes;
			}
			const trimmed = readRes.text.replace(/\s+$/, "");
			const bytes = Buffer.byteLength(trimmed, "utf8");
			keptNewestFirst.push({ text: trimmed, path: seg.path });
			if (input.agentId === "codex" && seg !== segmentsNewestFirst[0])
				inheritedLineCount += 1 + (trimmed.match(/\n/gu)?.length ?? 0);
			remainingBudget = Math.max(0, remainingBudget - bytes);
		} catch (error) {
			if (input.abortSignal?.aborted) throw error;
		}
	}

	if (keptNewestFirst.length === 0) return null;
	keptNewestFirst.reverse();
	const joinedChronological = `${keptNewestFirst.map((part) => part.text).join("\n")}\n`;
	const activeBranchJsonl = pruneTreeStructuredTranscriptJsonlToActiveBranch(joinedChronological, input.agentId);
	if (!activeBranchJsonl.trim()) return null;
	return {
		jsonlText: activeBranchJsonl,
		...(inheritedLineCount ? { inheritedLineCount } : {}),
		agentId: input.agentId,
		nativeSessionId: input.nativeSessionId ?? null,
		sourceFilePaths: keptNewestFirst.map((part) => part.path),
		totalBytes: Buffer.byteLength(activeBranchJsonl, "utf8"),
		truncated,
		omittedPrefixBytes,
		missingHistoryNotices,
	};
}

export async function readCanonicalSessionTranscriptJsonlFromSummary(input: {
	summary: RuntimeTaskSessionSummary;
	abortSignal?: AbortSignal;
	maxBytes?: number;
}): Promise<CanonicalSessionTranscriptReadResult | null> {
	return readVerifiedCanonicalSessionTranscriptFromSummary(input);
}

async function applyReadOnlyPermissionsRecursively(directoryPath: string): Promise<void> {
	const entries = await readdir(directoryPath, { withFileTypes: true });
	for (const entry of entries) {
		const fullPath = join(directoryPath, entry.name);
		if (entry.isDirectory()) {
			await applyReadOnlyPermissionsRecursively(fullPath);
		} else if (entry.isFile()) {
			await chmod(fullPath, 0o444);
		}
	}
	await chmod(directoryPath, 0o555);
}

export interface MaterializedSessionProgressiveContextBundle {
	bundleDirectoryPath: string;
	condensedContextFilePath: string;
	intentEvidenceFilePath: string;
	asOf: number;
	profile: string;
	manifest: ProgressiveContextBundleManifest;
	trace: SessionExtractionTrace;
	truncated: boolean;
	omittedPrefixBytes: number;
}

export class EmptySessionContextError extends Error {}

export async function materializeSessionProgressiveContextBundleFromJsonl(input: {
	provenance?: SessionProvenance;
	inheritedLineCount?: number;
	jsonlText: string;
	agentId: string;
	sourceFile?: string;
	outputDirectoryPath: string;
	profile?: string;
	projectionOptions?: ProjectionOptions;
	makeReadOnly?: boolean;
	nowMs?: number;
	truncated?: boolean;
	omittedPrefixBytes?: number;
}): Promise<MaterializedSessionProgressiveContextBundle> {
	if (!toSessionContextCoreHarnessKind(input.agentId)) {
		throw new Error(`Agent "${input.agentId}" 暂不支持确定性 3 级上下文包提取。`);
	}
	const trace = parseTranscriptToSessionExtractionTrace({
		provenance: input.provenance,
		inheritedLineCount: input.inheritedLineCount,
		jsonlText: input.jsonlText,
		agentId: input.agentId,
		sourceFile: input.sourceFile,
		projectionOptions: {
			keepSubstantiveMidTurnInLevel0: true,
			...input.projectionOptions,
			redactSecrets: true,
		},
	});
	if (!trace || trace.canonicalItems.length === 0) {
		throw new EmptySessionContextError("无法从来源会话转录提取有效上下文（未找到语义记录）。");
	}
	const asOf = input.nowMs ?? Date.now();
	const resolvedOut = resolve(input.outputDirectoryPath);
	const existedBefore = await realpath(resolvedOut).then(
		() => true,
		() => false,
	);
	await mkdir(resolvedOut, { recursive: true });
	let manifest: ProgressiveContextBundleManifest;
	try {
		manifest = materializeProgressiveContextBundle(trace, resolvedOut, {
			generatedAtIso: new Date(asOf).toISOString(),
			allowUnresolvedConflicts: true,
		});
		if (input.makeReadOnly) {
			await applyReadOnlyPermissionsRecursively(resolvedOut);
		}
	} catch (error) {
		if (!existedBefore) {
			await removeReadOnlyProgressiveContextBundleDirectory(resolvedOut);
		}
		throw error;
	}
	return {
		bundleDirectoryPath: resolvedOut,
		condensedContextFilePath: join(resolvedOut, manifest.files.condensedContextPath),
		intentEvidenceFilePath: join(resolvedOut, manifest.files.intentEvidencePath),
		asOf,
		profile: input.profile ?? DEFAULT_EXTRACTED_CONTEXT_PROFILE,
		manifest,
		trace,
		truncated: input.truncated ?? false,
		omittedPrefixBytes: input.omittedPrefixBytes ?? 0,
	};
}

export async function materializeSessionProgressiveContextBundleFromSummary(input: {
	workspaceId: string;
	taskId: string;
	taskCreatedAt?: number;
	sourceSummary: RuntimeTaskSessionSummary;
	outputDirectoryPath?: string;
	bundleId?: string;
	profile?: string;
	makeReadOnly?: boolean;
	nowMs?: number;
	abortSignal?: AbortSignal;
}): Promise<MaterializedSessionProgressiveContextBundle> {
	const transcript = await readCanonicalSessionTranscriptJsonlFromSummary({
		summary: input.sourceSummary,
		abortSignal: input.abortSignal,
	});
	if (!transcript) {
		throw new EmptySessionContextError("来源会话暂无可用的原生转录记录，无法提取关键上下文。");
	}
	const outputDirectoryPath =
		input.outputDirectoryPath ??
		buildSideSessionProgressiveContextBundleDirectoryPath({
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			bundleId: input.bundleId,
		});
	return materializeSessionProgressiveContextBundleFromJsonl({
		provenance: await loadSessionProvenance({
			workspaceId: input.workspaceId,
			taskId: input.taskId,
			taskCreatedAt: input.taskCreatedAt,
			sessionId: input.sourceSummary.taskId,
			nativeSessionId: transcript.nativeSessionId ?? undefined,
			agentId: transcript.agentId,
		}),
		jsonlText: transcript.jsonlText,
		inheritedLineCount: transcript.inheritedLineCount,
		agentId: transcript.agentId,
		sourceFile: transcript.sourceFilePaths.at(-1),
		outputDirectoryPath,
		profile: input.profile,
		makeReadOnly: input.makeReadOnly ?? true,
		nowMs: input.nowMs,
		truncated: transcript.truncated,
		omittedPrefixBytes: transcript.omittedPrefixBytes,
	});
}

// ---------- 只读 inspect-history CLI 3 级下探视图构建（复用既有历史分页 + O(1) 正文接口） ----------

export interface ProgressiveHistoryInspectIndexedItem {
	itemId: string;
	groupId: string;
	kind: "narrative" | "tool_step" | "reasoning" | "system";
	title: string;
	messageIds: string[];
	deferredLocators: RuntimeTaskConversationHistoryBodyLocator[];
	inlineText: string;
	byteLength: number;
	hasError: boolean;
}

export interface ProgressiveHistoryInspectIndexedGroup {
	groupId: string;
	summaryText: string;
	stepCount: number;
	narrativeEntries: Array<{
		itemId: string;
		tier: string;
		text: string;
		deferredLocators: RuntimeTaskConversationHistoryBodyLocator[];
	}>;
	skeletonItems: Array<{
		itemId: string;
		kind: "tool_step" | "reasoning" | "system";
		title: string;
		byteLength: number;
		hasDeferredBody: boolean;
		hasError: boolean;
	}>;
}

export interface ProgressiveHistoryInspectIndex {
	condensedEntries: Array<
		| {
				entryKind: "primary_message";
				messageId: string;
				role: string;
				assistantTier?: string | null;
				messageAuthorship?: string | null;
				author?: MessageProvenance["author"];
				structuredDecisionDisplay?: RuntimeTaskChatMessage["meta"] extends infer M
					? M extends { structuredDecisionDisplay?: infer D }
						? D
						: never
					: never;
				planLifecycle?: RuntimeTaskChatMessage["meta"] extends infer M
					? M extends { planLifecycle?: infer P }
						? P
						: never
					: never;
				toolRejection?: RuntimeTaskChatMessage["meta"] extends infer M
					? M extends { toolRejection?: infer R }
						? R
						: never
					: never;
				content: string;
		  }
		| {
				entryKind: "activity_group";
				groupId: string;
				summaryText: string;
				stepCount: number;
		  }
	>;
	groupsById: Map<string, ProgressiveHistoryInspectIndexedGroup>;
	itemsById: Map<string, ProgressiveHistoryInspectIndexedItem>;
}

function pad3(n: number): string {
	return String(n).padStart(3, "0");
}

function summarizeSecondaryItemTitle(item: SecondaryTimelineItem): string {
	if (item.kind === "paired_tool") {
		const summary =
			item.combinedMessage?.meta?.contentSummary ??
			item.callMessage?.meta?.contentSummary ??
			item.resultMessage?.meta?.contentSummary;
		return summary ? `${item.toolName}: ${summary}` : item.toolName;
	}
	if (item.message.role === "reasoning") {
		return item.message.meta?.contentSummary ? `推理: ${item.message.meta.contentSummary}` : "推理";
	}
	if (item.message.role === "assistant") {
		return item.message.meta?.assistantTier === "mid_turn_substantive_analysis" ? "折叠分析" : "过程过渡句";
	}
	return item.message.meta?.contentSummary ?? item.message.role;
}

function collectSecondaryItemBodyAndLocators(item: SecondaryTimelineItem): {
	messageIds: string[];
	deferredLocators: RuntimeTaskConversationHistoryBodyLocator[];
	inlineText: string;
	byteLength: number;
} {
	const messages: RuntimeTaskChatMessage[] =
		item.kind === "paired_tool"
			? [item.combinedMessage, item.callMessage, item.resultMessage].filter(
					(m): m is RuntimeTaskChatMessage => m !== null,
				)
			: [item.message];
	const messageIds = messages.map((m) => m.id);
	const deferredLocators = messages
		.map((m) => m.meta?.deferredBody?.locator)
		.filter((loc): loc is RuntimeTaskConversationHistoryBodyLocator => Boolean(loc));
	const inlineText = messages
		.map((m) => m.content)
		.filter((c) => c.trim().length > 0)
		.join("\n\n");
	const byteLength = messages.reduce(
		(sum, m) => sum + (m.meta?.deferredBody?.byteLength ?? Buffer.byteLength(m.content, "utf8")),
		0,
	);
	return { messageIds, deferredLocators, inlineText, byteLength };
}

export function buildProgressiveHistoryInspectIndex(
	messages: readonly RuntimeTaskChatMessage[],
	options?: { keepSubstantiveMidTurnInLevel0?: boolean },
): ProgressiveHistoryInspectIndex {
	const timeline = buildAgentConversationTimelineNodes({
		messages,
		visibility: "all_records",
		keepSubstantiveMidTurnInLevel0: options?.keepSubstantiveMidTurnInLevel0 ?? true,
	});
	const condensedEntries: ProgressiveHistoryInspectIndex["condensedEntries"] = [];
	const groupsById = new Map<string, ProgressiveHistoryInspectIndexedGroup>();
	const itemsById = new Map<string, ProgressiveHistoryInspectIndexedItem>();

	let groupSeq = 0;
	let itemSeq = 0;

	for (const node of timeline.nodes) {
		if (node.kind === "primary_message") {
			condensedEntries.push({
				entryKind: "primary_message",
				messageId: node.message.id,
				role: node.message.role,
				assistantTier: node.message.meta?.assistantTier ?? null,
				messageAuthorship: node.message.meta?.messageAuthorship ?? null,
				...(node.message.meta?.provenance ? { author: node.message.meta.provenance.author } : {}),
				...(node.message.meta?.structuredDecisionDisplay
					? { structuredDecisionDisplay: node.message.meta.structuredDecisionDisplay }
					: {}),
				...(node.message.meta?.planLifecycle ? { planLifecycle: node.message.meta.planLifecycle } : {}),
				...(node.message.meta?.toolRejection ? { toolRejection: node.message.meta.toolRejection } : {}),
				content: node.message.content,
			});
			continue;
		}
		const groupNode: ActivityGroupTimelineNode = node;
		groupSeq += 1;
		const groupId = `ag-${pad3(groupSeq)}`;
		const narrativeEntries: ProgressiveHistoryInspectIndexedGroup["narrativeEntries"] = [];
		const skeletonItems: ProgressiveHistoryInspectIndexedGroup["skeletonItems"] = [];

		for (const item of groupNode.items) {
			itemSeq += 1;
			const itemId = `item-${pad3(itemSeq)}`;
			const { messageIds, deferredLocators, inlineText, byteLength } = collectSecondaryItemBodyAndLocators(item);
			const title = summarizeSecondaryItemTitle(item);
			const kind: ProgressiveHistoryInspectIndexedItem["kind"] =
				item.kind === "paired_tool"
					? "tool_step"
					: item.message.role === "assistant"
						? "narrative"
						: item.message.role === "reasoning"
							? "reasoning"
							: "system";

			itemsById.set(itemId, {
				itemId,
				groupId,
				kind,
				title,
				messageIds,
				deferredLocators,
				inlineText,
				byteLength,
				hasError: item.hasError,
			});

			if (kind === "narrative" && item.kind === "secondary_message") {
				narrativeEntries.push({
					itemId,
					tier: item.message.meta?.assistantTier ?? "mid_turn_narration",
					text: item.message.content,
					deferredLocators,
				});
			} else {
				skeletonItems.push({
					itemId,
					kind: kind === "narrative" ? "system" : kind,
					title,
					byteLength,
					hasDeferredBody: deferredLocators.length > 0,
					hasError: item.hasError,
				});
			}
		}

		groupsById.set(groupId, {
			groupId,
			summaryText: groupNode.summaryText,
			stepCount: groupNode.counts.totalStepCount,
			narrativeEntries,
			skeletonItems,
		});
		condensedEntries.push({
			entryKind: "activity_group",
			groupId,
			summaryText: groupNode.summaryText,
			stepCount: groupNode.counts.totalStepCount,
		});
	}

	return { condensedEntries, groupsById, itemsById };
}
