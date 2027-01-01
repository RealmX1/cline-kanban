import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

import { usesStructuredConversationService } from "../core/agent-catalog";
import type {
	RuntimeTaskInterruption,
	RuntimeTaskInterruptionDetails,
	RuntimeTaskInterruptionDetailsRequest,
	RuntimeTaskInterruptionKind,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { resolveSessionFacets } from "../core/session-activity";
import { legacyReclamationGaps, readStartupFailureLine, taskInterruptionLabels } from "../core/task-interruption";
import { classifyTaskInterruptionError } from "../core/task-interruption-message";
import { getTaskIncidentEventArchive } from "../task-incident-event-archive/task-incident-event-archive";
import { resolveTaskIncidentHistoryQueryScope } from "../task-incident-event-archive/task-incident-history-query-scope";
import {
	extractTaskInterruptionErrorLine,
	sanitizeTaskInterruptionMessage,
} from "../terminal/task-interruption-message";
import {
	isImmediateStartupErrorExitCode,
	MINIMUM_PTY_LIFETIME_TO_COUNT_AS_HEALTHY_TASK_SESSION_START_MS,
} from "../terminal/task-session-auto-restart-policy";
import {
	type DiagnosticEventJournalRecord,
	parseDiagnosticEventJournalRecordsFromJsonlText,
} from "./diagnostic-event-journal-record-reader";
import { formatUtcDayStamp, listDailySegmentFileNamesOldestFirst } from "./retained-append-only-file-segments";
import {
	getDiagnosticEventJournalChannelDirectoryPath,
	getDiagnosticEventJournalDirectoryPath,
} from "./rotating-jsonl-diagnostic-event-journal";

const interruptionDescriptions: Record<RuntimeTaskInterruptionKind, [string | null, string]> = {
	rate_limit: ["生成", "Agent 报告已达到使用上限，本轮停止。"],
	authentication: ["认证", "Agent 报告身份验证失败或账号访问受限。"],
	billing: ["计费", "Agent 报告计费异常，本轮停止。"],
	model_capacity: ["请求", "当前模型容量不足，本轮停止。"],
	server_error: ["请求", "Agent 报告服务端异常，本轮停止。"],
	startup_failed: ["启动", "未能启动 Agent 会话。"],
	startup_exit: ["启动", "Agent 进程在启动后很快退出。"],
	resume_timeout: ["恢复", "恢复原生会话时，等待响应超时。"],
	routing_timeout: ["连接", "查询账号工作区的路由信息超时。"],
	routing_failed: ["连接", "查询账号工作区的路由信息失败。"],
	connection_timeout: ["连接", "等待连接响应超时。"],
	connection_lost: ["连接", "与 Agent 的连接中断。"],
	session_missing: ["恢复", "恢复时没有找到指定的原生会话。"],
	user_interrupted: ["执行", "已收到用户中断操作。"],
	system_stopped: ["执行", "系统请求停止会话。"],
	interrupted: ["执行", "本轮被中断，未记录具体触发者。"],
	process_exit: ["进程退出", "Agent 进程异常退出，退出码本身不足以确定原因。"],
	runtime_lost: ["恢复", "运行时未能接回正在工作的进程。"],
	turn_failed: ["生成", "Agent 报告本轮执行失败。"],
	idle_reclaimed: ["空闲回收", "已观察到本轮交棒，随后回收了空闲进程。"],
	reclamation_unverified: ["空闲回收", "有本次进程的回收记录，尚不能确认回收前的交棒状态。"],
	reclamation_failed: ["进程回收", "运行时未能完成进程清理。"],
	unknown: [null, "已有异常状态，缺少进一步定位原因的证据。"],
};

const MAX_RAW_LENGTH = 1024;

type Channel = "task-session-abnormal-exit" | "codex-app-server-abnormal-exit-stderr-tail";

// 存量退出时间优先取当前进程的退出事件，避开会被历史补证改写的 summary.updatedAt。
async function readExitTime(
	workspaceIds: string[],
	request: RuntimeTaskInterruptionDetailsRequest,
	exitCode: number,
	since: number,
) {
	const { entries } = await getTaskIncidentEventArchive().list({
		workspaceIds,
		taskId: request.taskId,
		occurredAtOrAfter: since,
		limit: 32,
	});
	return (
		entries.find(
			(event) =>
				event.conversationSessionId === request.conversationSessionId &&
				event.runtimeSessionIncarnationId === request.runtimeSessionIncarnationId &&
				event.kind === "session_process_exited_nonzero" &&
				event.code === String(exitCode),
		)?.occurredAt ?? null
	);
}

interface EvidenceQuery {
	request: RuntimeTaskInterruptionDetailsRequest;
	workspaceIds: string[];
	since: number;
	at: number;
	failureTime: number | null;
	actualExit: boolean;
	exitCode: number | null;
}

// 每次按事件时刻、最后输出、当前轮起点定位，不从今天往前盲扫。兼容轮转前的平铺布局。
async function evidenceFiles(channel: Channel, query: EvidenceQuery) {
	const dir = getDiagnosticEventJournalChannelDirectoryPath(channel);
	const root = getDiagnosticEventJournalDirectoryPath();
	const [daily, legacy] = await Promise.all([readdir(dir).catch(() => []), readdir(root).catch(() => [])]);
	const target = formatUtcDayStamp(query.at);
	const start = formatUtcDayStamp(query.since);
	const days = [target, start, formatUtcDayStamp(query.at + 86_400_000), formatUtcDayStamp(query.at - 86_400_000)];
	const segments = listDailySegmentFileNamesOldestFirst(daily, ".jsonl").reverse();
	const files = [...new Set(days)].flatMap((day) =>
		day < start ? [] : segments.filter((name) => name.startsWith(day)).map((name) => join(dir, name)),
	);
	const previous = legacy
		.filter((name) => name.startsWith(channel) && /^(?:\.\d+)?\.jsonl$/u.test(name.slice(channel.length)))
		.sort((a, b) => (Number(a.split(".")[1]) || 0) - (Number(b.split(".")[1]) || 0));
	return [...files, ...previous.map((name) => join(root, name))].slice(0, 12);
}

// 诊断文件含旧记录和任意未知字段。仅对已知的结构化通道接受没有退出码的进程信号。
function structuredConversationName(transport: unknown): string | null {
	if (transport === "claude_agent_sdk_subprocess") return "Claude Code 对话";
	if (transport === "codex_app_server_subprocess") return "Codex 对话";
	if (transport === "acp_stdio_subprocess") return "ACP";
	return null;
}

function matchesRecord(row: DiagnosticEventJournalRecord, channel: Channel, query: EvidenceQuery) {
	const { request } = query;
	if (
		typeof row.workspaceId !== "string" ||
		!query.workspaceIds.includes(row.workspaceId) ||
		row.runtimeSessionIncarnationId !== request.runtimeSessionIncarnationId ||
		(row.turnSequence !== undefined && row.turnSequence !== request.turnSequence)
	)
		return false;
	if (channel === "codex-app-server-abnormal-exit-stderr-tail")
		return query.actualExit && row.conversationSessionId === request.conversationSessionId;
	if (row.taskId !== request.conversationSessionId) return false;
	if ("failureMessage" in row)
		return (
			query.failureTime !== null &&
			row.observedAtMs === query.failureTime &&
			row.turnSequence === request.turnSequence
		);
	return (
		query.actualExit &&
		row.exitCode === query.exitCode &&
		(row.exitCode !== null ||
			(structuredConversationName(row.sessionTransport) !== null && typeof row.signal === "string"))
	);
}

// 上限略大于单个 8 MiB 分片，按块读齐匹配记录即停。只解析携带目标代号的候选行，
// 不把整段或整个目录装进内存。轮转、权限变化、末行只写了一半均应保留其他可用证据。
async function readRecords(channel: Channel, query: EvidenceQuery) {
	const records: { failure?: DiagnosticEventJournalRecord; exit?: DiagnosticEventJournalRecord } = {};
	const needsFailure = channel === "task-session-abnormal-exit" && query.failureTime !== null;
	const match = JSON.stringify(query.request.runtimeSessionIncarnationId ?? query.request.conversationSessionId);
	let budget = 9 * 1024 * 1024;
	for (const path of await evidenceFiles(channel, query)) {
		if (budget <= 0) break;
		const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
		if (!file) continue;
		try {
			if (!(await file.stat()).isFile()) continue;
			let rest = "";
			const input = file.createReadStream({
				autoClose: false,
				end: budget - 1,
				encoding: "utf8",
				highWaterMark: 128 * 1024,
			});
			for await (const chunk of input) {
				budget -= Buffer.byteLength(chunk);
				const lines = (rest + chunk).split("\n");
				rest = lines.pop() ?? "";
				for (const line of lines) {
					if (!line.includes(match)) continue;
					const row = parseDiagnosticEventJournalRecordsFromJsonlText(line, query.since)[0];
					if (!row || !matchesRecord(row, channel, query)) continue;
					// 新退出事件明确没有前序失败时，摘要时间就是退出时间，无须再扫描旧分片。
					// 老日志没有此字段，仍需兼容同一轮先失败再退出以及两条日志乱序写入。
					if (
						needsFailure &&
						!records.failure &&
						!("failureMessage" in row) &&
						row.priorInterruptionObservedAtMs === null &&
						(structuredConversationName(row.sessionTransport) !== null || row.observedAtMs === query.failureTime)
					)
						return { exit: row, failure: undefined };
					// 同一轮可先失败再退出。保留原始失败消息，同时从退出事件单独取信号。
					if ("failureMessage" in row) records.failure ??= row;
					else records.exit ??= row;
					if ((!needsFailure || records.failure) && (!query.actualExit || records.exit)) return records;
				}
			}
		} catch {
			// 读取期间分片可能被保留策略回收。
		} finally {
			await file.close().catch(() => {});
		}
	}
	return records;
}

function errorLine(row: DiagnosticEventJournalRecord) {
	const tail = row.terminalTailText ?? row.stderrTailText;
	const line = typeof tail === "string" && extractTaskInterruptionErrorLine(tail);
	return line ? sanitizeTaskInterruptionMessage(line) : null;
}

// 仅补充旧 PTY 的退出细节，当前进程有有效对话进展、建立了原生身份或已交棒时无法认定为启动秒退。
function isLegacyStartupExit(summary: RuntimeTaskSessionSummary, exitedAt: number | null) {
	const startedAt = summary.startedAt;
	const identity = summary.agentNativeConversationSessionIdentity;
	const handoff = summary.lastAgentConversationUserHandoffObservation;
	return (
		!summary.interruptionEvidence &&
		summary.sessionTransport === "pty_terminal" &&
		startedAt !== null &&
		exitedAt !== null &&
		exitedAt >= startedAt &&
		exitedAt - startedAt < MINIMUM_PTY_LIFETIME_TO_COUNT_AS_HEALTHY_TASK_SESSION_START_MS &&
		isImmediateStartupErrorExitCode(summary.exitCode) &&
		(summary.lastEffectiveAgentConversationActivityObservation?.observedAtMs ?? 0) < startedAt &&
		!(
			identity &&
			identity.observedAt >= startedAt &&
			identity.identityEstablishmentMethod !== "kanban_assigned_before_agent_launch"
		) &&
		!(handoff?.signalConfidence === "harness_turn_complete" && handoff.observedAtMs >= startedAt)
	);
}

function describeReclamation(summary: RuntimeTaskSessionSummary, interruption: RuntimeTaskInterruption) {
	const result = summary.agentSessionRuntimeReclamationOutcome;
	if (
		!result ||
		!result.runtimeSessionIncarnationId ||
		result.runtimeSessionIncarnationId !== interruption.runtimeSessionIncarnationId
	)
		return null;
	const pids = result.survivingDescendantPids;
	const facts = [
		result.rootProcessExitConfirmed ? "根进程已退出" : "根进程退出未确认",
		result.descendantProcessesExitConfirmed ? "后代进程已退出" : "后代进程退出未确认",
	];
	if (pids.length) facts.push(`残留 PID ${pids.slice(0, 10).join("、")}${pids.length > 10 ? " 等" : ""}`);
	if (interruption.kind === "reclamation_unverified")
		facts.push(...legacyReclamationGaps(summary, interruption.turnSequence));
	return {
		phase: result.reclamationTrigger === "park_abandoned" ? "后台等待回收" : "空闲回收",
		text: `${facts.join("，")}。`,
		raw: result.failureReason ? sanitizeTaskInterruptionMessage(result.failureReason) : null,
	};
}

export async function readTaskInterruptionDetails(
	workspaceId: string,
	request: RuntimeTaskInterruptionDetailsRequest,
	summary: RuntimeTaskSessionSummary,
	interruption: RuntimeTaskInterruption,
): Promise<RuntimeTaskInterruptionDetails> {
	let { kind, observedAtMs } = interruption;
	const { exitCode } = interruption;
	if (kind === "startup_exit" && summary.startupBlocker === "claude_workspace_trust") {
		return {
			label: interruption.label,
			explanation: "Claude 在完成目录信任前停止，未能确认首条需求已提交。请核对原始需求和会话记录。",
			phase: "启动",
			exitCode,
			observedAtMs,
			signal: null,
			raw: null,
			truncated: false,
			source: "目录信任提示",
			unavailableReason: null,
		};
	}
	let raw: string | null = null;
	let source: string | null = null;
	let signal: string | null = null;
	let missing = "没有找到可安全展示的同次错误原文，记录可能未留存或已过期。";
	const report = summary.agentTurnFailureReportedByHarness;
	const recovery = ["idle_reclaimed", "reclamation_unverified", "reclamation_failed"].includes(kind)
		? describeReclamation(summary, interruption)
		: null;
	if (recovery) {
		raw = recovery.raw;
		source = "进程回收记录";
	} else if (
		report &&
		report.turnSequence === request.turnSequence &&
		report.runtimeSessionIncarnationId === request.runtimeSessionIncarnationId &&
		["rate_limit", "authentication", "billing", "server_error", "turn_failed"].includes(kind)
	) {
		raw = /^[a-z_]{1,64}$/u.test(report.failureType) ? report.failureType : null;
		source = "Agent 报告的错误类型";
	} else {
		const turn = summary.agentResponseGenerationTurnStarted;
		const since = Math.max(
			request.createdAt,
			summary.startedAt ?? 0,
			turn?.turnSequence === request.turnSequence ? turn.startedAt : 0,
		);
		const { workspaceIds } = await resolveTaskIncidentHistoryQueryScope({
			workspaceId,
			taskCardCreatedAt: request.createdAt,
		});
		const facets = resolveSessionFacets(summary);
		const hasProcess =
			!!request.runtimeSessionIncarnationId && (facets.liveness === "exited" || facets.liveness === "interrupted");
		const nonzero = exitCode !== null && exitCode !== 0;
		const signalExit =
			exitCode === null &&
			facets.liveness === "exited" &&
			usesStructuredConversationService(summary.sessionTransport);
		const actualExit = hasProcess && (nonzero || signalExit);
		if (observedAtMs === null && hasProcess && nonzero) {
			observedAtMs = await readExitTime(workspaceIds, request, exitCode, since).catch(() => null);
			if (observedAtMs !== null) source = "进程退出告警";
		}
		const evidence = summary.interruptionEvidence;
		const failureTime =
			evidence &&
			evidence.observedAtMs === interruption.observedAtMs &&
			evidence.turnSequence === request.turnSequence &&
			evidence.runtimeSessionIncarnationId === request.runtimeSessionIncarnationId
				? evidence.observedAtMs
				: null;
		const query = {
			workspaceIds,
			request,
			since,
			at: observedAtMs ?? summary.lastOutputAt ?? since,
			exitCode,
			failureTime,
			actualExit,
		};
		// 启动失败可能尚未获得新进程代号，必须精确匹配失败时间与回合，禁止套用先前的退出记录。
		if (actualExit || failureTime !== null) {
			const { failure, exit: record } = await readRecords("task-session-abnormal-exit", query);
			if (record) {
				observedAtMs ??= Date.parse(String(record.recordedAtIso));
				if (typeof record.signal === "number" && record.signal > 0) signal = String(record.signal);
				if (typeof record.signal === "string" && /^SIG[A-Z0-9]+$/u.test(record.signal)) signal = record.signal;
				raw = errorLine(record);
				const name = structuredConversationName(record.sessionTransport);
				source = name ? `${name} 标准错误` : "终端退出记录";
			}
			if (typeof failure?.failureMessage === "string") {
				raw = sanitizeTaskInterruptionMessage(failure.failureMessage);
				source = signal ? "会话失败及进程退出记录" : "会话失败记录";
			}
			if ((failure || record) && !raw) missing = "本次记录没有可安全展示的错误原文。";
		}
		if (kind === "process_exit" && actualExit && isLegacyStartupExit(summary, observedAtMs)) kind = "startup_exit";
		if (
			!raw &&
			actualExit &&
			summary.agentId === "codex" &&
			!usesStructuredConversationService(summary.sessionTransport)
		) {
			const { exit: host } = await readRecords("codex-app-server-abnormal-exit-stderr-tail", query);
			if (host) {
				const failure = host.hostFailureMessage || host.appServerSpawnErrorMessage;
				raw = (typeof failure === "string" ? sanitizeTaskInterruptionMessage(failure) : null) ?? errorLine(host);
				source = "Codex 原生控制宿主";
				observedAtMs ??= Date.parse(String(host.recordedAtIso));
			}
		}
		if (!raw && actualExit && nonzero) {
			const hint = readStartupFailureLine(summary);
			const line = hint && extractTaskInterruptionErrorLine(hint);
			if (line) {
				raw = sanitizeTaskInterruptionMessage(line);
				source = "启动失败提示（摘录）";
			}
		}
		if (
			!raw &&
			!evidence &&
			facets.liveness === "failed" &&
			usesStructuredConversationService(summary.sessionTransport) &&
			summary.warningMessage
		) {
			// 旧告警槽缺少独立错误时间与代次，仅允许已经识别为错误行的文本。
			const line = extractTaskInterruptionErrorLine(summary.warningMessage);
			if (line) {
				raw = sanitizeTaskInterruptionMessage(line);
				source = `${structuredConversationName(summary.sessionTransport)} 会话告警`;
			}
		}
		if (raw && (kind === "process_exit" || kind === "startup_exit" || kind === "unknown")) {
			// 只细化详情，取证结果不写回摘要、不影响分组或控制流程。
			kind = classifyTaskInterruptionError(raw.replace(/\s+/gu, " ")) ?? kind;
		}
	}
	const [phase, explanation] = interruptionDescriptions[kind];
	return {
		label: kind === interruption.kind ? interruption.label : taskInterruptionLabels[kind],
		explanation: explanation + (recovery?.text ?? ""),
		phase: recovery?.phase ?? phase,
		exitCode,
		signal,
		observedAtMs,
		raw: raw?.slice(0, MAX_RAW_LENGTH) ?? null,
		truncated: (raw?.length ?? 0) > MAX_RAW_LENGTH,
		source,
		unavailableReason: raw || recovery || ["user_interrupted", "system_stopped"].includes(kind) ? null : missing,
	};
}
