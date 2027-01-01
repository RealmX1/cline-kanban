import {
	parseAntigravityTranscript,
	parseClaudeTranscript,
	parseCodexTranscript,
	parseKimiTranscript,
	parseOmpTranscript,
} from "deterministic-session-context-core/adapters";
import {
	buildSessionExtractionTrace,
	type CanonicalAssistantMessageItem,
	type CanonicalPlanLifecycleItem,
	type CanonicalStructuredDecisionItem,
	type CanonicalToolRejectionItem,
	type CanonicalUserPromptItem,
	classifyAssistantTier,
	detectNoiseFlagsForChannelText,
	type HarnessKind,
	type ProjectionOptions,
	projectStrictIntentEvidence,
	redactSecrets,
	type SessionExtractionTrace,
	type StrictIntentEvidenceSignal,
	truncateUtf8ByBytes,
} from "deterministic-session-context-core/core";
import { computeStableIntentEvidenceSignalId } from "../agent-conversation/agent-conversation-timeline-grouping";
import type {
	MessageProvenance,
	RuntimeTaskChatMessage,
	RuntimeTaskChatMessageIntentEvidenceSignal,
	RuntimeTaskChatMessageNoiseFlag,
	RuntimeTaskChatMessagePlanLifecycle,
	RuntimeTaskChatMessageStructuredDecisionDisplay,
	RuntimeTaskChatMessageStructuredDecisionQuestion,
	RuntimeTaskChatMessageToolRejection,
} from "../core/api-contract";
import { isKanbanProgramMessage } from "../user-intent-records/programmatic-message-markers";
import { parseTranscriptJsonRecord } from "./bounded-agent-transcript-reader";
import {
	adjacentCodexAcceptance,
	type CodexUserMessageAcceptance,
	codexPromptTurnId,
} from "./codex-user-message-acceptance";
import { nativeOrigin, type SessionPrompt, type SessionProvenance, unboundOrigin } from "./session-provenance";

const MAX_INTENT_SIGNAL_TEXT_PREVIEW_BYTES = 512;

export function toSessionContextCoreHarnessKind(agentId: string | null | undefined): HarnessKind | null {
	switch (agentId) {
		case "claude":
		case "codex":
		case "antigravity":
		case "kimi":
		case "omp":
			return agentId;
		default:
			return null;
	}
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function hasClaudeToolResultPayload(record: Record<string, unknown>): boolean {
	if (record.toolUseResult !== undefined) return true;
	const message = asPlainRecord(record.message);
	const content = message?.content;
	if (!Array.isArray(content)) return false;
	return content.some((block) => asPlainRecord(block)?.type === "tool_result");
}

function extractRawTextForNotificationCheck(record: Record<string, unknown>): string {
	const message = asPlainRecord(record.message);
	const content = message?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((block) => {
				const rec = asPlainRecord(block);
				return typeof rec?.text === "string" ? rec.text : "";
			})
			.join("\n");
	}
	return "";
}

/**
 * 过滤压缩摘要、合成注入、系统来源与侧链通知等非真人记录，
 * 避免它们在共享核心中被提升为高置信度人类指令。
 */
export function isFilteredSyntheticOrSystemUserRecord(agentId: string, record: Record<string, unknown>): boolean {
	const payload = asPlainRecord(record.payload);
	const message = asPlainRecord(record.message) ?? asPlainRecord(payload?.message);
	const origin = asPlainRecord(record.origin);
	if (
		record.isCompactSummary === true ||
		record.synthetic === true ||
		record.promptSource === "system" ||
		record.isSidechain === true ||
		origin?.kind === "task-notification" ||
		message?.isCompactSummary === true ||
		message?.synthetic === true ||
		message?.model === "<synthetic>" ||
		payload?.synthetic === true ||
		payload?.isMeta === true
	) {
		return true;
	}
	if (
		agentId === "omp" &&
		message?.role === "user" &&
		message.attribution !== undefined &&
		message.attribution !== "user"
	) {
		return true;
	}
	if (agentId === "claude") {
		const isToolResult = hasClaudeToolResultPayload(record);
		if (record.isMeta === true && !isToolResult) {
			return true;
		}
		if (!isToolResult && record.type === "user") {
			const rawText = extractRawTextForNotificationCheck(record).trimStart();
			if (rawText.startsWith("<task-notification>")) {
				return true;
			}
		}
	} else if (record.isMeta === true) {
		return true;
	}
	return false;
}

export interface SessionContextCoreTranscriptSanitizationOptions {
	/**
	 * 保留 Claude 回合中途的排队消息（`attachment` 里的 `queued_command`），让共享核心把其中人类来源的输出成用户消息。
	 * 默认不保留：程序代投的消息落下的是同一种记录，Claude 同样标成人类来源，只有对着投递登记才分得开；
	 * 没做这层比对的使用方（交接材料、阅读器等）拿到它会把程序消息当成用户指令。
	 */
	keepClaudeMidTurnQueuedCommands?: boolean;
}

function isClaudeMidTurnQueuedCommandRecord(agentId: string, record: Record<string, unknown>): boolean {
	return (
		agentId === "claude" &&
		record.type === "attachment" &&
		asPlainRecord(record.attachment)?.type === "queued_command"
	);
}

/**
 * 在保留精确 1-based 行号的前提下：
 * 1. 将非真人合成/压缩摘要/系统记录替换为空对象占位行；
 * 2. 将 Codex 已取消（aborted/cancelled/canceled）的问答回执剥离残留 answers，
 *    确保文档阅读器、3 级提取包、Handover 意图卷宗与独立建卡四处入口一致不把取消回执当成真人选择。
 */
export function sanitizeTranscriptJsonlForSessionContextCore(
	jsonlText: string,
	agentId: string,
	options: SessionContextCoreTranscriptSanitizationOptions = {},
): string {
	const lines = jsonlText.split(/\r?\n/);
	let changed = false;
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (!line || !line.trim()) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		const record = asPlainRecord(parsed);
		if (!record) continue;
		if (
			isFilteredSyntheticOrSystemUserRecord(agentId, record) ||
			(!options.keepClaudeMidTurnQueuedCommands && isClaudeMidTurnQueuedCommandRecord(agentId, record))
		) {
			lines[i] = "{}";
			changed = true;
			continue;
		}
		if (agentId === "codex" && isAbortedCodexDecisionResultRecord(record)) {
			const payload = asPlainRecord(record.payload);
			const sanitizedOutput = JSON.stringify({ aborted: true, error: "User cancelled request_user_input" });
			if (payload && payload.type === "function_call_output") {
				lines[i] = JSON.stringify({
					...record,
					payload: { ...payload, output: sanitizedOutput },
				});
			} else {
				lines[i] = JSON.stringify({
					...record,
					output: sanitizedOutput,
				});
			}
			changed = true;
		}
	}
	return changed ? lines.join("\n") : jsonlText;
}

export function isAbortedCodexDecisionResultRecord(record: Record<string, unknown> | null | undefined): boolean {
	if (!record) return false;
	const payload = asPlainRecord(record.payload) ?? record;
	if (payload.type !== "function_call_output" || typeof payload.output !== "string") {
		return false;
	}
	const trimmed = payload.output.trim();
	if (!trimmed.startsWith("{")) return false;
	try {
		const parsed = asPlainRecord(JSON.parse(trimmed));
		if (!parsed) return false;
		return (
			parsed.aborted === true ||
			parsed.cancelled === true ||
			parsed.canceled === true ||
			parsed.status === "aborted" ||
			parsed.status === "cancelled" ||
			parsed.status === "canceled"
		);
	} catch {
		return false;
	}
}

export function parseTranscriptToSessionExtractionTrace(input: {
	provenance?: SessionProvenance;
	/** 仅拼接文件的读取者知道真实分段，单一文件可重复写入 session_meta。 */
	inheritedLineCount?: number;
	onPromptProvenance?: (line: number, provenance: MessageProvenance, prompt: SessionPrompt) => void;
	/** 原话收录还要区分键入、粘贴、用户选项。只观察来源，保留原生证据供它独立分级。 */
	observeProvenanceOnly?: boolean;
	segmentAtLine?: (line: number) => string | null | undefined;
	completionAtLine?: (line: number) => CodexUserMessageAcceptance | undefined;
	jsonlText: string;
	agentId: string;
	sourceFile?: string;
	projectionOptions?: ProjectionOptions;
	sanitizationOptions?: SessionContextCoreTranscriptSanitizationOptions;
}): SessionExtractionTrace | null {
	const harness = toSessionContextCoreHarnessKind(input.agentId);
	if (!harness || !input.jsonlText.trim()) {
		return null;
	}
	const sanitizedJsonl = sanitizeTranscriptJsonlForSessionContextCore(
		input.jsonlText,
		harness,
		input.sanitizationOptions ?? (input.provenance ? { keepClaudeMidTurnQueuedCommands: true } : undefined),
	);
	const sourceFile = input.sourceFile ?? `<${harness}-transcript.jsonl>`;
	let parsed: ReturnType<typeof parseClaudeTranscript>;
	switch (harness) {
		case "claude":
			parsed = parseClaudeTranscript(sanitizedJsonl, sourceFile);
			break;
		case "codex":
			parsed = parseCodexTranscript(sanitizedJsonl, sourceFile);
			break;
		case "antigravity":
			parsed = parseAntigravityTranscript(sanitizedJsonl, sourceFile);
			break;
		case "kimi":
			parsed = parseKimiTranscript(sanitizedJsonl, sourceFile);
			break;
		case "omp":
			parsed = parseOmpTranscript(sanitizedJsonl, sourceFile);
			break;
	}
	// 先归因再构建时间线，避免普通用户角色把后台通知提升为严格意图证据。
	const raw = input.provenance ? input.jsonlText.split(/\r?\n/u) : [];
	const inheritedLineCount = input.inheritedLineCount ?? 0;
	const duplicate = new Set<string>();
	const observed = new Set<string>();
	const mixedPrompts = new Map<number, { origin: MessageProvenance; text: string }>();
	const codexInputLines = new Set<number>();
	for (const draft of parsed.draftItems) {
		if (harness === "codex" && input.provenance && !input.completionAtLine && draft.kind === "user_prompt")
			codexInputLines.add(draft.sourceSpan.startLine);
		if (
			!input.provenance ||
			draft.kind !== "user_prompt" ||
			draft.nativeMessageId ||
			draft.sourceSpan.startLine <= inheritedLineCount
		)
			continue;
		const key = JSON.stringify([draft.timestampIso, draft.text]);
		if (observed.has(key)) duplicate.add(key);
		observed.add(key);
	}
	for (const draft of parsed.draftItems) {
		if (draft.kind !== "user_prompt") continue;
		const line = draft.sourceSpan.startLine;
		const serializedRecord = raw[line - 1];
		const record = serializedRecord ? parseTranscriptJsonRecord(serializedRecord) : null;
		const id = draft.nativeMessageId ?? record?.uuid ?? record?.id;
		const completion =
			harness === "codex" && record
				? input.completionAtLine
					? input.completionAtLine(line)
					: adjacentCodexAcceptance(
							record,
							parseTranscriptJsonRecord(raw[line] ?? ""),
							() => (codexInputLines.has(line + 1) ? undefined : parseTranscriptJsonRecord(raw[line + 1] ?? "")),
							() => {
								// DSCC 保留 event_msg，双写的 response_item 可能已配给上一个同文输入。
								// 两个输入夹着一条回显时，仅采信 DSCC 明确配给当前输入的 ID。
								if (line <= inheritedLineCount + 1 || codexInputLines.has(line - 1)) return;
								const previous = parseTranscriptJsonRecord(raw[line - 2] ?? "");
								const echoId = asPlainRecord(previous?.payload)?.id;
								if (
									codexInputLines.has(line - 2) &&
									(!draft.nativeMessageId || draft.nativeMessageId !== echoId)
								)
									return;
								return previous;
							},
						)
				: undefined;
		const prompt: SessionPrompt | undefined = input.provenance
			? {
					text: draft.text,
					ambiguous: !id && duplicate.has(JSON.stringify([draft.timestampIso, draft.text])),
					codexAcceptance: completion,
					turnId: harness === "codex" ? codexPromptTurnId(record) : undefined,
					wrappedText: draft.rawTextBeforeUnwrap,
					explicitInput:
						(harness === "claude" &&
							draft.promptSource === "typed" &&
							(!draft.inputSegments?.length ||
								draft.inputSegments.some((part) => part.origin === "typed" && part.text.trim()))) ||
						(harness === "antigravity" && draft.promptSource === "USER_EXPLICIT") ||
						(harness === "codex" && (Boolean(id) || Boolean(completion))) ||
						(harness === "omp" && draft.promptSource === "user") ||
						(harness === "kimi" && record?.agentId === "main"),
					timestamp: draft.timestampIso ? Date.parse(draft.timestampIso) : null,
					segmentThreadId: input.segmentAtLine?.(line),
					nativeMessageId: typeof id === "string" ? id : undefined,
					serializedRecord,
					forceProgrammatic: draft.forceProgrammatic || draft.promptSource === "codex_skill_expansion",
				}
			: undefined;
		const origin =
			line <= inheritedLineCount
				? unboundOrigin(draft.text, draft.forceProgrammatic)
				: prompt
					? input.provenance?.resolve(prompt)
					: undefined;
		if (origin && prompt) input.onPromptProvenance?.(line, origin, prompt);
		if (origin && input.observeProvenanceOnly) continue;
		if (origin?.author === "mixed" && !draft.forceProgrammatic) mixedPrompts.set(line, { origin, text: draft.text });
		if (origin ? origin.author !== "human" : isKanbanProgramMessage(draft.text)) {
			draft.forceProgrammatic = true;
			draft.forceProgrammaticReason = `kanban_${origin?.author ?? "programmatic"}`;
		}
	}
	const trace = buildSessionExtractionTrace(parsed, {
		redactSecrets: true,
		keepSubstantiveMidTurnInLevel0: true,
		hideProgrammaticInjectionsInCondensed: false,
		...input.projectionOptions,
	});
	if (mixedPrompts.size) {
		// 时间线始终保留完整协作上下文，只重投严格意图中的真人片段。按片段重新脱敏，不能复用整段偏移。
		trace.strictIntent = projectStrictIntentEvidence(
			trace.canonicalItems.map((item) => {
				const mixed = mixedPrompts.get(item.sourceSpan.startLine);
				if (item.kind !== "user_prompt" || !mixed) return item;
				const spans = verifiedHumanSpans(mixed.origin, mixed.text, item.text);
				const part = spans?.map(({ start, end }) => item.text.slice(start, end)).join("\n\n");
				if (!part?.trim()) return item;
				const clean = redactSecrets(part).text;
				return {
					...item,
					authorship: "human_typed" as const,
					text: clean,
					noiseFlags: detectNoiseFlagsForChannelText("typed_user_prompt", clean),
				};
			}),
			trace.metadata,
		);
	}
	return trace;
}

/** 脱敏可能改变偏移。只有分段脱敏后与整条逐字吻合才采用新区间，防止跨段凭据被拆开还原。 */
export function verifiedHumanSpans(origin: MessageProvenance, original: string, projected: string) {
	const spans = origin.segments?.filter((part) => part.author === "human") ?? [];
	const result: typeof spans = [];
	let cursor = 0;
	let offset = 0;
	const advance = (end: number) => {
		const part = original.slice(cursor, end);
		const visible = original === projected ? part : redactSecrets(part).text;
		if (!projected.startsWith(visible, offset)) return false;
		cursor = end;
		offset += visible.length;
		return true;
	};
	for (const span of spans) {
		if (span.start < cursor || span.end <= span.start || span.end > original.length || !advance(span.start)) return;
		const start = offset;
		if (!advance(span.end)) return;
		if (start < offset) result.push({ ...span, start, end: offset });
	}
	if (advance(original.length) && offset === projected.length) return result;
}

export interface ProjectedHistoryRawLineEntry {
	codexAcceptance?: CodexUserMessageAcceptance;
	rawLine: string;
	record: Record<string, unknown>;
	segmentThreadId: string | null;
	byteOffset: number;
	messages: RuntimeTaskChatMessage[];
}

function normalizeDecisionToolName(toolName: string | null | undefined): string {
	return (toolName ?? "")
		.trim()
		.toLowerCase()
		.replace(/[\s_-]+/g, "");
}

function isDecisionToolNameLoose(toolName: string | null | undefined): boolean {
	const normalized = normalizeDecisionToolName(toolName);
	return (
		normalized === "askuserquestion" ||
		normalized === "requestuserinput" ||
		normalized === "requestuserinputasync" ||
		normalized === "askquestion"
	);
}

function isPlanToolNameLoose(toolName: string | null | undefined): boolean {
	return normalizeDecisionToolName(toolName) === "exitplanmode";
}

function toNoiseFlags(
	flags: ReadonlyArray<{
		detector: string;
		reason?: string;
		matchedMarker?: string | null;
		recommendedForRemovalByDefault?: boolean;
	}>,
): RuntimeTaskChatMessageNoiseFlag[] {
	return flags.map((flag) => ({
		detector: flag.detector,
		...(flag.reason ? { reason: flag.reason } : {}),
		...(flag.matchedMarker !== undefined ? { matchedMarker: flag.matchedMarker } : {}),
		...(flag.recommendedForRemovalByDefault !== undefined
			? { recommendedForRemovalByDefault: flag.recommendedForRemovalByDefault }
			: {}),
	}));
}

function toStructuredDecisionDisplay(
	item: CanonicalStructuredDecisionItem,
): RuntimeTaskChatMessageStructuredDecisionDisplay {
	return {
		decisionToolName: item.decisionToolName,
		toolCallId: item.toolCallId,
		resolutionState: item.resolutionState,
		questions: item.questions.map((question) => ({
			id: question.id,
			header: question.header,
			questionText: question.questionText,
			options: question.options.map((opt) => ({
				label: opt.label,
				description: opt.description,
			})),
			multiSelect: question.multiSelect,
			selectedOptionLabels: [...question.selectedOptionLabels],
			freeTextNote: question.freeTextNote,
			rawAnswerText: question.rawAnswerText,
		})),
		followupPromptExcerpt: item.followupPromptExcerpt,
		pairingRole:
			item.resolutionState === "answered" || item.resolutionState === "user_rejected_without_answering"
				? "complete"
				: "call_only",
	};
}

function toPlanLifecycle(item: CanonicalPlanLifecycleItem): RuntimeTaskChatMessagePlanLifecycle {
	return {
		stage: item.stage,
		toolCallId: item.toolCallId,
		planText: item.planText,
		planFilePath: item.planFilePath,
		approvalEvidence: item.approvalEvidence,
		followupInstructionText: item.followupInstructionText,
	};
}

function toToolRejection(item: CanonicalToolRejectionItem): RuntimeTaskChatMessageToolRejection {
	return {
		toolName: item.toolName,
		toolCallId: item.toolCallId,
		toolInputSummary: item.toolInputSummary,
		reasonText: item.rejectionText,
	};
}

function buildStableEntrySourceLocator(entry: ProjectedHistoryRawLineEntry): string {
	return `seg:${entry.segmentThreadId ?? "root"}:off:${entry.byteOffset}`;
}

function buildStableSignalId(
	messageId: string,
	channel: RuntimeTaskChatMessageIntentEvidenceSignal["channel"],
	textPreview: string,
	ordinal: number,
): string {
	return computeStableIntentEvidenceSignalId(messageId, channel, textPreview, ordinal);
}

function toIntentEvidenceSignal(
	signal: StrictIntentEvidenceSignal,
	entry: ProjectedHistoryRawLineEntry,
	messageId: string,
	ordinal: number,
): RuntimeTaskChatMessageIntentEvidenceSignal {
	const redacted = redactSecrets(signal.text).text;
	const textPreview = truncateUtf8ByBytes(redacted, MAX_INTENT_SIGNAL_TEXT_PREVIEW_BYTES);
	return {
		signalId: buildStableSignalId(messageId, signal.channel, textPreview, ordinal),
		channel: signal.channel,
		channelConfidence: signal.channelConfidence,
		isAgentAuthoredChannel: signal.isAgentAuthoredChannel,
		isPureAcknowledgement: signal.isPureAcknowledgement,
		...(signal.noiseFlags.length > 0 ? { noiseFlags: toNoiseFlags(signal.noiseFlags) } : {}),
		sourceLocator: buildStableEntrySourceLocator(entry),
		textPreview,
	};
}

function appendSynthesizedIntentSignal(
	target: RuntimeTaskChatMessage,
	entry: ProjectedHistoryRawLineEntry,
	input: {
		channel: RuntimeTaskChatMessageIntentEvidenceSignal["channel"];
		channelConfidence: RuntimeTaskChatMessageIntentEvidenceSignal["channelConfidence"];
		isAgentAuthoredChannel: boolean;
		text: string;
	},
): void {
	const redacted = redactSecrets(input.text).text.trim();
	if (!redacted) return;
	const textPreview = truncateUtf8ByBytes(redacted, MAX_INTENT_SIGNAL_TEXT_PREVIEW_BYTES);
	const existing = target.meta?.intentEvidenceSignals ?? [];
	const ordinal = existing.filter((s) => s.channel === input.channel).length;
	const synthesized: RuntimeTaskChatMessageIntentEvidenceSignal = {
		signalId: buildStableSignalId(target.id, input.channel, textPreview, ordinal),
		channel: input.channel,
		channelConfidence: input.channelConfidence,
		isAgentAuthoredChannel: input.isAgentAuthoredChannel,
		isPureAcknowledgement: false,
		sourceLocator: buildStableEntrySourceLocator(entry),
		textPreview,
	};
	target.meta = {
		...target.meta,
		intentEvidenceSignals: [...existing, synthesized],
	};
}

function findDecisionMessageInEntry(
	entry: ProjectedHistoryRawLineEntry,
	toolCallId: string | null,
): RuntimeTaskChatMessage | null {
	if (toolCallId) {
		const exact = entry.messages.find(
			(msg) => msg.meta?.toolCallId === toolCallId && msg.meta?.toolRole !== "result",
		);
		if (exact) return exact;
	}
	const byToolName = entry.messages.find(
		(msg) => msg.role === "tool" && msg.meta?.toolRole !== "result" && isDecisionToolNameLoose(msg.meta?.toolName),
	);
	if (byToolName) return byToolName;
	if (toolCallId) {
		const anyMatchingId = entry.messages.find((msg) => msg.meta?.toolCallId === toolCallId);
		if (anyMatchingId) return anyMatchingId;
	}
	return entry.messages.find((msg) => msg.role === "tool") ?? entry.messages[0] ?? null;
}

function findPlanMessageInEntry(
	entry: ProjectedHistoryRawLineEntry,
	toolCallId: string | null,
): RuntimeTaskChatMessage | null {
	if (toolCallId) {
		const exact = entry.messages.find(
			(msg) => msg.meta?.toolCallId === toolCallId && msg.meta?.toolRole !== "result",
		);
		if (exact) return exact;
	}
	const byToolName = entry.messages.find(
		(msg) => msg.role === "tool" && msg.meta?.toolRole !== "result" && isPlanToolNameLoose(msg.meta?.toolName),
	);
	if (byToolName) return byToolName;
	return entry.messages.find((msg) => msg.role === "tool") ?? entry.messages[0] ?? null;
}

function findToolRejectionMessage(
	entries: readonly ProjectedHistoryRawLineEntry[],
	item: CanonicalToolRejectionItem,
): RuntimeTaskChatMessage | null {
	const candidateLines = [item.sourceSpan.endLine, item.sourceSpan.startLine];
	for (const lineNumber of candidateLines) {
		const entry = entries[lineNumber - 1];
		if (!entry) continue;
		if (item.toolCallId) {
			const exactResult = entry.messages.find(
				(msg) => msg.meta?.toolCallId === item.toolCallId && msg.meta?.toolRole === "result",
			);
			if (exactResult) return exactResult;
			const exactAny = entry.messages.find((msg) => msg.meta?.toolCallId === item.toolCallId);
			if (exactAny) return exactAny;
		}
		const toolResult = entry.messages.find((msg) => msg.role === "tool" && msg.meta?.toolRole === "result");
		if (toolResult) return toolResult;
		const anyTool = entry.messages.find((msg) => msg.role === "tool");
		if (anyTool) return anyTool;
	}
	return null;
}

function parseInlineCodexUserNotes(rawAnswers: unknown): {
	selectedOptionLabels: string[];
	freeTextNote: string | null;
	rawAnswerText: string | null;
} {
	const selectedOptionLabels: string[] = [];
	const notes: string[] = [];
	const rawParts: string[] = [];
	if (typeof rawAnswers === "object" && rawAnswers !== null) {
		const rec = rawAnswers as Record<string, unknown>;
		if (Array.isArray(rec.answers)) {
			for (const entry of rec.answers) {
				if (typeof entry !== "string") continue;
				const trimmed = entry.trim();
				if (!trimmed) continue;
				rawParts.push(trimmed);
				const noteMatch = /^user_note\s*:\s*([\s\S]*)$/i.exec(trimmed);
				if (noteMatch?.[1]?.trim()) {
					notes.push(noteMatch[1].trim());
				} else {
					selectedOptionLabels.push(trimmed);
				}
			}
		}
		if (typeof rec.user_note === "string" && rec.user_note.trim()) {
			notes.push(rec.user_note.trim());
			rawParts.push(`user_note: ${rec.user_note.trim()}`);
		}
	} else if (typeof rawAnswers === "string" && rawAnswers.trim()) {
		selectedOptionLabels.push(rawAnswers.trim());
		rawParts.push(rawAnswers.trim());
	}
	return {
		selectedOptionLabels,
		freeTextNote: notes.length > 0 ? notes.join("\n") : null,
		rawAnswerText: rawParts.length > 0 ? rawParts.join("\n") : null,
	};
}

function isStrictCodexRequestUserInputOutputShape(parsedOutput: Record<string, unknown>): boolean {
	const topKeys = Object.keys(parsedOutput);
	if (topKeys.length !== 1 || topKeys[0] !== "answers") {
		return false;
	}
	const answersObj = asPlainRecord(parsedOutput.answers);
	if (!answersObj) return false;
	const entries = Object.entries(answersObj);
	if (entries.length === 0) return false;
	for (const [, rawVal] of entries) {
		const valRec = asPlainRecord(rawVal);
		if (!valRec) return false;
		for (const key of Object.keys(valRec)) {
			if (key !== "answers" && key !== "user_note") {
				return false;
			}
		}
		if (!Array.isArray(valRec.answers) || !valRec.answers.every((item) => typeof item === "string")) {
			return false;
		}
		if (valRec.user_note !== undefined && typeof valRec.user_note !== "string") {
			return false;
		}
	}
	return true;
}

function collectNonDecisionToolCallIds(entries: readonly ProjectedHistoryRawLineEntry[]): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		for (const msg of entry.messages) {
			if (
				msg.role === "tool" &&
				msg.meta?.toolRole !== "result" &&
				msg.meta?.toolCallId &&
				!isDecisionToolNameLoose(msg.meta.toolName)
			) {
				ids.add(msg.meta.toolCallId);
			}
		}
		const payload = asPlainRecord(entry.record.payload) ?? entry.record;
		if (
			payload.type === "function_call" &&
			typeof payload.call_id === "string" &&
			payload.call_id &&
			typeof payload.name === "string" &&
			!isDecisionToolNameLoose(payload.name)
		) {
			ids.add(payload.call_id);
		}
	}
	return ids;
}

/**
 * 跨页边界兜底：当问答的回答行恰好落在较新页顶部（调用行位于尚未加载的更早页）时，
 * 识别孤立回答行并挂 `pairingRole: "answer_only"`，待更早页加载后由分组层自动合并。
 */
function attachOrphanDecisionAnswers(
	entries: readonly ProjectedHistoryRawLineEntry[],
	agentId: string,
	consumedAnswerLines: ReadonlySet<number>,
): void {
	const nonDecisionCallIds = collectNonDecisionToolCallIds(entries);
	for (let index = 0; index < entries.length; index += 1) {
		const lineNumber = index + 1;
		if (consumedAnswerLines.has(lineNumber)) continue;
		const entry = entries[index];
		if (!entry || entry.messages.length === 0) continue;
		const record = entry.record;

		if (agentId === "claude") {
			const toolUseResult = asPlainRecord(record.toolUseResult);
			const answers = asPlainRecord(toolUseResult?.answers);
			if (!answers) continue;
			const annotations = asPlainRecord(toolUseResult?.annotations);
			const targetMsg =
				entry.messages.find((msg) => msg.role === "tool" && msg.meta?.toolRole === "result") ?? entry.messages[0];
			if (!targetMsg || targetMsg.meta?.structuredDecisionDisplay) continue;
			if (targetMsg.meta?.toolCallId && nonDecisionCallIds.has(targetMsg.meta.toolCallId)) continue;
			const questions: RuntimeTaskChatMessageStructuredDecisionQuestion[] = Object.entries(answers).map(
				([questionText, rawAnswer]) => {
					let selectedOptionLabels: string[] = [];
					let rawAnswerText: string | null = null;
					if (Array.isArray(rawAnswer)) {
						selectedOptionLabels = rawAnswer
							.filter((item): item is string => typeof item === "string")
							.map((item) => item.trim())
							.filter(Boolean);
						rawAnswerText = selectedOptionLabels.length > 0 ? selectedOptionLabels.join(", ") : null;
					} else if (typeof rawAnswer === "string") {
						const trimmed = rawAnswer.trim();
						if (trimmed) {
							rawAnswerText = trimmed;
							if (trimmed.toLowerCase() !== "(notes only)") {
								selectedOptionLabels = [trimmed];
							}
						}
					}
					const annotation = annotations?.[questionText];
					const annotationRec = asPlainRecord(annotation);
					const note =
						annotationRec && typeof annotationRec.notes === "string"
							? annotationRec.notes.trim() || null
							: typeof annotation === "string"
								? annotation.trim() || null
								: null;
					return {
						id: "",
						header: null,
						questionText,
						options: [],
						multiSelect: Array.isArray(rawAnswer),
						selectedOptionLabels,
						freeTextNote: note,
						rawAnswerText: rawAnswerText || note,
					};
				},
			);
			if (questions.length > 0) {
				targetMsg.meta = {
					...targetMsg.meta,
					toolKind: "decision",
					messageAuthorship: questions.some((q) => q.freeTextNote)
						? "human_decision_note"
						: "human_decision_selection",
					structuredDecisionDisplay: {
						decisionToolName: "AskUserQuestion",
						toolCallId: targetMsg.meta?.toolCallId ?? null,
						resolutionState: "answered",
						questions,
						followupPromptExcerpt: null,
						pairingRole: "answer_only",
					},
				};
				for (const question of questions) {
					if (question.selectedOptionLabels.length > 0) {
						appendSynthesizedIntentSignal(targetMsg, entry, {
							channel: "structured_question_selected_option",
							channelConfidence: "medium",
							isAgentAuthoredChannel: false,
							text: question.selectedOptionLabels.join(" | "),
						});
					}
					if (question.freeTextNote) {
						appendSynthesizedIntentSignal(targetMsg, entry, {
							channel: "structured_question_free_text_note",
							channelConfidence: "high",
							isAgentAuthoredChannel: false,
							text: question.freeTextNote,
						});
					}
				}
			}
			continue;
		}

		if (agentId === "codex") {
			const payload = asPlainRecord(record.payload) ?? record;
			if (payload.type !== "function_call_output" || typeof payload.output !== "string") continue;
			const callId = typeof payload.call_id === "string" ? payload.call_id : null;
			if (callId && nonDecisionCallIds.has(callId)) continue;
			const trimmed = payload.output.trim();
			if (!trimmed.startsWith("{")) continue;
			let parsedOutput: unknown = null;
			try {
				parsedOutput = JSON.parse(trimmed);
			} catch {
				continue;
			}
			const parsedRec = asPlainRecord(parsedOutput);
			if (!parsedRec) continue;
			const targetMsg =
				entry.messages.find((msg) => msg.role === "tool" && msg.meta?.toolRole === "result") ?? entry.messages[0];
			if (!targetMsg || targetMsg.meta?.structuredDecisionDisplay) continue;
			if (targetMsg.meta?.toolCallId && nonDecisionCallIds.has(targetMsg.meta.toolCallId)) continue;
			if (isAbortedCodexDecisionResultRecord(record)) {
				// 跨页取消回执：仅在含 answers 或符合问答取消形状时标记为 answer_only 拒答，供分组层升级前页 call_only。
				if ("answers" in parsedRec || callId) {
					targetMsg.meta = {
						...targetMsg.meta,
						toolKind: "decision",
						messageAuthorship: "human_tool_rejection",
						structuredDecisionDisplay: {
							decisionToolName: "request_user_input",
							toolCallId: callId ?? targetMsg.meta?.toolCallId ?? null,
							resolutionState: "user_rejected_without_answering",
							questions: [],
							followupPromptExcerpt: null,
							pairingRole: "answer_only",
						},
					};
				}
				continue;
			}
			if (!isStrictCodexRequestUserInputOutputShape(parsedRec)) continue;
			const answersObj = parsedRec.answers as Record<string, unknown>;
			const questions: RuntimeTaskChatMessageStructuredDecisionQuestion[] = Object.entries(answersObj).map(
				([qId, rawVal]) => {
					const parsed = parseInlineCodexUserNotes(rawVal);
					return {
						id: qId,
						header: null,
						questionText: qId,
						options: [],
						multiSelect: false,
						selectedOptionLabels: parsed.selectedOptionLabels,
						freeTextNote: parsed.freeTextNote,
						rawAnswerText: parsed.rawAnswerText,
					};
				},
			);
			if (questions.length > 0) {
				targetMsg.meta = {
					...targetMsg.meta,
					toolKind: "decision",
					messageAuthorship: questions.some((q) => q.freeTextNote)
						? "human_decision_note"
						: "human_decision_selection",
					structuredDecisionDisplay: {
						decisionToolName: "request_user_input",
						toolCallId: callId ?? targetMsg.meta?.toolCallId ?? null,
						resolutionState: "answered",
						questions,
						followupPromptExcerpt: null,
						pairingRole: "answer_only",
					},
				};
				for (const question of questions) {
					if (question.selectedOptionLabels.length > 0) {
						appendSynthesizedIntentSignal(targetMsg, entry, {
							channel: "structured_question_selected_option",
							channelConfidence: "medium",
							isAgentAuthoredChannel: false,
							text: question.selectedOptionLabels.join(" | "),
						});
					}
					if (question.freeTextNote) {
						appendSynthesizedIntentSignal(targetMsg, entry, {
							channel: "structured_question_free_text_note",
							channelConfidence: "high",
							isAgentAuthoredChannel: false,
							text: question.freeTextNote,
						});
					}
				}
			}
			continue;
		}

		if (agentId === "antigravity" && record.type === "GENERIC") {
			const targetMsg =
				entry.messages.find((msg) => msg.role === "tool" && msg.meta?.toolRole === "result") ?? entry.messages[0];
			if (!targetMsg || targetMsg.meta?.structuredDecisionDisplay) continue;
			const text = targetMsg.content.trim();
			if (!/^A1\s*[:：]/m.test(text)) continue;
			const answers = text
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => /^A\d+\s*[:：]/.test(line));
			if (answers.length === 0) continue;
			const questions: RuntimeTaskChatMessageStructuredDecisionQuestion[] = answers.map((line, qIdx) => {
				const answerVal = line.replace(/^A\d+\s*[:：]\s*/, "").trim();
				return {
					id: `q${qIdx + 1}`,
					header: null,
					questionText: `问题 ${qIdx + 1}`,
					options: [],
					multiSelect: false,
					selectedOptionLabels: answerVal ? [answerVal] : [],
					freeTextNote: null,
					rawAnswerText: answerVal || null,
				};
			});
			targetMsg.meta = {
				...targetMsg.meta,
				toolKind: "decision",
				messageAuthorship: "human_decision_selection",
				structuredDecisionDisplay: {
					decisionToolName: "ask_question",
					toolCallId: null,
					resolutionState: "answered",
					questions,
					followupPromptExcerpt: null,
					pairingRole: "answer_only",
				},
			};
			for (const question of questions) {
				if (question.selectedOptionLabels.length > 0) {
					appendSynthesizedIntentSignal(targetMsg, entry, {
						channel: "structured_question_selected_option",
						channelConfidence: "medium",
						isAgentAuthoredChannel: false,
						text: question.selectedOptionLabels.join(" | "),
					});
				}
			}
		}
	}
}

function collectNonPlanToolCallIds(entries: readonly ProjectedHistoryRawLineEntry[]): Set<string> {
	const ids = new Set<string>();
	for (const entry of entries) {
		for (const msg of entry.messages) {
			if (
				msg.role === "tool" &&
				msg.meta?.toolRole !== "result" &&
				msg.meta?.toolCallId &&
				!isPlanToolNameLoose(msg.meta.toolName)
			) {
				ids.add(msg.meta.toolCallId);
			}
		}
		const message = asPlainRecord(entry.record.message);
		if (Array.isArray(message?.content)) {
			for (const block of message.content) {
				const b = asPlainRecord(block);
				if (
					b?.type === "tool_use" &&
					typeof b.id === "string" &&
					b.id &&
					typeof b.name === "string" &&
					!isPlanToolNameLoose(b.name)
				) {
					ids.add(b.id);
				}
			}
		}
	}
	return ids;
}

/**
 * 跨页/增量刷新兜底：当 Claude ExitPlanMode 的批准回执落在增量或较新页，而原调用落在更早页时，
 * 严格排除非计划工具并仅按结构化 `toolUseResult.plan` 或严格前缀 `^User has approved your plan\b`
 * 识别孤立的计划批准回执，由分组层在拼页后合并到原计划卡片。
 */
function attachOrphanPlanVerdicts(
	entries: readonly ProjectedHistoryRawLineEntry[],
	agentId: string,
	consumedPlanResultLines: ReadonlySet<number>,
): void {
	if (agentId !== "claude") return;
	const nonPlanCallIds = collectNonPlanToolCallIds(entries);
	for (let index = 0; index < entries.length; index += 1) {
		const lineNumber = index + 1;
		if (consumedPlanResultLines.has(lineNumber)) continue;
		const entry = entries[index];
		if (!entry || entry.messages.length === 0) continue;
		const record = entry.record;
		const toolUseResult = asPlainRecord(record.toolUseResult);
		const planTextFromResult =
			typeof toolUseResult?.plan === "string" && toolUseResult.plan.trim() ? toolUseResult.plan.trim() : null;
		const resultMessages = entry.messages.filter((msg) => msg.role === "tool" && msg.meta?.toolRole === "result");
		if (resultMessages.length === 0) continue;
		const recordMessage = asPlainRecord(record.message);
		const recordHasErrorToolResult =
			Array.isArray(recordMessage?.content) &&
			recordMessage.content.some((block) => {
				const b = asPlainRecord(block);
				return b?.type === "tool_result" && b.is_error === true;
			});
		if (recordHasErrorToolResult) continue;
		const approvalMsg = resultMessages.find((msg) => {
			if (msg.meta?.toolCallId && nonPlanCallIds.has(msg.meta.toolCallId)) return false;
			if (msg.meta?.toolCallStatus === "failed" || msg.meta?.toolCallStatus === "error") return false;
			const trimmed = msg.content.trim();
			const hasStrictApprovalPrefix = /^user has approved your plan\b/i.test(trimmed);
			return hasStrictApprovalPrefix || planTextFromResult !== null;
		});
		if (!approvalMsg || approvalMsg.meta?.planLifecycle) continue;
		const approvalEvidence =
			resultMessages.find((msg) => /^user has approved your plan\b/i.test(msg.content.trim()))?.content.trim() ||
			"User has approved your plan.";
		const planFilePath =
			typeof toolUseResult?.filePath === "string" && toolUseResult.filePath.trim()
				? toolUseResult.filePath.trim()
				: null;
		approvalMsg.meta = {
			...approvalMsg.meta,
			toolKind: "plan",
			messageAuthorship: "human_plan_verdict",
			planLifecycle: {
				stage: "approved",
				toolCallId: approvalMsg.meta?.toolCallId ?? null,
				planText: planTextFromResult,
				planFilePath,
				approvalEvidence,
				followupInstructionText: null,
			},
		};
		appendSynthesizedIntentSignal(approvalMsg, entry, {
			channel: "plan_acceptance_sidelong_endorsement",
			channelConfidence: "medium",
			isAgentAuthoredChannel: false,
			text: (planTextFromResult ?? approvalEvidence).slice(0, 4000),
		});
	}
}

function attachFallbackSemantics(
	entries: readonly ProjectedHistoryRawLineEntry[],
	provenance?: SessionProvenance,
): void {
	const flatMessages = entries.flatMap((entry) => entry.messages);
	const sourceByMessage = new Map(
		entries.flatMap((entry) => entry.messages.map((message) => [message, entry] as const)),
	);
	for (let i = 0; i < flatMessages.length; i += 1) {
		const msg = flatMessages[i];
		if (!msg) continue;
		if (msg.role === "user") {
			const source = sourceByMessage.get(msg);
			const origin =
				provenance?.resolve({
					serializedRecord: source?.rawLine,
					segmentThreadId: source?.segmentThreadId,
					codexAcceptance: source?.codexAcceptance,
					turnId: codexPromptTurnId(source?.record),
					text: msg.content,
					timestamp: msg.createdAt,
					nativeMessageId: msg.meta?.nativeMessageIdentity?.replace(/^native-(?:id|record):/u, ""),
				}) ?? unboundOrigin(msg.content);
			const declared = origin.author !== "human";
			const noiseFlags = detectNoiseFlagsForChannelText(
				declared ? "programmatic_prompt_injection_declared_by_delivery_layer" : "typed_user_prompt",
				msg.content,
			);
			msg.meta = {
				...msg.meta,
				messageAuthorship: compatibilityAuthorship(origin),
				provenance: origin,
				...(noiseFlags.length > 0 ? { noiseFlags: toNoiseFlags(noiseFlags) } : {}),
			};
		} else if (msg.role === "assistant") {
			let hasFollowingToolInTurn = false;
			let isLastNonCommentaryInTurn = true;
			let precedesDecisionTool = false;
			const accompaniedToolNames: string[] = [];
			for (let j = i + 1; j < flatMessages.length; j += 1) {
				const next = flatMessages[j];
				if (!next) continue;
				if (next.role === "user") break;
				if (next.role === "tool") {
					hasFollowingToolInTurn = true;
					if (next.meta?.toolName) accompaniedToolNames.push(next.meta.toolName);
					if (
						isDecisionToolNameLoose(next.meta?.toolName) ||
						next.meta?.structuredDecisionDisplay ||
						next.meta?.planLifecycle
					) {
						precedesDecisionTool = true;
					}
				} else if (
					next.role === "assistant" &&
					(next.meta?.nativeMessagePhase ?? "").toLowerCase() !== "commentary"
				) {
					isLastNonCommentaryInTurn = false;
				}
			}
			const { tier } = classifyAssistantTier(
				{
					kind: "assistant_message",
					text: msg.content,
					timestampIso: null,
					sourceSpan: {
						startLine: 1,
						endLine: 1,
						startByteOffset: 0,
						endByteOffset: 0,
						sourceLocator: "fallback",
					},
					rawLineNumbers: [1],
					nativePhase: msg.meta?.nativeMessagePhase ?? null,
					accompaniedToolNames,
					precedesDecisionTool,
				},
				isLastNonCommentaryInTurn,
				hasFollowingToolInTurn,
			);
			msg.meta = {
				...msg.meta,
				assistantTier: tier,
				messageAuthorship: "agent_authored",
			};
		}
	}
}

function attachIntentEvidenceSignalsToEntries(
	entries: readonly ProjectedHistoryRawLineEntry[],
	signals: readonly StrictIntentEvidenceSignal[],
	options: {
		toolRejectionTargetsByStartLine: ReadonlyMap<
			number,
			{ entry: ProjectedHistoryRawLineEntry; target: RuntimeTaskChatMessage }
		>;
		abortedDecisionLines: ReadonlySet<number>;
	},
): void {
	const byLine = new Map<number, StrictIntentEvidenceSignal[]>();
	for (const signal of signals) {
		const list = byLine.get(signal.startLine);
		if (list) {
			list.push(signal);
		} else {
			byLine.set(signal.startLine, [signal]);
		}
	}
	for (const [lineNumber, lineSignals] of byLine.entries()) {
		const entry = entries[lineNumber - 1];
		if (!entry || entry.messages.length === 0) continue;
		for (const signal of lineSignals) {
			if (
				options.abortedDecisionLines.has(lineNumber) &&
				(signal.channel === "structured_question_selected_option" ||
					signal.channel === "structured_question_free_text_note")
			) {
				continue;
			}
			let targetEntry = entry;
			let target: RuntimeTaskChatMessage | undefined;
			if (
				signal.channel === "structured_question_selected_option" ||
				signal.channel === "structured_question_free_text_note" ||
				signal.channel === "agent_posed_decision_question_with_options"
			) {
				target = entry.messages.find((msg) => Boolean(msg.meta?.structuredDecisionDisplay));
			} else if (
				signal.channel === "plan_acceptance_sidelong_endorsement" ||
				signal.channel === "plan_rejection_followup_instruction" ||
				signal.channel === "plan_rejection_repudiated_plan_body" ||
				signal.channel === "agent_proposed_plan_body_without_recorded_user_verdict"
			) {
				target = entry.messages.find((msg) => Boolean(msg.meta?.planLifecycle));
			} else if (signal.channel === "tool_use_rejection") {
				const mapped = options.toolRejectionTargetsByStartLine.get(lineNumber);
				if (mapped) {
					targetEntry = mapped.entry;
					target = mapped.target;
				} else {
					const endEntry = entries[signal.endLine - 1];
					target =
						entry.messages.find((msg) => Boolean(msg.meta?.toolRejection)) ??
						endEntry?.messages.find((msg) => Boolean(msg.meta?.toolRejection));
					if (target && !entry.messages.includes(target) && endEntry) {
						targetEntry = endEntry;
					}
				}
			} else if (
				signal.channel === "typed_user_prompt" ||
				signal.channel === "programmatic_prompt_injection_declared_by_delivery_layer"
			) {
				target = entry.messages.find((msg) => msg.role === "user");
			}
			target = target ?? targetEntry.messages[0];
			if (!target) continue;
			const existing = target.meta?.intentEvidenceSignals ?? [];
			const ordinal = existing.filter((s) => s.channel === signal.channel).length;
			const compact = toIntentEvidenceSignal(signal, targetEntry, target.id, ordinal);
			target.meta = {
				...target.meta,
				intentEvidenceSignals: [...existing, compact],
			};
		}
	}
}

export function compatibilityAuthorship(origin: MessageProvenance) {
	if (origin.author === "human") return "human_typed" as const;
	if (origin.author === "agent") return "agent_authored" as const;
	if (origin.author === "programmatic") return "programmatic_injection" as const;
	return null;
}

/**
 * 利用 deterministic-session-context-core 对单页按时间正序排列的原生历史记录进行确定性语义增强：
 * 1. 提升三端结构化问答、计划生命周期与工具拒绝为一等公民元数据；
 * 2. 标注 4 档 Assistant 分级、消息作者归属与噪声标志；
 * 3. 按下游 c80f4 复用契约加性透传 11 通道脱敏 intentEvidenceSignals；
 * 4. 保留原始 messageId / subIndex，不破坏 O(1) deferredBody 懒加载与无损历史消息语义。
 */
export function enrichProjectedHistoryPageEntries(input: {
	entries: readonly ProjectedHistoryRawLineEntry[];
	agentId: string;
	provenance?: SessionProvenance;
	sourceFile?: string;
}): void {
	const { entries, agentId } = input;
	if (entries.length === 0) return;

	const harness = toSessionContextCoreHarnessKind(agentId);
	if (!harness) {
		attachFallbackSemantics(entries, input.provenance);
		return;
	}

	const jsonlText = entries.map((entry) => entry.rawLine.replace(/\r?\n/g, " ")).join("\n");
	let trace: SessionExtractionTrace | null = null;
	// 原文只在本页解析时使用。脱敏可能改变长度，不能拿脱敏后的正文去判定前言位置。
	const origins = new Map<number, { origin: MessageProvenance; prompt: SessionPrompt }>();
	try {
		trace = parseTranscriptToSessionExtractionTrace({
			jsonlText,
			agentId,
			sourceFile: input.sourceFile,
			provenance: input.provenance,
			onPromptProvenance: (line, origin, prompt) => origins.set(line, { origin, prompt }),
			segmentAtLine: (line) => entries[line - 1]?.segmentThreadId,
			completionAtLine: (line) => entries[line - 1]?.codexAcceptance,
		});
	} catch {
		trace = null;
	}

	if (!trace) {
		attachFallbackSemantics(entries, input.provenance);
		return;
	}

	const consumedAnswerLines = new Set<number>();
	const consumedPlanResultLines = new Set<number>();
	const abortedDecisionLines = new Set<number>();
	const toolRejectionTargetsByStartLine = new Map<
		number,
		{ entry: ProjectedHistoryRawLineEntry; target: RuntimeTaskChatMessage }
	>();

	for (const item of trace.canonicalItems) {
		switch (item.kind) {
			case "structured_user_decision": {
				const callEntry = entries[item.sourceSpan.startLine - 1];
				if (!callEntry) break;
				const target = findDecisionMessageInEntry(callEntry, item.toolCallId);
				if (target) {
					const display = toStructuredDecisionDisplay(item);
					const endEntry =
						item.sourceSpan.endLine > item.sourceSpan.startLine
							? entries[item.sourceSpan.endLine - 1]
							: undefined;
					if (agentId === "codex" && isAbortedCodexDecisionResultRecord(endEntry?.record)) {
						abortedDecisionLines.add(item.sourceSpan.startLine);
						display.resolutionState = "user_rejected_without_answering";
						display.pairingRole = "complete";
						display.questions = display.questions.map((question) => ({
							...question,
							selectedOptionLabels: [],
							freeTextNote: null,
							rawAnswerText: null,
						}));
					}
					target.meta = {
						...target.meta,
						toolKind: "decision",
						messageAuthorship:
							display.resolutionState === "user_rejected_without_answering"
								? "human_tool_rejection"
								: item.authorship,
						structuredDecisionDisplay: display,
					};
					if (display.pairingRole === "complete" && item.sourceSpan.endLine > item.sourceSpan.startLine) {
						consumedAnswerLines.add(item.sourceSpan.endLine);
					}
				}
				break;
			}
			case "plan_lifecycle_event": {
				const callEntry = entries[item.sourceSpan.startLine - 1];
				if (!callEntry) break;
				const target = findPlanMessageInEntry(callEntry, item.toolCallId);
				if (target) {
					target.meta = {
						...target.meta,
						toolKind: "plan",
						messageAuthorship: item.authorship,
						planLifecycle: toPlanLifecycle(item),
					};
					if (item.sourceSpan.endLine > item.sourceSpan.startLine) {
						consumedPlanResultLines.add(item.sourceSpan.endLine);
					}
				}
				break;
			}
			case "tool_rejection_event": {
				const target = findToolRejectionMessage(entries, item);
				if (target) {
					const targetEntry = entries[item.sourceSpan.endLine - 1]?.messages.includes(target)
						? entries[item.sourceSpan.endLine - 1]
						: entries[item.sourceSpan.startLine - 1];
					target.meta = {
						...target.meta,
						messageAuthorship: "human_tool_rejection",
						toolRejection: toToolRejection(item),
					};
					if (targetEntry) {
						toolRejectionTargetsByStartLine.set(item.sourceSpan.startLine, {
							entry: targetEntry,
							target,
						});
					}
				}
				break;
			}
			case "assistant_message": {
				const assistantItem: CanonicalAssistantMessageItem = item;
				for (
					let lineNo = assistantItem.sourceSpan.startLine;
					lineNo <= assistantItem.sourceSpan.endLine;
					lineNo += 1
				) {
					const entry = entries[lineNo - 1];
					if (!entry) continue;
					for (const msg of entry.messages) {
						if (msg.role === "assistant" && !msg.meta?.assistantTier) {
							msg.meta = {
								...msg.meta,
								assistantTier: assistantItem.tier,
								messageAuthorship: assistantItem.authorship,
								provenance: nativeOrigin("agent"),
							};
						}
					}
				}
				break;
			}
			case "user_prompt": {
				const userItem: CanonicalUserPromptItem = item;
				const entry = entries[userItem.sourceSpan.startLine - 1];
				if (!entry) break;
				const userMsg = entry.messages.find((msg) => msg.role === "user");
				if (userMsg) {
					const parsed = origins.get(userItem.sourceSpan.startLine);
					const origin =
						parsed?.origin.deliveryIds?.length && userMsg.content !== parsed.prompt.text
							? input.provenance?.resolve({
									...parsed.prompt,
									text: userMsg.content,
									wrappedText: parsed.prompt.text,
								})
							: parsed?.origin;
					userMsg.meta = {
						...userMsg.meta,
						messageAuthorship: origin ? compatibilityAuthorship(origin) : userItem.authorship,
						...(origin ? { provenance: origin } : {}),
						...(userItem.noiseFlags.length > 0 ? { noiseFlags: toNoiseFlags(userItem.noiseFlags) } : {}),
					};
				}
				break;
			}
			default:
				break;
		}
	}

	// 跨页边界孤立问答回答与计划回执补齐（当调用行在更早未加载页时）。
	attachOrphanDecisionAnswers(entries, agentId, consumedAnswerLines);
	attachOrphanPlanVerdicts(entries, agentId, consumedPlanResultLines);

	// 透传 11 通道意图证据信号（供 c80f4 与意图分析复用，零额外解析）。
	attachIntentEvidenceSignalsToEntries(entries, trace.strictIntent.signals, {
		toolRejectionTargetsByStartLine,
		abortedDecisionLines,
	});
}
