import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueuedTaskPromptDeliveryEntry, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { createCodexNativePromptDeliveryJournal } from "../../../src/core/codex-native-prompt-delivery-journal";
import { selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance } from "../../../src/core/late-native-acceptance-of-unconfirmed-managed-prompt-delivery";
import {
	buildQueuedProgrammaticInjectionQueueEntryId,
	collectInjectionLedgerUpdatesForQueueSnapshotTransition,
} from "../../../src/core/queued-programmatic-injection-ledger-receipt-mirroring";
import type { TaskCommandExecutionRecord } from "../../../src/core/task-command-execution-contract";
import * as injectionLedger from "../../../src/core/task-message-injection-ledger";
import {
	createPendingTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	readTaskMessageInjectionLedger,
	recordTaskMessageLateConfirmedTerminalDeliveryOutcome,
	recordTaskMessageTerminalDeliveryOutcome,
	withTaskMessageInjectionLedgerLock,
} from "../../../src/core/task-message-injection-ledger";
import {
	confirmManagedDeliveriesFromCompleteClaudeBaseline,
	confirmUnconfirmedManagedPromptDeliveryFromLateNativeAcceptance,
	reconcileLateClaudeInboxDeliveries,
} from "../../../src/server/late-native-acceptance-confirmation-of-unconfirmed-managed-prompt-deliveries";
import { reconcileOwnedCommandResultPromptDelivery } from "../../../src/server/owned-command-result-prompt-delivery";
import {
	beginManagedTaskPromptDelivery,
	settleManagedTaskPromptDelivery,
} from "../../../src/state/managed-task-prompt-delivery-coordinator";
import { findQueuedTaskPromptDeliveryHistoryRecord } from "../../../src/state/queued-task-prompt-delivery-history-archive";
import {
	mutateWorkspaceQueuedTaskPromptDeliveries,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../../../src/state/queued-task-prompt-delivery-store";
import { buildClaudePeerMessage } from "../../../src/terminal/claude-inbox-delivery";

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
	it.each(["one", "two", "attributed", "peer", "delivered", "archived_human"] as const)(
		"Claude 完整基线只认未归属的唯一消息 %s",
		async (scenario) => {
			const workspaceId = "workspace",
				taskId = "session-1",
				text = "后台消息",
				idempotencyKey = "late-proof";
			const transcriptPath = join(isolatedRuntimeHome.path, "native-1.jsonl");
			const nativeSessionId = "native-1",
				runtimeSessionIncarnationId = "incarnation-1";
			const summary = {
				agentId: "claude",
				taskId,
				runtimeSessionIncarnationId,
				agentNativeConversationSessionIdentity: {
					nativeSessionId,
					sourceAgentId: "claude",
					transcriptPath,
					observedAt: 1,
				},
			} as RuntimeTaskSessionSummary;
			const peer = {
				messageId: "cef2a2c5-4b09-476f-8437-3ad20ee6d500",
				senderPid: 42,
				nativeSessionId,
				runtimeSessionIncarnationId,
			};
			const ledgerPath = getTaskMessageInjectionLedgerPath(
				join(isolatedRuntimeHome.path, "workspaces", workspaceId),
			);
			const record = createPendingTaskMessageInjectionRecord({
				taskId,
				attemptId: taskId,
				source: "agent",
				idempotencyKey,
				promptSha256: createHash("sha256").update(text).digest("hex"),
				nowIso: new Date().toISOString(),
			});
			if (scenario === "peer") record.claude_inbox_delivery = peer;
			await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records: [record], result: null }));
			const { handle } = await beginManagedTaskPromptDelivery({
				workspaceId,
				taskId,
				text,
				origin: { messageType: "programmatic_injection" },
				idempotencyKey,
				summary,
			});
			await handle.settle({ status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" });
			await recordTaskMessageTerminalDeliveryOutcome({
				ledgerPath,
				taskId,
				idempotencyKey,
				status: "delivery_failed",
				failureReason: "submit_confirmation_budget_exhausted",
				nowIso: new Date().toISOString(),
			});
			if (scenario === "delivered" || scenario === "archived_human") {
				const other = await beginManagedTaskPromptDelivery({
					workspaceId,
					taskId,
					text: `${text}\n`,
					origin: { messageType: "human_message" },
					summary,
				});
				await other.handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
				if (scenario === "archived_human")
					await mutateWorkspaceQueuedTaskPromptDeliveries(workspaceId, {
						kind: "dismiss_settled_queued_prompt_delivery",
						taskId,
						queueEntryId: other.entry.queueEntryId,
					});
			}
			const event = {
				eventId: "evt",
				activityKind: "accepted_user_input" as const,
				evidenceKind: "native_user_prompt_acceptance" as const,
				observedAtMs: Date.now(),
				nativeSessionId,
				submittedPromptText: text,
			};
			const remember = vi.fn();
			await confirmManagedDeliveriesFromCompleteClaudeBaseline({
				workspaceId,
				conversationSessionId: taskId,
				runtimeSessionIncarnationId,
				nativeSessionId,
				events: scenario === "two" ? [event, { ...event, eventId: "second" }] : [event],
				mayAttribute: () => scenario !== "attributed",
				remember,
			});
			expect(remember).toHaveBeenCalledTimes(scenario === "one" ? 1 : 0);
			if (scenario === "peer") {
				await writeFile(
					transcriptPath,
					`${JSON.stringify({
						type: "attachment",
						uuid: "peer-event",
						sessionId: nativeSessionId,
						attachment: {
							type: "queued_command",
							origin: { kind: "peer", verifiedPeerPid: 42 },
							isMeta: true,
							commandMode: "prompt",
							prompt: buildClaudePeerMessage(peer.messageId, text),
						},
					})}\n`,
				);
				await reconcileLateClaudeInboxDeliveries(
					workspaceId,
					await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId),
					() => summary,
					Date.now(),
				);
			}
			const [stored] = await readTaskMessageInjectionLedger(ledgerPath);
			expect(stored?.terminal_delivery_status).toBe(
				scenario === "peer"
					? "delivered_queued_behind_active_agent_turn"
					: scenario === "one"
						? "delivered_and_submit_confirmed"
						: "delivery_failed",
			);
		},
	);
	const recoveryScenarios = [
		"hot",
		"archived",
		"ambiguous",
		"other_session",
		"other_incarnation",
		"late",
		"revoked",
		"attributed",
		"legacy",
		"later_same_window",
		"human",
		"human_after_restart",
	] as const;
	it.each(recoveryScenarios)("Claude 所属结果历史补证 %s", async (scenario) => {
		const workspaceId = "workspace",
			taskId = "board-task",
			sessionId = "session-1",
			resultId = "command-execution-result-a";
		const transcriptPath = join(isolatedRuntimeHome.path, "native-1.jsonl");
		const summary = {
			taskId: sessionId,
			agentId: "claude",
			runtimeSessionIncarnationId: "incarnation-1",
			agentNativeConversationSessionIdentity: {
				nativeSessionId: "native-1",
				sourceAgentId: "claude",
				transcriptPath,
				observedAt: 1,
			},
		} as RuntimeTaskSessionSummary;
		const text = "仅此执行的结果",
			textSha256 = createHash("sha256").update(text).digest("hex");
		const ledgerPath = getTaskMessageInjectionLedgerPath(join(isolatedRuntimeHome.path, "workspaces", workspaceId));
		const record = createPendingTaskMessageInjectionRecord({
			taskId,
			attemptId: sessionId,
			source: "owned_command_execution_result",
			idempotencyKey: resultId,
			promptSha256: textSha256,
			nowIso: new Date().toISOString(),
		});
		await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records: [record], result: null }));
		const { handle } = await beginManagedTaskPromptDelivery({
			workspaceId,
			taskId: sessionId,
			workspaceTaskId: taskId,
			injectionLedgerTaskId: taskId,
			deliveryRequestId: resultId,
			idempotencyKey: resultId,
			text,
			origin: { messageType: "programmatic_injection" },
			summary,
		});
		await handle.settle({ status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" });
		await recordTaskMessageTerminalDeliveryOutcome({
			ledgerPath,
			taskId,
			idempotencyKey: resultId,
			status: "delivery_failed",
			failureReason: "submit_confirmation_budget_exhausted",
			nowIso: new Date().toISOString(),
		});
		if (scenario === "archived")
			await mutateWorkspaceQueuedTaskPromptDeliveries(workspaceId, {
				kind: "dismiss_settled_queued_prompt_delivery",
				taskId: sessionId,
				queueEntryId: resultId,
			});
		if (scenario === "legacy" || scenario === "later_same_window") {
			const created = scenario === "legacy" ? record.created_at : new Date(Date.now() + 2_000).toISOString();
			await withTaskMessageInjectionLedgerLock(ledgerPath, async (records) => ({
				records: [...records, { ...record, idempotency_key: "legacy", attempt_id: undefined, created_at: created }],
				result: null,
			}));
		}
		if (scenario === "human" || scenario === "human_after_restart") {
			const other = await beginManagedTaskPromptDelivery({
				workspaceId,
				taskId: sessionId,
				workspaceTaskId: taskId,
				text: ` ${text}\n`,
				origin: { messageType: "human_message" },
				summary: scenario === "human" ? summary : { ...summary, runtimeSessionIncarnationId: "incarnation-2" },
			});
			await other.handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
		}
		const raw = {
			type: "attachment",
			uuid: "accepted",
			sessionId: scenario === "other_session" ? "another" : "native-1",
			timestamp: new Date(Date.now() + (scenario === "late" ? BUDGET_MS + 1000 : 1000)).toISOString(),
			attachment: {
				type: "queued_command",
				origin: { kind: "human" },
				humanTurn: true,
				commandMode: "prompt",
				prompt: text,
			},
		};
		await writeFile(
			transcriptPath,
			`${[raw, ...(scenario === "ambiguous" ? [{ ...raw, uuid: "other" }] : [])]
				.map((x) => JSON.stringify(x))
				.join("\n")}\n`,
		);
		if (scenario === "other_incarnation") summary.runtimeSessionIncarnationId = "new-incarnation";
		const execution = {
			taskId,
			workspaceId,
			originatingNativeSessionId: "native-1",
			originatingConversationSessionId: sessionId,
			revokedAtEpochMs: scenario === "revoked" ? Date.now() : null,
			resultDelivery: { text, textSha256, resultId, state: "submission_unknown" },
		} as TaskCommandExecutionRecord;
		const expected = scenario === "hot" || scenario === "archived";
		const attribution = { mayAttribute: () => scenario !== "attributed", remember: vi.fn() };
		if (scenario === "archived") {
			const write = vi.spyOn(injectionLedger, "recordTaskMessageLateConfirmedTerminalDeliveryOutcome");
			try {
				write.mockRejectedValueOnce(new Error("账本暂不可写"));
				expect(await reconcileOwnedCommandResultPromptDelivery(execution, () => summary, attribution)).toBe(
					"unknown",
				);
				expect((await readTaskMessageInjectionLedger(ledgerPath))[0]?.terminal_delivery_status).toBe(
					"delivery_failed",
				);
			} finally {
				write.mockRestore();
			}
		}
		for (let i = 0; i < 2; i++) {
			expect(await reconcileOwnedCommandResultPromptDelivery(execution, () => summary, attribution)).toBe(
				expected ? "native_accepted" : "unknown",
			);
			// 模拟 Queue 已追加更正而镜像前退出。重入须凭已保存的接受时间补齐账本。
			if (expected && i === 0) {
				await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({
					records: [
						{
							...record,
							terminal_delivery_status: "delivery_failed",
							terminal_delivery_failure_reason: "submit_confirmation_budget_exhausted",
						},
					],
					result: null,
				}));
			}
		}
		expect(attribution.remember).toHaveBeenCalledTimes(expected ? 1 : 0);
		const hot = (await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId)).entriesByTaskId[sessionId]?.find(
			(candidate) => candidate.queueEntryId === resultId,
		);
		if (scenario === "archived") expect(hot).toBeUndefined();
		const entry = hot ?? (await findQueuedTaskPromptDeliveryHistoryRecord(workspaceId, sessionId, resultId))?.entry;
		expect(entry?.deliveryState).toBe(expected ? "settled_delivered" : "settled_failed");
		const [result] = await readTaskMessageInjectionLedger(ledgerPath);
		expect(result?.terminal_delivery_status).toBe(
			expected ? "delivered_queued_behind_active_agent_turn" : "delivery_failed",
		);
		expect(Boolean(result?.late_delivery_confirmation)).toBe(expected);
		if (expected) {
			expect(entry?.managedDelivery?.recoveredTerminalReceiptAtEpochMs).toBe(Date.parse(raw.timestamp));
			expect(result?.late_delivery_confirmation?.confirmed_at).toBe(raw.timestamp);
		}
	});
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
	it.each(["hot", "archived", "tool", "invoked", "revoked"] as const)(
		"Codex 所属结果退回 PTY 后，重入只为本次终端写入补齐迟到回执（%s）",
		async (scenario) => {
			const workspaceId = "workspace",
				taskId = "board-task",
				sessionId = "session-1",
				nativeSessionId = "thread",
				resultId = "command-execution-result-pty",
				text = "隔离终端结果",
				textSha256 = createHash("sha256").update(text).digest("hex");
			const summary = {
				taskId: sessionId,
				agentId: "codex",
				runtimeSessionIncarnationId: "incarnation-1",
				agentNativeConversationSessionIdentity: {
					nativeSessionId,
					sourceAgentId: "codex",
					transcriptPath: null,
					observedAt: 1,
				},
			} as RuntimeTaskSessionSummary;
			const execution = {
				taskId,
				workspaceId,
				originatingNativeSessionId: nativeSessionId,
				originatingConversationSessionId: sessionId,
				revokedAtEpochMs: scenario === "revoked" ? Date.now() : null,
				worktreeIdentity: { realPath: "/isolated-repo" },
				resultDelivery: { text, textSha256, resultId, state: "submission_unknown" },
			} as TaskCommandExecutionRecord;
			const ledgerPath = getTaskMessageInjectionLedgerPath(
				join(isolatedRuntimeHome.path, "workspaces", workspaceId),
			);
			const record = createPendingTaskMessageInjectionRecord({
				taskId,
				attemptId: sessionId,
				source: "owned_command_execution_result",
				idempotencyKey: resultId,
				promptSha256: textSha256,
				nowIso: new Date().toISOString(),
			});
			await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records: [record], result: null }));
			const { handle } = await beginManagedTaskPromptDelivery({
				workspaceId,
				taskId: sessionId,
				workspaceTaskId: taskId,
				injectionLedgerTaskId: taskId,
				deliveryRequestId: resultId,
				idempotencyKey: resultId,
				text,
				origin: { messageType: "programmatic_injection" },
				summary,
			});
			const journal = createCodexNativePromptDeliveryJournal({
				ledgerPath,
				ledgerTaskId: taskId,
				idempotencyKey: resultId,
			});
			await journal.prepare({
				workspaceId,
				conversationSessionId: sessionId,
				nativeSessionId,
				workingDirectoryPath: execution.worktreeIdentity.realPath,
				clientUserMessageId: "client",
				text,
			});
			if (scenario === "tool") await journal.recordRequestIntent(null, "kanban_client");
			else if (scenario === "invoked") {
				await journal.recordRequestIntent(null);
				await journal.recordRequestInvoked();
			} else await journal.recordTerminalPtyWriteIntent();
			await handle.settle({ status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" });
			await recordTaskMessageTerminalDeliveryOutcome({
				ledgerPath,
				taskId,
				idempotencyKey: resultId,
				status: "delivery_failed",
				failureReason: "submit_confirmation_budget_exhausted",
				nowIso: new Date().toISOString(),
			});
			const records = await readTaskMessageInjectionLedger(ledgerPath);
			const acceptedAtMs = Date.now();
			expect(
				await confirmUnconfirmedManagedPromptDeliveryFromLateNativeAcceptance({
					workspaceId,
					conversationSessionId: sessionId,
					runtimeSessionIncarnationId: "incarnation-1",
					nativeSessionId,
					agentId: "codex",
					acceptedAtMs,
					submittedPromptText: text,
				}),
			).not.toBeNull();
			if (scenario === "archived")
				await mutateWorkspaceQueuedTaskPromptDeliveries(workspaceId, {
					kind: "dismiss_settled_queued_prompt_delivery",
					taskId: sessionId,
					queueEntryId: resultId,
				});
			// 模拟 Queue 已写入而镜像未写入，原生工具请求不能凭普通输入补证。
			await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records, result: null }));
			const expected = scenario === "hot" || scenario === "archived";
			expect(await reconcileOwnedCommandResultPromptDelivery(execution, () => null)).toBe(
				expected ? "native_accepted" : "unknown",
			);
			const [result] = await readTaskMessageInjectionLedger(ledgerPath);
			expect(result.terminal_delivery_status).toBe(expected ? "delivered_and_submit_confirmed" : "delivery_failed");
			expect(result.late_delivery_confirmation?.confirmed_at).toBe(
				expected ? new Date(acceptedAtMs).toISOString() : undefined,
			);
		},
	);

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
