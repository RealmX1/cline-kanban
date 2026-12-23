import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { resolveRecordedCodexConversationHome } from "../codex-conversation-storage/codex-conversation-storage-home";
import { resolveCompactionRecovery } from "../core/agent-idle-context-compaction-policy";
import type { RuntimeAgentId, RuntimeConversationContextUsage, RuntimeTaskSessionSummary } from "../core/api-contract";
import { reportSuppressedFailure } from "../diagnostics/suppressed-failure-reporter";
import {
	createAntigravityTranscriptTailStepTracker,
	resolveVerifiedAntigravityNativeTranscriptPath,
	unwrapAntigravityUserInputContent,
} from "./antigravity-native-transcript";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
	splitCompleteJsonLines,
} from "./bounded-agent-transcript-reader";
import { resolveClaudeTranscriptFileForAgentNativeConversationSession } from "./claude-transcript-file-location-for-resume";
import { listKnownCodexTranscriptSegmentPaths } from "./codex-native-conversation-transcript-location-for-resume";
import { readCodexThreadRolloutPath } from "./codex-native-transcript-current-pointer";
import { openCodexTranscriptReadSource } from "./codex-transcript-read-source";
import { pruneTreeStructuredTranscriptJsonlToActiveBranch } from "./verified-canonical-session-transcript-reader";

export const IDLE_COMPACTION_TRANSCRIPT_TAIL_READ_BUDGET_BYTES = 1024 * 1024;
export const IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS = 2_000;

export interface AgentConversationCurrentContextSnapshot {
	agentId: RuntimeAgentId;
	transcriptPath: string;
	currentContextTokens: number | null;
	contextWindowSizeTokens: number | null;
	recentlyCompactedWithoutNewTurn: boolean;
	planModeStillOpen: boolean;
	lastAssistantMessageTailExcerpt: string | null;
	latestCheckpointStepIndex: number | null;
	latestCompactionObservedCount: number;
	contextInvalidated?: boolean;
}

function readPositiveNumber(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function extractTailExcerpt(text: string): string | null {
	const trimmed = text.trim();
	if (!trimmed) return null;
	if (trimmed.length <= IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS) {
		return trimmed;
	}
	return trimmed.slice(-IDLE_COMPACTION_ASSISTANT_EXCERPT_MAX_CHARS);
}

function isSlashPlanUserPrompt(text: string): boolean {
	return /^\/plan(?:\s|$)/iu.test(text.trim());
}

function isSlashCompactUserPrompt(text: string): boolean {
	return /^\/compact(?:\s|$)/iu.test(text.trim());
}

export function deriveAntigravityCurrentContextSnapshotFromLines(
	lines: readonly string[],
	transcriptPath: string,
	options: { transcriptWasTruncated?: boolean } = {},
): AgentConversationCurrentContextSnapshot {
	let currentContextTokens: number | null = null;
	let recentlyCompactedWithoutNewTurn = false;
	let planModeStillOpen = false;
	let sawDefinitiveUserPlanSignal = false;
	let lastAssistantText: string | null = null;
	let latestCheckpointStepIndex: number | null = null;
	const tracker = createAntigravityTranscriptTailStepTracker();
	let latestCompactionObservedCount = 0;
	let contextInvalidated = false;

	for (const line of lines) {
		const record = parseTranscriptJsonRecord(line);
		if (!record) continue;
		if (record.isSidechain === true) continue;
		tracker.observe(record, {
			onStepIndexRewind: () => {
				contextInvalidated = true;
				currentContextTokens = null;
				lastAssistantText = null;
				recentlyCompactedWithoutNewTurn = false;
				latestCheckpointStepIndex = null;
				latestCompactionObservedCount = 0;
				planModeStillOpen = true;
				sawDefinitiveUserPlanSignal = false;
			},
		});

		if (record.source === "SYSTEM" && record.type === "CHECKPOINT") {
			recentlyCompactedWithoutNewTurn = true;
			contextInvalidated = true;
			currentContextTokens = null;
			latestCompactionObservedCount += 1;
			if (typeof record.step_index === "number" && Number.isInteger(record.step_index)) {
				latestCheckpointStepIndex = record.step_index;
			}
			continue;
		}

		if (
			(record.source === "USER_EXPLICIT" || record.source === "USER") &&
			record.type === "USER_INPUT" &&
			typeof record.content === "string"
		) {
			const unwrapped = unwrapAntigravityUserInputContent(record.content).trim();
			if (unwrapped.length > 0 && !isSlashCompactUserPrompt(unwrapped)) {
				planModeStillOpen = isSlashPlanUserPrompt(unwrapped);
				sawDefinitiveUserPlanSignal = true;
				recentlyCompactedWithoutNewTurn = false;
			}
			continue;
		}

		if (
			record.source === "MODEL" &&
			record.type === "PLANNER_RESPONSE" &&
			record.status === "DONE" &&
			record.synthetic !== true &&
			record.isMeta !== true &&
			record.isCompactSummary !== true
		) {
			const inputTokens = readPositiveNumber(record.input_tokens);
			const cacheReadTokens = readPositiveNumber(record.cache_read_tokens);
			if (inputTokens !== null || cacheReadTokens !== null) {
				const total = (inputTokens ?? 0) + (cacheReadTokens ?? 0);
				if (total > 0) {
					currentContextTokens = total;
					recentlyCompactedWithoutNewTurn = false;
				}
			} else {
				const usage = readTranscriptRecord(record.usage);
				if (usage) {
					const uInput = readPositiveNumber(usage.input_tokens) ?? 0;
					const uCacheRead =
						readPositiveNumber(usage.cache_read_tokens) ?? readPositiveNumber(usage.cache_read_input_tokens) ?? 0;
					const uCacheCreate = readPositiveNumber(usage.cache_creation_input_tokens) ?? 0;
					if (uInput + uCacheRead + uCacheCreate > 0) {
						currentContextTokens = uInput + uCacheRead + uCacheCreate;
						recentlyCompactedWithoutNewTurn = false;
					}
				}
			}
			if (typeof record.content === "string" && record.content.trim().length > 0) {
				lastAssistantText = record.content;
			}
		}
	}

	// 长对话尾窗截断且未见到明确的用户回合信号时严格 fail-closed，避免被截断的 `/plan` 回合绕过审批护栏。
	if (options.transcriptWasTruncated && !sawDefinitiveUserPlanSignal) {
		planModeStillOpen = true;
	}

	return {
		agentId: "antigravity",
		transcriptPath,
		currentContextTokens,
		contextWindowSizeTokens: null,
		recentlyCompactedWithoutNewTurn,
		planModeStillOpen,
		lastAssistantMessageTailExcerpt: lastAssistantText ? extractTailExcerpt(lastAssistantText) : null,
		latestCheckpointStepIndex,
		latestCompactionObservedCount,
		...(contextInvalidated ? { contextInvalidated } : {}),
	};
}

function readCodexCollaborationModeName(payload: Record<string, unknown>): string | null {
	const collab = payload.collaboration_mode;
	if (typeof collab === "string" && collab.trim().length > 0) {
		return collab.trim().toLowerCase();
	}
	const collabRecord = readTranscriptRecord(collab);
	if (collabRecord && typeof collabRecord.mode === "string" && collabRecord.mode.trim().length > 0) {
		return collabRecord.mode.trim().toLowerCase();
	}
	if (typeof payload.mode === "string" && payload.mode.trim().length > 0) {
		return payload.mode.trim().toLowerCase();
	}
	return null;
}

function extractCodexAssistantMessageText(payload: Record<string, unknown>): string | null {
	if (payload.type === "agent_message" && typeof payload.message === "string" && payload.message.trim().length > 0) {
		return payload.message;
	}
	if (payload.type === "message" && payload.role === "assistant" && Array.isArray(payload.content)) {
		const parts: string[] = [];
		for (const rawBlock of payload.content) {
			const block = readTranscriptRecord(rawBlock);
			if (!block) continue;
			if ((block.type === "output_text" || block.type === "text") && typeof block.text === "string") {
				parts.push(block.text);
			}
		}
		const joined = parts.join("\n").trim();
		return joined.length > 0 ? joined : null;
	}
	return null;
}

export function deriveCodexCurrentContextSnapshotFromLines(
	lines: readonly string[],
	transcriptPath: string,
	options: { transcriptWasTruncated?: boolean } = {},
): AgentConversationCurrentContextSnapshot {
	let currentContextTokens: number | null = null;
	let contextWindowSizeTokens: number | null = null;
	let recentlyCompactedWithoutNewTurn = false;
	let planModeStillOpen = false;
	let sawDefinitiveCollaborationModeSignal = false;
	let lastAssistantText: string | null = null;
	let latestCompactionObservedCount = 0;
	let contextInvalidated = false;

	for (const line of lines) {
		const record = parseTranscriptJsonRecord(line);
		if (!record) continue;
		const payload = readTranscriptRecord(record.payload);

		if (record.isSidechain === true || payload?.isSidechain === true) continue;
		if (
			record.type === "event_msg" &&
			["thread_rolled_back", "thread_reverted", "conversation_reverted"].includes(String(payload?.type))
		) {
			contextInvalidated = true;
			recentlyCompactedWithoutNewTurn = false;
			planModeStillOpen = true;
			sawDefinitiveCollaborationModeSignal = false;
			currentContextTokens = null;
			lastAssistantText = null;
			contextWindowSizeTokens = null;
			continue;
		}
		if (record.type === "compacted" || (record.type === "event_msg" && payload?.type === "context_compacted")) {
			recentlyCompactedWithoutNewTurn = true;
			contextInvalidated = true;
			currentContextTokens = null;
			latestCompactionObservedCount += 1;
			continue;
		}

		if (record.type === "turn_context" && payload) {
			const mode = readCodexCollaborationModeName(payload);
			if (mode !== null) {
				planModeStillOpen = mode === "plan";
				sawDefinitiveCollaborationModeSignal = true;
			}
			continue;
		}

		if (record.type === "event_msg" && payload?.type === "token_count") {
			const info = readTranscriptRecord(payload.info);
			const lastTokenUsage = readTranscriptRecord(info?.last_token_usage);
			const modelContextWindow = readPositiveNumber(info?.model_context_window);
			if (modelContextWindow !== null && modelContextWindow > 0) {
				contextWindowSizeTokens = modelContextWindow;
			}
			// Codex 的 input_tokens 已包含 cached_input_tokens。
			const lastInputTokens = readPositiveNumber(lastTokenUsage?.input_tokens);
			if (!recentlyCompactedWithoutNewTurn && lastInputTokens !== null && lastInputTokens > 0) {
				currentContextTokens = lastInputTokens;
			}
			continue;
		}

		if (record.type === "event_msg" && payload?.type === "user_message") {
			recentlyCompactedWithoutNewTurn = false;
			continue;
		}
		if (record.type === "response_item" && payload?.type === "message" && payload.role === "user") {
			recentlyCompactedWithoutNewTurn = false;
			continue;
		}

		if (
			(record.type === "response_item" && payload?.type === "message" && payload.role === "assistant") ||
			(record.type === "event_msg" && payload?.type === "agent_message")
		) {
			if (payload) {
				const text = extractCodexAssistantMessageText(payload);
				if (text) {
					lastAssistantText = text;
					recentlyCompactedWithoutNewTurn = false;
				}
			}
		}
	}

	if (options.transcriptWasTruncated && !sawDefinitiveCollaborationModeSignal) {
		planModeStillOpen = true;
	}

	return {
		agentId: "codex",
		transcriptPath,
		currentContextTokens,
		contextWindowSizeTokens,
		recentlyCompactedWithoutNewTurn,
		planModeStillOpen,
		lastAssistantMessageTailExcerpt: lastAssistantText ? extractTailExcerpt(lastAssistantText) : null,
		latestCheckpointStepIndex: null,
		latestCompactionObservedCount,
		...(contextInvalidated ? { contextInvalidated } : {}),
	};
}

// 严格只读连续尾窗（不做头尾拼接），保证大文件不会把文件开头的陈旧模式拼进尾部判断，
// 且 O(1) 控制磁盘读取上限在 maximumBytesToRead 以内。
async function readContiguousTailCompleteJsonLines(
	handle: {
		stat(): Promise<{ size: number }>;
		read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
	},
	maximumBytesToRead: number,
): Promise<{ lines: string[]; transcriptWasTruncated: boolean }> {
	const fileSize = (await handle.stat()).size;
	if (fileSize <= 0) {
		return { lines: [], transcriptWasTruncated: false };
	}
	const transcriptWasTruncated = fileSize > maximumBytesToRead;
	const bytesToRead = Math.min(fileSize, maximumBytesToRead);
	const startOffset = fileSize - bytesToRead;
	const buffer = Buffer.allocUnsafe(bytesToRead);
	const { bytesRead } = await handle.read(buffer, 0, bytesToRead, startOffset);
	const slice = buffer.subarray(0, bytesRead);
	const lines = splitCompleteJsonLines(slice, transcriptWasTruncated ? "file_middle" : "file_start");
	return { lines, transcriptWasTruncated };
}

export async function readAgentConversationCurrentContextSnapshot(input: {
	summary: RuntimeTaskSessionSummary;
	homeDirectoryPath?: string;
	maximumTailBytes?: number;
}): Promise<AgentConversationCurrentContextSnapshot | null> {
	const { summary } = input;
	const agentId = summary.agentId;
	const nativeIdentity = summary.agentNativeConversationSessionIdentity;
	if (!agentId || !nativeIdentity || nativeIdentity.sourceAgentId !== agentId) {
		return null;
	}
	const tailBudget = input.maximumTailBytes ?? IDLE_COMPACTION_TRANSCRIPT_TAIL_READ_BUDGET_BYTES;

	try {
		if (agentId === "antigravity") {
			const transcriptPath = await resolveVerifiedAntigravityNativeTranscriptPath({
				conversationId: nativeIdentity.nativeSessionId,
				recordedTranscriptPath: nativeIdentity.transcriptPath,
				homeDirectoryPath: input.homeDirectoryPath,
			});
			if (!transcriptPath) return null;
			await stat(transcriptPath);
			const fileHandle = await open(transcriptPath, "r");
			try {
				const { lines, transcriptWasTruncated } = await readContiguousTailCompleteJsonLines(fileHandle, tailBudget);
				return deriveAntigravityCurrentContextSnapshotFromLines(lines, transcriptPath, {
					transcriptWasTruncated,
				});
			} finally {
				await fileHandle.close();
			}
		}

		if (agentId === "codex") {
			let transcriptPath = nativeIdentity.transcriptPath?.trim() || null;
			if (!transcriptPath) {
				const codexHome = summary.codexConversationStorageHomeDirectoryPath?.trim()
					? resolveRecordedCodexConversationHome({
							codexConversationStorageHomeDirectoryPath: summary.codexConversationStorageHomeDirectoryPath,
							transcriptPath: nativeIdentity.transcriptPath,
							workingDirectoryPath: summary.workspacePath ?? undefined,
						})
					: input.homeDirectoryPath?.trim()
						? join(input.homeDirectoryPath.trim(), ".codex")
						: resolveRecordedCodexConversationHome({
								codexConversationStorageHomeDirectoryPath: summary.codexConversationStorageHomeDirectoryPath,
								transcriptPath: nativeIdentity.transcriptPath,
								workingDirectoryPath: summary.workspacePath ?? undefined,
							});
				// 优先查 Codex 原生 SQLite 权威指针，避免同目录存在父/兄弟分片时按文件名字典序选错分支。
				try {
					const authoritativePath = readCodexThreadRolloutPath(
						join(codexHome, "state_5.sqlite"),
						nativeIdentity.nativeSessionId,
					);
					if (authoritativePath?.trim()) {
						transcriptPath = authoritativePath.trim();
					}
				} catch {
					// SQLite 不可用时再回落到分片扫描。
				}
				if (!transcriptPath) {
					const segments = await listKnownCodexTranscriptSegmentPaths(
						join(codexHome, "sessions"),
						nativeIdentity.nativeSessionId,
						{ includeCompressedTranscripts: true },
					);
					transcriptPath = segments.at(-1) ?? null;
				}
			}
			if (!transcriptPath) return null;
			// 仅打开当前活跃分片并读连续尾窗，避免重复枚举/重扫历史父分片，同时保留原生指针回退。
			const readSource = await openCodexTranscriptReadSource(transcriptPath, nativeIdentity.nativeSessionId);
			try {
				const { lines, transcriptWasTruncated } = await readContiguousTailCompleteJsonLines(readSource, tailBudget);
				return deriveCodexCurrentContextSnapshotFromLines(lines, transcriptPath, {
					transcriptWasTruncated,
				});
			} finally {
				await readSource.close();
			}
		}
	} catch (error) {
		reportSuppressedFailure("agent-conversation-current-context-tokens-reader.read", error, {
			agentId,
			taskId: summary.taskId,
		});
		return null;
	}

	return null;
}

function claudeInputTokens(record: Record<string, unknown> | null) {
	if (record?.type !== "assistant" || record.isMeta === true) return null;
	const message = readTranscriptRecord(record.message);
	if (!message || message.model === "<synthetic>") return null;
	const usage = readTranscriptRecord(message.usage);
	const input = readPositiveNumber(usage?.input_tokens);
	if (!usage || input === null) return null;
	return (
		input +
		(readPositiveNumber(usage.cache_read_input_tokens) ?? 0) +
		(readPositiveNumber(usage.cache_creation_input_tokens) ?? 0)
	);
}

/** Claude 的主链以最近一条实际模型响应为准，不累加各轮或分支。 */
export function deriveClaudeContextUsage(
	lines: readonly string[],
	sessionId: string,
	observedAtMs: number,
): RuntimeConversationContextUsage | null | undefined {
	let leaf = 0;
	const main: string[] = [];
	for (const line of lines) {
		const record = parseTranscriptJsonRecord(line);
		if (record?.sessionId !== sessionId || record.isSidechain === true) continue;
		main.push(line);
		// 进度或附件可以是工具调用的旁支，只有后续消息引用它时才参与回溯。
		if (record.type !== "progress" && record.type !== "attachment") leaf = main.length;
	}
	main.length = leaf;
	const active = pruneTreeStructuredTranscriptJsonlToActiveBranch(main.join("\n"), "claude").trimEnd().split("\n");
	for (let i = active.length - 1; i >= 0; i--) {
		const record = parseTranscriptJsonRecord(active[i]);
		if (!record || record.isSidechain === true || record.sessionId !== sessionId) continue;
		if (
			record.subtype === "compact_boundary" ||
			record.isCompactSummary === true ||
			readTranscriptRecord(record.message)?.isCompactSummary === true
		)
			return null;
		const usedTokens = claudeInputTokens(record);
		if (!usedTokens) continue;
		return {
			usedTokens,
			windowTokens: null,
			observedAtMs,
			source: "last_input",
			recovery: record.version === "2.1.331" ? "lossy" : "unknown",
		};
	}
	// 工具进度和附件也能形成旁支。只有被剪掉的分支确有模型用量时，才使旧值失效。
	if (active.length < main.length) {
		const retained = new Set(active);
		for (const line of main) {
			if (retained.has(line)) continue;
			const record = parseTranscriptJsonRecord(line);
			if (claudeInputTokens(record)) return null;
		}
	}
	return undefined;
}

// undefined 表示没有新的可靠证据，保留最近一次用量。null 表示明确的压缩或回退边界，清空旧值。
/** 卡片只接收数值与能力枚举。调度器始终独立复读含判据的快照。 */
export async function readMainConversationContextUsage(
	summary: RuntimeTaskSessionSummary,
	observedAtMs: number,
): Promise<RuntimeConversationContextUsage | null | undefined> {
	const identity = summary.agentNativeConversationSessionIdentity;
	if (!identity || identity.sourceAgentId !== summary.agentId) return;
	if (summary.agentId === "claude") {
		const path =
			identity.transcriptPath ??
			(summary.workspacePath
				? (
						await resolveClaudeTranscriptFileForAgentNativeConversationSession({
							workspacePath: summary.workspacePath,
							agentNativeConversationSessionId: identity.nativeSessionId,
						})
					)?.filePath
				: undefined);
		if (!path) return;
		const file = await open(path, "r").catch(() => null);
		if (!file) return;
		try {
			const { lines } = await readContiguousTailCompleteJsonLines(
				file,
				IDLE_COMPACTION_TRANSCRIPT_TAIL_READ_BUDGET_BYTES,
			);
			return deriveClaudeContextUsage(lines, identity.nativeSessionId, observedAtMs);
		} finally {
			await file.close();
		}
	}
	const snapshot = await readAgentConversationCurrentContextSnapshot({ summary });
	if (!snapshot?.currentContextTokens || snapshot.recentlyCompactedWithoutNewTurn)
		return snapshot?.contextInvalidated ? null : undefined;
	return {
		usedTokens: snapshot.currentContextTokens,
		windowTokens: snapshot.contextWindowSizeTokens,
		observedAtMs,
		source: "last_input",
		recovery: resolveCompactionRecovery(summary),
	};
}
