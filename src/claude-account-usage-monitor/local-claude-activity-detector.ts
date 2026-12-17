import { open, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import type {
	LocalClaudeActivityEvidence,
	LocalClaudeActivityKanbanSessionEvidence,
	LocalClaudeActivityTranscriptFileEvidence,
} from "../core/claude-account-usage-monitor-contract";
import { resolveSessionFacets } from "../core/session-activity";
import {
	buildProcessLifetimeIdentityKey,
	type PosixProcessResourceTableRow,
	readKanbanEnvironmentVariablesForProcessIds,
	readPosixProcessResourceTable,
	readProcessCommandLinesForProcessIds,
} from "../diagnostics/posix-process-table-with-resource-columns-reader";
import { resolveClaudeConfigDirectoryPath } from "./claude-config-usage-cache-reader";

export interface WorkspaceTaskSessionSummaryEntry {
	workspaceId: string;
	summary: RuntimeTaskSessionSummary;
}

export interface LocalClaudeProcessInspector {
	readProcessTable: () => Promise<PosixProcessResourceTableRow[]>;
	readCommandLinesForProcessIds: (processIds: readonly number[]) => Promise<Map<number, string>>;
	readKanbanEnvironmentVariablesForProcessIds?: (
		processIds: readonly number[],
	) => Promise<Map<number, Record<string, string>>>;
}

export interface LocalClaudeActivityDetectorOptions {
	listKanbanSessionSummaries: () => WorkspaceTaskSessionSummaryEntry[];
	claudeProjectsDirectoryPath?: string;
	env?: NodeJS.ProcessEnv;
	homeDirectoryPath?: string;
	processInspector?: LocalClaudeProcessInspector;
	activeProcessCpuDeltaThresholdSeconds?: number;
	// 核对可能先请求窄窗口、再回看更早的活动。只借用采集器的进程基线，不共享可变游标。
	baselineDetector?: LocalClaudeActivityDetector;
	warn?: (message: string) => void;
	now?: () => number;
}

export interface LocalClaudeActivityCollectionInput {
	windowStartEpochMs: number;
	windowEndEpochMs: number;
	graceWindowMs: number;
	probePid: number | null;
}

export interface LocalClaudeActivityDetectorDiagnostics {
	summaryListErrorCount: number;
	transcriptReadErrorCount: number;
	processInspectionErrorCount: number;
}

export interface LocalClaudeActivityDetector {
	observeKanbanSessionSummaries: (
		entries: readonly WorkspaceTaskSessionSummaryEntry[],
		observedAtEpochMs?: number,
	) => void;
	collectLocalClaudeActivityEvidence: (
		input: LocalClaudeActivityCollectionInput,
	) => Promise<LocalClaudeActivityEvidence>;
	getLastLocalClaudeActivityAtEpochMs: (windowEndEpochMs?: number) => number | null;
	getDiagnostics: () => LocalClaudeActivityDetectorDiagnostics;
	readProcessBaseline?: (key: string) => TrackedProcessMetadata | undefined;
	readProcessActivity?: () => ReadonlyMap<string, number>;
}

const KANBAN_ACTIVITY_RETENTION_MS = 24 * 60 * 60 * 1_000;
const TRANSCRIPT_ACTIVITY_MIN_RETENTION_MS = 2 * 60 * 60 * 1_000;
const PROCESS_ACTIVITY_RETENTION_MS = 2 * 60 * 60 * 1_000;
const LIVE_OBSERVATION_LAG_MS = 5_000;
const INITIAL_TRANSCRIPT_TAIL_BYTES = 512 * 1024;
const MAX_TRANSCRIPT_READ_BYTES_PER_TICK = 2 * 1024 * 1024;
const DEFAULT_ACTIVE_CPU_DELTA_THRESHOLD_SECONDS = 0.5;
const COMMAND_PREFIX_MAX_CHARS = 4_096;

// 读数写入和当前轮实时取证之间会有短暂延迟。只调整当轮归因，不修改真实观察时间，
// 也不把已知在读数之后才开始的进程或会话归入该窗口。
function projectLiveObservation(observedAt: number, startedAt: number | null, end: number): number | null {
	if (observedAt <= end) return observedAt;
	return startedAt !== null && startedAt <= end && observedAt - end <= LIVE_OBSERVATION_LAG_MS ? end : null;
}

interface TranscriptFileCursor {
	inode: number;
	byteOffset: number;
	startedMidFile: boolean;
	recentEntries: Array<{ timestampEpochMs: number; tokenDelta: number }>;
}

interface TrackedProcessMetadata {
	commandLineResolved: boolean;
	isClaudeCli: boolean;
	isProbeByEnv: boolean;
	isOneShotPrint: boolean;
	cumulativeCpuTimeSeconds: number;
	seenAtEpochMs: number;
}

function asNonNegativeInteger(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function extractAssistantUsageTokenCountFromJsonlLine(
	line: string,
	fallbackEpochMs: number,
): {
	timestampEpochMs: number;
	tokenDelta: number;
} | null {
	const trimmed = line.trim();
	if (trimmed.length === 0 || !trimmed.startsWith("{")) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return null;
		}
		const record = parsed as Record<string, unknown>;
		if (record.type !== "assistant") {
			return null;
		}
		const message = record.message;
		if (typeof message !== "object" || message === null || Array.isArray(message)) {
			return null;
		}
		const usage = (message as Record<string, unknown>).usage;
		if (typeof usage !== "object" || usage === null || Array.isArray(usage)) {
			return null;
		}
		const usageObj = usage as Record<string, unknown>;
		const tokenDelta =
			asNonNegativeInteger(usageObj.input_tokens) +
			asNonNegativeInteger(usageObj.output_tokens) +
			asNonNegativeInteger(usageObj.cache_creation_input_tokens) +
			asNonNegativeInteger(usageObj.cache_read_input_tokens);
		if (tokenDelta <= 0) {
			return null;
		}
		const parsedTimestamp =
			typeof record.timestamp === "string" && record.timestamp.length > 0
				? Date.parse(record.timestamp)
				: Number.NaN;
		return {
			timestampEpochMs: Number.isFinite(parsedTimestamp) ? Math.trunc(parsedTimestamp) : Math.trunc(fallbackEpochMs),
			tokenDelta,
		};
	} catch {
		return null;
	}
}

function tokenizeCommandLinePrefix(commandLine: string, maxTokens: number = 32): string[] {
	// 仅解析命令前缀（截断超长 --append-system-prompt 负载，防止误匹配提示词正文或占用内存）。
	const prefix =
		commandLine.length > COMMAND_PREFIX_MAX_CHARS ? commandLine.slice(0, COMMAND_PREFIX_MAX_CHARS) : commandLine;
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let index = 0; index < prefix.length && tokens.length < maxTokens; index += 1) {
		const ch = prefix[index] ?? "";
		if (quote !== null) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/u.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current.length > 0 && tokens.length < maxTokens) {
		tokens.push(current);
	}
	return tokens;
}

function findClaudeExecutableTokenIndex(tokens: readonly string[]): number {
	const first = tokens[0] ?? "";
	const firstBase = basename(first);
	if (firstBase === "claude" || firstBase === "claude.exe") {
		return 0;
	}

	if (firstBase === "env") {
		for (let index = 1; index < tokens.length; index += 1) {
			const token = tokens[index] ?? "";
			if (token === "--" || token.startsWith("-") || token.includes("=")) {
				continue;
			}
			const base = basename(token);
			if (base === "claude" || base === "claude.exe") {
				return index;
			}
			if (base === "node" || base === "bun" || base === "deno" || /^node\d+/u.test(base)) {
				const nestedIndex = findClaudeExecutableTokenIndex(tokens.slice(index));
				return nestedIndex >= 0 ? index + nestedIndex : -1;
			}
			return -1;
		}
		return -1;
	}

	if (firstBase === "node" || firstBase === "bun" || firstBase === "deno" || /^node\d+/u.test(firstBase)) {
		for (let index = 1; index < tokens.length; index += 1) {
			const token = tokens[index] ?? "";
			if (token.startsWith("-")) {
				continue;
			}
			const base = basename(token);
			if (
				base === "claude" ||
				token.includes("@anthropic-ai/claude-code") ||
				/(?:^|\/)claude-code\/(?:cli|bin)\b/u.test(token)
			) {
				return index;
			}
			return -1;
		}
	}
	return -1;
}

/**
 * 精准识别本机 Claude Code CLI 进程，刻意排除 macOS Claude Desktop (`Claude.app`)、
 * `cline-kanban` 自身及无关脚本路径。
 */
export function isClaudeCodeCliCommandLine(commandLine: string): boolean {
	const trimmed = commandLine.trim();
	if (trimmed.length === 0) {
		return false;
	}
	if (trimmed.includes("Claude.app/") || trimmed.includes("Claude Helper")) {
		return false;
	}
	const tokens = tokenizeCommandLinePrefix(trimmed);
	return findClaudeExecutableTokenIndex(tokens) >= 0;
}

function isOneShotPrintOrNoPersistenceClaudeCommandLine(commandLine: string): boolean {
	const tokens = tokenizeCommandLinePrefix(commandLine);
	const claudeIndex = findClaudeExecutableTokenIndex(tokens);
	if (claudeIndex < 0) {
		return false;
	}
	// 只检查 CLI 自身选项，遇到值型参数（如 --append-system-prompt / --system-prompt）跳过其值，避免误伤提示词正文。
	const valueTakingFlags = new Set([
		"--append-system-prompt",
		"--system-prompt",
		"--model",
		"--resume",
		"--session-id",
		"--permission-mode",
		"--settings",
		"--mcp-config",
		"--add-dir",
	]);
	for (let index = claudeIndex + 1; index < tokens.length; index += 1) {
		const token = tokens[index] ?? "";
		if (token === "--") {
			break;
		}
		if (valueTakingFlags.has(token)) {
			index += 1;
			continue;
		}
		if (token === "-p" || token === "--print" || token === "--no-session-persistence") {
			return true;
		}
	}
	return false;
}

function collectProbeDescendantPids(
	rows: readonly PosixProcessResourceTableRow[],
	probePid: number | null,
): Set<number> {
	const excluded = new Set<number>();
	if (probePid === null || probePid <= 0) {
		return excluded;
	}
	const childrenByParentPid = new Map<number, number[]>();
	for (const row of rows) {
		const list = childrenByParentPid.get(row.parentProcessId);
		if (list) {
			list.push(row.processId);
		} else {
			childrenByParentPid.set(row.parentProcessId, [row.processId]);
		}
	}
	const queue: number[] = [probePid];
	excluded.add(probePid);
	while (queue.length > 0) {
		const current = queue.shift();
		if (current === undefined) {
			continue;
		}
		const children = childrenByParentPid.get(current);
		if (!children) {
			continue;
		}
		for (const childPid of children) {
			if (!excluded.has(childPid)) {
				excluded.add(childPid);
				queue.push(childPid);
			}
		}
	}
	return excluded;
}

async function listClaudeTranscriptJsonlPaths(projectsRootPath: string): Promise<string[]> {
	const discovered: string[] = [];
	let projectEntries: Array<{ name: string; isDirectory: () => boolean }>;
	try {
		projectEntries = await readdir(projectsRootPath, { withFileTypes: true });
	} catch {
		return discovered;
	}

	for (const projectEntry of projectEntries) {
		if (!projectEntry.isDirectory()) {
			continue;
		}
		const projectDirPath = join(projectsRootPath, projectEntry.name);
		let sessionEntries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
		try {
			sessionEntries = await readdir(projectDirPath, { withFileTypes: true });
		} catch {
			continue;
		}

		for (const sessionEntry of sessionEntries) {
			const entryPath = join(projectDirPath, sessionEntry.name);
			if (sessionEntry.isFile() && sessionEntry.name.endsWith(".jsonl")) {
				discovered.push(entryPath);
				continue;
			}
			if (!sessionEntry.isDirectory()) {
				continue;
			}
			const subagentsDirPath = join(entryPath, "subagents");
			let subagentEntries: Array<{ name: string; isFile: () => boolean }>;
			try {
				subagentEntries = await readdir(subagentsDirPath, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const subagentEntry of subagentEntries) {
				if (subagentEntry.isFile() && subagentEntry.name.endsWith(".jsonl")) {
					discovered.push(join(subagentsDirPath, subagentEntry.name));
				}
			}
		}
	}

	return discovered;
}

async function readByteRangeBuffer(filePath: string, startOffset: number, length: number): Promise<Buffer> {
	if (length <= 0) {
		return Buffer.alloc(0);
	}
	const handle = await open(filePath, "r");
	try {
		const buffer = Buffer.allocUnsafe(length);
		const { bytesRead } = await handle.read(buffer, 0, length, startOffset);
		return buffer.subarray(0, bytesRead);
	} finally {
		await handle.close();
	}
}

export function createLocalClaudeActivityDetector(
	options: LocalClaudeActivityDetectorOptions,
): LocalClaudeActivityDetector {
	const now = options.now ?? (() => Date.now());
	const activeCpuThreshold =
		options.activeProcessCpuDeltaThresholdSeconds ?? DEFAULT_ACTIVE_CPU_DELTA_THRESHOLD_SECONDS;
	const processInspector: LocalClaudeProcessInspector = options.processInspector ?? {
		readProcessTable: readPosixProcessResourceTable,
		readCommandLinesForProcessIds: readProcessCommandLinesForProcessIds,
		readKanbanEnvironmentVariablesForProcessIds: readKanbanEnvironmentVariablesForProcessIds,
	};
	const projectsRootPath =
		options.claudeProjectsDirectoryPath ??
		join(resolveClaudeConfigDirectoryPath(options.env, options.homeDirectoryPath), "projects");

	// 每个会话分别保留最新的实时观察和有时间戳的有效活动，避免实时观察掩盖较早缓存窗口的证据。
	const kanbanHighWaterBySessionKey = new Map<string, LocalClaudeActivityKanbanSessionEvidence>();
	const transcriptCursors = new Map<string, TranscriptFileCursor>();
	const trackedProcesses = new Map<string, TrackedProcessMetadata>();
	const activeProcessObservedAtByIdentityKey = new Map<string, number>();
	let lastLocalClaudeActivityAtEpochMs: number | null = null;
	let collectedWindow: { end: number; latestActivity: number | null } | null = null;

	const diagnostics: LocalClaudeActivityDetectorDiagnostics = {
		summaryListErrorCount: 0,
		transcriptReadErrorCount: 0,
		processInspectionErrorCount: 0,
	};

	const advanceLastLocalActivity = (epochMs: number): void => {
		if (lastLocalClaudeActivityAtEpochMs === null || epochMs > lastLocalClaudeActivityAtEpochMs) {
			lastLocalClaudeActivityAtEpochMs = epochMs;
		}
	};

	const recordKanbanSessionHighWater = (
		sessionKey: string,
		evidence: LocalClaudeActivityKanbanSessionEvidence,
	): void => {
		const key = `${sessionKey}:${evidence.reason}`;
		const existing = kanbanHighWaterBySessionKey.get(key);
		if (!existing || evidence.observedAtEpochMs >= existing.observedAtEpochMs) {
			kanbanHighWaterBySessionKey.set(key, evidence);
		}
		advanceLastLocalActivity(evidence.observedAtEpochMs);
	};

	const pruneKanbanHighWaterMap = (currentEpochMs: number, earliestNeededMs?: number): void => {
		const cutoff =
			earliestNeededMs !== undefined
				? Math.min(currentEpochMs - KANBAN_ACTIVITY_RETENTION_MS, earliestNeededMs)
				: currentEpochMs - KANBAN_ACTIVITY_RETENTION_MS;
		for (const [key, entry] of kanbanHighWaterBySessionKey) {
			if (entry.observedAtEpochMs < cutoff) {
				kanbanHighWaterBySessionKey.delete(key);
			}
		}
	};

	const observeKanbanSessionSummaries = (
		entries: readonly WorkspaceTaskSessionSummaryEntry[],
		observedAtEpochMs: number = now(),
	): void => {
		for (const entry of entries) {
			const { workspaceId, summary } = entry;
			if (summary.agentId !== "claude") {
				continue;
			}
			const conversationSessionId = summary.taskId;
			const workspaceTaskId = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
			const sessionKey = `${workspaceId}:${conversationSessionId}`;
			const facets = resolveSessionFacets(summary);

			if (facets.liveness === "live" && facets.turnOwner === "agent") {
				recordKanbanSessionHighWater(sessionKey, {
					workspaceId,
					taskId: workspaceTaskId,
					conversationSessionId,
					observedAtEpochMs,
					reason: "active_agent_turn",
				});
			}

			const activityObservedAt = summary.lastEffectiveAgentConversationActivityObservation?.observedAtMs ?? null;
			if (
				activityObservedAt !== null &&
				Number.isFinite(activityObservedAt) &&
				observedAtEpochMs - activityObservedAt <= KANBAN_ACTIVITY_RETENTION_MS
			) {
				recordKanbanSessionHighWater(sessionKey, {
					workspaceId,
					taskId: workspaceTaskId,
					conversationSessionId,
					observedAtEpochMs: activityObservedAt,
					reason: "activity_observation_advanced",
				});
			}
		}
		pruneKanbanHighWaterMap(observedAtEpochMs);
	};

	const scanTranscriptUsageInWindow = async (
		effectiveWindowStartMs: number,
		windowEndEpochMs: number,
	): Promise<LocalClaudeActivityTranscriptFileEvidence[]> => {
		const paths = await listClaudeTranscriptJsonlPaths(projectsRootPath);
		const seenPaths = new Set(paths);
		for (const existingPath of transcriptCursors.keys()) {
			if (!seenPaths.has(existingPath)) {
				transcriptCursors.delete(existingPath);
			}
		}

		const evidenceList: LocalClaudeActivityTranscriptFileEvidence[] = [];
		// 保留下界至少覆盖本次评估窗口起点，防止电脑休眠/重启超过 2 小时后把窗口内合法转录删掉导致误报。
		const retentionCutoff = Math.min(windowEndEpochMs - TRANSCRIPT_ACTIVITY_MIN_RETENTION_MS, effectiveWindowStartMs);

		for (const filePath of paths) {
			let fileStat: Awaited<ReturnType<typeof stat>>;
			try {
				fileStat = await stat(filePath);
			} catch {
				diagnostics.transcriptReadErrorCount += 1;
				continue;
			}

			let cursor = transcriptCursors.get(filePath);
			const inode = Number(fileStat.ino);
			const fileSize = fileStat.size;
			const mtimeMs = fileStat.mtimeMs;

			if (!cursor) {
				if (mtimeMs < effectiveWindowStartMs && (!options.baselineDetector || mtimeMs < retentionCutoff)) {
					transcriptCursors.set(filePath, {
						inode,
						byteOffset: fileSize,
						startedMidFile: false,
						recentEntries: [],
					});
					continue;
				}
				const startOffset = Math.max(0, fileSize - INITIAL_TRANSCRIPT_TAIL_BYTES);
				cursor = { inode, byteOffset: startOffset, startedMidFile: startOffset > 0, recentEntries: [] };
				transcriptCursors.set(filePath, cursor);
			} else if (cursor.inode !== inode || fileSize < cursor.byteOffset) {
				cursor.inode = inode;
				cursor.byteOffset = 0;
				cursor.startedMidFile = false;
			}

			if (fileSize > cursor.byteOffset && mtimeMs >= effectiveWindowStartMs) {
				const unreadBytes = fileSize - cursor.byteOffset;
				let readStart = cursor.byteOffset;
				let readLength = unreadBytes;
				let skippedPartialFirstLine = cursor.startedMidFile;
				if (unreadBytes > MAX_TRANSCRIPT_READ_BYTES_PER_TICK) {
					readStart = fileSize - MAX_TRANSCRIPT_READ_BYTES_PER_TICK;
					readLength = MAX_TRANSCRIPT_READ_BYTES_PER_TICK;
					skippedPartialFirstLine = true;
				}

				try {
					const rawChunk = await readByteRangeBuffer(filePath, readStart, readLength);
					// 在原始 Buffer 上按 0x0a 定位换行字节偏移，彻底避免多字节 UTF-8 被切开后 \uFFFD 导致 byteOffset 漂移。
					const lastNewlineByteIndex = rawChunk.lastIndexOf(0x0a);
					if (lastNewlineByteIndex >= 0) {
						const completeSlice = rawChunk.subarray(0, lastNewlineByteIndex + 1);
						cursor.byteOffset = readStart + completeSlice.byteLength;
						cursor.startedMidFile = false;
						const lines = completeSlice.toString("utf8").split("\n");
						const startIndex = skippedPartialFirstLine ? 1 : 0;
						for (let index = startIndex; index < lines.length; index += 1) {
							const extracted = extractAssistantUsageTokenCountFromJsonlLine(lines[index] ?? "", mtimeMs);
							if (extracted) {
								cursor.recentEntries.push(extracted);
								advanceLastLocalActivity(extracted.timestampEpochMs);
							}
						}
					}
				} catch {
					diagnostics.transcriptReadErrorCount += 1;
				}
			}

			cursor.recentEntries = cursor.recentEntries.filter((item) => item.timestampEpochMs >= retentionCutoff);
			let windowTokenDelta = 0;
			let latestMessageAtEpochMs = 0;
			for (const item of cursor.recentEntries) {
				if (item.timestampEpochMs >= effectiveWindowStartMs && item.timestampEpochMs <= windowEndEpochMs) {
					windowTokenDelta += item.tokenDelta;
					if (item.timestampEpochMs > latestMessageAtEpochMs) {
						latestMessageAtEpochMs = item.timestampEpochMs;
					}
				}
			}

			if (windowTokenDelta > 0) {
				evidenceList.push({
					filePath,
					latestMessageAtEpochMs,
					tokenDelta: windowTokenDelta,
				});
			}
		}

		return evidenceList;
	};

	const inspectLocalClaudeProcesses = async (
		effectiveWindowStartMs: number,
		windowEndEpochMs: number,
		probePid: number | null,
		knownIdleKanbanClaudePids: ReadonlySet<number>,
	): Promise<{ activeCount: number; idleCount: number; latestActivity: number | null }> => {
		let rows: PosixProcessResourceTableRow[];
		try {
			rows = await processInspector.readProcessTable();
		} catch (error) {
			diagnostics.processInspectionErrorCount += 1;
			options.warn?.(
				`[claude-account-usage-monitor] 读取 OS 进程表失败：${error instanceof Error ? error.message : String(error)}`,
			);
			return { activeCount: 0, idleCount: 0, latestActivity: null };
		}

		const probeExcludedPids = collectProbeDescendantPids(rows, probePid);
		const liveKeys = new Set<string>();
		const newPidsToInspect: number[] = [];
		const rowByIdentityKey = new Map<string, PosixProcessResourceTableRow>();

		for (const row of rows) {
			const identityKey = buildProcessLifetimeIdentityKey(row.processId, row.processStartTimeText);
			liveKeys.add(identityKey);
			rowByIdentityKey.set(identityKey, row);
			const baseline = options.baselineDetector?.readProcessBaseline?.(identityKey);
			const observed = trackedProcesses.get(identityKey);
			if (baseline && !observed) trackedProcesses.set(identityKey, { ...baseline });
			const existing = trackedProcesses.get(identityKey);
			if (!existing || !existing.commandLineResolved) {
				newPidsToInspect.push(row.processId);
			}
		}

		for (const key of trackedProcesses.keys()) {
			if (!liveKeys.has(key)) {
				trackedProcesses.delete(key);
			}
		}

		let newlyReadCommandLines = new Map<number, string>();
		if (newPidsToInspect.length > 0) {
			try {
				newlyReadCommandLines = await processInspector.readCommandLinesForProcessIds(newPidsToInspect);
			} catch {
				diagnostics.processInspectionErrorCount += 1;
				newlyReadCommandLines = new Map();
			}
		}

		// 只对新出现的 Claude CLI 候选进程检查 KANBAN_CLAUDE_USAGE_MONITOR_PROBE 环境变量，精准排除本机探针而不误排用户独立会话。
		const candidateNewClaudePids: number[] = [];
		for (const [pid, cmd] of newlyReadCommandLines) {
			if (!probeExcludedPids.has(pid) && isClaudeCodeCliCommandLine(cmd)) {
				candidateNewClaudePids.push(pid);
			}
		}
		let newlyReadKanbanEnvs = new Map<number, Record<string, string>>();
		if (candidateNewClaudePids.length > 0 && processInspector.readKanbanEnvironmentVariablesForProcessIds) {
			try {
				newlyReadKanbanEnvs =
					await processInspector.readKanbanEnvironmentVariablesForProcessIds(candidateNewClaudePids);
			} catch {
				diagnostics.processInspectionErrorCount += 1;
				newlyReadKanbanEnvs = new Map();
			}
		}

		const activeProcessRetentionCutoff = Math.min(
			windowEndEpochMs - PROCESS_ACTIVITY_RETENTION_MS,
			effectiveWindowStartMs,
		);
		const activeKeys = new Set<string>();
		let latestActivity: number | null = null;
		const includeProcess = (key: string, at: number): void => {
			if (at < effectiveWindowStartMs || at > windowEndEpochMs) return;
			activeKeys.add(key);
			if (latestActivity === null || at > latestActivity) latestActivity = at;
		};
		// 先保留宽限期内的活动，包括已退出的进程。较新 CPU 观察不能覆盖旧缓存窗口的证据。
		for (const [key, observedAt] of activeProcessObservedAtByIdentityKey) {
			if (observedAt < activeProcessRetentionCutoff) {
				activeProcessObservedAtByIdentityKey.delete(key);
			} else includeProcess(key, observedAt);
		}

		for (const [key, at] of options.baselineDetector?.readProcessActivity?.() ?? []) {
			const projected = projectLiveObservation(
				at,
				rowByIdentityKey.get(key)?.processStartedAtEpochMs ?? null,
				windowEndEpochMs,
			);
			if (projected !== null) includeProcess(key, projected);
		}
		const psObservedAtMs = now();
		let idleCount = 0;

		for (const [identityKey, row] of rowByIdentityKey) {
			const previous = trackedProcesses.get(identityKey);
			let metadata: TrackedProcessMetadata;
			let cpuDelta = 0;
			let elapsedSeconds = 0;

			if (previous?.commandLineResolved) {
				cpuDelta = Math.max(0, row.cumulativeCpuTimeSeconds - previous.cumulativeCpuTimeSeconds);
				elapsedSeconds = Math.max(0, (psObservedAtMs - previous.seenAtEpochMs) / 1_000);
				metadata = {
					...previous,
					cumulativeCpuTimeSeconds: row.cumulativeCpuTimeSeconds,
					seenAtEpochMs: psObservedAtMs,
				};
			} else {
				const commandLine = newlyReadCommandLines.get(row.processId) ?? null;
				const commandLineResolved = commandLine !== null;
				const isClaudeCli = commandLineResolved && isClaudeCodeCliCommandLine(commandLine);
				const envMap = newlyReadKanbanEnvs.get(row.processId);
				const isProbeByEnv = envMap?.KANBAN_CLAUDE_USAGE_MONITOR_PROBE === "1";
				const isOneShotPrint =
					isClaudeCli && commandLine !== null && isOneShotPrintOrNoPersistenceClaudeCommandLine(commandLine);
				cpuDelta = previous ? Math.max(0, row.cumulativeCpuTimeSeconds - previous.cumulativeCpuTimeSeconds) : 0;
				elapsedSeconds = previous ? Math.max(0, (psObservedAtMs - previous.seenAtEpochMs) / 1_000) : 0;
				metadata = {
					commandLineResolved,
					isClaudeCli,
					isProbeByEnv,
					isOneShotPrint,
					cumulativeCpuTimeSeconds: row.cumulativeCpuTimeSeconds,
					seenAtEpochMs: psObservedAtMs,
				};
			}
			trackedProcesses.set(identityKey, metadata);

			if (probeExcludedPids.has(row.processId) || metadata.isProbeByEnv) {
				continue;
			}
			if (!metadata.isClaudeCli) {
				continue;
			}

			// Kanban 已知处于空闲等待用户态的托管会话由 Layer 1/2 精确追踪，避免其 TUI 心跳/GC CPU 噪声抑制告警。
			if (knownIdleKanbanClaudePids.has(row.processId)) {
				idleCount += 1;
				continue;
			}

			// 随间隔缩放 CPU 阈值，避免长时间空闲挂机进程以极低占空比累计越过固定 0.5s 阈值。
			const effectiveCpuThreshold = Math.max(activeCpuThreshold, elapsedSeconds * 0.005);
			const isRecentlyStartedOneShot =
				metadata.isOneShotPrint &&
				row.processStartedAtEpochMs !== null &&
				row.processStartedAtEpochMs >= effectiveWindowStartMs &&
				row.processStartedAtEpochMs <= windowEndEpochMs;
			const isNewlyObservedHighCpuInWindow =
				!previous &&
				row.processStartedAtEpochMs !== null &&
				row.processStartedAtEpochMs >= effectiveWindowStartMs &&
				row.processStartedAtEpochMs <= windowEndEpochMs &&
				row.cumulativeCpuTimeSeconds >= activeCpuThreshold * 3;

			if (isRecentlyStartedOneShot && row.processStartedAtEpochMs !== null) {
				// 即使本次 CPU 采样已晚于旧读数，-p 的真实启动时间仍可单独证明本机活动。
				const startedAt = row.processStartedAtEpochMs;
				includeProcess(identityKey, startedAt);
				if (startedAt > (activeProcessObservedAtByIdentityKey.get(identityKey) ?? -1)) {
					activeProcessObservedAtByIdentityKey.set(identityKey, startedAt);
					advanceLastLocalActivity(startedAt);
				}
			}
			if (cpuDelta >= effectiveCpuThreshold || isNewlyObservedHighCpuInWindow) {
				activeProcessObservedAtByIdentityKey.set(identityKey, psObservedAtMs);
				advanceLastLocalActivity(psObservedAtMs);
				const projectedAt = projectLiveObservation(
					psObservedAtMs,
					row.processStartedAtEpochMs ?? previous?.seenAtEpochMs ?? null,
					windowEndEpochMs,
				);
				if (projectedAt !== null) includeProcess(identityKey, projectedAt);
			}
			if (!activeKeys.has(identityKey)) idleCount += 1;
		}

		return { activeCount: activeKeys.size, idleCount, latestActivity };
	};

	const collectLocalClaudeActivityEvidence = async (
		input: LocalClaudeActivityCollectionInput,
	): Promise<LocalClaudeActivityEvidence> => {
		const effectiveWindowStartMs = Math.max(0, input.windowStartEpochMs - input.graceWindowMs);
		const windowEndEpochMs = input.windowEndEpochMs;

		const sessionsInWindow = new Map<string, LocalClaudeActivityKanbanSessionEvidence>();
		const liveSessionStarts = new Map<string, number>();
		const includeSessionsInWindow = (): void => {
			for (const event of kanbanHighWaterBySessionKey.values()) {
				const key = `${event.workspaceId}:${event.conversationSessionId}`;
				const at =
					event.reason === "active_agent_turn"
						? projectLiveObservation(
								event.observedAtEpochMs,
								liveSessionStarts.get(key) ?? null,
								windowEndEpochMs,
							)
						: event.observedAtEpochMs;
				if (at === null || at < effectiveWindowStartMs || at > windowEndEpochMs) continue;
				const existing = sessionsInWindow.get(key);
				if (!existing || at > existing.observedAtEpochMs) {
					sessionsInWindow.set(key, { ...event, observedAtEpochMs: at });
				}
			}
		};
		// 先保留窗口内已有的观察，再按真实时间刷新。实时会话不能倒签到旧缓存读取时刻。
		includeSessionsInWindow();
		const knownIdleKanbanClaudePids = new Set<number>();
		try {
			const liveEntries = options.listKanbanSessionSummaries();
			observeKanbanSessionSummaries(liveEntries);
			for (const { summary, workspaceId } of liveEntries) {
				if (summary.agentId !== "claude") continue;
				const facets = resolveSessionFacets(summary);
				if (facets.liveness !== "live") continue;
				if (facets.turnOwner === "agent" && summary.startedAt !== null) {
					liveSessionStarts.set(`${workspaceId}:${summary.taskId}`, summary.startedAt);
				} else if (facets.turnOwner !== "agent" && typeof summary.pid === "number" && summary.pid > 0) {
					knownIdleKanbanClaudePids.add(summary.pid);
				}
			}
		} catch {
			diagnostics.summaryListErrorCount += 1;
		}

		pruneKanbanHighWaterMap(windowEndEpochMs, effectiveWindowStartMs);
		includeSessionsInWindow();
		const kanbanActiveClaudeSessions = [...sessionsInWindow.values()];

		const [localTranscriptUsageFiles, processCounts] = await Promise.all([
			scanTranscriptUsageInWindow(effectiveWindowStartMs, windowEndEpochMs),
			inspectLocalClaudeProcesses(
				effectiveWindowStartMs,
				windowEndEpochMs,
				input.probePid,
				knownIdleKanbanClaudePids,
			),
		]);

		const hasLocalClaudeActivity =
			kanbanActiveClaudeSessions.length > 0 || localTranscriptUsageFiles.length > 0 || processCounts.activeCount > 0;

		// 已经观测到缓存之后的活动时，全局高水位不适合用于本次窗口重置判定。
		let latestActivity: number | null = null;
		const includeActivity = (at: number): void => {
			if (at >= effectiveWindowStartMs && at <= windowEndEpochMs && (latestActivity === null || at > latestActivity))
				latestActivity = at;
		};
		for (const event of kanbanActiveClaudeSessions) includeActivity(event.observedAtEpochMs);
		for (const file of localTranscriptUsageFiles) includeActivity(file.latestMessageAtEpochMs);
		if (processCounts.latestActivity !== null) includeActivity(processCounts.latestActivity);
		collectedWindow = { end: windowEndEpochMs, latestActivity };

		return {
			windowStartEpochMs: input.windowStartEpochMs,
			windowEndEpochMs,
			graceWindowMs: input.graceWindowMs,
			hasLocalClaudeActivity,
			kanbanActiveClaudeSessions,
			localTranscriptUsageFiles,
			nonProbeActiveClaudeProcessCount: processCounts.activeCount,
			nonProbeIdleClaudeProcessCount: processCounts.idleCount,
		};
	};

	return {
		observeKanbanSessionSummaries,
		collectLocalClaudeActivityEvidence,
		getLastLocalClaudeActivityAtEpochMs: (end) => {
			if (end === undefined) return lastLocalClaudeActivityAtEpochMs;
			if (collectedWindow?.end === end) return collectedWindow.latestActivity;
			return lastLocalClaudeActivityAtEpochMs !== null && lastLocalClaudeActivityAtEpochMs <= end
				? lastLocalClaudeActivityAtEpochMs
				: null;
		},
		getDiagnostics: () => ({ ...diagnostics }),
		readProcessBaseline: (key) => trackedProcesses.get(key),
		readProcessActivity: () => activeProcessObservedAtByIdentityKey,
	};
}
