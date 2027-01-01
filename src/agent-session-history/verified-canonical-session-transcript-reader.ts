import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
	inferCodexHomeDirectoryPathFromTranscriptPath,
	resolveMigratedCodexConversationHome,
} from "../codex-conversation-storage/codex-conversation-storage-home";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolveSessionFacets } from "../core/session-activity";
import { isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve } from "./agent-native-transcript-recorded-working-directory-attribution";
import {
	isCanonicalAntigravityNativeTranscriptPath,
	isValidAntigravityTranscriptRecordShape,
	resolveVerifiedAntigravityNativeTranscriptPath,
} from "./antigravity-native-transcript";
import { parseTranscriptJsonRecord, readTranscriptRecord } from "./bounded-agent-transcript-reader";
import { followClaudeCodeConversationContinuedInChainFromTranscript } from "./claude-code-transcript-continued-in-chain";
import { listKnownCodexTranscriptSegmentPaths } from "./codex-native-conversation-transcript-location-for-resume";
import { readCodexThreadRolloutPath } from "./codex-native-transcript-current-pointer";
import {
	codexTranscriptJsonlPath,
	type NativeTranscriptReadHandle,
	openCodexTranscriptReadSource,
	readCodexTranscriptSessionMetadata,
} from "./codex-transcript-read-source";
import { resolveExactKimiMainWirePath } from "./kimi-native-transcript";
import { transcriptMetadataMatchesNativeConversationIdentity } from "./persisted-agent-transcript-last-conversation-progress-probe";

const TRANSCRIPT_READ_CHUNK_BYTES = 64 * 1024;
const MAXIMUM_TRANSCRIPT_RECORD_BYTES = 8 * 1024 * 1024;
const MAXIMUM_TRANSCRIPT_PAGE_READ_BYTES = 64 * 1024 * 1024;

export const codexHistoryBaseSchema = z.object({
	thread_id: z.string().min(1),
	end_byte_offset: z.number().int().positive(),
	end_ordinal_exclusive: z.number().int().positive(),
});

export function codexTranscriptSegmentSearchRoot(transcriptPath: string): string {
	let directory = dirname(transcriptPath);
	while (dirname(directory) !== directory) {
		if (["sessions", "archived_sessions"].includes(basename(directory))) return directory;
		directory = dirname(directory);
	}
	return dirname(transcriptPath);
}

export async function assertNativeTranscriptIdentity(
	handle: NativeTranscriptReadHandle,
	summary: RuntimeTaskSessionSummary,
	expectedNativeSessionId = summary.agentNativeConversationSessionIdentity?.nativeSessionId,
): Promise<Record<string, unknown> | null> {
	const originalIdentity = summary.agentNativeConversationSessionIdentity;
	const identity =
		originalIdentity && expectedNativeSessionId
			? { ...originalIdentity, nativeSessionId: expectedNativeSessionId }
			: originalIdentity;
	if (!identity) throw new Error("缺少可信原生会话身份，无法读取历史。");
	if (identity.sourceAgentId === "cursor" || identity.sourceAgentId === "kimi") return null;
	if (identity.sourceAgentId === "antigravity") {
		const recordedPath = handle.nativePath ?? identity.transcriptPath;
		if (!recordedPath) throw new Error("缺少可信原生会话转录路径。");
		const resolvedPath = await realpath(recordedPath).catch(() => null);
		if (!resolvedPath || !isCanonicalAntigravityNativeTranscriptPath(resolvedPath, identity.nativeSessionId))
			throw new Error("原生会话身份与记录归属不匹配。");
		let headerBuffer = Buffer.alloc(0);
		let headerPosition = 0;
		let observedAnyBytes = false;
		while (headerPosition < MAXIMUM_TRANSCRIPT_PAGE_READ_BYTES) {
			const chunk = Buffer.alloc(TRANSCRIPT_READ_CHUNK_BYTES);
			const { bytesRead } = await handle.read(chunk, 0, chunk.length, headerPosition);
			if (bytesRead === 0) break;
			observedAnyBytes = true;
			headerPosition += bytesRead;
			headerBuffer = Buffer.concat([headerBuffer, chunk.subarray(0, bytesRead)]);
			let lineStart = 0;
			for (let index = 0; index < headerBuffer.length; index++) {
				if (headerBuffer[index] !== 10) continue;
				const lineText = headerBuffer.subarray(lineStart, index).toString("utf8").trim();
				lineStart = index + 1;
				if (!lineText) continue;
				const record = parseTranscriptJsonRecord(lineText);
				if (!record || !isValidAntigravityTranscriptRecordShape(record))
					throw new Error("无法核实这份 Antigravity 记录的原生会话身份格式。");
				return null;
			}
			headerBuffer = headerBuffer.subarray(lineStart);
			if (headerBuffer.length > MAXIMUM_TRANSCRIPT_RECORD_BYTES) break;
		}
		if (!observedAnyBytes) return null;
		const trailingLine = headerBuffer.toString("utf8").trim();
		if (trailingLine) {
			const record = parseTranscriptJsonRecord(trailingLine);
			if (record && isValidAntigravityTranscriptRecordShape(record)) return null;
		}
		throw new Error("无法核实这份 Antigravity 记录的原生会话身份。");
	}
	if (identity.sourceAgentId === "codex") {
		const metadata = await readCodexTranscriptSessionMetadata(handle).catch(() => {
			throw new Error("无法核实这份记录的完整原生会话身份。");
		});
		if (!transcriptMetadataMatchesNativeConversationIdentity(identity, metadata.record))
			throw new Error("原生会话身份与记录不匹配。");
		return readTranscriptRecord(metadata.record.payload);
	}
	let prefix = Buffer.alloc(0);
	let position = 0;
	while (position < MAXIMUM_TRANSCRIPT_PAGE_READ_BYTES) {
		const chunk = Buffer.alloc(TRANSCRIPT_READ_CHUNK_BYTES);
		const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
		if (bytesRead === 0) break;
		position += bytesRead;
		prefix = Buffer.concat([prefix, chunk.subarray(0, bytesRead)]);
		let start = 0;
		for (let index = 0; index < prefix.length; index++) {
			if (prefix[index] !== 10) continue;
			const record = parseTranscriptJsonRecord(prefix.subarray(start, index).toString("utf8"));
			start = index + 1;
			if (!record) continue;
			if (!transcriptMetadataMatchesNativeConversationIdentity(identity, record))
				throw new Error("原生会话身份与记录不匹配。");
			const payload = readTranscriptRecord(record.payload);
			if (identity.sourceAgentId === "codex" && record.type === "session_meta") {
				const source = readTranscriptRecord(payload?.source);
				if (source?.internal || ["memory_consolidation", "guardian_review"].includes(String(payload?.source)))
					throw new Error("该记录属于后台作业，不能作为任务会话历史。");
				return payload;
			}
			if (
				(identity.sourceAgentId === "claude" && record.sessionId === identity.nativeSessionId) ||
				(identity.sourceAgentId === "omp" && record.type === "session" && record.id === identity.nativeSessionId)
			)
				return null;
		}
		prefix = prefix.subarray(start);
		if (prefix.length > MAXIMUM_TRANSCRIPT_RECORD_BYTES) break;
	}
	throw new Error("无法核实这份记录的原生会话身份。");
}

export async function resolveTaskConversationHistorySummaryForCodexStorageBinding(summary: RuntimeTaskSessionSummary) {
	const nativeConversationIdentity = summary.agentNativeConversationSessionIdentity;
	if (
		nativeConversationIdentity?.sourceAgentId !== "codex" ||
		summary.agentId !== "codex" ||
		(resolveSessionFacets(summary).liveness === "live" && nativeConversationIdentity.transcriptPath)
	)
		return summary;
	const recordedCodexConversationStorageHomeDirectoryPath =
		inferCodexHomeDirectoryPathFromTranscriptPath(nativeConversationIdentity.transcriptPath) ??
		summary.codexConversationStorageHomeDirectoryPath;
	if (!recordedCodexConversationStorageHomeDirectoryPath) return summary;
	const authoritativeCodexConversationStorageHomeDirectoryPath = await resolveMigratedCodexConversationHome(
		recordedCodexConversationStorageHomeDirectoryPath,
		nativeConversationIdentity.nativeSessionId,
	);
	if (
		resolve(authoritativeCodexConversationStorageHomeDirectoryPath) ===
			resolve(recordedCodexConversationStorageHomeDirectoryPath) &&
		nativeConversationIdentity.transcriptPath
	)
		return summary;
	let authoritativeTranscriptPath = readCodexThreadRolloutPath(
		join(authoritativeCodexConversationStorageHomeDirectoryPath, "state_5.sqlite"),
		nativeConversationIdentity.nativeSessionId,
	);
	if (!authoritativeTranscriptPath) {
		const candidates = (
			await listKnownCodexTranscriptSegmentPaths(
				join(authoritativeCodexConversationStorageHomeDirectoryPath, "sessions"),
				nativeConversationIdentity.nativeSessionId,
				{ includeCompressedTranscripts: true },
			)
		).filter((path) => !basename(path).includes(`${nativeConversationIdentity.nativeSessionId}_`));
		if (candidates.length !== 1)
			throw new Error("原生当前指针暂不可用，且精确身份的历史入口不唯一；等待索引或绑定记录恢复。");
		authoritativeTranscriptPath = candidates[0];
	}
	if (!authoritativeTranscriptPath) throw new Error("缺少可信原生历史入口。");
	const resolvedSource = await openCodexTranscriptReadSource(
		authoritativeTranscriptPath,
		undefined,
		"history_pagination",
	);
	try {
		authoritativeTranscriptPath = resolvedSource.nativePath;
	} finally {
		await resolvedSource.close();
	}
	const transcriptPathRelativeToAuthoritativeHome = relative(
		await realpath(authoritativeCodexConversationStorageHomeDirectoryPath),
		await realpath(authoritativeTranscriptPath),
	);
	if (
		isAbsolute(transcriptPathRelativeToAuthoritativeHome) ||
		transcriptPathRelativeToAuthoritativeHome === ".." ||
		transcriptPathRelativeToAuthoritativeHome.startsWith(`..${sep}`)
	)
		throw new Error("原生历史指针超出已绑定存储目录，未读取其他来源。");
	return {
		...summary,
		codexConversationStorageHomeDirectoryPath: authoritativeCodexConversationStorageHomeDirectoryPath,
		agentNativeConversationSessionIdentity: {
			...nativeConversationIdentity,
			transcriptPath: authoritativeTranscriptPath,
		},
	};
}

function sliceTailBufferOnUtf8NewlineBoundary(
	buffer: Buffer,
	wasHeadTruncated: boolean,
): { text: string; extraSkippedBytes: number } {
	if (!wasHeadTruncated) {
		return { text: buffer.toString("utf8"), extraSkippedBytes: 0 };
	}
	const firstNewlineIndex = buffer.indexOf(10);
	if (firstNewlineIndex < 0) {
		return { text: "", extraSkippedBytes: buffer.length };
	}
	const start = firstNewlineIndex + 1;
	return {
		text: buffer.subarray(start).toString("utf8"),
		extraSkippedBytes: start,
	};
}

function indexClaudeTranscriptRecords(records: (Record<string, unknown> | null)[]): Map<string, number> {
	const positions = new Map<string, number>();
	for (const [index, record] of records.entries()) {
		const uuid = record?.uuid;
		// 指针只带 UUID，重复（含侧链碰撞）时不猜测它原本指向哪一条。
		if (typeof uuid === "string" && uuid) positions.set(uuid, positions.has(uuid) ? -1 : index);
	}
	return positions;
}

// Claude 压缩会把 parentUuid 重置为 null。只按原生记录显式指向的同会话主链回溯，
// 不能用压缩边界前的最后一条消息代替父节点（可能已 rewind）。
function resolveClaudeCompactionParent(
	records: (Record<string, unknown> | null)[],
	positions: Map<string, number>,
	kept: boolean[],
	boundaryIndex: number,
): { uuid: string; segment?: { head: number; logicalIndex: number } } | null {
	const boundary = records[boundaryIndex];
	const sessionId = boundary?.sessionId;
	if (!boundary || typeof sessionId !== "string" || !sessionId) return null;
	const position = (uuid: unknown): number => {
		const index = typeof uuid === "string" ? (positions.get(uuid) ?? -1) : -1;
		const record = records[index];
		return record && record.sessionId === sessionId && record.isSidechain !== true && "parentUuid" in record
			? index
			: -1;
	};
	if (position(boundary.uuid) !== boundaryIndex) return null;
	const logical = boundary.logicalParentUuid;
	const fallback = typeof logical === "string" && positions.has(logical) ? { uuid: logical } : null;
	const logicalIndex = position(logical);
	// 已落盘的逻辑父若有歧义、属于其他会话或处在侧链，不能借片段绕过校验。
	if (fallback && (logicalIndex < 0 || logicalIndex >= boundaryIndex)) return null;

	const segment = readTranscriptRecord(readTranscriptRecord(boundary.compactMetadata)?.preservedSegment);
	if (!segment || typeof segment.tailUuid !== "string") return fallback;
	const tail = position(segment.tailUuid);
	const head = position(segment.headUuid);
	if (head < 0 || head > tail || tail >= boundaryIndex || tail <= logicalIndex) return fallback;
	let anchor = position(segment.anchorUuid);
	if (!kept[anchor] || records[anchor]?.isCompactSummary !== true) return fallback;
	while (anchor > boundaryIndex) {
		const parent = position(records[anchor]?.parentUuid);
		if (parent >= anchor) return fallback;
		anchor = parent;
	}
	if (anchor !== boundaryIndex) return fallback;

	// 预计算压缩可在逻辑父之后又保留几条消息。先确认段尾确实延伸自逻辑父，
	// 片段头可能在更早一次压缩之前，统一在主链扫描结束后验证。
	if (fallback) {
		let cursor = tail;
		while (cursor > logicalIndex) {
			const parent = position(records[cursor]?.parentUuid);
			if (parent >= cursor) return fallback;
			cursor = parent;
		}
		if (cursor !== logicalIndex) return fallback;
	}
	return { uuid: segment.tailUuid, segment: { head, logicalIndex } };
}

/**
 * 按 Claude `parentUuid` 或 OMP `parentId` 沿当前有效尾节点回溯主干链，
 * 过滤掉 rewind / 分叉后已放弃的死分支，同时保留无树字段的元数据记录。
 */
export function pruneTreeStructuredTranscriptJsonlToActiveBranch(jsonlText: string, agentId: string): string {
	const parentField = agentId === "claude" ? "parentUuid" : agentId === "omp" ? "parentId" : null;
	if (!parentField) return jsonlText;
	const rawLines = jsonlText.split(/\r?\n/);
	const parsedRecords: Array<Record<string, unknown> | null> = rawLines.map((line) =>
		line.trim() ? parseTranscriptJsonRecord(line) : null,
	);
	let branchTrackingEnabled = false;
	let expectedAncestorRecordId: string | null = null;
	let claudePositions: Map<string, number> | undefined;
	let restoredSessionId: string | undefined;
	const preservedSegments: { boundary: number; head: number; logicalIndex: number }[] = [];
	const keepFlags = new Array<boolean>(rawLines.length).fill(false);

	for (let i = rawLines.length - 1; i >= 0; i -= 1) {
		const raw = rawLines[i];
		if (!raw || !raw.trim()) continue;
		const record = parsedRecords[i];
		if (!record) {
			keepFlags[i] = true;
			continue;
		}
		if (record.isSidechain === true) continue;
		const recordId = agentId === "claude" ? record.uuid : record.id;
		if (parentField in record && typeof recordId === "string") {
			if (branchTrackingEnabled && expectedAncestorRecordId !== recordId) {
				continue;
			}
			if (restoredSessionId && (record.sessionId !== restoredSessionId || claudePositions?.get(recordId) !== i)) {
				expectedAncestorRecordId = null;
				continue;
			}
			branchTrackingEnabled = true;
			expectedAncestorRecordId = typeof record[parentField] === "string" ? record[parentField] : null;
			if (
				agentId === "claude" &&
				record.type === "system" &&
				record.subtype === "compact_boundary" &&
				record.parentUuid === null &&
				typeof record.sessionId === "string"
			) {
				claudePositions ??= indexClaudeTranscriptRecords(parsedRecords);
				const parent = resolveClaudeCompactionParent(parsedRecords, claudePositions, keepFlags, i);
				expectedAncestorRecordId = parent?.uuid ?? null;
				if (parent?.segment) preservedSegments.push({ boundary: i, ...parent.segment });
				restoredSessionId = record.sessionId;
			}
		}
		keepFlags[i] = true;
	}

	// 从旧到新核验嵌套片段。一段断链时，依赖它才能到达头部的外层片段也不能采用。
	let earliestVerified = 0;
	for (const { boundary, head, logicalIndex } of preservedSegments.reverse()) {
		if (keepFlags[head] && head >= earliestVerified) continue;
		if (logicalIndex < 0) {
			earliestVerified = boundary;
			continue;
		}
		// 片段头无法核实，撤回本次延伸，保留可信逻辑父和它的祖先。
		for (let index = logicalIndex + 1; index < boundary; index++) {
			if ("parentUuid" in (parsedRecords[index] ?? {})) keepFlags[index] = false;
		}
	}
	const kept: string[] = [];
	for (let i = 0; i < rawLines.length; i += 1) {
		if (i < earliestVerified && "parentUuid" in (parsedRecords[i] ?? {})) continue;
		if (keepFlags[i]) kept.push(rawLines[i] ?? "");
	}
	return kept.length > 0 ? `${kept.join("\n")}\n` : "";
}

export interface VerifiedCanonicalSessionTranscriptResult {
	jsonlText: string;
	inheritedLineCount?: number;
	agentId: string;
	nativeSessionId: string;
	sourceFilePaths: string[];
	totalBytes: number;
	truncated: boolean;
	omittedPrefixBytes: number;
	missingHistoryNotices: string[];
}

async function readHandleTailRangeBytes(
	handle: NativeTranscriptReadHandle,
	endByteOffset: number,
	maxBytes: number,
	abortSignal?: AbortSignal,
): Promise<{ buffer: Buffer; startOffset: number }> {
	const safeEnd = Math.max(0, endByteOffset);
	const bytesToRead = Math.min(safeEnd, maxBytes);
	const startOffset = safeEnd - bytesToRead;
	if (bytesToRead <= 0) {
		return { buffer: Buffer.alloc(0), startOffset };
	}
	const buffer = Buffer.allocUnsafe(bytesToRead);
	let filled = 0;
	while (filled < bytesToRead) {
		abortSignal?.throwIfAborted();
		const chunk = await handle.read(buffer, filled, bytesToRead - filled, startOffset + filled);
		if (chunk.bytesRead <= 0) break;
		filled += chunk.bytesRead;
	}
	return { buffer: buffer.subarray(0, filled), startOffset };
}

function assertAllRecordsMatchNativeConversationIdentity(
	jsonlText: string,
	identity: NonNullable<RuntimeTaskSessionSummary["agentNativeConversationSessionIdentity"]>,
): void {
	if (identity.sourceAgentId !== "claude" && identity.sourceAgentId !== "omp" && identity.sourceAgentId !== "codex") {
		return;
	}
	for (const line of jsonlText.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const record = parseTranscriptJsonRecord(line);
		if (!record) continue;
		if (!transcriptMetadataMatchesNativeConversationIdentity(identity, record)) {
			throw new Error("原生会话身份与记录不匹配。");
		}
	}
}

async function resolveClaudeContinuedInChainSegments(
	rootPath: string,
	rootNativeSessionId: string,
): Promise<Array<{ path: string; nativeSessionId: string }>> {
	const chain: Array<{ path: string; nativeSessionId: string }> = [
		{ path: rootPath, nativeSessionId: rootNativeSessionId },
	];
	const visited = new Set<string>([rootPath]);
	let currentPath = rootPath;
	for (let hop = 0; hop < 8; hop += 1) {
		const next = await followClaudeCodeConversationContinuedInChainFromTranscript({
			transcriptPath: currentPath,
		}).catch(() => null);
		if (!next || visited.has(next.transcriptPath)) break;
		visited.add(next.transcriptPath);
		chain.push({ path: next.transcriptPath, nativeSessionId: next.nativeSessionId });
		currentPath = next.transcriptPath;
	}
	return chain;
}

/**
 * 复用历史分页同源的身份核验、工作目录核验、Kimi/Antigravity 精确路径核验、
 * Claude `continued-in` 续接链与逐行身份核验、Codex `history_base` 祖先链与父段字节截断、
 * Claude/OMP 有效分支裁剪，以及保留尾部的字节预算裁剪，输出按时间正序排列的规范 JSONL。
 */
export async function readVerifiedCanonicalSessionTranscriptFromSummary(input: {
	summary: RuntimeTaskSessionSummary;
	abortSignal?: AbortSignal;
	maxBytes?: number;
}): Promise<VerifiedCanonicalSessionTranscriptResult | null> {
	input.abortSignal?.throwIfAborted();
	let resolvedSummary = await resolveTaskConversationHistorySummaryForCodexStorageBinding(input.summary);
	let identity = resolvedSummary.agentNativeConversationSessionIdentity;
	if (!identity?.sourceAgentId || !identity.nativeSessionId) {
		return null;
	}
	if (identity.sourceAgentId === "kimi") {
		const verifiedKimiPath = resolvedSummary.workspacePath
			? await resolveExactKimiMainWirePath({ summary: resolvedSummary }).catch(() => null)
			: null;
		if (!verifiedKimiPath) {
			throw new Error("无法核实 Kimi 会话的工作目录、索引与原生记录归属。");
		}
		identity = { ...identity, transcriptPath: verifiedKimiPath };
		resolvedSummary = { ...resolvedSummary, agentNativeConversationSessionIdentity: identity };
	} else if (identity.sourceAgentId === "antigravity" && !identity.transcriptPath) {
		const verifiedAgyPath = await resolveVerifiedAntigravityNativeTranscriptPath({
			conversationId: identity.nativeSessionId,
			recordedTranscriptPath: identity.transcriptPath,
		}).catch(() => null);
		if (verifiedAgyPath) {
			identity = { ...identity, transcriptPath: verifiedAgyPath };
			resolvedSummary = { ...resolvedSummary, agentNativeConversationSessionIdentity: identity };
		}
	}
	if (!identity.transcriptPath) {
		return null;
	}
	const maxBytes = input.maxBytes ?? 32 * 1024 * 1024;
	const missingHistoryNotices: string[] = [];
	let rootHandle: NativeTranscriptReadHandle | null = null;
	try {
		rootHandle =
			identity.sourceAgentId === "codex"
				? await openCodexTranscriptReadSource(
						identity.transcriptPath,
						identity.nativeSessionId,
						"history_pagination",
					)
				: await open(identity.transcriptPath, "r");
		input.abortSignal?.throwIfAborted();
		const rootMeta = await rootHandle.stat();
		if (!rootMeta.isFile() || rootMeta.size === 0) return null;
		const rootNativePath = rootHandle.nativePath ?? identity.transcriptPath;
		const rootSegmentMetadata = await assertNativeTranscriptIdentity(rootHandle, resolvedSummary);
		if (
			typeof rootSegmentMetadata?.cwd === "string" &&
			resolvedSummary.workspacePath &&
			!isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve(resolvedSummary, rootSegmentMetadata.cwd)
		) {
			throw new Error("会话记录的工作目录归属与任务不符。");
		}

		const segmentsNewestFirst: Array<{
			path: string;
			endByteOffset: number;
			isCodex: boolean;
			expectedNativeSessionId: string;
			isRootHandle: boolean;
		}> = [];

		if (identity.sourceAgentId === "claude") {
			const claudeChainChronological = await resolveClaudeContinuedInChainSegments(
				rootNativePath,
				identity.nativeSessionId,
			);
			// 从最新续接段到最早原段构建 segmentsNewestFirst，并对每个续接段执行原生身份核验。
			for (let idx = claudeChainChronological.length - 1; idx >= 0; idx -= 1) {
				const hop = claudeChainChronological[idx];
				if (!hop) continue;
				if (idx === 0) {
					segmentsNewestFirst.push({
						path: rootNativePath,
						endByteOffset: rootMeta.size,
						isCodex: false,
						expectedNativeSessionId: identity.nativeSessionId,
						isRootHandle: true,
					});
				} else {
					const hopHandle = await open(hop.path, "r");
					try {
						const hopStat = await hopHandle.stat();
						if (!hopStat.isFile()) continue;
						await assertNativeTranscriptIdentity(hopHandle, resolvedSummary, hop.nativeSessionId);
						segmentsNewestFirst.push({
							path: hop.path,
							endByteOffset: hopStat.size,
							isCodex: false,
							expectedNativeSessionId: hop.nativeSessionId,
							isRootHandle: false,
						});
					} finally {
						await hopHandle.close();
					}
				}
			}
		} else {
			segmentsNewestFirst.push({
				path: rootNativePath,
				endByteOffset: rootMeta.size,
				isCodex: identity.sourceAgentId === "codex",
				expectedNativeSessionId: identity.nativeSessionId,
				isRootHandle: true,
			});
		}

		if (identity.sourceAgentId === "codex" && rootSegmentMetadata?.history_mode === "paginated") {
			const knownCodexSegmentPaths = new Map<string, string[]>();
			const findParentSegment = async (
				threadId: string,
				currentNativeSessionId: string,
				currentSegmentMetadata: Record<string, unknown> | null,
			): Promise<{ path: string; nativeSessionId: string } | null> => {
				const nativeSessionIds = new Set([currentNativeSessionId]);
				if (typeof currentSegmentMetadata?.forked_from_id === "string" && currentSegmentMetadata.forked_from_id) {
					nativeSessionIds.add(currentSegmentMetadata.forked_from_id);
				}
				const matching: { path: string; nativeSessionId: string }[] = [];
				for (const nativeSessionId of nativeSessionIds) {
					let paths = knownCodexSegmentPaths.get(nativeSessionId);
					if (!paths) {
						paths = await listKnownCodexTranscriptSegmentPaths(
							codexTranscriptSegmentSearchRoot(rootNativePath),
							nativeSessionId,
							{ includeCompressedTranscripts: true },
						);
						knownCodexSegmentPaths.set(nativeSessionId, paths);
					}
					for (const candidatePath of paths) {
						if (
							basename(codexTranscriptJsonlPath(candidatePath)).endsWith(
								threadId === nativeSessionId
									? `-${nativeSessionId}.jsonl`
									: `-${nativeSessionId}_${threadId}.jsonl`,
							)
						) {
							matching.push({ path: candidatePath, nativeSessionId });
						}
					}
				}
				return matching.length === 1 ? (matching[0] ?? null) : null;
			};

			let ancestorMetadata: Record<string, unknown> | null = rootSegmentMetadata;
			let ancestorNativeSessionId = identity.nativeSessionId;
			const visitedPaths = new Set<string>([rootNativePath, identity.transcriptPath]);
			while (ancestorMetadata?.history_mode === "paginated" && visitedPaths.size < 32) {
				input.abortSignal?.throwIfAborted();
				const base = codexHistoryBaseSchema.safeParse(ancestorMetadata.history_base);
				if (!base.success) {
					missingHistoryNotices.push("更早的 Codex 历史分段元数据不合法，历史可能不完整。");
					break;
				}
				const parentSegment = await findParentSegment(
					base.data.thread_id,
					ancestorNativeSessionId,
					ancestorMetadata,
				);
				if (!parentSegment) {
					missingHistoryNotices.push("更早的 Codex 父历史分段不可用，当前提取的历史尚不完整。");
					break;
				}
				if (visitedPaths.has(parentSegment.path)) {
					missingHistoryNotices.push("检测到 Codex 父历史分段循环引用，已停止向上追溯。");
					break;
				}
				visitedPaths.add(parentSegment.path);
				const ancestorHandle = await openCodexTranscriptReadSource(
					parentSegment.path,
					undefined,
					"history_pagination",
				);
				try {
					const verifiedMeta = await assertNativeTranscriptIdentity(
						ancestorHandle,
						resolvedSummary,
						parentSegment.nativeSessionId,
					);
					if (
						typeof verifiedMeta?.cwd === "string" &&
						resolvedSummary.workspacePath &&
						!isTranscriptRecordedWorkingDirectoryOfSessionAfterResolve(resolvedSummary, verifiedMeta.cwd)
					) {
						throw new Error("父历史分段的工作目录归属不符。");
					}
					const ancestorStat = await ancestorHandle.stat();
					if (ancestorStat.size < base.data.end_byte_offset) {
						missingHistoryNotices.push("更早的 Codex 父历史分段长度不足，历史可能不完整。");
					}
					const boundedEnd = Math.min(ancestorStat.size, base.data.end_byte_offset);
					segmentsNewestFirst.push({
						path: ancestorHandle.nativePath ?? parentSegment.path,
						endByteOffset: boundedEnd,
						isCodex: true,
						expectedNativeSessionId: parentSegment.nativeSessionId,
						isRootHandle: false,
					});
					ancestorMetadata = verifiedMeta;
					ancestorNativeSessionId = parentSegment.nativeSessionId;
				} finally {
					await ancestorHandle.close();
				}
			}
		}

		let remainingBudget = maxBytes;
		let truncated = false;
		let omittedPrefixBytes = 0;
		const keptNewestFirst: Array<{ text: string; path: string; bytes: number }> = [];
		let inheritedLineCount = 0;

		for (let segIdx = 0; segIdx < segmentsNewestFirst.length; segIdx += 1) {
			input.abortSignal?.throwIfAborted();
			const seg = segmentsNewestFirst[segIdx];
			if (!seg) continue;
			if (remainingBudget <= 0) {
				truncated = true;
				omittedPrefixBytes += seg.endByteOffset;
				continue;
			}
			const segHandle = seg.isRootHandle
				? rootHandle
				: seg.isCodex
					? await openCodexTranscriptReadSource(seg.path, undefined, "history_pagination")
					: await open(seg.path, "r");
			try {
				const { buffer, startOffset } = await readHandleTailRangeBytes(
					segHandle,
					seg.endByteOffset,
					remainingBudget,
					input.abortSignal,
				);
				const wasHeadTruncated = startOffset > 0;
				const { text, extraSkippedBytes } = sliceTailBufferOnUtf8NewlineBoundary(buffer, wasHeadTruncated);
				if (wasHeadTruncated) {
					truncated = true;
					omittedPrefixBytes += startOffset + extraSkippedBytes;
				}
				const trimmed = text.replace(/\s+$/, "");
				if (trimmed) {
					assertAllRecordsMatchNativeConversationIdentity(trimmed, {
						...identity,
						nativeSessionId: seg.expectedNativeSessionId,
					});
					const segmentActiveBranch = pruneTreeStructuredTranscriptJsonlToActiveBranch(
						`${trimmed}\n`,
						identity.sourceAgentId,
					).replace(/\s+$/, "");
					if (segmentActiveBranch) {
						const keptBytes = Buffer.byteLength(segmentActiveBranch, "utf8");
						keptNewestFirst.push({ text: segmentActiveBranch, path: seg.path, bytes: keptBytes });
						if (seg.isCodex && !seg.isRootHandle)
							inheritedLineCount += 1 + (segmentActiveBranch.match(/\n/gu)?.length ?? 0);
						remainingBudget = Math.max(0, remainingBudget - keptBytes);
					}
				}
			} finally {
				if (!seg.isRootHandle) {
					await segHandle.close();
				}
			}
		}

		if (keptNewestFirst.length === 0) return null;
		keptNewestFirst.reverse();
		const activeBranchJsonl = `${keptNewestFirst.map((part) => part.text).join("\n")}\n`;
		if (!activeBranchJsonl.trim()) return null;

		return {
			jsonlText: activeBranchJsonl,
			...(inheritedLineCount ? { inheritedLineCount } : {}),
			agentId: identity.sourceAgentId,
			nativeSessionId: segmentsNewestFirst[0]?.expectedNativeSessionId ?? identity.nativeSessionId,
			sourceFilePaths: keptNewestFirst.map((part) => part.path),
			totalBytes: Buffer.byteLength(activeBranchJsonl, "utf8"),
			truncated,
			omittedPrefixBytes,
			missingHistoryNotices,
		};
	} finally {
		await rootHandle?.close();
	}
}
