import { isReadOnlyHistoricalQueuedDelivery } from "./retired-message-delivery-history";
// 排队 prompt 出队门控——**纯谓词、零 IO**。出队引擎（src/server/queued-task-prompt-delivery-dispatcher.ts）
// 只负责编排与副作用，「此刻能不能发」这件事的全部判据都在这里，于是它可以被表格化单测钉死。
//
// ## 为什么门控这么密
//
// 队列坐在既有 sendTaskChatMessage 出口**之上**，而那条出口自带就绪门控与诚实失败。理论上把所有
// 判断都交给它也能跑。不这么做的理由是：出口的「诚实失败」会消耗一次投递尝试并留下一条失败记录，
// 而队列的语义是「等到能发的时候再发」——把「agent 还在干活」这种必然会好的情况变成一次失败尝试，
// 等于让用户看着自己的队列反复报错。门控在前，出口在后，两者不是重复而是分工。
//
// ## 判据全部读 facet / sidecar，绝不臆测 pid 或 state 字面量
//
// 本仓铁律。三条 transport 的 summary 由同一个漏斗写出，facet 是它们唯一对等的语言。

import { resolveLastAgentConversationUserHandoffObservation } from "./agent-conversation-activity-observation";
import {
	type AgentTurnFailureDeliveryHold,
	resolveAgentTurnFailureDeliveryHold,
} from "./agent-turn-failure-reported-by-harness";
import type {
	QueuedTaskPromptDeliveryEntry,
	QueuedTaskPromptDispatchBlockReason,
	RuntimeAgentId,
	RuntimeTaskSessionSummary,
} from "./api-contract";
import { isManagedTaskPromptDeliveryScheduledAfterAgentTurn } from "./managed-task-prompt-delivery";
import { resolveNativeIndependentUserTurnQueryRetryNotBeforeEpochMs } from "./queued-task-prompt-native-independent-user-turn-query-recovery";
import {
	hasReclaimableAgentSessionRuntime,
	isAgentAwaitingModalUserDecision,
	isAgentSessionCurrentlyGeneratingResponse,
	isParkedAwaitingDispatchedBackgroundWork,
	isRestorationContinuationGuardDeclaredArmedIgnoringMaximumArmedDuration,
	resolveInactivityReclaimedAgentSessionWakeEligibility,
	resolveSessionFacets,
} from "./session-activity";

// 排队意图的保质期。超过它的条目转 expired 并在 UI 上可见，**绝不**静默发射。
//
// 24h 是「隔夜还算数、隔周不算数」这条直觉的落点。真正兜住风险的不是这个数值本身，而是它存的是
// 绝对时刻（entry.expiresAt）：停机期间流逝的墙钟时间自然计入，系统关机三天再开机，条目已经过期。
export const QUEUED_TASK_PROMPT_DELIVERY_EXPIRY_MS = 24 * 60 * 60 * 1000;

// 这条条目此刻还算不算「在排队等发」。
// expired 由它就地判定而不是等某个定时器去改状态：状态改写是副作用，而「过没过期」是时间的函数——
// 让读侧自己算，就不存在「定时器没跑到、于是一条早该过期的条目被发了出去」这种窗口。
export function isQueuedTaskPromptDeliveryAwaitingDispatch(
	entry: QueuedTaskPromptDeliveryEntry,
	nowEpochMs: number,
): boolean {
	return (
		!isReadOnlyHistoricalQueuedDelivery(entry) &&
		isManagedTaskPromptDeliveryScheduledAfterAgentTurn(entry) &&
		entry.deliveryState === "queued" &&
		nowEpochMs < entry.expiresAt
	);
}

export interface QueuedTaskPromptDispatchEligibilityInput {
	// 队首候选条目。链上后续条目不参与门控——它们跟着 head 一起走。
	headEntry: QueuedTaskPromptDeliveryEntry;
	// 该 task 此刻的会话摘要。null = 运行时压根没有这个会话的条目。
	sessionSummary: RuntimeTaskSessionSummary | null | undefined;
	// 内存摘要缺失时的持久会话或卡片身份；当前摘要优先。
	persistedAgentId?: RuntimeAgentId | null;
	// 仅 PTY 有意义：单飞槽此刻是否被另一条程序化投递（例：RVF followup）占着。
	// 非 PTY transport 由调用方恒传 false——它们没有输入框可抢。
	hasPendingProgrammaticTaskChatInputDelivery: boolean;
	nowEpochMs: number;
	// 做这次判定的 runtime 进程实例。给了就启用托管门：条目由**别的**实例托管时，本实例不发它。
	// 不给（纯投影 / 旧调用方）时不启用——托管判定只有持有进程身份的一方做得了。
	thisRuntimeProcessInstanceId?: string | null;
	// 任务此刻是否在跨实例认领的执行围栏里（同步登记读出，见 task-peer-instance-ownership-transfer-execution-gate.ts）。
	isTaskExecutionFencedByPeerInstanceOwnershipTransfer?: boolean;
	// 上一轮触限的恢复时刻。缺省 / null = 不知道，暂扣按固定上限解除。
	usageLimitResetsAtMs?: number | null;
}

// 返回 null = 此刻可以出队。返回枚举值 = 被这条挡住了。
//
// **顺序是语义的一部分**：同时命中多条时返回最靠前的那条，而 UI 直接显示它。所以顺序按「最该让用户
// 先看见的排前面」定，不是按判断成本排。
export function resolveQueuedPromptDispatchBlockReason(
	input: QueuedTaskPromptDispatchEligibilityInput,
): QueuedTaskPromptDispatchBlockReason | null {
	const { headEntry, sessionSummary, hasPendingProgrammaticTaskChatInputDelivery } = input;
	if ((sessionSummary?.agentId ?? input.persistedAgentId) === "cline") return "agent_retired";

	// -1. 由另一个此刻活着的实例托管。同机多实例共享 workspaces 根，只有托管者该发它——否则两个实例会各自
	// 在自己的会话边沿上认领同一条队列。托管者死了之后，调用方（dispatcher）会先盖章并接管托管权，这条
	// 就转成下面的门控 0；所以走到这里时「托管者不是我」恒等于「托管者还活着」。旧条目没有托管者，不设防。
	const custodianRuntimeProcessInstanceId = headEntry.custodianRuntimeProcessInstanceId ?? null;
	if (
		input.thisRuntimeProcessInstanceId != null &&
		custodianRuntimeProcessInstanceId !== null &&
		custodianRuntimeProcessInstanceId !== input.thisRuntimeProcessInstanceId
	) {
		return "queued_under_another_live_kanban_runtime_instance";
	}

	// 跨实例认领围栏：执行归属正在（或已经）转到别的实例，任何消息都不该再进这里的会话。排在会话状态类原因之前，
	// 因为它不会随会话状态解除，只有迁出被取消或认领激活才会解除。
	if (input.isTaskExecutionFencedByPeerInstanceOwnershipTransfer) {
		return "task_execution_fenced_by_peer_instance_ownership_transfer";
	}

	// 0. kanban 重启跨过来、人还没在重启后看见过。
	//
	// 排在最前有两个理由：① 重启后此刻 agent 必然不在生成（会话刚被水合成 idle），后面几条本来也都
	// 不会命中，排后面只是让它永远显示不出来；② 它是**唯一一条不会自行解除**的阻塞——其余都随会话
	// 状态自然变化，只有这条要人动手，所以必须第一时间显示成可操作项而不是被别的原因盖住。
	if (
		headEntry.survivedRuntimeRestartAtEpochMs !== null &&
		headEntry.humanReconfirmedAfterRuntimeRestartAtEpochMs === null
	) {
		return "awaiting_human_reconfirmation_after_runtime_restart";
	}

	// 会话条目都没有 ⇒ 没有「下一轮」可等，但**保持 queued 不判失败**：用户要的就是下一轮，而一个
	// 此刻不在跑的会话随时可能被续跑起来（聚焦卡片就会）。
	if (sessionSummary == null) {
		return "session_not_live";
	}
	if (sessionSummary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover) {
		return "task_main_session_handover_awaiting_user";
	}
	const facets = resolveSessionFacets(sessionSummary);

	// 1. agent 还在干活。这是最常见的一条，也是整个特性存在的理由。
	if (isAgentSessionCurrentlyGeneratingResponse(facets, sessionSummary)) {
		return "agent_still_generating";
	}

	// 2. park。**必须单列**：上一条谓词对 parked 恒返回 false（park 走独立轨道），而
	// submitTaskChatInputWhenReady 一进门就 unparkTaskSession——不在这里拦下，队列就会把 RVF 派发的
	// 后台等待直接 unpark 掉，主 agent 于是在子任务还没回来的时候被推着往下跑。
	if (isParkedAwaitingDispatchedBackgroundWork(sessionSummary)) {
		return "session_parked_awaiting_dispatched_background_work";
	}

	// 3. agent 停在模态待答（问问题 / 等计划评审 / 等授权 / 等补充输入）。
	// **review 绝不在这个集合里**——它恰是本特性的目标态，判据的唯一真相在 session-activity.ts。
	if (isAgentAwaitingModalUserDecision(facets)) {
		return "agent_awaiting_modal_user_decision";
	}

	// 3.5 上一轮因触限、登录或账单错误停下：现在发只会再失败一次，还会取代 Claude 自己的等待。四种放行条件见
	// resolveAgentTurnFailureDeliveryHold。排在「会话不在跑」之前，免得暂扣期间为投递白白唤醒已回收的会话。
	// 对外借用 agent_still_generating，具体原因随投影的 agentTurnFailureDeliveryHold 下发（为什么不新增枚举值见契约注释）。
	if (
		resolveQueuedTaskPromptAgentTurnFailureDeliveryHold(
			headEntry,
			sessionSummary,
			input.nowEpochMs,
			input.usageLimitResetsAtMs,
		)
	) {
		return "agent_still_generating";
	}

	// 4. 会话不在跑（liveness !== "live"）。runtime 重启后水合出来的历史会话全部落在这里。
	// 程序化队首正在唤醒被看板空闲回收的会话时单独显示（唤醒由 dispatcher 发起，见
	// shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead）。
	if (!hasReclaimableAgentSessionRuntime(facets)) {
		return isReclaimedAgentSessionWakeInFlightForQueuedProgrammaticHead(headEntry, sessionSummary)
			? "waking_inactivity_reclaimed_agent_session"
			: "session_not_live";
	}

	// 5. 恢复守卫武装中。`--continue` 只重建上下文，不等于有人让它继续。
	// 判据必须是完整的两态谓词。读**声明态**、不读带 30 分钟兜底过期的那个：兜底过期是为「别永久吞掉
	// harness 唤醒通知」设的，对排队投递而言放行 = 用户从没继续过对话，几小时前排的话就发进了刚恢复的会话
	// （理由详见 session-activity.ts）。
	//
	// 例外：程序化队首（task message、跨实例消息、侧会话 report）在 restored_…_waiting 态放行。发送方要的就是
	// 「agent 空闲即投递」，被回收后续跑的会话正处于空闲；这条消息被 agent 接受即视为对话已继续，守卫随之经
	// 同一个解除漏斗解除，恢复期暂存的孤儿通知随这次提交以补充上下文附带。restoring_… 态（spawn 前后、
	// 恢复尚未完成）仍挡。人排的条目不受影响；FIFO 不变：人排条目在队首被挡时，后面的程序化条目照旧等待。
	// 2026-12-01 实测（Claude Code 2.1.333）：`--resume` / `--continue` 接回本身只触发 SessionStart，不会自发
	// 开回合或打出 Stop；程序化条目出队也不依赖 Stop 边沿。
	if (
		isRestorationContinuationGuardDeclaredArmedIgnoringMaximumArmedDuration(sessionSummary) &&
		!(
			isQueuedProgrammaticInjectionEntry(headEntry) &&
			sessionSummary.restorationContinuationGuardState ===
				"restored_agent_conversation_waiting_for_explicit_user_input"
		)
	) {
		return "session_restoring_conversation";
	}

	// 6. PTY 单飞槽被占。这是防「队列与 RVF 投递对撞」的门；它有 TOCTOU 窗口，故失败路由里
	// superseded_by_later_delivery 被归入**可重试**——两个方向都不静默丢消息。
	if (hasPendingProgrammaticTaskChatInputDelivery) {
		return "another_programmatic_delivery_in_flight";
	}

	// 查询退避不消耗投递次数，也不能被重复的 summary 广播绕过。
	const queryRetryNotBeforeEpochMs = resolveNativeIndependentUserTurnQueryRetryNotBeforeEpochMs(headEntry);
	if (queryRetryNotBeforeEpochMs !== null && queryRetryNotBeforeEpochMs > input.nowEpochMs) {
		return "awaiting_native_independent_user_turn_query_retry";
	}

	// 7. 跨过重启、人已确认，但确认之后 agent 还没停下过一次。用户要的是「提醒我确认，然后在**下一次** stop
	// hook 注入」。确认那一刻 agent 往往已经闲着（Cline SDK / ACP 没有恢复守卫，停止事件是重启前留下的），
	// 不设这道门，确认一落地队列就会在那个旧停止事件上立刻发出——5 秒高亮还没播完，prompt 已经发了。
	// 排在最后：确认之后 agent 在干活 / 在问问题 / 在恢复时，那些更具体的原因更值得显示。
	// 例外：确认之后用户又在暂扣中点了「现在发送」。那是对「什么时候发」的明确答复，不再等下一次停止。
	const humanReconfirmedAfterRuntimeRestartAtEpochMs = headEntry.humanReconfirmedAfterRuntimeRestartAtEpochMs;
	if (
		headEntry.survivedRuntimeRestartAtEpochMs !== null &&
		humanReconfirmedAfterRuntimeRestartAtEpochMs !== null &&
		(headEntry.agentTurnFailureHoldReleasedByUserAtEpochMs ?? 0) < humanReconfirmedAfterRuntimeRestartAtEpochMs
	) {
		const stoppedAt = resolveLastAgentConversationUserHandoffObservation(sessionSummary)?.observedAtMs ?? null;
		if (stoppedAt === null || stoppedAt <= humanReconfirmedAfterRuntimeRestartAtEpochMs) {
			return "awaiting_first_agent_turn_end_after_restart_reconfirmation";
		}
	}

	return null;
}

export function resolveQueuedTaskPromptAgentTurnFailureDeliveryHold(
	entry: QueuedTaskPromptDeliveryEntry,
	summary: RuntimeTaskSessionSummary | null | undefined,
	nowEpochMs: number,
	usageLimitResetsAtMs: number | null = null,
): AgentTurnFailureDeliveryHold | null {
	if (!summary) return null;
	// 人排的条目不会唤醒会话，会话不在时要如实说「不在跑」——那才是用户要先处理的事。
	if (!hasReclaimableAgentSessionRuntime(resolveSessionFacets(summary)) && !isQueuedProgrammaticInjectionEntry(entry))
		return null;
	return resolveAgentTurnFailureDeliveryHold({
		summary,
		releasedByUserAtEpochMs: entry.agentTurnFailureHoldReleasedByUserAtEpochMs,
		usageLimitResetsAtMs,
		nowEpochMs,
	});
}

// 程序化条目（带注入账本回执）。与 store 的 isQueuedTaskPromptDeliveryProgrammaticInjection 同口径；
// core 不依赖 state，故在此就地判定。
function isQueuedProgrammaticInjectionEntry(entry: QueuedTaskPromptDeliveryEntry): boolean {
	return entry.programmaticInjectionLedgerReceiptLink != null;
}

// 每条程序化条目最多为投递它唤醒几次被回收的会话。同一个被回收的活体另有「至多一次」的约束。
export const MAXIMUM_RECLAIMED_AGENT_SESSION_WAKE_ATTEMPTS_PER_QUEUED_PROGRAMMATIC_ENTRY = 2;

function findReclaimedAgentSessionWakeAttemptForIncarnation(
	entry: QueuedTaskPromptDeliveryEntry,
	runtimeSessionIncarnationId: string | null | undefined,
) {
	if (!runtimeSessionIncarnationId) return undefined;
	return entry.reclaimedAgentSessionWakeAttempts?.find(
		(attempt) => attempt.reclaimedRuntimeSessionIncarnationId === runtimeSessionIncarnationId,
	);
}

// 唤醒尝试按「被唤醒的那个不在跑的会话」去重。被回收的会话用它的运行代际；跨实例认领导入、本机尚未首次启动的
// 主会话还没有运行代际，用导入的原生会话身份代替（前缀区分，不会与代际 UUID 相撞）。首次启动后摘要换上运行代际，
// 这把键随之失效，不影响之后的回收唤醒。
export function resolveReclaimedAgentSessionWakeAttemptKey(
	summary: RuntimeTaskSessionSummary,
	peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch = false,
): string | null {
	if (summary.runtimeSessionIncarnationId) return summary.runtimeSessionIncarnationId;
	const nativeSessionId = summary.agentNativeConversationSessionIdentity?.nativeSessionId;
	return peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch && nativeSessionId
		? `peer-instance-claim-imported-native-session:${nativeSessionId}`
		: null;
}

function isReclaimedAgentSessionWakeInFlightForQueuedProgrammaticHead(
	entry: QueuedTaskPromptDeliveryEntry,
	summary: RuntimeTaskSessionSummary,
): boolean {
	if (!isQueuedProgrammaticInjectionEntry(entry)) return false;
	// 只用于显示：认领导入的替代键只有 dispatcher 按卡上认领记录判定后才会写进尝试记录，这里按两种键查即可。
	const attempt = findReclaimedAgentSessionWakeAttemptForIncarnation(
		entry,
		resolveReclaimedAgentSessionWakeAttemptKey(summary, true),
	);
	return attempt !== undefined && (attempt.outcome === null || attempt.outcome === "woken");
}

// dispatcher 是否该为队首程序化条目唤醒被看板空闲回收的会话。纯函数：只决定「该不该试」，
// 任务层执行资格（Done、搁置、显式 Stop、围栏、接任暂停）由唤醒入口在 closure 锁内另行核对。
export function shouldWakeInactivityReclaimedAgentSessionForQueuedProgrammaticHead(input: {
	headEntry: QueuedTaskPromptDeliveryEntry;
	sessionSummary: RuntimeTaskSessionSummary | null | undefined;
	dispatchBlockReason: QueuedTaskPromptDispatchBlockReason | null;
	// 调用方读卡后给出（isPeerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch）；缺省按 false。
	peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch?: boolean;
}): boolean {
	const { headEntry, sessionSummary } = input;
	const claimImported = input.peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch === true;
	if (input.dispatchBlockReason !== "session_not_live" || !sessionSummary) return false;
	const wakeAttemptKey = resolveReclaimedAgentSessionWakeAttemptKey(sessionSummary, claimImported);
	if (!wakeAttemptKey) return false;
	if (!isQueuedProgrammaticInjectionEntry(headEntry)) return false;
	// 绑定独立原生回合的条目钉死了原活体：投递门要求当前活体与条目记录的一致，唤醒必然换出新活体，
	// 条目随即以 native_independent_user_turn_session_replaced 失败，白起一个进程。
	if (headEntry.requiredNativeIndependentUserTurnSessionId) return false;
	const attempts = headEntry.reclaimedAgentSessionWakeAttempts ?? [];
	if (attempts.length >= MAXIMUM_RECLAIMED_AGENT_SESSION_WAKE_ATTEMPTS_PER_QUEUED_PROGRAMMATIC_ENTRY) return false;
	if (findReclaimedAgentSessionWakeAttemptForIncarnation(headEntry, wakeAttemptKey)) return false;
	return resolveInactivityReclaimedAgentSessionWakeEligibility(sessionSummary, "clean_inactivity_reclamation", {
		peerInstanceClaimImportedMainSessionAwaitingFirstLocalLaunch: claimImported,
	}).eligible;
}

// 真实交棒的事件身份跨进程恢复保持不变；当前活体的待命期限不构成新的出队边沿。
export function buildAgentResponseGenerationStopEventIdentity(
	summary: RuntimeTaskSessionSummary | null | undefined,
): string | null {
	if (
		!summary ||
		resolveSessionFacets(summary).turnOwner !== "user" ||
		isParkedAwaitingDispatchedBackgroundWork(summary)
	)
		return null;
	const handoff = resolveLastAgentConversationUserHandoffObservation(summary);
	return handoff ? `${handoff.turnSequence}:${handoff.observedAtMs}` : null;
}

// 「这一轮」的键。dispatcher 用它实现「一轮至多交出一次」：一次交付无论结果如何都记下当时的轮次键，
// 同一轮内不再出队，直到 agent 开始新的一轮。
//
// 双判据与回收侧的陈旧定时器防护同源：incarnation 分辨「还是不是同一个活体」，turnSequence 分辨
// 「同一活体内是不是同一轮」。返回 null = 这份 summary 还不构成一个可去重的身份（缺 incarnation），
// 调用方应当跳过而不是编一个键出来。
export function buildAgentResponseGenerationStopEdgeDedupeKey(
	summary: RuntimeTaskSessionSummary | null | undefined,
): string | null {
	if (summary?.runtimeSessionIncarnationId == null) {
		return null;
	}
	return `${summary.runtimeSessionIncarnationId}:${summary.agentResponseGenerationTurnSequence ?? 0}`;
}

// 认领之后、真正 send 之前的陈旧复核：这条认领说的还是不是「当时那个活体的那一轮」。
// 任一不符即释放认领回 queued 并放弃本次（**不计一次尝试**——什么都没发生过，不该消耗重试预算）。
export function isQueuedTaskPromptDeliveryClaimStillCurrentForSession(
	entry: QueuedTaskPromptDeliveryEntry,
	summary: RuntimeTaskSessionSummary | null | undefined,
): boolean {
	if (summary == null || entry.claimedForSessionIncarnationId === null) {
		return false;
	}
	if (summary.runtimeSessionIncarnationId !== entry.claimedForSessionIncarnationId) {
		return false;
	}
	return (summary.agentResponseGenerationTurnSequence ?? 0) === (entry.claimedAtTurnSequence ?? 0);
}
