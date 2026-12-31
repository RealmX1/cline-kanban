import type { SessionTransitionEvent } from "./session-state-machine";

const UUID_PATTERN = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const TITLE_PREFIX = "kanban-agy";
const BACKGROUND_WORK_TOKEN_PATTERN = /^bg=(\d+),(\d+),(\d+)$/;

export type AntigravityObservedCycleModeValue = "default" | "plan" | "accept-edits" | "auto" | "other";

const ALLOWED_OBSERVED_CYCLE_MODES = new Set<AntigravityObservedCycleModeValue>([
	"default",
	"plan",
	"accept-edits",
	"auto",
	"other",
]);

export function isAntigravityConversationId(value: string): boolean {
	return UUID_PATTERN.test(value);
}

export interface AntigravityNativeBackgroundWorkCounts {
	runningTaskCount: number;
	runningSubagentCount: number;
	pendingInputCount: number;
}

export interface AntigravityNativeBackgroundWorkObservation extends AntigravityNativeBackgroundWorkCounts {
	observedAtMs: number;
	// 最近一次后台计数或终端状态实际发生变化的时刻；重复无变化的标题刷新不得重置它，用于判断疑似陈旧计数。
	lastChangedAtMs?: number;
	activeSinceMs: number | null;
}

export function hasActiveAntigravityNativeBackgroundWork(
	counts:
		| Pick<AntigravityNativeBackgroundWorkCounts, "runningTaskCount" | "runningSubagentCount" | "pendingInputCount">
		| null
		| undefined,
): boolean {
	if (!counts) return false;
	return counts.runningTaskCount > 0 || counts.runningSubagentCount > 0 || counts.pendingInputCount > 0;
}

export function isAntigravityTerminalStateActiveExecution(terminalState: string | null | undefined): boolean {
	return terminalState === "working" || terminalState === "tool_use" || terminalState === "initializing";
}

export function isAntigravityActiveProcessEligibleForIdleStallAutoReview(input: {
	terminalState: string | null | undefined;
	backgroundWork: AntigravityNativeBackgroundWorkCounts | null | undefined;
}): boolean {
	if (isAntigravityTerminalStateActiveExecution(input.terminalState)) return false;
	if (hasActiveAntigravityNativeBackgroundWork(input.backgroundWork)) return false;
	// 仅在明确回报到非执行空闲态且无在途后台工作时允许 idle_stall 兜底；
	// working / tool_use / initializing 或存在运行中后台任务/子代理/待输入时绝不误翻。
	return input.terminalState === "idle";
}

// agy runs this command with the documented title payload on stdin. Keep account, path and
// conversation content out of the title stream. The incarnation ties it to this task's PTY.
// Trailing `bg=<tasks>,<subagents>,<pendingInputs>` carries non-sensitive integer counts so
// Kanban does not misclassify an idle-waiting-on-background-work turn as fully completed,
// and `mode=<default|plan|accept-edits|auto|other>` carries the sanitized cycle_mode so
// Plan Mode survives resume even when toggled via Shift+Tab before sending a turn.
export const ANTIGRAVITY_TITLE_CALLBACK_SCRIPT = `
const { readFileSync } = require("node:fs");
try {
   const payload = JSON.parse(readFileSync(0, "utf8"));
   const state = payload.tool_confirmation_pending === true ? "permission" : payload.agent_state;
   const conversationId = payload.conversation_id;
   if (payload.product === "antigravity" && typeof state === "string" && /^[a-z_]+$/.test(state) &&
       (conversationId === "" || (typeof conversationId === "string" && ${UUID_PATTERN}.test(conversationId)))) {
      const runningTaskCount =
         typeof payload.task_count === "number" && Number.isInteger(payload.task_count) && payload.task_count > 0
            ? payload.task_count
            : 0;
      const runningSubagentCount = Array.isArray(payload.subagents)
         ? payload.subagents.filter((entry) => entry && typeof entry === "object" && entry.status === "running").length
         : 0;
      const pendingInputCount =
         typeof payload.pending_input_count === "number" &&
         Number.isInteger(payload.pending_input_count) &&
         payload.pending_input_count > 0
            ? payload.pending_input_count
            : 0;
      const rawCycleMode = typeof payload.cycle_mode === "string" ? payload.cycle_mode.trim().toLowerCase() : "";
      const cycleMode =
         rawCycleMode === "" || rawCycleMode === "default"
            ? "default"
            : rawCycleMode === "plan" || rawCycleMode === "accept-edits" || rawCycleMode === "auto"
              ? rawCycleMode
              : "other";
      process.stdout.write([
         "${TITLE_PREFIX}",
         process.argv[2],
         state,
         conversationId || "-",
         "bg=" + runningTaskCount + "," + runningSubagentCount + "," + pendingInputCount,
         "mode=" + cycleMode,
      ].join(" "));
   }
} catch {
   // A malformed or absent state has no status to report.
}
`;

export interface AntigravityTerminalStatus {
	// A ready composer with no conversation clears the binding. Other ID-less states
	// can occur while a conversation is loading and carry no identity information.
	nativeSessionId: string | null | undefined;
	terminalState: string;
	// null 表示旧版 4 段协议未上报后台计数；非 null 表示 5/6 段协议的实时非负整数计数。
	backgroundWork: AntigravityNativeBackgroundWorkCounts | null;
	// null 表示旧版 4/5 段协议未上报 cycle_mode；非 null 表示 6 段协议白名单归一后的实时模式。
	cycleMode: AntigravityObservedCycleModeValue | null;
	event: SessionTransitionEvent | null;
}

function parseBackgroundWorkToken(token: string | undefined): AntigravityNativeBackgroundWorkCounts | null | "invalid" {
	if (token === undefined) return null;
	const match = BACKGROUND_WORK_TOKEN_PATTERN.exec(token);
	if (!match) return "invalid";
	const runningTaskCount = Number.parseInt(match[1] ?? "", 10);
	const runningSubagentCount = Number.parseInt(match[2] ?? "", 10);
	const pendingInputCount = Number.parseInt(match[3] ?? "", 10);
	if (
		!Number.isSafeInteger(runningTaskCount) ||
		!Number.isSafeInteger(runningSubagentCount) ||
		!Number.isSafeInteger(pendingInputCount)
	) {
		return "invalid";
	}
	return { runningTaskCount, runningSubagentCount, pendingInputCount };
}

function parseCycleModeToken(token: string | undefined): AntigravityObservedCycleModeValue | null | "invalid" {
	if (token === undefined) return null;
	if (!token.startsWith("mode=")) return "invalid";
	const value = token.slice("mode=".length);
	return ALLOWED_OBSERVED_CYCLE_MODES.has(value as AntigravityObservedCycleModeValue)
		? (value as AntigravityObservedCycleModeValue)
		: "invalid";
}

export function readAntigravityTerminalStatus(
	title: string,
	runtimeSessionIncarnationId: string,
): AntigravityTerminalStatus | null {
	const [prefix, incarnation, state, id, backgroundToken, cycleModeToken, ...extra] = title.split(" ");
	if (
		prefix !== TITLE_PREFIX ||
		incarnation !== runtimeSessionIncarnationId ||
		!id ||
		extra.length > 0 ||
		(id !== "-" && !isAntigravityConversationId(id))
	)
		return null;
	const parsedBackgroundWork = parseBackgroundWorkToken(backgroundToken);
	if (parsedBackgroundWork === "invalid") return null;
	const parsedCycleMode = parseCycleModeToken(cycleModeToken);
	if (parsedCycleMode === "invalid") return null;
	const backgroundWork = parsedBackgroundWork;
	const cycleMode = parsedCycleMode;
	const hasActiveBackgroundWork = hasActiveAntigravityNativeBackgroundWork(backgroundWork);
	const nativeSessionId = id === "-" ? (state === "idle" && !hasActiveBackgroundWork ? null : undefined) : id;
	switch (state) {
		case "initializing":
			return { nativeSessionId, terminalState: state, backgroundWork, cycleMode, event: null };
		case "working":
		case "tool_use":
			return {
				nativeSessionId,
				terminalState: state,
				backgroundWork,
				cycleMode,
				event: { type: "hook.to_in_progress" },
			};
		case "authenticating":
		case "reviewing":
			return {
				nativeSessionId,
				terminalState: state,
				backgroundWork,
				cycleMode,
				event: { type: "agent.terminal-status-user-turn", reviewReason: "attention" },
			};
		case "permission":
			return {
				nativeSessionId,
				terminalState: state,
				backgroundWork,
				cycleMode,
				event: {
					type: "agent.terminal-status-user-turn",
					reviewReason: "attention",
					userTurnKindOverride: "permission",
				},
			};
		case "error":
			return {
				nativeSessionId,
				terminalState: state,
				backgroundWork,
				cycleMode,
				event: { type: "agent.terminal-status-user-turn", reviewReason: "error" },
			};
		case "idle":
			if (hasActiveBackgroundWork) {
				// 主模型输出已结束，但原生后台任务/子代理/排队输入仍在运行：保持 agent 回合，
				// 不误入 awaiting_review、不提前起算 1 小时空闲待命回收，待全部完成后再交棒。
				return {
					nativeSessionId,
					terminalState: state,
					backgroundWork,
					cycleMode,
					event: { type: "hook.to_in_progress" },
				};
			}
			return {
				nativeSessionId,
				terminalState: state,
				backgroundWork,
				cycleMode,
				event: { type: "agent.terminal-status-user-turn", reviewReason: "hook" },
			};
		default:
			return null;
	}
}
