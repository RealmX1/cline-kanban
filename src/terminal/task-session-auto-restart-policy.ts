// PTY 退出后「要不要自动重启、退避多久、什么时候该彻底停手」的判定策略。
//
// 从 manager 里抽成**纯函数**：输入是上一代活了多久 / 连续失败数 / 两个滚动小时窗 / 当前时刻，
// 输出是一个判定，不碰计时器、不碰会话状态、不做 IO。理由是这套判定的全部风险都在极端时序上
// （慢环、快环、健康存活后又崩、贴顶熔断、熔断后人工解除），而那些时序在带计时器的实现里只能靠
// 等待与巧合去凑；抽成纯函数后可以直接重放。范式照抄 diagnostics/event-loop-delay-monitor.ts 的
// deriveEventLoopDelayDegradationReport。
//
// 为什么原来的限速器不够（它是本模块要替换掉的东西）：
//   - 它是「5 秒内最多 3 次」的滑动窗口，无退避、无总量上限。0.6 次/秒的理论上限恰好覆盖当年那次
//     故障的实测速率——也就是说，一个顶着限速器空转的任务完全解释得了 13 小时上万次 pty 创建。
//   - 更要命的是它对**慢环**完全无效：只要每轮周期超过 1.67 秒，窗口里永远凑不满 3 次，限速器一次
//     都不会触发，可以无限空转下去。
//
// 于是这里把两件事拆开：
//   - **节流**（退避）按「连续快退次数」指数增长，负责把快环拉开；
//   - **熔断**分三道，其中两道滚动小时上限**与存活时长无关**，专治退避拉不住的慢环。
//
import type { TaskSessionStartOrigin } from "../diagnostics/pty-session-spawn-attribution-probe";

// 「健康存活即清零」这条直觉必须避开：慢环里每一代都活得够久、每一代都判健康，清零的话连续计数
// 永远回不到阈值，熔断形同虚设。这里改成健康存活只让连续计数**衰减一格**。但要说清楚：衰减本身
// 也治不了慢环（慢环里计数压根不增长，减一是空转），真正治慢环的是滚动小时上限。

// 活够这个时长才算一次「健康启动」。
//
// 取 30 秒的依据：所有启动路径的时间常数都 ≤5 秒（claude-readiness.ts 的就绪超时 5_000、
// claude-workspace-trust.ts 的信任确认 100），30 秒留了 6 倍余量，不会把「启动慢但确实起来了」
// 误判成快退。另一头，30 秒门对应的最坏慢环是每小时 120 次，正落在 per-task 20 次/小时的射程内。
export const MINIMUM_PTY_LIFETIME_TO_COUNT_AS_HEALTHY_TASK_SESSION_START_MS = 30_000;

// 退避基数与上限。首次重启退避 0ms（见 deriveTaskSessionAutoRestartBackoffMs 的注释）。
export const AUTO_RESTART_BACKOFF_BASE_MS = 1_000;
export const AUTO_RESTART_BACKOFF_MAX_MS = 60_000;

// 连续多少次「快退后重启」之后彻底停手。配 0/0/1/2/4/8 秒的退避，累计约 15 秒即熔断；
// 同时给「用户手滑连按两三次重启」留出空间。
export const MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK = 5;

// per-task 的滚动小时上限，**与存活时长无关**。实测峰值是 1 次/小时，20 有 20 倍余量；
// 它同时是「刚好活过 30 秒门的慢环」（最坏 120 次/小时）的唯一兜底，不可省。
export const MAX_AUTO_RESTARTS_PER_TASK_PER_ROLLING_HOUR = 20;

// 进程级的滚动小时上限，**只数没通过存活门的那些重启**。
//
// 口径必须是 fast-exit 而不是「全部自动重启」：本机可达的并发 in_progress 上限是 36，一次合盖 /
// 网络中断 / 上游代理重启就可能同时产生数十次**合法**重启，按全量计数两波就掐死全进程的自愈能力，
// 而且健康任务会被无关任务饿死。只数 fast-exit 之后误伤面归零，60 这个值反而更严更准。
export const MAX_FAST_EXIT_AUTO_RESTARTS_ACROSS_ALL_TASKS_PER_ROLLING_HOUR = 60;

export const AUTO_RESTART_ROLLING_HOUR_WINDOW_MS = 60 * 60_000;

// 哪些启动来源算「人干预了」，从而可以给熔断计数清账。
//
// 刻意用白名单，而不是「来源不是 auto_restart_after_pty_exit 就算人干预」：前端有两条**自动**创建路径
// （陈旧会话自动续跑、Home 面板启动 effect），服务端还有一条 durable 重建续跑，它们都不是人点的。
// 用取反式判据的话，这三条每跑一次就把熔断计数清一次——等于给「反复自动续跑」这种成环形态发了一张
// 永久免熔断通行证，而那恰恰是本轮嫌疑最大的形态之一。
//
// 反过来，人因入口必须**能**解除熔断：三条人因入口此前一条都不复位计数，而 manager 的 entries 全仓
// 没有 delete/clear，熔断态会一直挂到进程重启，用户按刷新按不动它。
export function doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak(
	taskSessionStartOrigin: TaskSessionStartOrigin,
): boolean {
	switch (taskSessionStartOrigin) {
		case "external_entry_point":
		case "refresh_task_terminal":
		case "resume_reclaimed_task_session_for_pending_user_decision_answer_delivery":
			return true;
		case "auto_restart_after_pty_exit":
		case "resume_reclaimed_task_session_for_programmatic_message_delivery":
		case "stale_session_client_auto_resume":
		case "home_agent_panel_auto_start":
		case "durable_record_rebuilt_resume":
		case "harness_background_session_reclaim_watch_auto_resume":
			return false;
	}
}

export type TaskSessionAutoRestartCircuitBreakReason =
	| "codex_routing_retry_startup_error"
	| "codex_routing_retry_unavailable"
	| "immediate_startup_error_exit"
	| "consecutive_fast_exit_auto_restarts_exhausted"
	| "per_task_rolling_hour_auto_restart_cap_reached"
	| "all_tasks_rolling_hour_fast_exit_auto_restart_cap_reached";

// 进程以非零应用/启动错误码（1..127）退出：包含 126（无法执行）与 127（找不到命令），
// 排除正常退出（0）、无退出码（null）以及 POSIX 信号终止（128+N，如 129/130/137/143）。
// 仅在会话尚未活过健康启动门槛且本代尚未建立原生会话/产出可信活动时视作「启动即失败」，
// 用于立即停手并保留报错，避免 0ms 退避清屏闪烁，同时不误伤已建连短会话的自愈。
export function isImmediateStartupErrorExitCode(exitCode: number | null | undefined): boolean {
	return typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode >= 1 && exitCode <= 127;
}

export interface TaskSessionAutoRestartDecisionInput {
	// 刚退出的那一代活了多久。null = 无从判断（该代从未装载完成），按**不健康**处理：
	// 一条连装载都没走完就死掉的会话，正是最该被计入失败的那种。
	previousIncarnationLifetimeMs: number | null;
	// 刚退出那一代的进程退出码；未提供时保持与既有调用兼容。
	exitCode?: number | null;
	// 本代进程在退出前是否已建立原生会话身份或产生可信对话活动（为 true 说明已越过启动初始化阶段）。
	previousIncarnationEstablishedProgressBeforeExit?: boolean;
	// 缺少独立子身份时，由协作 fork 的恢复流程等待补证或明确拒绝续接，仍受退避和次数上限约束。
	forkChildIdentityMissing?: boolean;
	// 路由发现本身可能耗尽 30 秒。只允许按已核验的原生身份续接一次。
	codexRoutingFailure?: "retry" | "stop" | "retry_startup_error";
	consecutiveFailedFastExitAutoRestartCount: number;
	// 两个窗口都必须由调用方先按 AUTO_RESTART_ROLLING_HOUR_WINDOW_MS 裁剪过（用 pruneAutoRestart…）。
	recentAutoRestartTimestampsForThisTaskWithinRollingHour: readonly number[];
	recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour: readonly number[];
}

export type TaskSessionAutoRestartDecision =
	| {
			kind: "restart_after_backoff";
			backoffMs: number;
			previousIncarnationCountsAsHealthy: boolean;
			nextConsecutiveFailedFastExitAutoRestartCount: number;
	  }
	| {
			kind: "circuit_broken";
			circuitBreakReason: TaskSessionAutoRestartCircuitBreakReason;
			previousIncarnationCountsAsHealthy: boolean;
			nextConsecutiveFailedFastExitAutoRestartCount: number;
	  };

export function pruneAutoRestartTimestampsToRollingHour(
	timestamps: readonly number[],
	currentTimeEpochMs: number,
): number[] {
	return timestamps.filter((timestamp) => currentTimeEpochMs - timestamp < AUTO_RESTART_ROLLING_HOUR_WINDOW_MS);
}

// 首次重启退避 0ms 是有意的：崩溃瞬间自愈是现有的 UX，也让既有的两条自动重启用例无需改动。
// 从第 2 次连续快退起 1/2/4/8… 秒指数增长，已足够把任何快环拉开到人能察觉、日志能看清的程度。
export function deriveTaskSessionAutoRestartBackoffMs(nextConsecutiveFailedFastExitAutoRestartCount: number): number {
	if (nextConsecutiveFailedFastExitAutoRestartCount <= 1) {
		return 0;
	}
	return Math.min(
		AUTO_RESTART_BACKOFF_BASE_MS * 2 ** (nextConsecutiveFailedFastExitAutoRestartCount - 2),
		AUTO_RESTART_BACKOFF_MAX_MS,
	);
}

export function deriveTaskSessionAutoRestartDecision(
	input: TaskSessionAutoRestartDecisionInput,
): TaskSessionAutoRestartDecision {
	const previousIncarnationCountsAsHealthy =
		!input.codexRoutingFailure &&
		input.previousIncarnationLifetimeMs !== null &&
		input.previousIncarnationLifetimeMs >= MINIMUM_PTY_LIFETIME_TO_COUNT_AS_HEALTHY_TASK_SESSION_START_MS;

	// 健康存活只**衰减一格**，不清零：清零会让慢环（每代都活得够久、每代都判健康）里的连续计数
	// 永远回不到阈值。但衰减本身也治不了慢环——慢环里计数压根不增长，减一是空转；治慢环的是下面
	// 那两道与存活时长无关的滚动小时上限。
	const nextConsecutiveFailedFastExitAutoRestartCount = previousIncarnationCountsAsHealthy
		? Math.max(0, input.consecutiveFailedFastExitAutoRestartCount - 1)
		: input.consecutiveFailedFastExitAutoRestartCount + 1;

	if (input.codexRoutingFailure === "stop" || input.codexRoutingFailure === "retry_startup_error")
		return {
			kind: "circuit_broken",
			circuitBreakReason:
				input.codexRoutingFailure === "stop"
					? "codex_routing_retry_unavailable"
					: "codex_routing_retry_startup_error",
			previousIncarnationCountsAsHealthy,
			nextConsecutiveFailedFastExitAutoRestartCount,
		};

	// 启动后未达健康时长、且本代尚未建立原生会话/可信对话活动即以非零错误码（1..127）退出
	// （如网络/认证/账号路由/配置错误、命令缺失导致退出码 1/126/127）：
	// 立即停手不自动重启，让终端停在原始报错上，不以 0ms 退避清屏反复闪烁。
	if (
		!previousIncarnationCountsAsHealthy &&
		!input.codexRoutingFailure &&
		!input.previousIncarnationEstablishedProgressBeforeExit &&
		!input.forkChildIdentityMissing &&
		isImmediateStartupErrorExitCode(input.exitCode)
	) {
		return {
			kind: "circuit_broken",
			circuitBreakReason: "immediate_startup_error_exit",
			previousIncarnationCountsAsHealthy,
			nextConsecutiveFailedFastExitAutoRestartCount,
		};
	}

	// 顺序有讲究：两道小时上限排在连续计数之前判。它们与存活时长无关，是慢环唯一的兜底，
	// 而慢环恰恰永远走不到连续计数那一格。
	if (
		input.recentAutoRestartTimestampsForThisTaskWithinRollingHour.length >=
		MAX_AUTO_RESTARTS_PER_TASK_PER_ROLLING_HOUR
	) {
		return {
			kind: "circuit_broken",
			circuitBreakReason: "per_task_rolling_hour_auto_restart_cap_reached",
			previousIncarnationCountsAsHealthy,
			nextConsecutiveFailedFastExitAutoRestartCount,
		};
	}
	if (
		!previousIncarnationCountsAsHealthy &&
		input.recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour.length >=
			MAX_FAST_EXIT_AUTO_RESTARTS_ACROSS_ALL_TASKS_PER_ROLLING_HOUR
	) {
		return {
			kind: "circuit_broken",
			circuitBreakReason: "all_tasks_rolling_hour_fast_exit_auto_restart_cap_reached",
			previousIncarnationCountsAsHealthy,
			nextConsecutiveFailedFastExitAutoRestartCount,
		};
	}
	if (
		nextConsecutiveFailedFastExitAutoRestartCount >
		MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK
	) {
		return {
			kind: "circuit_broken",
			circuitBreakReason: "consecutive_fast_exit_auto_restarts_exhausted",
			previousIncarnationCountsAsHealthy,
			nextConsecutiveFailedFastExitAutoRestartCount,
		};
	}

	return {
		kind: "restart_after_backoff",
		backoffMs:
			input.codexRoutingFailure === "retry"
				? 10_000
				: deriveTaskSessionAutoRestartBackoffMs(nextConsecutiveFailedFastExitAutoRestartCount),
		previousIncarnationCountsAsHealthy,
		nextConsecutiveFailedFastExitAutoRestartCount,
	};
}

// 熔断文案。旧版一律以「请手动刷新终端」收尾，可刷新走的是同一份启动参数：若退出原因是确定性的（例如 Cursor 续跑
// 撞上 "No previous chats found."），刷新只会再撞一次，用户被引进死循环。现在把上一代退出前最后一行输出带上，
// 并如实说明刷新做的是什么，让人能自己判断该不该刷新。
export function describeTaskSessionAutoRestartCircuitBreak(
	reason: TaskSessionAutoRestartCircuitBreakReason,
	lastNonEmptyTerminalOutputLineBeforeExit: string | null = null,
	exitCode: number | null = null,
	hasUndispatchedAntigravitySeededStartupPrompt = false,
): string {
	const lastOutputSentence = lastNonEmptyTerminalOutputLineBeforeExit
		? `最后一次退出前的输出：「${lastNonEmptyTerminalOutputLineBeforeExit}」。`
		: "";
	const undispatchedPromptSentence = hasUndispatchedAntigravitySeededStartupPrompt
		? "首条消息尚未投递。排除成因后请手动续接原会话，确认投递情况再决定是否补发。"
		: "";
	const refreshSentence =
		"刷新终端会用同样的启动参数再试一次；若退出原因是确定性的（参数错误、要续的会话不存在之类），刷新同样会失败，需先排除成因。";
	const exitCodeText = exitCode === null ? "" : `（退出码 ${exitCode}）`;
	switch (reason) {
		case "codex_routing_retry_startup_error":
			return `Codex 重试时启动失败${exitCodeText}，已停止自动重启。${lastOutputSentence}请检查报错后手动续接原会话。`;
		case "codex_routing_retry_unavailable":
			return (
				`Codex 工作区路由发现未成功${exitCodeText}，已停止自动重启。` +
				lastOutputSentence +
				"请检查连接后手动续接原会话。若首条需求未确认，请先核对投递情况。"
			);
		case "immediate_startup_error_exit":
			return `会话启动后立即异常退出${exitCode !== null ? `（退出码 ${exitCode}）` : ""}，已停止自动重启以保留上方报错。${lastOutputSentence}${undispatchedPromptSentence}${refreshSentence}`;
		case "consecutive_fast_exit_auto_restarts_exhausted":
			return `会话连续 ${MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK} 次启动后都在 ${Math.round(MINIMUM_PTY_LIFETIME_TO_COUNT_AS_HEALTHY_TASK_SESSION_START_MS / 1000)} 秒内退出，已停止自动重启。${lastOutputSentence}${undispatchedPromptSentence}${refreshSentence}`;
		case "per_task_rolling_hour_auto_restart_cap_reached":
			return `该任务一小时内已自动重启 ${MAX_AUTO_RESTARTS_PER_TASK_PER_ROLLING_HOUR} 次，已停止自动重启。${lastOutputSentence}${undispatchedPromptSentence}${refreshSentence}`;
		case "all_tasks_rolling_hour_fast_exit_auto_restart_cap_reached":
			return `本进程一小时内的秒退自动重启已达 ${MAX_FAST_EXIT_AUTO_RESTARTS_ACROSS_ALL_TASKS_PER_ROLLING_HOUR} 次，已停止自动重启。${lastOutputSentence}${undispatchedPromptSentence}${refreshSentence}`;
	}
}

// 从终端屏幕快照里取上一代退出前最后一行有内容的输出（跳过 kanban 自己写进镜像的 `[kanban]` 行），截到 200 字。
export function selectLastNonEmptyAgentTerminalOutputLine(screenLines: readonly string[]): string | null {
	for (let index = screenLines.length - 1; index >= 0; index -= 1) {
		const line = screenLines[index]?.trim() ?? "";
		if (line.length === 0 || line.startsWith("[kanban]")) {
			continue;
		}
		return line.length > 200 ? `${line.slice(0, 200)}…` : line;
	}
	return null;
}
