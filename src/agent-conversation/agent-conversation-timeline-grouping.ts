import type {
	RuntimeTaskChatMessage,
	RuntimeTaskChatMessageIntentEvidenceSignal,
	RuntimeTaskChatMessagePlanLifecycle,
} from "../core/api-contract.js";

export type AgentConversationNormalizedToolKind = "read" | "edit" | "execute" | "search" | "other";

export type AgentConversationTimelineVisibility = "conversation_only" | "conversation_and_tools" | "all_records";

export interface PairedToolTimelineItem {
	kind: "paired_tool";
	id: string;
	toolName: string;
	toolKind: AgentConversationNormalizedToolKind;
	toolCallId: string | null;
	callMessage: RuntimeTaskChatMessage | null;
	resultMessage: RuntimeTaskChatMessage | null;
	combinedMessage: RuntimeTaskChatMessage | null;
	hasError: boolean;
	isRunning: boolean;
	deferredByteLength: number;
	hasDeferredBody: boolean;
	matchesSearch: boolean;
}

export interface SingleSecondaryTimelineItem {
	kind: "secondary_message";
	id: string;
	message: RuntimeTaskChatMessage;
	hasError: boolean;
	deferredByteLength: number;
	hasDeferredBody: boolean;
	matchesSearch: boolean;
}

export type SecondaryTimelineItem = PairedToolTimelineItem | SingleSecondaryTimelineItem;

export interface ActivityGroupCounts {
	totalStepCount: number;
	narrativeCount: number;
	substantiveFoldedCount: number;
	reasoningCount: number;
	editCount: number;
	executeCount: number;
	readCount: number;
	searchCount: number;
	otherToolCount: number;
	systemCount: number;
	errorCount: number;
	runningCount: number;
	deferredCount: number;
	estimatedDeferredBytes: number;
	searchMatchCount: number;
}

export interface ActivityGroupTimelineNode {
	kind: "activity_group";
	key: string;
	memberMessageIds: string[];
	items: SecondaryTimelineItem[];
	counts: ActivityGroupCounts;
	summaryText: string;
}

export interface PrimaryMessageTimelineNode {
	kind: "primary_message";
	key: string;
	message: RuntimeTaskChatMessage;
	matchesSearch: boolean;
}

export type AgentConversationTimelineNode = PrimaryMessageTimelineNode | ActivityGroupTimelineNode;

const READ_TOOL_NAMES = new Set([
	"read",
	"readfile",
	"readfiles",
	"viewfile",
	"viewfileoutline",
	"viewcodeitem",
	"listdir",
	"ls",
	"cat",
	"notebookread",
	"getfile",
]);

const EDIT_TOOL_NAMES = new Set([
	"edit",
	"editfile",
	"write",
	"writefile",
	"writetofile",
	"multiedit",
	"replacefilecontent",
	"multireplacefilecontent",
	"applypatch",
	"notebookedit",
	"editor",
	"deletefile",
	"removefile",
	"createfile",
	"patch",
]);

const EXECUTE_TOOL_NAMES = new Set([
	"bash",
	"execcommand",
	"shellcommand",
	"shell",
	"runcommand",
	"runcommands",
	"runshellcommand",
	"terminal",
	"commandstatus",
	"sendcommandinput",
	"writestdin",
	"execute",
	"exec",
]);

const SEARCH_TOOL_NAMES = new Set([
	"grep",
	"grepsearch",
	"glob",
	"findbyname",
	"findfiles",
	"searchcodebase",
	"codebasesearch",
	"searchweb",
	"websearch",
	"fetchwebcontent",
	"webfetch",
	"readurlcontent",
	"search",
]);

function normalizeToolNameForClassification(toolName: string): string {
	// Strip MCP or namespace prefixes like `default_api:read_file` or `mcp__server__tool`
	const withoutNamespace = toolName.includes(":")
		? toolName.slice(toolName.lastIndexOf(":") + 1) || toolName
		: toolName;
	return withoutNamespace.toLowerCase().replace(/[^a-z]/g, "");
}

export function classifyAgentConversationToolKind(
	toolName: string | null | undefined,
	explicitToolKind?: string | null,
): AgentConversationNormalizedToolKind {
	if (typeof explicitToolKind === "string") {
		const normalizedKind = explicitToolKind.trim().toLowerCase();
		if (normalizedKind === "read") {
			return "read";
		}
		if (normalizedKind === "edit" || normalizedKind === "delete" || normalizedKind === "move") {
			return "edit";
		}
		if (normalizedKind === "execute") {
			return "execute";
		}
		if (normalizedKind === "search" || normalizedKind === "fetch") {
			return "search";
		}
	}

	if (typeof toolName !== "string" || toolName.trim().length === 0) {
		return "other";
	}

	const normalized = normalizeToolNameForClassification(toolName);
	if (READ_TOOL_NAMES.has(normalized)) {
		return "read";
	}
	if (EDIT_TOOL_NAMES.has(normalized)) {
		return "edit";
	}
	if (EXECUTE_TOOL_NAMES.has(normalized)) {
		return "execute";
	}
	if (SEARCH_TOOL_NAMES.has(normalized)) {
		return "search";
	}

	if (normalized.includes("patch") || normalized.includes("edit") || normalized.includes("write")) {
		return "edit";
	}
	if (normalized.includes("shell") || normalized.includes("command") || normalized.includes("bash")) {
		return "execute";
	}
	if (normalized.includes("search") || normalized.includes("grep") || normalized.includes("glob")) {
		return "search";
	}
	if (normalized.includes("read") || normalized.includes("viewfile")) {
		return "read";
	}

	return "other";
}

export interface TimelinePrimaryClassificationOptions {
	keepSubstantiveMidTurnInLevel0?: boolean;
}

export function isPrimaryTimelineMessage(
	message: RuntimeTaskChatMessage,
	options?: TimelinePrimaryClassificationOptions,
): boolean {
	if (message.meta?.structuredDecisionDisplay) {
		return true;
	}
	if (message.meta?.planLifecycle) {
		return true;
	}
	if (message.meta?.toolRejection) {
		return true;
	}
	if (message.meta?.userDecision) {
		return true;
	}
	if (message.role === "user") {
		return true;
	}
	if (message.role === "assistant") {
		const tier = message.meta?.assistantTier;
		if (tier === "mid_turn_narration") {
			return false;
		}
		if (tier === "mid_turn_substantive_analysis") {
			return options?.keepSubstantiveMidTurnInLevel0 !== false;
		}
		return true;
	}
	if (message.role === "status") {
		const kind = message.meta?.messageKind;
		if (kind === "plan" || kind === "error") {
			return true;
		}
	}
	return false;
}

export function isMessageVisibleForTimelineVisibility(
	message: RuntimeTaskChatMessage,
	visibility: AgentConversationTimelineVisibility,
	options?: TimelinePrimaryClassificationOptions,
): boolean {
	if (visibility === "all_records") {
		return true;
	}
	if (visibility === "conversation_only") {
		return isPrimaryTimelineMessage(message, options);
	}
	// conversation_and_tools
	return isPrimaryTimelineMessage(message, options) || message.role === "tool" || message.role === "assistant";
}

function getMessageByteOffsetKey(message: RuntimeTaskChatMessage): string | null {
	// Prefer deterministic native history id `<segmentKey>:<byteOffset>:<subIndex>` so
	// inline (<=256B) and deferred (>256B) tool calls from the same transcript line share one key.
	const lastColon = message.id.lastIndexOf(":");
	if (lastColon > 0) {
		const secondLastColon = message.id.lastIndexOf(":", lastColon - 1);
		if (secondLastColon > 0) {
			const offsetStr = message.id.slice(secondLastColon + 1, lastColon);
			const subIndexStr = message.id.slice(lastColon + 1);
			if (/^\d+$/.test(offsetStr) && /^\d+$/.test(subIndexStr)) {
				return message.id.slice(0, lastColon);
			}
		}
	}
	const locator = message.meta?.deferredBody?.locator;
	if (locator) {
		return `locator:${locator.segmentThreadId ?? ""}:${locator.byteOffset}`;
	}
	return null;
}

function resolveToolRole(message: RuntimeTaskChatMessage): "call" | "result" | "combined" {
	const explicitRole = message.meta?.toolRole;
	if (explicitRole === "call" || explicitRole === "result" || explicitRole === "combined") {
		return explicitRole;
	}
	if (message.meta?.structuredToolCall) {
		return "combined";
	}
	const kind = message.meta?.messageKind?.toLowerCase();
	if (kind === "tool_result" || kind === "function_call_output" || kind === "custom_tool_call_output") {
		return "result";
	}
	if (kind === "tool_use" || kind === "function_call" || kind === "custom_tool_call") {
		return "call";
	}
	if (
		message.content.startsWith("Tool:") &&
		(message.content.includes("\nOutput:") || message.content.includes("\nError:"))
	) {
		return "combined";
	}
	// Heuristic for legacy persisted native history without explicit toolRole
	if (
		message.meta?.toolName &&
		(message.content.startsWith("Tool result:") ||
			message.meta.displayRole === "tool_result" ||
			message.meta.hookEventName === "PostToolUse")
	) {
		return "result";
	}
	return "combined";
}

function isToolMessageError(message: RuntimeTaskChatMessage | null): boolean {
	if (!message) {
		return false;
	}
	const status = message.meta?.toolCallStatus?.toLowerCase();
	if (status === "failed" || status === "error") {
		return true;
	}
	if (message.meta?.messageKind?.toLowerCase() === "error") {
		return true;
	}
	if (message.content.includes("\nError:\n") || message.content.startsWith("Error:")) {
		return true;
	}
	return false;
}

function isToolMessageRunning(message: RuntimeTaskChatMessage | null): boolean {
	if (!message) {
		return false;
	}
	const status = message.meta?.toolCallStatus?.toLowerCase();
	return status === "in_progress" || status === "pending" || status === "running";
}

function doesMessageMatchSearch(message: RuntimeTaskChatMessage, normalizedSearch: string): boolean {
	if (!normalizedSearch) {
		return false;
	}
	const parts: string[] = [message.meta?.toolName ?? "", message.meta?.contentSummary ?? "", message.content];
	const native = message.meta?.userDecision;
	for (const q of native?.questions ?? []) {
		parts.push(q.header ?? "", q.question, ...(native?.resolvedAnswers?.[q.id] ?? []));
		for (const option of q.options) parts.push(option.label, option.description ?? "");
	}
	const decision = message.meta?.structuredDecisionDisplay;
	if (decision) {
		parts.push(decision.decisionToolName);
		if (decision.followupPromptExcerpt) parts.push(decision.followupPromptExcerpt);
		for (const q of decision.questions) {
			if (q.header) parts.push(q.header);
			parts.push(q.questionText);
			for (const opt of q.options) {
				parts.push(opt.label);
				if (opt.description) parts.push(opt.description);
			}
			for (const sel of q.selectedOptionLabels) parts.push(sel);
			if (q.freeTextNote) parts.push(q.freeTextNote);
			if (q.rawAnswerText) parts.push(q.rawAnswerText);
		}
	}
	const plan = message.meta?.planLifecycle;
	if (plan) {
		if (plan.planFilePath) parts.push(plan.planFilePath);
		if (plan.planText) parts.push(plan.planText);
		if (plan.approvalEvidence) parts.push(plan.approvalEvidence);
		if (plan.followupInstructionText) parts.push(plan.followupInstructionText);
	}
	const rejection = message.meta?.toolRejection;
	if (rejection) {
		if (rejection.toolName) parts.push(rejection.toolName);
		if (rejection.reasonText) parts.push(rejection.reasonText);
	}
	return parts.join("\n").toLocaleLowerCase().includes(normalizedSearch);
}

function createPairedToolItem(
	params: {
		callMessage: RuntimeTaskChatMessage | null;
		resultMessage: RuntimeTaskChatMessage | null;
		combinedMessage: RuntimeTaskChatMessage | null;
	},
	normalizedSearch: string,
): PairedToolTimelineItem {
	const primary = params.combinedMessage ?? params.callMessage ?? params.resultMessage;
	const toolName =
		params.combinedMessage?.meta?.toolName ??
		params.callMessage?.meta?.toolName ??
		params.resultMessage?.meta?.toolName ??
		"tool";
	const explicitToolKind =
		params.combinedMessage?.meta?.toolKind ??
		params.callMessage?.meta?.toolKind ??
		params.resultMessage?.meta?.toolKind;
	const toolKind = classifyAgentConversationToolKind(toolName, explicitToolKind);
	const toolCallId =
		params.combinedMessage?.meta?.toolCallId ??
		params.callMessage?.meta?.toolCallId ??
		params.resultMessage?.meta?.toolCallId ??
		null;
	const deferredMessages = [params.combinedMessage, params.callMessage, params.resultMessage].filter(
		(msg): msg is RuntimeTaskChatMessage => Boolean(msg?.meta?.deferredBody),
	);
	const deferredByteLength = deferredMessages.reduce(
		(total, msg) => total + (msg.meta?.deferredBody?.byteLength ?? 0),
		0,
	);
	const hasError =
		isToolMessageError(params.combinedMessage) ||
		isToolMessageError(params.callMessage) ||
		isToolMessageError(params.resultMessage);
	const isRunning =
		params.resultMessage === null &&
		(isToolMessageRunning(params.combinedMessage) || isToolMessageRunning(params.callMessage));
	const matchesSearch =
		Boolean(normalizedSearch) &&
		((params.combinedMessage !== null && doesMessageMatchSearch(params.combinedMessage, normalizedSearch)) ||
			(params.callMessage !== null && doesMessageMatchSearch(params.callMessage, normalizedSearch)) ||
			(params.resultMessage !== null && doesMessageMatchSearch(params.resultMessage, normalizedSearch)));

	return {
		kind: "paired_tool",
		id: primary ? primary.id : "paired_tool_unknown",
		toolName,
		toolKind,
		toolCallId,
		callMessage: params.callMessage,
		resultMessage: params.resultMessage,
		combinedMessage: params.combinedMessage,
		hasError,
		isRunning,
		deferredByteLength,
		hasDeferredBody: deferredMessages.length > 0,
		matchesSearch,
	};
}

/**
 * Pairs adjacent/in-segment `tool_use` + `tool_result` messages into single tool step items.
 * 1. Exact non-empty `meta.toolCallId` pairing within the secondary run.
 * 2. Conservative positional fallback for Antigravity-style transcripts where `K` consecutive
 *    calls sharing the exact same `byteOffset` are immediately followed by `K` empty-`toolCallId`
 *    tool results.
 */
export function pairSecondaryToolMessages(
	secondaryMessages: readonly RuntimeTaskChatMessage[],
	normalizedSearch = "",
): SecondaryTimelineItem[] {
	const consumedIndices = new Set<number>();
	const pairedResultIndexByCallIndex = new Map<number, number>();

	// Pass 1: exact non-empty toolCallId match
	const unmatchedCallIndexById = new Map<string, number>();
	for (let i = 0; i < secondaryMessages.length; i += 1) {
		const message = secondaryMessages[i];
		if (!message || message.role !== "tool") {
			continue;
		}
		const toolCallId = message.meta?.toolCallId?.trim() ?? "";
		if (!toolCallId) {
			continue;
		}
		const role = resolveToolRole(message);
		if (role === "call" && !unmatchedCallIndexById.has(toolCallId)) {
			unmatchedCallIndexById.set(toolCallId, i);
		} else if (role === "result") {
			const matchingCallIndex = unmatchedCallIndexById.get(toolCallId);
			if (matchingCallIndex !== undefined) {
				pairedResultIndexByCallIndex.set(matchingCallIndex, i);
				consumedIndices.add(i);
				unmatchedCallIndexById.delete(toolCallId);
			}
		}
	}

	// Pass 2: conservative positional fallback for Antigravity-style batches (same byteOffset K calls -> K empty-id results)
	let index = 0;
	while (index < secondaryMessages.length) {
		const message = secondaryMessages[index];
		if (
			!message ||
			consumedIndices.has(index) ||
			pairedResultIndexByCallIndex.has(index) ||
			message.role !== "tool" ||
			resolveToolRole(message) !== "call" ||
			(message.meta?.toolCallId?.trim() ?? "").length > 0
		) {
			index += 1;
			continue;
		}

		const batchOffsetKey = getMessageByteOffsetKey(message);
		if (!batchOffsetKey) {
			index += 1;
			continue;
		}

		const callIndices: number[] = [index];
		let cursor = index + 1;
		while (cursor < secondaryMessages.length) {
			const candidate = secondaryMessages[cursor];
			if (
				!candidate ||
				consumedIndices.has(cursor) ||
				pairedResultIndexByCallIndex.has(cursor) ||
				candidate.role !== "tool" ||
				resolveToolRole(candidate) !== "call" ||
				(candidate.meta?.toolCallId?.trim() ?? "").length > 0 ||
				getMessageByteOffsetKey(candidate) !== batchOffsetKey
			) {
				break;
			}
			callIndices.push(cursor);
			cursor += 1;
		}

		const resultIndices: number[] = [];
		let resultCursor = cursor;
		while (resultCursor < secondaryMessages.length && resultIndices.length < callIndices.length) {
			const candidate = secondaryMessages[resultCursor];
			if (
				!candidate ||
				consumedIndices.has(resultCursor) ||
				candidate.role !== "tool" ||
				resolveToolRole(candidate) !== "result" ||
				(candidate.meta?.toolCallId?.trim() ?? "").length > 0
			) {
				break;
			}
			resultIndices.push(resultCursor);
			resultCursor += 1;
		}

		if (resultIndices.length === callIndices.length) {
			// Ensure there isn't an extra unmatched empty-id result immediately following (ambiguous batch)
			const nextAfterBatch = secondaryMessages[resultCursor];
			const hasExtraAmbiguousResult =
				Boolean(nextAfterBatch) &&
				nextAfterBatch?.role === "tool" &&
				resolveToolRole(nextAfterBatch) === "result" &&
				(nextAfterBatch.meta?.toolCallId?.trim() ?? "").length === 0;
			if (!hasExtraAmbiguousResult) {
				for (let k = 0; k < callIndices.length; k += 1) {
					const callIdx = callIndices[k];
					const resIdx = resultIndices[k];
					if (callIdx !== undefined && resIdx !== undefined) {
						pairedResultIndexByCallIndex.set(callIdx, resIdx);
						consumedIndices.add(resIdx);
					}
				}
			}
			index = resultCursor;
		} else {
			index = cursor;
		}
	}

	const items: SecondaryTimelineItem[] = [];
	for (let i = 0; i < secondaryMessages.length; i += 1) {
		if (consumedIndices.has(i)) {
			continue;
		}
		const message = secondaryMessages[i];
		if (!message) {
			continue;
		}

		if (message.role === "tool") {
			const role = resolveToolRole(message);
			if (role === "combined") {
				items.push(
					createPairedToolItem(
						{ callMessage: null, resultMessage: null, combinedMessage: message },
						normalizedSearch,
					),
				);
			} else if (role === "call") {
				const pairedResultIdx = pairedResultIndexByCallIndex.get(i);
				const pairedResult = pairedResultIdx !== undefined ? (secondaryMessages[pairedResultIdx] ?? null) : null;
				items.push(
					createPairedToolItem(
						{ callMessage: message, resultMessage: pairedResult, combinedMessage: null },
						normalizedSearch,
					),
				);
			} else {
				// Orphan result
				items.push(
					createPairedToolItem(
						{ callMessage: null, resultMessage: message, combinedMessage: null },
						normalizedSearch,
					),
				);
			}
		} else {
			const deferredByteLength = message.meta?.deferredBody?.byteLength ?? 0;
			items.push({
				kind: "secondary_message",
				id: message.id,
				message,
				hasError: isToolMessageError(message),
				deferredByteLength,
				hasDeferredBody: Boolean(message.meta?.deferredBody),
				matchesSearch: Boolean(normalizedSearch) && doesMessageMatchSearch(message, normalizedSearch),
			});
		}
	}

	return items;
}

export function formatActivityGroupSummary(counts: ActivityGroupCounts): string {
	const parts: string[] = [];
	if (counts.narrativeCount > 0) {
		parts.push(`${counts.narrativeCount} 段过渡句`);
	}
	if (counts.substantiveFoldedCount > 0) {
		parts.push(`${counts.substantiveFoldedCount} 段折叠分析`);
	}
	if (counts.reasoningCount > 0) {
		parts.push(`${counts.reasoningCount} 段推理`);
	}
	if (counts.editCount > 0) {
		parts.push(`${counts.editCount} 次编辑`);
	}
	if (counts.executeCount > 0) {
		parts.push(`${counts.executeCount} 条命令`);
	}
	if (counts.readCount > 0) {
		parts.push(`${counts.readCount} 次读取`);
	}
	if (counts.searchCount > 0) {
		parts.push(`${counts.searchCount} 次搜索`);
	}
	if (counts.otherToolCount > 0) {
		parts.push(`${counts.otherToolCount} 次其他工具`);
	}
	if (counts.systemCount > 0) {
		parts.push(`${counts.systemCount} 条状态`);
	}

	const header = `${counts.totalStepCount} 步过程`;
	if (parts.length === 0) {
		return header;
	}
	return `${header} · ${parts.join(" · ")}`;
}

function buildActivityGroupNode(
	secondaryRun: RuntimeTaskChatMessage[],
	normalizedSearch: string,
): ActivityGroupTimelineNode {
	const items = pairSecondaryToolMessages(secondaryRun, normalizedSearch);
	const counts: ActivityGroupCounts = {
		totalStepCount: items.length,
		narrativeCount: 0,
		substantiveFoldedCount: 0,
		reasoningCount: 0,
		editCount: 0,
		executeCount: 0,
		readCount: 0,
		searchCount: 0,
		otherToolCount: 0,
		systemCount: 0,
		errorCount: 0,
		runningCount: 0,
		deferredCount: 0,
		estimatedDeferredBytes: 0,
		searchMatchCount: 0,
	};

	for (const item of items) {
		if (item.hasError) {
			counts.errorCount += 1;
		}
		if (item.hasDeferredBody) {
			counts.deferredCount += 1;
			counts.estimatedDeferredBytes += item.deferredByteLength;
		}
		if (item.matchesSearch) {
			counts.searchMatchCount += 1;
		}
		if (item.kind === "paired_tool") {
			if (item.isRunning) {
				counts.runningCount += 1;
			}
			switch (item.toolKind) {
				case "edit":
					counts.editCount += 1;
					break;
				case "execute":
					counts.executeCount += 1;
					break;
				case "read":
					counts.readCount += 1;
					break;
				case "search":
					counts.searchCount += 1;
					break;
				default:
					counts.otherToolCount += 1;
					break;
			}
		} else if (item.message.role === "assistant") {
			if (item.message.meta?.assistantTier === "mid_turn_substantive_analysis") {
				counts.substantiveFoldedCount += 1;
			} else {
				counts.narrativeCount += 1;
			}
		} else if (item.message.role === "reasoning") {
			counts.reasoningCount += 1;
		} else {
			counts.systemCount += 1;
		}
	}

	const firstMemberId = secondaryRun[0]?.id ?? "empty";
	return {
		kind: "activity_group",
		key: `activity_group:${firstMemberId}`,
		memberMessageIds: secondaryRun.map((msg) => msg.id),
		items,
		counts,
		summaryText: formatActivityGroupSummary(counts),
	};
}

function fnv1a32Hex(input: string, seed: number): string {
	let hash = seed >>> 0;
	for (let i = 0; i < input.length; i += 1) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, "0");
}

/**
 * 纯 JS（浏览器安全）的跨页稳定意图证据信号 ID 生成器：
 * 确保同页完整解析与跨页增量合并对同一消息、同一通道、同一文本产出完全一致的 signalId。
 */
export function computeStableIntentEvidenceSignalId(
	messageId: string,
	channel: RuntimeTaskChatMessageIntentEvidenceSignal["channel"],
	textPreview: string,
	ordinal: number,
): string {
	const payload = JSON.stringify([messageId, channel, textPreview, ordinal]);
	return `sig_${fnv1a32Hex(payload, 0x811c9dc5)}${fnv1a32Hex(`#2:${payload}`, 0x9e3779b9)}`;
}

function splitMultiSelectLabelsAgainstOptions(rawLabel: string, options: ReadonlyArray<{ label: string }>): string[] {
	const trimmed = rawLabel.trim();
	if (!trimmed) return [];
	const optionLabels = options.map((o) => o.label.trim()).filter(Boolean);
	if (optionLabels.length === 0) return [trimmed];
	if (optionLabels.includes(trimmed)) return [trimmed];
	const parts = trimmed
		.split(/\s*,\s*/)
		.map((part) => part.trim())
		.filter(Boolean);
	if (parts.length > 1 && parts.every((part) => optionLabels.includes(part))) {
		return parts;
	}
	return [trimmed];
}

function mergeIntentEvidenceSignals(
	targetMessageId: string,
	existing: readonly RuntimeTaskChatMessageIntentEvidenceSignal[] | undefined,
	incoming: readonly RuntimeTaskChatMessageIntentEvidenceSignal[] | undefined,
): RuntimeTaskChatMessageIntentEvidenceSignal[] | undefined {
	if (!incoming || incoming.length === 0) return existing ? [...existing] : undefined;
	const targetSourceLocator = existing?.[0]?.sourceLocator ?? null;
	const merged = existing ? [...existing] : [];
	const seen = new Set(merged.map((s) => s.signalId));
	for (const sig of incoming) {
		const reanchoredLocator = targetSourceLocator ?? sig.sourceLocator;
		const ordinal = merged.filter((s) => s.channel === sig.channel).length;
		const reanchoredId = computeStableIntentEvidenceSignalId(
			targetMessageId,
			sig.channel,
			sig.textPreview ?? "",
			ordinal,
		);
		const normalized: RuntimeTaskChatMessageIntentEvidenceSignal = {
			...sig,
			signalId: reanchoredId,
			sourceLocator: reanchoredLocator,
		};
		if (!seen.has(normalized.signalId)) {
			seen.add(normalized.signalId);
			merged.push(normalized);
		}
	}
	return merged;
}

function doesContentMatchAntigravityAnswer(
	content: string,
	absorbedDecision: NonNullable<NonNullable<RuntimeTaskChatMessage["meta"]>["structuredDecisionDisplay"]>,
): boolean {
	const trimmed = content.trim();
	if (!trimmed) return false;
	if (/^A1\s*[:：]/m.test(trimmed)) return true;
	const rawAnswers = absorbedDecision.questions
		.map((q) => q.rawAnswerText?.trim())
		.filter((v): v is string => Boolean(v));
	return rawAnswers.length === 1 && trimmed === rawAnswers[0];
}

function isPlanToolNameInGrouping(toolName: string | null | undefined): boolean {
	return (
		(toolName ?? "")
			.trim()
			.toLowerCase()
			.replace(/[\s_-]+/g, "") === "exitplanmode"
	);
}

export function coalesceDecisionAndPlanMessages(messages: readonly RuntimeTaskChatMessage[]): RuntimeTaskChatMessage[] {
	const result: RuntimeTaskChatMessage[] = [];
	const absorbedToolCallIds = new Set<string>();
	const seenNonDecisionToolCallIds = new Set<string>();
	const seenNonPlanToolCallIds = new Set<string>();
	let pendingAntigravityAbsorbedDecision: NonNullable<
		NonNullable<RuntimeTaskChatMessage["meta"]>["structuredDecisionDisplay"]
	> | null = null;
	const openCallOnlyDecisionsByToolCallId = new Map<string, number>();
	const openProposedPlansByToolCallId = new Map<string, number>();
	let lastOpenAntigravityCallOnlyIndex: number | null = null;

	for (const message of messages) {
		const decision = message.meta?.structuredDecisionDisplay;
		const plan = message.meta?.planLifecycle;

		// 若前页已确认该 toolCallId 属于普通非提问工具，撤销孤立 answer_only 的误判。
		if (
			decision?.pairingRole === "answer_only" &&
			decision.toolCallId &&
			seenNonDecisionToolCallIds.has(decision.toolCallId)
		) {
			const {
				structuredDecisionDisplay: _removedDecision,
				toolKind: _removedKind,
				messageAuthorship: _removedAuthorship,
				intentEvidenceSignals: _removedSignals,
				...restMeta
			} = message.meta ?? {};
			result.push({ ...message, meta: restMeta });
			continue;
		}

		// 若前页已确认该 toolCallId 属于普通非计划工具，撤销孤立 planLifecycle 的误判。
		if (
			plan &&
			message.meta?.toolRole === "result" &&
			plan.toolCallId &&
			seenNonPlanToolCallIds.has(plan.toolCallId)
		) {
			const {
				planLifecycle: _removedPlan,
				toolKind: _removedKind,
				messageAuthorship: _removedAuthorship,
				intentEvidenceSignals: _removedSignals,
				...restMeta
			} = message.meta ?? {};
			result.push({ ...message, meta: restMeta });
			continue;
		}

		// 跨页合并：当更早页的 call_only 问答在较新页收到工具拒绝（用户拒答）时，合并到原问答卡并吸收拒绝项。
		const rejectionCallId = message.meta?.toolRejection?.toolCallId ?? null;
		if (rejectionCallId && openCallOnlyDecisionsByToolCallId.has(rejectionCallId)) {
			const matchIndex = openCallOnlyDecisionsByToolCallId.get(rejectionCallId);
			const target = matchIndex !== undefined ? result[matchIndex] : undefined;
			const targetDecision = target?.meta?.structuredDecisionDisplay;
			if (matchIndex !== undefined && target && targetDecision) {
				const mergedSignals = mergeIntentEvidenceSignals(
					target.id,
					target.meta?.intentEvidenceSignals,
					message.meta?.intentEvidenceSignals,
				);
				result[matchIndex] = {
					...target,
					meta: {
						...target.meta,
						...(mergedSignals ? { intentEvidenceSignals: mergedSignals } : {}),
						messageAuthorship: "human_tool_rejection",
						structuredDecisionDisplay: {
							...targetDecision,
							resolutionState: "user_rejected_without_answering",
							followupPromptExcerpt:
								message.meta?.toolRejection?.reasonText?.trim() || targetDecision.followupPromptExcerpt,
							pairingRole: "complete",
						},
					},
				};
				openCallOnlyDecisionsByToolCallId.delete(rejectionCallId);
				absorbedToolCallIds.add(rejectionCallId);
				continue;
			}
		}

		// 跨页合并：当更早页的 call_only 与较新页的 answer_only 在拼页后相遇时合并为一等公民完整卡片。
		if (decision?.pairingRole === "answer_only") {
			const matchIndex: number | null | undefined =
				(decision.toolCallId ? openCallOnlyDecisionsByToolCallId.get(decision.toolCallId) : undefined) ??
				(decision.decisionToolName === "ask_question" ? lastOpenAntigravityCallOnlyIndex : null);
			if (matchIndex !== undefined && matchIndex !== null) {
				const target = result[matchIndex];
				const targetDecision = target?.meta?.structuredDecisionDisplay;
				if (target && targetDecision) {
					const isRejectedAnswer = decision.resolutionState === "user_rejected_without_answering";
					const mergedQuestions = isRejectedAnswer
						? targetDecision.questions.map((question) => ({
								...question,
								selectedOptionLabels: [],
								freeTextNote: null,
								rawAnswerText: null,
							}))
						: targetDecision.questions.map((question, qIdx) => {
								const ans =
									decision.questions.find(
										(a) =>
											a.questionText.trim() !== "" && a.questionText.trim() === question.questionText.trim(),
									) ??
									decision.questions.find((a) => a.id.trim() !== "" && a.id === question.id) ??
									(decision.decisionToolName === "ask_question" ? decision.questions[qIdx] : undefined);
								if (!ans) return question;
								const resolvedLabels =
									ans.selectedOptionLabels.length === 1 && question.multiSelect && question.options.length > 0
										? splitMultiSelectLabelsAgainstOptions(
												ans.selectedOptionLabels[0] ?? "",
												question.options,
											)
										: ans.selectedOptionLabels;
								return {
									...question,
									selectedOptionLabels:
										resolvedLabels.length > 0 ? resolvedLabels : question.selectedOptionLabels,
									freeTextNote: ans.freeTextNote ?? question.freeTextNote,
									rawAnswerText: ans.rawAnswerText ?? question.rawAnswerText,
								};
							});
					const mergedSignals = mergeIntentEvidenceSignals(
						target.id,
						target.meta?.intentEvidenceSignals,
						message.meta?.intentEvidenceSignals,
					);
					result[matchIndex] = {
						...target,
						meta: {
							...target.meta,
							...(mergedSignals ? { intentEvidenceSignals: mergedSignals } : {}),
							messageAuthorship: isRejectedAnswer
								? "human_tool_rejection"
								: mergedQuestions.some((q) => q.freeTextNote)
									? "human_decision_note"
									: (message.meta?.messageAuthorship ?? target.meta?.messageAuthorship),
							structuredDecisionDisplay: {
								...targetDecision,
								resolutionState: decision.resolutionState,
								questions: mergedQuestions,
								followupPromptExcerpt: decision.followupPromptExcerpt ?? targetDecision.followupPromptExcerpt,
								pairingRole: "complete",
							},
						},
					};
					if (decision.toolCallId) {
						openCallOnlyDecisionsByToolCallId.delete(decision.toolCallId);
						absorbedToolCallIds.add(decision.toolCallId);
					}
					if (matchIndex === lastOpenAntigravityCallOnlyIndex) {
						lastOpenAntigravityCallOnlyIndex = null;
					}
					continue;
				}
			}
		}

		// 跨页/增量刷新合并：较新页出现 ExitPlanMode 的批准或真人拒绝回执时，合并到更早页的提议计划卡片。
		// 注意：普通工具执行报错（如 Plan file not found）不能误判为真人拒绝计划。
		const candidatePlanToolCallId =
			plan?.toolCallId ?? message.meta?.toolRejection?.toolCallId ?? message.meta?.toolCallId ?? null;
		if (
			candidatePlanToolCallId &&
			openProposedPlansByToolCallId.has(candidatePlanToolCallId) &&
			(plan?.stage === "approved" ||
				plan?.stage === "rejected" ||
				plan?.stage === "rejected_followup" ||
				Boolean(message.meta?.toolRejection) ||
				(message.role === "tool" && message.meta?.toolRole === "result"))
		) {
			const matchIndex = openProposedPlansByToolCallId.get(candidatePlanToolCallId);
			const target = matchIndex !== undefined ? result[matchIndex] : undefined;
			const targetPlan = target?.meta?.planLifecycle;
			if (matchIndex !== undefined && target && targetPlan) {
				const isErrorStatus = message.meta?.toolCallStatus === "failed" || message.meta?.toolCallStatus === "error";
				const isApproved =
					plan?.stage === "approved" ||
					(!plan &&
						!message.meta?.toolRejection &&
						!isErrorStatus &&
						/^user has approved your plan\b/i.test(message.content.trim()));
				const isExplicitUserRejection =
					plan?.stage === "rejected" ||
					plan?.stage === "rejected_followup" ||
					Boolean(message.meta?.toolRejection) ||
					/the user doesn't want to proceed with this tool use/i.test(message.content);
				if (isApproved || isExplicitUserRejection) {
					const followup =
						plan?.followupInstructionText ??
						(isExplicitUserRejection && message.meta?.toolRejection?.reasonText?.trim()
							? message.meta.toolRejection.reasonText.trim()
							: null);
					const nextStage: RuntimeTaskChatMessagePlanLifecycle["stage"] = isApproved
						? "approved"
						: followup
							? "rejected_followup"
							: "rejected";
					const mergedSignals = mergeIntentEvidenceSignals(
						target.id,
						target.meta?.intentEvidenceSignals,
						message.meta?.intentEvidenceSignals,
					);
					result[matchIndex] = {
						...target,
						meta: {
							...target.meta,
							...(mergedSignals ? { intentEvidenceSignals: mergedSignals } : {}),
							messageAuthorship: "human_plan_verdict",
							planLifecycle: {
								...targetPlan,
								stage: nextStage,
								planText: targetPlan.planText ?? plan?.planText ?? null,
								planFilePath: targetPlan.planFilePath ?? plan?.planFilePath ?? null,
								approvalEvidence:
									plan?.approvalEvidence ??
									(isApproved ? message.content.trim() || targetPlan.approvalEvidence : null),
								followupInstructionText: followup ?? targetPlan.followupInstructionText,
							},
						},
					};
					openProposedPlansByToolCallId.delete(candidatePlanToolCallId);
					absorbedToolCallIds.add(candidatePlanToolCallId);
					continue;
				}
			}
		}

		// 隐藏已被一等公民结构化问答/计划卡吸收的冗余原始 tool_result 行（历史数组本身保持无损）。
		// 注意：Claude ExitPlanMode 获批时会发出两条同 toolCallId 的 tool_result（计划来源 + 批准文本），
		// 因此不能在首次命中后删除 absorbedToolCallIds，确保两条冗余显示副本都被吸收。
		if (
			!decision &&
			!plan &&
			!message.meta?.toolRejection &&
			message.role === "tool" &&
			message.meta?.toolRole === "result"
		) {
			if (message.meta?.toolCallId && absorbedToolCallIds.has(message.meta.toolCallId)) {
				continue;
			}
			if (
				pendingAntigravityAbsorbedDecision &&
				!message.meta?.toolCallId &&
				doesContentMatchAntigravityAnswer(message.content, pendingAntigravityAbsorbedDecision)
			) {
				pendingAntigravityAbsorbedDecision = null;
				continue;
			}
		}
		if (message.role !== "tool") {
			if (pendingAntigravityAbsorbedDecision) {
				pendingAntigravityAbsorbedDecision = null;
			}
			if (lastOpenAntigravityCallOnlyIndex !== null && (message.role === "user" || message.role === "assistant")) {
				lastOpenAntigravityCallOnlyIndex = null;
			}
		}

		const nextIndex = result.length;
		result.push(message);

		if (message.role === "tool" && message.meta?.toolRole !== "result" && message.meta?.toolCallId) {
			if (!decision && !plan && message.meta.toolKind !== "decision") {
				seenNonDecisionToolCallIds.add(message.meta.toolCallId);
			}
			if (!plan && !isPlanToolNameInGrouping(message.meta.toolName)) {
				seenNonPlanToolCallIds.add(message.meta.toolCallId);
			}
		}

		if (decision) {
			if (decision.pairingRole === "complete") {
				if (decision.toolCallId) {
					absorbedToolCallIds.add(decision.toolCallId);
				}
				if (decision.decisionToolName === "ask_question") {
					pendingAntigravityAbsorbedDecision = decision;
				}
			} else if (decision.pairingRole === "call_only") {
				if (decision.toolCallId) {
					openCallOnlyDecisionsByToolCallId.set(decision.toolCallId, nextIndex);
				}
				if (decision.decisionToolName === "ask_question") {
					lastOpenAntigravityCallOnlyIndex = nextIndex;
				}
			}
		}
		if (plan) {
			if ((plan.stage === "proposed" || plan.stage === "proposed_without_recorded_verdict") && plan.toolCallId) {
				openProposedPlansByToolCallId.set(plan.toolCallId, nextIndex);
			} else if (plan.toolCallId) {
				absorbedToolCallIds.add(plan.toolCallId);
			}
		}
	}

	return result;
}

export interface BuildAgentConversationTimelineNodesInput {
	messages: readonly RuntimeTaskChatMessage[];
	visibility?: AgentConversationTimelineVisibility;
	searchQuery?: string;
	keepSubstantiveMidTurnInLevel0?: boolean;
}

export interface BuildAgentConversationTimelineNodesResult {
	nodes: AgentConversationTimelineNode[];
	visibleMessageCount: number;
	matchingItemCount: number;
}

export function buildAgentConversationTimelineNodes(
	input: BuildAgentConversationTimelineNodesInput,
): BuildAgentConversationTimelineNodesResult {
	const visibility = input.visibility ?? "all_records";
	const normalizedSearch = (input.searchQuery ?? "").trim().toLocaleLowerCase();
	const primaryOptions: TimelinePrimaryClassificationOptions = {
		keepSubstantiveMidTurnInLevel0: input.keepSubstantiveMidTurnInLevel0 ?? true,
	};
	const coalescedMessages = coalesceDecisionAndPlanMessages(input.messages);

	const nodes: AgentConversationTimelineNode[] = [];
	let secondaryBuffer: RuntimeTaskChatMessage[] = [];
	let visibleMessageCount = 0;
	let matchingItemCount = 0;

	const flushSecondaryBuffer = () => {
		if (secondaryBuffer.length === 0) {
			return;
		}
		const groupNode = buildActivityGroupNode(secondaryBuffer, normalizedSearch);
		secondaryBuffer = [];
		if (normalizedSearch && groupNode.counts.searchMatchCount === 0) {
			return;
		}
		matchingItemCount += groupNode.counts.searchMatchCount;
		nodes.push(groupNode);
	};

	for (const message of coalescedMessages) {
		if (!isMessageVisibleForTimelineVisibility(message, visibility, primaryOptions)) {
			continue;
		}
		visibleMessageCount += 1;

		if (isPrimaryTimelineMessage(message, primaryOptions)) {
			flushSecondaryBuffer();
			const matchesSearch = Boolean(normalizedSearch) && doesMessageMatchSearch(message, normalizedSearch);
			if (normalizedSearch && !matchesSearch) {
				continue;
			}
			if (matchesSearch) {
				matchingItemCount += 1;
			}
			nodes.push({
				kind: "primary_message",
				key: `primary:${message.id}`,
				message,
				matchesSearch,
			});
		} else {
			secondaryBuffer.push(message);
		}
	}

	flushSecondaryBuffer();

	return {
		nodes,
		visibleMessageCount,
		matchingItemCount,
	};
}
