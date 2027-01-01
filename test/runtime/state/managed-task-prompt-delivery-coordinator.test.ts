import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";
import { loadSessionProvenance } from "../../../src/agent-session-history/session-provenance";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { createCodexNativePromptDeliveryJournal } from "../../../src/core/codex-native-prompt-delivery-journal";
import { isQueuedTaskPromptDeliveryAwaitingDispatch } from "../../../src/core/queued-task-prompt-delivery-dispatch-eligibility";
import { buildRuntimeQueuedTaskPromptDeliveryProjection } from "../../../src/core/queued-task-prompt-delivery-projection";
import type { TaskCommandExecutionRecord } from "../../../src/core/task-command-execution-contract";
import {
	createPendingTaskMessageInjectionRecord,
	getTaskMessageInjectionLedgerPath,
	recordTaskMessageTerminalDeliveryOutcome,
	withTaskMessageInjectionLedgerLock,
} from "../../../src/core/task-message-injection-ledger";
import { startPerformanceWindows, takePerformanceWindow } from "../../../src/diagnostics/performance-window";
import { reconcileOwnedCommandResultPromptDelivery } from "../../../src/server/owned-command-result-prompt-delivery";
import {
	beginManagedTaskPromptDelivery,
	observeManagedTaskPromptDeliveryChanges,
	reconcileManagedTaskPromptDeliveryReceipts,
	settleManagedTaskPromptDelivery,
	settleManagedTaskPromptDeliveryWithoutBlocking,
} from "../../../src/state/managed-task-prompt-delivery-coordinator";
import * as archive from "../../../src/state/queued-task-prompt-delivery-history-archive";
import { findQueuedTaskPromptDeliveryHistoryRecord } from "../../../src/state/queued-task-prompt-delivery-history-archive";
import {
	claimNextQueuedTaskPromptDeliveryRunForDispatch,
	computeQueuedTaskPromptDeliveryTextSha256,
	isQueuedTaskPromptDeliveryQueueFullForTask,
	mutateWorkspaceQueuedTaskPromptDeliveries,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
	updateWorkspaceQueuedTaskPromptDeliveriesUnderLock,
} from "../../../src/state/queued-task-prompt-delivery-store";
import * as runtimeHeartbeat from "../../../src/state/runtime-process-instance-heartbeat-registry";
import { readSessionDeliveryRecords, sessionDeliveryRevision } from "../../../src/state/session-delivery-records";
import type { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { sendTaskChatMessageAcrossSessionTransports } from "../../../src/trpc/task-chat-message-send-across-session-transports";

const isolatedRuntimeHome = vi.hoisted(() => ({ path: "" }));
vi.mock("../../../src/state/workspace-state", () => ({
	getRuntimeHomePath: () => isolatedRuntimeHome.path,
	getWorkspaceDirectoryPath: (workspaceId: string) => join(isolatedRuntimeHome.path, "workspaces", workspaceId),
	getWorkspacesRootPath: () => join(isolatedRuntimeHome.path, "workspaces"),
}));

const summary: RuntimeTaskSessionSummary = {
	taskId: "session-1",
	agentId: "omp",
	sessionTransport: "acp_stdio_subprocess",
	workspacePath: "/isolated-repo",
	state: "running",
	turnOwner: "agent",
	liveness: "live",
	userTurnKind: null,
	pid: 1,
	startedAt: 1,
	updatedAt: 1,
	lastOutputAt: null,
	reviewReason: null,
	exitCode: null,
	lastHookAt: null,
	latestHookActivity: null,
	runtimeSessionIncarnationId: "incarnation-1",
};

beforeEach(async () => {
	isolatedRuntimeHome.path = await mkdtemp(join(tmpdir(), "managed-delivery-test-"));
});
afterEach(async () => {
	await rm(isolatedRuntimeHome.path, { recursive: true, force: true });
});

describe("所有主动投递使用统一记录", () => {
	it("归档瞬态读取失败的降级修订不可冒充健康结果，同一文件恢复后重新取证", async () => {
		const scope = {
			workspaceId: "workspace",
			taskId: "transient",
			sessionId: "transient",
			nativeSessionId: "thread",
			agentId: "omp",
		};
		const spy = vi
			.spyOn(archive, "readQueuedTaskPromptDeliveryHistoryPage")
			.mockRejectedValueOnce(new Error("test transient failure"));
		try {
			const degraded = await loadSessionProvenance(scope);
			const recovered = await loadSessionProvenance(scope);
			expect(degraded.revision).not.toBe(recovered.revision);
			expect(recovered.revision).toBe(await sessionDeliveryRevision(scope.workspaceId, scope.sessionId));
		} finally {
			spy.mockRestore();
		}
	});
	it("历史索引复用到实际尝试或新回执，等待中的输入不使既有页失效", async () => {
		const scope = {
			workspaceId: "workspace",
			taskId: "session-1",
			sessionId: "session-1",
			agentId: "omp",
			nativeSessionId: "thread",
		};
		const initial = await loadSessionProvenance(scope);
		await mutateWorkspaceQueuedTaskPromptDeliveries(scope.workspaceId, {
			kind: "enqueue_prompt_for_delivery_after_current_turn",
			taskId: scope.taskId,
			queueEntryId: "pending",
			text: "等待中的消息",
		});
		expect(await loadSessionProvenance(scope)).toBe(initial);
		const { handle } = await beginManagedTaskPromptDelivery({
			workspaceId: scope.workspaceId,
			taskId: scope.taskId,
			text: "已送达的消息",
			origin: { messageType: "human_message" },
			summary,
			provenance: {
				author: "human",
				initiator: "human",
				method: "immediate",
				purpose: "human_message",
				evidence: "verified_browser",
			},
		});
		const registered = await loadSessionProvenance(scope);
		expect(registered.revision).not.toBe(initial.revision);
		const query = { text: "已送达的消息", timestamp: Date.now(), nativeMessageId: "message" };
		expect(registered.resolve(query).author).toBe("unknown");
		await handle.settle({
			status: "delivered_and_submit_confirmed",
			reason: null,
			nativeInputAcceptance: { nativeSessionId: "thread", eventId: "message" },
		});
		const settled = await loadSessionProvenance(scope);
		expect(settled.resolve(query)).toMatchObject({
			author: "human",
			binding: "native_event",
			transport: "acp_stdio_subprocess",
		});
		expect(settled.revision).not.toBe(registered.revision);
		await mutateWorkspaceQueuedTaskPromptDeliveries(scope.workspaceId, {
			kind: "dismiss_settled_queued_prompt_delivery",
			taskId: scope.taskId,
			queueEntryId: handle.deliveryId,
		});
		const archived = await loadSessionProvenance(scope);
		expect(archived.resolve(query)).toEqual(settled.resolve(query));
		expect(await loadSessionProvenance(scope)).toBe(archived);
		expect((await loadSessionProvenance({ ...scope, nativeSessionId: "another" })).resolve(query).author).toBe(
			"unknown",
		);
	});

	it("Agent 来源在登记时固定，原文与模型可见短行各自可追溯，重试不再发送", async () => {
		const terminal = {
			getSummary: () => ({ ...summary, sessionTransport: "pty_terminal", agentId: "codex" }),
			submitTaskChatInputWhenReady: vi.fn(() => summary),
		};
		const send = () =>
			sendTaskChatMessageAcrossSessionTransports(
				{
					recordManagedTaskPromptDeliveries: true,
					getScopedTerminalManager: async () => terminal as unknown as TerminalSessionManager,
					getScopedAcpTaskSessionService: async () =>
						({ getSummary: () => null }) as unknown as AcpTaskSessionService,
					loadScopedRuntimeConfig: async () => ({}) as never,
					targetTaskCreatedAt: 125,
					provenance: {
						author: "agent",
						initiator: "agent",
						method: "immediate",
						purpose: "programmatic_injection",
						source: { taskId: "abc12", workspaceId: "ws", sessionId: "private-session" },
						evidence: "resolved_agent",
					},
				},
				{ workspaceId: "workspace", workspacePath: "/isolated-repo" },
				{ taskId: summary.taskId, source: "cli", text: "冻结正文", idempotencyKey: "key" },
			);
		const before = await sessionDeliveryRevision("workspace", summary.taskId);
		const result = await send();
		expect(result.ok).toBe(true);
		expect(result.message?.content).toBe("冻结正文");
		expect(await send()).toMatchObject({ deliveryId: result.deliveryId, message: { content: "冻结正文" } });
		expect(terminal.submitTaskChatInputWhenReady).toHaveBeenCalledExactlyOnceWith(
			summary.taskId,
			"[Agent · abc12]\n冻结正文",
			expect.objectContaining({
				codexNativeDeliveryLedgerBinding: expect.objectContaining({ contextPrefix: "[Agent · abc12]\n" }),
			}),
		);
		const registered = await sessionDeliveryRevision("workspace", summary.taskId);
		expect(registered).not.toBe(before);
		const { entries } = await readSessionDeliveryRecords("workspace", [summary.taskId]);
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({
			text: "冻结正文",
			targetTaskCreatedAt: 125,
			contextPrefix: "[Agent · abc12]\n",
			provenance: {
				author: "agent",
				source: { sessionId: "private-session" },
				transport: "pty_terminal",
			},
		});
		await settleManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: summary.taskId,
			deliveryId: entries[0].queueEntryId,
			receipt: {
				status: "delivered_and_submit_confirmed",
				reason: null,
				nativeInputAcceptance: { nativeSessionId: "thread", eventId: "event" },
			},
		});
		expect(await sessionDeliveryRevision("workspace", summary.taskId)).not.toBe(registered);
		await mutateWorkspaceQueuedTaskPromptDeliveries("workspace", {
			kind: "dismiss_settled_queued_prompt_delivery",
			taskId: summary.taskId,
			queueEntryId: entries[0].queueEntryId,
		});
		const archived = await readSessionDeliveryRecords("workspace", [summary.taskId]);
		expect(archived.entries).toHaveLength(1);
		expect(archived.entries[0]).toMatchObject({
			provenance: { author: "agent" },
			managedDelivery: {
				terminalDeliveryReceipt: {
					nativeInputAcceptance: { eventId: "event" },
				},
			},
		});
	});
	it.each(["manual", "programmatic"] as const)("Codex 出队只为已登记的程序消息绑定原生账本（%s）", async (kind) => {
		const terminal = {
			getSummary: () => ({ ...summary, agentId: "codex" }),
			submitTaskChatInputWhenReady: vi.fn(() => summary),
		};
		const onSettled = vi.fn();
		const result = await sendTaskChatMessageAcrossSessionTransports(
			{
				getScopedTerminalManager: async () => terminal as unknown as TerminalSessionManager,
				getScopedAcpTaskSessionService: async () =>
					({ getSummary: () => null }) as unknown as AcpTaskSessionService,
				loadScopedRuntimeConfig: async () => ({}) as never,
				programmaticTerminalDeliveryReceiptPersistenceOwner: "queued_task_prompt_delivery_store",
				programmaticInjectionLedgerTaskId: kind === "manual" ? undefined : "board-task",
				onProgrammaticTerminalDeliverySettled: onSettled,
			},
			{ workspaceId: "workspace", workspacePath: "/isolated-repo" },
			{
				taskId: summary.taskId,
				text: "待发送",
				idempotencyKey: "dispatch-key",
				source: kind === "manual" ? "kanban_prompt_queue" : "cli",
			},
		);
		expect(result.ok).toBe(true);
		expect(terminal.submitTaskChatInputWhenReady).toHaveBeenCalledOnce();
		const options = vi.mocked(terminal.submitTaskChatInputWhenReady).mock.calls[0];
		expect(options).toEqual([
			summary.taskId,
			"待发送",
			expect.objectContaining({ idempotencyKey: "dispatch-key", onDeliveryOutcome: expect.any(Function) }),
		]);
		if (kind === "manual") {
			expect(options.at(-1)).not.toHaveProperty("codexNativeDeliveryLedgerBinding");
		} else {
			expect(options.at(-1)).toMatchObject({
				codexNativeDeliveryLedgerBinding: { ledgerTaskId: "board-task", idempotencyKey: "dispatch-key" },
			});
		}
	});

	it("同一投递在重入时首次结算，重复确认不放大耗时样本", async () => {
		const stop = startPerformanceWindows();
		try {
			const registration = {
				workspaceId: "workspace",
				taskId: "session-1",
				text: "提交",
				origin: { messageType: "human_message" as const },
				deliveryRequestId: "retry-perf",
			};
			const first = await beginManagedTaskPromptDelivery(registration);
			const second = await beginManagedTaskPromptDelivery(registration);
			expect(second.newlyRegistered).toBe(false);
			for (const { handle } of [second, first])
				await handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
			expect(takePerformanceWindow()?.latency.deliveryConfirmed?.buckets.reduce((a, b) => a + b, 0)).toBe(1);
		} finally {
			stop();
		}
	});
	// 4c0ba：断线的浏览器可能隔很久才用同一标识重试，那时原记录已归档。
	it("真人消息的记录归档后，同一标识再来仍认出是同一条，不再登记也不再排队", async () => {
		const registration = {
			workspaceId: "workspace",
			taskId: "session-1",
			text: "只该送达一次",
			origin: { messageType: "human_message" as const },
			deliveryRequestId: "draft-message-1",
		};
		const { handle } = await beginManagedTaskPromptDelivery(registration);
		await handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
		const readHotIds = async () =>
			((await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace")).entriesByTaskId["session-1"] ?? []).map(
				(entry) => entry.queueEntryId,
			);
		await mutateWorkspaceQueuedTaskPromptDeliveries("workspace", {
			kind: "dismiss_settled_queued_prompt_delivery",
			taskId: "session-1",
			queueEntryId: "draft-message-1",
		});
		expect(await readHotIds()).toEqual([]);

		expect(await beginManagedTaskPromptDelivery(registration)).toMatchObject({
			newlyRegistered: false,
			entry: { queueEntryId: "draft-message-1", deliveryState: "settled_delivered" },
		});
		await expect(beginManagedTaskPromptDelivery({ ...registration, text: "换了内容" })).rejects.toThrow(
			"投递标识已用于其他消息",
		);
		await mutateWorkspaceQueuedTaskPromptDeliveries("workspace", {
			kind: "enqueue_prompt_for_delivery_after_current_turn",
			taskId: "session-1",
			queueEntryId: "draft-message-1",
			text: "只该送达一次",
		});
		expect(await readHotIds()).toEqual([]);
	});

	it("重启从账本补核写入前撤下，Queue 保留取消回执和原因", async () => {
		const { entry } = await beginManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: "session-1",
			text: "已被消费的后台通知",
			origin: { messageType: "programmatic_injection" },
			idempotencyKey: "withdrawn-result",
		});
		const ledgerPath = getTaskMessageInjectionLedgerPath(join(isolatedRuntimeHome.path, "workspaces", "workspace"));
		const record = createPendingTaskMessageInjectionRecord({
			taskId: entry.taskId,
			attemptId: entry.taskId,
			source: "owned_command_execution_result",
			idempotencyKey: "withdrawn-result",
			promptSha256: computeQueuedTaskPromptDeliveryTextSha256(entry.text),
			nowIso: new Date().toISOString(),
		});
		await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records: [record], result: null }));
		const failureNote = "原后台通知已从当前可投递清单撤下。";
		await recordTaskMessageTerminalDeliveryOutcome({
			ledgerPath,
			taskId: record.task_id,
			idempotencyKey: record.idempotency_key,
			status: "delivery_failed",
			failureReason: "cancelled_before_delivery",
			failureDetail: failureNote,
			nowIso: new Date().toISOString(),
		});
		const snapshot = await reconcileManagedTaskPromptDeliveryReceipts(
			"workspace",
			await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace"),
		);
		expect(snapshot.entriesByTaskId[entry.taskId][0]).toMatchObject({
			deliveryState: "cancelled",
			lastDeliveryFailureNote: failureNote,
			managedDelivery: {
				terminalDeliveryReceipt: { status: "delivery_failed", reason: "cancelled_before_delivery", failureNote },
			},
		});
	});

	it.each([
		["matched", "codex_native_prompt_delivery_unconfirmed"],
		["other_session", "codex_native_prompt_delivery_unconfirmed"],
		["wrong_source", "codex_native_prompt_delivery_unconfirmed"],
		["archived", "codex_native_prompt_delivery_unconfirmed"],
		["archived_timeout", "terminal_prompt_readiness_timeout"],
		["archived_superseded", "superseded_by_later_delivery"],
		["session_ended", "session_ended_before_delivery"],
	] as const)("Codex 工具结果可凭已核验的原生证据恢复 Queue（%s）", async (scenario, reason) => {
		const workspaceId = "workspace";
		const resultId = "tool-result";
		const taskId = "board-task";
		const nativeSessionId = "tool-thread";
		const { entry, handle } = await beginManagedTaskPromptDelivery({
			workspaceId,
			taskId: summary.taskId,
			workspaceTaskId: taskId,
			text: "工具结果",
			origin: { messageType: "programmatic_injection" },
			idempotencyKey: resultId,
			deliveryRequestId: resultId,
			injectionLedgerTaskId: taskId,
			summary: {
				...summary,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "codex",
					nativeSessionId: scenario === "other_session" ? "different" : nativeSessionId,
					transcriptPath: null,
					observedAt: 1,
				},
			},
		});
		const ledgerPath = getTaskMessageInjectionLedgerPath(join(isolatedRuntimeHome.path, "workspaces", workspaceId));
		const record = createPendingTaskMessageInjectionRecord({
			taskId,
			attemptId: entry.taskId,
			source: "owned_command_execution_result",
			idempotencyKey: resultId,
			promptSha256: computeQueuedTaskPromptDeliveryTextSha256(entry.text),
			nowIso: new Date().toISOString(),
		});
		await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records: [record], result: null }));
		const journal = createCodexNativePromptDeliveryJournal({
			ledgerPath,
			ledgerTaskId: taskId,
			idempotencyKey: resultId,
		});
		await journal.prepare({
			workspaceId,
			conversationSessionId: entry.taskId,
			nativeSessionId,
			workingDirectoryPath: "/isolated-repo",
			clientUserMessageId: "tool-client",
			text: entry.text,
		});
		const fail = async () => {
			await handle.settle({ status: "delivery_failed", reason });
			await recordTaskMessageTerminalDeliveryOutcome({
				ledgerPath,
				taskId,
				idempotencyKey: resultId,
				status: "delivery_failed",
				failureReason: reason,
				nowIso: new Date().toISOString(),
			});
		};
		if (scenario === "archived_timeout") await fail();
		await journal.recordRequestIntent(null, "kanban_toolclient");
		await journal.recordRequestInvoked();
		if (scenario !== "archived_timeout") await fail();
		const archive = scenario.startsWith("archived");
		if (archive) {
			await mutateWorkspaceQueuedTaskPromptDeliveries(workspaceId, {
				kind: "dismiss_settled_queued_prompt_delivery",
				taskId: entry.taskId,
				queueEntryId: resultId,
			});
			if (scenario !== "archived") {
				// 仅凭一般的送达回执不能覆盖超时或取代。
				expect(
					await settleManagedTaskPromptDelivery({
						workspaceId,
						taskId: entry.taskId,
						deliveryId: resultId,
						expectedRegisteredEntry: entry,
						receipt: { status: "delivered_and_submit_confirmed", reason: null },
					}),
				).toBe(false);
			}
		}
		await journal.recordToolOutputAcceptance?.("kanban_toolclient", "turn", "item");
		if (archive) {
			const execution = {
				taskId,
				workspaceId,
				originatingNativeSessionId: nativeSessionId,
				originatingConversationSessionId: entry.taskId,
				worktreeIdentity: { realPath: summary.workspacePath },
				resultDelivery: {
					text: entry.text,
					textSha256: record.prompt_sha256,
					resultId,
					state: "submission_unknown",
				},
			} as TaskCommandExecutionRecord;
			expect(await reconcileOwnedCommandResultPromptDelivery(execution, () => null)).toBe("native_accepted");
			const archived = await findQueuedTaskPromptDeliveryHistoryRecord(workspaceId, entry.taskId, resultId);
			expect(archived?.entry.deliveryState).toBe("settled_delivered");
			expect(archived?.entry.managedDelivery?.previousUnconfirmedTerminalDeliveryReceipt?.reason).toBe(reason);
			expect(
				(await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId)).entriesByTaskId[entry.taskId] ?? [],
			).toHaveLength(0);
			return;
		}
		if (scenario === "wrong_source") {
			await withTaskMessageInjectionLedgerLock(ledgerPath, async (records) => ({
				records: records.map((r) => ({ ...r, source: "cli" })),
				result: null,
			}));
		}
		const snapshot = await reconcileManagedTaskPromptDeliveryReceipts(
			workspaceId,
			await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId),
		);
		const [settled] = snapshot.entriesByTaskId[entry.taskId];
		const accepted = scenario === "matched" || scenario === "session_ended";
		expect(settled.deliveryState).toBe(accepted ? "settled_delivered" : "settled_failed");
		if (accepted) {
			expect(settled.managedDelivery?.previousUnconfirmedTerminalDeliveryReceipt?.reason).toBe(reason);
			expect(settled.managedDelivery?.terminalDeliveryReceipt?.codexNativePromptDeliveryEvidence).toBeUndefined();
		}
	});

	it.each(["matching", "queue_receipt_missing", "different_native_session"] as const)(
		"重启核对所属结果补送的原生接受，保留原超时回执（%s）",
		async (scenario) => {
			const workspaceId = "workspace";
			const resultId = "command-execution-result-isolated";
			const taskId = "board-task";
			const nativeSessionId = "original-native-thread";
			const { entry, handle } = await beginManagedTaskPromptDelivery({
				workspaceId,
				taskId: summary.taskId,
				workspaceTaskId: taskId,
				text: "冻结的后台通知",
				origin: { messageType: "programmatic_injection" },
				idempotencyKey: resultId,
				deliveryRequestId: resultId,
				injectionLedgerTaskId: taskId,
				summary: {
					...summary,
					agentNativeConversationSessionIdentity: {
						sourceAgentId: "codex",
						nativeSessionId:
							scenario === "different_native_session" ? "different-native-thread" : nativeSessionId,
						transcriptPath: null,
						observedAt: 1,
					},
				},
			});
			const ledgerPath = getTaskMessageInjectionLedgerPath(
				join(isolatedRuntimeHome.path, "workspaces", workspaceId),
			);
			const record = createPendingTaskMessageInjectionRecord({
				taskId,
				attemptId: entry.taskId,
				source: "owned_command_execution_result",
				idempotencyKey: resultId,
				promptSha256: computeQueuedTaskPromptDeliveryTextSha256(entry.text),
				nowIso: new Date().toISOString(),
			});
			await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records: [record], result: null }));
			const journal = createCodexNativePromptDeliveryJournal({
				ledgerPath,
				ledgerTaskId: taskId,
				idempotencyKey: resultId,
			});
			const clientUserMessageId = "original-client-id";
			await journal.prepare({
				workspaceId,
				conversationSessionId: entry.taskId,
				nativeSessionId,
				workingDirectoryPath: summary.workspacePath ?? "/isolated-repo",
				clientUserMessageId,
				text: entry.text,
			});
			const readinessTimeout = { status: "delivery_failed", reason: "terminal_prompt_readiness_timeout" } as const;
			await recordTaskMessageTerminalDeliveryOutcome({
				ledgerPath,
				taskId,
				idempotencyKey: resultId,
				status: readinessTimeout.status,
				failureReason: readinessTimeout.reason,
				nowIso: new Date().toISOString(),
			});
			if (scenario !== "queue_receipt_missing") await handle.settle(readinessTimeout);
			await journal.recordRequestIntent(null);
			await journal.recordRequestInvoked();
			const acceptance = {
				clientUserMessageId,
				nativeSessionId,
				nativeTurnId: "confirmed-turn",
				nativeUserMessageId: "confirmed-message",
			};
			await journal.recordAcceptance(acceptance);
			const snapshot = await reconcileManagedTaskPromptDeliveryReceipts(
				workspaceId,
				await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId),
			);
			const recovered = snapshot.entriesByTaskId[entry.taskId][0];
			if (scenario === "different_native_session") {
				expect(recovered.deliveryState).toBe("settled_failed");
				return;
			}
			expect(recovered).toMatchObject({
				queueEntryId: resultId,
				deliveryState: "settled_delivered",
				managedDelivery: {
					terminalDeliveryReceipt: {
						status: "delivered_and_submit_confirmed",
						codexNativePromptDeliveryEvidence: acceptance,
					},
					previousUnconfirmedTerminalDeliveryReceipt: readinessTimeout,
				},
			});
		},
	);

	it("保留原生投递失败的具体诊断，不只保存通用原因码", async () => {
		const { handle } = await beginManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: "session-1",
			text: "待确认的消息",
			origin: { messageType: "programmatic_injection" },
		});
		settleManagedTaskPromptDeliveryWithoutBlocking(handle, {
			status: "delivery_failed",
			reason: "codex_native_prompt_delivery_unconfirmed",
			failureNote: "第二次原生回合查询超时，尚未获得可靠接受证据。",
		});
		await vi.waitFor(async () => {
			const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace");
			expect(snapshot.entriesByTaskId["session-1"][0].lastDeliveryFailureNote).toBe(
				"第二次原生回合查询超时，尚未获得可靠接受证据。",
			);
		});
	});

	it("迟到的真实 transport 回执可补证未知状态，明确取消不会被覆盖", async () => {
		const { handle } = await beginManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: "session-1",
			text: "迟到的确认",
			origin: { messageType: "human_message" },
		});
		await handle.settle(
			{ status: "delivery_failed", reason: "submit_confirmation_budget_exhausted" },
			"确认预算耗尽",
		);
		await handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
		const confirmed = (await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace")).entriesByTaskId[
			"session-1"
		][0];
		expect(confirmed.deliveryState).toBe("settled_delivered");
		expect(confirmed.managedDelivery?.previousUnconfirmedTerminalDeliveryReceipt?.reason).toBe(
			"submit_confirmation_budget_exhausted",
		);
		expect(confirmed.managedDelivery?.previousUnconfirmedDeliveryFailureNote).toBe("确认预算耗尽");
		const cancelled = await beginManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: "session-1",
			text: "已明确取消",
			origin: { messageType: "human_message" },
		});
		await cancelled.handle.settle({ status: "delivery_failed", reason: "cancelled_before_delivery" });
		await cancelled.handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
		expect(
			(await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace")).entriesByTaskId["session-1"].find(
				(entry) => entry.queueEntryId === cancelled.handle.deliveryId,
			)?.deliveryState,
		).toBe("cancelled");
	});

	it.each(["完全匹配", "会话不同", "正文不同", "key 不同"])(
		"重启后补证校验完整身份：%s，保留原未知历史",
		async (matchKind) => {
			const matches = matchKind === "完全匹配";
			const { handle } = await beginManagedTaskPromptDelivery({
				workspaceId: "workspace",
				taskId: "session-1",
				text: "唯一正文",
				origin: { messageType: "programmatic_injection" },
				idempotencyKey: "recovery-key",
				injectionLedgerTaskId: "board-task",
			});
			let snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace");
			snapshot = await reconcileManagedTaskPromptDeliveryReceipts("workspace", snapshot, Date.now() + 310_000);
			expect(snapshot.entriesByTaskId["session-1"][0].deliveryState).toBe("settled_failed");
			const ledgerPath = getTaskMessageInjectionLedgerPath(
				join(isolatedRuntimeHome.path, "workspaces", "workspace"),
			);
			const record = createPendingTaskMessageInjectionRecord({
				taskId: "board-task",
				attemptId: matchKind === "会话不同" ? "other-session" : "session-1",
				source: "test",
				idempotencyKey: matchKind === "key 不同" ? "other-key" : "recovery-key",
				promptSha256: computeQueuedTaskPromptDeliveryTextSha256(
					matchKind === "正文不同" ? "另一条正文" : "唯一正文",
				),
				nowIso: new Date().toISOString(),
			});
			await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records: [record], result: null }));
			await recordTaskMessageTerminalDeliveryOutcome({
				ledgerPath,
				taskId: "board-task",
				idempotencyKey: record.idempotency_key,
				status: "delivered_and_submit_confirmed",
				nowIso: new Date().toISOString(),
			});
			snapshot = await reconcileManagedTaskPromptDeliveryReceipts("workspace", snapshot);
			const entry = snapshot.entriesByTaskId["session-1"].find(
				(candidate) => candidate.queueEntryId === handle.deliveryId,
			);
			expect(entry?.deliveryState).toBe(matches ? "settled_delivered" : "settled_failed");
			// 观察期到点时托管者仍是本进程：期间并无重启，原未确认回执记为观察期内未取得接收证据。
			if (matches)
				expect(entry?.managedDelivery?.previousUnconfirmedTerminalDeliveryReceipt?.reason).toBe(
					"submit_confirmation_budget_exhausted",
				);
		},
	);
	it("观察期到点时托管者是另一个仍在运行的实例：交给它落定，本进程不记「已重启」", async () => {
		const liveness = vi.spyOn(runtimeHeartbeat, "readRuntimeProcessInstanceLiveness").mockResolvedValue("live");
		try {
			await beginManagedTaskPromptDelivery({
				workspaceId: "workspace",
				taskId: "session-other-live-custodian",
				text: "另一个实例托管的正文",
				origin: { messageType: "human_message" },
			});
			const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace");
			const [registered] = snapshot.entriesByTaskId["session-other-live-custodian"] ?? [];
			if (!registered) throw new Error("测试缺少已登记条目");
			const reconciled = await reconcileManagedTaskPromptDeliveryReceipts(
				"workspace",
				{
					entriesByTaskId: {
						"session-other-live-custodian": [
							{ ...registered, custodianRuntimeProcessInstanceId: "1b7f0c1e-4d2a-4b8e-9f4e-2a6d5c3b1a00" },
						],
					},
				},
				Date.now() + 310_000,
			);
			expect(reconciled.entriesByTaskId["session-other-live-custodian"]?.[0]?.deliveryState).toBe(
				"handed_to_transport",
			);
		} finally {
			liveness.mockRestore();
		}
	});
	it.each([
		{ custodian: "this-process", reason: "submit_confirmation_budget_exhausted" },
		{ custodian: "previous-runtime-process", reason: "runtime_restarted_before_confirmation" },
	] as const)("观察期到点按托管者区分原因：$custodian → $reason", async ({ custodian, reason }) => {
		await beginManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: "session-expiry",
			text: "观察期到点的正文",
			origin: { messageType: "human_message" },
		});
		const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace");
		const [registered] = snapshot.entriesByTaskId["session-expiry"] ?? [];
		if (!registered) throw new Error("测试缺少已登记条目");
		const observed =
			custodian === "this-process"
				? snapshot
				: {
						entriesByTaskId: {
							"session-expiry": [
								{ ...registered, custodianRuntimeProcessInstanceId: "previous-runtime-process" },
							],
						},
					};
		const reconciled = await reconcileManagedTaskPromptDeliveryReceipts("workspace", observed, Date.now() + 310_000);
		const [entry] = reconciled.entriesByTaskId["session-expiry"] ?? [];
		expect(entry?.deliveryState).toBe("settled_failed");
		expect(entry?.managedDelivery?.terminalDeliveryReceipt?.reason).toBe(reason);
	});
	it.each(["另一条正文", "相同正文"])("同一请求 ID 的回执只补证所属会话，另一会话正文为 %s", async (secondText) => {
		for (const taskId of ["session-a", "session-b"])
			await beginManagedTaskPromptDelivery({
				workspaceId: "workspace",
				taskId,
				text: taskId === "session-a" ? "相同正文" : secondText,
				origin: { messageType: "programmatic_injection" },
				deliveryRequestId: "shared-request-id",
				idempotencyKey: "shared-ledger-key",
				injectionLedgerTaskId: "board-task",
			});
		const ledgerPath = getTaskMessageInjectionLedgerPath(join(isolatedRuntimeHome.path, "workspaces", "workspace"));
		const record = createPendingTaskMessageInjectionRecord({
			taskId: "board-task",
			attemptId: "session-a",
			source: "test",
			idempotencyKey: "shared-ledger-key",
			promptSha256: computeQueuedTaskPromptDeliveryTextSha256("相同正文"),
			nowIso: new Date().toISOString(),
		});
		await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records: [record], result: null }));
		await recordTaskMessageTerminalDeliveryOutcome({
			ledgerPath,
			taskId: "board-task",
			idempotencyKey: "shared-ledger-key",
			status: "delivered_and_submit_confirmed",
			nowIso: new Date().toISOString(),
		});
		const snapshot = await reconcileManagedTaskPromptDeliveryReceipts(
			"workspace",
			await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace"),
		);
		expect(snapshot.entriesByTaskId["session-a"][0].deliveryState).toBe("settled_delivered");
		expect(snapshot.entriesByTaskId["session-b"][0].deliveryState).toBe("handed_to_transport");
	});

	it("相同请求 ID 与正文必须绑定附件数量及内容，相同意图保持幂等", async () => {
		let currentSummary = summary;
		const acp = {
			getSummary: () => currentSummary,
			listMessages: () => [],
			sendTaskSessionInput: vi.fn(
				async (_task: string, _text: string, _images: unknown, onAcceptance?: (accepted: boolean) => void) => {
					onAcceptance?.(true);
					return summary;
				},
			),
		} as unknown as AcpTaskSessionService;
		const dependencies = {
			recordManagedTaskPromptDeliveries: true,
			getScopedAcpTaskSessionService: async () => acp,
			getScopedTerminalManager: async () => ({ getSummary: () => null }) as unknown as TerminalSessionManager,
			loadScopedRuntimeConfig: vi.fn(),
		};
		const workspaceScope = { workspaceId: "workspace", workspacePath: "/isolated-repo" };
		const image = { id: "image-1", data: "AQID", mimeType: "image/png" };
		const request = {
			taskId: "session-1",
			text: "查看附件",
			deliveryRequestId: "image-delivery-id",
			images: [image],
		};
		expect((await sendTaskChatMessageAcrossSessionTransports(dependencies, workspaceScope, request)).ok).toBe(true);
		await vi.waitFor(async () =>
			expect(
				(await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace")).entriesByTaskId["session-1"][0]
					.deliveryState,
			).toBe("settled_delivered"),
		);
		currentSummary = { ...summary, runtimeSessionIncarnationId: "incarnation-2" };
		expect((await sendTaskChatMessageAcrossSessionTransports(dependencies, workspaceScope, request)).ok).toBe(true);
		for (const images of [[], [image, image], [{ ...image, data: "AQIE" }], [{ ...image, mimeType: "image/jpeg" }]]) {
			const response = await sendTaskChatMessageAcrossSessionTransports(dependencies, workspaceScope, {
				...request,
				images,
			});
			expect(response.ok).toBe(false);
			expect(response.error).toContain("投递标识");
		}
		expect(acp.sendTaskSessionInput).toHaveBeenCalledTimes(1);
		const entry = (await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace")).entriesByTaskId["session-1"][0];
		expect(entry.managedDelivery?.targetRuntimeSessionIncarnationId).toBe("incarnation-1");
		expect(entry.managedDelivery?.imageAttachmentContentsSha256).toMatch(/^[a-f0-9]{64}$/u);
		const projection = buildRuntimeQueuedTaskPromptDeliveryProjection(entry, {
			resolveDispatchBlockReasonForQueuedEntry: () => null,
			currentPromptLibraryEntryTextSha256ByEntryId: null,
			nowEpochMs: Date.now(),
		});
		expect(JSON.stringify(projection)).not.toContain(image.data);
	});

	it.each([false, true])("旧记录缺附件摘要时，只有空附件仍可证明幂等，有附件=%s", async (hasImages) => {
		const request = {
			workspaceId: "workspace",
			taskId: "session-1",
			text: "旧请求",
			origin: { messageType: "human_message" as const },
			deliveryRequestId: "legacy-request-id",
			imageAttachments: hasImages ? [{ data: "AQID", mimeType: "image/png" }] : [],
		};
		await beginManagedTaskPromptDelivery(request);
		await updateWorkspaceQueuedTaskPromptDeliveriesUnderLock(
			"workspace",
			(current) => {
				const entries = current.entriesByTaskId["session-1"].map((entry) => {
					if (!entry.managedDelivery) return entry;
					const legacyMetadata = { ...entry.managedDelivery };
					delete legacyMetadata.imageAttachmentContentsSha256;
					return { ...entry, managedDelivery: legacyMetadata };
				});
				return { next: { entriesByTaskId: { "session-1": entries } }, result: null };
			},
			Date.now(),
			"legacy-image-metadata-test",
		);
		if (hasImages) await expect(beginManagedTaskPromptDelivery(request)).rejects.toThrow("投递标识");
		else expect((await beginManagedTaskPromptDelivery(request)).newlyRegistered).toBe(false);
		const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace");
		expect(snapshot.entriesByTaskId["session-1"]).toHaveLength(1);
		expect(snapshot.entriesByTaskId["session-1"][0].deliveryState).toBe("handed_to_transport");
	});

	it("只有正文摘要的账本不能补证有图请求的完整内容", async () => {
		await beginManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: "session-1",
			text: "含附件的正文",
			origin: { messageType: "programmatic_injection" },
			idempotencyKey: "image-ledger-key",
			injectionLedgerTaskId: "board-task",
			imageAttachments: [{ data: "AQID", mimeType: "image/png" }],
		});
		const ledgerPath = getTaskMessageInjectionLedgerPath(join(isolatedRuntimeHome.path, "workspaces", "workspace"));
		const record = createPendingTaskMessageInjectionRecord({
			taskId: "board-task",
			attemptId: "session-1",
			source: "test",
			idempotencyKey: "image-ledger-key",
			promptSha256: computeQueuedTaskPromptDeliveryTextSha256("含附件的正文"),
			nowIso: new Date().toISOString(),
		});
		await withTaskMessageInjectionLedgerLock(ledgerPath, async () => ({ records: [record], result: null }));
		await recordTaskMessageTerminalDeliveryOutcome({
			ledgerPath,
			taskId: "board-task",
			idempotencyKey: "image-ledger-key",
			status: "delivered_and_submit_confirmed",
			nowIso: new Date().toISOString(),
		});
		const snapshot = await reconcileManagedTaskPromptDeliveryReceipts(
			"workspace",
			await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace"),
		);
		expect(snapshot.entriesByTaskId["session-1"][0].deliveryState).toBe("handed_to_transport");
	});
	it("即时消息不占等待队列容量、不被 dispatcher 认领，回执持久化且幂等", async () => {
		for (let index = 0; index < 21; index++)
			await beginManagedTaskPromptDelivery({
				workspaceId: "workspace",
				taskId: "session-1",
				text: `消息 ${index}`,
				origin: { messageType: "programmatic_injection", sourceLabel: "测试来源" },
				deliveryRequestId: `immediate-${index}`,
			});
		let snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace");
		expect(isQueuedTaskPromptDeliveryQueueFullForTask(snapshot, "session-1")).toBe(false);
		expect(
			snapshot.entriesByTaskId["session-1"].some((entry) =>
				isQueuedTaskPromptDeliveryAwaitingDispatch(entry, Date.now()),
			),
		).toBe(false);
		await mutateWorkspaceQueuedTaskPromptDeliveries("workspace", {
			kind: "enqueue_prompt_for_delivery_after_current_turn",
			taskId: "session-1",
			queueEntryId: "queued",
			text: "下一轮",
		});
		const claimed = await claimNextQueuedTaskPromptDeliveryRunForDispatch({
			workspaceId: "workspace",
			taskId: "session-1",
			sessionIncarnationId: "current",
			turnSequence: 1,
		});
		expect(claimed?.claimedEntries.map((entry) => entry.queueEntryId)).toEqual(["queued"]);
		const repeated = await beginManagedTaskPromptDelivery({
			workspaceId: "workspace",
			taskId: "session-1",
			text: "消息 0",
			origin: { messageType: "programmatic_injection" },
			deliveryRequestId: "immediate-0",
		});
		expect(repeated.newlyRegistered).toBe(false);
		await repeated.handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
		snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace");
		expect(snapshot.entriesByTaskId["session-1"].find((entry) => entry.queueEntryId === "immediate-0")).toMatchObject(
			{ deliveryState: "settled_delivered", managedDelivery: { sourceLabel: "测试来源" } },
		);
	});

	it("ACP 明确未派发后同一结果的成功重投更新统一投影并保留原失败", async () => {
		const input = {
			workspaceId: "workspace",
			taskId: "session-1",
			text: "所属结果",
			deliveryRequestId: "owned-result",
			origin: { messageType: "programmatic_injection" as const, sourceLabel: "所属执行" },
			summary,
		};
		const first = await beginManagedTaskPromptDelivery(input);
		await first.handle.settle({
			status: "delivery_failed",
			reason: "no_active_terminal_session",
			nativePromptSubmissionNotStartedEvidence: {
				source: "acp_input_rejected_before_prompt_registration",
				clientUserMessageId: "owned-result",
				submissionAttemptId: "attempt-1",
				nativeSessionId: "native-session",
				reason: "request_busy",
			},
		});
		const retry = await beginManagedTaskPromptDelivery(input);
		await retry.handle.settle({ status: "delivered_and_submit_confirmed", reason: null });
		const entry = (await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace")).entriesByTaskId[
			"session-1"
		].find((entry) => entry.queueEntryId === "owned-result");
		expect(entry?.deliveryState).toBe("settled_delivered");
		expect(entry?.managedDelivery?.previousUnconfirmedTerminalDeliveryReceipt?.status).toBe("delivery_failed");
	});

	it("ACP 即时注入发送前登记，pending 不算送达，协议回执只产生一条结果", async () => {
		let accept: ((accepted: boolean) => void) | undefined;
		const acp = {
			getSummary: () => summary,
			listMessages: () => [],
			sendTaskSessionInput: vi.fn(
				async (_task: string, text: string, _images: unknown, onAcceptance?: (accepted: boolean) => void) => {
					const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace");
					expect(snapshot.entriesByTaskId["session-1"]).toHaveLength(1);
					expect(snapshot.entriesByTaskId["session-1"][0].text).toBe(text);
					accept = onAcceptance;
					return summary;
				},
			),
		} as unknown as AcpTaskSessionService;
		const onChanged = vi.fn(async () => {});
		const stopObserving = observeManagedTaskPromptDeliveryChanges(onChanged);
		try {
			const dependencies = {
				recordManagedTaskPromptDeliveries: true,
				getScopedAcpTaskSessionService: async () => acp,
				getScopedTerminalManager: async () => ({ getSummary: () => null }) as unknown as TerminalSessionManager,
				loadScopedRuntimeConfig: vi.fn(),
			};
			const request = { taskId: "session-1", text: "完整注入正文", source: "rvf-decision", idempotencyKey: "key-1" };
			const response = await sendTaskChatMessageAcrossSessionTransports(
				dependencies,
				{ workspaceId: "workspace", workspacePath: "/isolated-repo" },
				request,
			);
			expect(response.terminalDelivery?.status).toBe("accepted_pending_submit_confirmation");
			expect(
				(await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace")).entriesByTaskId["session-1"][0]
					.deliveryState,
			).toBe("handed_to_transport");
			accept?.(true);
			await vi.waitFor(async () =>
				expect(
					(await readWorkspaceQueuedTaskPromptDeliverySnapshot("workspace")).entriesByTaskId["session-1"][0],
				).toMatchObject({
					deliveryState: "settled_delivered",
					managedDelivery: { messageType: "programmatic_injection", sourceLabel: "rvf-decision" },
				}),
			);
			await sendTaskChatMessageAcrossSessionTransports(
				dependencies,
				{ workspaceId: "workspace", workspacePath: "/isolated-repo" },
				request,
			);
			expect(acp.sendTaskSessionInput).toHaveBeenCalledTimes(1);
			expect(onChanged).toHaveBeenCalled();
		} finally {
			stopObserving();
		}
	});
});
