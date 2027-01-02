import { hasProgramNotificationHeader } from "../user-intent-records/program-notification-header";
import type {
	ManagedTaskPromptDeliveryMessageType,
	ManagedTaskPromptDeliveryMetadata,
	MessageProvenance,
	QueuedTaskPromptDeliveryEntry,
} from "./api-contract";
import { queuedDeliveryTextParts } from "./queued-task-prompt-delivery-merge";

export function deliveredMessageText(entry: QueuedTaskPromptDeliveryEntry): string {
	return (
		(entry.contextPrefix ?? "") +
		(entry.programmaticInjectionLedgerReceiptLink || !isManagedTaskPromptDeliveryScheduledAfterAgentTurn(entry)
			? entry.text
			: entry.text.trim())
	);
}

// 旧 Queue 条目按原有来源补齐投影，不重写磁盘、不猜测未知自动来源。
export function resolveManagedTaskPromptDeliveryMetadata(
	entry: QueuedTaskPromptDeliveryEntry,
): ManagedTaskPromptDeliveryMetadata {
	return (
		entry.managedDelivery ?? {
			messageType: entry.programmaticInjectionLedgerReceiptLink
				? "programmatic_injection"
				: entry.sourcePromptLibraryEntryId
					? "prompt_library"
					: "human_message",
			deliveryStrategy: "after_agent_turn",
			sourceLabel:
				entry.programmaticInjectionLedgerReceiptLink?.injectionSourceDisplayLabel ??
				entry.programmaticInjectionLedgerReceiptLink?.injectionSource ??
				null,
			imageAttachmentCount: 0,
			terminalDeliveryReceipt: entry.programmaticInjectionLedgerReceiptLink?.settledTerminalDeliveryReceipt ?? null,
		}
	);
}

export function isManagedTaskPromptDeliveryScheduledAfterAgentTurn(
	entry: Pick<QueuedTaskPromptDeliveryEntry, "managedDelivery">,
): boolean {
	return entry.managedDelivery == null || entry.managedDelivery.deliveryStrategy === "after_agent_turn";
}

export function deliveredOrigin(entry: QueuedTaskPromptDeliveryEntry): MessageProvenance {
	if (entry.provenance) return entry.provenance;
	const meta = resolveManagedTaskPromptDeliveryMetadata(entry);
	// 旧接口的 human_message 也可能只是「没有 source」的缺省值，不能据此把一条旧消息升级为授权。
	const machine =
		meta.messageType === "programmatic_injection" ||
		meta.messageType === "system_continuation" ||
		meta.messageType === "task_action";
	return {
		author: machine ? "programmatic" : "unknown",
		initiator: "unknown",
		method: meta.deliveryStrategy,
		purpose: meta.messageType,
		evidence: "delivery_history",
	};
}

// 仅自由文本使用作者标识。对于任务入口和协议格式，来源始终通过独立记录提供。
const contextPolicy = {
	human_message: "when_delegated",
	programmatic_injection: "author_and_source_task",
	task_action: "metadata_only",
	prompt_library: "metadata_only",
	user_decision_answer: "metadata_only",
	session_startup: "metadata_only",
	system_continuation: "metadata_only",
} as const satisfies Record<ManagedTaskPromptDeliveryMessageType, string>;

/**
 * 模型上下文白名单。只投影非真人自由文本的作者和来源卡；协议包装、命令以及跨机既有来源行保持原样。
 * 有注入账本键时须传入，避免普通投递复述改口通知时被当成原通知。
 * 投递前冻结这几字，重试和历史回读不能根据之后的策略重算。
 */
export function messageContextPrefix(
	text: string,
	origin: MessageProvenance,
	idempotencyKey?: string,
): string | undefined {
	const policy = origin.purpose && contextPolicy[origin.purpose];
	if (
		!policy ||
		policy === "metadata_only" ||
		(policy === "when_delegated" && origin.author !== "agent") ||
		!text.trim() ||
		/^\s*\//u.test(text) ||
		(origin.author === "programmatic" && hasProgramNotificationHeader(text, idempotencyKey)) ||
		origin.evidence === "forwarded" ||
		(origin.author === "agent" && origin.initiator === "programmatic") ||
		origin.method === "session_startup"
	)
		return;
	if (origin.author === "agent") {
		const task = origin.source?.taskId;
		return task && /^[a-zA-Z0-9_-]{1,40}$/u.test(task) ? `[Agent · ${task}]\n` : "[Agent]\n";
	}
	if (origin.author === "programmatic") return "[Programmatic]\n";
}

function normalizeNewlines(value: string) {
	return value.replace(/\r\n?/gu, "\n");
}

/** 在实发文本中定位各段。允许 CRLF 和末尾空白的等价表示，拒绝内部字符变化。 */
function mapPartOffsets(text: string, expected: string, segments: NonNullable<MessageProvenance["segments"]>) {
	if (text === expected) return segments;
	if (normalizeNewlines(text).trim() !== normalizeNewlines(expected).trim()) return;
	let actual = text.length - text.trimStart().length;
	let cursor = expected.length - expected.trimStart().length;
	const advance = (limit: number) => {
		while (cursor < limit) {
			cursor += expected.startsWith("\r\n", cursor) ? 2 : 1;
			actual += text.startsWith("\r\n", actual) ? 2 : 1;
		}
		return Math.min(actual, text.length);
	};
	return segments.map((segment) => ({ ...segment, start: advance(segment.start), end: advance(segment.end) }));
}

export function projectDeliveryOrigin(
	parts: readonly QueuedTaskPromptDeliveryEntry[],
	text: string,
	matchesStartupWire = false,
): MessageProvenance {
	const entry = parts[0];
	const unknown: MessageProvenance = {
		author: "unknown",
		initiator: "unknown",
		method: "after_agent_turn",
		evidence: "ambiguous",
	};
	if (!entry) return unknown;
	const deliveryIds = parts.map((part) => part.queueEntryId);
	const origin = { ...deliveredOrigin(entry), deliveryAttemptCount: entry.deliveryAttemptCount };
	if (parts.length === 1) {
		if (
			(!matchesStartupWire && origin.purpose !== "session_startup") ||
			origin.author === "programmatic" ||
			text === entry.text
		)
			return { ...origin, deliveryIds };
		// 工作区前言及 /plan 可能只存在于登记、转录或 DSCC 三者之一，区间以当前投影为准。
		const task = origin.segments?.find((part) => part.author !== "programmatic");
		const body = normalizeNewlines(task ? entry.text.slice(task.start, task.end) : deliveredMessageText(entry));
		const suffix = task ? normalizeNewlines(entry.text.slice(task.end)) : "";
		const actual = normalizeNewlines(text).trimEnd();
		const author = task?.author ?? (origin.author === "mixed" ? "unknown" : origin.author);
		if (body.trim() && actual.trim() === body.trim()) return { ...origin, author, segments: undefined, deliveryIds };
		const tail = (body + suffix).trimEnd();
		if (!body.trim() || !actual.endsWith(tail)) return unknown;
		const start = actual.length - tail.length;
		const end = Math.min(actual.length, start + body.length);
		const segments: NonNullable<MessageProvenance["segments"]> = [];
		if (start) segments.push({ start: 0, end: start, author: "programmatic" });
		segments.push({ start, end, author });
		if (end < actual.length) segments.push({ start: end, end: actual.length, author: "programmatic" });
		return { ...origin, author: "mixed", deliveryIds, segments: mapPartOffsets(text, actual, segments) };
	}

	const segments: NonNullable<MessageProvenance["segments"]> = [];
	const chunks = queuedDeliveryTextParts(parts);
	const merged = chunks.map(({ prefix, text: body }) => prefix + body).join("\n\n");
	let guidance = "";
	if (matchesStartupWire) {
		const actual = normalizeNewlines(text).trimEnd();
		const body = normalizeNewlines(merged);
		if (!body || !actual.endsWith(body)) return unknown;
		guidance = actual.slice(0, actual.length - body.length);
	}
	let start = guidance.length;
	if (start) segments.push({ start: 0, end: start, author: "programmatic" });
	for (const { entry: part, prefix, text: body } of chunks) {
		const author = deliveredOrigin(part).author;
		if (prefix) {
			segments.push({ start, end: start + prefix.length, author: "programmatic", deliveryId: part.queueEntryId });
			start += prefix.length;
		}
		segments.push({
			start,
			end: start + body.length,
			author: author === "mixed" ? "unknown" : author,
			deliveryId: part.queueEntryId,
		});
		start += body.length + 2;
	}
	const offsets = mapPartOffsets(text, guidance + merged, segments);
	if (!offsets?.length) return unknown;
	const same = offsets.every((segment) => segment.author === origin.author);
	return {
		author: same ? origin.author : "mixed",
		method: "after_agent_turn",
		transport: origin.transport,
		deliveryAttemptCount: parts.every((part) => part.deliveryAttemptCount === entry.deliveryAttemptCount)
			? entry.deliveryAttemptCount
			: undefined,
		initiator: parts.every((part) => deliveredOrigin(part).initiator === origin.initiator)
			? origin.initiator
			: "unknown",
		evidence: same ? origin.evidence : "delivery_history",
		deliveryIds,
		segments: offsets,
	};
}

export function humanMessageContent(text: string, origin: MessageProvenance): string {
	if (origin.author === "human") return text;
	if (origin.author !== "mixed") return "";
	return (origin.segments ?? [])
		.filter((segment) => segment.author === "human" && segment.end <= text.length && segment.start < segment.end)
		.map((segment) => text.slice(segment.start, segment.end))
		.join("\n\n");
}

/** 实时消息和预览只移除本次投递生成的来源行。合并后的展示区间与原生转录各算一次。 */
export function queuedMessagePresentation(parts: readonly QueuedTaskPromptDeliveryEntry[], wireText: string) {
	const chunks = queuedDeliveryTextParts(parts);
	if (!chunks.some((part) => part.prefix)) return { provenance: projectDeliveryOrigin(parts, wireText) };
	const displayText = chunks.map((part) => part.text).join("\n\n");
	const untagged = parts.map((part) => ({ ...part, contextPrefix: "" }));
	return { displayText, provenance: projectDeliveryOrigin(untagged, displayText) };
}
