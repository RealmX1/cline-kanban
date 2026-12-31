import { Option } from "commander";
import { queryAgentSessionPtyHostDiagnosticsWithoutRuntime } from "../agent-session-pty-host/runtime-client/agent-session-pty-host-runtime-diagnostics";
import {
	type AgentSessionPtyHostDiagnostics,
	macOSLoginSessionWarnings,
} from "../core/agent-session-pty-host-diagnostics-contract";
import { getKanbanRuntimePort } from "../core/runtime-endpoint";
import { networkGroups, networkReport, renderNetworkReport } from "../diagnostics/network-usage-report";
import {
	type PerformanceMetric,
	performanceMetrics,
	performanceReport,
	renderPerformanceReport,
} from "../diagnostics/performance-report";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { createRuntimeTrpcClient } from "./task";
// `kanban diagnostics …`：只读地汇总本机诊断 journal。直接读 ~/.cline/kanban/diagnostic-event-journals，
// 不依赖运行时在线（运行时挂了、或者想事后复盘时同样可用）。

import type { Command } from "commander";
import { readDiagnosticEventJournalRecords } from "../diagnostics/diagnostic-event-journal-record-reader";
import {
	buildDiagnosticRetentionWindowReport,
	renderDiagnosticRetentionWindowReportAsText,
} from "../diagnostics/diagnostic-retention-window-report";
import {
	listRuntimeProcessStderrMirrorSegments,
	readRuntimeProcessStderrMirrorTailLines,
} from "../diagnostics/runtime-process-stderr-mirror-log-reader";
import {
	aggregateTaskResourceUsageReport,
	type TaskResourceUsageReport,
	type TaskResourceUsageReportFilter,
} from "../diagnostics/task-resource-usage-report-aggregation";
import { renderTaskResourceUsageReportAsText } from "../diagnostics/task-resource-usage-report-text-rendering";
import { getTaskIncidentEventArchiveDirectory } from "../task-incident-event-archive/task-incident-event-archive";

const REPORT_WINDOW_DURATION_UNIT_MS: Readonly<Record<string, number>> = {
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
};

// "30m" / "24h" / "7d" → 毫秒；认不出返回 null。
export function parseReportWindowDurationTextToMs(durationText: string): number | null {
	const match = /^(\d+(?:\.\d+)?)([mhd])$/.exec(durationText.trim());
	if (!match) {
		return null;
	}
	const unitMs = REPORT_WINDOW_DURATION_UNIT_MS[match[2] ?? ""];
	return unitMs === undefined ? null : Math.round(Number.parseFloat(match[1] ?? "0") * unitMs);
}

export function buildTaskResourceUsageReportFromDiagnosticJournals(input: {
	filter: TaskResourceUsageReportFilter;
	reportWindowStartedAtEpochMs: number | null;
	reportGeneratedAtEpochMs: number;
}): TaskResourceUsageReport {
	const since = input.reportWindowStartedAtEpochMs;
	return aggregateTaskResourceUsageReport({
		processLifetimeEpisodeRecords: readDiagnosticEventJournalRecords(
			"task-attributed-process-lifetime-episode",
			since,
		),
		periodicResourceSnapshotRecords: readDiagnosticEventJournalRecords(
			"task-attributed-process-tree-periodic-resource-snapshot",
			since,
		),
		toolCallExecutionOutcomeRecords: readDiagnosticEventJournalRecords("agent-tool-call-execution-outcome", since),
		hookCliInvocationResourceUsageRecords: readDiagnosticEventJournalRecords(
			"kanban-hook-cli-invocation-resource-usage",
			since,
		),
		kanbanRuntimeProcessSelfResourceSampleRecords: readDiagnosticEventJournalRecords(
			"kanban-runtime-process-self-resource-sample",
			since,
		),
		// token 是会话累计值、磁盘是最近一次测量：两者都不按时间窗截断，否则窗口外开始的会话会整个消失。
		modelTokenUsageCumulativeSnapshotRecords: readDiagnosticEventJournalRecords(
			"task-agent-conversation-model-token-usage-cumulative-snapshot",
			null,
		),
		worktreeDiskUsageMeasurementRecords: readDiagnosticEventJournalRecords(
			"task-worktree-disk-usage-measurement",
			null,
		),
		filter: input.filter,
		reportWindowStartedAtEpochMs: since,
		reportGeneratedAtEpochMs: input.reportGeneratedAtEpochMs,
	});
}

export function registerDiagnosticsCommand(program: Command): void {
	const diagnostics = program
		.command("diagnostics")
		.description("Read Kanban's local diagnostic journals (read-only; works without the runtime running).");

	const perf = diagnostics
		.command("performance")
		.description("从本机诊断分段汇总性能与待查线索，离线只读。")
		.option("--since <duration>", "查询跨度，如 30m、6h、7d", "6h")
		.option("--until <time>", "窗口结束时间，含时区的 ISO 时间")
		.option("--compare", "比较相邻等长窗口")
		.addOption(new Option("--group-by <group>", "按最近进程样本的存活会话数分组").choices(["workload"]))
		.option("--json", "输出机器可读的汇总");
	function runPerformance(metric?: PerformanceMetric) {
		const o = perf.opts<{ since: string; until?: string; compare?: boolean; groupBy?: string; json?: boolean }>();
		const span = parseReportWindowDurationTextToMs(o.since);
		const until = o.until === undefined ? Date.now() : Date.parse(o.until);
		if (
			!span ||
			!Number.isSafeInteger(span) ||
			!Number.isFinite(until) ||
			until < 2 * span ||
			(o.until !== undefined && !/(?:Z|[+-]\d{2}:\d{2})$/iu.test(o.until))
		)
			return perf.error("请指定有效正时长，结束时间需含时区。");
		const report = performanceReport({
			until,
			span,
			compare: Boolean(o.compare),
			groupByWorkload: o.groupBy === "workload",
			metric,
		});
		process.stdout.write(o.json ? JSON.stringify(report) + "\n" : renderPerformanceReport(report));
	}
	perf.action(() => runPerformance());
	perf
		.command("overhead")
		.configureHelp({ showGlobalOptions: true })
		.description("检查采集、排队、Hook 和查询开销")
		.action(() => runPerformance("overhead"));
	perf
		.command("explain")
		.configureHelp({ showGlobalOptions: true })
		.description("显示指定指标的来源与相关测量")
		.addOption(new Option("--metric <name>").choices([...performanceMetrics]).makeOptionMandatory())
		.action((o: { metric: PerformanceMetric }) => runPerformance(o.metric));

	diagnostics
		.command("network-usage")
		.description("查看本机网络消耗、分层来源和覆盖缺口。")
		.option("--since <duration>", "统计时长，如 30m、24h、7d", "24h")
		.option("--compare", "对比上一时段及昨日同期")
		.addOption(new Option("--group-by <group>", "归因维度").choices([...networkGroups]).default("feature"))
		.option("--json", "输出 JSON")
		.action((o: { since: string; groupBy: (typeof networkGroups)[number]; compare?: boolean; json?: boolean }) => {
			const span = parseReportWindowDurationTextToMs(o.since);
			if (!span || !Number.isSafeInteger(span) || span > Number.MAX_SAFE_INTEGER / 2) {
				process.stderr.write("请指定有效的正时长，例如 30m、24h、7d。\n");
				process.exitCode = 1;
				return;
			}
			const now = Date.now();
			const report = networkReport(
				readDiagnosticEventJournalRecords(
					"network-usage-window",
					now - Math.max(3600000, o.compare ? Math.max(2 * span, 86400000 + span) : span),
				),
				now,
				span,
				o.groupBy,
				Boolean(o.compare),
			);
			process.stdout.write(o.json ? JSON.stringify(report, null, 2) + "\n" : renderNetworkReport(report));
		});
	diagnostics
		.command("retention")
		.description("只读汇报诊断 journal、运行时 stderr 镜像、外部日志与任务告警档案实际保住的窗口、体积与日均增速。")
		.option("--json", "输出机器可读 JSON。")
		.action(async (options: { json?: boolean }) => {
			// 进程内计数只活在运行时内存里：在线就问它一次（短超时、不重试），离线如实注明。
			const runtimeProcessCounters = await createRuntimeTrpcClient(null, {
				requestTimeoutMs: 3_000,
				retryWhileKanbanRuntimeRestarts: false,
			})
				.runtime.getDiagnosticRetentionProcessCounters.query()
				.then(
					(counters) => ({ status: "observed" as const, counters }),
					(error: unknown) => ({
						status: "unavailable" as const,
						reason: `端口 ${getKanbanRuntimePort()} 上的运行时不可达或拒绝：${error instanceof Error ? error.message : String(error)}`,
					}),
				);
			const report = await buildDiagnosticRetentionWindowReport({
				runtimeHomeDirectoryPath: getRuntimeHomePath(),
				taskIncidentEventArchiveDirectoryPath: getTaskIncidentEventArchiveDirectory(),
				nowEpochMs: Date.now(),
				runtimeProcessCounters,
			});
			process.stdout.write(
				options.json ? `${JSON.stringify(report, null, 2)}\n` : renderDiagnosticRetentionWindowReportAsText(report),
			);
		});

	diagnostics
		.command("runtime-process-logs")
		.description(
			"只读查看运行时 stderr 镜像（每行带时间戳的 [warn]/[error]/[tui-freeze] 等诊断）：默认打印该端口最近一次运行的末尾若干行。",
		)
		// 不能叫 --port：根命令的同名选项会先把它吃掉。
		.option("--runtime-port <port>", "只看这个端口的运行时（按整次运行归组，取该进程最新一段文件名里的 p<port>）。")
		.option("--tail <lines>", "打印末尾多少行。", "50")
		.option("--grep <text>", "只保留包含该子串的行（例如 taskId=abc12）。")
		.option("--list", "列出全部镜像分段（新到旧），不打印内容。")
		.action(async (options: { runtimePort?: string; tail: string; grep?: string; list?: boolean }) => {
			const port = options.runtimePort === undefined ? undefined : Number(options.runtimePort);
			if (port !== undefined && !Number.isInteger(port)) {
				process.stderr.write(`Invalid --runtime-port "${options.runtimePort}".\n`);
				process.exitCode = 1;
				return;
			}
			if (options.list) {
				const segments = await listRuntimeProcessStderrMirrorSegments({ port });
				process.stdout.write(`${JSON.stringify(segments, null, 2)}\n`);
				return;
			}
			const tail = await readRuntimeProcessStderrMirrorTailLines({
				port,
				lineCount: Math.max(1, Number(options.tail) || 50),
				grep: options.grep,
			});
			if (tail.filePath === null) {
				process.stdout.write("没有找到运行时 stderr 镜像。\n");
				return;
			}
			process.stdout.write(`# ${tail.filePath}\n${tail.lines.join("\n")}\n`);
		});

	diagnostics
		.command("agent-session-pty-hosts")
		.description("只读核对热接管偏好、host 就绪、会话归属、macOS 登录钥匙串交互状态与持久恢复进度。")
		.option("--json", "输出机器可读 JSON。")
		.action(async () => {
			let report: AgentSessionPtyHostDiagnostics;
			try {
				report = await createRuntimeTrpcClient(null, {
					requestTimeoutMs: 2_000,
					retryWhileKanbanRuntimeRestarts: false,
				}).runtime.getAgentSessionPtyHostDiagnostics.query();
			} catch {
				report = await queryAgentSessionPtyHostDiagnosticsWithoutRuntime({
					runtimeHomeDirectoryPath: getRuntimeHomePath(),
					runtimePort: getKanbanRuntimePort(),
				});
			}
			const warnings = macOSLoginSessionWarnings(report);
			process.stdout.write(
				`${JSON.stringify(warnings.length ? { ...report, macOSLoginSessionWarnings: warnings } : report, null, 2)}\n`,
			);
		});

	diagnostics
		.command("task-resource-usage-report")
		.description(
			"Summarize per-task resource usage: agent harness / MCP / command process memory and CPU, orphaned processes, tool call durations, and Kanban hook overhead.",
		)
		.option("--task-id <id>", "Only include this task card (or session) id.")
		.option("--workspace-id <id>", "Only include this workspace (project) id.")
		.option("--since <duration>", "Time window such as 30m, 24h or 7d. Defaults to everything the journals retain.")
		.option("--json", "Print the report as JSON (for agents and scripts).")
		.action((options: { taskId?: string; workspaceId?: string; since?: string; json?: boolean }) => {
			const nowEpochMs = Date.now();
			let reportWindowStartedAtEpochMs: number | null = null;
			if (options.since !== undefined) {
				const windowMs = parseReportWindowDurationTextToMs(options.since);
				if (windowMs === null) {
					process.stderr.write(`Invalid --since "${options.since}". Use a duration such as 30m, 24h or 7d.\n`);
					process.exitCode = 1;
					return;
				}
				reportWindowStartedAtEpochMs = nowEpochMs - windowMs;
			}
			const report = buildTaskResourceUsageReportFromDiagnosticJournals({
				filter: { attributedTaskCardId: options.taskId ?? null, workspaceId: options.workspaceId ?? null },
				reportWindowStartedAtEpochMs,
				reportGeneratedAtEpochMs: nowEpochMs,
			});
			process.stdout.write(
				options.json ? `${JSON.stringify(report, null, 2)}\n` : renderTaskResourceUsageReportAsText(report),
			);
		});
}
