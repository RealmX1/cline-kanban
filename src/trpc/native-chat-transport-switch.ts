import type { AcpTaskSessionService } from "../acp-client-session/acp-task-session-service";
import { readCodexSwitchSource } from "../agent-conversation/codex-native-chat-switch";
import { getNativeChatAvailability } from "../agent-conversation/native-chat-availability";
import {
	currentNativeChatSwitch,
	reserveNativeChatSwitch,
	switchReadiness,
} from "../agent-conversation/native-chat-switch-guard";
import { getNativeChatTransport } from "../core/agent-session-transport-selection";
import type {
	RuntimeAgentId,
	RuntimeAgentSessionTransportSwitchRequest,
	RuntimeAgentSessionTransportSwitchResponse,
	RuntimeBoardCard,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { createPriorAgentConversationResumption } from "../core/prior-agent-conversation-resumption";
import { mergeSummaryWithFacets } from "../core/session-activity";
import { getTaskColumnId } from "../core/task-board-mutations";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import {
	isOpenAgentRaisedPendingUserDecision,
	readAgentRaisedPendingUserDecisions,
} from "../state/agent-raised-pending-user-decision-store";
import { supersedeAgentSessionRetentionDeadlinesForTask } from "../state/agent-session-reclamation-deadline-store";
import {
	isNonTerminalQueuedTaskPromptDeliveryState,
	readWorkspaceQueuedTaskPromptDeliverySnapshot,
} from "../state/queued-task-prompt-delivery-store";
import { loadPersistedWorkspaceStateById, mutateWorkspaceState } from "../state/workspace-state";
import type { TerminalSessionManager } from "../terminal/session-manager";
import type { RuntimeTrpcContext, RuntimeTrpcWorkspaceScope } from "./app-router";
import type { CreateRuntimeApiDependencies } from "./runtime-api";

type Scope = RuntimeTrpcWorkspaceScope;
type Intent = Parameters<typeof mutateWorkspaceState>[1];
type Dependencies = Pick<
	CreateRuntimeApiDependencies,
	"broadcastRuntimeWorkspaceStateUpdated" | "requestDispatchAfterSwitch"
>;
type Switch = NonNullable<RuntimeBoardCard["sessionTransportSwitch"]>;

function assertMain(card: RuntimeBoardCard, agentId: RuntimeAgentId) {
	if (
		resolveMainTaskConversationSessionId(card) !== card.id ||
		card.taskAgentSessionInitialization ||
		card.parentSessionId ||
		(card.mostRecentlyLaunchedAgentSessionAgentId ?? card.agentId ?? agentId) !== agentId ||
		(card.taskMainSessionHandover && card.taskMainSessionHandover.status !== "cancelled")
	)
		throw new Error("仅支持原始本机主会话，交接和分支任务不可切换。");
}
export async function nativeSwitchAvailability(scope: Scope, taskId: string, agentId: RuntimeAgentId) {
	if (agentId !== "codex") return "此 Agent 的双向续接尚未通过实机验证。";
	const { board, sessions } = await loadPersistedWorkspaceStateById(scope.workspaceId);
	const card = board.columns.flatMap((c) => c.cards).find((c) => c.id === taskId);
	if (!card || !["in_progress", "review"].includes(getTaskColumnId(board, taskId) ?? ""))
		return "当前任务状态不允许切换。";
	try {
		assertMain(card, agentId);
	} catch {
		return "仅支持本机原始主会话。";
	}
	if (!sessions[taskId]?.agentNativeConversationSessionIdentity?.nativeSessionId) return "等待确认原生会话身份。";
	return getNativeChatAvailability(agentId, scope.workspacePath);
}

async function persist(
	scope: Scope,
	card: RuntimeBoardCard,
	deps: Dependencies,
	intent: Intent,
	expectedId: string | undefined,
	change?: Switch,
	summary?: RuntimeTaskSessionSummary,
	canRestore?: (saved?: RuntimeTaskSessionSummary) => boolean,
) {
	await mutateWorkspaceState(scope.workspacePath, intent, (state) => {
		const original = state.board.columns.flatMap((c) => c.cards).find((c) => c.id === card.id);
		if (!original || original.createdAt !== card.createdAt || original.sessionTransportSwitch?.id !== expectedId)
			throw new Error("切换请求已失效。");
		if (canRestore && !canRestore(state.sessions[card.id])) throw new Error("切换期间出现新会话，保留当前执行者。");
		if (change?.phase === "waiting" && currentNativeChatSwitch(scope.workspaceId, card.id)?.id !== change.id)
			throw new Error("切换已取消。");
		if (change?.phase !== "failed" && (change || summary) && !canRestore) {
			assertMain(original, card.mostRecentlyLaunchedAgentSessionAgentId ?? card.agentId ?? "codex");
			if (
				!["in_progress", "review"].includes(getTaskColumnId(state.board, card.id) ?? "") ||
				original.taskAgentPermissionMode !== card.taskAgentPermissionMode ||
				original.resumeSessionTransport !== card.resumeSessionTransport
			)
				throw new Error("任务或权限已变化。");
		}
		const updated = { ...original, updatedAt: Date.now(), sessionTransportSwitch: change };
		if (summary && !change && !canRestore) updated.resumeSessionTransport = summary.sessionTransport;
		const columns = state.board.columns.map((c) => ({
			...c,
			cards: c.cards.map((item) => (item === original ? updated : item)),
		}));
		return {
			board: { ...state.board, columns },
			...(summary ? { sessions: { ...state.sessions, [card.id]: summary } } : {}),
			value: true,
		};
	});
	void deps.broadcastRuntimeWorkspaceStateUpdated?.(scope.workspaceId, scope.workspacePath);
}
export async function clearLocalSwitch(scope: Scope, card: RuntimeBoardCard, deps: Dependencies, intent: Intent) {
	if (!card.sessionTransportSwitch) return;
	await persist(scope, card, deps, intent, card.sessionTransportSwitch.id);
}

async function assertNoPendingWrites(workspaceId: string, taskId: string, leavingGui = false) {
	const queue = await readWorkspaceQueuedTaskPromptDeliverySnapshot(workspaceId);
	if (
		queue.entriesByTaskId[taskId]?.some(
			(e) =>
				(leavingGui && isNonTerminalQueuedTaskPromptDeliveryState(e.deliveryState)) ||
				e.deliveryState === "claimed_for_dispatch" ||
				e.deliveryState === "handed_to_transport",
		)
	)
		throw new Error("有待确认的投递，请稍后重试。");
	const pending = await readAgentRaisedPendingUserDecisions(workspaceId, { requireCompleteRead: true });
	if (
		pending.some(
			(p) => (p.binding?.conversationSessionId ?? p.taskId) === taskId && isOpenAgentRaisedPendingUserDecision(p),
		)
	)
		throw new Error("请先完成当前会话的审批或回答。");
}

export async function switchLocalConversation({
	scope,
	card,
	agentId,
	body,
	chat,
	terminal,
	intent,
	runtimeApi,
	deps,
}: {
	scope: Scope;
	card: RuntimeBoardCard;
	agentId: RuntimeAgentId;
	body: RuntimeAgentSessionTransportSwitchRequest;
	chat: AcpTaskSessionService;
	terminal: TerminalSessionManager;
	intent: Intent;
	runtimeApi: RuntimeTrpcContext["runtimeApi"];
	deps: Dependencies;
}): Promise<RuntimeAgentSessionTransportSwitchResponse> {
	const { workspaceId } = scope;
	const { taskId, targetSessionTransport: target } = body;
	const previous = card.sessionTransportSwitch;
	const retryQueue = () => deps.requestDispatchAfterSwitch?.(workspaceId, taskId);
	const old = currentNativeChatSwitch(workspaceId, taskId);
	const terminalLive = () => terminal.hasLiveTaskSession(taskId);
	const chatLive = () => chat.hasLiveTaskSession(taskId);
	const originalLive = () => {
		if (!previous || (!terminalLive() && !chatLive())) return false;
		const toTerminal = previous.targetSessionTransport === "pty_terminal";
		const liveSource = toTerminal ? chat.getSummary(taskId) : terminal.getSummary(taskId);
		if (
			(toTerminal ? terminalLive() : chatLive()) ||
			!previous.sourceGeneration ||
			liveSource?.runtimeSessionIncarnationId !== previous.sourceGeneration
		)
			throw new Error("执行者身份不明，请先停止任务。");
		return true;
	};
	if (previous?.requiresStop) throw new Error("目标进程尚未确认退出，请先停止任务。");
	if (previous && body.action !== "cancel") originalLive();
	if (body.action === "cancel") {
		if (!previous || body.switchId !== previous.id || old?.phase === "switching" || (old && old.id !== previous.id))
			throw new Error("切换已执行或预约已变化。");
		const resumeQueue = originalLive();
		old?.cancel();
		await clearLocalSwitch(scope, card, deps, intent);
		if (resumeQueue) retryQueue();
		return { ok: true, summary: null, priorAgentSessionStopped: false };
	}
	if (old || previous?.id !== body.switchId || (previous && previous.phase !== "failed"))
		throw new Error("已有预约，请先核对或撤销。");
	const reason = await nativeSwitchAvailability(scope, taskId, agentId);
	if (reason) throw new Error(reason);
	const persisted = (await loadPersistedWorkspaceStateById(workspaceId)).sessions[taskId];
	const current = () =>
		chatLive() ? chat.getSummary(taskId) : terminalLive() ? terminal.getSummary(taskId) : persisted;
	const initial = current();
	if (
		!initial ||
		initial.agentId !== agentId ||
		initial.taskId !== card.id ||
		!initial.agentNativeConversationSessionIdentity ||
		(chatLive() && terminalLive())
	)
		throw new Error("原生会话归属不明。");
	const originalIdentity = initial.agentNativeConversationSessionIdentity;
	const fromGui = initial.sessionTransport === getNativeChatTransport(agentId);
	if (target !== (fromGui ? "pty_terminal" : getNativeChatTransport(agentId)))
		throw new Error("请求与当前通道不一致。");
	const live = fromGui ? chatLive : terminalLive;
	const liveAfterSwitch = () => (fromGui ? terminalLive() && !chatLive() : chatLive() && !terminalLive());
	const wasLive = live();
	const waiting = switchReadiness(initial, initial, wasLive) === "waiting";
	if (!waiting) await assertNoPendingWrites(workspaceId, taskId, fromGui);
	const lock = reserveNativeChatSwitch(workspaceId, taskId, target);
	const id = lock.id;
	let unsub: (() => void) | undefined;
	const release = lock.cancel;
	let cancelled = false;
	lock.cancel = () => {
		unsub?.();
		if (lock.phase === "switching") cancelled = true;
		else release();
	};
	const active = () => currentNativeChatSwitch(workspaceId, taskId) === lock;
	const check = () => {
		if (cancelled || !active()) throw new Error("切换已取消。");
	};
	const record = (phase: Switch["phase"], error?: string) => ({
		id,
		sourceGeneration: initial.runtimeSessionIncarnationId,
		targetSessionTransport: target,
		phase,
		error,
	});
	let stopped = false;
	let targetGeneration: string | null | undefined;
	let taking = false;
	let attempted = false;
	let lastSource = initial;
	const take = async (): Promise<RuntimeAgentSessionTransportSwitchResponse> => {
		taking = true;
		try {
			check();
			const source = current();
			if (
				!source ||
				(terminalLive() && chatLive()) ||
				live() !== wasLive ||
				switchReadiness(initial, source, wasLive) !== "ready"
			)
				throw new Error("原会话尚未交棒。");
			lastSource = source;
			lock.phase = "switching";
			unsub?.();
			await persist(scope, card, deps, intent, id, record("switching"));
			await assertNoPendingWrites(workspaceId, taskId, fromGui);
			const proof =
				wasLive && !fromGui ? await readCodexSwitchSource(workspaceId, card.createdAt, source, true) : undefined;
			if (proof) {
				const input = await terminal.resolveTaskTerminalInputBoxOccupancy(taskId);
				if (!input || input.hasUncommittedInput || input.screenReadingSaysNonEmpty !== false)
					throw new Error("请确认原终端输入框为空。");
			}
			check();
			const latest = current();
			if (
				!latest ||
				(terminalLive() && chatLive()) ||
				live() !== wasLive ||
				switchReadiness(source, latest, wasLive) !== "ready" ||
				source.agentResponseGenerationTurnSequence !== latest.agentResponseGenerationTurnSequence
			)
				throw new Error("原会话已推进，请重试。");
			if (wasLive) {
				if (fromGui) await chat.stopTaskSession(taskId, true);
				else if (!(await terminal.stopTaskSessionAndConfirmExit(taskId)).processExitConfirmed)
					throw new Error("原终端尚未确认退出。");
			}
			stopped = true;
			check();
			const boundary = await readCodexSwitchSource(workspaceId, card.createdAt, source);
			if (
				proof &&
				(proof.account !== boundary.account ||
					proof.lastTurnId !== boundary.lastTurnId ||
					proof.transcriptPath !== boundary.transcriptPath)
			)
				throw new Error("终端退出期间原生回合已变化。");
			check();
			lock.source = proof ?? boundary;
			await supersedeAgentSessionRetentionDeadlinesForTask(workspaceId, taskId, Date.now());
			check();
			if (!terminal.getSummary(taskId)) terminal.hydrateFromRecord({ [taskId]: source });
			terminal.applyAgentNativeConversationSessionIdentity(taskId, {
				...originalIdentity,
				transcriptPath: boundary.transcriptPath,
			});
			if (fromGui) chat.discardTaskSessionLedgerEntry(taskId);
			const settings = source.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings;
			attempted = true;
			const result = await runtimeApi.startTaskSession(
				scope,
				{
					taskId,
					workspaceTaskId: taskId,
					agentId,
					taskTitle: card.title,
					prompt: "",
					baseRef: card.baseRef,
					worktreeMode: card.worktreeMode,
					taskAgentPermissionMode: settings?.taskAgentPermissionMode ?? card.taskAgentPermissionMode,
					codexReasoningEffortOverride: lock.source.effort ?? undefined,
					terminalAgentModelOverrideSettings: { agentId: "codex", modelId: lock.source.model },
					taskConversationSessionMetadata: source.taskConversationSessionMetadata,
					taskConversationMode: card.taskConversationMode,
					startInPlanMode: lock.source.mode === "plan",
					requestedAgentSessionTransport: target,
					priorAgentConversationResumption: createPriorAgentConversationResumption(
						"agent_session_transport_channel_switch",
					),
				},
				async () => check(),
				undefined,
				{ kind: "existing_session_resume", reason: "agent_session_transport_switch" },
			);
			const next = result.summary;
			targetGeneration = next?.runtimeSessionIncarnationId;
			check();
			if (
				!result.ok ||
				!next ||
				next.sessionTransport !== target ||
				next.agentId !== agentId ||
				next.agentNativeConversationSessionIdentity?.nativeSessionId !== boundary.nativeSessionId ||
				next.taskId !== taskId
			)
				throw new Error("目标通道未接回原线程。");
			if (fromGui) {
				// 创建 PTY 早于控制 socket 就绪。只等待这一代宿主接回指定 ID，期间不重发输入。
				const deadline = Date.now() + 20000;
				const verifyTerminal = async () => {
					for (;;) {
						check();
						const observed = terminal.getSummary(taskId);
						if (!observed || observed.runtimeSessionIncarnationId !== targetGeneration || !terminalLive())
							throw new Error("目标进程已退出。");
						try {
							return await readCodexSwitchSource(workspaceId, card.createdAt, observed, true);
						} catch (error) {
							if (
								Date.now() >= deadline ||
								!(error instanceof Error) ||
								!/尚未|未由当前执行宿主|ENOENT|ECONNREFUSED|连接|socket|connect/i.test(error.message)
							)
								throw error;
							await new Promise((resolve) => setTimeout(resolve, 300));
						}
					}
				};
				const confirmed = await verifyTerminal();
				if (
					confirmed.nativeSessionId !== boundary.nativeSessionId ||
					confirmed.transcriptPath !== boundary.transcriptPath ||
					confirmed.mode !== boundary.mode ||
					confirmed.model !== boundary.model ||
					confirmed.effort !== boundary.effort ||
					confirmed.account !== boundary.account ||
					confirmed.lastTurnId !== boundary.lastTurnId
				)
					throw new Error("终端接管未确认。");
			}
			check();
			const attached = current();
			if (
				!targetGeneration ||
				!attached ||
				!liveAfterSwitch() ||
				attached.taskId !== taskId ||
				attached.runtimeSessionIncarnationId !== targetGeneration ||
				attached.agentNativeConversationSessionIdentity?.nativeSessionId !== boundary.nativeSessionId ||
				attached.sessionTransport !== target
			)
				throw new Error("目标进程已经变化。");
			await persist(scope, card, deps, intent, id, undefined, attached);
			release();
			if (wasLive && !cancelled) retryQueue();
			return { ok: true, summary: attached, priorAgentSessionStopped: wasLive };
		} catch {
			// 失败和 Stop 均不自动重启或向原线程投递。
			let message = stopped
				? "原会话已停止，未确认目标通道接管。可重试或返回原界面恢复。"
				: "尚未确认原会话可安全退出，请核对输入框、待答和投递状态。";
			try {
				// Stop 可能刚好发生在启动与收到响应之间。即使预约已撤销，也必须回收本次启动的那一代。
				try {
					if (attempted && targetGeneration) {
						if (
							fromGui &&
							terminalLive() &&
							terminal.getSummary(taskId)?.runtimeSessionIncarnationId === targetGeneration
						)
							await terminal.stopTaskSessionAndConfirmExit(taskId);
						if (
							!fromGui &&
							chatLive() &&
							chat.getSummary(taskId)?.runtimeSessionIncarnationId === targetGeneration
						)
							await chat.stopTaskSession(taskId, true);
					}
				} catch {
					message = "目标进程未确认退出，请先停止任务。";
				}
				const requiresStop = stopped && (terminalLive() || chatLive());
				if (requiresStop) message = "执行者归属不明，已暂停投递。请停止并核对会话。";
				let restore: RuntimeTaskSessionSummary | undefined;
				if (
					attempted &&
					!terminalLive() &&
					!chatLive() &&
					(!currentNativeChatSwitch(workspaceId, taskId) || active())
				) {
					// 重建原通道的冷摘要，不重启进程，也不改动最后成功接管通道。
					restore = mergeSummaryWithFacets(lastSource, {
						pid: null,
						runtimeSessionIncarnationId: null,
						codexNativeSessionControlEndpoint: null,
						turnOwner: "user",
						liveness: "exited",
						userTurnKind: "review",
						reviewReason: null,
						updatedAt: Date.now(),
					});
				}
				if (active()) {
					const ownsSource = (saved?: RuntimeTaskSessionSummary) => {
						const generation = saved?.runtimeSessionIncarnationId;
						return (
							active() &&
							!terminalLive() &&
							!chatLive() &&
							(!generation ||
								generation === targetGeneration ||
								generation === initial.runtimeSessionIncarnationId)
						);
					};
					const failure = cancelled && !requiresStop ? undefined : { ...record("failed", message), requiresStop };
					await persist(scope, card, deps, intent, id, failure, restore, restore ? ownsSource : undefined);
					if (restore && ownsSource()) {
						chat.discardTaskSessionLedgerEntry(taskId);
						terminal.hydrateFromRecord({ [taskId]: restore });
					}
				}
			} finally {
				release();
			}
			return { ok: false, error: message, summary: null, priorAgentSessionStopped: wasLive && stopped };
		}
	};
	try {
		await persist(scope, card, deps, intent, previous?.id, record("waiting"));
		check();
		if (!waiting) return await take();
		const observe = (summary: RuntimeTaskSessionSummary) => {
			if (summary.taskId !== taskId || taking || !active()) return;
			try {
				if (live() && switchReadiness(initial, summary, true) === "waiting") return;
			} catch {
				/* take 统一记录已变化的归属 */
			}
			void take().catch(() => release());
		};
		unsub = (fromGui ? chat : terminal).onSummary(observe);
		const now = current();
		if (now) observe(now);
		return { ok: true, waiting: true, summary: initial, priorAgentSessionStopped: false };
	} catch (error) {
		lock.cancel();
		throw error;
	}
}
