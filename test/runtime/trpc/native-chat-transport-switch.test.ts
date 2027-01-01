import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	currentNativeChatSwitch,
	dispatchUnlessSwitching,
	reserveNativeChatSwitch,
	switchReadiness,
} from "../../../src/agent-conversation/native-chat-switch-guard";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { projectLegacyState } from "../../../src/core/session-activity";
import { nativeSwitchAvailability, switchLocalConversation } from "../../../src/trpc/native-chat-transport-switch";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../../utilities/task-mutation-intent-for-test-fixture";

// 只模拟持久化与进程边界。通道选择、回合交棒、登记互斥和提交时的卡片校验使用真实实现。
const ports = vi.hoisted(() => ({
	load: vi.fn(),
	mutate: vi.fn(),
	queue: vi.fn(),
	decisions: vi.fn(),
	source: vi.fn(),
	availability: vi.fn(),
	supersede: vi.fn(),
}));
vi.mock("../../../src/state/workspace-state", () => ({
	loadPersistedWorkspaceStateById: ports.load,
	mutateWorkspaceState: ports.mutate,
}));
vi.mock("../../../src/agent-conversation/codex-native-chat-switch", () => ({ readCodexSwitchSource: ports.source }));
vi.mock("../../../src/agent-conversation/native-chat-availability", () => ({
	getNativeChatAvailability: ports.availability,
}));
vi.mock("../../../src/state/queued-task-prompt-delivery-store", () => ({
	readWorkspaceQueuedTaskPromptDeliverySnapshot: ports.queue,
}));
vi.mock("../../../src/state/agent-raised-pending-user-decision-store", () => ({
	readAgentRaisedPendingUserDecisions: ports.decisions,
	isOpenAgentRaisedPendingUserDecision: (item: { open: boolean }) => item.open,
}));
vi.mock("../../../src/state/agent-session-reclamation-deadline-store", () => ({
	supersedeAgentSessionRetentionDeadlinesForTask: ports.supersede,
}));

const workspaceId = "local-switch";
const scope = { workspaceId, workspacePath: "/fixture/repository" };
const taskId = "a0001";
const tui = "pty_terminal";
const gui = "codex_app_server_subprocess";
const boundary = {
	nativeSessionId: "816dc93e-7893-4b66-ac85-ce9473a71570",
	transcriptPath: "/fixture/history.jsonl",
	account: "local",
	lastTurnId: "turn-4",
	mode: "plan" as const,
	model: "fixture",
	effort: null,
};
type Channel = typeof tui | typeof gui;
type SwitchArgs = Parameters<typeof switchLocalConversation>[0];
type Mark = NonNullable<RuntimeBoardCard["sessionTransportSwitch"]>;

function summary(
	transport: Channel,
	status: "ready" | "running" | "stopped" | "permission" = "ready",
): RuntimeTaskSessionSummary {
	const facets =
		status === "running"
			? ({ turnOwner: "agent", userTurnKind: null, liveness: "live" } as const)
			: ({
					turnOwner: "user",
					userTurnKind: status === "permission" ? "permission" : "review",
					liveness: status === "stopped" ? "exited" : "live",
				} as const);
	return {
		...facets,
		state: projectLegacyState(facets),
		taskId,
		agentId: "codex",
		sessionTransport: transport,
		workspacePath: "/fixture/worktree",
		pid: status === "stopped" ? null : 42,
		startedAt: 1,
		updatedAt: 100,
		lastOutputAt: 95,
		reviewReason: status === "running" ? null : "hook",
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		agentResponseGenerationTurnSequence: 4,
		runtimeSessionIncarnationId: status === "stopped" ? null : "source",
		lastAgentConversationUserHandoffObservation:
			status === "running"
				? null
				: { turnSequence: 4, observedAtMs: 100, signalConfidence: "harness_turn_complete" },
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: boundary.nativeSessionId,
			transcriptPath: boundary.transcriptPath,
			observedAt: 20,
		},
		mode: "plan",
	};
}

function fixture(from: Channel = tui, status: Parameters<typeof summary>[1] = "ready", orphan?: Mark) {
	const target = from === tui ? gui : tui;
	let source = summary(from, status);
	const next = { ...summary(target), runtimeSessionIncarnationId: "target", pid: 52 };
	let live: Channel | null = status === "stopped" ? null : from;
	const card = {
		id: taskId,
		agentId: "codex",
		title: "切换界面",
		prompt: "不可重发的原始问题",
		baseRef: "main",
		worktreeMode: "branch",
		createdAt: 1,
		updatedAt: 1,
		initialSessionTransport: from === gui ? gui : undefined,
		sessionTransportSwitch: orphan,
		taskAgentPermissionMode: "ask_for_every_tool_use",
	} as RuntimeBoardCard;
	let state = { board: { columns: [{ id: "in_progress", cards: [card] }] }, sessions: { [taskId]: source } };
	const current = () => state.board.columns[0].cards[0];
	const phases: string[] = [];
	ports.load.mockImplementation(async () => state);
	ports.mutate.mockImplementation(
		async (
			_path: string,
			_intent: unknown,
			mutate: (input: typeof state) => Partial<typeof state> & { value: boolean },
		) => {
			const change = mutate(state);
			state = { ...state, ...change };
			phases.push(current().sessionTransportSwitch?.phase ?? "cleared");
			return { saved: true, value: change.value };
		},
	);
	const afterLaunch = vi.fn();
	const observers = new Set<(s: RuntimeTaskSessionSummary) => void>();
	const onSummary = (listener: (s: RuntimeTaskSessionSummary) => void) => {
		observers.add(listener);
		return () => observers.delete(listener);
	};
	const emit = (value: RuntimeTaskSessionSummary) => {
		if (value.taskId === taskId) source = value;
		for (const observer of observers) observer(value);
	};
	const stop = vi.fn(async () => {
		live = null;
		return { processExitConfirmed: true };
	});
	const occupancy = vi.fn(async () => ({ hasUncommittedInput: false, screenReadingSaysNonEmpty: false }));
	const terminal = {
		hasLiveTaskSession: () => live === tui,
		getSummary: () => (from === tui ? source : live === tui ? next : null),
		onSummary,
		stopTaskSessionAndConfirmExit: stop,
		resolveTaskTerminalInputBoxOccupancy: occupancy,
		hydrateFromRecord: vi.fn(),
		applyAgentNativeConversationSessionIdentity: vi.fn(),
	};
	const chat = {
		hasLiveTaskSession: () => live === gui,
		getSummary: () => (from === gui ? source : live === gui ? next : null),
		onSummary,
		stopTaskSession: stop,
		discardTaskSessionLedgerEntry: vi.fn(),
	};
	const start = vi.fn(async (_scope: unknown, _body: unknown, check: () => Promise<void>) => {
		await check();
		if (live !== null) throw new Error("双写");
		live = target;
		state.sessions[taskId] = next;
		afterLaunch();
		return { ok: true, summary: next };
	});
	let settle!: () => void;
	const dispatched = new Promise<void>((resolve) => {
		settle = resolve;
	});
	const retry = vi.fn(() => settle());
	const run = (options: Partial<SwitchArgs["body"]> = {}) =>
		switchLocalConversation({
			scope,
			card: current(),
			agentId: "codex",
			body: { taskId, targetSessionTransport: target, ...options },
			terminal: terminal as unknown as SwitchArgs["terminal"],
			chat: chat as unknown as SwitchArgs["chat"],
			intent: TASK_MUTATION_INTENT_FOR_TEST_FIXTURE,
			runtimeApi: { startTaskSession: start } as unknown as SwitchArgs["runtimeApi"],
			deps: { requestDispatchAfterSwitch: retry },
		});
	return {
		run,
		afterLaunch,
		start,
		stop,
		occupancy,
		emit,
		observers,
		current,
		phases,
		retry,
		dispatched,
		target,
		next,
		stored: () => state.sessions[taskId],
	};
}

beforeEach(() => {
	vi.resetAllMocks();
	ports.queue.mockResolvedValue({ entriesByTaskId: {} });
	ports.decisions.mockResolvedValue([]);
	ports.source.mockResolvedValue(boundary);
	ports.availability.mockResolvedValue(null);
});
afterEach(() => currentNativeChatSwitch(workspaceId, taskId)?.cancel());

describe("同一 Codex 主会话切换界面", () => {
	it.each([tui, gui] as const)("从 %s 退出后按原线程接管，保留 Plan、创建快照和 Queue", async (from) => {
		const f = fixture(from);
		const initial = f.current().initialSessionTransport;
		expect(await f.run()).toMatchObject({ ok: true, priorAgentSessionStopped: true, summary: f.next });
		expect(f.stop).toHaveBeenCalledBefore(f.start);
		expect(f.start).toHaveBeenCalledOnce();
		expect(f.start.mock.calls[0][1]).toMatchObject({
			taskId,
			agentId: "codex",
			prompt: "",
			startInPlanMode: true,
			requestedAgentSessionTransport: f.target,
			priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" },
		});
		expect(f.phases).toEqual(["waiting", "switching", "cleared"]);
		expect(f.current().initialSessionTransport).toBe(initial);
		expect(f.current().resumeSessionTransport).toBe(f.target);
		expect(f.stored()).toEqual(f.next);
		expect(f.retry).toHaveBeenCalledOnce();
		expect(currentNativeChatSwitch(workspaceId, taskId)).toBeUndefined();
	});
	it("已停止的原线程无需再停进程，接回时不启动自动投递", async () => {
		const f = fixture(tui, "stopped");
		expect(await f.run()).toMatchObject({ ok: true, summary: f.next });
		expect(f.stop).not.toHaveBeenCalled();
		expect(f.retry).not.toHaveBeenCalled();
	});
	it("忙时仅预约，其他任务、缺少交棒证据与审批往返均不能触发，真实交棒只切一次", async () => {
		const f = fixture(tui, "running");
		expect(await f.run()).toMatchObject({ ok: true, waiting: true, priorAgentSessionStopped: false });
		f.emit({ ...summary(tui), taskId: "other" });
		f.emit({ ...summary(tui), lastAgentConversationUserHandoffObservation: null });
		f.emit({
			...summary(tui),
			lastAgentConversationUserHandoffObservation: {
				turnSequence: 3,
				observedAtMs: 50,
				signalConfidence: "harness_turn_complete",
			},
		});
		f.emit(summary(tui, "permission"));
		expect(f.stop).not.toHaveBeenCalled();
		expect(f.current().sessionTransportSwitch?.phase).toBe("waiting");
		const dispatch = vi.fn(async () => {});
		await dispatchUnlessSwitching(workspaceId, taskId, dispatch);
		expect(dispatch).not.toHaveBeenCalled();
		f.emit(summary(tui));
		f.emit(summary(tui));
		await f.dispatched;
		expect(f.observers.size).toBe(0);
		expect(f.start).toHaveBeenCalledOnce();
		await dispatchUnlessSwitching(workspaceId, taskId, dispatch);
		expect(dispatch).toHaveBeenCalledOnce();
	});
	it("只允许撤销同一次预约，迟到的通知不再触发", async () => {
		const f = fixture(gui, "running");
		await f.run();
		const switchId = f.current().sessionTransportSwitch?.id;
		await expect(f.run({ action: "cancel", switchId: "stale" })).rejects.toThrow();
		await expect(f.run({ switchId })).rejects.toThrow();
		expect(await f.run({ action: "cancel", switchId })).toMatchObject({ ok: true, priorAgentSessionStopped: false });
		f.emit(summary(gui));
		expect(f.observers.size).toBe(0);
		expect(f.current().sessionTransportSwitch).toBeUndefined();
		expect(f.start).not.toHaveBeenCalled();
		expect(f.retry).toHaveBeenCalledOnce();
	});
	it.each(["waiting", "switching"] as const)("重启后 %s 孤立标记不能自动接管，仅允许按 ID 清理", async (phase) => {
		const f = fixture(tui, "ready", { phase, id: "old", targetSessionTransport: gui, sourceGeneration: "source" });
		expect(currentNativeChatSwitch(workspaceId, taskId)).toBeUndefined();
		await expect(f.run({ switchId: "old" })).rejects.toThrow();
		await f.run({ action: "cancel", switchId: "old" });
		expect(f.current().sessionTransportSwitch).toBeUndefined();
		expect(f.stop).not.toHaveBeenCalled();
		expect(f.start).not.toHaveBeenCalled();
	});
	it.each(["claimed_for_dispatch", "handed_to_transport"])("投递状态 %s 时不得停原会话", async (deliveryState) => {
		const f = fixture();
		ports.queue.mockResolvedValue({ entriesByTaskId: { [taskId]: [{ deliveryState }] } });
		await expect(f.run()).rejects.toThrow(/投递/);
		expect(f.stop).not.toHaveBeenCalled();
		expect(f.phases).toEqual([]);
	});
	it("按会话归属检查待答，停止前再检查一次", async () => {
		const f = fixture();
		ports.decisions
			.mockResolvedValueOnce([{ open: true, taskId, binding: { conversationSessionId: "peer" } }])
			.mockResolvedValue([{ open: true, taskId: "other", binding: { conversationSessionId: taskId } }]);
		expect(await f.run()).toMatchObject({ ok: false, priorAgentSessionStopped: false });
		expect(f.stop).not.toHaveBeenCalled();
		expect(f.current().sessionTransportSwitch?.phase).toBe("failed");
		expect(f.retry).not.toHaveBeenCalled();
	});
	it("未确认输入、已停止但仍在等回执、执行代次变化均阻止接管", () => {
		const initial = summary(gui);
		const receipt = { attemptedAtMs: 95, runtimeSessionIncarnationId: "source" };
		expect(() =>
			switchReadiness(
				initial,
				{ ...initial, agentConversationPromptSubmissionAcceptance: { ...receipt, status: "unconfirmed" } },
				true,
			),
		).toThrow(/送达/);
		const stopped = summary(gui, "stopped");
		expect(() =>
			switchReadiness(
				stopped,
				{ ...stopped, agentConversationPromptSubmissionAcceptance: { ...receipt, status: "pending" } },
				false,
			),
		).toThrow(/送达/);
		expect(() => switchReadiness(initial, { ...initial, runtimeSessionIncarnationId: "another" }, true)).toThrow(
			/身份/,
		);
	});
	it("预检期间原回合已推进或终端有草稿，保留原进程与通道", async () => {
		const f = fixture();
		f.occupancy.mockImplementationOnce(async () => {
			f.emit({ ...summary(tui), agentResponseGenerationTurnSequence: 5 });
			return { hasUncommittedInput: false, screenReadingSaysNonEmpty: false };
		});
		expect(await f.run()).toMatchObject({ ok: false, priorAgentSessionStopped: false });
		f.occupancy.mockResolvedValue({ hasUncommittedInput: true, screenReadingSaysNonEmpty: true });
		expect(await f.run({ switchId: f.current().sessionTransportSwitch?.id })).toMatchObject({ ok: false });
		expect(f.stop).not.toHaveBeenCalled();
		expect(f.current().resumeSessionTransport).toBeUndefined();
	});
	it("终端退出未确认时禁止开启目标进程", async () => {
		const f = fixture();
		f.stop.mockResolvedValue({ processExitConfirmed: false });
		expect(await f.run()).toMatchObject({ ok: false, priorAgentSessionStopped: false });
		expect(f.start).not.toHaveBeenCalled();
		expect(f.current().sessionTransportSwitch?.phase).toBe("failed");
	});
	it("退出前后原生回合变化，禁止自动回滚、重发或改动续接通道", async () => {
		const f = fixture();
		ports.source.mockResolvedValueOnce(boundary).mockResolvedValueOnce({ ...boundary, lastTurnId: "turn-5" });
		expect(await f.run()).toMatchObject({ ok: false, priorAgentSessionStopped: true });
		expect(f.start).not.toHaveBeenCalled();
		expect(f.current().resumeSessionTransport).toBeUndefined();
		expect(f.current().sessionTransportSwitch?.phase).toBe("failed");
		expect(f.retry).not.toHaveBeenCalled();
	});
	it("目标开在其他线程时不提交错误身份或唤醒队列", async () => {
		const f = fixture(gui);
		f.start.mockResolvedValueOnce({
			ok: true,
			summary: {
				...f.next,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "codex" as const,
					observedAt: 20,
					transcriptPath: boundary.transcriptPath,
					nativeSessionId: "other",
				},
			},
		});
		expect(await f.run()).toMatchObject({ ok: false, priorAgentSessionStopped: true });
		expect(f.stored().sessionTransport).toBe(gui);
		expect(f.current().resumeSessionTransport).toBeUndefined();
		expect(f.retry).not.toHaveBeenCalled();
		expect(f.start).toHaveBeenCalledOnce();
		expect(f.current().sessionTransportSwitch?.phase).toBe("failed");
	});
	it("验证阶段失败，去除目标账本且仅恢复来源通道，重试可接回", async () => {
		const f = fixture(gui);
		ports.source.mockResolvedValueOnce(boundary).mockResolvedValueOnce({ ...boundary, mode: "default" });
		expect(await f.run()).toMatchObject({ ok: false });
		expect(f.stored()).toMatchObject({ sessionTransport: gui, pid: null });
		expect(f.current().resumeSessionTransport).toBeUndefined();
		expect(await f.run({ switchId: f.current().sessionTransportSwitch?.id })).toMatchObject({ ok: true });
	});
	it("切换尚未停源进程时失败，返回后重新检查队列", async () => {
		const f = fixture(tui);
		f.occupancy.mockResolvedValueOnce({ hasUncommittedInput: true, screenReadingSaysNonEmpty: true });
		await f.run();
		await f.run({ action: "cancel", switchId: f.current().sessionTransportSwitch?.id });
		expect(f.retry).toHaveBeenCalledOnce();
		expect(f.stop).not.toHaveBeenCalled();
	});
	it("Stop 落在启动之后、收到回执之前，回收本次拉起的进程", async () => {
		const f = fixture(gui);
		f.afterLaunch.mockImplementationOnce(() => currentNativeChatSwitch(workspaceId, taskId)?.cancel());
		expect(await f.run()).toMatchObject({ ok: false });
		expect(f.stop).toHaveBeenCalledTimes(2);
		expect(f.retry).not.toHaveBeenCalled();
	});
	it("未确认目标进程退出时阻止重试和返回，保持队列关闭", async () => {
		const f = fixture(gui);
		ports.source.mockResolvedValueOnce(boundary).mockResolvedValueOnce({ ...boundary, mode: "default" });
		const stop = f.stop.getMockImplementation();
		if (!stop) throw new Error("缺少模拟停止");
		f.stop.mockImplementationOnce(stop).mockImplementationOnce(async () => ({ processExitConfirmed: false }));
		expect(await f.run()).toMatchObject({ ok: false });
		const mark = f.current().sessionTransportSwitch;
		expect(mark?.requiresStop).toBe(true);
		await expect(f.run({ action: "cancel", switchId: mark?.id })).rejects.toThrow(/停止/);
		await expect(f.run({ action: "switch", switchId: mark?.id })).rejects.toThrow(/停止/);
		expect(f.retry).not.toHaveBeenCalled();
	});
	it("双击时只有一方获得执行权，已开始接管后不接受撤销", async () => {
		const f = fixture();
		let release!: () => void;
		let entered!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		f.occupancy.mockImplementationOnce(async () => {
			entered();
			await gate;
			return { hasUncommittedInput: false, screenReadingSaysNonEmpty: false };
		});
		const switching = f.run();
		await started;
		try {
			const switchId = f.current().sessionTransportSwitch?.id;
			await expect(f.run()).rejects.toThrow();
			await expect(f.run({ switchId, action: "cancel" })).rejects.toThrow();
		} finally {
			release();
		}
		expect((await switching).ok).toBe(true);
		expect(f.start).toHaveBeenCalledOnce();
	});
	it("投递先占用时只阻止同一项目同一任务，异常也会释放占用", async () => {
		await expect(
			dispatchUnlessSwitching(workspaceId, taskId, async () => {
				expect(() => reserveNativeChatSwitch(workspaceId, taskId, gui)).toThrow(/投递/);
				const dispatch = vi.fn(async () => {});
				await dispatchUnlessSwitching(workspaceId, taskId, dispatch);
				await dispatchUnlessSwitching("other", taskId, dispatch);
				await dispatchUnlessSwitching(workspaceId, "other", dispatch);
				expect(dispatch).toHaveBeenCalledTimes(2);
				throw new Error("delivery failed");
			}),
		).rejects.toThrow("delivery failed");
		const old = reserveNativeChatSwitch(workspaceId, taskId, gui);
		old.cancel();
		const current = reserveNativeChatSwitch(workspaceId, taskId, gui);
		old.cancel();
		expect(currentNativeChatSwitch(workspaceId, taskId)).toBe(current);
	});
	it("未验收的其他 Agent 与交接后的主会话不展示切换能力", async () => {
		const f = fixture();
		expect(await nativeSwitchAvailability(scope, taskId, "claude")).toBeTruthy();
		f.current().mainTaskConversationSessionId = "peer";
		expect(await nativeSwitchAvailability(scope, taskId, "codex")).toBeTruthy();
		expect(ports.availability).not.toHaveBeenCalled();
	});
});
