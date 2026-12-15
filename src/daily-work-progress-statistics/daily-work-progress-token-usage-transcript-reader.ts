import { stat } from "node:fs/promises";
import { z } from "zod";
import {
	findByteOffsetAfterNextNewline,
	readClaudeAssistantMessageTokenUsage,
	readCodexTokenUsageBreakdown,
} from "../agent-session-history/agent-conversation-model-token-usage-incremental-reader";
import {
	extractAntigravityCreatedSubagentConversationIds,
	parseAntigravityTranscriptRecordTimestampMs,
} from "../agent-session-history/antigravity-native-transcript";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
} from "../agent-session-history/bounded-agent-transcript-reader";
import {
	codexTranscriptMetadataMatchesPersistentMainConversation,
	openCodexTranscriptReadSource,
	readCodexTranscriptSessionMetadata,
	statCodexTranscriptReadSource,
} from "../agent-session-history/codex-transcript-read-source";
import {
	countDailyWorkProgressCollectionCost,
	measureDailyWorkProgressSynchronousStage,
} from "../diagnostics/daily-work-progress-collection-cost-recorder";
import type { DailyWorkProgressTokenUsageRequest } from "./daily-work-progress-token-usage-database";
import { readCountedTaskUserPromptStatisticsJsonLines } from "./task-user-prompt-statistics-counted-json-lines-reader";

// 每个物理转录文件一个 cursor，与人工 prompt 统计的 cursor 互不复用：token 要从文件开头回填全部历史，
// 而且 Codex 分叉尾部与续接分段里的请求都真实计费，不能按 history_base 的 end_byte_offset 截断。
//
//   - Claude Code：assistant 记录的 message.usage；同一 message.id 的各内容块行携带同一份 usage，
//     去重键 claude:<message.id>，库里先写者为准。subagent 文件与 fork 复制保留同一 id，所以全局只计一次。
//   - Codex：event_msg/token_count 的 last_token_usage 是单次请求用量；重复推送的事件 total 与 last 都相同，
//     去重键取二者的哈希。模型来自同一分段里此前最近的 turn_context，套餐来自事件自带的 rate_limits.plan_type。
//   - Antigravity：transcript_full.jsonl 中 MODEL/PLANNER_RESPONSE（DONE/CANCELED/ERROR）与 SYSTEM/CHECKPOINT（DONE）
//     记录单次请求未缓存输入、缓存读与输出；CHECKPOINT 无 model 时沿用游标最近模型；GENERIC 工具结果中的子代理按 ID 增量发现。
//   - Kimi：wire 1.5 的 usage.record（usageScope 为 turn/session）记录单次请求 inputOther/inputCacheCreation/inputCacheRead/output。
//   - OMP（PTY JSONL）：type === "message" 且 role === "assistant" 的 message.usage（input/cacheWrite/cacheRead/output/reasoning）。
// 转录格式不是公开契约：读不懂的行跳过，宁可少算，不可报错。

// 读取窗口固定，不随本轮剩余预算缩小：一行算不算超长不能取决于读到它时还剩多少预算。
const DEFAULT_READ_WINDOW_BYTES = 1024 * 1024;
// 长过窗口的行（大 tool_use 输入、巨型工具结果）在这个上限内仍整行读取；更长的才跳过。
const MAXIMUM_TRANSCRIPT_LINE_BYTES = 16 * 1024 * 1024;
const MAXIMUM_DISCOVERED_ANTIGRAVITY_SUBAGENT_IDS = 256;

export const dailyWorkProgressTokenUsageFileCursorSchema = z.object({
	schemaVersion: z.literal(1),
	fileIdentity: z.string().nullable(),
	byteOffset: z.number().int().nonnegative(),
	/** -1 表示尚未读到过文件末尾。 */
	observedFileSizeBytes: z.number().min(-1),
	observedModifiedAtMs: z.number(),
	codexModelId: z.string().nullable(),
	codexSpeed: z.string().nullable(),
	codexProviderId: z.string().nullable(),
	antigravityModelId: z.string().nullable().default(null),
	discoveredAntigravitySubagentIds: z.array(z.string()).default([]),
	earliestNotBeforeEpochMs: z.number().nullable().default(null),
	identityVerified: z.boolean(),
	identityRejected: z.boolean(),
	oversizedLinesSkipped: z.number().int().nonnegative(),
});
export type DailyWorkProgressTokenUsageFileCursor = z.infer<typeof dailyWorkProgressTokenUsageFileCursorSchema>;

export function createEmptyDailyWorkProgressTokenUsageFileCursor(): DailyWorkProgressTokenUsageFileCursor {
	return {
		schemaVersion: 1,
		fileIdentity: null,
		byteOffset: 0,
		observedFileSizeBytes: -1,
		observedModifiedAtMs: -1,
		codexModelId: null,
		codexSpeed: null,
		codexProviderId: null,
		antigravityModelId: null,
		discoveredAntigravitySubagentIds: [],
		earliestNotBeforeEpochMs: null,
		identityVerified: false,
		identityRejected: false,
		oversizedLinesSkipped: 0,
	};
}

export type DailyWorkProgressTokenUsageTranscriptAgentId = "claude" | "codex" | "antigravity" | "kimi" | "omp";

export interface DailyWorkProgressTokenUsageTranscriptFileReadInput {
	sourceAgentId: DailyWorkProgressTokenUsageTranscriptAgentId;
	filePath: string;
	nativeSessionId: string;
	cursor: DailyWorkProgressTokenUsageFileCursor;
	/** 本次最多消费的字节数（含扫描超长行的字节）；按窗口推进，最后一个窗口可以超出。 */
	maximumBytes: number;
	/** 只为测试可调。 */
	readWindowBytes?: number;
	/** 早于它的记录不计：任务建卡前的复用会话内容属于先前工作，超出保留期的不再回填。 */
	notBeforeEpochMs: number;
	/** 仅用于子代理归属判定（按任务建卡时刻，不混入 400 天保留期下界，避免跨保留期创建的子代理漏计保留期内请求）。 */
	subagentNotBeforeEpochMs?: number;
}

export interface DailyWorkProgressTokenUsageTranscriptFileReadResult {
	cursor: DailyWorkProgressTokenUsageFileCursor;
	requests: DailyWorkProgressTokenUsageRequest[];
	consumedBytes: number;
	/** 文件已读到当前末尾。 */
	reachedEndOfFile: boolean;
	missing: boolean;
}

function readRecordTimestamp(record: Record<string, unknown>): number | null {
	const value = record.timestamp;
	const epochMs = typeof value === "string" ? Date.parse(value) : typeof value === "number" ? value : Number.NaN;
	return Number.isFinite(epochMs) ? epochMs : null;
}

function readClaudeRequest(record: Record<string, unknown>): DailyWorkProgressTokenUsageRequest | null {
	const usage = readClaudeAssistantMessageTokenUsage(record);
	const occurredAtEpochMs = readRecordTimestamp(record);
	if (!usage || occurredAtEpochMs === null || usage.modelId === "<synthetic>") return null;
	const breakdownKnown =
		usage.cacheCreationEphemeral5mInputTokens !== null && usage.cacheCreationEphemeral1hInputTokens !== null;
	const cacheWrite5mInputTokens = usage.cacheCreationEphemeral5mInputTokens ?? 0;
	const cacheWrite1hInputTokens = usage.cacheCreationEphemeral1hInputTokens ?? 0;
	const request: DailyWorkProgressTokenUsageRequest = {
		dedupeKey: `claude:${usage.messageId}`,
		occurredAtEpochMs,
		providerId: "anthropic",
		planLabel: "",
		modelId: usage.modelId ?? "",
		speed: usage.speed ?? "standard",
		inferenceGeo: usage.inferenceGeo ?? "",
		uncachedInputTokens: usage.inputTokens,
		cacheWrite5mInputTokens,
		cacheWrite1hInputTokens,
		// 缺少细分（旧记录）或细分与总数对不上时，差额单独记，计价按 5 分钟写入。
		cacheWriteUnspecifiedInputTokens: Math.max(
			0,
			usage.cacheCreationInputTokens - (breakdownKnown ? cacheWrite5mInputTokens + cacheWrite1hInputTokens : 0),
		),
		cacheReadInputTokens: usage.cacheReadInputTokens,
		outputTokens: usage.outputTokens,
		reasoningOutputTokens: Math.min(usage.outputThinkingTokens ?? 0, usage.outputTokens),
		...(record.isSidechain === true ? { isSubagentRequest: true } : {}),
	};
	return hasTokens(request) ? request : null;
}

function hasTokens(request: DailyWorkProgressTokenUsageRequest): boolean {
	return (
		request.uncachedInputTokens +
			request.cacheWrite5mInputTokens +
			request.cacheWrite1hInputTokens +
			request.cacheWriteUnspecifiedInputTokens +
			request.cacheReadInputTokens +
			request.outputTokens >
		0
	);
}

function readCodexRequest(
	record: Record<string, unknown>,
	cursor: DailyWorkProgressTokenUsageFileCursor,
): DailyWorkProgressTokenUsageRequest | null {
	const payload = readTranscriptRecord(record.payload);
	if (record.type === "turn_context") {
		if (typeof payload?.model === "string") cursor.codexModelId = payload.model;
		return null;
	}
	if (record.type === "event_msg" && payload?.type === "thread_settings_applied") {
		const settings = readTranscriptRecord(payload.thread_settings);
		if (!settings) return null;
		if (typeof settings.model === "string") cursor.codexModelId = settings.model;
		if (typeof settings.model_provider_id === "string") cursor.codexProviderId = settings.model_provider_id;
		// Priority 已改名为 Fast，两种写法都按快速档计价；缺少该键表示未设置（标准档）。
		// 其余档位（如 ultrafast、flex）原样保留，价目里没有对应档时标为未定价。
		const serviceTier = settings.service_tier;
		cursor.codexSpeed =
			typeof serviceTier !== "string" || serviceTier === "default"
				? null
				: ["fast", "priority"].includes(serviceTier)
					? "fast"
					: serviceTier;
		return null;
	}
	if (record.type !== "event_msg" || payload?.type !== "token_count") return null;
	const info = readTranscriptRecord(payload.info);
	const total = readTranscriptRecord(info?.total_token_usage);
	const last = readTranscriptRecord(info?.last_token_usage);
	const occurredAtEpochMs = readRecordTimestamp(record);
	if (!total || !last || occurredAtEpochMs === null) return null;
	const breakdown = readCodexTokenUsageBreakdown(last);
	const planType = readTranscriptRecord(payload.rate_limits)?.plan_type;
	const request: DailyWorkProgressTokenUsageRequest = {
		dedupeKey: `codex:${JSON.stringify([total, last])}`,
		occurredAtEpochMs,
		// 自定义 model provider 不属于 OpenAI 的 Coding Plan，单独成组，也不套用 OpenAI 价目。
		providerId: cursor.codexProviderId ?? "openai",
		planLabel: typeof planType === "string" ? planType : "",
		modelId: cursor.codexModelId ?? "",
		speed: cursor.codexSpeed ?? "standard",
		inferenceGeo: "",
		// input_tokens 是全部输入；cache write 若也计在其中，不能再算一次未缓存输入。
		uncachedInputTokens: Math.max(0, breakdown.uncachedInputTokens - breakdown.cacheWriteInputTokens),
		cacheWrite5mInputTokens: 0,
		cacheWrite1hInputTokens: 0,
		cacheWriteUnspecifiedInputTokens: breakdown.cacheWriteInputTokens,
		cacheReadInputTokens: breakdown.cachedInputTokens,
		outputTokens: breakdown.outputTokens,
		reasoningOutputTokens: Math.min(breakdown.reasoningOutputTokens, breakdown.outputTokens),
	};
	return hasTokens(request) ? request : null;
}

function readNonNegativeInteger(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;
}

function readAntigravityRequest(
	record: Record<string, unknown>,
	cursor: DailyWorkProgressTokenUsageFileCursor,
	notBeforeEpochMs: number,
): DailyWorkProgressTokenUsageRequest | null {
	if (record.isSidechain === true || record.synthetic === true) return null;
	const discoveredSubagentIds = extractAntigravityCreatedSubagentConversationIds(record);
	const recordTimestamp = parseAntigravityTranscriptRecordTimestampMs(record);
	if (
		discoveredSubagentIds.length > 0 &&
		Number.isFinite(recordTimestamp) &&
		recordTimestamp >= notBeforeEpochMs &&
		cursor.discoveredAntigravitySubagentIds.length < MAXIMUM_DISCOVERED_ANTIGRAVITY_SUBAGENT_IDS
	) {
		const existing = new Set(cursor.discoveredAntigravitySubagentIds.map((id) => id.toLowerCase()));
		for (const id of discoveredSubagentIds) {
			const normalized = id.toLowerCase();
			if (
				existing.has(normalized) ||
				cursor.discoveredAntigravitySubagentIds.length >= MAXIMUM_DISCOVERED_ANTIGRAVITY_SUBAGENT_IDS
			)
				continue;
			existing.add(normalized);
			cursor.discoveredAntigravitySubagentIds.push(id);
		}
	}
	const isPlannerResponse =
		record.source === "MODEL" &&
		record.type === "PLANNER_RESPONSE" &&
		(record.status === "DONE" || record.status === "CANCELED" || record.status === "ERROR");
	const isCheckpoint = record.source === "SYSTEM" && record.type === "CHECKPOINT" && record.status === "DONE";
	if (!isPlannerResponse && !isCheckpoint) return null;
	const stepIndex = record.step_index;
	if (typeof stepIndex !== "number" || !Number.isSafeInteger(stepIndex) || stepIndex < 0) return null;
	const occurredAtEpochMs = parseAntigravityTranscriptRecordTimestampMs(record);
	if (!Number.isFinite(occurredAtEpochMs) || occurredAtEpochMs <= 0) return null;
	const recordModelId = typeof record.model === "string" ? record.model.trim() : "";
	if (isPlannerResponse && recordModelId) cursor.antigravityModelId = recordModelId;
	const modelId = recordModelId || (isCheckpoint ? (cursor.antigravityModelId ?? "") : "");
	const uncachedInputTokens = readNonNegativeInteger(record.input_tokens);
	const cacheReadInputTokens = readNonNegativeInteger(record.cache_read_tokens);
	const outputTokens = readNonNegativeInteger(record.output_tokens);
	const request: DailyWorkProgressTokenUsageRequest = {
		// 去重键不带 nativeSessionId，保证 fork 副本自然去重，同时保留 rewind 复用 step_index 后的真实新请求。
		dedupeKey: `antigravity:${JSON.stringify([
			record.type,
			stepIndex,
			occurredAtEpochMs,
			modelId,
			uncachedInputTokens,
			cacheReadInputTokens,
			outputTokens,
		])}`,
		occurredAtEpochMs,
		providerId: "antigravity",
		planLabel: "",
		modelId,
		speed: "standard",
		inferenceGeo: "",
		uncachedInputTokens,
		cacheWrite5mInputTokens: 0,
		cacheWrite1hInputTokens: 0,
		cacheWriteUnspecifiedInputTokens: 0,
		cacheReadInputTokens,
		outputTokens,
		reasoningOutputTokens: 0,
	};
	return hasTokens(request) ? request : null;
}

function readKimiRequest(record: Record<string, unknown>): DailyWorkProgressTokenUsageRequest | null {
	if (record.type !== "usage.record") return null;
	const usageScope = record.usageScope;
	if (usageScope !== "turn" && usageScope !== "session") return null;
	const occurredAtEpochMs = typeof record.time === "number" && Number.isFinite(record.time) ? record.time : null;
	if (occurredAtEpochMs === null || occurredAtEpochMs <= 0) return null;
	const usage = readTranscriptRecord(record.usage);
	if (!usage) return null;
	const rawModel = typeof record.model === "string" ? record.model.trim() : "";
	const slashIndex = rawModel.indexOf("/");
	let providerId = rawModel ? "kimi-custom" : "kimi-code";
	let modelId = rawModel;
	let speed = "standard";
	if (slashIndex > 0) {
		const prefix = rawModel.slice(0, slashIndex).trim().toLowerCase();
		const suffix = rawModel.slice(slashIndex + 1).trim();
		// 仅官方 kimi-code/* 归入 Moonshot（Kimi Code）；自定义 provider 加 kimi-custom: 命名空间隔离，避免撞上 openai/anthropic/moonshot。
		providerId = prefix === "kimi-code" ? "kimi-code" : prefix ? `kimi-custom:${prefix}` : "kimi-custom";
		modelId = suffix;
	}
	if (providerId === "kimi-code" && modelId.endsWith("-highspeed")) {
		const baseModel = modelId.slice(0, -"-highspeed".length);
		// 浮动别名 kimi-for-coding-highspeed 保留原名保持未定价；仅具名型号拆分 fast 档。
		if (baseModel && !baseModel.startsWith("kimi-for-coding")) {
			modelId = baseModel;
			speed = "fast";
		}
	}
	const uncachedInputTokens = readNonNegativeInteger(usage.inputOther);
	const cacheWriteUnspecifiedInputTokens = readNonNegativeInteger(usage.inputCacheCreation);
	const cacheReadInputTokens = readNonNegativeInteger(usage.inputCacheRead);
	const outputTokens = readNonNegativeInteger(usage.output);
	const agentId = typeof record.agentId === "string" ? record.agentId : "";
	const request: DailyWorkProgressTokenUsageRequest = {
		dedupeKey: `kimi:${JSON.stringify([
			occurredAtEpochMs,
			agentId,
			usageScope,
			rawModel,
			uncachedInputTokens,
			cacheWriteUnspecifiedInputTokens,
			cacheReadInputTokens,
			outputTokens,
		])}`,
		occurredAtEpochMs,
		providerId,
		planLabel: "",
		modelId,
		speed,
		inferenceGeo: "",
		uncachedInputTokens,
		cacheWrite5mInputTokens: 0,
		cacheWrite1hInputTokens: 0,
		cacheWriteUnspecifiedInputTokens,
		cacheReadInputTokens,
		outputTokens,
		reasoningOutputTokens: 0,
		...(agentId !== "main" ? { isSubagentRequest: true } : {}),
	};
	return hasTokens(request) ? request : null;
}

function normalizeOmpProviderId(rawProvider: unknown): string {
	const normalized = typeof rawProvider === "string" ? rawProvider.trim().toLowerCase() : "";
	if (!normalized) return "omp";
	if (normalized === "openai-codex" || normalized === "openai-responses") return "omp:openai";
	if (normalized === "google-gemini" || normalized === "google-vertex" || normalized === "gemini") return "omp:google";
	if (normalized === "kimi" || normalized === "kimi-code" || normalized === "moonshotai") return "omp:moonshot";
	return `omp:${normalized}`;
}

function readOmpRequest(record: Record<string, unknown>): DailyWorkProgressTokenUsageRequest | null {
	if (record.type !== "message") return null;
	const message = readTranscriptRecord(record.message);
	if (message?.role !== "assistant") return null;
	const usage = readTranscriptRecord(message.usage);
	if (!usage) return null;
	const occurredAtEpochMs = readRecordTimestamp(record) ?? readRecordTimestamp(message);
	if (occurredAtEpochMs === null || occurredAtEpochMs <= 0) return null;
	const modelId = typeof message.model === "string" ? message.model.trim() : "";
	if (modelId === "<synthetic>") return null;
	const providerId = normalizeOmpProviderId(message.provider);
	const uncachedInputTokens = readNonNegativeInteger(usage.input);
	const cacheWriteUnspecifiedInputTokens = readNonNegativeInteger(usage.cacheWrite);
	const cacheReadInputTokens = readNonNegativeInteger(usage.cacheRead);
	const outputTokens = readNonNegativeInteger(usage.output);
	const reasoningOutputTokens = Math.min(
		readNonNegativeInteger(usage.reasoningTokens ?? usage.reasoning),
		outputTokens,
	);
	const recordId = typeof record.id === "string" && record.id.trim() ? record.id.trim() : null;
	const request: DailyWorkProgressTokenUsageRequest = {
		// OMP 的 record.id 为会话内 8 位短十六进制，须与时间、模型及用量组合去重，避免跨会话撞号同时保持 fork 去重。
		dedupeKey: `omp:${JSON.stringify([
			recordId ?? "",
			occurredAtEpochMs,
			providerId,
			modelId,
			uncachedInputTokens,
			cacheWriteUnspecifiedInputTokens,
			cacheReadInputTokens,
			outputTokens,
			reasoningOutputTokens,
		])}`,
		occurredAtEpochMs,
		providerId,
		planLabel: "",
		modelId,
		speed: "standard",
		inferenceGeo: "",
		uncachedInputTokens,
		cacheWrite5mInputTokens: 0,
		cacheWrite1hInputTokens: 0,
		cacheWriteUnspecifiedInputTokens,
		cacheReadInputTokens,
		outputTokens,
		reasoningOutputTokens,
	};
	return hasTokens(request) ? request : null;
}

/** JSON.parse 前的子串预筛：绝大多数行是工具输出与正文，不带用量。 */
function lineMayCarryTokenUsage(line: string, sourceAgentId: DailyWorkProgressTokenUsageTranscriptAgentId): boolean {
	switch (sourceAgentId) {
		case "claude":
		case "omp":
			return line.includes('"usage"') && line.includes('"assistant"');
		case "codex":
			return (
				line.includes('"token_count"') ||
				line.includes('"turn_context"') ||
				line.includes('"thread_settings_applied"')
			);
		case "antigravity":
			return (
				line.includes('"PLANNER_RESPONSE"') ||
				line.includes('"CHECKPOINT"') ||
				line.includes('"cache_read_tokens"') ||
				line.includes('"input_tokens"') ||
				line.includes('"output_tokens"') ||
				line.includes("Created the following subagent:")
			);
		case "kimi":
			return line.includes('"usage.record"');
	}
}

async function statTranscriptFile(sourceAgentId: DailyWorkProgressTokenUsageTranscriptAgentId, filePath: string) {
	try {
		return sourceAgentId === "codex" ? await statCodexTranscriptReadSource(filePath) : await stat(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function verifyCodexSegmentIdentity(filePath: string, nativeSessionId: string): Promise<boolean> {
	const source = await openCodexTranscriptReadSource(filePath);
	try {
		// 与续跑同一判据：只认用户主会话，记忆整理、审查、subagent 与内部线程等后台会话不计入任务用量。
		return codexTranscriptMetadataMatchesPersistentMainConversation(
			nativeSessionId,
			(await readCodexTranscriptSessionMetadata(source)).record,
		);
	} finally {
		await source.close();
	}
}

async function findByteOffsetAfterOversizedLine(
	sourceAgentId: DailyWorkProgressTokenUsageTranscriptAgentId,
	filePath: string,
	scanStartByteOffset: number,
): Promise<number | null> {
	if (sourceAgentId !== "codex") return findByteOffsetAfterNextNewline(filePath, scanStartByteOffset);
	const source = await openCodexTranscriptReadSource(filePath);
	try {
		return await findByteOffsetAfterNextNewline(filePath, scanStartByteOffset, source);
	} finally {
		await source.close();
	}
}

export async function readDailyWorkProgressTokenUsageTranscriptFileIncrement(
	input: DailyWorkProgressTokenUsageTranscriptFileReadInput,
): Promise<DailyWorkProgressTokenUsageTranscriptFileReadResult> {
	const metadata = await statTranscriptFile(input.sourceAgentId, input.filePath);
	if (!metadata)
		return { cursor: input.cursor, requests: [], consumedBytes: 0, reachedEndOfFile: true, missing: true };
	const fileIdentity = `${metadata.dev}:${metadata.ino}`;
	let cursor: DailyWorkProgressTokenUsageFileCursor = {
		...input.cursor,
		discoveredAntigravitySubagentIds: [...input.cursor.discoveredAntigravitySubagentIds],
	};
	if (
		(cursor.fileIdentity !== null && cursor.fileIdentity !== fileIdentity) ||
		metadata.size < cursor.byteOffset ||
		(input.sourceAgentId === "antigravity" &&
			cursor.earliestNotBeforeEpochMs !== null &&
			input.notBeforeEpochMs < cursor.earliestNotBeforeEpochMs)
	)
		cursor = createEmptyDailyWorkProgressTokenUsageFileCursor();
	cursor.fileIdentity = fileIdentity;
	const unchanged =
		cursor.observedFileSizeBytes === metadata.size &&
		cursor.observedModifiedAtMs === metadata.mtimeMs &&
		cursor.byteOffset >= metadata.size;
	if (unchanged || cursor.identityRejected)
		return { cursor, requests: [], consumedBytes: 0, reachedEndOfFile: true, missing: false };
	if (input.sourceAgentId === "antigravity")
		cursor.earliestNotBeforeEpochMs = Math.min(
			cursor.earliestNotBeforeEpochMs ?? input.notBeforeEpochMs,
			input.notBeforeEpochMs,
		);
	if (input.sourceAgentId === "codex" && !cursor.identityVerified) {
		// 文件名只是候选；分段首行的 session_meta 必须是同一原生会话。
		cursor.identityVerified = await verifyCodexSegmentIdentity(input.filePath, input.nativeSessionId);
		cursor.identityRejected = !cursor.identityVerified;
		if (cursor.identityRejected)
			return { cursor, requests: [], consumedBytes: 0, reachedEndOfFile: true, missing: false };
	}
	const requests: DailyWorkProgressTokenUsageRequest[] = [];
	const readWindowBytes = input.readWindowBytes ?? DEFAULT_READ_WINDOW_BYTES;
	let consumedBytes = 0;
	let reachedEndOfFile = false;
	const foldLines = (lines: readonly string[]) =>
		measureDailyWorkProgressSynchronousStage("token_usage_record_fold", () => {
			for (const line of lines) {
				if (!lineMayCarryTokenUsage(line, input.sourceAgentId)) continue;
				const record = parseTranscriptJsonRecord(line);
				if (!record) continue;
				countDailyWorkProgressCollectionCost("transcript_records");
				let request: DailyWorkProgressTokenUsageRequest | null;
				switch (input.sourceAgentId) {
					case "claude":
						request = readClaudeRequest(record);
						break;
					case "codex":
						request = readCodexRequest(record, cursor);
						break;
					case "antigravity":
						request = readAntigravityRequest(
							record,
							cursor,
							input.subagentNotBeforeEpochMs ?? input.notBeforeEpochMs,
						);
						break;
					case "kimi":
						request = readKimiRequest(record);
						break;
					case "omp":
						request = readOmpRequest(record);
						break;
				}
				if (request && request.occurredAtEpochMs >= input.notBeforeEpochMs) requests.push(request);
			}
		});
	while (consumedBytes < input.maximumBytes) {
		const windowStartByteOffset = cursor.byteOffset;
		const read = await readCountedTaskUserPromptStatisticsJsonLines(
			input.filePath,
			windowStartByteOffset,
			readWindowBytes,
			"token_usage_transcript_read",
			input.sourceAgentId,
		);
		if (read.fileWasTruncated) {
			cursor = {
				...createEmptyDailyWorkProgressTokenUsageFileCursor(),
				fileIdentity,
				earliestNotBeforeEpochMs: input.notBeforeEpochMs,
				identityVerified: true,
			};
			requests.length = 0;
			continue;
		}
		foldLines(read.completeLines);
		consumedBytes += read.nextByteOffset - windowStartByteOffset;
		cursor.byteOffset = read.nextByteOffset;
		if (!read.appendedBytesRemainBeyondIncrementalReadBudget) {
			reachedEndOfFile = true;
			// 只有读到末尾才记录观察到的大小与时间；未写完的最后半行等文件变化后再读。
			cursor.observedFileSizeBytes = read.fileSizeBytes;
			cursor.observedModifiedAtMs = read.fileModifiedAtMilliseconds;
			break;
		}
		if (read.nextByteOffset > windowStartByteOffset) continue;
		// 整个窗口没有换行：这一行长过读取窗口。先找到行尾，扫描的字节计入预算。
		const byteOffsetAfterLongLine = await findByteOffsetAfterOversizedLine(
			input.sourceAgentId,
			input.filePath,
			windowStartByteOffset + readWindowBytes,
		);
		if (byteOffsetAfterLongLine === null) {
			// 这一行还没写完：停在行首，等文件变化后再读。
			reachedEndOfFile = true;
			break;
		}
		const lineBytes = byteOffsetAfterLongLine - windowStartByteOffset;
		consumedBytes += lineBytes;
		if (lineBytes <= MAXIMUM_TRANSCRIPT_LINE_BYTES) {
			const longLine = await readCountedTaskUserPromptStatisticsJsonLines(
				input.filePath,
				windowStartByteOffset,
				lineBytes,
				"token_usage_transcript_read",
				input.sourceAgentId,
			);
			foldLines(longLine.completeLines);
			consumedBytes += lineBytes;
		} else {
			// 超过上限的行整行跳过（通常是巨型工具结果，不带用量），并记入覆盖提示。
			cursor.oversizedLinesSkipped += 1;
			countDailyWorkProgressCollectionCost("token_usage_oversized_lines_skipped");
		}
		cursor.byteOffset = byteOffsetAfterLongLine;
	}
	return { cursor, requests, consumedBytes, reachedEndOfFile, missing: false };
}
