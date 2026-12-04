import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedTaskPromptDeliveryEntry } from "../../../src/core/api-contract";
import { selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance } from "../../../src/core/late-native-acceptance-of-unconfirmed-managed-prompt-delivery";
import {
	buildQueuedProgrammaticInjectionQueueEntryId,
	collectInjectionLedgerUpdatesForQueueSnapshotTransition,
} from "../../../src/core/queued-programmatic-injection-ledger-receipt-mirroring";
import {
	createPendingTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
	recordTaskMessageLateConfirmedTerminalDeliveryOutcome,
	recordTaskMessageTerminalDeliveryOutcome,
	withTaskMessageInjectionLedgerLock,
} from "../../../src/core/task-message-injection-ledger";
import { confirmUnconfirmedManagedPromptDeliveryFromLateNativeAcceptance } from "../../../src/server/late-native-acceptance-confirmation-of-unconfirmed-managed-prompt-deliveries";
import {
	beginManagedTaskPromptDelivery,
	settleManagedTaskPromptDelivery,
} from "../../../src/state/managed-task-prompt-delivery-coordinator";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../../../src/state/queued-task-prompt-delivery-store";

const isolatedRuntimeHome = vi.hoisted(() => ({ path: "" }));
vi.mock("../../../src/state/workspace-state", () => ({
	getRuntimeHomePath: () => isolatedRuntimeHome.path,
	getWorkspaceDirectoryPath: (workspaceId: string) => join(isolatedRuntimeHome.path, "workspaces", workspaceId),
	getWorkspacesRootPath: () => join(isolatedRuntimeHome.path, "workspaces"),
}));

beforeEach(async () => {
	isolatedRuntimeHome.path = await mkdtemp(join(tmpdir(), "late-native-acceptance-test-"));
});
afterEach(async () => {
	await rm(isolatedRuntimeHome.path, { recursive: true, force: true });
});

const ATTEMPTED_AT = 1_795_000_000_000;
const BUDGET_MS = 5 * 60_000;
const ACCEPTANCE = {
	runtimeSessionIncarnationId: "incarnation-1",
	nativeSessionId: "native-1",
	acceptedAtMs: ATTEMPTED_AT + 1_100,
	submittedPromptText: "已送达却记为失败的正文",
};

function unconfirmedEntry(overrides: Partial<QueuedTaskPromptDeliveryEntry> = {}): QueuedTaskPromptDeliveryEntry {
	return {
		queueEntryId: "entry-1",
		taskId: "session-1",
		text: "已送达却记为失败的正文\n",
		deliverTogetherWithNextQueuedEntry: false,
		sourcePromptLibraryEntryId: null,
		sourcePromptLibraryEntryTextSha256: null,
		deliveryState: "settled_failed",
		deliveryAttemptCount: 1,
		lastAttemptedAt: ATTEMPTED_AT,
		settledAt: ATTEMPTED_AT + 15_000,
		dispatchIdempotencyKey: "dispatch-1",
		claimedForSessionIncarnationId: "incarnation-1",
		claimedAtTurnSequence: null,
		enqueuedAt: ATTEMPTED_AT - 60_000,
		expiresAt: ATTEMPTED_AT + 86_400_000,
		lastDeliveryFailureNote: "未确认",
		survivedRuntimeRestartAtEpochMs: null,
		humanReconfirmedAfterRuntimeRestartAtEpochMs: null,
		managedDelivery: {
			messageType: "programmatic_injection",
			deliveryStrategy: "after_agent_turn",
			sourceLabel: null,
			imageAttachmentCount: 0,
			terminalDeliveryReceipt: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
			targetRuntimeSessionIncarnationId: "incarnation-1",
			targetNativeSessionId: "native-1",
		},
		...overrides,
	} as QueuedTaskPromptDeliveryEntry;
}

describe("迟到改判的判据", () => {
	it("正文相同、时间在观察期内、同代同会话的唯一条目被选中", () => {
		const entry = unconfirmedEntry();
		expect(selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance([entry], ACCEPTANCE, BUDGET_MS)).toBe(
			entry,
		);
	});

	it.each([
		[
			"确定没送达的失败",
			{ terminalDeliveryReceipt: { status: "delivery_failed", reason: "cancelled_before_delivery" } },
		],
		["带图投递", { imageAttachmentCount: 1 }],
		["另一代会话", { targetRuntimeSessionIncarnationId: "incarnation-0" }],
		["另一原生会话", { targetNativeSessionId: "native-0" }],
	] as const)("%s不改判", (_label, managedOverrides) => {
		const base = unconfirmedEntry();
		const entry = unconfirmedEntry({
			managedDelivery: {
				...base.managedDelivery,
				...managedOverrides,
			} as QueuedTaskPromptDeliveryEntry["managedDelivery"],
		});
		expect(selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance([entry], ACCEPTANCE, BUDGET_MS)).toBe(
			null,
		);
	});

	it("早于最后一次尝试、超出观察期、正文不同时都不改判", () => {
		const entry = unconfirmedEntry();
		for (const acceptance of [
			{ ...ACCEPTANCE, acceptedAtMs: ATTEMPTED_AT - 1 },
			{ ...ACCEPTANCE, acceptedAtMs: ATTEMPTED_AT + BUDGET_MS + 1 },
			{ ...ACCEPTANCE, submittedPromptText: "已送达却记为失败的正文，另加一句" },
		])
			expect(
				selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance([entry], acceptance, BUDGET_MS),
			).toBe(null);
	});

	it("两条同样可能对应时保持未知", () => {
		expect(
			selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance(
				[unconfirmedEntry(), unconfirmedEntry({ queueEntryId: "entry-2" })],
				ACCEPTANCE,
				BUDGET_MS,
			),
		).toBe(null);
	});
});

describe("迟到改判写入 Queue 与注入账本", () => {
	it("Queue 条目改判送达并保留原失败回执", async () => {
		const { handle } = await beginManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: "session-1",
			text: "迟到确认的正文",
			origin: { messageType: "human_message" },
			summary: {
				runtimeSessionIncarnationId: "incarnation-1",
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "claude",
					nativeSessionId: "native-1",
					transcriptPath: null,
					observedAt: 1,
				},
			} as never,
		});
		await settleManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: "session-1",
			deliveryId: handle.deliveryId,
			receipt: { status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
		});
		const confirmed = await confirmUnconfirmedManagedPromptDeliveryFromLateNativeAcceptance({
			workspaceId: "workspace",
			conversationSessionId: "session-1",
			runtimeSessionIncarnationId: "incarnation-1",
			nativeSessionId: "native-1",
			acceptedAtMs: Date.now(),
			submittedPromptText: "迟到确认的正文",
		});
		expect(confirmed?.queueEntryId).toBe(handle.deliveryId);
		const [entry] =
			(await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace")).entriesByTaskId["session-1"] ?? [];
		expect(entry?.deliveryState).toBe("settled_delivered");
		expect(entry?.managedDelivery?.terminalDeliveryReceipt?.status).toBe("delivered_and_submit_confirmed");
		expect(entry?.managedDelivery?.previousUnconfirmedTerminalDeliveryReceipt?.reason).toBe(
			"submit_confirmation_budget_exhausted",
		);
		expect(entry?.managedDelivery?.recoveredTerminalReceiptAtEpochMs).toEqual(expect.any(Number));
	});

	it("账本只把可能已送达的失败改判为送达，保留原失败且幂等", async () => {
		const ledgerPath = getTaskMessageInjectionLedgerPath(join(isolatedRuntimeHome.path, "workspaces", "workspace"));
		const records = ["late-key", "cancelled-key"].map((idempotencyKey) =>
			createPendingTaskMessageInjectionRecord({
				taskId: "board-task",
				attemptId: "session-1",
				source: "test",
				idempotencyKey,
				promptSha256: "sha",
				nowIso: new Date(ATTEMPTED_AT).toISOString(),
			}),
		);
		await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records, result: null }));
		for (const [idempotencyKey, failureReason] of [
			["late-key", "submit_confirmation_budget_exhausted"],
			["cancelled-key", "cancelled_before_delivery"],
		] as const)
			await recordTaskMessageTerminalDeliveryOutcome({
				ledgerPath,
				taskId: "board-task",
				idempotencyKey,
				status: "delivery_failed",
				failureReason,
				failureDetail: "未确认",
				nowIso: new Date(ATTEMPTED_AT + 15_000).toISOString(),
			});
		const late = (idempotencyKey: string) =>
			recordTaskMessageLateConfirmedTerminalDeliveryOutcome({
				ledgerPath,
				taskId: "board-task",
				idempotencyKey,
				status: "delivered_and_submit_confirmed",
				confirmedAtIso: new Date(ATTEMPTED_AT + 20_000).toISOString(),
				nowIso: new Date(ATTEMPTED_AT + 21_000).toISOString(),
			});
		expect((await late("late-key")).outcome).toBe("late_confirmed");
		expect((await late("late-key")).outcome).toBe("not_late_confirmable");
		expect((await late("cancelled-key")).outcome).toBe("not_late_confirmable");
		const persisted = await readTaskMessageInjectionLedger(ledgerPath);
		const lateRecord = persisted.find((record) => record.idempotency_key === "late-key");
		expect(lateRecord).toMatchObject({
			terminal_delivery_status: "delivered_and_submit_confirmed",
			submission_may_have_started: true,
			late_delivery_confirmation: {
				previous_terminal_delivery_status: "delivery_failed",
				previous_terminal_delivery_failure_reason: "submit_confirmation_budget_exhausted",
				previous_terminal_delivery_failure_detail: "未确认",
			},
		});
		expect(lateRecord?.terminal_delivery_failure_reason).toBeUndefined();
		expect(persisted.find((record) => record.idempotency_key === "cancelled-key")?.terminal_delivery_status).toBe(
			"delivery_failed",
		);
	});

	it("即时 task message（只有 injectionLedgerReference）的迟到改判同样产生账本改判更新", () => {
		const failed = unconfirmedEntry({
			queueEntryId: "immediate-1",
			managedDelivery: {
				...(unconfirmedEntry().managedDelivery as NonNullable<QueuedTaskPromptDeliveryEntry["managedDelivery"]>),
				deliveryStrategy: "immediate",
				injectionLedgerReference: { taskId: "board-task", idempotencyKey: "immediate-key" },
			},
		});
		const delivered: QueuedTaskPromptDeliveryEntry = {
			...failed,
			deliveryState: "settled_delivered",
			managedDelivery: {
				...(failed.managedDelivery as NonNullable<QueuedTaskPromptDeliveryEntry["managedDelivery"]>),
				terminalDeliveryReceipt: { status: "delivered_and_submit_confirmed", reason: null },
				recoveredTerminalReceiptAtEpochMs: ATTEMPTED_AT + 20_000,
			},
		};
		const snapshot = (entry: QueuedTaskPromptDeliveryEntry) => ({ entriesByTaskId: { [entry.taskId]: [entry] } });
		expect(collectInjectionLedgerUpdatesForQueueSnapshotTransition(snapshot(failed), snapshot(delivered), 0)).toEqual(
			[
				{
					kind: "record_late_confirmed_terminal_delivery_outcome",
					taskId: "board-task",
					injectionLedgerIdempotencyKey: "immediate-key",
					receipt: { status: "delivered_and_submit_confirmed", reason: null },
					confirmedAtEpochMs: ATTEMPTED_AT + 20_000,
				},
			],
		);
	});

	it("队列迟到改判产生账本改判更新，其他落定后的变化不产生", () => {
		const key = "late-ledger-key";
		const failed = unconfirmedEntry({
			queueEntryId: buildQueuedProgrammaticInjectionQueueEntryId(key),
			programmaticInjectionLedgerReceiptLink: {
				injectionLedgerIdempotencyKey: key,
				injectionSource: "kanban_task_message",
				settledTerminalDeliveryReceipt: {
					status: "delivery_failed",
					reason: "submit_confirmation_budget_exhausted",
				},
			},
		});
		const delivered: QueuedTaskPromptDeliveryEntry = {
			...failed,
			deliveryState: "settled_delivered",
			programmaticInjectionLedgerReceiptLink: {
				injectionLedgerIdempotencyKey: key,
				injectionSource: "kanban_task_message",
				settledTerminalDeliveryReceipt: { status: "delivered_and_submit_confirmed", reason: null },
			},
			managedDelivery: {
				...(failed.managedDelivery as NonNullable<QueuedTaskPromptDeliveryEntry["managedDelivery"]>),
				terminalDeliveryReceipt: { status: "delivered_and_submit_confirmed", reason: null },
				recoveredTerminalReceiptAtEpochMs: ATTEMPTED_AT + 20_000,
			},
		};
		const snapshot = (entry: QueuedTaskPromptDeliveryEntry) => ({ entriesByTaskId: { [entry.taskId]: [entry] } });
		expect(collectInjectionLedgerUpdatesForQueueSnapshotTransition(snapshot(failed), snapshot(delivered), 0)).toEqual(
			[
				{
					kind: "record_late_confirmed_terminal_delivery_outcome",
					taskId: "session-1",
					injectionLedgerIdempotencyKey: key,
					receipt: { status: "delivered_and_submit_confirmed", reason: null },
					confirmedAtEpochMs: ATTEMPTED_AT + 20_000,
				},
			],
		);
		expect(
			collectInjectionLedgerUpdatesForQueueSnapshotTransition(snapshot(delivered), snapshot(delivered), 0),
		).toEqual([]);
	});
});
