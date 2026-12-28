import type { RuntimeTaskInterruptionEvidence, RuntimeTaskSessionSummary } from "../core/api-contract";
import { appendDiagnosticEventToRotatingJsonlJournal } from "../diagnostics/rotating-jsonl-diagnostic-event-journal";
import { sanitizeTaskInterruptionMessage } from "./task-interruption-message";

// 启动准备与原生回合失败并不一定有进程退出。未成功启动时不能创建假的运行代次，
// 因此详情按工作区、会话、代次、回合和此次错误的时间精确匹配，不借用上次退出记录。
export function recordTaskInterruptionFailureMessage(
	workspaceId: string | null | undefined,
	summary: RuntimeTaskSessionSummary,
	message: string | null | undefined,
	evidence: RuntimeTaskInterruptionEvidence | null | undefined = summary.interruptionEvidence,
): void {
	if (!workspaceId || !evidence || !message) return;
	const failureMessage = sanitizeTaskInterruptionMessage(message);
	if (!failureMessage) return;
	appendDiagnosticEventToRotatingJsonlJournal("task-session-abnormal-exit", {
		workspaceId,
		taskId: summary.taskId,
		agentId: summary.agentId,
		runtimeSessionIncarnationId: evidence.runtimeSessionIncarnationId,
		turnSequence: evidence.turnSequence,
		observedAtMs: evidence.observedAtMs,
		exitCode: null,
		failureMessage: failureMessage.slice(0, 16_000),
	});
}
