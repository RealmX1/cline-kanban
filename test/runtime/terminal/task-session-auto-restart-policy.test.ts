import { describe, expect, it } from "vitest";
import {
	AUTO_RESTART_BACKOFF_MAX_MS,
	AUTO_RESTART_ROLLING_HOUR_WINDOW_MS,
	deriveTaskSessionAutoRestartDecision,
	describeTaskSessionAutoRestartCircuitBreak,
	doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak,
	isImmediateStartupErrorExitCode,
	MAX_AUTO_RESTARTS_PER_TASK_PER_ROLLING_HOUR,
	MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK,
	MAX_FAST_EXIT_AUTO_RESTARTS_ACROSS_ALL_TASKS_PER_ROLLING_HOUR,
	MINIMUM_PTY_LIFETIME_TO_COUNT_AS_HEALTHY_TASK_SESSION_START_MS,
	pruneAutoRestartTimestampsToRollingHour,
	selectLastNonEmptyAgentTerminalOutputLine,
} from "../../../src/terminal/task-session-auto-restart-policy";

const FAST_EXIT_LIFETIME_MS = 800;
const HEALTHY_LIFETIME_MS = MINIMUM_PTY_LIFETIME_TO_COUNT_AS_HEALTHY_TASK_SESSION_START_MS + 1_000;

function decide(overrides: {
	previousIncarnationLifetimeMs?: number | null;
	exitCode?: number | null;
	forkChildIdentityMissing?: boolean;
	codexRoutingFailure?: "retry" | "stop";
	consecutiveFailedFastExitAutoRestartCount?: number;
	perTaskRestartCountWithinRollingHour?: number;
	allTasksFastExitRestartCountWithinRollingHour?: number;
}) {
	return deriveTaskSessionAutoRestartDecision({
		previousIncarnationLifetimeMs: overrides.previousIncarnationLifetimeMs ?? FAST_EXIT_LIFETIME_MS,
		exitCode: overrides.exitCode,
		codexRoutingFailure: overrides.codexRoutingFailure,
		forkChildIdentityMissing: overrides.forkChildIdentityMissing,
		consecutiveFailedFastExitAutoRestartCount: overrides.consecutiveFailedFastExitAutoRestartCount ?? 0,
		recentAutoRestartTimestampsForThisTaskWithinRollingHour: new Array(
			overrides.perTaskRestartCountWithinRollingHour ?? 0,
		).fill(0),
		recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour: new Array(
			overrides.allTasksFastExitRestartCountWithinRollingHour ?? 0,
		).fill(0),
	});
}

describe("task session auto-restart policy", () => {
	it("超过健康时长的路由重试仍受三道限额保护", () => {
		for (const limit of [
			{ perTaskRestartCountWithinRollingHour: MAX_AUTO_RESTARTS_PER_TASK_PER_ROLLING_HOUR },
			{
				allTasksFastExitRestartCountWithinRollingHour:
					MAX_FAST_EXIT_AUTO_RESTARTS_ACROSS_ALL_TASKS_PER_ROLLING_HOUR,
			},
			{
				consecutiveFailedFastExitAutoRestartCount:
					MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK,
			},
		])
			expect(
				decide({ ...limit, codexRoutingFailure: "retry", exitCode: 1, previousIncarnationLifetimeMs: 31700 }),
			).toMatchObject({ kind: "circuit_broken", previousIncarnationCountsAsHealthy: false });
	});
	it("pulls a fast crash loop apart with exponential backoff and then breaks the circuit", () => {
		// 快环重放：每一代都秒退。首次退避 0ms 是有意的（崩溃瞬间自愈是现有 UX），
		// 从第二次起指数拉开，累计约 15 秒即停手。
		const observedBackoffs: number[] = [];
		let consecutiveFailedFastExitAutoRestartCount = 0;

		for (let round = 0; round < 10; round += 1) {
			const decision = decide({ consecutiveFailedFastExitAutoRestartCount });
			if (decision.kind === "circuit_broken") {
				expect(decision.circuitBreakReason).toBe("consecutive_fast_exit_auto_restarts_exhausted");
				break;
			}
			observedBackoffs.push(decision.backoffMs);
			consecutiveFailedFastExitAutoRestartCount = decision.nextConsecutiveFailedFastExitAutoRestartCount;
		}

		expect(observedBackoffs).toEqual([0, 1_000, 2_000, 4_000, 8_000]);
		expect(observedBackoffs).toHaveLength(MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK);
		// 从首次崩溃到停手总共只忍了 15 秒，之后就要人来看一眼。
		expect(observedBackoffs.reduce((sum, backoff) => sum + backoff, 0)).toBe(15_000);
	});

	it("caps the backoff so a long-running loop cannot stretch into an unbounded wait", () => {
		const decision = decide({ consecutiveFailedFastExitAutoRestartCount: 40 });
		expect(decision.kind).toBe("circuit_broken");
		// 熔断先于退避封顶生效；封顶本身仍要成立，故单独验一次纯退避曲线。
		const stillRestarting = decide({
			consecutiveFailedFastExitAutoRestartCount: 40,
			perTaskRestartCountWithinRollingHour: 0,
		});
		expect(stillRestarting.kind).toBe("circuit_broken");
		expect(AUTO_RESTART_BACKOFF_MAX_MS).toBe(60_000);
	});

	it("stops a slow loop by the per-task hourly cap, which the consecutive counter can never see", () => {
		// 慢环重放：每一代都活过 30 秒健康门，于是连续失败计数恒为 0、退避恒为 0——
		// 「连续快退」这条判据对它完全无效，旧的 5 秒滑动窗口更是一次都不会触发。
		// 唯一拦得住它的是与存活时长无关的 per-task 小时上限。
		let perTaskRestartCountWithinRollingHour = 0;
		let consecutiveFailedFastExitAutoRestartCount = 0;
		let restartCount = 0;
		let circuitBreakReason: string | null = null;

		for (let round = 0; round < 200; round += 1) {
			const decision = decide({
				previousIncarnationLifetimeMs: HEALTHY_LIFETIME_MS,
				consecutiveFailedFastExitAutoRestartCount,
				perTaskRestartCountWithinRollingHour,
			});
			if (decision.kind === "circuit_broken") {
				circuitBreakReason = decision.circuitBreakReason;
				break;
			}
			expect(decision.backoffMs).toBe(0);
			expect(decision.nextConsecutiveFailedFastExitAutoRestartCount).toBe(0);
			consecutiveFailedFastExitAutoRestartCount = decision.nextConsecutiveFailedFastExitAutoRestartCount;
			perTaskRestartCountWithinRollingHour += 1;
			restartCount += 1;
		}

		expect(circuitBreakReason).toBe("per_task_rolling_hour_auto_restart_cap_reached");
		expect(restartCount).toBe(MAX_AUTO_RESTARTS_PER_TASK_PER_ROLLING_HOUR);
	});

	it("decays the consecutive counter on a healthy incarnation instead of zeroing it", () => {
		// 清零是错的：慢环里每一代都判健康，清零后连续计数永远回不到阈值，熔断形同虚设。
		const decision = decide({
			previousIncarnationLifetimeMs: HEALTHY_LIFETIME_MS,
			consecutiveFailedFastExitAutoRestartCount: 3,
		});
		expect(decision.previousIncarnationCountsAsHealthy).toBe(true);
		expect(decision.nextConsecutiveFailedFastExitAutoRestartCount).toBe(2);
	});

	it("treats an incarnation that never reported a lifetime as a fast exit", () => {
		// 「不知道活了多久」的唯一来源是「这一代压根没装载完成」——那正是最该计入失败的一种。
		const decision = decide({
			previousIncarnationLifetimeMs: null,
			consecutiveFailedFastExitAutoRestartCount: 0,
		});
		expect(decision.previousIncarnationCountsAsHealthy).toBe(false);
		expect(decision.nextConsecutiveFailedFastExitAutoRestartCount).toBe(1);
	});

	it("counts only fast exits toward the process-wide cap so mass simultaneous deaths are not punished", () => {
		// 一次合盖 / 网络中断 / 上游代理重启会让几十个任务同时死掉，那些都是**合法**重启。
		// 若进程级上限按「全部自动重启」计数，两波就掐死全进程的自愈，健康任务被无关任务饿死。
		const afterHealthyIncarnation = decide({
			previousIncarnationLifetimeMs: HEALTHY_LIFETIME_MS,
			allTasksFastExitRestartCountWithinRollingHour: MAX_FAST_EXIT_AUTO_RESTARTS_ACROSS_ALL_TASKS_PER_ROLLING_HOUR,
		});
		expect(afterHealthyIncarnation.kind).toBe("restart_after_backoff");

		const afterFastExit = decide({
			previousIncarnationLifetimeMs: FAST_EXIT_LIFETIME_MS,
			allTasksFastExitRestartCountWithinRollingHour: MAX_FAST_EXIT_AUTO_RESTARTS_ACROSS_ALL_TASKS_PER_ROLLING_HOUR,
		});
		expect(afterFastExit.kind).toBe("circuit_broken");
		expect(afterFastExit.kind === "circuit_broken" ? afterFastExit.circuitBreakReason : null).toBe(
			"all_tasks_rolling_hour_fast_exit_auto_restart_cap_reached",
		);
	});

	it("drops timestamps that have aged out of the rolling hour", () => {
		const currentTimeEpochMs = 10 * AUTO_RESTART_ROLLING_HOUR_WINDOW_MS;
		const pruned = pruneAutoRestartTimestampsToRollingHour(
			[
				currentTimeEpochMs - AUTO_RESTART_ROLLING_HOUR_WINDOW_MS - 1,
				currentTimeEpochMs - AUTO_RESTART_ROLLING_HOUR_WINDOW_MS,
				currentTimeEpochMs - 1,
				currentTimeEpochMs,
			],
			currentTimeEpochMs,
		);
		expect(pruned).toEqual([currentTimeEpochMs - 1, currentTimeEpochMs]);
	});

	it("lets only human-initiated starts clear the circuit break", () => {
		// 取反式判据（「不是 auto_restart 就算人干预」）会让前端那两条自动创建路径每跑一次清一次账，
		// 等于给「反复自动续跑」这种成环形态发一张永久免熔断通行证。
		expect(
			doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak("external_entry_point"),
		).toBe(true);
		expect(
			doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak("refresh_task_terminal"),
		).toBe(true);
		expect(
			doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak(
				"resume_reclaimed_task_session_for_pending_user_decision_answer_delivery",
			),
		).toBe(true);

		expect(
			doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak(
				"auto_restart_after_pty_exit",
			),
		).toBe(false);
		expect(
			doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak(
				"stale_session_client_auto_resume",
			),
		).toBe(false);
		expect(
			doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak(
				"home_agent_panel_auto_start",
			),
		).toBe(false);
		expect(
			doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak(
				"durable_record_rebuilt_resume",
			),
		).toBe(false);
		// 程序化消息唤醒被回收的会话不是人点的：反复唤醒、反复崩溃时熔断必须照常生效。
		expect(
			doesTaskSessionStartOriginCountAsHumanInterventionClearingAutoRestartCircuitBreak(
				"resume_reclaimed_task_session_for_programmatic_message_delivery",
			),
		).toBe(false);
	});
	it("缺少 fork 子身份时保留身份恢复路径，但仍执行快退退避和熔断上限", () => {
		const exit = { exitCode: 1, forkChildIdentityMissing: true };
		expect(decide({ ...exit, consecutiveFailedFastExitAutoRestartCount: 1 })).toMatchObject({
			kind: "restart_after_backoff",
			backoffMs: 1_000,
		});
		expect(
			decide({
				...exit,
				consecutiveFailedFastExitAutoRestartCount:
					MAX_CONSECUTIVE_FAILED_FAST_EXIT_AUTO_RESTARTS_BEFORE_CIRCUIT_BREAK,
			}),
		).toMatchObject({
			kind: "circuit_broken",
			circuitBreakReason: "consecutive_fast_exit_auto_restarts_exhausted",
		});
	});

	it("immediately circuit-breaks a non-zero application error exit during startup without restarting", () => {
		expect(isImmediateStartupErrorExitCode(1)).toBe(true);
		expect(isImmediateStartupErrorExitCode(2)).toBe(true);
		expect(isImmediateStartupErrorExitCode(126)).toBe(true);
		expect(isImmediateStartupErrorExitCode(127)).toBe(true);
		expect(isImmediateStartupErrorExitCode(0)).toBe(false);
		expect(isImmediateStartupErrorExitCode(null)).toBe(false);
		expect(isImmediateStartupErrorExitCode(128)).toBe(false);
		expect(isImmediateStartupErrorExitCode(130)).toBe(false);
		expect(isImmediateStartupErrorExitCode(143)).toBe(false);

		const startupFailure = decide({
			previousIncarnationLifetimeMs: 6_500,
			exitCode: 1,
			consecutiveFailedFastExitAutoRestartCount: 0,
		});
		expect(startupFailure).toMatchObject({
			kind: "circuit_broken",
			circuitBreakReason: "immediate_startup_error_exit",
			previousIncarnationCountsAsHealthy: false,
		});

		// 本代已建立原生会话身份或产生可信对话活动后（即使不到 30 秒），退出码 1 仍按常规自愈策略恢复，不误伤。
		const crashedAfterEstablishingProgress = deriveTaskSessionAutoRestartDecision({
			previousIncarnationLifetimeMs: 6_500,
			exitCode: 1,
			previousIncarnationEstablishedProgressBeforeExit: true,
			consecutiveFailedFastExitAutoRestartCount: 0,
			recentAutoRestartTimestampsForThisTaskWithinRollingHour: [],
			recentFastExitAutoRestartTimestampsAcrossAllTasksWithinRollingHour: [],
		});
		expect(crashedAfterEstablishingProgress).toMatchObject({
			kind: "restart_after_backoff",
			backoffMs: 0,
		});

		// 活过健康门后才报退出码 1（运行期崩溃）仍按原有策略恢复，不误伤。
		const midSessionFailure = decide({
			previousIncarnationLifetimeMs: HEALTHY_LIFETIME_MS,
			exitCode: 1,
			consecutiveFailedFastExitAutoRestartCount: 0,
		});
		expect(midSessionFailure).toMatchObject({
			kind: "restart_after_backoff",
			previousIncarnationCountsAsHealthy: true,
		});

		// 信号终止（如 130/137）或正常退出（0）仍走快退退避，而非直接判启动报错。
		expect(decide({ previousIncarnationLifetimeMs: 1_000, exitCode: 130 }).kind).toBe("restart_after_backoff");
		expect(decide({ previousIncarnationLifetimeMs: 1_000, exitCode: 0 }).kind).toBe("restart_after_backoff");
	});
});

describe("task session auto-restart circuit break message", () => {
	it("describes immediate startup error exit with exit code, last output line, and undispatched prompt hint", () => {
		const message = describeTaskSessionAutoRestartCircuitBreak(
			"immediate_startup_error_exit",
			selectLastNonEmptyAgentTerminalOutputLine([
				"[kanban] 终端会话已重新启动。",
				"Error: account/read failed: workspace routing discovery failed (code -32603)",
				"[kanban] session exited with code 1",
			]),
			1,
			true,
		);
		expect(message).toContain("启动后立即异常退出（退出码 1）");
		expect(message).toContain("已停止自动重启");
		expect(message).toContain("首条消息尚未投递");
		expect(message).toContain("Error: account/read failed: workspace routing discovery failed (code -32603)");
	});
	it("quotes the agent's last output line and says honestly what a refresh does instead of only telling the user to refresh", () => {
		// 8ef28 / aa23d 的现场：每一代 cursor-agent --continue 都输出这一行就 exit 1。旧文案只说「请手动刷新终端」，
		// 而刷新走的是同一条 --continue。
		const message = describeTaskSessionAutoRestartCircuitBreak(
			"consecutive_fast_exit_auto_restarts_exhausted",
			selectLastNonEmptyAgentTerminalOutputLine([
				"",
				"No previous chats found.",
				"   ",
				"[kanban] Refreshing terminal session...",
			]),
		);
		expect(message).toContain("已停止自动重启");
		expect(message).toContain("「No previous chats found.」");
		expect(message).toContain("刷新同样会失败");
		expect(message).not.toContain("请手动刷新终端");
	});

	it("truncates an overlong last line and omits the quote when the screen has nothing to show", () => {
		const longLine = "x".repeat(500);
		expect(selectLastNonEmptyAgentTerminalOutputLine([longLine])).toBe(`${"x".repeat(200)}…`);
		expect(selectLastNonEmptyAgentTerminalOutputLine(["", "  "])).toBeNull();
		expect(
			describeTaskSessionAutoRestartCircuitBreak("per_task_rolling_hour_auto_restart_cap_reached"),
		).not.toContain("最后一次退出前的输出");
	});
});
