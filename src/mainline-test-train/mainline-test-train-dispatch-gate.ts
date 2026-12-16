import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { type CpuInfo, cpus, loadavg } from "node:os";
import { join, resolve } from "node:path";

import { globMatchesRelativePath } from "../../test/affected-integration-test-mapping";
import {
	type HostTestResourceGateActivitySnapshot,
	type InspectHostTestResourceGateActivityDeps,
	inspectHostTestResourceGateActivity,
	isProcessAlive,
} from "../../test/utilities/host-test-resource-concurrency-gate";
import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolveSessionFacets } from "../core/session-activity";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import {
	resolveSessionCategoryAndAttributedTaskCardId,
	type TaskResourceUsageAttributionSessionCategory,
} from "../server/task-resource-usage-attribution-root-enumeration";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import {
	readRegisteredWorkspaceBoardAndSessionsReadOnly,
	readRegisteredWorkspaceIdsForRawSnapshot,
} from "../state/workspace-state";
import {
	type IdleDispatchPolicy,
	type IdleDispatchPolicyInput,
	type MainlineTestTrainPolicyFile,
	resolveIdleDispatchPolicy,
} from "./base-branch-sync-validation-planner";
import {
	type RedRecoveryPolicy,
	type RedRecoveryPolicyInput,
	resolveRedRecoveryPolicy,
} from "./mainline-test-train-health-and-reverify";
import type { MainlineTrainRunRecord, PlatformGreenWatermark } from "./mainline-test-train-watermark-store";

const SESSION_PROCESS_START_TIME_TOLERANCE_MS = 120_000;
const MAX_ELEVATED_RISK_FILES_REPORTED = 20;

export interface ObservedSessionProcessRuntime {
	alive: boolean;
	startedAtEpochMs: number | null;
}

export interface RunningKanbanSessionEntry {
	workspaceId: string;
	sessionTaskId: string;
	attributedTaskCardId: string | null;
	sessionCategory: TaskResourceUsageAttributionSessionCategory;
	agentId: string | null;
	pid: number | null;
}

export interface LocalKanbanRunningTasksOkObservation {
	status: "ok";
	runtimeHome: string;
	workspaceCount: number;
	runningTaskCount: number;
	runningSessions: RunningKanbanSessionEntry[];
	excludedStalePidCount: number;
	excludedTrashCount: number;
	excludedShellTerminalCount: number;
	unavailableReason: null;
}

export interface LocalKanbanRunningTasksUnavailableObservation {
	status: "unavailable";
	runtimeHome: string;
	workspaceCount: number;
	runningTaskCount: null;
	runningSessions: [];
	excludedStalePidCount: number;
	excludedTrashCount: number;
	excludedShellTerminalCount: number;
	unavailableReason: string;
}

export type LocalKanbanRunningTasksObservation =
	| LocalKanbanRunningTasksOkObservation
	| LocalKanbanRunningTasksUnavailableObservation;

export interface ObserveLocalKanbanRunningTasksOptions {
	runtimeHome?: string;
	env?: NodeJS.ProcessEnv;
	deps?: {
		readRegisteredWorkspaceIds?: (runtimeHome: string) => Promise<ReadonlySet<string>>;
		readWorkspaceBoardAndSessions?: (
			runtimeHome: string,
			workspaceId: string,
		) => Promise<{
			board: RuntimeBoardData | null;
			sessions: Record<string, RuntimeTaskSessionSummary>;
		}>;
		isProcessAlive?: (pid: number) => boolean;
		observeSessionProcesses?: (pids: readonly number[]) => ReadonlyMap<number, ObservedSessionProcessRuntime>;
	};
}

export interface HostSystemIdleSnapshot {
	cpuCount: number;
	load1m: number;
	load5m: number;
	load15m: number;
	normalizedLoad1m: number;
	normalizedLoad5m: number;
	cpuIdlePercent: number;
	cpuSampleDurationMs: number;
	testGate: HostTestResourceGateActivitySnapshot;
}

export interface SampleHostSystemIdleSnapshotOptions {
	sampleDurationMs?: number;
	env?: NodeJS.ProcessEnv;
	deps?: {
		readLoadAvg?: () => [number, number, number];
		readCpuTimes?: () => readonly CpuInfo[];
		sleep?: (ms: number) => Promise<void>;
		inspectHostTestGate?: (
			env?: NodeJS.ProcessEnv,
			deps?: InspectHostTestResourceGateActivityDeps,
		) => HostTestResourceGateActivitySnapshot;
	};
}

export type TrainDeltaBaselineSource = "platform_green_watermark" | "latest_run_fallback" | "none";

export interface GitCommandRunResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

export interface DeltaSinceLastTrainMeasurement {
	targetCommitSha: string;
	baselineCommitSha: string | null;
	baselineSource: TrainDeltaBaselineSource;
	isColdStart: boolean;
	ancestryIntact: boolean;
	environmentChangedSinceWatermark: boolean;
	recoveryFromFailedLatestRun: boolean;
	firstParentCommitCount: number;
	changedFileCount: number;
	codeChangedFileCount: number;
	totalChangedLines: number;
	codeChangedLines: number;
	touchesElevatedRiskPath: boolean;
	elevatedRiskMatchedFiles: string[];
	docsOnly: boolean;
	ageSinceLastGreenHours: number | null;
}

export interface MeasureDeltaSinceLastTrainOptions {
	repositoryPath: string;
	targetCommitSha: string;
	watermark: PlatformGreenWatermark | null;
	latestRun: MainlineTrainRunRecord | null;
	policy?: Pick<
		MainlineTestTrainPolicyFile,
		"highBlastRadiusPathGlobs" | "contractFastGatePathGlobs" | "platformSpecificPathGlobs" | "idleDispatchPolicy"
	> | null;
	idlePolicy?: IdleDispatchPolicyInput | IdleDispatchPolicy;
	environmentChangedSinceWatermark?: boolean;
	recoveryFromFailedLatestRun?: boolean;
	nowMs?: number;
	deps?: {
		runGit?: (args: readonly string[], cwd: string) => GitCommandRunResult;
	};
}

export type MainlineTrainDispatchMode =
	| "idle_opportunistic"
	| "backlog_override"
	| "recovery_override"
	| "manual_bypass";

export type MainlineTrainDispatchDeferReason =
	| "no_new_commits"
	| "docs_only_delta"
	| "minimal_delta"
	| "running_tasks_unavailable"
	| "host_test_gate_busy"
	| "too_many_running_tasks"
	| "host_load_too_high"
	| "cpu_not_idle_enough";

export type MainlineTrainTriggerDeferOutcome =
	| "deferred_minimal_delta"
	| "deferred_host_busy"
	| "deferred_running_tasks_unavailable";

export type MainlineTrainDeltaEvaluationReason =
	| "cold_start"
	| "ancestry_broken"
	| "environment_or_receipt_drift"
	| "recovery_from_failed_latest_run"
	| "pending_coverage_debt"
	| "elevated_risk_path"
	| "urgent_backlog_commits"
	| "stale_green_watermark"
	| "sufficient_delta"
	| "no_new_commits"
	| "docs_only_delta"
	| "minimal_delta";

export interface MainlineTrainDispatchEligibilityResult {
	eligible: boolean;
	mode: MainlineTrainDispatchMode | null;
	deferReason: MainlineTrainDispatchDeferReason | null;
	triggerDeferOutcome: MainlineTrainTriggerDeferOutcome | null;
	deltaEvaluationReason: MainlineTrainDeltaEvaluationReason | null;
	urgentBacklogQualified: boolean;
	blockingReasons: string[];
	delta: DeltaSinceLastTrainMeasurement | null;
	runningTasks: LocalKanbanRunningTasksObservation | null;
	hostIdle: HostSystemIdleSnapshot | null;
	appliedPolicy: IdleDispatchPolicy;
	maxStaleTrainAgeHours: number;
}

export interface EvaluateMainlineTrainDispatchEligibilityOptions {
	repositoryPath: string;
	targetCommitSha: string;
	watermark: PlatformGreenWatermark | null;
	latestRun: MainlineTrainRunRecord | null;
	policy?: Pick<
		MainlineTestTrainPolicyFile,
		| "maxStaleTrainAgeHours"
		| "highBlastRadiusPathGlobs"
		| "contractFastGatePathGlobs"
		| "platformSpecificPathGlobs"
		| "idleDispatchPolicy"
		| "redRecoveryPolicy"
	> | null;
	idlePolicy?: IdleDispatchPolicyInput | IdleDispatchPolicy;
	redRecoveryPolicy?: RedRecoveryPolicyInput | RedRecoveryPolicy;
	ignoreIdleGate?: boolean;
	environmentChangedSinceWatermark?: boolean;
	recoveryFromFailedLatestRun?: boolean;
	hasPendingCoverageDebt?: boolean;
	strongFixLandedForRecoveryOverride?: boolean;
	allowQueueWhenTestGateBusyForRecovery?: boolean;
	sampleHostEvenIfDeltaDeferred?: boolean;
	includeTelemetryWhenBypassed?: boolean;
	runtimeHome?: string;
	env?: NodeJS.ProcessEnv;
	nowMs?: number;
	deps?: {
		observeRunningTasks?: (
			options?: ObserveLocalKanbanRunningTasksOptions,
		) => Promise<LocalKanbanRunningTasksObservation>;
		sampleHostIdle?: (options?: SampleHostSystemIdleSnapshotOptions) => Promise<HostSystemIdleSnapshot>;
		measureDelta?: (options: MeasureDeltaSinceLastTrainOptions) => DeltaSinceLastTrainMeasurement;
	};
}

function roundTo(value: number, digits: number): number {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}

function normalizeRepoRelativePath(rawPath: string): string {
	return rawPath.replace(/\\/gu, "/").replace(/^\.\//u, "").trim();
}

function resolveRuntimeHomeForObservation(
	options?: Pick<ObserveLocalKanbanRunningTasksOptions, "runtimeHome" | "env">,
): string {
	if (options?.runtimeHome?.trim()) {
		return resolve(options.runtimeHome.trim());
	}
	const envHome = options?.env?.HOME?.trim();
	if (envHome) {
		return join(resolve(envHome), ".cline", "kanban");
	}
	return getRuntimeHomePath();
}

let cachedLinuxClockTicksPerSecond: number | null = null;

function readLinuxClockTicksPerSecond(): number {
	if (cachedLinuxClockTicksPerSecond !== null) {
		return cachedLinuxClockTicksPerSecond;
	}
	try {
		const raw = execFileSync("getconf", ["CLK_TCK"], {
			env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
			encoding: "utf8",
			timeout: 1_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed > 0) {
			cachedLinuxClockTicksPerSecond = parsed;
			return parsed;
		}
	} catch {
		// Linux 默认 USER_HZ 为 100
	}
	cachedLinuxClockTicksPerSecond = 100;
	return 100;
}

function readLinuxBootTimeSeconds(): number | null {
	try {
		const statText = readFileSync("/proc/stat", "utf8");
		const match = /^btime\s+(\d+)/mu.exec(statText);
		if (!match) return null;
		const parsed = Number.parseInt(match[1] ?? "", 10);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
	} catch {
		return null;
	}
}

export function parseLinuxProcStatProcessRuntime(
	statText: string,
	bootTimeSeconds: number | null,
	clockTicksPerSecond = 100,
): ObservedSessionProcessRuntime {
	const closingParenIndex = statText.lastIndexOf(")");
	if (closingParenIndex < 0) {
		return { alive: true, startedAtEpochMs: null };
	}
	const fieldsAfterComm = statText
		.slice(closingParenIndex + 2)
		.trim()
		.split(/\s+/u);
	const state = fieldsAfterComm[0] ?? "";
	const alive = state !== "Z" && state !== "X";
	const startTicksRaw = fieldsAfterComm[19] ?? "";
	const startTicks = Number.parseInt(startTicksRaw, 10);
	const startedAtEpochMs =
		bootTimeSeconds !== null && Number.isFinite(startTicks) && startTicks >= 0 && clockTicksPerSecond > 0
			? Math.round((bootTimeSeconds + startTicks / clockTicksPerSecond) * 1000)
			: null;
	return { alive, startedAtEpochMs };
}

function readBatchSessionProcessRuntime(pids: readonly number[]): Map<number, ObservedSessionProcessRuntime> {
	const results = new Map<number, ObservedSessionProcessRuntime>();
	const uniqueLivePids: number[] = [];

	for (const pid of new Set(pids)) {
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (!isProcessAlive(pid)) {
			results.set(pid, { alive: false, startedAtEpochMs: null });
			continue;
		}
		// 自身 PID 同样进入 ps / proc 观测，避免旧会话 PID 恰好被探针进程复用时跳过启动时间比对
		uniqueLivePids.push(pid);
	}

	if (uniqueLivePids.length === 0) return results;

	if (process.platform === "darwin") {
		try {
			const output = execFileSync("ps", ["-p", uniqueLivePids.join(","), "-o", "pid=,state=,lstart="], {
				env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
				encoding: "utf8",
				timeout: 2_000,
				stdio: ["ignore", "pipe", "ignore"],
			});
			for (const line of output.split(/\r?\n/u)) {
				const match = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line);
				if (!match) continue;
				const pid = Number.parseInt(match[1] ?? "", 10);
				const state = match[2] ?? "";
				const lstartText = match[3]?.trim() ?? "";
				const parsedMs = lstartText ? Date.parse(lstartText) : Number.NaN;
				results.set(pid, {
					alive: !state.startsWith("Z"),
					startedAtEpochMs: Number.isFinite(parsedMs) ? parsedMs : null,
				});
			}
		} catch {
			// ps 不可用或全部 PID 刚退出，回退逐个 isProcessAlive 补齐。
		}
	} else if (process.platform === "linux") {
		const bootTimeSeconds = readLinuxBootTimeSeconds();
		const clkTck = readLinuxClockTicksPerSecond();
		for (const pid of uniqueLivePids) {
			try {
				const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
				results.set(pid, parseLinuxProcStatProcessRuntime(statText, bootTimeSeconds, clkTck));
			} catch {
				results.set(pid, { alive: isProcessAlive(pid), startedAtEpochMs: null });
			}
		}
	}

	for (const pid of uniqueLivePids) {
		if (!results.has(pid)) {
			results.set(pid, { alive: isProcessAlive(pid), startedAtEpochMs: null });
		}
	}
	return results;
}

/**
 * 纯只读统计本机所有已注册 Kanban 项目中真实运行中的代理任务／会话数：
 * - 遍历 `<runtimeHome>/workspaces/index.json`（缺失视为 0；损坏或非对象 fail-closed 返回 unavailable）；
 * - 经 `readRegisteredWorkspaceBoardAndSessionsReadOnly` 零锁零写盘读取各工作区快照；
 * - 严格经 `resolveSessionFacets` 判定 `turnOwner === "agent" && liveness === "live"`（绝不读 `summary.state`）；
 * - 排除 `trash` 结案卡、`__detail_terminal__:*` / `__home_terminal__` 终端及已退出/僵尸/复用 PID 残留；计入活跃代理会话。
 */
export async function observeLocalKanbanRunningTasks(
	options?: ObserveLocalKanbanRunningTasksOptions,
): Promise<LocalKanbanRunningTasksObservation> {
	const runtimeHome = resolveRuntimeHomeForObservation(options);
	const readRegisteredWorkspaceIds =
		options?.deps?.readRegisteredWorkspaceIds ?? ((home: string) => readRegisteredWorkspaceIdsForRawSnapshot(home));
	const readWorkspaceBoardAndSessions =
		options?.deps?.readWorkspaceBoardAndSessions ?? readRegisteredWorkspaceBoardAndSessionsReadOnly;

	let workspaceIds: ReadonlySet<string>;
	try {
		workspaceIds = await readRegisteredWorkspaceIds(runtimeHome);
	} catch (error) {
		return {
			status: "unavailable",
			runtimeHome,
			workspaceCount: 0,
			runningTaskCount: null,
			runningSessions: [],
			excludedStalePidCount: 0,
			excludedTrashCount: 0,
			excludedShellTerminalCount: 0,
			unavailableReason: `无法读取或解析 Kanban 工作区索引：${error instanceof Error ? error.message : String(error)}`,
		};
	}

	if (workspaceIds.size === 0) {
		return {
			status: "ok",
			runtimeHome,
			workspaceCount: 0,
			runningTaskCount: 0,
			runningSessions: [],
			excludedStalePidCount: 0,
			excludedTrashCount: 0,
			excludedShellTerminalCount: 0,
			unavailableReason: null,
		};
	}

	interface ObservedWorkspaceSession {
		workspaceId: string;
		summary: RuntimeTaskSessionSummary;
		attributedTaskCardId: string | null;
		sessionCategory: TaskResourceUsageAttributionSessionCategory;
		cardPresentOnBoard: boolean;
		inTrash: boolean;
	}

	const allNonShellSessions: ObservedWorkspaceSession[] = [];
	let excludedTrashCount = 0;
	let excludedShellTerminalCount = 0;

	const sortedWorkspaceIds = [...workspaceIds].sort();
	for (const workspaceId of sortedWorkspaceIds) {
		let snapshot: { board: RuntimeBoardData | null; sessions: Record<string, RuntimeTaskSessionSummary> };
		try {
			snapshot = await readWorkspaceBoardAndSessions(runtimeHome, workspaceId);
		} catch (error) {
			return {
				status: "unavailable",
				runtimeHome,
				workspaceCount: sortedWorkspaceIds.length,
				runningTaskCount: null,
				runningSessions: [],
				excludedStalePidCount: 0,
				excludedTrashCount,
				excludedShellTerminalCount,
				unavailableReason: `工作区 ${workspaceId} 快照不可读或损坏：${error instanceof Error ? error.message : String(error)}`,
			};
		}

		const trashCardOrSessionIds = new Set<string>();
		const boardCardIds = new Set<string>();
		const cardIdByMainSessionId = new Map<string, string>();
		if (snapshot.board) {
			for (const column of snapshot.board.columns) {
				for (const card of column.cards) {
					const mainSessionId = resolveMainTaskConversationSessionId(card);
					boardCardIds.add(card.id);
					cardIdByMainSessionId.set(mainSessionId, card.id);
					if (column.id === "trash") {
						trashCardOrSessionIds.add(card.id);
						trashCardOrSessionIds.add(mainSessionId);
					}
				}
			}
		}

		for (const summary of Object.values(snapshot.sessions)) {
			const { sessionCategory, attributedTaskCardId } = resolveSessionCategoryAndAttributedTaskCardId(summary);
			if (
				sessionCategory === "task_card_detail_user_shell_terminal_session" ||
				sessionCategory === "workspace_home_user_shell_terminal_session"
			) {
				excludedShellTerminalCount += 1;
				continue;
			}

			const resolvedCardId =
				attributedTaskCardId !== null
					? (cardIdByMainSessionId.get(attributedTaskCardId) ?? attributedTaskCardId)
					: (cardIdByMainSessionId.get(summary.taskId) ?? null);
			const cardPresentOnBoard =
				cardIdByMainSessionId.has(summary.taskId) || (resolvedCardId !== null && boardCardIds.has(resolvedCardId));
			const inTrash =
				trashCardOrSessionIds.has(summary.taskId) ||
				(resolvedCardId !== null && trashCardOrSessionIds.has(resolvedCardId));

			allNonShellSessions.push({
				workspaceId,
				summary,
				attributedTaskCardId: resolvedCardId,
				sessionCategory,
				cardPresentOnBoard,
				inTrash,
			});
		}
	}

	// 跨项目历史串写（含 inplace 副本）在筛选 agent+live 之前先按 `(pid, taskId)` 选出最新权威副本：
	// 1) 优先 updatedAt 更新的条目；
	// 2) updatedAt 相同时优先采用真实属主看板上的卡片记录（尤其已入 trash 的结案状态），避免字典序靠前的无卡副本遮蔽属主看板的 trash 判定。
	const freshestByPidAndSessionId = new Map<string, ObservedWorkspaceSession>();
	const pidlessSessions: ObservedWorkspaceSession[] = [];
	const shouldPreferCandidateSession = (
		candidate: ObservedWorkspaceSession,
		existing: ObservedWorkspaceSession,
	): boolean => {
		if (candidate.summary.updatedAt !== existing.summary.updatedAt) {
			return candidate.summary.updatedAt > existing.summary.updatedAt;
		}
		if (candidate.inTrash !== existing.inTrash) {
			return candidate.inTrash;
		}
		if (candidate.cardPresentOnBoard !== existing.cardPresentOnBoard) {
			return candidate.cardPresentOnBoard;
		}
		return false;
	};
	for (const entry of allNonShellSessions) {
		const pid = entry.summary.pid;
		if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
			const key = `${pid}:${entry.summary.taskId}`;
			const existing = freshestByPidAndSessionId.get(key);
			if (!existing || shouldPreferCandidateSession(entry, existing)) {
				freshestByPidAndSessionId.set(key, entry);
			}
		} else {
			pidlessSessions.push(entry);
		}
	}

	const deduplicatedSessions = [...freshestByPidAndSessionId.values(), ...pidlessSessions];
	const candidates: ObservedWorkspaceSession[] = [];
	const candidatePids: number[] = [];

	for (const entry of deduplicatedSessions) {
		const facets = resolveSessionFacets(entry.summary);
		if (facets.turnOwner !== "agent" || facets.liveness !== "live") {
			continue;
		}
		if (entry.inTrash) {
			excludedTrashCount += 1;
			continue;
		}
		candidates.push(entry);
		if (typeof entry.summary.pid === "number" && Number.isInteger(entry.summary.pid) && entry.summary.pid > 0) {
			candidatePids.push(entry.summary.pid);
		}
	}

	let processObservations: ReadonlyMap<number, ObservedSessionProcessRuntime>;
	if (options?.deps?.observeSessionProcesses) {
		processObservations = options.deps.observeSessionProcesses(candidatePids);
	} else if (options?.deps?.isProcessAlive) {
		const checkAlive = options.deps.isProcessAlive;
		const map = new Map<number, ObservedSessionProcessRuntime>();
		for (const pid of new Set(candidatePids)) {
			map.set(pid, { alive: checkAlive(pid), startedAtEpochMs: null });
		}
		processObservations = map;
	} else {
		processObservations = readBatchSessionProcessRuntime(candidatePids);
	}

	const runningSessions: RunningKanbanSessionEntry[] = [];
	const seenLiveSessionIdentityKeys = new Set<string>();
	let excludedStalePidCount = 0;

	for (const candidate of candidates) {
		const pid = candidate.summary.pid;
		if (pid !== null) {
			if (!Number.isInteger(pid) || pid <= 0) {
				excludedStalePidCount += 1;
				continue;
			}
			const observed = processObservations.get(pid);
			if (!observed || !observed.alive) {
				excludedStalePidCount += 1;
				continue;
			}
			if (
				candidate.summary.startedAt !== null &&
				observed.startedAtEpochMs !== null &&
				Math.abs(observed.startedAtEpochMs - candidate.summary.startedAt) > SESSION_PROCESS_START_TIME_TOLERANCE_MS
			) {
				excludedStalePidCount += 1;
				continue;
			}
			// 跨工作区残留串写防双计数：同一活跃进程 PID + 会话 ID 仅计一次
			const dedupeKey = `${pid}:${candidate.summary.taskId}`;
			if (seenLiveSessionIdentityKeys.has(dedupeKey)) {
				continue;
			}
			seenLiveSessionIdentityKeys.add(dedupeKey);
		}

		runningSessions.push({
			workspaceId: candidate.workspaceId,
			sessionTaskId: candidate.summary.taskId,
			attributedTaskCardId: candidate.attributedTaskCardId,
			sessionCategory: candidate.sessionCategory,
			agentId: candidate.summary.agentId ?? null,
			pid,
		});
	}

	return {
		status: "ok",
		runtimeHome,
		workspaceCount: sortedWorkspaceIds.length,
		runningTaskCount: runningSessions.length,
		runningSessions,
		excludedStalePidCount,
		excludedTrashCount,
		excludedShellTerminalCount,
		unavailableReason: null,
	};
}

function sumCpuTickTotals(cpuList: readonly CpuInfo[]): { idle: number; total: number } {
	let idle = 0;
	let total = 0;
	for (const cpu of cpuList) {
		const times = cpu.times;
		const coreTotal = times.user + times.nice + times.sys + times.idle + times.irq;
		idle += times.idle;
		total += coreTotal;
	}
	return { idle, total };
}

function defaultSleep(ms: number): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolvePromise) => {
		setTimeout(resolvePromise, ms);
	});
}

/**
 * 采样宿主机空闲度与测试闸门占槽状态：
 * - 零子进程 `os.cpus()` 双点短采样（默认 1500ms）计算真实 `cpuIdlePercent`；
 * - 结合 `os.loadavg()` 归一化 1m/5m load 及 `inspectHostTestResourceGateActivity()`。
 */
export async function sampleHostSystemIdleSnapshot(
	options?: SampleHostSystemIdleSnapshotOptions,
): Promise<HostSystemIdleSnapshot> {
	const sampleDurationMs = Math.max(0, Math.round(options?.sampleDurationMs ?? 1500));
	const readLoadAvg = options?.deps?.readLoadAvg ?? (() => loadavg() as [number, number, number]);
	const readCpuTimes = options?.deps?.readCpuTimes ?? (() => cpus());
	const sleep = options?.deps?.sleep ?? defaultSleep;
	const inspectHostTestGate = options?.deps?.inspectHostTestGate ?? inspectHostTestResourceGateActivity;

	const firstSample = readCpuTimes();
	const cpuCount = Math.max(1, firstSample.length);
	const firstTotals = sumCpuTickTotals(firstSample);

	await sleep(sampleDurationMs);

	const secondSample = readCpuTimes();
	const secondTotals = sumCpuTickTotals(secondSample);
	const deltaIdle = Math.max(0, secondTotals.idle - firstTotals.idle);
	const deltaTotal = secondTotals.total - firstTotals.total;
	const cpuIdlePercent = deltaTotal > 0 ? Math.min(100, Math.max(0, roundTo((deltaIdle / deltaTotal) * 100, 1))) : 0;

	const [rawLoad1m, rawLoad5m, rawLoad15m] = readLoadAvg();
	const load1m = Number.isFinite(rawLoad1m) ? roundTo(Math.max(0, rawLoad1m), 3) : 0;
	const load5m = Number.isFinite(rawLoad5m) ? roundTo(Math.max(0, rawLoad5m), 3) : 0;
	const load15m = Number.isFinite(rawLoad15m) ? roundTo(Math.max(0, rawLoad15m), 3) : 0;
	const testGate = inspectHostTestGate(options?.env);

	return {
		cpuCount,
		load1m,
		load5m,
		load15m,
		normalizedLoad1m: roundTo(load1m / cpuCount, 3),
		normalizedLoad5m: roundTo(load5m / cpuCount, 3),
		cpuIdlePercent,
		cpuSampleDurationMs: sampleDurationMs,
		testGate,
	};
}

function defaultRunGit(args: readonly string[], cwd: string): GitCommandRunResult {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

interface ParsedNumstatEntry {
	filePath: string;
	addedLines: number;
	deletedLines: number;
}

/**
 * 解析 `git diff --no-renames --numstat -z` 输出：
 * 每条记录格式为 `<added>\t<deleted>\t<path>\0`，二进制文件为 `-\t-\t<path>\0`。
 * 若遇到未禁用 rename 时的 `<added>\t<deleted>\t\0<old>\0<new>\0` 格式也兼容提取两条路径。
 */
export function parseGitDiffNumstatZ(stdout: string): ParsedNumstatEntry[] {
	if (!stdout) return [];
	const tokens = stdout.split("\0");
	const entries: ParsedNumstatEntry[] = [];

	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (!token) continue;
		const firstTab = token.indexOf("\t");
		if (firstTab < 0) continue;
		const secondTab = token.indexOf("\t", firstTab + 1);
		if (secondTab < 0) continue;

		const rawAdded = token.slice(0, firstTab).trim();
		const rawDeleted = token.slice(firstTab + 1, secondTab).trim();
		const addedLines = rawAdded === "-" ? 0 : Math.max(0, Number.parseInt(rawAdded, 10) || 0);
		const deletedLines = rawDeleted === "-" ? 0 : Math.max(0, Number.parseInt(rawDeleted, 10) || 0);
		const inlinePath = token.slice(secondTab + 1);

		if (inlinePath.length > 0) {
			entries.push({
				filePath: normalizeRepoRelativePath(inlinePath),
				addedLines,
				deletedLines,
			});
			continue;
		}

		// 兼容 rename 形式：`<added>\t<deleted>\t\0<oldPath>\0<newPath>\0`
		const oldPath = tokens[index + 1];
		const newPath = tokens[index + 2];
		index += 2;
		if (newPath) {
			entries.push({
				filePath: normalizeRepoRelativePath(newPath),
				addedLines,
				deletedLines,
			});
		}
		if (oldPath && oldPath !== newPath) {
			entries.push({
				filePath: normalizeRepoRelativePath(oldPath),
				addedLines: 0,
				deletedLines: 0,
			});
		}
	}

	return entries;
}

/**
 * 度量距上次发车（优先当前平台绿灯水位，缺失时回退 latestRun）的提交与代码新增量。
 */
export function measureDeltaSinceLastTrain(options: MeasureDeltaSinceLastTrainOptions): DeltaSinceLastTrainMeasurement {
	const nowMs = options.nowMs ?? Date.now();
	const runGit = options.deps?.runGit ?? defaultRunGit;
	const idlePolicy = resolveIdleDispatchPolicy(options.idlePolicy ?? options.policy?.idleDispatchPolicy);
	const environmentChangedSinceWatermark = Boolean(options.environmentChangedSinceWatermark);
	const recoveryFromFailedLatestRun = Boolean(options.recoveryFromFailedLatestRun);

	let baselineCommitSha: string | null = null;
	let baselineSource: TrainDeltaBaselineSource = "none";
	let isColdStart = false;

	if (options.watermark?.lastGreenCommitSha) {
		baselineCommitSha = options.watermark.lastGreenCommitSha;
		baselineSource = "platform_green_watermark";
		isColdStart = false;
	} else if (options.latestRun?.targetCommitSha) {
		baselineCommitSha = options.latestRun.targetCommitSha;
		baselineSource = "latest_run_fallback";
		isColdStart = true;
	} else {
		baselineCommitSha = null;
		baselineSource = "none";
		isColdStart = true;
	}

	let ageSinceLastGreenHours: number | null = null;
	if (options.watermark?.verifiedAtIso) {
		const verifiedAtMs = Date.parse(options.watermark.verifiedAtIso);
		if (Number.isFinite(verifiedAtMs)) {
			ageSinceLastGreenHours = roundTo(Math.max(0, (nowMs - verifiedAtMs) / 3_600_000), 2);
		}
	}

	if (!baselineCommitSha) {
		return {
			targetCommitSha: options.targetCommitSha,
			baselineCommitSha: null,
			baselineSource,
			isColdStart,
			ancestryIntact: false,
			environmentChangedSinceWatermark,
			recoveryFromFailedLatestRun,
			firstParentCommitCount: 0,
			changedFileCount: 0,
			codeChangedFileCount: 0,
			totalChangedLines: 0,
			codeChangedLines: 0,
			touchesElevatedRiskPath: false,
			elevatedRiskMatchedFiles: [],
			docsOnly: false,
			ageSinceLastGreenHours,
		};
	}

	if (baselineCommitSha === options.targetCommitSha) {
		return {
			targetCommitSha: options.targetCommitSha,
			baselineCommitSha,
			baselineSource,
			isColdStart,
			ancestryIntact: true,
			environmentChangedSinceWatermark,
			recoveryFromFailedLatestRun,
			firstParentCommitCount: 0,
			changedFileCount: 0,
			codeChangedFileCount: 0,
			totalChangedLines: 0,
			codeChangedLines: 0,
			touchesElevatedRiskPath: false,
			elevatedRiskMatchedFiles: [],
			docsOnly: false,
			ageSinceLastGreenHours,
		};
	}

	const ancestorCheck = runGit(
		["merge-base", "--is-ancestor", baselineCommitSha, options.targetCommitSha],
		options.repositoryPath,
	);
	if (ancestorCheck.status !== 0) {
		return {
			targetCommitSha: options.targetCommitSha,
			baselineCommitSha,
			baselineSource,
			isColdStart,
			ancestryIntact: false,
			environmentChangedSinceWatermark,
			recoveryFromFailedLatestRun,
			firstParentCommitCount: 0,
			changedFileCount: 0,
			codeChangedFileCount: 0,
			totalChangedLines: 0,
			codeChangedLines: 0,
			touchesElevatedRiskPath: false,
			elevatedRiskMatchedFiles: [],
			docsOnly: false,
			ageSinceLastGreenHours,
		};
	}

	const range = `${baselineCommitSha}..${options.targetCommitSha}`;
	const countResult = runGit(["rev-list", "--first-parent", "--count", range], options.repositoryPath);
	const parsedCount = Number.parseInt(countResult.stdout.trim(), 10);
	if (countResult.status !== 0 || !Number.isFinite(parsedCount) || parsedCount < 0) {
		return {
			targetCommitSha: options.targetCommitSha,
			baselineCommitSha,
			baselineSource,
			isColdStart,
			ancestryIntact: false,
			environmentChangedSinceWatermark,
			recoveryFromFailedLatestRun,
			firstParentCommitCount: 0,
			changedFileCount: 0,
			codeChangedFileCount: 0,
			totalChangedLines: 0,
			codeChangedLines: 0,
			touchesElevatedRiskPath: false,
			elevatedRiskMatchedFiles: [],
			docsOnly: false,
			ageSinceLastGreenHours,
		};
	}

	const diffResult = runGit(["diff", "--no-renames", "--numstat", "-z", range], options.repositoryPath);
	if (diffResult.status !== 0) {
		return {
			targetCommitSha: options.targetCommitSha,
			baselineCommitSha,
			baselineSource,
			isColdStart,
			ancestryIntact: false,
			environmentChangedSinceWatermark,
			recoveryFromFailedLatestRun,
			firstParentCommitCount: parsedCount,
			changedFileCount: 0,
			codeChangedFileCount: 0,
			totalChangedLines: 0,
			codeChangedLines: 0,
			touchesElevatedRiskPath: false,
			elevatedRiskMatchedFiles: [],
			docsOnly: false,
			ageSinceLastGreenHours,
		};
	}

	const numstatEntries = parseGitDiffNumstatZ(diffResult.stdout);
	const elevatedRiskGlobs = [
		...(options.policy?.highBlastRadiusPathGlobs ?? []),
		...(options.policy?.contractFastGatePathGlobs ?? []),
		...(options.policy?.platformSpecificPathGlobs ?? []),
	];
	const nonCodePathGlobs = idlePolicy.nonCodePathGlobs;

	const uniqueFiles = new Map<string, { addedLines: number; deletedLines: number }>();
	for (const entry of numstatEntries) {
		if (!entry.filePath) continue;
		const existing = uniqueFiles.get(entry.filePath);
		if (existing) {
			existing.addedLines += entry.addedLines;
			existing.deletedLines += entry.deletedLines;
		} else {
			uniqueFiles.set(entry.filePath, {
				addedLines: entry.addedLines,
				deletedLines: entry.deletedLines,
			});
		}
	}

	let codeChangedFileCount = 0;
	let totalChangedLines = 0;
	let codeChangedLines = 0;
	const elevatedRiskMatchedFiles: string[] = [];

	for (const [filePath, counts] of uniqueFiles.entries()) {
		const lineDelta = counts.addedLines + counts.deletedLines;
		totalChangedLines += lineDelta;
		const isElevatedRisk = elevatedRiskGlobs.some((glob) => globMatchesRelativePath(glob, filePath));
		if (isElevatedRisk && elevatedRiskMatchedFiles.length < MAX_ELEVATED_RISK_FILES_REPORTED) {
			elevatedRiskMatchedFiles.push(filePath);
		}
		const isNonCode = !isElevatedRisk && nonCodePathGlobs.some((glob) => globMatchesRelativePath(glob, filePath));
		if (!isNonCode) {
			codeChangedFileCount += 1;
			codeChangedLines += lineDelta;
		}
	}

	const changedFileCount = uniqueFiles.size;
	const touchesElevatedRiskPath = elevatedRiskMatchedFiles.length > 0;
	const docsOnly = changedFileCount > 0 && codeChangedFileCount === 0 && !touchesElevatedRiskPath;

	return {
		targetCommitSha: options.targetCommitSha,
		baselineCommitSha,
		baselineSource,
		isColdStart,
		ancestryIntact: true,
		environmentChangedSinceWatermark,
		recoveryFromFailedLatestRun,
		firstParentCommitCount: parsedCount,
		changedFileCount,
		codeChangedFileCount,
		totalChangedLines,
		codeChangedLines,
		touchesElevatedRiskPath,
		elevatedRiskMatchedFiles,
		docsOnly,
		ageSinceLastGreenHours,
	};
}

interface DeltaQualificationDecision {
	sufficient: boolean;
	urgentBacklogQualified: boolean;
	reason: MainlineTrainDeltaEvaluationReason;
	deferReason: MainlineTrainDispatchDeferReason | null;
}

function classifyDeltaQualification(
	delta: DeltaSinceLastTrainMeasurement,
	idlePolicy: IdleDispatchPolicy,
	maxStaleTrainAgeHours: number,
	hasPendingCoverageDebt = false,
): DeltaQualificationDecision {
	// 忙时代码积压保底始终要求存在真实代码或高风险改动（纯文档改动即便在 skipDocsOnlyDelta=false 下也不得触发忙时保底）
	const hasCodeBacklogChange = delta.codeChangedFileCount > 0 || delta.touchesElevatedRiskPath;
	const hasNormalEligibleChange = idlePolicy.skipDocsOnlyDelta
		? hasCodeBacklogChange
		: delta.changedFileCount > 0 || delta.touchesElevatedRiskPath;
	const meetsUrgentCommitThreshold = delta.firstParentCommitCount >= idlePolicy.urgentBacklogMinCommits;
	const meetsStaleAgeThreshold =
		delta.ageSinceLastGreenHours !== null && delta.ageSinceLastGreenHours >= maxStaleTrainAgeHours;

	if (delta.isColdStart) {
		return {
			sufficient: true,
			urgentBacklogQualified: hasCodeBacklogChange && meetsUrgentCommitThreshold,
			reason: "cold_start",
			deferReason: null,
		};
	}

	if (!delta.ancestryIntact) {
		// 祖先断裂无法可靠确认存在真实代码积压：豁免微增量（闲时保守放行），但绝不触发忙时保底抢跑
		return {
			sufficient: true,
			urgentBacklogQualified: false,
			reason: "ancestry_broken",
			deferReason: null,
		};
	}

	if (delta.environmentChangedSinceWatermark) {
		// 环境或 Web 收据漂移豁免微增量／纯文档抑制；仅在同时具备真实代码积压时才允许忙时保底
		return {
			sufficient: true,
			urgentBacklogQualified: hasCodeBacklogChange && (meetsUrgentCommitThreshold || meetsStaleAgeThreshold),
			reason: "environment_or_receipt_drift",
			deferReason: null,
		};
	}

	if (delta.recoveryFromFailedLatestRun) {
		// 主线回退至历史绿灯、显式 --force-rerun-failed 或红灯恢复修复：豁免零/微增量，同时保留真实代码积压的忙时保底资格
		return {
			sufficient: true,
			urgentBacklogQualified: hasCodeBacklogChange && (meetsUrgentCommitThreshold || meetsStaleAgeThreshold),
			reason: "recovery_from_failed_latest_run",
			deferReason: null,
		};
	}

	if (delta.baselineCommitSha === delta.targetCommitSha) {
		return {
			sufficient: false,
			urgentBacklogQualified: false,
			reason: "no_new_commits",
			deferReason: "no_new_commits",
		};
	}

	if (delta.touchesElevatedRiskPath) {
		return {
			sufficient: true,
			urgentBacklogQualified: meetsUrgentCommitThreshold || meetsStaleAgeThreshold,
			reason: "elevated_risk_path",
			deferReason: null,
		};
	}

	if (hasPendingCoverageDebt) {
		// 存在 Git 第一父链待验提交债务时豁免 docs_only / minimal_delta 吞噬，保证每一批延迟交回最终都会被列车消费
		return {
			sufficient: true,
			urgentBacklogQualified: hasCodeBacklogChange && (meetsUrgentCommitThreshold || meetsStaleAgeThreshold),
			reason: "pending_coverage_debt",
			deferReason: null,
		};
	}

	if (idlePolicy.skipDocsOnlyDelta && delta.docsOnly) {
		return {
			sufficient: false,
			urgentBacklogQualified: false,
			reason: "docs_only_delta",
			deferReason: "docs_only_delta",
		};
	}

	if (!hasNormalEligibleChange) {
		return {
			sufficient: false,
			urgentBacklogQualified: false,
			reason: "minimal_delta",
			deferReason: "minimal_delta",
		};
	}

	if (meetsUrgentCommitThreshold) {
		return {
			sufficient: true,
			urgentBacklogQualified: hasCodeBacklogChange,
			reason: hasCodeBacklogChange ? "urgent_backlog_commits" : "sufficient_delta",
			deferReason: null,
		};
	}

	if (meetsStaleAgeThreshold) {
		return {
			sufficient: true,
			urgentBacklogQualified: hasCodeBacklogChange,
			reason: hasCodeBacklogChange ? "stale_green_watermark" : "sufficient_delta",
			deferReason: null,
		};
	}

	const effectiveFiles = idlePolicy.skipDocsOnlyDelta ? delta.codeChangedFileCount : delta.changedFileCount;
	const effectiveLines = idlePolicy.skipDocsOnlyDelta ? delta.codeChangedLines : delta.totalChangedLines;
	const belowAllNormalThresholds =
		delta.firstParentCommitCount < idlePolicy.minFirstParentCommitsForNormalDispatch &&
		effectiveFiles < idlePolicy.minCodeChangedFilesForNormalDispatch &&
		effectiveLines < idlePolicy.minCodeChangedLinesForNormalDispatch;

	if (belowAllNormalThresholds) {
		return {
			sufficient: false,
			urgentBacklogQualified: false,
			reason: "minimal_delta",
			deferReason: "minimal_delta",
		};
	}

	return {
		sufficient: true,
		urgentBacklogQualified: false,
		reason: "sufficient_delta",
		deferReason: null,
	};
}

/**
 * 三元准入综合判定：
 * 1. 先评估距上次发车新增量（微增量／纯文档直接短路，避免白等 1.5s CPU 采样）；
 * 2. 再只读统计全项目活跃代理会话（索引／快照损坏 fail-closed）；
 * 3. 最后采样宿主负载、原生 CPU 空闲率与宿主机测试闸门占槽，判定 `idle_opportunistic` / `backlog_override` 或具体延后原因。
 */
export async function evaluateMainlineTrainDispatchEligibility(
	options: EvaluateMainlineTrainDispatchEligibilityOptions,
): Promise<MainlineTrainDispatchEligibilityResult> {
	const appliedPolicy = resolveIdleDispatchPolicy(options.idlePolicy ?? options.policy?.idleDispatchPolicy);
	const appliedRedRecoveryPolicy = resolveRedRecoveryPolicy(
		options.redRecoveryPolicy ?? options.policy?.redRecoveryPolicy,
	);
	const maxStaleTrainAgeHours = options.policy?.maxStaleTrainAgeHours ?? 24;
	const hasPendingCoverageDebt = Boolean(options.hasPendingCoverageDebt);
	const observeRunningTasks = options.deps?.observeRunningTasks ?? observeLocalKanbanRunningTasks;
	const sampleHostIdle = options.deps?.sampleHostIdle ?? sampleHostSystemIdleSnapshot;
	const measureDelta = options.deps?.measureDelta ?? measureDeltaSinceLastTrain;

	const runMeasureDelta = (): DeltaSinceLastTrainMeasurement =>
		measureDelta({
			repositoryPath: options.repositoryPath,
			targetCommitSha: options.targetCommitSha,
			watermark: options.watermark,
			latestRun: options.latestRun,
			policy: options.policy,
			idlePolicy: appliedPolicy,
			environmentChangedSinceWatermark: options.environmentChangedSinceWatermark,
			recoveryFromFailedLatestRun: options.recoveryFromFailedLatestRun,
			nowMs: options.nowMs,
		});

	const runObserveRunningTasks = (): Promise<LocalKanbanRunningTasksObservation> =>
		observeRunningTasks({
			runtimeHome: options.runtimeHome,
			env: options.env,
		});

	const runSampleHostIdle = (): Promise<HostSystemIdleSnapshot> =>
		sampleHostIdle({
			sampleDurationMs: appliedPolicy.cpuSampleDurationMs,
			env: options.env,
		});

	if (options.ignoreIdleGate || !appliedPolicy.enabled) {
		if (!options.includeTelemetryWhenBypassed) {
			return {
				eligible: true,
				mode: "manual_bypass",
				deferReason: null,
				triggerDeferOutcome: null,
				deltaEvaluationReason: null,
				urgentBacklogQualified: false,
				blockingReasons: [],
				delta: null,
				runningTasks: null,
				hostIdle: null,
				appliedPolicy,
				maxStaleTrainAgeHours,
			};
		}
		const delta = runMeasureDelta();
		const deltaQualification = classifyDeltaQualification(
			delta,
			appliedPolicy,
			maxStaleTrainAgeHours,
			hasPendingCoverageDebt,
		);
		const runningTasks = await runObserveRunningTasks();
		const hostIdle = await runSampleHostIdle();
		return {
			eligible: true,
			mode: "manual_bypass",
			deferReason: null,
			triggerDeferOutcome: null,
			deltaEvaluationReason: deltaQualification.reason,
			urgentBacklogQualified: deltaQualification.urgentBacklogQualified,
			blockingReasons: [],
			delta,
			runningTasks,
			hostIdle,
			appliedPolicy,
			maxStaleTrainAgeHours,
		};
	}

	const delta = runMeasureDelta();
	const deltaQualification = classifyDeltaQualification(
		delta,
		appliedPolicy,
		maxStaleTrainAgeHours,
		hasPendingCoverageDebt,
	);

	if (!deltaQualification.sufficient) {
		const runningTasks = options.sampleHostEvenIfDeltaDeferred ? await runObserveRunningTasks() : null;
		const hostIdle = options.sampleHostEvenIfDeltaDeferred ? await runSampleHostIdle() : null;
		const deferReason = deltaQualification.deferReason ?? "minimal_delta";
		return {
			eligible: false,
			mode: null,
			deferReason,
			triggerDeferOutcome: "deferred_minimal_delta",
			deltaEvaluationReason: deltaQualification.reason,
			urgentBacklogQualified: false,
			blockingReasons: [deferReason],
			delta,
			runningTasks,
			hostIdle,
			appliedPolicy,
			maxStaleTrainAgeHours,
		};
	}

	const runningTasks = await runObserveRunningTasks();
	if (runningTasks.status === "unavailable") {
		const hostIdle = options.sampleHostEvenIfDeltaDeferred ? await runSampleHostIdle() : null;
		return {
			eligible: false,
			mode: null,
			deferReason: "running_tasks_unavailable",
			triggerDeferOutcome: "deferred_running_tasks_unavailable",
			deltaEvaluationReason: deltaQualification.reason,
			urgentBacklogQualified: deltaQualification.urgentBacklogQualified,
			blockingReasons: ["running_tasks_unavailable"],
			delta,
			runningTasks,
			hostIdle,
			appliedPolicy,
			maxStaleTrainAgeHours,
		};
	}

	const hostIdle = await runSampleHostIdle();
	const testGateUnreadable = hostIdle.testGate.unreadablePools.length > 0;
	// 恢复列车在宿主闸门可读时允许直接入队使用 train_recovery 优先级插队接下一槽（不可读池仍 fail-closed）；
	// c04e3 的活跃任务数与宿主负载/CPU 门槛仍完整保留，不静默放宽。
	const allowRecoveryQueueIntoBusyGate = Boolean(options.allowQueueWhenTestGateBusyForRecovery) && !testGateUnreadable;
	const effectiveGateBusyForIdle =
		appliedPolicy.requireHostTestGateIdle && hostIdle.testGate.busy && !allowRecoveryQueueIntoBusyGate;
	const effectiveGateBusyForOverride = hostIdle.testGate.busy && !allowRecoveryQueueIntoBusyGate;
	const tooManyRunningTasks = runningTasks.runningTaskCount > appliedPolicy.maxRunningTasks;
	const loadTooHigh =
		hostIdle.normalizedLoad1m > appliedPolicy.maxNormalizedLoad1m ||
		hostIdle.normalizedLoad5m > appliedPolicy.maxNormalizedLoad5m;
	const cpuNotIdleEnough = hostIdle.cpuIdlePercent < appliedPolicy.minCpuIdlePercent;

	if (!effectiveGateBusyForIdle && !tooManyRunningTasks && !loadTooHigh && !cpuNotIdleEnough) {
		return {
			eligible: true,
			mode: "idle_opportunistic",
			deferReason: null,
			triggerDeferOutcome: null,
			deltaEvaluationReason: deltaQualification.reason,
			urgentBacklogQualified: deltaQualification.urgentBacklogQualified,
			blockingReasons: [],
			delta,
			runningTasks,
			hostIdle,
			appliedPolicy,
			maxStaleTrainAgeHours,
		};
	}

	// 忙时代码积压保底始终要求宿主机测试闸门真实空闲（恢复列车在闸门可读时允许以 train_recovery 入队接下一槽）
	if (
		deltaQualification.urgentBacklogQualified &&
		!effectiveGateBusyForOverride &&
		hostIdle.normalizedLoad1m <= appliedPolicy.urgentBacklogMaxNormalizedLoad1m
	) {
		return {
			eligible: true,
			mode: "backlog_override",
			deferReason: null,
			triggerDeferOutcome: null,
			deltaEvaluationReason: deltaQualification.reason,
			urgentBacklogQualified: true,
			blockingReasons: [],
			delta,
			runningTasks,
			hostIdle,
			appliedPolicy,
			maxStaleTrainAgeHours,
		};
	}

	// 显式独立的 c04e3 忙时恢复例外开关（默认关闭）：仅当配置明确启用、命中高可信修复、闸门可读且 load1m 在线内时放行
	if (
		appliedRedRecoveryPolicy.allowBusyRecoveryOverride &&
		options.strongFixLandedForRecoveryOverride &&
		!effectiveGateBusyForOverride &&
		hostIdle.normalizedLoad1m <= appliedRedRecoveryPolicy.busyRecoveryMaxNormalizedLoad1m
	) {
		return {
			eligible: true,
			mode: "recovery_override",
			deferReason: null,
			triggerDeferOutcome: null,
			deltaEvaluationReason: deltaQualification.reason,
			urgentBacklogQualified: deltaQualification.urgentBacklogQualified,
			blockingReasons: [],
			delta,
			runningTasks,
			hostIdle,
			appliedPolicy,
			maxStaleTrainAgeHours,
		};
	}

	const blockingReasons: MainlineTrainDispatchDeferReason[] = [];
	if (effectiveGateBusyForIdle || (deltaQualification.urgentBacklogQualified && effectiveGateBusyForOverride)) {
		blockingReasons.push("host_test_gate_busy");
	}
	if (tooManyRunningTasks) blockingReasons.push("too_many_running_tasks");
	if (loadTooHigh) blockingReasons.push("host_load_too_high");
	if (cpuNotIdleEnough) blockingReasons.push("cpu_not_idle_enough");

	const primaryDeferReason: MainlineTrainDispatchDeferReason = blockingReasons[0] ?? "host_load_too_high";

	return {
		eligible: false,
		mode: null,
		deferReason: primaryDeferReason,
		triggerDeferOutcome: "deferred_host_busy",
		deltaEvaluationReason: deltaQualification.reason,
		urgentBacklogQualified: deltaQualification.urgentBacklogQualified,
		blockingReasons,
		delta,
		runningTasks,
		hostIdle,
		appliedPolicy,
		maxStaleTrainAgeHours,
	};
}
