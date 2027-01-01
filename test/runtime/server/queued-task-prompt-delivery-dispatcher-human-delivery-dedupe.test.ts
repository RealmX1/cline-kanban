// 人工补投去重：门控卡住期间人已手动粘贴同一段话时，排队的程序化长消息不再发送，记为「已由人工送达」。
// 只对程序化长消息生效；短消息与人排条目照常发送。
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RuntimeTaskChatSendRequest, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";

const testRuntimeHome = { path: "" };
vi.mock("../../../src/state/workspace-state", () => ({
	getRuntimeHomePath: () => testRuntimeHome.path,
	loadPersistedWorkspaceStateById: vi.fn(),
	getWorkspaceDirectoryPath: (workspaceId: string) => join(testRuntimeHome.path, "workspaces", workspaceId),
	getWorkspacesRootPath: () => join(testRuntimeHome.path, "workspaces"),
}));

const { mutateWorkspaceQueuedTaskPromptDeliveries, readWorkspaceQueuedTaskPromptDeliverySnapshot } = await import(
	"../../../src/state/queued-task-prompt-delivery-store"
);
const { enqueueAgentIdleGatedProgrammaticInjectionIntoQueue } = await import(
	"../../../src/state/enqueue-agent-idle-gated-programmatic-injection-into-prompt-delivery-queue"
);
const { createQueuedTaskPromptDeliveryDispatcher } = await import(
	"../../../src/server/queued-task-prompt-delivery-dispatcher"
);

const WORKSPACE_ID = "workspace-dedupe";
const TASK_ID = "task-1";
const LONG_TEXT =
	"请吸收本机 main 的最新提交，然后按简化 RVF 的流程并行派两位审核者独立审核，整合发现后逐条核实并修复，最后归档审核结论并报告结果。" +
	"如果吸收时遇到冲突，先保留双方改动并说明冲突位置，再等待确认。";

function stoppedSummary(): RuntimeTaskSessionSummary {
	return {
		taskId: TASK_ID,
		state: "awaiting_review",
		agentId: "claude",
		workspacePath: null,
		pid: 4242,
		startedAt: Date.now() - 60_000,
		updatedAt: Date.now(),
		lastOutputAt: null,
		reviewReason: "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		runtimeSessionIncarnationId: "incarnation-1",
		agentResponseGenerationTurnSequence: 1,
		lastAgentConversationUserHandoffObservation: {
			observedAtMs: Date.now(),
			signalConfidence: "harness_turn_complete",
			turnSequence: 1,
		},
	};
}

function createHarness(
	match: { eventId: string; observedAtMs: number; matchKind: "approximate_substring" } | null,
	structured?: "omp" | "claude",
) {
	const sends: RuntimeTaskChatSendRequest[] = [];
	const findHumanDelivery = vi.fn(() => match);
	const dispatcher = createQueuedTaskPromptDeliveryDispatcher({
		getTaskSessionSummary: () =>
			structured
				? {
						...stoppedSummary(),
						agentId: structured,
						sessionTransport: structured === "omp" ? "acp_stdio_subprocess" : "claude_agent_sdk_subprocess",
					}
				: stoppedSummary(),
		hasPendingProgrammaticTaskChatInputDelivery: () => false,
		findHumanNativeInputAlreadyDeliveringQueuedProgrammaticPrompt: findHumanDelivery,
		resolveWorkspaceScope: (workspaceId) => ({ workspaceId, workspacePath: "/repo" }),
		sendThroughTaskChatTransports: async (_scope, request, _observer, _ledger, _validate, _enqueuedAt, metadata) => {
			sends.push(request);
			metadata?.onStartupWireSha256?.("c".repeat(64));
			return {
				ok: true,
				summary: null,
				terminalDelivery: { status: "delivered_and_submit_confirmed", reason: null },
			};
		},
		cancelProgrammaticTerminalDelivery: async () => "no_pending_delivery",
		readPromptLibraryEntryTextSha256ByEntryId: async () => null,
		onProjectedQueueChanged: () => {},
		fallbackSweepIntervalMs: 60_000,
	});
	return { dispatcher, sends, findHumanDelivery };
}

async function enqueueProgrammatic(text: string) {
	const { snapshot } = await enqueueAgentIdleGatedProgrammaticInjectionIntoQueue({
		workspaceId: WORKSPACE_ID,
		enqueue: {
			taskId: TASK_ID,
			queueEntryId: "programmatic-1",
			text,
			injectionLedgerIdempotencyKey: "dedupe-key",
			injectionSource: "kanban_task_message",
			agentIdleWaitDeadlineAtEpochMs: Date.now() + 3_600_000,
		},
	});
	return snapshot;
}

async function readEntry() {
	return (await readWorkspaceQueuedTaskPromptDeliverySnapshot(WORKSPACE_ID)).entriesByTaskId[TASK_ID]?.[0];
}

beforeEach(async () => {
	testRuntimeHome.path = await mkdtemp(join(tmpdir(), "queued-dispatcher-dedupe-"));
});
afterEach(async () => {
	await rm(testRuntimeHome.path, { recursive: true, force: true });
});

describe("排队程序化长消息的人工补投去重", () => {
	it.each(["omp", "claude"] as const)("无来源字段的存量队列也能保留 %s 首条实发摘要", async (agent) => {
		const harness = createHarness(null, agent);
		try {
			const snapshot = await enqueueProgrammatic(LONG_TEXT);
			await harness.dispatcher.notifyQueueMutated(WORKSPACE_ID, TASK_ID, snapshot);
			await harness.dispatcher.whenIdle();
			expect(await readEntry()).toMatchObject({
				startupWireSha256: "c".repeat(64),
				deliveryState: "settled_delivered",
			});
		} finally {
			harness.dispatcher.stop();
		}
	});
	it("排队代投为协议首条输入时把实发摘要结算回原条目，原文不变", async () => {
		const harness = createHarness(null);
		try {
			const { snapshot } = await enqueueAgentIdleGatedProgrammaticInjectionIntoQueue({
				workspaceId: WORKSPACE_ID,
				enqueue: {
					taskId: TASK_ID,
					queueEntryId: "first",
					text: LONG_TEXT,
					injectionLedgerIdempotencyKey: "first-after-start",
					injectionSource: "kanban_task_message",
					agentIdleWaitDeadlineAtEpochMs: Date.now() + 3_600_000,
					provenance: {
						author: "agent",
						initiator: "agent",
						purpose: "programmatic_injection",
						method: "after_agent_turn",
						evidence: "resolved_agent",
					},
				},
			});
			await harness.dispatcher.notifyQueueMutated(WORKSPACE_ID, TASK_ID, snapshot);
			await harness.dispatcher.whenIdle();
			expect(harness.sends.map((send) => send.text)).toEqual([`[Agent]\n${LONG_TEXT}`]);
			expect(await readEntry()).toMatchObject({
				queueEntryId: "first",
				text: LONG_TEXT,
				startupWireSha256: "c".repeat(64),
				deliveryState: "settled_delivered",
			});
		} finally {
			harness.dispatcher.stop();
		}
	});
	it("入队后人已送达同一内容 ⇒ 不再发送，记为已由人工送达并保留匹配证据", async () => {
		const match = {
			eventId: "claude:native:human-paste",
			observedAtMs: Date.now(),
			matchKind: "approximate_substring" as const,
		};
		const harness = createHarness(match);
		const snapshot = await enqueueProgrammatic(LONG_TEXT);
		await harness.dispatcher.notifyQueueMutated(WORKSPACE_ID, TASK_ID, snapshot);
		await harness.dispatcher.whenIdle();
		expect(harness.sends).toHaveLength(0);
		expect(harness.findHumanDelivery).toHaveBeenCalledWith(WORKSPACE_ID, TASK_ID, {
			text: LONG_TEXT,
			acceptedNotBeforeMs: expect.any(Number),
			runtimeSessionIncarnationId: "incarnation-1",
			otherKanbanDeliveryTexts: [],
		});
		const entry = await readEntry();
		expect(entry?.deliveryState).toBe("settled_delivered");
		expect(entry?.managedDelivery?.matchedHumanNativeInput).toEqual(match);
		expect(entry?.managedDelivery?.terminalDeliveryReceipt?.failureNote).toContain("Kanban 未再次发送");
		harness.dispatcher.stop();
	});

	it("没有匹配的人工输入时照常发送", async () => {
		const harness = createHarness(null);
		const snapshot = await enqueueProgrammatic(LONG_TEXT);
		await harness.dispatcher.notifyQueueMutated(WORKSPACE_ID, TASK_ID, snapshot);
		await harness.dispatcher.whenIdle();
		expect(harness.sends).toHaveLength(1);
		harness.dispatcher.stop();
	});

	it("要求独立原生回合的程序化消息不参与去重", async () => {
		const harness = createHarness({ eventId: "e", observedAtMs: Date.now(), matchKind: "approximate_substring" });
		const { snapshot } = await enqueueAgentIdleGatedProgrammaticInjectionIntoQueue({
			workspaceId: WORKSPACE_ID,
			enqueue: {
				taskId: TASK_ID,
				queueEntryId: "independent-turn",
				text: LONG_TEXT,
				injectionLedgerIdempotencyKey: "independent-turn-key",
				injectionSource: "kanban_task_message",
				agentIdleWaitDeadlineAtEpochMs: Date.now() + 3_600_000,
				requiredNativeIndependentUserTurnSessionId: "native-session",
			},
		});
		await harness.dispatcher.notifyQueueMutated(WORKSPACE_ID, TASK_ID, snapshot);
		await harness.dispatcher.whenIdle();
		expect(harness.findHumanDelivery).not.toHaveBeenCalled();
		harness.dispatcher.stop();
	});

	it("程序化短消息与人排的长消息不参与去重", async () => {
		const harness = createHarness({ eventId: "e", observedAtMs: Date.now(), matchKind: "approximate_substring" });
		const shortSnapshot = await enqueueProgrammatic("继续");
		await harness.dispatcher.notifyQueueMutated(WORKSPACE_ID, TASK_ID, shortSnapshot);
		await harness.dispatcher.whenIdle();
		const humanSnapshot = await mutateWorkspaceQueuedTaskPromptDeliveries(WORKSPACE_ID, {
			kind: "enqueue_prompt_for_delivery_after_current_turn",
			taskId: TASK_ID,
			queueEntryId: "human-1",
			text: LONG_TEXT,
		});
		await harness.dispatcher.notifyQueueMutated(WORKSPACE_ID, TASK_ID, humanSnapshot);
		await harness.dispatcher.whenIdle();
		expect(harness.findHumanDelivery).not.toHaveBeenCalled();
		expect(harness.sends.length).toBeGreaterThanOrEqual(1);
		harness.dispatcher.stop();
	});
});
