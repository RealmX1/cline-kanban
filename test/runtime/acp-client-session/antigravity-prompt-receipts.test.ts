import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	AcpConnectionRuntimeHandlers,
	AcpTaskConnection,
} from "../../../src/acp-client-session/acp-client-connection-runtime";
import type { AcpPromptResponse } from "../../../src/acp-client-session/acp-protocol-boundary";
import { AcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";
import { resolveSessionFacets } from "../../../src/core/session-activity";

const state = vi.hoisted(() => ({
	handlers: null as AcpConnectionRuntimeHandlers | null,
	connection: null as AcpTaskConnection | null,
	next: null as AcpTaskConnection | null,
}));
vi.mock("../../../src/acp-client-session/acp-client-connection-runtime", () => ({
	AcpClientConnectionRuntime: class {
		constructor(handlers: AcpConnectionRuntimeHandlers) {
			state.handlers = handlers;
		}
		getConnection() {
			return state.connection;
		}
		isReplayingPersistedConversationHistory() {
			return false;
		}
		async startTaskConnection() {
			state.connection = state.next;
			return state.connection;
		}
		disposeAllTaskConnections() {
			state.connection = null;
		}
	},
}));

const taskId = "receipt-test";
const sessionId = "native";
let home: string;
let service: AcpTaskSessionService;
beforeEach(async () => {
	home = await mkdtemp("/tmp/kanban-receipt-");
	vi.stubEnv("HOME", home);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "ledger"));
	service = new AcpTaskSessionService();
});
afterEach(async () => {
	service.disposeAllTaskSessions();
	vi.unstubAllEnvs();
	await rm(home, { recursive: true, force: true });
});
function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((accept, decline) => {
		resolve = accept;
		reject = decline;
	});
	return { resolve, reject, promise };
}

async function start(agentId: "claude" | "antigravity" | "omp" | "codex") {
	const handlers = state.handlers;
	if (!handlers) throw new Error("Missing handlers");
	const turn = deferred<AcpPromptResponse>();
	const ready = deferred<void>();
	const settled = vi.fn();
	const cancel = vi.fn(async () => {});
	let receipt = false;
	let evidence: Parameters<AcpTaskConnection["prompt"]>[1];
	function offer() {
		if (receipt) return;
		receipt = true;
		void handlers?.onNativeDecision?.(taskId, {
			local: true,
			kind: "elicitation_form",
			requestId: "receipt",
			promptMarkdown: "核对投递",
			options: [{ label: "结束等待", kind: "reject_once", optionId: "abandon" }],
			claim: async () => {
				handlers?.onNativeReceiptAbandoned?.(taskId, "event", sessionId);
			},
		});
	}
	state.next = {
		taskId,
		sessionId,
		agentId,
		pid: 42,
		initializeResponse: { protocolVersion: 1 },
		cancel,
		close: vi.fn(),
		setSessionMode: vi.fn(),
		prompt: (_blocks, submitted) => {
			evidence = submitted;
			return turn.promise;
		},
		notifyReadyForInput: () => {
			if (
				agentId !== "omp" &&
				service.getSummary(taskId)?.agentConversationPromptSubmissionAcceptance?.status === "unconfirmed"
			)
				offer();
			ready.resolve();
		},
	};
	await service.startTaskSession({ taskId, agentId, cwd: home, permissionMode: "ask_for_every_tool_use", prompt: "" });
	await service.sendTaskSessionInput(taskId, "test", undefined, settled, "event");
	function stream() {
		handlers?.onSessionUpdate(taskId, {
			sessionId,
			update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "片段" } },
		});
	}
	return { turn, settled, cancel, offer, stream, ready: ready.promise, accept: () => evidence?.accepted() };
}

const acceptance = () => service.getSummary(taskId)?.agentConversationPromptSubmissionAcceptance;
const outstanding = () =>
	service
		.listMessages(taskId)
		.flatMap((m) => (m.meta?.userDecision && !m.meta.userDecision.resolvedOutcome ? [m.meta.userDecision] : []));
function expectReceipt() {
	const summary = service.getSummary(taskId);
	if (!summary) throw new Error("Missing summary");
	expect(resolveSessionFacets(summary)).toMatchObject({ userTurnKind: "needs_input", turnOwner: "user" });
	expect(outstanding()).toHaveLength(1);
	expect(acceptance()?.status).toBe("unconfirmed");
}

describe.each(["antigravity", "claude", "codex"] as const)("%s 原生投递回执", (agentId) => {
	it("流式输出和服务端取消不能确认接受，重复中断保留核对入口", async () => {
		const t = await start(agentId);
		t.stream();
		expect(acceptance()?.status).toBe("pending");
		expect(t.settled).not.toHaveBeenCalled();
		t.turn.resolve({ stopReason: "cancelled" });
		await t.ready;
		expect(t.settled).toHaveBeenCalledExactlyOnceWith(false);
		expectReceipt();
		const id = outstanding()[0].decisionId;
		await service.cancelTaskTurn(taskId);
		await service.abortTaskSession(taskId);
		expectReceipt();
		expect(outstanding()[0].decisionId).toBe(id);
		expect(t.cancel).not.toHaveBeenCalled();
		await expect(service.answerUserDecision(taskId, id, { outcome: "selected", optionId: "abandon" })).resolves.toBe(
			true,
		);
		expect(acceptance()).toBeNull();
		expect(outstanding()).toHaveLength(0);
	});
	it("用户中断后的迟到消息和完成回包不确认，finally 恢复核对入口", async () => {
		const t = await start(agentId);
		t.stream();
		await service.cancelTaskTurn(taskId);
		t.stream();
		t.accept();
		t.turn.resolve({ stopReason: "end_turn" });
		await t.ready;
		expect(t.settled).toHaveBeenCalledExactlyOnceWith(false);
		expectReceipt();
	});
	it("异步取消通知返回前出现的核对入口保留待答状态", async () => {
		const t = await start(agentId);
		t.cancel.mockImplementationOnce(async () => {
			t.offer();
		});
		await service.abortTaskSession(taskId);
		expectReceipt();
		t.turn.resolve({ stopReason: "cancelled" });
		await t.ready;
		expectReceipt();
	});
	it("仅显式原生回执确认一次，之后的完成回调不重复投递", async () => {
		const t = await start(agentId);
		t.stream();
		expect(t.settled).not.toHaveBeenCalled();
		t.accept();
		t.turn.resolve({ stopReason: "end_turn" });
		await t.ready;
		expect(acceptance()?.status).toBe("accepted");
		expect(t.settled).toHaveBeenCalledExactlyOnceWith(true);
		expect(outstanding()).toHaveLength(0);
	});
});
it("Codex 先到流式输出后 turn/start 落盘失败，禁止提前通知 Queue 已送达", async () => {
	const t = await start("codex");
	t.stream();
	expect(acceptance()?.status).toBe("pending");
	expect(t.settled).not.toHaveBeenCalled();
	t.turn.reject(new Error("turn/start 回执保存失败"));
	await t.ready;
	expect(acceptance()?.status).toBe("unconfirmed");
	expect(t.settled).toHaveBeenCalledExactlyOnceWith(false);
});
it("OMP 继续以协议输出确认输入", async () => {
	const t = await start("omp");
	t.stream();
	expect(acceptance()?.status).toBe("accepted");
	expect(t.settled).toHaveBeenCalledExactlyOnceWith(true);
	t.turn.resolve({ stopReason: "end_turn" });
	await t.ready;
});
