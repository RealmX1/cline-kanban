import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { resolveClaudeSubagentTranscriptDirectoryPath } from "../agent-session-history/agent-conversation-model-token-usage-incremental-reader";
import { codexTranscriptNativeStorageRoot } from "../agent-session-history/codex-transcript-read-source";
import {
	countDailyWorkProgressCollectionCost,
	measureDailyWorkProgressAsynchronousStage,
} from "../diagnostics/daily-work-progress-collection-cost-recorder";
import { createCodexStatisticsVerifiedHistoryReadCache } from "./codex-statistics-verified-history-read-cache";
import type { DailyWorkProgressNativeSource } from "./daily-work-progress-statistics-store";
import {
	DAILY_WORK_PROGRESS_TOKEN_USAGE_RETENTION_DAYS,
	type DailyWorkProgressTokenUsageDatabase,
} from "./daily-work-progress-token-usage-database";
import {
	createEmptyDailyWorkProgressTokenUsageFileCursor,
	type DailyWorkProgressTokenUsageFileCursor,
	type DailyWorkProgressTokenUsageTranscriptAgentId,
	dailyWorkProgressTokenUsageFileCursorSchema,
	readDailyWorkProgressTokenUsageTranscriptFileIncrement,
} from "./daily-work-progress-token-usage-transcript-reader";

// 每轮只读有界字节：活会话优先，其余来源轮转回填，坏文件不能占住队首。
const MAXIMUM_TRANSCRIPT_BYTES_PER_ROUND = 4 * 1024 * 1024;
const MAXIMUM_TRANSCRIPT_BYTES_PER_FILE_PER_ROUND = 2 * 1024 * 1024;
const MAXIMUM_ROTATED_SOURCES_PER_ROUND = 8;
const MAXIMUM_PRIORITIZED_INCOMPLETE_SOURCES_PER_ROUND = 4;
const CODEX_SEGMENT_DISCOVERY_INTERVAL_MS = 10 * 60_000;
const PRUNE_INTERVAL_MS = 6 * 3_600_000;
const SUPPORTED_AGENT_IDS: ReadonlySet<string> = new Set<DailyWorkProgressTokenUsageTranscriptAgentId>([
	"claude",
	"codex",
]);

export interface DailyWorkProgressTokenUsageSourceInventory {
	sourcesByIdentityKey: Readonly<Record<string, DailyWorkProgressNativeSource>>;
	activeIdentityKeys: readonly string[];
}

export interface DailyWorkProgressTokenUsageCollectionResult {
	insertedRequestCount: number;
	/** 本轮新插入请求里最早的发生时刻。 */
	earliestInsertedOccurredAtEpochMs: number | null;
	/** 至少还有一个可读来源未读到末尾。缺失或读取失败的来源只进覆盖提示，不算待回填。 */
	hasPendingBackfill: boolean;
	unsupportedAgentIdsByWorkspaceId: Map<string, Set<string>>;
	oversizedLinesSkippedByWorkspaceId: Map<string, number>;
	unreadableSourceCountByWorkspaceId: Map<string, number>;
	missingSourceCountByWorkspaceId: Map<string, number>;
}

export type DailyWorkProgressTokenUsageCollector = (
	inventory: DailyWorkProgressTokenUsageSourceInventory,
) => Promise<DailyWorkProgressTokenUsageCollectionResult>;

interface SourceFileList {
	/** Claude：subagents 目录的 mtime；Codex：主转录路径与列举时刻。 */
	signature: string;
	discoveredAtEpochMs: number;
	filePaths: string[];
}
type SourceProblem = "missing" | "unreadable";

function readCursor(json: string | null): DailyWorkProgressTokenUsageFileCursor {
	if (json === null) return createEmptyDailyWorkProgressTokenUsageFileCursor();
	try {
		return dailyWorkProgressTokenUsageFileCursorSchema.parse(JSON.parse(json));
	} catch {
		return createEmptyDailyWorkProgressTokenUsageFileCursor();
	}
}
function addCount(map: Map<string, number>, key: string, amount = 1): void {
	map.set(key, (map.get(key) ?? 0) + amount);
}

export function createDailyWorkProgressTokenUsageCollector(deps: {
	database: DailyWorkProgressTokenUsageDatabase;
	now?: () => number;
	maximumBytesPerRound?: number;
	/** 只为测试可调。 */
	readWindowBytes?: number;
}): DailyWorkProgressTokenUsageCollector {
	const now = deps.now ?? Date.now;
	const maximumBytesPerRound = deps.maximumBytesPerRound ?? MAXIMUM_TRANSCRIPT_BYTES_PER_ROUND;
	const codexSegmentListing = createCodexStatisticsVerifiedHistoryReadCache();
	const fileListsByIdentityKey = new Map<string, SourceFileList>();
	const completeIdentityKeys = new Set<string>();
	// 缺失或读取失败的来源：留在轮转里重试，但不占待回填的优先名额，也不让「回填中」常驻。
	const problemsByIdentityKey = new Map<string, SourceProblem>();
	// 按文件记住跳过的超长行数，覆盖提示不随本轮轮转到哪些来源而闪烁。
	const oversizedLinesSkippedByFilePath = new Map<string, { workspaceId: string; count: number }>();
	let rotationOffset = 0;
	let lastPrunedAtEpochMs = -Infinity;

	async function listSourceFiles(identityKey: string, source: DailyWorkProgressNativeSource): Promise<string[]> {
		const mainPath = resolve(source.transcriptPath);
		const cached = fileListsByIdentityKey.get(identityKey);
		if (source.sourceAgentId === "claude") {
			// subagent 文件在会话进行中陆续出现：目录 mtime 变化就重新列举，读一次 stat 的代价很小。
			const subagentDirectory = resolveClaudeSubagentTranscriptDirectoryPath(source.transcriptPath);
			const directoryStats = await stat(subagentDirectory).catch(() => null);
			const signature = directoryStats ? `${directoryStats.ino}:${directoryStats.mtimeMs}` : "none";
			if (cached?.signature === signature) return cached.filePaths;
			const filePaths = [mainPath];
			if (directoryStats)
				for (const name of (await readdir(subagentDirectory)).sort())
					if (name.startsWith("agent-") && name.endsWith(".jsonl")) filePaths.push(join(subagentDirectory, name));
			fileListsByIdentityKey.set(identityKey, { signature, discoveredAtEpochMs: now(), filePaths });
			return filePaths;
		}
		// Codex 续接时来源清单的转录路径换到新分段：路径变化或超过列举间隔就重新列举全部分段。
		if (cached?.signature === mainPath && now() - cached.discoveredAtEpochMs < CODEX_SEGMENT_DISCOVERY_INTERVAL_MS)
			return cached.filePaths;
		const filePaths = [mainPath];
		const root = codexTranscriptNativeStorageRoot(source.transcriptPath);
		if (root) {
			// 列举失败直接抛出：不能把空清单缓存成「没有其他分段」。
			const segments = await measureDailyWorkProgressAsynchronousStage("codex_directory_discovery", () =>
				codexSegmentListing.listSegmentPaths(root, source.nativeSessionId),
			);
			for (const segment of segments.sort())
				if (!filePaths.includes(resolve(segment))) filePaths.push(resolve(segment));
		}
		fileListsByIdentityKey.set(identityKey, { signature: mainPath, discoveredAtEpochMs: now(), filePaths });
		return filePaths;
	}

	return async (inventory) => {
		const result: DailyWorkProgressTokenUsageCollectionResult = {
			insertedRequestCount: 0,
			earliestInsertedOccurredAtEpochMs: null,
			hasPendingBackfill: false,
			unsupportedAgentIdsByWorkspaceId: new Map(),
			oversizedLinesSkippedByWorkspaceId: new Map(),
			unreadableSourceCountByWorkspaceId: new Map(),
			missingSourceCountByWorkspaceId: new Map(),
		};
		const allKeys = Object.keys(inventory.sourcesByIdentityKey).sort();
		for (const key of allKeys) {
			const source = inventory.sourcesByIdentityKey[key];
			if (source && !SUPPORTED_AGENT_IDS.has(source.sourceAgentId)) {
				const unsupported = result.unsupportedAgentIdsByWorkspaceId.get(source.workspaceId) ?? new Set<string>();
				unsupported.add(source.sourceAgentId);
				result.unsupportedAgentIdsByWorkspaceId.set(source.workspaceId, unsupported);
			}
		}
		const supportedKeys = allKeys.filter((key) =>
			SUPPORTED_AGENT_IDS.has(inventory.sourcesByIdentityKey[key]?.sourceAgentId ?? ""),
		);
		const supportedKeySet = new Set(supportedKeys);
		const incompleteKeys = supportedKeys.filter(
			(key) => !completeIdentityKeys.has(key) && !problemsByIdentityKey.has(key),
		);
		const rotated = [...supportedKeys.slice(rotationOffset), ...supportedKeys.slice(0, rotationOffset)];
		rotationOffset = (rotationOffset + MAXIMUM_ROTATED_SOURCES_PER_ROUND) % Math.max(supportedKeys.length, 1);
		const selectedKeys = [
			...new Set([
				...inventory.activeIdentityKeys.filter((key) => supportedKeySet.has(key)),
				...incompleteKeys.slice(0, MAXIMUM_PRIORITIZED_INCOMPLETE_SOURCES_PER_ROUND),
				...rotated.slice(0, MAXIMUM_ROTATED_SOURCES_PER_ROUND),
			]),
		];
		const retentionStartEpochMs = now() - (DAILY_WORK_PROGRESS_TOKEN_USAGE_RETENTION_DAYS - 2) * 86_400_000;
		let remainingBytes = maximumBytesPerRound;
		for (const key of selectedKeys) {
			if (remainingBytes <= 0) break;
			const source = inventory.sourcesByIdentityKey[key];
			if (!source) continue;
			const sourceAgentId = source.sourceAgentId as DailyWorkProgressTokenUsageTranscriptAgentId;
			let sourceComplete = true;
			let problem: SourceProblem | null = null;
			try {
				for (const [fileIndex, filePath] of (await listSourceFiles(key, source)).entries()) {
					if (remainingBytes <= 0) {
						sourceComplete = false;
						break;
					}
					const expectedCursorJson = deps.database.readCursorJson(filePath);
					const read = await measureDailyWorkProgressAsynchronousStage("token_usage_transcript_read", () =>
						readDailyWorkProgressTokenUsageTranscriptFileIncrement({
							sourceAgentId,
							filePath,
							nativeSessionId: source.nativeSessionId,
							cursor: readCursor(expectedCursorJson),
							maximumBytes: Math.min(remainingBytes, MAXIMUM_TRANSCRIPT_BYTES_PER_FILE_PER_ROUND),
							notBeforeEpochMs: Math.max(source.taskIncarnationCreatedAtEpochMs, retentionStartEpochMs),
							readWindowBytes: deps.readWindowBytes,
						}),
					);
					remainingBytes -= read.consumedBytes;
					if (read.missing) {
						// 主转录不存在才算来源缺失；列举后消失的 subagent 文件不影响覆盖。
						if (fileIndex === 0) problem = "missing";
						continue;
					}
					if (!read.reachedEndOfFile) sourceComplete = false;
					if (read.cursor.oversizedLinesSkipped > 0)
						oversizedLinesSkippedByFilePath.set(filePath, {
							workspaceId: source.workspaceId,
							count: read.cursor.oversizedLinesSkipped,
						});
					else oversizedLinesSkippedByFilePath.delete(filePath);
					const nextCursorJson = JSON.stringify(read.cursor);
					if (nextCursorJson === expectedCursorJson && read.requests.length === 0) continue;
					const committed = await measureDailyWorkProgressAsynchronousStage("token_usage_database_write", () =>
						deps.database.commitFileIncrement({
							sourceFilePath: filePath,
							expectedCursorJson,
							nextCursorJson,
							workspaceId: source.workspaceId,
							requests: read.requests,
							nowEpochMs: now(),
						}),
					);
					result.insertedRequestCount += committed.insertedRequestCount;
					if (committed.earliestInsertedOccurredAtEpochMs !== null)
						result.earliestInsertedOccurredAtEpochMs = Math.min(
							result.earliestInsertedOccurredAtEpochMs ?? committed.earliestInsertedOccurredAtEpochMs,
							committed.earliestInsertedOccurredAtEpochMs,
						);
					countDailyWorkProgressCollectionCost("token_usage_requests_inserted", committed.insertedRequestCount);
					countDailyWorkProgressCollectionCost("token_usage_requests_duplicated", committed.duplicateRequestCount);
					await setImmediate();
				}
			} catch {
				problem = "unreadable";
			}
			if (problem) {
				problemsByIdentityKey.set(key, problem);
				completeIdentityKeys.delete(key);
			} else {
				problemsByIdentityKey.delete(key);
				if (sourceComplete) completeIdentityKeys.add(key);
				else completeIdentityKeys.delete(key);
			}
		}
		for (const key of supportedKeys) {
			const source = inventory.sourcesByIdentityKey[key];
			if (!source) continue;
			const problem = problemsByIdentityKey.get(key);
			if (problem === "missing") addCount(result.missingSourceCountByWorkspaceId, source.workspaceId);
			else if (problem === "unreadable") addCount(result.unreadableSourceCountByWorkspaceId, source.workspaceId);
			else if (!completeIdentityKeys.has(key)) result.hasPendingBackfill = true;
		}
		for (const { workspaceId, count } of oversizedLinesSkippedByFilePath.values())
			addCount(result.oversizedLinesSkippedByWorkspaceId, workspaceId, count);
		if (now() - lastPrunedAtEpochMs >= PRUNE_INTERVAL_MS) {
			lastPrunedAtEpochMs = now();
			await measureDailyWorkProgressAsynchronousStage("token_usage_database_write", () =>
				deps.database.prune(now()),
			);
		}
		return result;
	};
}
