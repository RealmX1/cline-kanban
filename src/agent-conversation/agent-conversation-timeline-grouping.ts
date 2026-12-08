import type { RuntimeTaskChatMessage } from "../core/api-contract.js";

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

export function isPrimaryTimelineMessage(message: RuntimeTaskChatMessage): boolean {
	if (message.role === "user" || message.role === "assistant") {
		return true;
	}
	if (message.meta?.userDecision) {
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
): boolean {
	if (visibility === "all_records") {
		return true;
	}
	if (visibility === "conversation_only") {
		return isPrimaryTimelineMessage(message);
	}
	// conversation_and_tools
	return isPrimaryTimelineMessage(message) || message.role === "tool";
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
	const haystack = [message.meta?.toolName ?? "", message.meta?.contentSummary ?? "", message.content]
		.join("\n")
		.toLocaleLowerCase();
	return haystack.includes(normalizedSearch);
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

export interface BuildAgentConversationTimelineNodesInput {
	messages: readonly RuntimeTaskChatMessage[];
	visibility?: AgentConversationTimelineVisibility;
	searchQuery?: string;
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

	for (const message of input.messages) {
		if (!isMessageVisibleForTimelineVisibility(message, visibility)) {
			continue;
		}
		visibleMessageCount += 1;

		if (isPrimaryTimelineMessage(message)) {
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
