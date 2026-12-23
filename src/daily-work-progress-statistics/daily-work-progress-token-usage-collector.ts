import { lstat, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import {
	computeClaudeSubagentDirectoryTreeSignature,
	listClaudeSubagentTranscriptFiles,
	resolveClaudeSubagentTranscriptDirectoryPath,
} from "../agent-session-history/agent-conversation-model-token-usage-incremental-reader";
import {
	alignEpochMsFloorToAntigravitySecondPrecision,
	deriveAntigravityHomeDirectoryFromCanonicalTranscriptPath,
	resolveVerifiedAntigravityNativeTranscriptPath,
} from "../agent-session-history/antigravity-native-transcript";
import { codexTranscriptNativeStorageRoot } from "../agent-session-history/codex-transcript-read-source";
import {
	countDailyWorkProgressCollectionCost,
	measureDailyWorkProgressAsynchronousStage,
} from "../diagnostics/daily-work-progress-collection-cost-recorder";
import { createCodexStatisticsVerifiedHistoryReadCache } from "./codex-statistics-verified-history-read-cache";
import type { DailyWorkProgressNativeSource } from "./daily-work-progress-statistics-store";
import type {
	DailyWorkProgressTokenUsageAttributionScope,
	DailyWorkProgressTokenUsageDatabase,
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
const MAXIMUM_ANTIGRAVITY_FILES_PER_SOURCE = 64;
const SUPPORTED_AGENT_IDS: ReadonlySet<string> = new Set<DailyWorkProgressTokenUsageTranscriptAgentId>([
	"claude",
	"codex",
	"antigravity",
	"kimi",
	"omp",
]);

function isSupportedTokenUsageSource(source: DailyWorkProgressNativeSource): boolean {
	if (!SUPPORTED_AGENT_IDS.has(source.sourceAgentId)) return false;
	if (source.transcriptPath.endsWith(".jsonl")) return true;
	return source.sourceAgentId === "codex" && source.transcriptPath.endsWith(".jsonl.zst");
}

export function formatTokenUsageTaskKey(workspaceId: string, taskId: string): string {
	return `${workspaceId}\0${taskId}`;
}

export interface DailyWorkProgressTokenUsageSourceInventory {
	sourcesByIdentityKey: Readonly<Record<string, DailyWorkProgressNativeSource>>;
	activeIdentityKeys: readonly string[];
	/** 分级回填优先级 2：当前未进入 Done/Trash 列的任务会话，优先于历史归档卡追平。 */
	nonDoneTaskIdentityKeys?: readonly string[];
	/** 分级回填优先级 3：近期（如 24h 内）有更新的任务会话，优先于更早归档卡追平。 */
	recentActivityIdentityKeys?: readonly string[];
	/** 侧会话不可变诞生时间（仅用于防止 fork 侧会话抢占主会话在分叉前的既有请求归属）。 */
	sideSessionCreatedAtEpochMsByIdentityKey?: Readonly<Record<string, number>>;
	/** 当前活跃看板上各任务卡的代次映射，用于判断项目合并迁移方向（防旧项目来源倒迁回旧项目）。 */
	currentBoardTaskIncarnationCreatedAtByTaskKey?: Readonly<Record<string, number>>;
	/** 发现阶段即确认无可用逐请求转录的代理（例如 ACP 型 omp、Cursor 等），用于覆盖提示。 */
	unsupportedAgentIdsByWorkspaceId?: Readonly<Record<string, readonly string[]>>;
	/** 按任务维度的已知不支持逐请求 token 的代理，用于单卡覆盖度。 */
	unsupportedAgentIdsByTaskKey?: Readonly<Record<string, readonly string[]>>;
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
	/** Claude 子代理目录树触及深度/目录/文件上限截断的来源数（用于覆盖降级提示）。 */
	truncatedSubagentSourceCountByWorkspaceId?: Map<string, number>;
	/** Claude 子代理遍历中遇到不可读子目录的来源数（不阻断主转录，但标记部分覆盖）。 */
	unreadableSubagentDirectoryCountByWorkspaceId?: Map<string, number>;
	/** 单任务维度的精确覆盖度与回填状态，避免远古归档卡拖累当前活跃卡片的判断。 */
	pendingBackfillTaskKeys?: Set<string>;
	unsupportedAgentIdsByTaskKey?: Map<string, Set<string>>;
	oversizedLinesSkippedByTaskKey?: Map<string, number>;
	unreadableSourceCountByTaskKey?: Map<string, number>;
	missingSourceCountByTaskKey?: Map<string, number>;
	/** 已实际核验可读（未缺失、未读错）的直接管理会话 ID，按 taskKey 索引。 */
	verifiedReadableSessionIdsByTaskKey?: Map<string, Set<string>>;
	/** 已知缺失或不可读的直接管理会话 ID，按 taskKey 索引。 */
	problematicSessionIdsByTaskKey?: Map<string, Set<string>>;
}

export type DailyWorkProgressTokenUsageCollector = (
	inventory: DailyWorkProgressTokenUsageSourceInventory,
) => Promise<DailyWorkProgressTokenUsageCollectionResult>;

interface SourceFileDescriptor {
	filePath: string;
	attributionScope: DailyWorkProgressTokenUsageAttributionScope;
}

interface SourceFileList {
	/** Claude：主转录路径 + subagents 目录树签名；Codex：主转录路径与列举时刻。 */
	signature: string;
	/** Claude 缓存的目录树清单（含根 `subagents/` 与已发现子目录），用于轻量增量 stat 校验。 */
	directoryPaths?: string[];
	discoveredAtEpochMs: number;
	files: SourceFileDescriptor[];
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
	const oversizedLinesSkippedByFilePath = new Map<string, { workspaceId: string; taskKey: string; count: number }>();
	// 按来源记住 Claude 子代理列举截断或部分不可读状态，避免随轮转闪烁。
	const claudeSubagentDiscoveryIssuesByIdentityKey = new Map<
		string,
		{ truncated: boolean; unreadableSubdirectories: boolean }
	>();
	let rotationOffset = 0;
	let lastPrunedAtEpochMs = -Infinity;

	async function listSourceFiles(
		identityKey: string,
		source: DailyWorkProgressNativeSource,
	): Promise<SourceFileDescriptor[]> {
		const mainPath = resolve(source.transcriptPath);
		const cached = fileListsByIdentityKey.get(identityKey);
		if (source.sourceAgentId === "claude") {
			// subagent 文件（含 workflows/wf_*/ 嵌套子目录）在会话进行中陆续出现：
			// 先对已缓存目录树做轻量 stat 签名校验，有变化再递归列举。
			const subagentDirectory = resolveClaudeSubagentTranscriptDirectoryPath(mainPath);
			if (cached?.signature.startsWith(`${mainPath}|`)) {
				if (cached.directoryPaths && cached.directoryPaths.length > 0) {
					const currentTreeSignature = await computeClaudeSubagentDirectoryTreeSignature(cached.directoryPaths);
					if (currentTreeSignature !== null && cached.signature === `${mainPath}|${currentTreeSignature}`) {
						return cached.files;
					}
				} else {
					const directoryStats = await lstat(subagentDirectory, { bigint: true }).catch(() => null);
					if (
						(!directoryStats || directoryStats.isSymbolicLink() || !directoryStats.isDirectory()) &&
						cached.signature === `${mainPath}|none`
					) {
						return cached.files;
					}
				}
			}
			const discovery = await listClaudeSubagentTranscriptFiles(mainPath);
			const files: SourceFileDescriptor[] = [{ filePath: mainPath, attributionScope: "direct_managed_session" }];
			for (const subagentFilePath of discovery.filePaths) {
				files.push({ filePath: subagentFilePath, attributionScope: "agent_spawned_subagent" });
			}
			const hasUnreadableSubdirectories = discovery.unreadableSubdirectoryCount > 0;
			if (discovery.truncated || hasUnreadableSubdirectories) {
				claudeSubagentDiscoveryIssuesByIdentityKey.set(identityKey, {
					truncated: discovery.truncated,
					unreadableSubdirectories: hasUnreadableSubdirectories,
				});
			} else {
				claudeSubagentDiscoveryIssuesByIdentityKey.delete(identityKey);
			}
			// 存在不可读子目录或发生上限截断时不缓存局部目录列表，避免未入列表的子目录后续新增文件无法触发重扫。
			if (!hasUnreadableSubdirectories && !discovery.truncated) {
				fileListsByIdentityKey.set(identityKey, {
					signature: `${mainPath}|${discovery.directoryTreeSignature}`,
					directoryPaths: discovery.directoryPaths,
					discoveredAtEpochMs: now(),
					files,
				});
			} else {
				fileListsByIdentityKey.delete(identityKey);
			}
			return files;
		}
		if (source.sourceAgentId === "antigravity") {
			const files: SourceFileDescriptor[] = [{ filePath: mainPath, attributionScope: "direct_managed_session" }];
			const homeDirectoryPath = deriveAntigravityHomeDirectoryFromCanonicalTranscriptPath(
				mainPath,
				source.nativeSessionId,
			);
			if (!homeDirectoryPath) return files;
			const visitedConversationIds = new Set<string>([source.nativeSessionId.toLowerCase()]);
			const seenFilePaths = new Set<string>([mainPath]);
			for (let index = 0; index < files.length && files.length < MAXIMUM_ANTIGRAVITY_FILES_PER_SOURCE; index++) {
				const cursor = readCursor(deps.database.readCursorJson((files[index] as SourceFileDescriptor).filePath));
				for (const childId of cursor.discoveredAntigravitySubagentIds) {
					if (files.length >= MAXIMUM_ANTIGRAVITY_FILES_PER_SOURCE) break;
					const normalizedChildId = childId.toLowerCase();
					if (visitedConversationIds.has(normalizedChildId)) continue;
					visitedConversationIds.add(normalizedChildId);
					const childPath = await resolveVerifiedAntigravityNativeTranscriptPath({
						conversationId: childId,
						homeDirectoryPath,
					});
					if (!childPath) continue;
					const resolvedChildPath = resolve(childPath);
					if (seenFilePaths.has(resolvedChildPath)) continue;
					seenFilePaths.add(resolvedChildPath);
					files.push({ filePath: resolvedChildPath, attributionScope: "agent_spawned_subagent" });
				}
			}
			return files;
		}
		if (source.sourceAgentId === "kimi") {
			if (
				basename(mainPath) === "wire.jsonl" &&
				basename(dirname(mainPath)) === "main" &&
				basename(dirname(dirname(mainPath))) === "agents"
			) {
				const agentsDirectory = dirname(dirname(mainPath));
				const directoryStats = await stat(agentsDirectory).catch(() => null);
				const signature = directoryStats ? `${mainPath}:${directoryStats.ino}:${directoryStats.mtimeMs}` : mainPath;
				if (cached?.signature === signature) return cached.files;
				const files: SourceFileDescriptor[] = [{ filePath: mainPath, attributionScope: "direct_managed_session" }];
				const seenFilePaths = new Set<string>([mainPath]);
				let anySubagentMissingWire = false;
				if (directoryStats?.isDirectory()) {
					// 读取失败直接抛出，避免瞬时错误把空列表缓存成「没有子代理」。
					const entries = await readdir(agentsDirectory, { withFileTypes: true });
					for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
						if (!entry.isDirectory() || entry.name === "main") continue;
						const candidate = resolve(join(agentsDirectory, entry.name, "wire.jsonl"));
						const candidateStats = await stat(candidate).catch(() => null);
						if (candidateStats?.isFile()) {
							if (!seenFilePaths.has(candidate)) {
								seenFilePaths.add(candidate);
								files.push({ filePath: candidate, attributionScope: "agent_spawned_subagent" });
							}
						} else {
							anySubagentMissingWire = true;
						}
					}
				}
				if (!anySubagentMissingWire)
					fileListsByIdentityKey.set(identityKey, { signature, discoveredAtEpochMs: now(), files });
				return files;
			}
			return [{ filePath: mainPath, attributionScope: "direct_managed_session" }];
		}
		if (source.sourceAgentId === "omp") return [{ filePath: mainPath, attributionScope: "direct_managed_session" }];
		// Codex 续接时来源清单的转录路径换到新分段：路径变化或超过列举间隔就重新列举全部分段。
		if (cached?.signature === mainPath && now() - cached.discoveredAtEpochMs < CODEX_SEGMENT_DISCOVERY_INTERVAL_MS)
			return cached.files;
		const files: SourceFileDescriptor[] = [{ filePath: mainPath, attributionScope: "direct_managed_session" }];
		const seenFilePaths = new Set<string>([mainPath]);
		const root = codexTranscriptNativeStorageRoot(source.transcriptPath);
		if (root) {
			// 列举失败直接抛出：不能把空清单缓存成「没有其他分段」。
			const segments = await measureDailyWorkProgressAsynchronousStage("codex_directory_discovery", () =>
				codexSegmentListing.listSegmentPaths(root, source.nativeSessionId),
			);
			for (const segment of segments.sort()) {
				const resolvedSegment = resolve(segment);
				if (!seenFilePaths.has(resolvedSegment)) {
					seenFilePaths.add(resolvedSegment);
					files.push({ filePath: resolvedSegment, attributionScope: "direct_managed_session" });
				}
			}
		}
		fileListsByIdentityKey.set(identityKey, { signature: mainPath, discoveredAtEpochMs: now(), files });
		return files;
	}

	return async (inventory) => {
		const pendingBackfillTaskKeys = new Set<string>();
		const unsupportedAgentIdsByTaskKey = new Map<string, Set<string>>();
		const oversizedLinesSkippedByTaskKey = new Map<string, number>();
		const unreadableSourceCountByTaskKey = new Map<string, number>();
		const missingSourceCountByTaskKey = new Map<string, number>();
		const verifiedReadableSessionIdsByTaskKey = new Map<string, Set<string>>();
		const problematicSessionIdsByTaskKey = new Map<string, Set<string>>();
		const result: DailyWorkProgressTokenUsageCollectionResult = {
			insertedRequestCount: 0,
			earliestInsertedOccurredAtEpochMs: null,
			hasPendingBackfill: false,
			unsupportedAgentIdsByWorkspaceId: new Map(),
			oversizedLinesSkippedByWorkspaceId: new Map(),
			unreadableSourceCountByWorkspaceId: new Map(),
			missingSourceCountByWorkspaceId: new Map(),
			truncatedSubagentSourceCountByWorkspaceId: new Map(),
			unreadableSubagentDirectoryCountByWorkspaceId: new Map(),
			pendingBackfillTaskKeys,
			unsupportedAgentIdsByTaskKey,
			oversizedLinesSkippedByTaskKey,
			unreadableSourceCountByTaskKey,
			missingSourceCountByTaskKey,
			verifiedReadableSessionIdsByTaskKey,
			problematicSessionIdsByTaskKey,
		};
		for (const [workspaceId, agentIds] of Object.entries(inventory.unsupportedAgentIdsByWorkspaceId ?? {})) {
			if (agentIds.length === 0) continue;
			const unsupported = result.unsupportedAgentIdsByWorkspaceId.get(workspaceId) ?? new Set<string>();
			for (const agentId of agentIds) unsupported.add(agentId);
			result.unsupportedAgentIdsByWorkspaceId.set(workspaceId, unsupported);
		}
		for (const [taskKey, agentIds] of Object.entries(inventory.unsupportedAgentIdsByTaskKey ?? {})) {
			if (agentIds.length === 0) continue;
			const unsupported = unsupportedAgentIdsByTaskKey.get(taskKey) ?? new Set<string>();
			for (const agentId of agentIds) unsupported.add(agentId);
			unsupportedAgentIdsByTaskKey.set(taskKey, unsupported);
		}
		const allKeys = Object.keys(inventory.sourcesByIdentityKey).sort();
		for (const key of allKeys) {
			const source = inventory.sourcesByIdentityKey[key];
			if (source && !isSupportedTokenUsageSource(source)) {
				const unsupported = result.unsupportedAgentIdsByWorkspaceId.get(source.workspaceId) ?? new Set<string>();
				unsupported.add(source.sourceAgentId);
				result.unsupportedAgentIdsByWorkspaceId.set(source.workspaceId, unsupported);
				const taskKey = formatTokenUsageTaskKey(source.workspaceId, source.taskId);
				const taskUnsupported = unsupportedAgentIdsByTaskKey.get(taskKey) ?? new Set<string>();
				taskUnsupported.add(source.sourceAgentId);
				unsupportedAgentIdsByTaskKey.set(taskKey, taskUnsupported);
			}
		}
		const supportedKeys = allKeys.filter((key) => {
			const source = inventory.sourcesByIdentityKey[key];
			return source !== undefined && isSupportedTokenUsageSource(source);
		});
		const supportedKeySet = new Set(supportedKeys);
		const nonDoneKeySet = new Set(inventory.nonDoneTaskIdentityKeys ?? []);
		const recentActivityKeySet = new Set(inventory.recentActivityIdentityKeys ?? []);
		const mergedSideSessionBounds = await deps.database.syncSideSessionOriginBounds(
			inventory.sideSessionCreatedAtEpochMsByIdentityKey ?? {},
		);
		// 分级优先回填：① 活跃会话 → ② 非 Done 未归档任务 → ③ 近期活跃任务 → ④ 历史 Done 归档任务；
		// 同级别内主会话优先于侧会话，防止 fork 侧会话先读占去父会话既有请求归属。
		const isSideSessionKey = (key: string): number => {
			const source = inventory.sourcesByIdentityKey[key];
			if (!source) return 1;
			if (mergedSideSessionBounds[key] !== undefined) return 1;
			return source.kanbanConversationSessionId && source.kanbanConversationSessionId !== source.taskId ? 1 : 0;
		};
		const comparePrimaryFirst = (left: string, right: string): number =>
			isSideSessionKey(left) - isSideSessionKey(right) || (left < right ? -1 : left > right ? 1 : 0);
		const incompleteKeys = supportedKeys
			.filter((key) => !completeIdentityKeys.has(key) && !problemsByIdentityKey.has(key))
			.sort((left, right) => {
				const rank = (key: string): number => (nonDoneKeySet.has(key) ? 0 : recentActivityKeySet.has(key) ? 1 : 2);
				return rank(left) - rank(right) || comparePrimaryFirst(left, right);
			});
		// 轮转队列必须保持轮转顺序，绝不重排，避免第 9 个之后的来源被永久饿死。
		const rotated = [...supportedKeys.slice(rotationOffset), ...supportedKeys.slice(0, rotationOffset)];
		rotationOffset = (rotationOffset + MAXIMUM_ROTATED_SOURCES_PER_ROUND) % Math.max(supportedKeys.length, 1);
		const selectedKeys = [
			...new Set([
				...inventory.activeIdentityKeys.filter((key) => supportedKeySet.has(key)).sort(comparePrimaryFirst),
				...incompleteKeys.slice(0, MAXIMUM_PRIORITIZED_INCOMPLETE_SOURCES_PER_ROUND),
				...rotated.slice(0, MAXIMUM_ROTATED_SOURCES_PER_ROUND),
			]),
		];
		const currentBoardIncarnations = inventory.currentBoardTaskIncarnationCreatedAtByTaskKey;
		let remainingBytes = maximumBytesPerRound;
		for (const key of selectedKeys) {
			if (remainingBytes <= 0) break;
			const source = inventory.sourcesByIdentityKey[key];
			if (!source) continue;
			const sourceAgentId = source.sourceAgentId as DailyWorkProgressTokenUsageTranscriptAgentId;
			const taskKey = formatTokenUsageTaskKey(source.workspaceId, source.taskId);
			const sideSessionCreatedAtEpochMs = mergedSideSessionBounds[key];
			const effectiveSourceOriginEpochMs = Math.max(
				source.taskIncarnationCreatedAtEpochMs,
				sideSessionCreatedAtEpochMs ?? 0,
			);
			const effectiveTaskCreatedAtEpochMs =
				sourceAgentId === "antigravity"
					? alignEpochMsFloorToAntigravitySecondPrecision(effectiveSourceOriginEpochMs)
					: effectiveSourceOriginEpochMs;
			const antigravityHomeDirectoryPath =
				sourceAgentId === "antigravity"
					? deriveAntigravityHomeDirectoryFromCanonicalTranscriptPath(
							resolve(source.transcriptPath),
							source.nativeSessionId,
						)
					: null;
			let sourceComplete = true;
			let problem: SourceProblem | null = null;
			try {
				const files = [...(await listSourceFiles(key, source))];
				const seenFilePaths = new Set(files.map((item) => item.filePath));
				const seenAntigravityConversationIds = new Set<string>([source.nativeSessionId.toLowerCase()]);
				for (let fileIndex = 0; fileIndex < files.length; fileIndex++) {
					const { filePath, attributionScope } = files[fileIndex] as SourceFileDescriptor;
					if (remainingBytes <= 0) {
						sourceComplete = false;
						break;
					}
					const canRebindToCurrentTarget =
						!currentBoardIncarnations ||
						currentBoardIncarnations[taskKey] === source.taskIncarnationCreatedAtEpochMs;
					if (
						canRebindToCurrentTarget &&
						(await deps.database.rebindSourceFileWorkspaceIfMoved({
							sourceFilePath: filePath,
							workspaceId: source.workspaceId,
							taskId: source.taskId,
							taskIncarnationCreatedAtEpochMs: source.taskIncarnationCreatedAtEpochMs,
							nowEpochMs: now(),
							isOldWorkspaceStillOwningTask: currentBoardIncarnations
								? (oldWorkspaceId, taskId, incarnation) =>
										currentBoardIncarnations[formatTokenUsageTaskKey(oldWorkspaceId, taskId)] === incarnation
								: undefined,
						}))
					) {
						result.insertedRequestCount += 1;
					}
					const expectedCursorJson = deps.database.readCursorJson(filePath);
					const previousCursor = readCursor(expectedCursorJson);
					const read = await measureDailyWorkProgressAsynchronousStage("token_usage_transcript_read", () =>
						readDailyWorkProgressTokenUsageTranscriptFileIncrement({
							sourceAgentId,
							filePath,
							nativeSessionId: source.nativeSessionId,
							cursor: previousCursor,
							maximumBytes: Math.min(remainingBytes, MAXIMUM_TRANSCRIPT_BYTES_PER_FILE_PER_ROUND),
							// 长寿任务生命周期表不受 402 天全局保留期截断，数据库层在入库时分流全局表与生命周期表。
							notBeforeEpochMs: effectiveTaskCreatedAtEpochMs,
							subagentNotBeforeEpochMs: effectiveTaskCreatedAtEpochMs,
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
							taskKey,
							count: read.cursor.oversizedLinesSkipped,
						});
					else oversizedLinesSkippedByFilePath.delete(filePath);
					const nextCursorJson = JSON.stringify(read.cursor);
					if (nextCursorJson !== expectedCursorJson || read.requests.length > 0) {
						const committed = await measureDailyWorkProgressAsynchronousStage("token_usage_database_write", () =>
							deps.database.commitFileIncrement({
								sourceFilePath: filePath,
								expectedCursorJson,
								nextCursorJson,
								workspaceId: source.workspaceId,
								taskId: source.taskId,
								taskIncarnationCreatedAtEpochMs: source.taskIncarnationCreatedAtEpochMs,
								conversationSessionId: source.kanbanConversationSessionId ?? source.taskId,
								attributionScope,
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
						countDailyWorkProgressCollectionCost(
							"token_usage_requests_duplicated",
							committed.duplicateRequestCount,
						);
					}
					if (
						sourceAgentId === "antigravity" &&
						antigravityHomeDirectoryPath &&
						read.cursor.discoveredAntigravitySubagentIds.length >
							previousCursor.discoveredAntigravitySubagentIds.length
					) {
						const previouslyDiscovered = new Set(
							previousCursor.discoveredAntigravitySubagentIds.map((id) => id.toLowerCase()),
						);
						for (const childId of read.cursor.discoveredAntigravitySubagentIds) {
							if (files.length >= MAXIMUM_ANTIGRAVITY_FILES_PER_SOURCE) break;
							const normalizedChildId = childId.toLowerCase();
							if (
								previouslyDiscovered.has(normalizedChildId) ||
								seenAntigravityConversationIds.has(normalizedChildId)
							)
								continue;
							seenAntigravityConversationIds.add(normalizedChildId);
							const childPath = await resolveVerifiedAntigravityNativeTranscriptPath({
								conversationId: childId,
								homeDirectoryPath: antigravityHomeDirectoryPath,
							});
							if (!childPath) continue;
							const resolvedChildPath = resolve(childPath);
							if (seenFilePaths.has(resolvedChildPath)) continue;
							seenFilePaths.add(resolvedChildPath);
							files.push({ filePath: resolvedChildPath, attributionScope: "agent_spawned_subagent" });
						}
					}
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
			const taskKey = formatTokenUsageTaskKey(source.workspaceId, source.taskId);
			const sessionId = source.kanbanConversationSessionId ?? source.taskId;
			const discoveryIssue = claudeSubagentDiscoveryIssuesByIdentityKey.get(key);
			const hasSubagentDiscoveryGap = Boolean(discoveryIssue?.truncated || discoveryIssue?.unreadableSubdirectories);
			if (discoveryIssue?.truncated && result.truncatedSubagentSourceCountByWorkspaceId) {
				addCount(result.truncatedSubagentSourceCountByWorkspaceId, source.workspaceId);
			}
			if (discoveryIssue?.unreadableSubdirectories && result.unreadableSubagentDirectoryCountByWorkspaceId) {
				addCount(result.unreadableSubagentDirectoryCountByWorkspaceId, source.workspaceId);
			}
			const problem = problemsByIdentityKey.get(key);
			if (problem === "missing") {
				addCount(result.missingSourceCountByWorkspaceId, source.workspaceId);
				addCount(missingSourceCountByTaskKey, taskKey);
				const problematic = problematicSessionIdsByTaskKey.get(taskKey) ?? new Set<string>();
				problematic.add(sessionId);
				problematicSessionIdsByTaskKey.set(taskKey, problematic);
			} else if (problem === "unreadable") {
				addCount(result.unreadableSourceCountByWorkspaceId, source.workspaceId);
				addCount(unreadableSourceCountByTaskKey, taskKey);
				const problematic = problematicSessionIdsByTaskKey.get(taskKey) ?? new Set<string>();
				problematic.add(sessionId);
				problematicSessionIdsByTaskKey.set(taskKey, problematic);
			} else if (hasSubagentDiscoveryGap) {
				// 子代理目录不可读或触及扫描上限时同步上报单任务级覆盖缺口，避免单卡估算成本面板误报 100% 完整覆盖。
				addCount(unreadableSourceCountByTaskKey, taskKey);
				const problematic = problematicSessionIdsByTaskKey.get(taskKey) ?? new Set<string>();
				problematic.add(sessionId);
				problematicSessionIdsByTaskKey.set(taskKey, problematic);
				if (!completeIdentityKeys.has(key)) {
					result.hasPendingBackfill = true;
					pendingBackfillTaskKeys.add(taskKey);
				}
			} else if (!completeIdentityKeys.has(key)) {
				result.hasPendingBackfill = true;
				pendingBackfillTaskKeys.add(taskKey);
			} else {
				const verified = verifiedReadableSessionIdsByTaskKey.get(taskKey) ?? new Set<string>();
				verified.add(sessionId);
				verifiedReadableSessionIdsByTaskKey.set(taskKey, verified);
			}
		}
		for (const { workspaceId, taskKey, count } of oversizedLinesSkippedByFilePath.values()) {
			addCount(result.oversizedLinesSkippedByWorkspaceId, workspaceId, count);
			addCount(oversizedLinesSkippedByTaskKey, taskKey, count);
		}
		if (now() - lastPrunedAtEpochMs >= PRUNE_INTERVAL_MS) {
			lastPrunedAtEpochMs = now();
			await measureDailyWorkProgressAsynchronousStage("token_usage_database_write", () =>
				deps.database.prune(now()),
			);
		}
		return result;
	};
}
