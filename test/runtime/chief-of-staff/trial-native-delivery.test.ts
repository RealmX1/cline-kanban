import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import type { TaskChatDeliveryWriteValidationPhase } from "../../../src/core/task-chat-delivery-write-validation";
import { deliverCodexNativePromptWithoutChangingComposer } from "../../../src/terminal/codex-native-prompt-delivery";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { createTerminalInputBoxOccupancyTrackerState } from "../../../src/terminal/terminal-input-box-occupancy";
import type { PendingProgrammaticDeliveryReceipt } from "../../../src/terminal/terminal-session-active-process-state";

const connect = vi.hoisted(() => vi.fn());
vi.mock("../../../src/codex-native-session-protocol/codex-app-server-control-socket-request-connection", () => ({
	withRunningCodexAppServerControlSocketConnection: connect,
}));

function session() {
	const workspacePath = "/trial";
	const nativeSessionId = "proof";
	const workspaceId = "studio";
	const taskId = "article";
	const runtimeSessionIncarnationId = randomUUID();
	const clientUserMessageId = randomUUID();
	const text = "检查目录";
	const summary = runtimeTaskSessionSummarySchema.parse({
		taskId,
		agentId: "codex",
		workspacePath,
		pid: 12,
		startedAt: 1,
		updatedAt: 1,
		lastOutputAt: null,
		exitCode: null,
		turnOwner: "user",
		liveness: "live",
		userTurnKind: "review",
		reviewReason: "hook",
		runtimeSessionIncarnationId,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId,
			transcriptPath: null,
			observedAt: 1,
		},
		codexNativeSessionControlEndpoint: {
			socketPath: "/test/unconnected",
			workspaceId,
			conversationSessionId: taskId,
			runtimeSessionIncarnationId,
		},
	});

	return {
		workspaceId,
		nativeSessionId,
		taskId,
		runtimeSessionIncarnationId,
		clientUserMessageId,
		text,
		summary,
		workspacePath,
	};
}
it.each(["accepted", "freeze", "composer", "uncertain"])("写意图后最终复核 %s", async (scenario) => {
	const order: string[] = [];
	const { workspaceId, nativeSessionId, clientUserMessageId, text, summary, workspacePath } = session();
	const request = async (method: string) => {
		if (method === "thread/loaded/list") return { data: [nativeSessionId], nextCursor: null };
		if (method === "thread/read") return { thread: { id: nativeSessionId, cwd: workspacePath } };
		if (method === "thread/turns/list")
			return {
				data: order.includes("send")
					? [
							{
								id: "new",
								status: "inProgress",
								items: [{ id: "accepted", type: "userMessage", content: [{ type: "text", text }] }],
							},
						]
					: [],
				nextCursor: null,
			};
		if (method === "turn/start") {
			order.push("send");
			return { turn: { id: "new" } };
		}
		throw new Error("意外请求");
	};
	connect.mockImplementation(async (fn) => fn({ request }));
	let clock = 1;
	const result = await deliverCodexNativePromptWithoutChangingComposer({
		summary,
		workspaceId,
		clientUserMessageId,
		text,
		isCurrent: () => true,
		beforeSubmit: async () => true,
		onRequestAttempted: () => {
			order.push("attempt");
		},
		validateImmediatelyBeforeNativeTurnStartRequest: async () => {
			order.push("validate");
			return scenario !== "freeze";
		},
		mayInvokeNativeTurnStartRequest: () => scenario === "accepted",
		onRequestNotInvoked: () => {
			order.push("restored");
		},
		onRequestInvoked: () => {
			order.push("release");
		},
		deliveryJournal: {
			prepare: async () => ({
				clientUserMessageId,
				requestMayHaveBeenSent: false,
				previousTurnId: null,
				returnedTurnId: null,
			}),
			recordRequestIntent: async () => {
				order.push("intent");
			},
			recordRequestNotInvoked: async () => {
				order.push("cancel");
				if (scenario === "uncertain") throw Error("无法核实撤回");
			},
			recordRequestInvoked: async () => {
				order.push("receipt");
			},
			recordTerminalPtyWriteIntent: vi.fn(),
			recordReturnedTurn: vi.fn(),
			recordAcceptance: vi.fn(),
			recordAcceptanceHistoryQueryProgress: vi.fn(),
		},
		now: () => clock,
		waitMilliseconds: async (delay) => {
			clock += delay;
		},
	});
	expect(order).toEqual(
		scenario !== "accepted"
			? ["intent", "attempt", "validate", "cancel", ...(scenario === "uncertain" ? [] : ["restored"])]
			: ["intent", "attempt", "validate", "send", "release", "receipt"],
	);
	expect(result.status).toBe(
		scenario === "accepted" ? "confirmed" : scenario === "uncertain" ? "unconfirmed" : "cancelled",
	);
});

it.each(["native", "pty"])("撤回意图后经 %s 重探仍须主持首写校验，旧任被拒时不标作已提交", async (route) => {
	vi.useFakeTimers();
	vi.setSystemTime(600000);
	const { taskId, workspaceId, runtimeSessionIncarnationId, summary, text } = session();
	const phases: Array<TaskChatDeliveryWriteValidationPhase | undefined> = [];
	const snapshot: Array<{ phase?: string; at?: number }> = [];
	const release = vi.fn();
	const outcome = vi.fn();
	const active = {
		terminalSessionIncarnationSpawnedAtEpochMs: 1,
		session: { write: vi.fn() },
		inputBoxOccupancyTracker: createTerminalInputBoxOccupancyTrackerState(),
		lastUserInputAt: null,
		deferredStartupPromptText: null,
		taskChatInputDeliveryTimer: null,
		taskChatInputDeliveryGeneration: 0,
		submitConfirmTimer: null,
		submitConfirmGeneration: 0,
		programmaticDeliveryReceipt: null as PendingProgrammaticDeliveryReceipt | null,
		outputReactionScanBuffer: null,
		ptyOutputChunkArrivalSequenceNumber: 0,
		terminalSessionIncarnationToken: runtimeSessionIncarnationId,
	};
	let cancelled = false;
	const manager = new TerminalSessionManager({
		deliverCodexNativePromptWithoutChangingComposer: async (input) => {
			if (cancelled && route === "pty") return { status: "unavailable" };
			if (!(await input.beforeSubmit())) return { status: "cancelled" };
			await input.onRequestAttempted();
			const receipt = active.programmaticDeliveryReceipt;
			snapshot.push({ phase: receipt?.phase, at: receipt?.firstSubmitCarriageReturnAtEpochMs });
			// 模拟草稿暂存抢先，驱动已将原始意图从持久记录撤回。
			input.onRequestNotInvoked?.();
			snapshot.push({ phase: receipt?.phase, at: receipt?.firstSubmitCarriageReturnAtEpochMs });
			cancelled = true;
			return { status: "cancelled" };
		},
	});
	const entries = (manager as unknown as { entries: Map<string, unknown> }).entries;
	entries.set(taskId, {
		summary,
		active,
		listeners: new Map(),
		restartRequest: { kind: "task", request: { workspaceId } },
		terminalStateMirror: {
			getScreenSnapshot: async () => ({
				columnCount: 80,
				cursorRow: 0,
				cursorColumn: 2,
				lines: [{ text: "› Ask Codex to do anything", isWrapped: false, dimmedTextColumnRanges: [[2, 80]] }],
			}),
			getViewportSnapshot: async () => ({ snapshot: "› Ask Codex to do anything", rows: 24, cols: 80 }),
		},
	});
	try {
		manager.submitTaskChatInputWhenReady(taskId, text, {
			validateBeforeTerminalWrite: Object.assign(
				async (phase?: TaskChatDeliveryWriteValidationPhase) => {
					phases.push(phase);
					if (cancelled) throw Error("试用已停写");
				},
				{ trial: true, submitted: release },
			),
			onDeliveryOutcome: outcome,
		});
		await vi.advanceTimersByTimeAsync(3000);
		expect(snapshot).toEqual([
			{ phase: "awaiting_codex_native_acceptance_confirmation", at: expect.any(Number) },
			{ phase: "awaiting_readiness", at: undefined },
		]);
		expect(phases).toEqual(["before_first_transport_write", "before_first_transport_write"]);
		expect(release).toHaveBeenCalled();
		expect(outcome).toHaveBeenCalledWith(
			expect.objectContaining({ status: "delivery_failed", reason: "cancelled_before_delivery" }),
		);
		expect(active.session.write).not.toHaveBeenCalled();
	} finally {
		entries.clear();
		manager.dispose();
		vi.clearAllTimers();
		vi.useRealTimers();
	}
});
