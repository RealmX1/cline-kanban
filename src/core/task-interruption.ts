import { usesStructuredConversationService } from "./agent-catalog";
import { classifyAgentTurnFailureType } from "./agent-turn-failure-reported-by-harness";
import type { RuntimeTaskInterruption, RuntimeTaskInterruptionKind, RuntimeTaskSessionSummary } from "./api-contract";
import {
	currentTaskInterruptionEvidence,
	hasActiveBackgroundWorkEvidence,
	isSessionInterruptedMidWork,
	resolveSessionFacets,
} from "./session-activity";
import { classifyTaskInterruptionError } from "./task-interruption-message";

export const CODEX_CHAT_LOGIN_WARNING = "请在运行设备重新登录 Codex 并检查订阅路由。";

export function nativeChatLoginWarning(agentId: RuntimeTaskSessionSummary["agentId"]) {
	switch (agentId) {
		case "codex":
			return CODEX_CHAT_LOGIN_WARNING;
		case "claude":
			return "请在运行设备重新登录 Claude Code 并检查订阅路由。";
		case "antigravity":
			return "请在运行设备重新登录 Antigravity 并检查个人 Google 订阅和路由。";
		default:
			return undefined;
	}
}
export const taskInterruptionLabels: Record<RuntimeTaskInterruptionKind, string> = {
	rate_limit: "触限",
	model_capacity: "模型容量不足",
	authentication: "认证失败",
	billing: "账单异常",
	server_error: "服务端错误",
	startup_failed: "启动失败",
	startup_exit: "启动后秒退",
	resume_timeout: "恢复超时",
	routing_timeout: "路由超时",
	routing_failed: "路由失败",
	connection_timeout: "连接超时",
	connection_lost: "连接中断",
	session_missing: "会话不存在",
	user_interrupted: "用户中断",
	system_stopped: "系统停止",
	interrupted: "中断",
	process_exit: "异常退出",
	runtime_lost: "运行时失联",
	turn_failed: "回合失败",
	idle_reclaimed: "已回收",
	reclamation_unverified: "回收待核实",
	reclamation_failed: "回收异常",
	unknown: "原因未知",
};

export function harnessFailureKind(type: string): RuntimeTaskInterruptionKind {
	switch (classifyAgentTurnFailureType(type)) {
		case "usage_limit":
			return "rate_limit";
		case "account_or_billing":
			return type === "billing_error" ? "billing" : "authentication";
		default:
			return type === "server_error" ? "server_error" : "turn_failed";
	}
}

// 96ac12ecb 开始主动停止 PTY 会保留用户回合。旧数据没有写入版本，故仅处理修复提交前
// 已完成回收的记录。不能按 updatedAt 判断（恢复时回填历史活动也会刷新它）。
const LEGACY_RECLAMATION_END = Date.parse("2026-12-15T00:23:49+08:00");

function legacyReclamation(
	summary: RuntimeTaskSessionSummary,
	turn: number,
): "idle_reclaimed" | "reclamation_unverified" | undefined {
	const result = summary.agentSessionRuntimeReclamationOutcome;
	if (
		!result ||
		!summary.runtimeSessionIncarnationId ||
		result.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId ||
		result.sessionTransport !== "pty_terminal" ||
		summary.sessionTransport !== "pty_terminal" ||
		result.reclamationTrigger !== "response_generation_grace_period_expired" ||
		summary.pid !== null ||
		summary.reviewReason !== "error" ||
		(summary.exitCode !== 143 && summary.exitCode !== 129) ||
		result.attemptedAt >= LEGACY_RECLAMATION_END
	)
		return undefined;
	return legacyReclamationGaps(summary, turn).length ? "reclamation_unverified" : "idle_reclaimed";
}

// 归组和详情共用同一组证据。详情只返回缺项说明，避免把告警正文带出摘要。
export function legacyReclamationGaps(summary: RuntimeTaskSessionSummary, turn: number): string[] {
	const result = summary.agentSessionRuntimeReclamationOutcome;
	if (!result) return ["没有回收记录"];
	const idle = summary.currentAgentProcessUserTurnIdleRetentionStarted;
	const handoff = summary.lastAgentConversationUserHandoffObservation;
	const gaps: string[] = [];
	if (!result.completedAt || result.nextRetryAt !== null) gaps.push("回收尚未确认完成");
	if (result.completedAt && (result.completedAt >= LEGACY_RECLAMATION_END || result.completedAt < result.attemptedAt))
		gaps.push("回收完成时间不在可核实的历史区间内");
	if (
		result.failureReason !== null ||
		result.survivingDescendantPids.length > 0 ||
		!result.rootProcessExitConfirmed ||
		!result.descendantProcessesExitConfirmed
	)
		gaps.push("回收清理结果不完整");
	if (
		!turn ||
		handoff?.turnSequence !== turn ||
		handoff.signalConfidence !== "harness_turn_complete" ||
		handoff.observedAtMs > result.attemptedAt
	)
		gaps.push("缺少本轮完成交棒的证据");
	// 恢复已交棒的会话会另起进程。历史交棒可早于本代启动，当前进程待命锚点必须属于本代。
	if (
		!summary.startedAt ||
		!idle ||
		idle.turnSequence !== turn ||
		idle.stoppedAt < summary.startedAt ||
		idle.stoppedAt > result.attemptedAt
	)
		gaps.push("缺少本次进程的空闲起点");
	else if (
		idle.signalConfidence !== "harness_turn_complete" &&
		!(idle.signalConfidence === "structured_user_turn" && handoff && handoff.observedAtMs < summary.startedAt)
	)
		gaps.push("空闲信号不足以确认本轮完成");
	const report = summary.agentTurnFailureReportedByHarness;
	if (handoff && report?.turnSequence === turn && report.observedAtMs >= handoff.observedAtMs)
		gaps.push("交棒后本轮又有失败记录");
	if (handoff && (summary.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? 0) > handoff.observedAtMs)
		gaps.push("交棒后又有输入");
	if (
		summary.warningMessage ||
		summary.automaticAgentFailureContinuation ||
		summary.connectionRetry ||
		summary.codexNativeTurnVerificationPending ||
		summary.awaitingDispatchedBackgroundWork
	)
		gaps.push("仍有告警或待核实工作");
	if (hasActiveBackgroundWorkEvidence(summary.activeBackgroundWork)) gaps.push("仍有后台活动记录");
	return gaps;
}

// 仅识别运行时固定格式及本次退出码，不能把任意告警当成错误正文。
export function readStartupFailureLine(summary: RuntimeTaskSessionSummary): string | null {
	if (
		summary.exitCode === null ||
		(!summary.warningMessage?.startsWith(
			`会话启动后立即异常退出（退出码 ${summary.exitCode}），已停止自动重启以保留上方报错。`,
		) &&
			!summary.warningMessage?.startsWith(
				`Codex 工作区路由发现未成功（退出码 ${summary.exitCode}），已停止自动重启。`,
			))
	)
		return null;
	return summary.warningMessage.match(/最后一次退出前的输出：「([^」\n\r]+)」/u)?.[1] ?? null;
}

// 未加载项目不存在可接回的执行服务。只读投影不使用当前时间虚构进程退出时刻。
export function unclaimedAgentTurnInterruption(summary: RuntimeTaskSessionSummary): RuntimeTaskInterruption {
	return {
		kind: "runtime_lost",
		label: taskInterruptionLabels.runtime_lost,
		observedAtMs: null,
		exitCode: null,
		conversationSessionId: summary.taskId,
		runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
		turnSequence: summary.agentResponseGenerationTurnSequence ?? 0,
	};
}

/** 看板展示事实。不得把历史回收推断写回用户回合、触发自动移列或改变执行资格。 */
export function resolveTaskInterruption(summary: RuntimeTaskSessionSummary): RuntimeTaskInterruption | undefined {
	const facets = resolveSessionFacets(summary);
	if (facets.turnOwner !== "user") return undefined;
	const runtimeSessionIncarnationId = summary.runtimeSessionIncarnationId ?? null;
	const turnSequence = summary.agentResponseGenerationTurnSequence ?? 0;
	const recovery = summary.agentSessionRuntimeReclamationOutcome;
	// 同一进程也可能已收到新一轮输入。失败与主动放弃回收分开，后者虽未退出但无失败记录。
	const failedRecovery =
		runtimeSessionIncarnationId &&
		recovery?.runtimeSessionIncarnationId === runtimeSessionIncarnationId &&
		(recovery.failureReason || recovery.survivingDescendantPids.length > 0) &&
		recovery.attemptedAt >=
			Math.max(
				summary.agentResponseGenerationTurnStarted?.startedAt ?? 0,
				summary.agentConversationPromptSubmissionAcceptance?.attemptedAtMs ?? 0,
			);
	if (!isSessionInterruptedMidWork(facets) && !(failedRecovery && facets.userTurnKind === "review")) return undefined;
	const make = (kind: RuntimeTaskInterruptionKind, observedAtMs: number | null): RuntimeTaskInterruption => ({
		kind,
		observedAtMs,
		runtimeSessionIncarnationId,
		turnSequence,
		conversationSessionId: summary.taskId,
		exitCode: summary.exitCode,
		label:
			kind === "process_exit" && summary.exitCode !== null
				? `异常退出 · ${summary.exitCode}`
				: taskInterruptionLabels[kind],
	});
	const report = summary.agentTurnFailureReportedByHarness;
	const current = currentTaskInterruptionEvidence(summary);
	if (summary.startupBlocker === "claude_workspace_trust" && facets.userTurnKind === "interrupted") {
		return { ...make("startup_exit", current?.observedAtMs ?? null), label: "目录信任未完成" };
	}
	if (
		failedRecovery &&
		(!current || ["system_stopped", "interrupted", "process_exit"].includes(current.kind)) &&
		!(report?.turnSequence === turnSequence && report.runtimeSessionIncarnationId === runtimeSessionIncarnationId)
	) {
		return make("reclamation_failed", recovery.completedAt ?? recovery.attemptedAt);
	}
	if (facets.userTurnKind === "interrupted" || facets.liveness === "interrupted") {
		const known =
			current && ["user_interrupted", "system_stopped", "interrupted", "runtime_lost"].includes(current.kind);
		return make(known ? current.kind : "interrupted", known ? current.observedAtMs : null);
	}
	if (report?.turnSequence === turnSequence && report.runtimeSessionIncarnationId === runtimeSessionIncarnationId) {
		return make(harnessFailureKind(report.failureType), report.observedAtMs);
	}
	// 已回收只允许由下面的完整证据链推出，拒绝直接采信外来的展示标签。
	if (current && current.kind !== "idle_reclaimed") {
		const kind =
			current.kind === "unknown" && current.peerReportedKind === "routing_failed" ? "routing_failed" : current.kind;
		return make(kind, current.observedAtMs);
	}
	if (facets.liveness === "failed")
		return make(usesStructuredConversationService(summary.sessionTransport) ? "unknown" : "startup_failed", null);
	if (facets.liveness === "exited") {
		const line = readStartupFailureLine(summary);
		if (line) return make(classifyTaskInterruptionError(line) ?? "startup_exit", null);
		const reclaimed = legacyReclamation(summary, turnSequence);
		if (reclaimed) return make(reclaimed, summary.agentSessionRuntimeReclamationOutcome?.completedAt ?? null);
	}
	if (summary.exitCode !== null && summary.exitCode !== 0) return make("process_exit", null);
	return make("unknown", null);
}
