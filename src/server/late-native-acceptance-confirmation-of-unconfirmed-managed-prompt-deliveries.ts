// 迟到改判的 IO 接线：原生接受输入应用之后，若它没有被任何实时回执认领，就在本会话的 Queue 里找唯一一条
// 「可能已送达」的投递，把它改判为送达（经既有的 settleManagedTaskPromptDelivery 迟到路径，保留原失败回执；
// 注入账本由队列写盘后的镜像同步）。判据见 src/core/late-native-acceptance-of-unconfirmed-managed-prompt-delivery.ts。

import { createHash } from "node:crypto";
import type { NativeAgentConversationTranscriptActivityObservation } from "../agent-session-history/native-agent-conversation-transcript-activity";
import type {
	QueuedTaskPromptDeliveryEntry,
	RuntimeTaskSessionSummary,
	WorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../core/api-contract";
import {
	type LateNativeAcceptanceOfManagedPromptDelivery,
	selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance,
} from "../core/late-native-acceptance-of-unconfirmed-managed-prompt-delivery";
import { isRetiredRvfAutomaticQueuedDelivery } from "../core/retired-rvf-automatic-message-history";
import { areSubmittedPromptTextsEqualForReceiptConfirmation } from "../core/submitted-prompt-text-receipt-equality";
import {
	findTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	isTaskMessageInjectionRecordLateConfirmable,
	readTaskMessageInjectionLedger,
	withTaskMessageInjectionLedgerLock,
} from "../core/task-message-injection-ledger";
import {
	MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS,
	settleManagedTaskPromptDelivery,
} from "../state/managed-task-prompt-delivery-coordinator";
import { readQueuedTaskPromptDeliveryHistoryPage } from "../state/queued-task-prompt-delivery-history-archive";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../state/queued-task-prompt-delivery-store";
import { getWorkspaceDirectoryPath } from "../state/workspace-state";
import { readLateClaudeInboxAcceptance } from "../terminal/claude-inbox-delivery";

function injectionReference(entry: QueuedTaskPromptDeliveryEntry) {
	const link = entry.programmaticInjectionLedgerReceiptLink;
	return link
		? { taskId: link.injectionLedgerTaskId ?? entry.taskId, idempotencyKey: link.injectionLedgerIdempotencyKey }
		: entry.managedDelivery?.injectionLedgerReference;
}

// Claude 的普通输入没有投递 ID。即使只有一个失败候选，已确认或仍在途的同文投递也可能拥有该事件。
// 只在发现可补证的事件后检查，不在每次转录更新时读取归档。
export async function canAttributeLateClaudeInput(
	workspaceId: string,
	entry: QueuedTaskPromptDeliveryEntry,
	acceptedAtMs: number,
): Promise<boolean> {
	const link = injectionReference(entry);
	const budget = MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS;
	const hot = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId)).entriesByTaskId[entry.taskId] ?? [];
	const competes = (other: QueuedTaskPromptDeliveryEntry) => {
		if (other.queueEntryId === entry.queueEntryId || !other.deliveryAttemptCount) return false;
		const target = other.managedDelivery?.targetNativeSessionId;
		const incarnation =
			other.managedDelivery?.targetRuntimeSessionIncarnationId ?? other.claimedForSessionIncarnationId;
		const expected = entry.managedDelivery;
		if (target && expected?.targetNativeSessionId && target !== expected.targetNativeSessionId) return false;
		if (
			incarnation &&
			expected?.targetRuntimeSessionIncarnationId &&
			incarnation !== expected.targetRuntimeSessionIncarnationId
		)
			return false;
		return (
			(other.lastAttemptedAt ?? other.enqueuedAt) <= acceptedAtMs &&
			(other.settledAt === null || other.settledAt + budget >= acceptedAtMs) &&
			areSubmittedPromptTextsEqualForReceiptConfirmation(other.text, entry.text, { agentId: "claude" })
		);
	};
	if (hot.some(competes)) return false;
	const history = await readQueuedTaskPromptDeliveryHistoryPage({ workspaceId, taskId: entry.taskId, limit: 256 });
	if (
		history.records.some(({ entry: archived }) => competes(archived)) ||
		(history.nextCursor && history.nextCursor.beforeSettledAt + budget >= acceptedAtMs)
	)
		return false;
	const records = await readTaskMessageInjectionLedger(
		getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceId)),
	);
	const digest = createHash("sha256").update(entry.text).digest("hex");
	if (link) {
		const record = findTaskMessageInjectionRecord(records, link.taskId, link.idempotencyKey);
		// inbox 收件必须有 peer 身份，真人同文永远不能代领。
		if (!record || record.claude_inbox_delivery || record.prompt_sha256 !== digest) return false;
	}
	return !records.some(
		(other) =>
			other.task_id === (link?.taskId ?? entry.workspaceTaskId ?? entry.taskId) &&
			(other.attempt_id == null || other.attempt_id === entry.taskId) &&
			other.idempotency_key !== link?.idempotencyKey &&
			other.prompt_sha256 === digest &&
			Date.parse(other.created_at) <= acceptedAtMs &&
			(other.terminal_delivery_status === "accepted_pending_submit_confirmation" ||
				Date.parse(other.terminal_delivery_status_updated_at) + budget >= acceptedAtMs),
	);
}

// 暂扣后用户放行时，原生 peer 可能晚于实时确认窗口。只接受同代、原发送者的带标识记录。
export async function reconcileLateClaudeInboxDeliveries(
	workspaceId: string,
	snapshot: WorkspaceQueuedTaskPromptDeliverySnapshot,
	getSummary: (taskId: string) => RuntimeTaskSessionSummary | null,
	now: number,
) {
	const candidates = Object.values(snapshot.entriesByTaskId)
		.flat()
		.filter(
			(entry) =>
				!isRetiredRvfAutomaticQueuedDelivery(entry) &&
				entry.deliveryState === "settled_failed" &&
				injectionReference(entry) &&
				now - (entry.lastAttemptedAt ?? entry.enqueuedAt) <=
					MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS &&
				getSummary(entry.taskId)?.agentId === "claude",
		);
	if (!candidates.length) return snapshot;
	const path = getTaskMessageInjectionLedgerPath(getWorkspaceDirectoryPath(workspaceId));
	const ledger = await readTaskMessageInjectionLedger(path);
	let changed = false;
	for (const entry of candidates) {
		const ref = injectionReference(entry);
		if (!ref) continue;
		const record = findTaskMessageInjectionRecord(ledger, ref.taskId, ref.idempotencyKey);
		const peer = record?.claude_inbox_delivery;
		const summary = getSummary(entry.taskId);
		const identity = summary?.agentNativeConversationSessionIdentity;
		if (
			!record ||
			!peer ||
			record.attempt_id !== entry.taskId ||
			!isTaskMessageInjectionRecordLateConfirmable(record) ||
			!identity?.transcriptPath ||
			identity.sourceAgentId !== "claude" ||
			identity.nativeSessionId !== peer.nativeSessionId ||
			summary?.runtimeSessionIncarnationId !== peer.runtimeSessionIncarnationId ||
			createHash("sha256").update(entry.text).digest("hex") !== record.prompt_sha256
		)
			continue;
		const accepted = peer.nativeEventId
			? peer
			: await readLateClaudeInboxAcceptance({ ...peer, path: identity.transcriptPath, text: entry.text }).catch(
					() => null,
				);
		const latest = getSummary(entry.taskId);
		if (
			!accepted?.nativeEventId ||
			latest?.runtimeSessionIncarnationId !== peer.runtimeSessionIncarnationId ||
			latest.agentNativeConversationSessionIdentity?.nativeSessionId !== peer.nativeSessionId ||
			latest.agentNativeConversationSessionIdentity.transcriptPath !== identity.transcriptPath
		)
			continue;
		if (!peer.nativeEventId) {
			const saved = await withTaskMessageInjectionLedgerLock(path, async (records) => {
				const current = findTaskMessageInjectionRecord(records, ref.taskId, ref.idempotencyKey);
				if (
					!current ||
					current.claude_inbox_delivery?.messageId !== peer.messageId ||
					!isTaskMessageInjectionRecordLateConfirmable(current)
				)
					return { result: false };
				return {
					records: records.map((r) =>
						r === current ? { ...r, claude_inbox_delivery: { ...peer, ...accepted } } : r,
					),
					result: true,
				};
			});
			if (!saved) continue;
		}
		if (
			await settleManagedTaskPromptDelivery({
				workspaceId,
				taskId: entry.taskId,
				deliveryId: entry.queueEntryId,
				expectedRegisteredEntry: entry,
				receipt: {
					status: accepted.queuedBehindTurn
						? "delivered_queued_behind_active_agent_turn"
						: "delivered_and_submit_confirmed",
					reason: null,
				},
			})
		)
			changed = true;
	}
	return changed ? readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId) : snapshot;
}

// 历史基线只供补证。要求原生身份、代际和接受事件双向唯一，不能将一次接受分给两条同文投递。
export async function confirmManagedDeliveriesFromCompleteClaudeBaseline(input: {
	workspaceId: string;
	conversationSessionId: string;
	runtimeSessionIncarnationId: string;
	nativeSessionId: string;
	events: readonly NativeAgentConversationTranscriptActivityObservation[];
	mayAttribute: (eventId: string) => boolean;
	remember: (eventId: string) => void;
}) {
	const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(input.workspaceId);
	const entries = snapshot.entriesByTaskId[input.conversationSessionId] ?? [];
	if (!entries.some((e) => e.deliveryState === "settled_failed")) return;
	const candidates = new Map<string, NativeAgentConversationTranscriptActivityObservation | null>();
	for (const event of input.events) {
		if (
			event.activityKind !== "accepted_user_input" ||
			!event.submittedPromptText ||
			event.nativeSessionId !== input.nativeSessionId
		)
			continue;
		const entry = selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance(
			entries,
			{
				...input,
				acceptedAtMs: event.observedAtMs,
				submittedPromptText: event.submittedPromptText,
				agentId: "claude",
			},
			MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS,
		);
		if (
			!entry ||
			entry.managedDelivery?.targetRuntimeSessionIncarnationId !== input.runtimeSessionIncarnationId ||
			entry.managedDelivery?.targetNativeSessionId !== input.nativeSessionId
		)
			continue;
		candidates.set(entry.queueEntryId, candidates.has(entry.queueEntryId) ? null : event);
	}
	for (const [id, event] of candidates) {
		const eventId = event?.eventId;
		if (!eventId || !event?.submittedPromptText || !input.mayAttribute(eventId)) continue;
		const result = await confirmUnconfirmedManagedPromptDeliveryFromLateNativeAcceptance({
			...input,
			acceptedAtMs: event.observedAtMs,
			submittedPromptText: event.submittedPromptText,
			acceptedNativeAgentTurnIsInProgress: event.acceptedNativeAgentTurnIsInProgress,
			agentId: "claude",
			expectedDeliveryId: id,
			mayAttribute: () => input.mayAttribute(eventId),
		});
		if (result) input.remember(eventId);
	}
}

export async function confirmUnconfirmedManagedPromptDeliveryFromLateNativeAcceptance(
	input: LateNativeAcceptanceOfManagedPromptDelivery & {
		workspaceId: string;
		conversationSessionId: string;
		acceptedNativeAgentTurnIsInProgress?: boolean;
		expectedDeliveryId?: string;
		mayAttribute?: () => boolean;
	},
): Promise<QueuedTaskPromptDeliveryEntry | null> {
	const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(input.workspaceId);
	const entry = selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance(
		snapshot.entriesByTaskId[input.conversationSessionId] ?? [],
		input,
		MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS,
	);
	if (!entry || (input.expectedDeliveryId && input.expectedDeliveryId !== entry.queueEntryId)) return null;
	if (input.agentId === "claude" && !(await canAttributeLateClaudeInput(input.workspaceId, entry, input.acceptedAtMs)))
		return null;
	if (input.mayAttribute && !input.mayAttribute()) return null;
	const changed = await settleManagedTaskPromptDelivery({
		workspaceId: input.workspaceId,
		taskId: input.conversationSessionId,
		deliveryId: entry.queueEntryId,
		acceptedAtEpochMs: input.acceptedAtMs,
		receipt: {
			status:
				input.acceptedNativeAgentTurnIsInProgress === true
					? "delivered_queued_behind_active_agent_turn"
					: "delivered_and_submit_confirmed",
			reason: null,
		},
		// 读取与落定之间条目被重排或替换时不改判，避免把证据记到另一条投递上。
		expectedRegisteredEntry: entry,
	});
	// 只有确实改判了才算认领这条原生输入；读取与落定之间被别处改动时什么都没发生。
	return changed ? entry : null;
}
