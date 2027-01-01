import { stat } from "node:fs/promises";
import type { SessionExtractionTrace, StrictIntentEvidenceProjection } from "deterministic-session-context-core/core";
import { redactSecrets } from "deterministic-session-context-core/core";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import type { TaskMainSessionHandoverMaterial } from "../core/task-main-session-handover-contract";
import { sessionDeliveryRevision } from "../state/session-delivery-records";
import { parseTranscriptJsonRecord, readTranscriptRecord } from "./bounded-agent-transcript-reader";
import { statCodexTranscriptReadSource } from "./codex-transcript-read-source";
import {
	isFilteredSyntheticOrSystemUserRecord,
	parseTranscriptToSessionExtractionTrace,
	toSessionContextCoreHarnessKind,
} from "./session-context-core-transcript-bridge";
import { readCanonicalSessionTranscriptJsonlFromSummary } from "./session-progressive-context-bundle";
import { loadSessionProvenance } from "./session-provenance";
import type { TaskMainSessionHandoverUserIntentContextProvider } from "./task-main-session-handover-material-provider";
import { resolveTaskConversationHistorySummaryForCodexStorageBinding } from "./verified-canonical-session-transcript-reader";

type UserIntentContext = NonNullable<TaskMainSessionHandoverMaterial["userIntentContext"]>;

export const DETERMINISTIC_HANDOVER_USER_INTENT_PROVIDER_NAME = "deterministic_session_context_core";

const TRACE_CACHE_TTL_MS = 30_000;
const TRACE_CACHE_MAX_ENTRIES = 16;
const ASYNC_PREFILTER_CHUNK_LINES = 400;
// 预留同步解析安全余量，避免在 2 秒交接总预算尾端被同步解析拉长越线。
const HANDOVER_PROVIDER_HARD_BUDGET_MS = 2_000;
const HANDOVER_PROVIDER_SYNC_PARSE_MARGIN_MS = 200;
const MAX_HANDOVER_INTENT_SYNC_PARSE_BYTES = 1_500_000;
const MAX_HANDOVER_INTENT_SYNC_PARSE_LINES = 4_000;
const MAX_ORDINARY_TOOL_OUTPUT_CHARS_FOR_INTENT = 1024;

interface CachedTraceEntry {
	cacheKey: string;
	cachedAtMs: number;
	trace: SessionExtractionTrace;
	truncated: boolean;
	omittedPrefixBytes: number;
	missingHistoryNotices: string[];
}

function yieldToEventLoop(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

function isDecisionOrPlanRelatedRecordText(line: string): boolean {
	return (
		line.includes("AskUserQuestion") ||
		line.includes("request_user_input") ||
		line.includes("ask_question") ||
		line.includes("ExitPlanMode") ||
		line.includes("toolUseResult") ||
		line.includes("is_error") ||
		line.includes("user_note") ||
		line.includes("approved your plan") ||
		line.includes("rejected") ||
		line.includes("doesn't want to proceed")
	);
}

/**
 * 异步分块预处理：每 400 行让出事件循环并检查 AbortSignal，确保 2 秒超时预算可及时打断大转录；
 * 同时过滤压缩摘要/系统注入与纯非意图噪音、收缩超大普通工具输出，并按尾部保留 ≤4 MiB 语义行。
 */
async function prepareIntentExtractionJsonlAsync(input: {
	jsonlText: string;
	inheritedLineCount?: number;
	agentId: string;
	signal: AbortSignal;
	deadlineMs: number;
	now: () => number;
}): Promise<{ jsonlText: string; inheritedLineCount: number; truncated: boolean; omittedPrefixBytes: number }> {
	const rawLines = input.jsonlText.split(/\r?\n/);
	const keptLines: string[] = [];
	let inheritedLineCount = 0;
	const codexDecisionCallIds = new Set<string>();
	for (let i = 0; i < rawLines.length; i += 1) {
		if (i === input.inheritedLineCount) inheritedLineCount = keptLines.length;
		if (i > 0 && i % ASYNC_PREFILTER_CHUNK_LINES === 0) {
			await yieldToEventLoop();
			input.signal.throwIfAborted();
			if (input.now() >= input.deadlineMs) {
				throw new Error("交接意图提取超过 2 秒时间预算。");
			}
		}
		const line = rawLines[i];
		if (!line || !line.trim()) continue;
		const record = parseTranscriptJsonRecord(line);
		if (!record) continue;
		if (isFilteredSyntheticOrSystemUserRecord(input.agentId, record)) {
			continue;
		}
		if (record.type === "file-history-snapshot" || record.type === "progress" || record.type === "system") {
			continue;
		}
		const payload = readTranscriptRecord(record.payload);
		if (
			input.agentId === "codex" &&
			payload?.type === "function_call" &&
			typeof payload.call_id === "string" &&
			typeof payload.name === "string" &&
			/^request_user_input/i.test(payload.name.trim())
		) {
			codexDecisionCallIds.add(payload.call_id);
		}
		// 对于非决策/非计划/非拒绝的超大普通工具输出行，压缩负载防止同步核心解析耗时超预算。
		// 严格保留 Codex request_user_input 的全部回答 JSON，绝不截断破坏其合法 JSON 结构。
		const isTrackedCodexDecisionOutput =
			input.agentId === "codex" &&
			payload?.type === "function_call_output" &&
			((typeof payload.call_id === "string" && codexDecisionCallIds.has(payload.call_id)) ||
				(typeof payload.output === "string" && payload.output.trimStart().startsWith('{"answers"')));
		if (
			line.length > MAX_ORDINARY_TOOL_OUTPUT_CHARS_FOR_INTENT * 2 &&
			!isTrackedCodexDecisionOutput &&
			!isDecisionOrPlanRelatedRecordText(line)
		) {
			if (
				input.agentId === "codex" &&
				payload?.type === "function_call_output" &&
				typeof payload.output === "string" &&
				payload.output.length > MAX_ORDINARY_TOOL_OUTPUT_CHARS_FOR_INTENT
			) {
				keptLines.push(
					JSON.stringify({
						...record,
						payload: {
							...payload,
							output: payload.output.slice(0, MAX_ORDINARY_TOOL_OUTPUT_CHARS_FOR_INTENT),
						},
					}),
				);
				continue;
			}
			if (
				input.agentId === "claude" &&
				record.type === "user" &&
				record.toolUseResult === undefined &&
				Array.isArray(readTranscriptRecord(record.message)?.content)
			) {
				const message = readTranscriptRecord(record.message);
				const content = message?.content as unknown[];
				const onlyNonErrorToolResults =
					content.length > 0 &&
					content.every((block) => {
						const b = readTranscriptRecord(block);
						return b?.type === "tool_result" && b.is_error !== true;
					});
				if (onlyNonErrorToolResults) {
					keptLines.push(
						JSON.stringify({
							...record,
							message: {
								...message,
								content: content.map((block) => {
									const b = readTranscriptRecord(block);
									if (
										!b ||
										typeof b.content !== "string" ||
										b.content.length <= MAX_ORDINARY_TOOL_OUTPUT_CHARS_FOR_INTENT
									) {
										return block;
									}
									return { ...b, content: b.content.slice(0, MAX_ORDINARY_TOOL_OUTPUT_CHARS_FOR_INTENT) };
								}),
							},
						}),
					);
					continue;
				}
			}
		}
		keptLines.push(line);
	}
	await yieldToEventLoop();
	input.signal.throwIfAborted();
	if (input.now() >= input.deadlineMs) {
		throw new Error("交接意图提取超过 2 秒时间预算。");
	}

	let totalBytes = 0;
	let keptCount = 0;
	let startIndex = keptLines.length;
	for (let i = keptLines.length - 1; i >= 0; i -= 1) {
		const lineBytes = Buffer.byteLength(keptLines[i] ?? "", "utf8") + 1;
		if (
			startIndex < keptLines.length &&
			(totalBytes + lineBytes > MAX_HANDOVER_INTENT_SYNC_PARSE_BYTES ||
				keptCount >= MAX_HANDOVER_INTENT_SYNC_PARSE_LINES)
		) {
			break;
		}
		totalBytes += lineBytes;
		keptCount += 1;
		startIndex = i;
	}
	let omittedPrefixBytes = 0;
	if (startIndex > 0) {
		for (let i = 0; i < startIndex; i += 1) {
			omittedPrefixBytes += Buffer.byteLength(keptLines[i] ?? "", "utf8") + 1;
		}
	}
	const tailLines = startIndex > 0 ? keptLines.slice(startIndex) : keptLines;
	return {
		jsonlText: tailLines.length > 0 ? `${tailLines.join("\n")}\n` : "",
		inheritedLineCount: Math.max(0, inheritedLineCount - startIndex),
		truncated: startIndex > 0,
		omittedPrefixBytes,
	};
}

function renderStrictIntentSummaryForHandover(
	strictIntent: StrictIntentEvidenceProjection,
	sourceSessionId: string,
	agentId: string,
): string {
	const summary = strictIntent.handoverIntentSummary;
	const lines: string[] = [
		`### 确定性用户意图卷宗（${sourceSessionId} / ${agentId}）`,
		`- 高置信度人类指令：${summary.highConfidenceHumanSignalsCount} 条；结构化问答决策：${summary.structuredDecisionCount} 项；计划决议：${summary.planVerdictCount} 项；工具拒绝：${summary.toolRejectionCount} 项。`,
	];

	if (summary.topHumanDirectives.length > 0) {
		lines.push("", "#### 关键人类指令摘录");
		for (const directive of summary.topHumanDirectives.slice(0, 12)) {
			lines.push(`- ${directive}`);
		}
	}

	const decisionSignals = strictIntent.signals.filter(
		(signal) =>
			!signal.isRecommendedForRemovalByDefault &&
			(signal.channel === "structured_question_selected_option" ||
				signal.channel === "structured_question_free_text_note" ||
				signal.channel === "plan_rejection_followup_instruction" ||
				signal.channel === "plan_acceptance_sidelong_endorsement" ||
				signal.channel === "tool_use_rejection"),
	);
	if (decisionSignals.length > 0) {
		lines.push("", "#### 结构化决策、备注与计划决议");
		for (const signal of decisionSignals.slice(0, 24)) {
			const cleanText = redactSecrets(signal.text).text.replace(/\s+/g, " ").trim().slice(0, 320);
			if (!cleanText) continue;
			lines.push(`- [${signal.channel} · ${signal.channelConfidence}] ${cleanText}（${signal.sourceLocator}）`);
		}
	}

	if (strictIntent.knownStructuralGaps.length > 0) {
		lines.push("", "#### 已知结构性证据缺口");
		for (const gap of strictIntent.knownStructuralGaps) {
			lines.push(`- ${gap}`);
		}
	}

	return redactSecrets(lines.join("\n")).text;
}

export function createDeterministicHandoverUserIntentContextProvider(deps: {
	listProjectSessions: (
		workspaceId: string,
	) =>
		| Promise<Record<string, RuntimeTaskSessionSummary> | readonly RuntimeTaskSessionSummary[]>
		| Record<string, RuntimeTaskSessionSummary>
		| readonly RuntimeTaskSessionSummary[];
	now?: () => number;
}): TaskMainSessionHandoverUserIntentContextProvider {
	const now = deps.now ?? Date.now;
	const traceCache = new Map<string, CachedTraceEntry>();

	const statTranscriptSupportingCodexZstd = async (
		transcriptPath: string,
		agentId: string,
	): Promise<{ size: number; mtimeMs: number; resolvedPath: string } | null> => {
		if (agentId === "codex") {
			try {
				const st = await statCodexTranscriptReadSource(transcriptPath, undefined, "history_pagination");
				return { size: st.size, mtimeMs: st.mtimeMs, resolvedPath: transcriptPath };
			} catch {
				// 兼容单元测试中非标准目录的 .jsonl / .jsonl.zst
			}
		}
		try {
			const st = await stat(transcriptPath);
			return { size: st.size, mtimeMs: st.mtimeMs, resolvedPath: transcriptPath };
		} catch (error) {
			if (
				agentId === "codex" &&
				!transcriptPath.endsWith(".zst") &&
				typeof error === "object" &&
				error !== null &&
				"code" in error &&
				(error as { code?: unknown }).code === "ENOENT"
			) {
				try {
					const zstPath = `${transcriptPath}.zst`;
					const st = await stat(zstPath);
					return { size: st.size, mtimeMs: st.mtimeMs, resolvedPath: zstPath };
				} catch {
					return null;
				}
			}
			return null;
		}
	};

	const readCachedOrParseTrace = async (
		summary: RuntimeTaskSessionSummary,
		signal: AbortSignal,
		startedAtMs: number,
		workUnit: UserIntentContext["workUnitReference"],
	): Promise<{
		trace: SessionExtractionTrace;
		agentId: string;
		nativeSessionId: string | null;
		truncated: boolean;
		omittedPrefixBytes: number;
		missingHistoryNotices: string[];
	} | null> => {
		const syncDeadlineMs = startedAtMs + HANDOVER_PROVIDER_HARD_BUDGET_MS - HANDOVER_PROVIDER_SYNC_PARSE_MARGIN_MS;
		const hardDeadlineMs = startedAtMs + HANDOVER_PROVIDER_HARD_BUDGET_MS;
		signal.throwIfAborted();
		if (now() >= syncDeadlineMs) {
			throw new Error("交接意图提取超过 2 秒时间预算。");
		}
		// 先解析 Codex 存储迁移绑定，再决定缓存键与路径读取，避免旧路径失效提前短路。
		const resolvedSummary = await resolveTaskConversationHistorySummaryForCodexStorageBinding(summary).catch(
			() => summary,
		);
		const identity = resolvedSummary.agentNativeConversationSessionIdentity;
		const agentId = identity?.sourceAgentId ?? resolvedSummary.agentId;
		if (!agentId || !toSessionContextCoreHarnessKind(agentId)) {
			return null;
		}
		signal.throwIfAborted();
		const transcriptPath = identity?.transcriptPath;
		const deliveryRevision = await sessionDeliveryRevision(workUnit.workspaceId, summary.taskId).catch(() => null);
		const sessionScope = {
			workspaceId: workUnit.workspaceId,
			taskId: workUnit.taskId,
			taskCreatedAt: workUnit.taskIncarnationCreatedAtEpochMs,
			sessionId: summary.taskId,
			nativeSessionId: identity?.nativeSessionId,
			agentId,
		};
		signal.throwIfAborted();
		let cacheKey: string | null = null;
		if (transcriptPath && deliveryRevision) {
			const fileStat = await statTranscriptSupportingCodexZstd(transcriptPath, agentId);
			if (fileStat) {
				cacheKey = JSON.stringify([
					workUnit,
					summary.taskId,
					deliveryRevision,
					agentId,
					identity?.nativeSessionId,
					fileStat,
				]);
				const cached = traceCache.get(cacheKey);
				if (cached && now() - cached.cachedAtMs <= TRACE_CACHE_TTL_MS) {
					return {
						trace: cached.trace,
						agentId,
						nativeSessionId: identity?.nativeSessionId ?? null,
						truncated: cached.truncated,
						omittedPrefixBytes: cached.omittedPrefixBytes,
						missingHistoryNotices: cached.missingHistoryNotices,
					};
				}
			}
		}
		signal.throwIfAborted();
		if (now() >= syncDeadlineMs) {
			throw new Error("交接意图提取超过 2 秒时间预算。");
		}
		const transcript = await readCanonicalSessionTranscriptJsonlFromSummary({
			summary: resolvedSummary,
			abortSignal: signal,
		});
		if (!transcript) return null;
		signal.throwIfAborted();
		const prepared = await prepareIntentExtractionJsonlAsync({
			jsonlText: transcript.jsonlText,
			inheritedLineCount: transcript.inheritedLineCount,
			agentId: transcript.agentId,
			signal,
			deadlineMs: syncDeadlineMs,
			now,
		});
		signal.throwIfAborted();
		if (now() >= syncDeadlineMs) {
			throw new Error("交接意图提取超过 2 秒时间预算。");
		}
		if (!prepared.jsonlText.trim()) return null;
		const provenance = await loadSessionProvenance(sessionScope);
		if (provenance.revision !== deliveryRevision) cacheKey = null;
		signal.throwIfAborted();
		const trace = parseTranscriptToSessionExtractionTrace({
			provenance,
			jsonlText: prepared.jsonlText,
			inheritedLineCount: prepared.inheritedLineCount,
			agentId: transcript.agentId,
			sourceFile: transcript.sourceFilePaths.at(-1) ?? transcriptPath ?? `<${transcript.agentId}>`,
			projectionOptions: {
				redactSecrets: true,
				keepSubstantiveMidTurnInLevel0: true,
			},
		});
		signal.throwIfAborted();
		if (now() >= hardDeadlineMs) {
			throw new Error("交接意图提取同步解析已超过 2 秒硬预算。");
		}
		if (!trace) return null;
		const totalTruncated = transcript.truncated || prepared.truncated;
		const totalOmittedPrefixBytes = transcript.omittedPrefixBytes + prepared.omittedPrefixBytes;
		if (cacheKey) {
			if (traceCache.size >= TRACE_CACHE_MAX_ENTRIES) {
				const oldestKey = traceCache.keys().next().value;
				if (oldestKey) traceCache.delete(oldestKey);
			}
			traceCache.set(cacheKey, {
				cacheKey,
				cachedAtMs: now(),
				trace,
				truncated: totalTruncated,
				omittedPrefixBytes: totalOmittedPrefixBytes,
				missingHistoryNotices: transcript.missingHistoryNotices,
			});
		}
		return {
			trace,
			agentId: transcript.agentId,
			nativeSessionId: transcript.nativeSessionId,
			truncated: totalTruncated,
			omittedPrefixBytes: totalOmittedPrefixBytes,
			missingHistoryNotices: transcript.missingHistoryNotices,
		};
	};

	return {
		async readUserIntentContext(input): Promise<UserIntentContext> {
			const startedAtMs = now();
			input.signal.throwIfAborted();
			const rawSessions = await deps.listProjectSessions(input.workUnitReference.workspaceId);
			input.signal.throwIfAborted();
			if (now() >= startedAtMs + HANDOVER_PROVIDER_HARD_BUDGET_MS) {
				throw new Error("交接意图提取在读取会话列表阶段已超过 2 秒预算。");
			}
			const sessionsById = new Map<string, RuntimeTaskSessionSummary>();
			if (Array.isArray(rawSessions)) {
				for (const item of rawSessions) {
					sessionsById.set(item.taskId, item);
				}
			} else {
				for (const [id, item] of Object.entries(rawSessions)) {
					sessionsById.set(id, item);
				}
			}

			const renderedSections: string[] = [];
			const sourceReferences: string[] = [];
			const missingContextParts: string[] = [];

			for (const ref of input.conversationSessionReferences) {
				input.signal.throwIfAborted();
				const summary = sessionsById.get(ref.taskConversationSessionId);
				if (!summary) {
					missingContextParts.push(`会话 ${ref.taskConversationSessionId} 未在运行时或持久状态中找到可读摘要。`);
					continue;
				}
				const summaryAgentId = summary.agentNativeConversationSessionIdentity?.sourceAgentId ?? summary.agentId;
				if (ref.agentId && summaryAgentId && summaryAgentId !== ref.agentId) {
					missingContextParts.push(
						`会话 ${ref.taskConversationSessionId} 的 Agent 已变更为 ${summaryAgentId}（请求引用为 ${ref.agentId}），已拒绝串用。`,
					);
					continue;
				}
				const summaryNativeId = summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? null;
				if (ref.nativeConversationSessionId && summaryNativeId !== ref.nativeConversationSessionId) {
					missingContextParts.push(
						`会话 ${ref.taskConversationSessionId} 的原生会话身份已变化（请求为 ${ref.nativeConversationSessionId}，实际为 ${summaryNativeId ?? "空"}），已拒绝串用。`,
					);
					continue;
				}
				let parsed: Awaited<ReturnType<typeof readCachedOrParseTrace>> = null;
				try {
					parsed = await readCachedOrParseTrace(summary, input.signal, startedAtMs, input.workUnitReference);
				} catch (error) {
					if (
						input.signal.aborted ||
						now() >= startedAtMs + HANDOVER_PROVIDER_HARD_BUDGET_MS - HANDOVER_PROVIDER_SYNC_PARSE_MARGIN_MS
					) {
						throw error;
					}
					missingContextParts.push(
						`会话 ${ref.taskConversationSessionId} 原生转录核验或解析失败：${error instanceof Error ? error.message : String(error)}`,
					);
					continue;
				}
				if (!parsed) {
					const agentId = summaryAgentId ?? "未知";
					missingContextParts.push(
						`会话 ${ref.taskConversationSessionId}（${agentId}）无可用原生转录供意图提取。`,
					);
					continue;
				}
				renderedSections.push(
					renderStrictIntentSummaryForHandover(
						parsed.trace.strictIntent,
						ref.taskConversationSessionId,
						parsed.agentId,
					),
				);
				// 只写语义会话引用，不泄露原始转录绝对路径（确保用户取消“原会话 Transcript 引用”后不经意图来源回流路径）。
				sourceReferences.push(
					`session:${ref.taskConversationSessionId} (${parsed.agentId} / ${parsed.nativeSessionId ?? "unknown"})`,
				);
				if (parsed.truncated) {
					missingContextParts.push(
						`会话 ${ref.taskConversationSessionId} 转录超过单次读取预算，已保留尾部最新记录并省略较早前约 ${parsed.omittedPrefixBytes} 字节。`,
					);
				}
				for (const histNotice of parsed.missingHistoryNotices) {
					if (!missingContextParts.includes(histNotice)) {
						missingContextParts.push(histNotice);
					}
				}
				for (const gap of parsed.trace.strictIntent.knownStructuralGaps) {
					if (!missingContextParts.includes(gap)) {
						missingContextParts.push(gap);
					}
				}
			}

			const asOf = Math.min(now(), input.readContextAsOf);
			if (renderedSections.length === 0) {
				return {
					providerName: DETERMINISTIC_HANDOVER_USER_INTENT_PROVIDER_NAME,
					providerAvailability: "unavailable",
					asOf,
					workUnitReference: input.workUnitReference,
					conversationSessionReferences: input.conversationSessionReferences,
					userIntentContextText: null,
					sourceReferences,
					missingContextParts:
						missingContextParts.length > 0 ? missingContextParts : ["未找到可提取意图证据的已落盘原生会话转录。"],
				};
			}

			return {
				providerName: DETERMINISTIC_HANDOVER_USER_INTENT_PROVIDER_NAME,
				providerAvailability: "available",
				asOf,
				workUnitReference: input.workUnitReference,
				conversationSessionReferences: input.conversationSessionReferences,
				userIntentContextText: renderedSections.join("\n\n"),
				sourceReferences: [...new Set(sourceReferences)],
				missingContextParts,
			};
		},
	};
}
