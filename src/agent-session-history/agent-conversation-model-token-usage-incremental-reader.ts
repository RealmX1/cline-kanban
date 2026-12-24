// 从 harness 原生会话记录里读出「截至此刻的累计模型 token 用量」（按 task 归因的资源占用采集，S5）。
//
//   - Claude Code：transcript 的每条 assistant 记录带 message.usage。同一个 message 的多个内容块会各写
//     一行、重复携带同一份 usage，所以按 message.id 去重（后写覆盖先写）。subagent 的记录在
//     `<transcript 去掉 .jsonl>/subagents/` 下（含直属 `agent-*.jsonl` 与嵌套 `workflows/wf_*/agent-*.jsonl`），
//     一并计入；主 transcript 里没有 sidechain 行，不会重复。
//   - Codex：rollout 里的 event_msg.token_count 本身就是会话累计值，取最后一个即可（另带 rate_limits）。
//
// 读取用依赖包里的 readAppendedCompleteJsonLines 按偏移量增量读，每次读到追平为止：有界读取器
// （readBoundedJsonLines）超预算时会丢掉中间段，拿它做累计会少算。文件被截断 / 重写时清空状态从头读。
// transcript 格式不是公开契约：读不懂的行跳过，宁可少算，不可报错。
//
// 单行长过单次读取预算（窗口里一个换行都没有）时，依赖包不推进 offset、却仍报「预算外还有字节」，
// 照原样循环会原地重读、永不返回（监视器的单飞标志随之永久卡住）。这里的取舍是**整行跳过并前进**：
//   - 不放大窗口：预算本来就是为了挡住一次性分配超大 Buffer，为一行放大等于让它失效；
//   - 不「本轮放弃、下轮再试」：同一行下轮仍然超长，该文件此后的用量会永久停在这一行之前；
//   - 跳过的通常是巨型工具结果 / 用户内容这类不带 usage 的行；Claude Code 的同一 message 的每个内容块
//     各写一行、重复携带同一份 usage，只有「唯一内容块超长」才会真的丢掉那条 message 的用量。
// 跳过不是悄悄的：跳过行数随累计快照写进 journal（transcriptLinesSkippedForExceedingIncrementalReadBudgetCount），
// 读报告时能看出这份累计值是下界。

import type { BigIntStats, Dirent } from "node:fs";
import { lstat, open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import {
	DEFAULT_MAX_INCREMENTAL_READ_BYTES,
	parseTranscriptJsonRecord,
	readAppendedCompleteJsonLines,
} from "agent-conversation-exploration-thread-graph/harness-claude-code";
import { openCodexTranscriptHistoryReadSource } from "./codex-transcript-history-read-source";
import {
	codexTranscriptJsonlPath,
	type NativeTranscriptReadHandle,
	openCodexTranscriptReadSource,
	readCodexTranscriptCompleteLinesFromSource,
	statCodexTranscriptReadSource,
} from "./codex-transcript-read-source";

// 寻找超长行结尾换行时的单次读取块大小：跳过超长行只占常量内存。
const OVERSIZED_TRANSCRIPT_LINE_NEWLINE_SCAN_CHUNK_BYTES = 1024 * 1024;

export interface AgentConversationModelTokenUsageTotals {
	cumulativeInputTokens: number;
	cumulativeCacheCreationInputTokens: number;
	cumulativeCacheReadInputTokens: number;
	cumulativeOutputTokens: number;
	cumulativeReasoningOutputTokens: number | null;
	modelIds: string[];
	assistantMessageCount: number;
	// Codex 的额度占用（harness 自报），其余来源为 null。
	codexRateLimitPrimaryUsedPercent: number | null;
	contextWindowSizeTokens: number | null;
	// 因单行长过增量读取预算而整行跳过的行数（> 0 ⇒ 上面的累计值是下界）。
	transcriptLinesSkippedForExceedingIncrementalReadBudgetCount: number;
}

interface ClaudeAssistantMessageUsage {
	inputTokens: number;
	cacheCreationInputTokens: number;
	cacheReadInputTokens: number;
	outputTokens: number;
	modelId: string | null;
}

// 「跳过行数」放在累积状态里：文件被截断重读时它与累积值一起清零，始终描述「当前这份累积缺了几行」。
interface TranscriptLinesSkippedForExceedingIncrementalReadBudgetTally {
	transcriptLinesSkippedForExceedingIncrementalReadBudgetCount: number;
}

export interface ClaudeTranscriptTokenUsageAccumulatorState
	extends TranscriptLinesSkippedForExceedingIncrementalReadBudgetTally {
	usageByAssistantMessageId: Map<string, ClaudeAssistantMessageUsage>;
}

export function createClaudeTranscriptTokenUsageAccumulatorState(): ClaudeTranscriptTokenUsageAccumulatorState {
	return { usageByAssistantMessageId: new Map(), transcriptLinesSkippedForExceedingIncrementalReadBudgetCount: 0 };
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function readTokenCount(record: Record<string, unknown> | null, key: string): number {
	const value = record?.[key];
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

/** Claude Code 一条 assistant 记录里的 API 用量字段；同一 message.id 的各内容块行携带同一份。 */
export interface ClaudeAssistantMessageTokenUsageRecord extends ClaudeAssistantMessageUsage {
	messageId: string;
	/** cache_creation 细分；旧记录没有细分时为 null。 */
	cacheCreationEphemeral5mInputTokens: number | null;
	cacheCreationEphemeral1hInputTokens: number | null;
	/** output_tokens 中的思考部分（已含在 outputTokens 内）。 */
	outputThinkingTokens: number | null;
	serviceTier: string | null;
	inferenceGeo: string | null;
	speed: string | null;
}

export function readClaudeAssistantMessageTokenUsage(
	transcriptRecord: Record<string, unknown>,
): ClaudeAssistantMessageTokenUsageRecord | null {
	if (transcriptRecord.type !== "assistant") return null;
	const message = asRecord(transcriptRecord.message);
	const usage = asRecord(message?.usage);
	const messageId = typeof message?.id === "string" ? message.id : null;
	if (!message || !usage || messageId === null) return null;
	const cacheCreation = asRecord(usage.cache_creation);
	const outputDetails = asRecord(usage.output_tokens_details);
	const readOptionalString = (key: string) => (typeof usage[key] === "string" ? (usage[key] as string) : null);
	return {
		messageId,
		inputTokens: readTokenCount(usage, "input_tokens"),
		cacheCreationInputTokens: readTokenCount(usage, "cache_creation_input_tokens"),
		cacheReadInputTokens: readTokenCount(usage, "cache_read_input_tokens"),
		outputTokens: readTokenCount(usage, "output_tokens"),
		modelId: typeof message.model === "string" ? message.model : null,
		cacheCreationEphemeral5mInputTokens: cacheCreation
			? readTokenCount(cacheCreation, "ephemeral_5m_input_tokens")
			: null,
		cacheCreationEphemeral1hInputTokens: cacheCreation
			? readTokenCount(cacheCreation, "ephemeral_1h_input_tokens")
			: null,
		outputThinkingTokens: outputDetails ? readTokenCount(outputDetails, "thinking_tokens") : null,
		serviceTier: readOptionalString("service_tier"),
		inferenceGeo: readOptionalString("inference_geo"),
		speed: readOptionalString("speed"),
	};
}

export function accumulateClaudeTranscriptRecordsIntoTokenUsage(
	state: ClaudeTranscriptTokenUsageAccumulatorState,
	transcriptRecords: readonly Record<string, unknown>[],
): void {
	for (const transcriptRecord of transcriptRecords) {
		const usage = readClaudeAssistantMessageTokenUsage(transcriptRecord);
		if (!usage) {
			continue;
		}
		state.usageByAssistantMessageId.set(usage.messageId, {
			inputTokens: usage.inputTokens,
			cacheCreationInputTokens: usage.cacheCreationInputTokens,
			cacheReadInputTokens: usage.cacheReadInputTokens,
			outputTokens: usage.outputTokens,
			modelId: usage.modelId,
		});
	}
}

export function summarizeClaudeTranscriptTokenUsage(
	states: readonly ClaudeTranscriptTokenUsageAccumulatorState[],
): AgentConversationModelTokenUsageTotals {
	const totals: AgentConversationModelTokenUsageTotals = {
		cumulativeInputTokens: 0,
		cumulativeCacheCreationInputTokens: 0,
		cumulativeCacheReadInputTokens: 0,
		cumulativeOutputTokens: 0,
		cumulativeReasoningOutputTokens: null,
		modelIds: [],
		assistantMessageCount: 0,
		codexRateLimitPrimaryUsedPercent: null,
		contextWindowSizeTokens: null,
		transcriptLinesSkippedForExceedingIncrementalReadBudgetCount: 0,
	};
	const modelIds = new Set<string>();
	// 跨主转录与子代理文件统一按 message.id 去重（与每日统计 SQLite 的 claude:<message.id> 口径一致）。
	const mergedUsageByMessageId = new Map<string, ClaudeAssistantMessageUsage>();
	for (const state of states) {
		totals.transcriptLinesSkippedForExceedingIncrementalReadBudgetCount +=
			state.transcriptLinesSkippedForExceedingIncrementalReadBudgetCount;
		for (const [messageId, usage] of state.usageByAssistantMessageId) {
			mergedUsageByMessageId.set(messageId, usage);
		}
	}
	for (const usage of mergedUsageByMessageId.values()) {
		totals.cumulativeInputTokens += usage.inputTokens;
		totals.cumulativeCacheCreationInputTokens += usage.cacheCreationInputTokens;
		totals.cumulativeCacheReadInputTokens += usage.cacheReadInputTokens;
		totals.cumulativeOutputTokens += usage.outputTokens;
		totals.assistantMessageCount += 1;
		if (usage.modelId !== null) {
			modelIds.add(usage.modelId);
		}
	}
	totals.modelIds = Array.from(modelIds).sort();
	return totals;
}

export interface CodexRolloutRateLimitsObservation {
	rateLimitsPayload: Record<string, unknown>;
	observedAtEpochMs: number | null;
	rolloutPath: string;
}

export interface CodexRolloutTokenUsageAccumulatorState
	extends TranscriptLinesSkippedForExceedingIncrementalReadBudgetTally {
	latestTotals: AgentConversationModelTokenUsageTotals | null;
	latestRateLimitsPayload: Record<string, unknown> | null;
	latestRateLimitsObservedAtEpochMs: number | null;
	modelIds: Set<string>;
}

export function createCodexRolloutTokenUsageAccumulatorState(): CodexRolloutTokenUsageAccumulatorState {
	return {
		latestTotals: null,
		latestRateLimitsPayload: null,
		latestRateLimitsObservedAtEpochMs: null,
		modelIds: new Set(),
		transcriptLinesSkippedForExceedingIncrementalReadBudgetCount: 0,
	};
}

export interface CodexTokenUsageBreakdown {
	uncachedInputTokens: number;
	cachedInputTokens: number;
	cacheWriteInputTokens: number;
	/** 已含 reasoning_output_tokens。 */
	outputTokens: number;
	reasoningOutputTokens: number;
}

/** 读 token_count 里的一份用量（total_token_usage 或 last_token_usage）。 */
export function readCodexTokenUsageBreakdown(usage: Record<string, unknown>): CodexTokenUsageBreakdown {
	// Codex 的 input_tokens 含已缓存部分；拆成「未缓存输入 + 缓存读」，与 Claude 的口径对齐。
	const inputTokensIncludingCached = readTokenCount(usage, "input_tokens");
	const cachedInputTokens = readTokenCount(usage, "cached_input_tokens");
	return {
		uncachedInputTokens: Math.max(0, inputTokensIncludingCached - cachedInputTokens),
		cachedInputTokens,
		cacheWriteInputTokens: readTokenCount(usage, "cache_write_input_tokens"),
		outputTokens: readTokenCount(usage, "output_tokens"),
		reasoningOutputTokens: readTokenCount(usage, "reasoning_output_tokens"),
	};
}

export function accumulateCodexRolloutRecordsIntoTokenUsage(
	state: CodexRolloutTokenUsageAccumulatorState,
	rolloutRecords: readonly Record<string, unknown>[],
): void {
	for (const rolloutRecord of rolloutRecords) {
		const payload = asRecord(rolloutRecord.payload);
		if (rolloutRecord.type === "turn_context" && typeof payload?.model === "string") {
			state.modelIds.add(payload.model);
			continue;
		}
		if (rolloutRecord.type !== "event_msg" || payload?.type !== "token_count") {
			continue;
		}
		const info = asRecord(payload.info);
		const totalTokenUsage = asRecord(info?.total_token_usage);
		if (!totalTokenUsage) {
			continue;
		}
		const rateLimitsRecord = asRecord(payload.rate_limits);
		const primaryRateLimit = asRecord(rateLimitsRecord?.primary);
		const primaryUsedPercent = primaryRateLimit?.used_percent;
		const contextWindowSize = info?.model_context_window;
		const breakdown = readCodexTokenUsageBreakdown(totalTokenUsage);
		if (rateLimitsRecord) {
			state.latestRateLimitsPayload = rateLimitsRecord;
			const rawTs = rolloutRecord.timestamp ?? payload.timestamp;
			if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
				state.latestRateLimitsObservedAtEpochMs =
					rawTs < 10_000_000_000 ? Math.round(rawTs * 1000) : Math.round(rawTs);
			} else if (typeof rawTs === "string" && Number.isFinite(Date.parse(rawTs))) {
				state.latestRateLimitsObservedAtEpochMs = Date.parse(rawTs);
			} else {
				state.latestRateLimitsObservedAtEpochMs = null;
			}
		}
		state.latestTotals = {
			cumulativeInputTokens: breakdown.uncachedInputTokens,
			cumulativeCacheCreationInputTokens: breakdown.cacheWriteInputTokens,
			cumulativeCacheReadInputTokens: breakdown.cachedInputTokens,
			cumulativeOutputTokens: breakdown.outputTokens,
			cumulativeReasoningOutputTokens: breakdown.reasoningOutputTokens,
			modelIds: [],
			assistantMessageCount: 0,
			codexRateLimitPrimaryUsedPercent: typeof primaryUsedPercent === "number" ? primaryUsedPercent : null,
			contextWindowSizeTokens: typeof contextWindowSize === "number" ? contextWindowSize : null,
			transcriptLinesSkippedForExceedingIncrementalReadBudgetCount: 0,
		};
	}
}

export function summarizeCodexRolloutTokenUsage(
	state: CodexRolloutTokenUsageAccumulatorState,
): AgentConversationModelTokenUsageTotals | null {
	return state.latestTotals === null
		? null
		: {
				...state.latestTotals,
				modelIds: Array.from(state.modelIds).sort(),
				transcriptLinesSkippedForExceedingIncrementalReadBudgetCount:
					state.transcriptLinesSkippedForExceedingIncrementalReadBudgetCount,
			};
}

interface IncrementallyReadTranscriptFileState<TAccumulatorState> {
	nextByteOffset: number;
	accumulatorState: TAccumulatorState;
	sourceFileIdentity?: string;
}

// 从 scanStartByteOffset 起找第一个换行，返回它之后的偏移；读到（扫描开始时的）文件尾仍没有换行就返回 null。
export async function findByteOffsetAfterNextNewline(
	filePath: string,
	scanStartByteOffset: number,
	codexSource?: NativeTranscriptReadHandle,
): Promise<number | null> {
	const fileHandle = codexSource ?? (await open(filePath, "r"));
	try {
		const fileSizeBytesWhenScanStarted = (await fileHandle.stat()).size;
		const scanChunkBuffer = Buffer.allocUnsafe(OVERSIZED_TRANSCRIPT_LINE_NEWLINE_SCAN_CHUNK_BYTES);
		let scanByteOffset = scanStartByteOffset;
		while (scanByteOffset < fileSizeBytesWhenScanStarted) {
			const { bytesRead } = await fileHandle.read(
				scanChunkBuffer,
				0,
				Math.min(OVERSIZED_TRANSCRIPT_LINE_NEWLINE_SCAN_CHUNK_BYTES, fileSizeBytesWhenScanStarted - scanByteOffset),
				scanByteOffset,
			);
			if (bytesRead === 0) {
				return null;
			}
			const newlineIndex = scanChunkBuffer.subarray(0, bytesRead).indexOf(0x0a);
			if (newlineIndex >= 0) {
				return scanByteOffset + newlineIndex + 1;
			}
			scanByteOffset += bytesRead;
		}
		return null;
	} finally {
		if (!codexSource) await fileHandle.close();
	}
}

// 读到追平为止；文件被截断 / 重写就清空累积从头读。每一轮要么 offset 前进、要么返回，绝不原地重读。
async function readTranscriptFileIncrementally<
	TAccumulatorState extends TranscriptLinesSkippedForExceedingIncrementalReadBudgetTally,
>(
	filePath: string,
	fileState: IncrementallyReadTranscriptFileState<TAccumulatorState>,
	createAccumulatorState: () => TAccumulatorState,
	accumulate: (state: TAccumulatorState, records: Record<string, unknown>[]) => void,
	maxIncrementalReadBytes: number,
	codexSource?: NativeTranscriptReadHandle,
): Promise<void> {
	for (;;) {
		const chunkStartByteOffset = fileState.nextByteOffset;
		const readResult = await (codexSource
			? readCodexTranscriptCompleteLinesFromSource(codexSource, chunkStartByteOffset, maxIncrementalReadBytes)
			: readAppendedCompleteJsonLines(filePath, chunkStartByteOffset, maxIncrementalReadBytes));
		if (readResult.fileWasTruncated) {
			fileState.nextByteOffset = 0;
			fileState.accumulatorState = createAccumulatorState();
			continue;
		}
		const records = readResult.completeLines
			.map((line) => parseTranscriptJsonRecord(line))
			.filter((record): record is Record<string, unknown> => record !== null);
		accumulate(fileState.accumulatorState, records);
		fileState.nextByteOffset = readResult.nextByteOffset;
		if (!readResult.appendedBytesRemainBeyondIncrementalReadBudget) {
			return;
		}
		if (readResult.nextByteOffset > chunkStartByteOffset) {
			continue;
		}
		// 读了一整个预算窗口却没推进：从 chunkStartByteOffset 起的这一行长过预算（窗口内已确认没有换行，
		// 所以从窗口之后接着找）。取舍见文件头注释。
		const byteOffsetAfterOversizedLine = await findByteOffsetAfterNextNewline(
			filePath,
			chunkStartByteOffset + maxIncrementalReadBytes,
			codexSource,
		);
		if (byteOffsetAfterOversizedLine === null) {
			// 这一行还没写完：本轮停在它的行首，等它写完（文件签名随之变化）下一轮再跳。
			return;
		}
		fileState.nextByteOffset = byteOffsetAfterOversizedLine;
		fileState.accumulatorState.transcriptLinesSkippedForExceedingIncrementalReadBudgetCount += 1;
	}
}

export function resolveClaudeSubagentTranscriptDirectoryPath(transcriptPath: string): string {
	return join(transcriptPath.replace(/\.jsonl$/, ""), "subagents");
}

const CLAUDE_SUBAGENT_TRANSCRIPT_MAX_DEPTH = 6;
const CLAUDE_SUBAGENT_TRANSCRIPT_MAX_FILES = 512;
const CLAUDE_SUBAGENT_TRANSCRIPT_MAX_DIRECTORIES = 512;

export interface ClaudeSubagentTranscriptDiscoveryResult {
	/** 递归目录下所有匹配的 `agent-*.jsonl` 文件路径（按路径字典序稳定排序）。 */
	filePaths: string[];
	/** 遍历到的目录清单（含根 `subagents/`），供调用方做轻量增量 stat 签名检测。 */
	directoryPaths: string[];
	/** 各目录 dev:ino:mtimeNs:ctimeNs 的有序签名；根目录不存在时为 "none"，不可读时为 "unreadable"。 */
	directoryTreeSignature: string;
	/** 是否触发了深度、目录数或文件数上限截断。 */
	truncated: boolean;
	/** 遍历过程中遇到权限/I/O 错误而跳过的子目录数（单子目录出错不阻断主转录与其他子代理）。 */
	unreadableSubdirectoryCount: number;
}

function isMissingPathError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

function compareStringsLexicographically(left: string, right: string): number {
	return left < right ? -1 : left > right ? 1 : 0;
}

function isClaudeSubagentTranscriptFileName(fileName: string): boolean {
	return fileName.startsWith("agent-") && fileName.endsWith(".jsonl");
}

export async function computeClaudeSubagentDirectoryTreeSignature(
	directoryPaths: readonly string[],
): Promise<string | null> {
	if (directoryPaths.length === 0) return null;
	const signatureParts: string[] = [];
	for (const directoryPath of directoryPaths) {
		const directoryStats = await lstat(directoryPath, { bigint: true }).catch(() => null);
		if (!directoryStats || directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) return null;
		signatureParts.push(
			`${directoryPath}=${directoryStats.dev}:${directoryStats.ino}:${directoryStats.mtimeNs}:${directoryStats.ctimeNs}`,
		);
	}
	return signatureParts.join("|");
}

export async function listClaudeSubagentTranscriptFiles(
	transcriptPath: string,
	options: { maxDepth?: number; maxFiles?: number; maxDirectories?: number } = {},
): Promise<ClaudeSubagentTranscriptDiscoveryResult> {
	const maxDepth = options.maxDepth ?? CLAUDE_SUBAGENT_TRANSCRIPT_MAX_DEPTH;
	const maxFiles = options.maxFiles ?? CLAUDE_SUBAGENT_TRANSCRIPT_MAX_FILES;
	const maxDirectories = options.maxDirectories ?? CLAUDE_SUBAGENT_TRANSCRIPT_MAX_DIRECTORIES;
	const subagentDirectoryPath = resolveClaudeSubagentTranscriptDirectoryPath(transcriptPath);
	let rootStats: BigIntStats;
	try {
		rootStats = await lstat(subagentDirectoryPath, { bigint: true });
	} catch (error) {
		if (isMissingPathError(error)) {
			return {
				filePaths: [],
				directoryPaths: [],
				directoryTreeSignature: "none",
				truncated: false,
				unreadableSubdirectoryCount: 0,
			};
		}
		return {
			filePaths: [],
			directoryPaths: [],
			directoryTreeSignature: "unreadable",
			truncated: false,
			unreadableSubdirectoryCount: 1,
		};
	}
	if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) {
		return {
			filePaths: [],
			directoryPaths: [],
			directoryTreeSignature: "none",
			truncated: false,
			unreadableSubdirectoryCount: 0,
		};
	}

	const filePaths: string[] = [];
	const directoryPaths: string[] = [];
	const signatureParts: string[] = [];
	let truncated = false;
	let unreadableSubdirectoryCount = 0;
	// 安全内存上限：防病态目录树撑爆待展开队列，同时允许跨兄弟分支比较全局 mtimeNs 避免先入队分支饿死其他分支。
	const maxPendingDirectories = Math.max(maxDirectories * 4, maxDirectories);
	const pending: Array<{ directoryPath: string; depth: number; stats: BigIntStats }> = [
		{ directoryPath: subagentDirectoryPath, depth: 0, stats: rootStats },
	];

	const comparePendingDirectoryPriority = (
		left: { directoryPath: string; depth: number; stats: BigIntStats },
		right: { directoryPath: string; depth: number; stats: BigIntStats },
	): number => {
		// 根目录优先，其余全局按最近修改时间降序，时间相同时浅层与字典序优先。
		if (left.depth === 0 && right.depth !== 0) return -1;
		if (right.depth === 0 && left.depth !== 0) return 1;
		if (left.stats.mtimeNs !== right.stats.mtimeNs) {
			return left.stats.mtimeNs > right.stats.mtimeNs ? -1 : 1;
		}
		if (left.depth !== right.depth) return left.depth - right.depth;
		return compareStringsLexicographically(left.directoryPath, right.directoryPath);
	};

	while (pending.length > 0 && directoryPaths.length < maxDirectories) {
		pending.sort(comparePendingDirectoryPriority);
		const current = pending.shift();
		if (!current) break;
		directoryPaths.push(current.directoryPath);
		signatureParts.push(
			`${current.directoryPath}=${current.stats.dev}:${current.stats.ino}:${current.stats.mtimeNs}:${current.stats.ctimeNs}`,
		);
		let entries: Dirent[];
		try {
			entries = await readdir(current.directoryPath, { withFileTypes: true });
		} catch (error) {
			if (!isMissingPathError(error)) {
				unreadableSubdirectoryCount += 1;
			}
			continue;
		}
		const sortedEntries = [...entries].sort((left, right) =>
			compareStringsLexicographically(String(left.name), String(right.name)),
		);
		for (const entry of sortedEntries) {
			const entryName = String(entry.name);
			const entryPath = join(current.directoryPath, entryName);
			if (entry.isSymbolicLink()) continue;
			let isDirectory = entry.isDirectory();
			let isFile = entry.isFile();
			if (!isDirectory && !isFile) {
				// 某些文件系统（如部分 FUSE/XFS）的 dirent.d_type 可能为 DT_UNKNOWN，需 lstat 兜底且不跟随软链。
				let entryStats: BigIntStats;
				try {
					entryStats = await lstat(entryPath, { bigint: true });
				} catch (error) {
					if (!isMissingPathError(error)) {
						unreadableSubdirectoryCount += 1;
					}
					continue;
				}
				if (entryStats.isSymbolicLink()) continue;
				isDirectory = entryStats.isDirectory();
				isFile = entryStats.isFile();
			}
			if (isFile) {
				if (isClaudeSubagentTranscriptFileName(entryName)) {
					if (filePaths.length < maxFiles) {
						filePaths.push(entryPath);
					} else {
						truncated = true;
					}
				}
				continue;
			}
			if (isDirectory) {
				if (current.depth >= maxDepth) {
					truncated = true;
					continue;
				}
				let childStats: BigIntStats;
				try {
					childStats = await lstat(entryPath, { bigint: true });
				} catch (error) {
					if (!isMissingPathError(error)) {
						unreadableSubdirectoryCount += 1;
					}
					continue;
				}
				if (childStats.isSymbolicLink() || !childStats.isDirectory()) continue;
				pending.push({ directoryPath: entryPath, depth: current.depth + 1, stats: childStats });
			}
		}
		if (pending.length > maxPendingDirectories) {
			pending.sort(comparePendingDirectoryPriority);
			pending.length = maxPendingDirectories;
			truncated = true;
		}
	}
	if (pending.length > 0) {
		truncated = true;
	}

	filePaths.sort(compareStringsLexicographically);
	return {
		filePaths,
		directoryPaths,
		directoryTreeSignature: signatureParts.join("|"),
		truncated,
		unreadableSubdirectoryCount,
	};
}

// 每个 transcript 文件各自保留读取偏移与累积状态：长寿会话每次只读新增的字节。
// maxIncrementalReadBytes 只为测试可调（默认沿用依赖包的单次读取预算）。
export function createAgentConversationModelTokenUsageIncrementalReader(
	options: {
		maxIncrementalReadBytes?: number;
		onCodexRateLimitsObserved?: (observation: CodexRolloutRateLimitsObservation) => void;
	} = {},
) {
	const maxIncrementalReadBytes = options.maxIncrementalReadBytes ?? DEFAULT_MAX_INCREMENTAL_READ_BYTES;
	const claudeFileStates = new Map<
		string,
		IncrementallyReadTranscriptFileState<ClaudeTranscriptTokenUsageAccumulatorState>
	>();
	const codexFileStates = new Map<
		string,
		IncrementallyReadTranscriptFileState<CodexRolloutTokenUsageAccumulatorState>
	>();

	const readClaudeFile = async (filePath: string): Promise<ClaudeTranscriptTokenUsageAccumulatorState> => {
		let fileState = claudeFileStates.get(filePath);
		if (!fileState) {
			fileState = { nextByteOffset: 0, accumulatorState: createClaudeTranscriptTokenUsageAccumulatorState() };
			claudeFileStates.set(filePath, fileState);
		}
		await readTranscriptFileIncrementally(
			filePath,
			fileState,
			createClaudeTranscriptTokenUsageAccumulatorState,
			accumulateClaudeTranscriptRecordsIntoTokenUsage,
			maxIncrementalReadBytes,
		);
		return fileState.accumulatorState;
	};

	return {
		readClaudeCodeCumulativeTokenUsage: async (
			transcriptPath: string,
		): Promise<{ totals: AgentConversationModelTokenUsageTotals; subagentTranscriptCount: number }> => {
			const states = [await readClaudeFile(transcriptPath)];
			let subagentTranscriptFilePaths: string[] = [];
			try {
				subagentTranscriptFilePaths = (await listClaudeSubagentTranscriptFiles(transcriptPath)).filePaths;
			} catch {
				// 没有 subagent 目录或目录暂时不可读。
			}
			for (const filePath of subagentTranscriptFilePaths) {
				states.push(await readClaudeFile(filePath));
			}
			return {
				totals: summarizeClaudeTranscriptTokenUsage(states),
				subagentTranscriptCount: subagentTranscriptFilePaths.length,
			};
		},
		readCodexCumulativeTokenUsage: async (
			rolloutPath: string,
			nativeSessionId?: string,
		): Promise<AgentConversationModelTokenUsageTotals | null> => {
			const logicalPath = codexTranscriptJsonlPath(rolloutPath);
			let fileState = codexFileStates.get(logicalPath);
			if (!fileState) {
				fileState = { nextByteOffset: 0, accumulatorState: createCodexRolloutTokenUsageAccumulatorState() };
				codexFileStates.set(logicalPath, fileState);
			}
			const source = nativeSessionId
				? await openCodexTranscriptHistoryReadSource(rolloutPath, nativeSessionId)
				: await openCodexTranscriptReadSource(rolloutPath);
			try {
				const metadata = await source.stat();
				const sourceFileIdentity = `${metadata.dev}:${metadata.ino}`;
				if (fileState.sourceFileIdentity && fileState.sourceFileIdentity !== sourceFileIdentity) {
					fileState.nextByteOffset = 0;
					fileState.accumulatorState = createCodexRolloutTokenUsageAccumulatorState();
				}
				fileState.sourceFileIdentity = sourceFileIdentity;
				const previousRateLimitsRef = fileState.accumulatorState.latestRateLimitsPayload;
				await readTranscriptFileIncrementally(
					rolloutPath,
					fileState,
					createCodexRolloutTokenUsageAccumulatorState,
					accumulateCodexRolloutRecordsIntoTokenUsage,
					maxIncrementalReadBytes,
					source,
				);
				if (
					fileState.accumulatorState.latestRateLimitsPayload &&
					fileState.accumulatorState.latestRateLimitsPayload !== previousRateLimitsRef
				) {
					options.onCodexRateLimitsObserved?.({
						rateLimitsPayload: fileState.accumulatorState.latestRateLimitsPayload,
						observedAtEpochMs: fileState.accumulatorState.latestRateLimitsObservedAtEpochMs,
						rolloutPath: logicalPath,
					});
				}
			} finally {
				await source.close();
			}
			return summarizeCodexRolloutTokenUsage(fileState.accumulatorState);
		},
		// 供调用方决定要不要重读（大小 / 修改时间没变就跳过）。
		readTranscriptFileSignature: async (filePath: string, nativeSessionId?: string): Promise<string | null> => {
			try {
				const fileStats = nativeSessionId
					? await statCodexTranscriptReadSource(filePath, nativeSessionId, "usage_signature_check")
					: await stat(filePath).catch(() =>
							statCodexTranscriptReadSource(filePath, undefined, "usage_signature_check"),
						);
				return `${fileStats.size}:${fileStats.mtimeMs}`;
			} catch {
				return null;
			}
		},
		// Claude 专用签名：同时纳入主转录与递归 subagents/ 目录下各子代理文件的尺寸与最新 mtime，
		// 避免主转录静默等待 workflow 子代理期间被诊断采样器跳过。
		readClaudeTranscriptBundleSignature: async (transcriptPath: string): Promise<string | null> => {
			try {
				const mainStats = await stat(transcriptPath);
				let latestModifiedAtMs = mainStats.mtimeMs;
				let subagentTotalBytes = 0;
				let subagentLatestMtimeMs = 0;
				const discovery = await listClaudeSubagentTranscriptFiles(transcriptPath);
				for (const subagentFilePath of discovery.filePaths) {
					const subStats = await stat(subagentFilePath).catch(() => null);
					if (!subStats?.isFile()) continue;
					subagentTotalBytes += subStats.size;
					if (subStats.mtimeMs > subagentLatestMtimeMs) subagentLatestMtimeMs = subStats.mtimeMs;
					if (subStats.mtimeMs > latestModifiedAtMs) latestModifiedAtMs = subStats.mtimeMs;
				}
				return `${mainStats.size}:${latestModifiedAtMs}|${mainStats.mtimeMs}|${discovery.filePaths.length}|${subagentTotalBytes}|${subagentLatestMtimeMs}|${discovery.directoryTreeSignature}`;
			} catch {
				return null;
			}
		},
	};
}

export type AgentConversationModelTokenUsageIncrementalReader = ReturnType<
	typeof createAgentConversationModelTokenUsageIncrementalReader
>;
