import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION } from "../core/kanban-cli-invocation-environment-actor-claims";
import { resolveTaskPeerInstanceOwnershipTransferExecutionBlock } from "../core/task-peer-instance-ownership-transfer-execution-gate";
import {
	evaluateRemediationClaimGate,
	openFailureIssueForClaimedRedCommit,
	shouldOpenFailureIssueForClaim,
} from "../cross-device-sync/train-integration";
import { KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START } from "../terminal/kanban-task-agent-session-work-unit-identity-environment";
import {
	type AlertRemediationDispatchPolicy,
	type AlertRemediationDispatchPolicyInput,
	alertRemediationDispatchPolicySchema,
	DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY,
	FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY,
} from "./base-branch-sync-validation-planner";
import {
	type MonitorAiTriageAndAttributionReport,
	monitorAiTriageAndAttributionReportSchema,
	type TaskOwnershipExecutionContext,
} from "./mainline-failure-triage-and-attribution";
import {
	discoverPreferredNode22ExecutablePaths,
	MINIMUM_SUPPORTED_NODE_MAJOR,
	type NativeRuntimeAbiProbeResult,
	parseNodeMajorVersion,
	probeExternalNodeExecutableAbi,
	probeNativeRuntimeAbiCompatibility,
} from "./native-runtime-abi-guard";

export const DEFAULT_KANBAN_CLI_COMMAND_TIMEOUT_MS = 45_000;
export const DEFAULT_IDLE_DELIVERY_MAX_WAIT_MS = 3_600_000;
// 对齐 Kanban 真实最坏终端投递预算（196.5s）及运行期兜底清扫周期（最高 ~261.5s），预留 300s 宽限防止提前误判超时
const PENDING_DELIVERY_DEADLINE_GRACE_MS = 300_000;
export const MAX_PENDING_DELIVERY_RECHECK_ATTEMPTS = 24;
export const MONITOR_FIX_FINGERPRINT_PREFIX = "monitor-fix-fingerprint:";
const MONITOR_FIX_TASK_TITLE_PREFIX = "[FIX,CI]主线列车红灯自动归因修复";
const MAX_ERROR_SUMMARY_LENGTH = 600;
const MAX_CLI_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_CLI_STDERR_BYTES = 1 * 1024 * 1024;
const ACTIVE_DISPATCHABLE_COLUMNS = new Set(["in_progress", "review", "validation"]);
const CONFIRMED_MESSAGE_DELIVERY_STATUSES = new Set([
	"delivered_and_submit_confirmed",
	"delivered_queued_behind_active_agent_turn",
]);
export const PENDING_MESSAGE_DELIVERY_STATUS = "accepted_pending_submit_confirmation";
const TERMINAL_FAILED_DELIVERY_STATUSES = new Set([
	"delivery_failed",
	"blocked_by_task_guard",
	"pending_recheck_timeout",
]);

const CHILD_CLI_ACTOR_IDENTITY_ENV_VARS_TO_SCRUB: ReadonlySet<string> = new Set(
	[
		...KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION,
		...KANBAN_RUNTIME_INHERITED_WORK_UNIT_IDENTITY_ENVIRONMENT_VARIABLE_NAMES_TO_SCRUB_AT_START,
	].filter((name) => name !== "KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH"),
);

export const mainlineTrainAlertRemediationDispatchStatusSchema = z.enum([
	"dispatched",
	"reused_existing",
	"escalated",
	"skipped_disabled",
	"failed",
]);
export type MainlineTrainAlertRemediationDispatchStatus = z.infer<
	typeof mainlineTrainAlertRemediationDispatchStatusSchema
>;

export const mainlineTrainAlertRemediationDispatchSchema = z.strictObject({
	status: mainlineTrainAlertRemediationDispatchStatusSchema,
	action: z.string().nullable(),
	idempotencyKey: z.string().nullable(),
	attemptCount: z.number().int().nonnegative(),
	lastAttemptAtIso: z.string().min(1),
	dispatchedAtIso: z.string().nullable(),
	targetTaskId: z.string().nullable(),
	errorSummary: z.string().nullable(),
	reason: z.string().nullable().optional(),
	deliveryStatus: z.string().nullable().optional(),
	pendingRecheckCount: z.number().int().nonnegative().optional(),
	pendingDeliveryDeadlineAtIso: z.string().nullable().optional(),
});
export type MainlineTrainAlertRemediationDispatch = z.infer<typeof mainlineTrainAlertRemediationDispatchSchema>;

export interface MainlineTrainAlertDispatchSource {
	status: "open" | "resolved";
	baseRef: string;
	platformKey: string;
	runId: string;
	targetCommitSha: string;
	targetTreeOid?: string;
	failingTestFiles: readonly string[];
	triageReportPath: string | null;
	remediationAction: string | null;
	remediationReason: string | null;
	remediationDispatch?: MainlineTrainAlertRemediationDispatch;
}

export interface KanbanCliInvocationSpec {
	command: string;
	prefixArgs: string[];
	source: "runtime_bound_env" | "canonical_repo_dist_cli" | "path_kanban";
}

export type KanbanCliResolutionResult = { ok: true; spec: KanbanCliInvocationSpec } | { ok: false; reason: string };

export interface KanbanCliCommandExecutionInput {
	command: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	timeoutMs: number;
}

export interface KanbanCliCommandExecutionOutput {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
	spawnError?: string | null;
}

export type KanbanCliCommandRunner = (
	input: KanbanCliCommandExecutionInput,
) => Promise<KanbanCliCommandExecutionOutput>;

export interface KanbanCliResolutionDeps {
	isExecutableFile?: (filePath: string) => boolean;
	fileExists?: (filePath: string) => boolean;
	currentNodeVersion?: string;
	currentExecPath?: string;
	probeCurrentNodeCompatibility?: () => Pick<NativeRuntimeAbiProbeResult, "compatible" | "failureReason">;
	discoverNode22Paths?: (env: NodeJS.ProcessEnv) => string[];
	probeExternalNode?: (
		nodePath: string,
		repoRoot: string,
		env: NodeJS.ProcessEnv,
	) => Pick<NativeRuntimeAbiProbeResult, "compatible" | "failureReason">;
}

export interface DispatchMainlineTrainAlertRemediationInput {
	canonicalRepositoryPath: string;
	alert: MainlineTrainAlertDispatchSource;
	triageReport?: MonitorAiTriageAndAttributionReport | null;
	policy?: AlertRemediationDispatchPolicyInput | AlertRemediationDispatchPolicy | null;
	preferredNodeExecutablePath?: string | null;
	timeoutMs?: number;
	env?: NodeJS.ProcessEnv;
	deps?: {
		now?: () => number;
		readTriageReportFile?: (filePath: string) => Promise<string>;
		resolveLocalTaskContext?: (taskId: string) => Promise<TaskOwnershipExecutionContext | null>;
		resolveKanbanCli?: () => KanbanCliResolutionResult;
		cliResolutionDeps?: KanbanCliResolutionDeps;
		cliCommandRunner?: KanbanCliCommandRunner;
		/** 跨设备红灯认领门（默认按仓库的协调远端配置真实执行）。 */
		evaluateRemediationClaimGate?: typeof evaluateRemediationClaimGate;
		/** 认领成功并建卡后在私有协调仓开失败记录 issue（默认真实执行，尽力而为）。 */
		openFailureIssueForClaimedRedCommit?: typeof openFailureIssueForClaimedRedCommit;
	};
}

/** 修复被延后：同一红提交已由另一台设备认领修复。不计入重试次数，冷却后再查认领。 */
export const DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS = "deferred_claimed_by_other_device";
/** 修复被延后：协调远端不可达或门禁拒绝，认领状态未知。连续若干次后按本机放行。 */
export const DEFERRED_CLAIM_STATE_UNKNOWN_DELIVERY_STATUS = "deferred_claim_state_unknown";

interface ParsedTaskListItem {
	id: string;
	title: string;
	taskDescription: string;
	prompt: string;
	column: string;
	session: Record<string, unknown> | null;
	isShelved: boolean;
	isMovedOutToPeerInstance: boolean;
}

function truncateSummary(text: string, maxLen = MAX_ERROR_SUMMARY_LENGTH): string {
	const normalized = text.replace(/\s+/gu, " ").trim();
	if (normalized.length <= maxLen) return normalized;
	return `${normalized.slice(0, maxLen - 1)}…`;
}

function defaultIsExecutableFile(filePath: string): boolean {
	try {
		if (!statSync(filePath).isFile()) return false;
		if (process.platform === "win32") return true;
		accessSync(filePath, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function defaultFileExists(filePath: string): boolean {
	try {
		return existsSync(filePath) && statSync(filePath).isFile();
	} catch {
		return false;
	}
}

function resolveKanbanFromPathEnv(
	env: NodeJS.ProcessEnv,
	isExecutableFile: (filePath: string) => boolean,
): string | null {
	const rawPath = env.PATH ?? "";
	if (!rawPath.trim()) return null;
	const candidateNames = process.platform === "win32" ? ["kanban.cmd", "kanban.exe", "kanban"] : ["kanban"];
	for (const entry of rawPath.split(delimiter)) {
		const dir = entry.trim();
		if (!dir) continue;
		for (const name of candidateNames) {
			const fullPath = join(dir, name);
			if (isExecutableFile(fullPath)) {
				return fullPath;
			}
		}
	}
	return null;
}

function prependExecutableDirToPath(executablePath: string, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const binDir = dirname(resolve(executablePath));
	const existingPath = baseEnv.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin";
	const existingEntries = existingPath.split(delimiter).filter(Boolean);
	const nextPath = existingEntries[0] === binDir ? existingPath : [binDir, ...existingEntries].join(delimiter);
	return {
		...baseEnv,
		PATH: nextPath,
	};
}

/**
 * 剥离继承自宿主业务任务卡或 Harness 会话的身份环境变量，避免从业务任务触发的测试列车
 * 在调用外部 `kanban task create/start/message` 时向只追加关系账本写入错误父任务归属。
 */
export function sanitizeKanbanCliChildEnvironment(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const sanitized: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(baseEnv)) {
		if (value === undefined) continue;
		if (CHILD_CLI_ACTOR_IDENTITY_ENV_VARS_TO_SCRUB.has(key)) continue;
		sanitized[key] = value;
	}
	return sanitized;
}

/**
 * 解析外部 Kanban CLI 可执行入口（严格遵守外部 local producer 边界）：
 * 1) 优先 `KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH`；
 * 2) 次选主仓库已打包 `dist/cli.js`（配合通过 Node>=22 与 native ABI 校验的 Node 路径）；
 * 3) 再退回 `PATH` 中的 `kanban`；
 * 不可用时 fail-closed 返回 `{ ok: false, reason }`，绝不抛出未捕获异常。
 */
export function resolveKanbanCliInvocation(options: {
	canonicalRepositoryPath: string;
	preferredNodeExecutablePath?: string | null;
	env?: NodeJS.ProcessEnv;
	deps?: KanbanCliResolutionDeps;
}): KanbanCliResolutionResult {
	const env = options.env ?? process.env;
	const canonicalRepoPath = resolve(options.canonicalRepositoryPath);
	const isExecutableFile = options.deps?.isExecutableFile ?? defaultIsExecutableFile;
	const fileExists = options.deps?.fileExists ?? defaultFileExists;
	const diagnostics: string[] = [];

	// 1. 优先 KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH
	const runtimeBoundPath = env.KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH?.trim();
	if (runtimeBoundPath) {
		const resolvedBoundPath = resolve(runtimeBoundPath);
		if (isExecutableFile(resolvedBoundPath)) {
			return {
				ok: true,
				spec: {
					command: resolvedBoundPath,
					prefixArgs: [],
					source: "runtime_bound_env",
				},
			};
		}
		diagnostics.push(`KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH 指向文件不存在或不可执行（${resolvedBoundPath}）`);
	} else {
		diagnostics.push("未设置 KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH");
	}

	// 2. 次选主仓库已打包 dist/cli.js + 已验证 Node 22 路径
	const distCliPath = join(canonicalRepoPath, "dist", "cli.js");
	if (fileExists(distCliPath)) {
		const currentExecPath = options.deps?.currentExecPath ?? process.execPath;
		const currentNodeVersion = options.deps?.currentNodeVersion ?? process.versions.node;
		const probeCurrent = options.deps?.probeCurrentNodeCompatibility ?? (() => probeNativeRuntimeAbiCompatibility());
		const probeExternal =
			options.deps?.probeExternalNode ??
			((nodePath: string, repoRoot: string, targetEnv: NodeJS.ProcessEnv) =>
				probeExternalNodeExecutableAbi(nodePath, repoRoot, targetEnv));
		const discoverNode22 =
			options.deps?.discoverNode22Paths ??
			((targetEnv: NodeJS.ProcessEnv) => discoverPreferredNode22ExecutablePaths(targetEnv));

		const candidateNodePaths: string[] = [];
		const addCandidateNode = (rawPath: string | null | undefined): void => {
			const trimmed = rawPath?.trim();
			if (!trimmed) return;
			const resolvedNode = resolve(trimmed);
			if (!candidateNodePaths.includes(resolvedNode)) {
				candidateNodePaths.push(resolvedNode);
			}
		};

		addCandidateNode(options.preferredNodeExecutablePath);
		addCandidateNode(currentExecPath);
		for (const discovered of discoverNode22(env)) {
			addCandidateNode(discovered);
		}

		let verifiedNodePath: string | null = null;
		const nodeFailureReasons: string[] = [];
		const resolvedCurrentExec = resolve(currentExecPath);

		for (const candidate of candidateNodePaths) {
			if (!isExecutableFile(candidate)) {
				nodeFailureReasons.push(`${candidate} 不存在或不可执行`);
				continue;
			}
			if (candidate === resolvedCurrentExec) {
				const major = parseNodeMajorVersion(currentNodeVersion);
				if (major !== null && major >= MINIMUM_SUPPORTED_NODE_MAJOR) {
					const currentProbe = probeCurrent();
					if (currentProbe.compatible) {
						verifiedNodePath = candidate;
						break;
					}
					nodeFailureReasons.push(`${candidate}: ${currentProbe.failureReason ?? "native ABI 不兼容"}`);
					continue;
				}
				nodeFailureReasons.push(
					`${candidate}: 当前 Node 版本 ${currentNodeVersion} 低于 Node ${MINIMUM_SUPPORTED_NODE_MAJOR}`,
				);
				continue;
			}
			const externalProbe = probeExternal(candidate, canonicalRepoPath, env);
			if (externalProbe.compatible) {
				verifiedNodePath = candidate;
				break;
			}
			nodeFailureReasons.push(`${candidate}: ${externalProbe.failureReason ?? "Node>=22/ABI 探测失败"}`);
		}

		if (verifiedNodePath) {
			return {
				ok: true,
				spec: {
					command: verifiedNodePath,
					prefixArgs: [distCliPath],
					source: "canonical_repo_dist_cli",
				},
			};
		}
		diagnostics.push(
			`存在主仓库 dist/cli.js（${distCliPath}），但未找到通过 Node>=22 与 native ABI 校验的 Node 可执行文件（${nodeFailureReasons.join("；") || "无候选"}）`,
		);
	} else {
		diagnostics.push(`主仓库未打包 dist/cli.js（${distCliPath}）`);
	}

	// 3. 退回 PATH 中的 kanban
	const pathKanban = resolveKanbanFromPathEnv(env, isExecutableFile);
	if (pathKanban) {
		return {
			ok: true,
			spec: {
				command: pathKanban,
				prefixArgs: [],
				source: "path_kanban",
			},
		};
	}
	diagnostics.push("PATH 中未找到可执行的 kanban 命令");

	return {
		ok: false,
		reason: truncateSummary(`无法解析可用的 Kanban CLI 可执行路径：${diagnostics.join("；")}`),
	};
}

export async function defaultKanbanCliCommandRunner(
	input: KanbanCliCommandExecutionInput,
): Promise<KanbanCliCommandExecutionOutput> {
	return new Promise<KanbanCliCommandExecutionOutput>((resolvePromise) => {
		let stdout = "";
		let stderr = "";
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let outputOverflowError: string | null = null;
		let timedOut = false;
		let settled = false;
		let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;

		const finish = (output: KanbanCliCommandExecutionOutput): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timeoutTimer);
			if (killEscalationTimer) clearTimeout(killEscalationTimer);
			resolvePromise(output);
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(input.command, input.args, {
				cwd: input.cwd,
				env: input.env,
				stdio: ["ignore", "pipe", "pipe"],
			});
		} catch (error) {
			resolvePromise({
				exitCode: null,
				signal: null,
				stdout: "",
				stderr: "",
				timedOut: false,
				spawnError: error instanceof Error ? error.message : String(error),
			});
			return;
		}

		const terminateChild = (): void => {
			try {
				child.kill("SIGTERM");
			} catch {
				// 忽略进程已退出的竞态
			}
			if (!killEscalationTimer) {
				killEscalationTimer = setTimeout(() => {
					try {
						child.kill("SIGKILL");
					} catch {
						// 忽略进程已退出的竞态
					}
				}, 3_000);
			}
		};

		const timeoutTimer = setTimeout(
			() => {
				timedOut = true;
				terminateChild();
			},
			Math.max(1_000, input.timeoutMs),
		);

		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			if (outputOverflowError) return;
			const chunkBytes = Buffer.byteLength(chunk, "utf8");
			if (stdoutBytes + chunkBytes > MAX_CLI_STDOUT_BYTES) {
				outputOverflowError = `Kanban CLI stdout 超出安全上限（>${MAX_CLI_STDOUT_BYTES} 字节）`;
				terminateChild();
				return;
			}
			stdoutBytes += chunkBytes;
			stdout += chunk;
		});
		child.stderr?.on("data", (chunk: string) => {
			if (stderrBytes >= MAX_CLI_STDERR_BYTES) return;
			const remaining = MAX_CLI_STDERR_BYTES - stderrBytes;
			const slice = Buffer.byteLength(chunk, "utf8") <= remaining ? chunk : chunk.slice(0, remaining);
			stderrBytes += Buffer.byteLength(slice, "utf8");
			stderr += slice;
		});
		child.on("error", (error: Error) => {
			finish({
				exitCode: null,
				signal: null,
				stdout,
				stderr,
				timedOut,
				spawnError: outputOverflowError ?? error.message,
			});
		});
		child.on("close", (code, signal) => {
			finish({
				exitCode: code,
				signal,
				stdout,
				stderr,
				timedOut,
				spawnError: outputOverflowError,
			});
		});
	});
}

export function computeMonitorFixFailureFingerprint(input: {
	baseRef: string;
	platformKey: string;
	targetCommitSha: string;
	firstBadCommitSha?: string | null;
	failingTestFiles: readonly string[];
	failureCategory?: string | null;
}): string {
	const anchorCommit = input.firstBadCommitSha?.trim() || input.targetCommitSha.trim();
	const normalizedFiles = [...new Set(input.failingTestFiles.map((item) => item.trim()).filter(Boolean))].sort();
	const payload = JSON.stringify({
		v: 1,
		baseRef: input.baseRef.trim(),
		platformKey: input.platformKey.trim(),
		anchorCommit,
		failingTestFiles: normalizedFiles,
		failureCategory: normalizedFiles.length === 0 ? input.failureCategory?.trim() || "unknown" : null,
	});
	return createHash("sha256").update(payload, "utf8").digest("hex").slice(0, 16);
}

export function formatMonitorFixFingerprintMarker(fingerprint: string): string {
	return `[${MONITOR_FIX_FINGERPRINT_PREFIX}${fingerprint}]`;
}

export function buildMonitorFixTaskTitle(anchorCommitSha: string): string {
	const shortSha = anchorCommitSha.trim().slice(0, 8) || "unknown";
	return `${MONITOR_FIX_TASK_TITLE_PREFIX} (${shortSha})`;
}

export function buildMonitorFixTaskDescription(options: {
	baseRef: string;
	runId: string;
	anchorCommitSha: string;
	fingerprint: string;
}): string {
	const shortSha = options.anchorCommitSha.trim().slice(0, 8) || "unknown";
	return `主线测试列车 ${options.baseRef} 红灯自动归因修复（run=${options.runId}，anchor=${shortSha}）${formatMonitorFixFingerprintMarker(options.fingerprint)}`;
}

export function buildMonitorFixTaskPrompt(options: {
	alert: MainlineTrainAlertDispatchSource;
	report: MonitorAiTriageAndAttributionReport;
	fingerprint: string;
}): string {
	const { alert, report, fingerprint } = options;
	const failingFiles =
		alert.failingTestFiles.length > 0 ? alert.failingTestFiles : report.isolationTriages.map((item) => item.testFile);
	const uniqueFailingFiles = [...new Set(failingFiles.map((file) => file.trim()).filter(Boolean))];
	const failingFilesSection =
		uniqueFailingFiles.length > 0
			? uniqueFailingFiles.map((file) => {
					const triageItem = report.isolationTriages.find((item) => item.testFile === file);
					const verdictNote = triageItem
						? `（隔离复跑 ${triageItem.isolatedFailureCount}/${triageItem.isolatedRunCount}，verdict=${triageItem.verdict}）`
						: "";
					return `- \`${file}\`${verdictNote}`;
				})
			: ["- 见失败阶段日志与归因报告（无单一测试文件路径）"];

	const attribution = report.attribution;
	const attributionSummary = attribution
		? `source=${attribution.source}, matchedBy=${attribution.matchedBy ?? "n/a"}, commit=${attribution.commitSha}, author=${attribution.authorName}, taskId=${attribution.attributedTaskId ?? "无"}, subject="${attribution.subject}"`
		: "未能定位单一责任提交或任务（请结合归因报告与 bisect 记录核查）";

	const sampleErrorExcerpt =
		report.isolationTriages.find((item) => item.sampleErrorExcerpt)?.sampleErrorExcerpt ?? null;

	return [
		"## 目标",
		"",
		`修复主线测试列车在 \`${alert.baseRef}\`（平台 \`${alert.platformKey}\`）上的确定性红灯回归，使失败测试与 \`npm run check:task\` 恢复绿灯。`,
		"",
		"## 执行背景",
		"",
		`- 失败指纹标记：\`${formatMonitorFixFingerprintMarker(fingerprint)}\``,
		`- 列车运行 ID：\`${alert.runId}\``,
		`- 失败主干提交：\`${alert.targetCommitSha}\``,
		`- 二分定位首坏提交：\`${report.firstBadCommitSha ?? "未能二分定位（请核查归因报告）"}\``,
		`- 故障类别：\`${report.failureCategory}\``,
		`- 选项 A 处置裁决：\`${report.remediationAction}\` — ${report.remediationReason}`,
		`- 归因报告路径：\`${alert.triageReportPath ?? "未落盘"}\``,
		`- 责任归因摘要：${attributionSummary}`,
		"- 失败测试列表：",
		...failingFilesSection,
		...(sampleErrorExcerpt ? ["", "失败错误摘录：", "```", sampleErrorExcerpt, "```"] : []),
		"",
		"## 交付",
		"",
		"1. 阅读上述归因报告与 `.codex/skills/cline-kanban-mainline-test-monitor/SKILL.md`，在隔离 worktree 内完成最小化根因修复。",
		"2. 补齐或修正回归测试，并执行定向测试与 `npm run check:task` 验证通过。",
		"3. 按 `AGENTS.md` 执行简化 RVF，输出根因分析、修复改动与验证摘要。",
		"",
		"## 约束",
		"",
		"- 严格遵守 `.codex/skills/cline-kanban-mainline-test-monitor/SKILL.md` 与 `AGENTS.md` 边界：",
		"  - **严禁自行 `git push` 远端**；",
		"  - **严禁未经明确授权执行 `local-deploy`**；",
		"  - **严禁绕过原任务的 `Stop`、跨实例迁出围栏或已结案 `Done` 卡执行禁止边界**；",
		"  - 严禁在列车未转绿前强行推进 `last_green_<platform>_sha` 水位。",
		"- 未获额外明确授权前，不得执行跨仓库修改或破坏性 git 操作。",
		"",
		"## 验收",
		"",
		"1. 上述失败测试定向复跑全部通过；",
		"2. `npm run check:task` 绿灯通过；",
		"3. 简化 RVF 审阅通过并留存清晰根因与验证结论。",
	].join("\n");
}

export function isAlertRemediationDispatchTerminal(
	dispatch: MainlineTrainAlertRemediationDispatch | null | undefined,
): boolean {
	if (!dispatch) return false;
	if (dispatch.status === "dispatched") {
		return dispatch.deliveryStatus !== PENDING_MESSAGE_DELIVERY_STATUS;
	}
	if (dispatch.status === "failed") {
		return Boolean(dispatch.deliveryStatus && TERMINAL_FAILED_DELIVERY_STATUSES.has(dispatch.deliveryStatus));
	}
	return (
		dispatch.status === "reused_existing" || dispatch.status === "escalated" || dispatch.status === "skipped_disabled"
	);
}

export function shouldRetryFailedAlertRemediationDispatch(
	dispatch: MainlineTrainAlertRemediationDispatch | null | undefined,
	policyInput: AlertRemediationDispatchPolicyInput | AlertRemediationDispatchPolicy | null | undefined,
	nowMs: number,
): boolean {
	const policy = resolveNormalizedPolicy(policyInput);
	if (!policy.enabled) return false;
	if (!dispatch || dispatch.status !== "failed") return false;
	if (dispatch.deliveryStatus && TERMINAL_FAILED_DELIVERY_STATUSES.has(dispatch.deliveryStatus)) {
		return false;
	}
	if (dispatch.attemptCount >= policy.maxRetryAttempts) return false;
	const cooldownMs = Math.round(policy.retryCooldownMinutes * 60_000);
	const lastAttemptMs = Date.parse(dispatch.lastAttemptAtIso);
	if (Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < cooldownMs) {
		return false;
	}
	return true;
}

export function shouldAttemptAlertRemediationDispatch(
	dispatch: MainlineTrainAlertRemediationDispatch | null | undefined,
	policyInput: AlertRemediationDispatchPolicyInput | AlertRemediationDispatchPolicy | null | undefined,
	nowMs: number,
): { shouldDispatch: boolean; reason: string } {
	const policy = resolveNormalizedPolicy(policyInput);
	if (!policy.enabled) {
		return { shouldDispatch: false, reason: "policy_disabled" };
	}
	if (!dispatch) {
		return policy.maxRetryAttempts > 0
			? { shouldDispatch: true, reason: "never_dispatched" }
			: { shouldDispatch: false, reason: "max_retries_exhausted" };
	}
	if (dispatch.status === "dispatched" && dispatch.deliveryStatus === PENDING_MESSAGE_DELIVERY_STATUS) {
		// 无论是否越过截止时刻或对账次数上限，一律遵守冷却期，彻底防异常/写盘故障退化为零冷却重试风暴
		const cooldownMs = Math.round(policy.retryCooldownMinutes * 60_000);
		const lastAttemptMs = Date.parse(dispatch.lastAttemptAtIso);
		if (Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < cooldownMs) {
			return { shouldDispatch: false, reason: "pending_delivery_recheck_cooldown_active" };
		}
		const deadlineMs = dispatch.pendingDeliveryDeadlineAtIso
			? Date.parse(dispatch.pendingDeliveryDeadlineAtIso)
			: NaN;
		if (Number.isFinite(deadlineMs) && nowMs >= deadlineMs) {
			return { shouldDispatch: true, reason: "pending_delivery_deadline_elapsed" };
		}
		const recheckCount = dispatch.pendingRecheckCount ?? 0;
		if (recheckCount >= MAX_PENDING_DELIVERY_RECHECK_ATTEMPTS) {
			return { shouldDispatch: true, reason: "pending_delivery_recheck_cap_finalize" };
		}
		return { shouldDispatch: true, reason: "pending_delivery_recheck_due" };
	}
	if (dispatch.status !== "failed") {
		return { shouldDispatch: false, reason: `terminal_${dispatch.status}` };
	}
	if (dispatch.deliveryStatus && TERMINAL_FAILED_DELIVERY_STATUSES.has(dispatch.deliveryStatus)) {
		return { shouldDispatch: false, reason: `terminal_${dispatch.deliveryStatus}` };
	}
	if (dispatch.attemptCount >= policy.maxRetryAttempts) {
		return { shouldDispatch: false, reason: "max_retries_exhausted" };
	}
	const cooldownMs = Math.round(policy.retryCooldownMinutes * 60_000);
	const lastAttemptMs = Date.parse(dispatch.lastAttemptAtIso);
	if (Number.isFinite(lastAttemptMs) && nowMs - lastAttemptMs < cooldownMs) {
		return { shouldDispatch: false, reason: "retry_cooldown_active" };
	}
	return { shouldDispatch: true, reason: "retry_cooldown_elapsed" };
}

function resolveNormalizedPolicy(
	policyInput: AlertRemediationDispatchPolicyInput | AlertRemediationDispatchPolicy | null | undefined,
): AlertRemediationDispatchPolicy {
	if (!policyInput) {
		return { ...DEFAULT_ALERT_REMEDIATION_DISPATCH_POLICY };
	}
	const parsed = alertRemediationDispatchPolicySchema.safeParse(policyInput);
	// 显式传入的策略对象校验失败时按 fail-closed 停用自动派单，绝不反向开启开关
	return parsed.success ? parsed.data : { ...FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY };
}

function parseJsonObjectFromStdout(
	stdout: string,
): { ok: true; value: Record<string, unknown> } | { ok: false; detail: string } {
	const trimmed = stdout.trim();
	if (!trimmed) {
		return { ok: false, detail: "stdout 为空" };
	}
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, detail: "stdout JSON 不是对象" };
		}
		return { ok: true, value: parsed as Record<string, unknown> };
	} catch (error) {
		return {
			ok: false,
			detail: `stdout 非合法 JSON（${error instanceof Error ? error.message : String(error)}）：${truncateSummary(trimmed, 180)}`,
		};
	}
}

function formatCliFailureDetail(label: string, output: KanbanCliCommandExecutionOutput): string {
	if (output.spawnError) {
		return truncateSummary(`${label} 启动失败：${output.spawnError}`);
	}
	if (output.timedOut) {
		return truncateSummary(`${label} 执行超时（signal=${output.signal ?? "SIGTERM"}）`);
	}
	const parsedJson = parseJsonObjectFromStdout(output.stdout);
	if (parsedJson.ok) {
		const errorText = typeof parsedJson.value.error === "string" ? parsedJson.value.error.trim() : "";
		const reasonText = typeof parsedJson.value.reason === "string" ? parsedJson.value.reason.trim() : "";
		const parts = [reasonText, errorText].filter(Boolean);
		if (parts.length > 0) {
			return truncateSummary(`${label} 失败（exit=${output.exitCode ?? "null"}）：${parts.join(" - ")}`);
		}
	}
	const stderrText = output.stderr.trim();
	const stdoutText = output.stdout.trim();
	const rawDetail = stderrText || stdoutText || "无详细输出";
	return truncateSummary(
		`${label} 失败（exit=${output.exitCode ?? "null"}, signal=${output.signal ?? "none"}）：${rawDetail}`,
	);
}

/**
 * 对齐真实 `peer-task-claim-contract.ts`（`role === "releasing_to_peer_instance"` + `phase`）
 * 识别任务列表返回对象中的跨机迁出/交接围栏状态。
 */
function detectListedTaskMovedOutToPeerInstance(obj: Record<string, unknown>): boolean {
	if (obj.isMovedOutToPeerInstance === true || obj.movedOutToPeerInstance === true) {
		return true;
	}
	const transfer =
		obj.taskPeerInstanceOwnershipTransfer && typeof obj.taskPeerInstanceOwnershipTransfer === "object"
			? (obj.taskPeerInstanceOwnershipTransfer as Record<string, unknown>)
			: null;
	if (transfer) {
		const role = typeof transfer.role === "string" ? transfer.role : "";
		const phase = typeof transfer.phase === "string" ? transfer.phase : "";
		if (
			role === "releasing_to_peer_instance" &&
			(phase === "released" || phase === "requested" || phase === "frozen")
		) {
			return true;
		}
	}
	return false;
}

function detectListedTaskShelved(obj: Record<string, unknown>): boolean {
	const shelving =
		obj.taskShelvingState && typeof obj.taskShelvingState === "object"
			? (obj.taskShelvingState as Record<string, unknown>)
			: null;
	return shelving?.isShelved === true;
}

function parseTaskListItems(value: Record<string, unknown>): ParsedTaskListItem[] | null {
	if (value.ok !== true || !Array.isArray(value.tasks)) return null;
	const items: ParsedTaskListItem[] = [];
	for (const raw of value.tasks) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const obj = raw as Record<string, unknown>;
		const id = typeof obj.id === "string" ? obj.id.trim() : typeof obj.taskId === "string" ? obj.taskId.trim() : "";
		if (!id) continue;
		const column =
			typeof obj.column === "string"
				? obj.column.trim()
				: typeof obj.columnId === "string"
					? obj.columnId.trim()
					: "";
		const session =
			obj.session && typeof obj.session === "object" && !Array.isArray(obj.session)
				? (obj.session as Record<string, unknown>)
				: null;
		items.push({
			id,
			title: typeof obj.title === "string" ? obj.title : "",
			taskDescription: typeof obj.taskDescription === "string" ? obj.taskDescription : "",
			prompt: typeof obj.prompt === "string" ? obj.prompt : "",
			column,
			session,
			isShelved: detectListedTaskShelved(obj),
			isMovedOutToPeerInstance: detectListedTaskMovedOutToPeerInstance(obj),
		});
	}
	return items;
}

/**
 * 与 `src/core/session-activity.ts` 的 `hasAgentSessionSummaryPriorConversationEvidence` 对齐：
 * 绝不读 legacy `session.state`，也不依赖不存在的 `liveness: "idle"`；
 * 仅看「已有既往对话/运行代际」的正面证据（native identity / startedAt / pid / runtimeSessionIncarnationId），
 * 因此既能正确放行 `liveness: "none"` 占位摘要，也能正确放行首次 spawn 失败（`liveness: "failed"`, 无 startedAt/pid/nativeIdentity）后的补启。
 */
export function isListedTaskNeverSuccessfullyLaunched(task: Pick<ParsedTaskListItem, "session">): boolean {
	if (!task.session) return true;
	const hasNativeIdentity = task.session.agentNativeConversationSessionIdentity != null;
	const hasStartedAt = task.session.startedAt != null;
	const hasPid = task.session.pid != null;
	const hasIncarnation =
		typeof task.session.runtimeSessionIncarnationId === "string" &&
		task.session.runtimeSessionIncarnationId.trim().length > 0;
	return !hasNativeIdentity && !hasStartedAt && !hasPid && !hasIncarnation;
}

function findMatchingOpenMonitorFixTask(options: {
	tasks: readonly ParsedTaskListItem[];
	fingerprintMarker: string;
	anchorCommitSha: string;
	targetCommitSha: string;
}): ParsedTaskListItem | null {
	const openTasks = options.tasks.filter((item) => item.column !== "trash" && item.column !== "done");
	// 1. 优先精确匹配失败快照指纹标记
	for (const task of openTasks) {
		if (
			task.taskDescription.includes(options.fingerprintMarker) ||
			task.prompt.includes(options.fingerprintMarker) ||
			task.title.includes(options.fingerprintMarker)
		) {
			return task;
		}
	}
	// 2. 兼容匹配：仅对不含指纹标记的既有 Monitor 修复卡按标题前缀 + 锚点提交匹配，避免误合并不同失败指纹的修复卡
	const anchorShort = options.anchorCommitSha.slice(0, 8);
	for (const task of openTasks) {
		const combinedText = `${task.title}\n${task.taskDescription}\n${task.prompt}`;
		if (combinedText.includes(`[${MONITOR_FIX_FINGERPRINT_PREFIX}`)) continue;
		if (!task.title.includes(MONITOR_FIX_TASK_TITLE_PREFIX)) continue;
		if (
			combinedText.includes(options.anchorCommitSha) ||
			combinedText.includes(options.targetCommitSha) ||
			(anchorShort.length >= 7 && task.title.includes(`(${anchorShort})`))
		) {
			return task;
		}
	}
	return null;
}

function extractMessageDeliveryFailureDetail(payload: Record<string, unknown>): string {
	const failureReason =
		typeof payload.terminal_delivery_failure_reason === "string"
			? payload.terminal_delivery_failure_reason.trim()
			: "";
	const failureDetail =
		typeof payload.terminal_delivery_failure_detail === "string"
			? payload.terminal_delivery_failure_detail.trim()
			: "";
	const wakeOutcome =
		payload.session_wake_outcome && typeof payload.session_wake_outcome === "object"
			? (payload.session_wake_outcome as Record<string, unknown>)
			: null;
	const wakeReason = wakeOutcome && typeof wakeOutcome.reason === "string" ? wakeOutcome.reason.trim() : "";
	const parts = [
		failureReason ? `reason=${failureReason}` : "",
		wakeReason && wakeReason !== failureReason ? `wakeReason=${wakeReason}` : "",
		failureDetail,
	].filter(Boolean);
	return truncateSummary(
		parts.length > 0 ? `task message 投递被拒绝或失败：${parts.join("；")}` : "task message 返回 delivery_failed",
	);
}

function evaluateTaskMessagePreflightGuard(
	taskContext: TaskOwnershipExecutionContext | null,
	taskId: string,
): { blocked: false } | { blocked: true; retryable: boolean; reason: string } {
	if (!taskContext) {
		return {
			blocked: true,
			retryable: false,
			reason: `派单前只读复核未在本机工作区找到目标任务 ${taskId}，按 fail-closed 拒绝入队`,
		};
	}
	if (taskContext.stopCheckUnavailable) {
		// 工作区/Stop 记录临时读取失败属于可恢复瞬态错误，允许冷却后重查，不永久锁死
		return {
			blocked: true,
			retryable: true,
			reason: `派单前只读复核临时无法读取目标任务 ${taskId} 的权威 Stop 状态，按 fail-closed 暂缓入队待冷却重查`,
		};
	}
	if (taskContext.hasExplicitUserStop) {
		return {
			blocked: true,
			retryable: false,
			reason: `派单前只读复核发现目标任务 ${taskId} 存在用户显式 Stop 约束，按 fail-closed 拒绝入队`,
		};
	}
	const ownershipFence = resolveTaskPeerInstanceOwnershipTransferExecutionBlock(
		taskContext.taskPeerInstanceOwnershipTransfer,
	);
	if (ownershipFence) {
		return {
			blocked: true,
			retryable: false,
			reason: `派单前只读复核发现目标任务 ${taskId} 已受跨实例迁出围栏约束（${ownershipFence.reasonCode}），按 fail-closed 拒绝入队`,
		};
	}
	if (taskContext.columnId === "trash" || taskContext.columnId === "done") {
		return {
			blocked: true,
			retryable: false,
			reason: `派单前只读复核发现目标任务 ${taskId} 已结案（column=${taskContext.columnId}），按 fail-closed 拒绝入队`,
		};
	}
	if (taskContext.isShelved) {
		return {
			blocked: true,
			retryable: false,
			reason: `派单前只读复核发现目标任务 ${taskId} 已处于搁置（Shelved）状态，按 fail-closed 拒绝入队`,
		};
	}
	if (!ACTIVE_DISPATCHABLE_COLUMNS.has(taskContext.columnId)) {
		return {
			blocked: true,
			retryable: false,
			reason: `派单前只读复核发现目标任务 ${taskId} 位于非活跃执行列（column=${taskContext.columnId}），按 fail-closed 拒绝入队`,
		};
	}
	return { blocked: false };
}

function validateReportConsistencyWithAlert(
	report: MonitorAiTriageAndAttributionReport,
	alert: MainlineTrainAlertDispatchSource,
): string | null {
	if (report.runId !== alert.runId) {
		return `归因报告 runId（${report.runId}）与告警 runId（${alert.runId}）不一致，按 fail-closed 拒绝处置`;
	}
	if (report.targetCommitSha !== alert.targetCommitSha) {
		return `归因报告 targetCommitSha（${report.targetCommitSha}）与告警 targetCommitSha（${alert.targetCommitSha}）不一致，按 fail-closed 拒绝处置`;
	}
	if (alert.remediationAction && alert.remediationAction !== report.remediationAction) {
		return `归因报告 remediationAction（${report.remediationAction}）与告警记录（${alert.remediationAction}）不一致，按 fail-closed 拒绝处置`;
	}
	return null;
}

/**
 * 独立、全依赖可注入的主线测试列车告警自动处置调度器：
 * - 严格维持外部 local producer 边界，绝不直接写入 `~/.cline/kanban/` 看板 JSON；
 * - 消费 `MonitorAiTriageAndAttributionReport` 与 `MainlineTrainAlertRecord`，按选项 A 幂等调度；
 * - 派生外部 Kanban CLI 子进程前自动剥离调用环境中的任务/Harness 身份变量，防止污染只追加关系账本；
 * - 任何 CLI 解析/执行/拒绝异常均 fail-closed 返回 `status: "failed"`，绝不抛出未捕获异常。
 */
export async function dispatchMainlineTrainAlertRemediation(
	input: DispatchMainlineTrainAlertRemediationInput,
): Promise<MainlineTrainAlertRemediationDispatch> {
	const now = input.deps?.now ?? (() => Date.now());
	const nowMs = now();
	const nowIso = new Date(nowMs).toISOString();
	const previousDispatch = input.alert.remediationDispatch ?? null;
	const previousAttemptCount = previousDispatch?.attemptCount ?? 0;
	const policy = resolveNormalizedPolicy(input.policy);
	const canonicalRepoPath = resolve(input.canonicalRepositoryPath);
	const env = input.env ?? process.env;
	const timeoutMs = Math.max(1_000, input.timeoutMs ?? DEFAULT_KANBAN_CLI_COMMAND_TIMEOUT_MS);

	const makeFailed = (params: {
		action: string | null;
		idempotencyKey: string | null;
		targetTaskId: string | null;
		errorSummary: string;
		deliveryStatus?: string | null;
		attemptCountOverride?: number;
		pendingRecheckCount?: number;
		pendingDeliveryDeadlineAtIso?: string | null;
	}): MainlineTrainAlertRemediationDispatch => ({
		status: "failed",
		action: params.action,
		idempotencyKey: params.idempotencyKey,
		attemptCount: params.attemptCountOverride ?? previousAttemptCount + 1,
		lastAttemptAtIso: nowIso,
		dispatchedAtIso: null,
		targetTaskId: params.targetTaskId,
		errorSummary: truncateSummary(params.errorSummary),
		reason: null,
		deliveryStatus: params.deliveryStatus ?? null,
		...(params.pendingRecheckCount !== undefined ? { pendingRecheckCount: params.pendingRecheckCount } : {}),
		...(params.pendingDeliveryDeadlineAtIso !== undefined
			? { pendingDeliveryDeadlineAtIso: params.pendingDeliveryDeadlineAtIso }
			: {}),
	});

	// 跨设备红灯认领门（见 src/cross-device-sync/train-integration.ts）：他人持有时延后且不耗重试次数；
	// 状态未知时按已延后次数决定。返回 deferred 时调用方直接交回该记录。
	const runRemediationClaimGate = async (params: {
		action: string;
		idempotencyKey: string | null;
		targetTaskId: string | null;
		redCommitSha: string;
	}): Promise<
		| { deferred: MainlineTrainAlertRemediationDispatch }
		| { deferred: null; gate: Awaited<ReturnType<typeof evaluateRemediationClaimGate>> }
	> => {
		const previousUnknownDeferrals =
			previousDispatch?.deliveryStatus === DEFERRED_CLAIM_STATE_UNKNOWN_DELIVERY_STATUS
				? (previousDispatch.pendingRecheckCount ?? 0)
				: 0;
		const gate = await (input.deps?.evaluateRemediationClaimGate ?? evaluateRemediationClaimGate)({
			repoPath: canonicalRepoPath,
			baseRef: input.alert.baseRef,
			platformKey: input.alert.platformKey,
			redCommitSha: params.redCommitSha,
			previousUnknownDeferrals,
		});
		if (gate.decision === "proceed") return { deferred: null, gate };
		const deferredBecauseUnknown = gate.claim.outcome !== "held_by_other";
		return {
			deferred: makeFailed({
				action: params.action,
				idempotencyKey: params.idempotencyKey,
				targetTaskId: params.targetTaskId,
				errorSummary: gate.note,
				deliveryStatus: deferredBecauseUnknown
					? DEFERRED_CLAIM_STATE_UNKNOWN_DELIVERY_STATUS
					: DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS,
				attemptCountOverride: previousAttemptCount,
				...(deferredBecauseUnknown ? { pendingRecheckCount: previousUnknownDeferrals + 1 } : {}),
			}),
		};
	};

	// 本机持有认领且认领上还没有 issue 时，开失败记录 issue（三条派修复路径共用；尽力而为，失败不影响派修复）。
	const openFailureIssueIfClaimHeld = async (params: {
		gate: Awaited<ReturnType<typeof evaluateRemediationClaimGate>>;
		redCommitSha: string;
		repairTaskId: string;
	}): Promise<void> => {
		const claim = params.gate.claim;
		if (!shouldOpenFailureIssueForClaim(claim)) return;
		if (claim?.outcome !== "claimed" && claim?.outcome !== "already_held_by_self") return;
		await (input.deps?.openFailureIssueForClaimedRedCommit ?? openFailureIssueForClaimedRedCommit)({
			repoPath: canonicalRepoPath,
			baseRef: input.alert.baseRef,
			platformKey: input.alert.platformKey,
			redCommitSha: params.redCommitSha,
			holderInstanceId: claim.claim.holderInstanceId,
			title: `[mainline-train] ${input.alert.baseRef} 红灯：${params.redCommitSha.slice(0, 12)}（${input.alert.platformKey}）`,
			body: [
				`- 首个坏提交：${params.redCommitSha}`,
				`- 列车目标提交：${input.alert.targetCommitSha}`,
				`- 平台：${input.alert.platformKey}`,
				`- 运行：${input.alert.runId}`,
				`- 认领设备：${claim.claim.holderDisplayName ?? claim.claim.holderInstanceId}`,
				`- 修复任务：${params.repairTaskId}`,
				`- 失败测试文件：${input.alert.failingTestFiles.join(", ") || "（无）"}`,
			].join("\n"),
		}).catch(() => null);
	};

	try {
		// 1. 策略显式关闭（或策略对象非法触发 fail-closed / maxRetryAttempts === 0）时，不触碰外部 CLI
		if (!policy.enabled || (!previousDispatch && policy.maxRetryAttempts === 0)) {
			return {
				status: "skipped_disabled",
				action: input.triageReport?.remediationAction ?? input.alert.remediationAction,
				idempotencyKey: previousDispatch?.idempotencyKey ?? null,
				attemptCount: previousAttemptCount,
				lastAttemptAtIso: nowIso,
				dispatchedAtIso: null,
				targetTaskId: previousDispatch?.targetTaskId ?? null,
				errorSummary: null,
				reason: !policy.enabled
					? "alertRemediationDispatch.enabled=false，已按策略跳过自动处置调度"
					: "alertRemediationDispatch.maxRetryAttempts=0，已按策略跳过自动处置调度",
				deliveryStatus: null,
			};
		}

		// 2. 加载并严格校验归因报告（先核对 schema，再核对 runId / targetCommitSha / remediationAction 一致性）
		let report: MonitorAiTriageAndAttributionReport | null = input.triageReport ?? null;
		let reportLoadError: string | null = null;
		if (!report && input.alert.triageReportPath) {
			const readReportFile = input.deps?.readTriageReportFile ?? ((filePath: string) => readFile(filePath, "utf8"));
			try {
				const rawText = await readReportFile(input.alert.triageReportPath);
				const parsed = monitorAiTriageAndAttributionReportSchema.safeParse(JSON.parse(rawText));
				if (parsed.success) {
					report = parsed.data;
				} else {
					reportLoadError = `归因报告 schema 校验失败（${input.alert.triageReportPath}）：${parsed.error.issues
						.map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
						.join("; ")}`;
				}
			} catch (error) {
				reportLoadError = `无法读取归因报告（${input.alert.triageReportPath}）：${
					error instanceof Error ? error.message : String(error)
				}`;
			}
		}

		if (!report) {
			if (input.alert.remediationAction === "escalate_to_user") {
				return {
					status: "escalated",
					action: "escalate_to_user",
					idempotencyKey: `mainline-train-escalate-${input.alert.runId}`,
					attemptCount: previousAttemptCount + 1,
					lastAttemptAtIso: nowIso,
					dispatchedAtIso: null,
					targetTaskId: null,
					errorSummary: null,
					reason: input.alert.remediationReason ?? "已按归因裁决 escalate_to_user 上报用户",
					deliveryStatus: null,
				};
			}
			if (!input.alert.triageReportPath && !input.alert.remediationAction) {
				return {
					status: "escalated",
					action: "escalate_to_user",
					idempotencyKey: `mainline-train-escalate-${input.alert.runId}`,
					attemptCount: previousAttemptCount + 1,
					lastAttemptAtIso: nowIso,
					dispatchedAtIso: null,
					targetTaskId: null,
					errorSummary: null,
					reason: "缺少 Monitor AI 归因报告，按 fail-closed 升级用户人工核查，不自动建卡或回派",
					deliveryStatus: null,
				};
			}
			return makeFailed({
				action: input.alert.remediationAction,
				idempotencyKey: null,
				targetTaskId: null,
				errorSummary: reportLoadError ?? "缺少可解析的 Monitor AI 归因报告，无法安全执行自动处置调度",
			});
		}

		const consistencyError = validateReportConsistencyWithAlert(report, input.alert);
		if (consistencyError) {
			return makeFailed({
				action: input.alert.remediationAction ?? report.remediationAction,
				idempotencyKey: null,
				targetTaskId: null,
				errorSummary: consistencyError,
			});
		}

		// 3. 分支 A：escalate_to_user（离线记录升级回执，绝不自动建卡或派修）
		if (report.remediationAction === "escalate_to_user") {
			return {
				status: "escalated",
				action: "escalate_to_user",
				idempotencyKey: `mainline-train-escalate-${input.alert.runId}`,
				attemptCount: previousAttemptCount + 1,
				lastAttemptAtIso: nowIso,
				dispatchedAtIso: null,
				targetTaskId: report.attribution?.attributedTaskId ?? null,
				errorSummary: null,
				reason: report.remediationReason,
				deliveryStatus: null,
			};
		}

		// 4. 解析外部 Kanban CLI 可执行路径
		const cliResolution = input.deps?.resolveKanbanCli
			? input.deps.resolveKanbanCli()
			: resolveKanbanCliInvocation({
					canonicalRepositoryPath: canonicalRepoPath,
					preferredNodeExecutablePath: input.preferredNodeExecutablePath,
					env,
					deps: input.deps?.cliResolutionDeps,
				});

		const cliRunner = input.deps?.cliCommandRunner ?? defaultKanbanCliCommandRunner;
		const sanitizedBaseEnv = sanitizeKanbanCliChildEnvironment(env);
		const runKanbanCli = async (subArgs: string[]): Promise<KanbanCliCommandExecutionOutput> => {
			if (!cliResolution.ok) {
				return {
					exitCode: null,
					signal: null,
					stdout: "",
					stderr: "",
					timedOut: false,
					spawnError: cliResolution.reason,
				};
			}
			const childEnv =
				cliResolution.spec.source === "canonical_repo_dist_cli"
					? prependExecutableDirToPath(cliResolution.spec.command, sanitizedBaseEnv)
					: sanitizedBaseEnv;
			return cliRunner({
				command: cliResolution.spec.command,
				args: [...cliResolution.spec.prefixArgs, ...subArgs],
				cwd: canonicalRepoPath,
				env: childEnv,
				timeoutMs,
			});
		};

		// 5. 分支 B：dispatch_back_to_active_task
		if (report.remediationAction === "dispatch_back_to_active_task") {
			const plan = report.taskMessageDispatchPlan;
			if (!plan) {
				return makeFailed({
					action: "dispatch_back_to_active_task",
					idempotencyKey: null,
					targetTaskId: report.attribution?.attributedTaskId ?? null,
					errorSummary: "归因报告动作是 dispatch_back_to_active_task，但缺少 taskMessageDispatchPlan",
				});
			}

			const isPendingDeliveryStatusRecheck =
				previousDispatch?.status === "dispatched" &&
				previousDispatch.deliveryStatus === PENDING_MESSAGE_DELIVERY_STATUS &&
				previousDispatch.idempotencyKey === plan.idempotencyKey;

			// 5.1 已受理排队消息的冷却终态对账：走只读 `task message-status` 直接查账本（不依赖 runtime 在线、不受删卡影响），
			// 偶发瞬态异常绝不销毁待确认状态或消耗失败重试额度。
			if (isPendingDeliveryStatusRecheck) {
				const nextPendingRecheckCount = (previousDispatch.pendingRecheckCount ?? 0) + 1;
				const deadlineIso =
					previousDispatch.pendingDeliveryDeadlineAtIso ??
					new Date(
						(Number.isFinite(Date.parse(previousDispatch.lastAttemptAtIso))
							? Date.parse(previousDispatch.lastAttemptAtIso)
							: nowMs) +
							DEFAULT_IDLE_DELIVERY_MAX_WAIT_MS +
							PENDING_DELIVERY_DEADLINE_GRACE_MS,
					).toISOString();
				const capReached = nextPendingRecheckCount >= MAX_PENDING_DELIVERY_RECHECK_ATTEMPTS;

				const preservePendingOrTimeout = (
					detail: string,
					effectiveDeadlineIso: string = deadlineIso,
				): MainlineTrainAlertRemediationDispatch => {
					const effectiveDeadlineMs = Date.parse(effectiveDeadlineIso);
					const effectiveDeadlineReached = Number.isFinite(effectiveDeadlineMs) && nowMs >= effectiveDeadlineMs;
					if (effectiveDeadlineReached || capReached) {
						return makeFailed({
							action: "dispatch_back_to_active_task",
							idempotencyKey: plan.idempotencyKey,
							targetTaskId: plan.taskId,
							attemptCountOverride: previousAttemptCount,
							pendingRecheckCount: nextPendingRecheckCount,
							pendingDeliveryDeadlineAtIso: effectiveDeadlineIso,
							deliveryStatus: "pending_recheck_timeout",
							errorSummary: `排队消息在等待窗口截止后仍未确认终态（recheckCount=${nextPendingRecheckCount}）：${detail}`,
						});
					}
					return {
						status: "dispatched",
						action: "dispatch_back_to_active_task",
						idempotencyKey: plan.idempotencyKey,
						attemptCount: previousAttemptCount,
						lastAttemptAtIso: nowIso,
						dispatchedAtIso: null,
						targetTaskId: plan.taskId,
						errorSummary: null,
						reason: truncateSummary(
							`待确认排队消息对账暂未收敛（${detail}），保留待确认态待下轮冷却继续只读对账`,
						),
						deliveryStatus: PENDING_MESSAGE_DELIVERY_STATUS,
						pendingRecheckCount: nextPendingRecheckCount,
						pendingDeliveryDeadlineAtIso: effectiveDeadlineIso,
					};
				};

				if (!cliResolution.ok) {
					return preservePendingOrTimeout(cliResolution.reason);
				}

				const statusOutput = await runKanbanCli([
					"task",
					"message-status",
					"--project-path",
					canonicalRepoPath,
					"--task-id",
					plan.taskId,
					"--idempotency-key",
					plan.idempotencyKey,
				]);
				if (statusOutput.spawnError || statusOutput.timedOut || statusOutput.exitCode !== 0) {
					return preservePendingOrTimeout(
						formatCliFailureDetail(`task message-status (${plan.taskId})`, statusOutput),
					);
				}
				const parsedStatus = parseJsonObjectFromStdout(statusOutput.stdout);
				if (!parsedStatus.ok || parsedStatus.value.ok !== true) {
					return preservePendingOrTimeout(
						parsedStatus.ok
							? `task message-status 返回 ok!==true（${String(parsedStatus.value.error ?? "unknown")}）`
							: parsedStatus.detail,
					);
				}
				const statusPayload = parsedStatus.value;
				const ledgerStatus =
					typeof statusPayload.terminal_delivery_status === "string"
						? statusPayload.terminal_delivery_status.trim()
						: "";
				const rawStatusDeadlineMs =
					typeof statusPayload.agent_idle_wait_deadline_at === "string"
						? Date.parse(statusPayload.agent_idle_wait_deadline_at)
						: NaN;
				const updatedDeadlineIso = Number.isFinite(rawStatusDeadlineMs)
					? new Date(rawStatusDeadlineMs + PENDING_DELIVERY_DEADLINE_GRACE_MS).toISOString()
					: deadlineIso;

				if (ledgerStatus === "delivery_failed" || statusPayload.status === "failed") {
					return makeFailed({
						action: "dispatch_back_to_active_task",
						idempotencyKey: plan.idempotencyKey,
						targetTaskId: plan.taskId,
						attemptCountOverride: previousAttemptCount,
						pendingRecheckCount: nextPendingRecheckCount,
						pendingDeliveryDeadlineAtIso: updatedDeadlineIso,
						deliveryStatus: "delivery_failed",
						errorSummary: extractMessageDeliveryFailureDetail(statusPayload),
					});
				}
				if (CONFIRMED_MESSAGE_DELIVERY_STATUSES.has(ledgerStatus)) {
					return {
						status: "dispatched",
						action: "dispatch_back_to_active_task",
						idempotencyKey: plan.idempotencyKey,
						attemptCount: previousAttemptCount,
						lastAttemptAtIso: nowIso,
						dispatchedAtIso: nowIso,
						targetTaskId: plan.taskId,
						errorSummary: null,
						reason: `已通过只读 task message-status 确认送达至本机活跃任务 ${plan.taskId}（deliveryStatus=${ledgerStatus}）`,
						deliveryStatus: ledgerStatus,
						pendingRecheckCount: nextPendingRecheckCount,
						pendingDeliveryDeadlineAtIso: updatedDeadlineIso,
					};
				}
				if (ledgerStatus === PENDING_MESSAGE_DELIVERY_STATUS) {
					return preservePendingOrTimeout(`账本仍为 ${PENDING_MESSAGE_DELIVERY_STATUS}`, updatedDeadlineIso);
				}
				return preservePendingOrTimeout(
					`账本返回未知 terminal_delivery_status=${ledgerStatus || "<empty>"}`,
					updatedDeadlineIso,
				);
			}

			// 5.2 首次入队前先做只读实时资格复核（覆盖 triage 后至派单前的 Stop / 跨机围栏 / Done / Shelved 变更，
			// 因为真实 `task message --deliver-when-agent-idle` 入队时不校验这些边界）
			if (input.deps?.resolveLocalTaskContext) {
				let taskContext: TaskOwnershipExecutionContext | null = null;
				try {
					taskContext = await input.deps.resolveLocalTaskContext(plan.taskId);
				} catch (error) {
					return makeFailed({
						action: "dispatch_back_to_active_task",
						idempotencyKey: plan.idempotencyKey,
						targetTaskId: plan.taskId,
						errorSummary: `派单前只读复核任务 ${plan.taskId} 状态异常，按 fail-closed 暂缓入队：${
							error instanceof Error ? error.message : String(error)
						}`,
					});
				}
				const guardResult = evaluateTaskMessagePreflightGuard(taskContext, plan.taskId);
				if (guardResult.blocked) {
					return makeFailed({
						action: "dispatch_back_to_active_task",
						idempotencyKey: plan.idempotencyKey,
						targetTaskId: plan.taskId,
						errorSummary: guardResult.reason,
						deliveryStatus: guardResult.retryable ? null : "blocked_by_task_guard",
					});
				}
			}

			if (!cliResolution.ok) {
				return makeFailed({
					action: "dispatch_back_to_active_task",
					idempotencyKey: plan.idempotencyKey,
					targetTaskId: plan.taskId,
					errorSummary: cliResolution.reason,
				});
			}

			// CLI 可用后才认领，避免本机无法派单时白占租约。
			const messageRedCommitSha = report.firstBadCommitSha?.trim() || input.alert.targetCommitSha.trim();
			const messageClaim = await runRemediationClaimGate({
				action: "dispatch_back_to_active_task",
				idempotencyKey: plan.idempotencyKey,
				targetTaskId: plan.taskId,
				redCommitSha: messageRedCommitSha,
			});
			if (messageClaim.deferred) return messageClaim.deferred;
			await openFailureIssueIfClaimHeld({
				gate: messageClaim.gate,
				redCommitSha: messageRedCommitSha,
				repairTaskId: plan.taskId,
			});

			const messageOutput = await runKanbanCli([
				"task",
				"message",
				"--project-path",
				canonicalRepoPath,
				"--task-id",
				plan.taskId,
				"--source",
				"cli",
				"--deliver-when-agent-idle",
				"--max-wait-for-agent-idle-ms",
				String(DEFAULT_IDLE_DELIVERY_MAX_WAIT_MS),
				"--idempotency-key",
				plan.idempotencyKey,
				"--prompt",
				plan.prompt,
			]);

			if (messageOutput.spawnError || messageOutput.timedOut || messageOutput.exitCode !== 0) {
				return makeFailed({
					action: "dispatch_back_to_active_task",
					idempotencyKey: plan.idempotencyKey,
					targetTaskId: plan.taskId,
					errorSummary: formatCliFailureDetail(`task message (${plan.taskId})`, messageOutput),
				});
			}

			const parsedMessage = parseJsonObjectFromStdout(messageOutput.stdout);
			if (!parsedMessage.ok) {
				return makeFailed({
					action: "dispatch_back_to_active_task",
					idempotencyKey: plan.idempotencyKey,
					targetTaskId: plan.taskId,
					errorSummary: `task message (${plan.taskId}) 回执解析失败：${parsedMessage.detail}`,
				});
			}

			const payload = parsedMessage.value;
			if (payload.ok !== true) {
				const errText =
					typeof payload.error === "string" && payload.error.trim() ? payload.error.trim() : "回执 ok !== true";
				return makeFailed({
					action: "dispatch_back_to_active_task",
					idempotencyKey: plan.idempotencyKey,
					targetTaskId: plan.taskId,
					errorSummary: `task message (${plan.taskId}) 拒绝执行：${errText}`,
				});
			}

			const terminalDeliveryStatus =
				typeof payload.terminal_delivery_status === "string" ? payload.terminal_delivery_status.trim() : "";

			// 严格尊重 Stop、跨机迁出围栏与已结案 Done 的拒绝响应（CLI 可能 exit 0 + ok:true 但 terminal_delivery_status=delivery_failed）
			if (terminalDeliveryStatus === "delivery_failed" || payload.status === "failed") {
				return makeFailed({
					action: "dispatch_back_to_active_task",
					idempotencyKey: plan.idempotencyKey,
					targetTaskId: plan.taskId,
					errorSummary: extractMessageDeliveryFailureDetail(payload),
					deliveryStatus: "delivery_failed",
				});
			}

			if (CONFIRMED_MESSAGE_DELIVERY_STATUSES.has(terminalDeliveryStatus)) {
				return {
					status: "dispatched",
					action: "dispatch_back_to_active_task",
					idempotencyKey: plan.idempotencyKey,
					attemptCount: previousAttemptCount + 1,
					lastAttemptAtIso: nowIso,
					dispatchedAtIso: nowIso,
					targetTaskId: plan.taskId,
					errorSummary: null,
					reason: `已确认送达至本机活跃任务 ${plan.taskId}（deliveryStatus=${terminalDeliveryStatus}）`,
					deliveryStatus: terminalDeliveryStatus,
				};
			}

			if (terminalDeliveryStatus === PENDING_MESSAGE_DELIVERY_STATUS) {
				const rawDeadlineMs =
					typeof payload.agent_idle_wait_deadline_at === "string"
						? Date.parse(payload.agent_idle_wait_deadline_at)
						: NaN;
				const pendingDeadlineIso = new Date(
					(Number.isFinite(rawDeadlineMs) ? rawDeadlineMs : nowMs + DEFAULT_IDLE_DELIVERY_MAX_WAIT_MS) +
						PENDING_DELIVERY_DEADLINE_GRACE_MS,
				).toISOString();
				return {
					status: "dispatched",
					action: "dispatch_back_to_active_task",
					idempotencyKey: plan.idempotencyKey,
					attemptCount: previousAttemptCount + 1,
					lastAttemptAtIso: nowIso,
					dispatchedAtIso: null,
					targetTaskId: plan.taskId,
					errorSummary: null,
					reason: `消息已受理进入空闲队列等待送达确认（task=${plan.taskId}，deliveryStatus=${PENDING_MESSAGE_DELIVERY_STATUS}），将在后续冷却巡检经 task message-status 只读对账终态`,
					deliveryStatus: PENDING_MESSAGE_DELIVERY_STATUS,
					pendingRecheckCount: 0,
					pendingDeliveryDeadlineAtIso: pendingDeadlineIso,
				};
			}

			return makeFailed({
				action: "dispatch_back_to_active_task",
				idempotencyKey: plan.idempotencyKey,
				targetTaskId: plan.taskId,
				errorSummary: `task message (${plan.taskId}) 回执缺少合法 terminal_delivery_status（收到：${terminalDeliveryStatus || "<empty>"}）`,
			});
		}

		// 6. 分支 C：auto_fix_in_isolated_worktree
		const anchorCommitSha = report.firstBadCommitSha?.trim() || input.alert.targetCommitSha.trim();
		const failingFilesForFingerprint =
			input.alert.failingTestFiles.length > 0
				? input.alert.failingTestFiles
				: report.isolationTriages.map((item) => item.testFile);
		const fingerprint = computeMonitorFixFailureFingerprint({
			baseRef: input.alert.baseRef,
			platformKey: input.alert.platformKey,
			targetCommitSha: input.alert.targetCommitSha,
			firstBadCommitSha: report.firstBadCommitSha,
			failingTestFiles: failingFilesForFingerprint,
			failureCategory: report.failureCategory,
		});
		const fingerprintMarker = formatMonitorFixFingerprintMarker(fingerprint);
		const idempotencyKey = `mainline-train-monitor-fix-${fingerprint}`;

		if (!cliResolution.ok) {
			return makeFailed({
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				targetTaskId: previousDispatch?.targetTaskId ?? null,
				errorSummary: cliResolution.reason,
			});
		}

		// 6.1 先只读 task list --include-moved-out 去重检索同失败指纹/未结案 Monitor 修复卡（含已迁出至对端实例的卡片）
		const listOutput = await runKanbanCli([
			"task",
			"list",
			"--project-path",
			canonicalRepoPath,
			"--include-moved-out",
		]);
		if (listOutput.spawnError || listOutput.timedOut || listOutput.exitCode !== 0) {
			return makeFailed({
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				targetTaskId: previousDispatch?.targetTaskId ?? null,
				errorSummary: formatCliFailureDetail("task list 去重检索", listOutput),
			});
		}
		const parsedList = parseJsonObjectFromStdout(listOutput.stdout);
		const existingTasks = parsedList.ok ? parseTaskListItems(parsedList.value) : null;
		if (!existingTasks) {
			return makeFailed({
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				targetTaskId: previousDispatch?.targetTaskId ?? null,
				errorSummary: `task list 去重检索回执格式异常：${parsedList.ok ? "缺少合法 tasks 数组" : parsedList.detail}`,
			});
		}

		const matchedExisting = findMatchingOpenMonitorFixTask({
			tasks: existingTasks,
			fingerprintMarker,
			anchorCommitSha,
			targetCommitSha: input.alert.targetCommitSha,
		});
		if (matchedExisting) {
			if (matchedExisting.isMovedOutToPeerInstance) {
				return {
					status: "reused_existing",
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey,
					attemptCount: previousAttemptCount + 1,
					lastAttemptAtIso: nowIso,
					dispatchedAtIso: previousDispatch?.dispatchedAtIso ?? nowIso,
					targetTaskId: matchedExisting.id,
					errorSummary: null,
					reason: `已存在迁出至对端实例处理的未结案同指纹 Monitor 修复卡 ${matchedExisting.id}，直接复用避免跨机重复建卡`,
					deliveryStatus: null,
				};
			}

			// 严禁对用户已搁置（Shelved）的修复卡调用显式 task start（真实运行时会解除搁置并移入 in_progress）
			if (matchedExisting.isShelved) {
				return {
					status: "reused_existing",
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey,
					attemptCount: previousAttemptCount + 1,
					lastAttemptAtIso: nowIso,
					dispatchedAtIso: previousDispatch?.dispatchedAtIso ?? nowIso,
					targetTaskId: matchedExisting.id,
					errorSummary: null,
					reason: `已存在同失败指纹 Monitor 修复卡 ${matchedExisting.id} 但已被用户搁置（Shelved），尊重搁置态绝不自动唤醒`,
					deliveryStatus: null,
				};
			}

			// 兼容两类真实半途失败恢复：
			// 1) task start 先移列到 in_progress 后 worktree/spawn 失败（卡留在 in_progress 且无任何既往对话正面证据）；
			// 2) task create 超时但服务端已建卡成功（previousDispatch.targetTaskId 为 null，卡留在 backlog 无会话）。
			const isStartableUnlaunchedCard =
				policy.autoStartMonitorFixTask &&
				(matchedExisting.column === "backlog" || matchedExisting.column === "in_progress") &&
				isListedTaskNeverSuccessfullyLaunched(matchedExisting);
			const shouldRetryUnstartedCreatedTask =
				isStartableUnlaunchedCard &&
				((previousDispatch?.status === "failed" &&
					(previousDispatch.targetTaskId === matchedExisting.id || previousDispatch.targetTaskId === null)) ||
					matchedExisting.column === "in_progress");

			if (shouldRetryUnstartedCreatedTask) {
				// 补调 task start 前先通过只读 resolveLocalTaskContext 核验跨机迁出围栏（task list 不输出该字段）、
				// 显式 Stop 与搁置态，避免对迁出墓碑卡撞围栏或解除用户 Stop/搁置
				if (input.deps?.resolveLocalTaskContext) {
					let existingCardContext: TaskOwnershipExecutionContext | null = null;
					try {
						existingCardContext = await input.deps.resolveLocalTaskContext(matchedExisting.id);
					} catch (error) {
						return makeFailed({
							action: "auto_fix_in_isolated_worktree",
							idempotencyKey,
							targetTaskId: matchedExisting.id,
							errorSummary: `补启前只读复核 Monitor 修复卡 ${matchedExisting.id} 状态异常，暂缓补启：${
								error instanceof Error ? error.message : String(error)
							}`,
						});
					}
					if (!existingCardContext) {
						return makeFailed({
							action: "auto_fix_in_isolated_worktree",
							idempotencyKey,
							targetTaskId: matchedExisting.id,
							errorSummary: `补启前只读复核未在本机工作区找到 Monitor 修复卡 ${matchedExisting.id}，按 fail-closed 暂缓自动补启待冷却重查`,
						});
					}
					if (existingCardContext.stopCheckUnavailable) {
						return makeFailed({
							action: "auto_fix_in_isolated_worktree",
							idempotencyKey,
							targetTaskId: matchedExisting.id,
							errorSummary: `补启前临时无法读取 Monitor 修复卡 ${matchedExisting.id} 的权威 Stop 状态，暂缓补启待冷却重查`,
						});
					}
					const existingFence = resolveTaskPeerInstanceOwnershipTransferExecutionBlock(
						existingCardContext.taskPeerInstanceOwnershipTransfer,
					);
					if (existingFence) {
						return {
							status: "reused_existing",
							action: "auto_fix_in_isolated_worktree",
							idempotencyKey,
							attemptCount: previousAttemptCount + 1,
							lastAttemptAtIso: nowIso,
							dispatchedAtIso: previousDispatch?.dispatchedAtIso ?? nowIso,
							targetTaskId: matchedExisting.id,
							errorSummary: null,
							reason: `同指纹 Monitor 修复卡 ${matchedExisting.id} 已受跨实例迁出/交接围栏约束（${existingFence.reasonCode}），直接复用绝不本机补启`,
							deliveryStatus: null,
						};
					}
					if (existingCardContext.isShelved || existingCardContext.hasExplicitUserStop) {
						return {
							status: "reused_existing",
							action: "auto_fix_in_isolated_worktree",
							idempotencyKey,
							attemptCount: previousAttemptCount + 1,
							lastAttemptAtIso: nowIso,
							dispatchedAtIso: previousDispatch?.dispatchedAtIso ?? nowIso,
							targetTaskId: matchedExisting.id,
							errorSummary: null,
							reason: existingCardContext.hasExplicitUserStop
								? `同指纹 Monitor 修复卡 ${matchedExisting.id} 存在用户显式 Stop 约束，尊重 Stop 绝不自动补启`
								: `同指纹 Monitor 修复卡 ${matchedExisting.id} 已被用户搁置（Shelved），尊重搁置态绝不自动补启`,
							deliveryStatus: null,
						};
					}
				}

				const restartClaim = await runRemediationClaimGate({
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey,
					targetTaskId: matchedExisting.id,
					redCommitSha: anchorCommitSha,
				});
				if (restartClaim.deferred) return restartClaim.deferred;
				await openFailureIssueIfClaimHeld({
					gate: restartClaim.gate,
					redCommitSha: anchorCommitSha,
					repairTaskId: matchedExisting.id,
				});

				const retryStartOutput = await runKanbanCli([
					"task",
					"start",
					"--project-path",
					canonicalRepoPath,
					"--task-id",
					matchedExisting.id,
				]);
				const parsedRetryStart = parseJsonObjectFromStdout(retryStartOutput.stdout);
				// 服务端硬门禁回报已有既往对话：说明该卡已启动过，直接安全复用，绝不覆盖或死循环重试
				if (parsedRetryStart.ok && parsedRetryStart.value.reason === "agent_session_has_prior_conversation") {
					return {
						status: "reused_existing",
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey,
						attemptCount: previousAttemptCount + 1,
						lastAttemptAtIso: nowIso,
						dispatchedAtIso: previousDispatch?.dispatchedAtIso ?? nowIso,
						targetTaskId: matchedExisting.id,
						errorSummary: null,
						reason: `Monitor 修复卡 ${matchedExisting.id} 已有既往会话记录，按 reused_existing 直接复用不重复启动`,
						deliveryStatus: null,
					};
				}
				if (retryStartOutput.spawnError || retryStartOutput.timedOut || retryStartOutput.exitCode !== 0) {
					return makeFailed({
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey,
						targetTaskId: matchedExisting.id,
						errorSummary: `复用已建未启动 Monitor 修复卡 ${matchedExisting.id}（column=${matchedExisting.column}），但 task start 唤醒仍失败：${formatCliFailureDetail("task start", retryStartOutput)}`,
					});
				}
				if (
					!parsedRetryStart.ok ||
					parsedRetryStart.value.ok !== true ||
					parsedRetryStart.value.started === false
				) {
					return makeFailed({
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey,
						targetTaskId: matchedExisting.id,
						errorSummary: `复用已建未启动 Monitor 修复卡 ${matchedExisting.id}，但 task start 未确认启动：${parsedRetryStart.ok ? JSON.stringify(parsedRetryStart.value) : parsedRetryStart.detail}`,
					});
				}
				const retryStartMessage =
					typeof parsedRetryStart.value.message === "string" ? parsedRetryStart.value.message : "";
				if (/was already started/iu.test(retryStartMessage)) {
					return {
						status: "reused_existing",
						action: "auto_fix_in_isolated_worktree",
						idempotencyKey,
						attemptCount: previousAttemptCount + 1,
						lastAttemptAtIso: nowIso,
						dispatchedAtIso: previousDispatch?.dispatchedAtIso ?? nowIso,
						targetTaskId: matchedExisting.id,
						errorSummary: null,
						reason: `Monitor 修复卡 ${matchedExisting.id} 经服务端核实早已启动，按 reused_existing 直接复用`,
						deliveryStatus: null,
					};
				}
				return {
					status: "dispatched",
					action: "auto_fix_in_isolated_worktree",
					idempotencyKey,
					attemptCount: previousAttemptCount + 1,
					lastAttemptAtIso: nowIso,
					dispatchedAtIso: nowIso,
					targetTaskId: matchedExisting.id,
					errorSummary: null,
					reason: `已补发 task start 唤醒 Monitor 修复卡 ${matchedExisting.id}`,
					deliveryStatus: null,
				};
			}

			return {
				status: "reused_existing",
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				attemptCount: previousAttemptCount + 1,
				lastAttemptAtIso: nowIso,
				dispatchedAtIso: previousDispatch?.dispatchedAtIso ?? nowIso,
				targetTaskId: matchedExisting.id,
				errorSummary: null,
				reason: `已存在未结案的同失败指纹 Monitor 修复卡 ${matchedExisting.id}（column=${matchedExisting.column}），直接复用避免重复建卡`,
				deliveryStatus: null,
			};
		}

		// 6.1.5 跨设备红灯认领：同一平台上的同一个首个坏提交只由一台设备派修复。
		const createClaim = await runRemediationClaimGate({
			action: "auto_fix_in_isolated_worktree",
			idempotencyKey,
			targetTaskId: previousDispatch?.targetTaskId ?? null,
			redCommitSha: anchorCommitSha,
		});
		if (createClaim.deferred) return createClaim.deferred;
		const claimGate = createClaim.gate;

		// 6.2 严格遵守 task-authoring-and-startup-settings.md：先 task create --preview 拿 resolvedSettingsFingerprint
		const title = buildMonitorFixTaskTitle(anchorCommitSha);
		const description = buildMonitorFixTaskDescription({
			baseRef: input.alert.baseRef,
			runId: input.alert.runId,
			anchorCommitSha,
			fingerprint,
		});
		const prompt = buildMonitorFixTaskPrompt({
			alert: input.alert,
			report,
			fingerprint,
		});
		const startInPlanModeFlag = policy.monitorFixTaskStartInPlanMode ? "true" : "false";

		const previewOutput = await runKanbanCli([
			"task",
			"create",
			"--preview",
			"--project-path",
			canonicalRepoPath,
			"--title",
			title,
			"--description",
			description,
			"--base-ref",
			input.alert.baseRef,
			"--start-in-plan-mode",
			startInPlanModeFlag,
			"--prompt",
			prompt,
		]);
		if (previewOutput.spawnError || previewOutput.timedOut || previewOutput.exitCode !== 0) {
			return makeFailed({
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				targetTaskId: null,
				errorSummary: formatCliFailureDetail("task create --preview", previewOutput),
			});
		}
		const parsedPreview = parseJsonObjectFromStdout(previewOutput.stdout);
		const resolvedFingerprint =
			parsedPreview.ok &&
			parsedPreview.value.ok === true &&
			typeof parsedPreview.value.resolvedSettingsFingerprint === "string"
				? parsedPreview.value.resolvedSettingsFingerprint.trim()
				: "";
		if (!resolvedFingerprint) {
			return makeFailed({
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				targetTaskId: null,
				errorSummary: `task create --preview 未返回合法 resolvedSettingsFingerprint：${parsedPreview.ok ? truncateSummary(previewOutput.stdout, 200) : parsedPreview.detail}`,
			});
		}

		// 6.3 携带期望指纹真正创建 Monitor 修复卡
		const createOutput = await runKanbanCli([
			"task",
			"create",
			"--project-path",
			canonicalRepoPath,
			"--title",
			title,
			"--description",
			description,
			"--base-ref",
			input.alert.baseRef,
			"--start-in-plan-mode",
			startInPlanModeFlag,
			"--expect-resolved-settings-fingerprint",
			resolvedFingerprint,
			"--prompt",
			prompt,
		]);
		if (createOutput.spawnError || createOutput.timedOut || createOutput.exitCode !== 0) {
			return makeFailed({
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				targetTaskId: null,
				errorSummary: formatCliFailureDetail("task create", createOutput),
			});
		}
		const parsedCreate = parseJsonObjectFromStdout(createOutput.stdout);
		const createdTaskObj =
			parsedCreate.ok &&
			parsedCreate.value.ok === true &&
			parsedCreate.value.taskCreated !== false &&
			parsedCreate.value.task &&
			typeof parsedCreate.value.task === "object"
				? (parsedCreate.value.task as Record<string, unknown>)
				: null;
		const createdTaskId = createdTaskObj && typeof createdTaskObj.id === "string" ? createdTaskObj.id.trim() : "";
		if (!createdTaskId) {
			return makeFailed({
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				targetTaskId: null,
				errorSummary: `task create 未返回合法 task.id：${parsedCreate.ok ? truncateSummary(createOutput.stdout, 200) : parsedCreate.detail}`,
			});
		}

		// 6.3.5 本机持有认领且还没有 issue：在私有协调仓开失败记录 issue 并写回认领（尽力而为，不影响派修复）。
		await openFailureIssueIfClaimHeld({
			gate: claimGate,
			redCommitSha: anchorCommitSha,
			repairTaskId: createdTaskId,
		});

		// 6.4 若策略开启 autoStartMonitorFixTask，则调用 task start 唤醒执行
		if (!policy.autoStartMonitorFixTask) {
			return {
				status: "dispatched",
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				attemptCount: previousAttemptCount + 1,
				lastAttemptAtIso: nowIso,
				dispatchedAtIso: nowIso,
				targetTaskId: createdTaskId,
				errorSummary: null,
				reason: `已幂等创建 Monitor 修复卡 ${createdTaskId}（按策略 autoStartMonitorFixTask=false 未自动唤醒）`,
				deliveryStatus: null,
			};
		}

		const startOutput = await runKanbanCli([
			"task",
			"start",
			"--project-path",
			canonicalRepoPath,
			"--task-id",
			createdTaskId,
		]);
		if (startOutput.spawnError || startOutput.timedOut || startOutput.exitCode !== 0) {
			return makeFailed({
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				targetTaskId: createdTaskId,
				errorSummary: `已创建 Monitor 修复卡 ${createdTaskId}，但 task start 唤醒失败：${formatCliFailureDetail("task start", startOutput)}`,
			});
		}
		const parsedStart = parseJsonObjectFromStdout(startOutput.stdout);
		if (!parsedStart.ok || parsedStart.value.ok !== true || parsedStart.value.started === false) {
			return makeFailed({
				action: "auto_fix_in_isolated_worktree",
				idempotencyKey,
				targetTaskId: createdTaskId,
				errorSummary: `已创建 Monitor 修复卡 ${createdTaskId}，但 task start 未确认启动：${parsedStart.ok ? truncateSummary(startOutput.stdout, 200) : parsedStart.detail}`,
			});
		}

		return {
			status: "dispatched",
			action: "auto_fix_in_isolated_worktree",
			idempotencyKey,
			attemptCount: previousAttemptCount + 1,
			lastAttemptAtIso: nowIso,
			dispatchedAtIso: nowIso,
			targetTaskId: createdTaskId,
			errorSummary: null,
			reason: `已幂等创建并唤醒 Monitor 修复卡 ${createdTaskId}`,
			deliveryStatus: null,
		};
	} catch (error) {
		return makeFailed({
			action: input.triageReport?.remediationAction ?? input.alert.remediationAction,
			idempotencyKey: previousDispatch?.idempotencyKey ?? null,
			targetTaskId: previousDispatch?.targetTaskId ?? null,
			errorSummary: `告警自动处置调度发生未预期异常：${error instanceof Error ? error.message : String(error)}`,
		});
	}
}
