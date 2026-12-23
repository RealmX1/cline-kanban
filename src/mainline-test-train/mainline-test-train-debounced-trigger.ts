import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { z } from "zod";
import { publicMainRef } from "../cross-device-sync/public-first";
import { readVerifiedRemoteTrainGreen } from "../cross-device-sync/train-integration";
import type { MissingFullTestSuiteHostTool } from "../validation-cache/full-test-suite-host-tool-preflight";
import {
	computeValidationRuntimeEnvironment,
	resolveGitCommonDirectory,
	sharedValidationReceiptSchema,
} from "../validation-cache/shared-validation-receipt-store";
import { acquireSqliteKernelLock } from "../validation-cache/sqlite-kernel-lock";
import { tryRunGit, writeJsonAtomically } from "../validation-cache/validation-cache-io";
import {
	type AlertRemediationDispatchPolicy,
	type AlertRemediationDispatchPolicyInput,
	alertRemediationDispatchPolicySchema,
	FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY,
	type IdleDispatchPolicyInput,
	type MainlineTestTrainPolicyFile,
	readAlertRemediationDispatchPolicyFromRepo,
	readMainlineTestTrainPolicyFromRepo,
} from "./base-branch-sync-validation-planner";
import { isDedicatedTrain, refreshAfterTrain } from "./dedicated-train";
import { effectiveTrainWatermark, matchesRemoteWebEvidence } from "./effective-train-watermark";
import type { KanbanCliCommandRunner, KanbanCliResolutionResult } from "./kanban-cli-invocation";
import {
	type MonitorAiTriageAndAttributionReport,
	monitorAiTriageAndAttributionReportSchema,
	type TaskOwnershipExecutionContext,
} from "./mainline-failure-triage-and-attribution";
import {
	type EvaluateMainlineTrainDispatchEligibilityOptions,
	evaluateMainlineTrainDispatchEligibility,
	type MainlineTrainDispatchEligibilityResult,
} from "./mainline-test-train-dispatch-gate";
import {
	AWAITS_FIRST_TRIAGE_REASON,
	collectPendingFirstParentCoverage,
	computeReverifySnapshotKey,
	concludeReverifyBudgetAttempt,
	deriveMainlineHealthAssessment,
	evaluateStrongFixSignalSinceFailedRun,
	type MainlineHealthAssessment,
	markReverifyBudgetStarted,
	type PendingFirstParentCoverage,
	type RedRecoveryPolicyInput,
	readReverifyBudgetStoreDetailed,
	readTriageReportForRunStrict,
	releaseReverifyBudgetReservation,
	reserveReverifyBudgetAttempt,
	resolveRedRecoveryPolicy,
	type StrongFixSignalEvidence,
} from "./mainline-test-train-health-and-reverify";
import {
	inspectLaunchdRuntimeMetadata,
	type LaunchdRuntimeMetadata,
	type MainlineTrainRunTelemetrySidecar,
	readMainlineTrainRunTelemetrySidecar,
} from "./mainline-test-train-telemetry-sidecar";
import {
	type MainlineTrainRunRecord,
	type PlatformGreenWatermark,
	readMainlineTrainRunRecord,
	readPlatformMainlineTrainStateDetailed,
	readPlatformMainlineTrainWatermark,
	resolveMainlineTestTrainRepoStateDirectory,
} from "./mainline-test-train-watermark-store";
import {
	DEFERRED_CLAIM_STATE_UNKNOWN_DELIVERY_STATUS,
	DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS,
	type DispatchMainlineTrainAlertRemediationInput,
	dispatchMainlineTrainAlertRemediation,
	isAlertRemediationDispatchTerminal,
	MAX_PENDING_DELIVERY_RECHECK_ATTEMPTS,
	type MainlineTrainAlertRemediationDispatch,
	mainlineTrainAlertRemediationDispatchSchema,
	PENDING_MESSAGE_DELIVERY_STATUS,
	shouldAttemptAlertRemediationDispatch,
} from "./mainline-train-alert-remediation-dispatcher";
import {
	type AutoTriageSummary,
	createReadOnlyLocalTaskContextResolver,
	type RunMainlineTestTrainWithAutoTriageOutput,
	resolveCanonicalKanbanWorkspace,
	runMainlineTestTrainWithAutoTriage,
} from "./run-mainline-test-train-with-auto-triage";
import {
	inspectTrainSupervisor,
	mayUseSecondCoordinator,
	observeTrainOutcome,
	pendingBatchSince,
	readDispatchHistory,
	recordDispatchStart,
	trainRetry,
} from "./train-supervision";
import { resolveCanonicalMainRepositoryRoot } from "./train-workspace";

export const MAINLINE_TRAIN_LAUNCHD_LABEL = "com.realmx1.cline-kanban-mainline-test-train";

export const DEFAULT_DEBOUNCE_SECONDS = 90;
export const DEFAULT_MAX_DEBOUNCE_SECONDS = 300;
const DEFAULT_FOLLOWUP_DEBOUNCE_SECONDS = 30;
const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_ALREADY_RUNNING_BACKOFF_MS = 20_000;
const DEFAULT_MAX_ALREADY_RUNNING_WAIT_MS = 1_800_000;
const DEFAULT_MAX_CONSECUTIVE_RUNS = 3;
const STATE_LOCK_RETRY_ATTEMPTS = 100;
const STATE_LOCK_RETRY_DELAY_MS = 25;

export const debouncedTriggerStateSchema = z.strictObject({
	schemaVersion: z.literal(1),
	baseRef: z.string().min(1),
	requestGeneration: z.number().int().nonnegative(),
	lastConsumedGeneration: z.number().int().nonnegative(),
	observedBaseSha: z.string().min(1),
	firstRequestedAtMs: z.number().int().nonnegative(),
	lastRequestedAtMs: z.number().int().nonnegative(),
	debounceUntilMs: z.number().int().nonnegative(),
	triggerReason: z.string().min(1),
	requestedByPid: z.number().int().positive(),
	forceRerunRequested: z.boolean().optional(),
	ignoreIdleGateRequested: z.boolean().optional(),
});
export type DebouncedTriggerState = z.infer<typeof debouncedTriggerStateSchema>;

export const triggerCoordinatorOwnerSchema = z.strictObject({
	pid: z.number().int().positive(),
	startedAtIso: z.string().min(1),
	baseRef: z.string().min(1),
});
export type TriggerCoordinatorOwner = z.infer<typeof triggerCoordinatorOwnerSchema>;

export const mainlineTrainAlertRecordSchema = z.strictObject({
	schemaVersion: z.literal(1),
	status: z.enum(["open", "resolved"]),
	baseRef: z.string().min(1),
	platformKey: z.string().min(1),
	runId: z.string().min(1),
	targetCommitSha: z.string().min(1),
	targetTreeOid: z.string().min(1).optional(),
	environmentKeySha256: z.string().min(1).optional(),
	webEnvironmentKeySha256: z.string().min(1).nullable().optional(),
	failingTestFiles: z.array(z.string()),
	triageReportPath: z.string().nullable(),
	remediationAction: z.string().nullable(),
	remediationReason: z.string().nullable(),
	remediationDispatch: mainlineTrainAlertRemediationDispatchSchema.optional(),
	failedRunConcludedAtIso: z.string().min(1).optional(),
	updatedAtIso: z.string().min(1),
	resolvedByRunId: z.string().nullable(),
});
export type MainlineTrainAlertRecord = z.infer<typeof mainlineTrainAlertRecordSchema>;

export interface BaseRefCommitSnapshot {
	commitSha: string;
	treeOid: string;
}

export interface DebouncedTriggerLockHandle {
	acquired: true;
	release: () => Promise<void>;
}

export type DebouncedTriggerLockAcquisition = DebouncedTriggerLockHandle | { acquired: false };

export interface DebouncedTriggerRuntimeEnvironment {
	platformKey: string;
	environmentKeySha256: string;
	webEnvironmentKeySha256?: string | null;
}

export interface DebouncedTrainTriggerOptions {
	dedicated?: boolean;
	repositoryPath: string;
	baseRef: string;
	debounceSeconds?: number;
	maxDebounceSeconds?: number;
	followupDebounceSeconds?: number;
	pollIntervalMs?: number;
	alreadyRunningBackoffMs?: number;
	maxAlreadyRunningWaitMs?: number;
	maxConsecutiveRuns?: number;
	forceRerunFailed?: boolean;
	ignoreIdleGate?: boolean;
	reason?: string;
	workspaceId?: string | null;
	dryRun?: boolean;
	/** 只为 baseRef 当前提交上已记录的失败补建告警并派修，绝不启动新列车。 */
	dispatchRecordedFailureOnly?: boolean;
	/** 与 `dispatchRecordedFailureOnly` 同用：baseRef 已不在该提交时直接返回，不替其他提交的失败派修。 */
	expectedBaseSha?: string;
	alertRemediationDispatchPolicy?: AlertRemediationDispatchPolicyInput;
	idleDispatchPolicy?: IdleDispatchPolicyInput;
	redRecoveryPolicy?: RedRecoveryPolicyInput;
	stateRootDirectory?: string;
	receiptStoreRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	deps?: {
		now?: () => number;
		sleep?: (ms: number) => Promise<void>;
		readBaseSnapshot?: () => BaseRefCommitSnapshot | null;
		refreshAfterTrain?: typeof refreshAfterTrain;
		readRuntimeEnvironment?: () => DebouncedTriggerRuntimeEnvironment;
		readWatermark?: (platformKey: string) => Promise<PlatformGreenWatermark | null>;
		readLatestRun?: (platformKey: string) => Promise<MainlineTrainRunRecord | null>;
		readRunTelemetry?: (runId: string) => Promise<MainlineTrainRunTelemetrySidecar | null>;
		readTriageReport?: (runRecord: MainlineTrainRunRecord) => Promise<MonitorAiTriageAndAttributionReport | null>;
		evaluateStrongFixSignal?: (input: {
			failedRun: MainlineTrainRunRecord;
			targetCommitSha: string;
			currentRootEnvironmentKeySha256: string;
			latestRunTelemetry: MainlineTrainRunTelemetrySidecar | null;
			currentLaunchdRuntime: LaunchdRuntimeMetadata;
		}) => StrongFixSignalEvidence;
		collectPendingCoverage?: (input: {
			lastGreenCommitSha: string | null;
			targetCommitSha: string | null;
		}) => PendingFirstParentCoverage;
		verifyWebReceiptEnvironmentMatches?: (
			watermark: PlatformGreenWatermark,
			expectedWebEnvKeySha256: string,
		) => boolean;
		acquireCoordinatorLock?: (lockDatabasePath: string) => Promise<DebouncedTriggerLockAcquisition>;
		acquireAlertDispatchLock?: (lockDatabasePath: string) => Promise<DebouncedTriggerLockAcquisition>;
		readAlertRemediationPolicy?: () => AlertRemediationDispatchPolicy;
		readPolicy?: () => MainlineTestTrainPolicyFile | null;
		evaluateDispatchEligibility?: (
			options: EvaluateMainlineTrainDispatchEligibilityOptions,
		) => Promise<MainlineTrainDispatchEligibilityResult>;
		resolveLocalTaskContext?: (taskId: string) => Promise<TaskOwnershipExecutionContext | null>;
		writeAlertRecord?: (alertFilePath: string, record: MainlineTrainAlertRecord) => Promise<void>;
		dispatchAlertRemediation?: (
			input: DispatchMainlineTrainAlertRemediationInput,
		) => Promise<MainlineTrainAlertRemediationDispatch>;
		cliCommandRunner?: KanbanCliCommandRunner;
		resolveKanbanCli?: () => KanbanCliResolutionResult;
		executeTrain?: (input: {
			targetCommitRef: string;
			automatic: boolean;
			ordinaryIntervalMinutes?: number;
			repositoryPath: string;
			baseRef: string;
			workspaceId?: string | null;
			resourcePriority?: "normal" | "train_recovery";
			retryTarget?: string;
			onLockAcquiredTargetResolved?: (context: {
				runId: string;
				targetCommitSha: string;
				targetTreeOid: string;
				rootEnvironmentKeySha256: string;
				webEnvironmentKeySha256: string;
			}) => Promise<{ proceed?: boolean } | undefined> | { proceed?: boolean } | undefined;
			stateRootDirectory?: string;
			receiptStoreRootDirectory?: string;
			env?: NodeJS.ProcessEnv;
		}) => Promise<RunMainlineTestTrainWithAutoTriageOutput>;
	};
}

export interface DebouncedTrainTriggerResult {
	requestImmediateFollowup?: boolean;
	refreshWarning?: string;
	evaluatedAtIso: string;
	outcome:
		| "already_green"
		| "already_failed_recorded"
		| "dry_run_would_schedule"
		| "deferred_minimal_delta"
		| "deferred_host_busy"
		| "deferred_running_tasks_unavailable"
		| "coalesced_into_active_coordinator"
		| "completed_passed"
		| "completed_already_green"
		| "completed_failed"
		| "interrupted"
		| "retry_backoff"
		| "deferred_pending_followup"
		| "already_running_wait_exhausted"
		| "environment_blocked"
		| "no_dispatchable_failure"
		| "base_ref_unresolvable";
	baseRef: string;
	platformKey: string;
	observedBaseSha: string | null;
	runsExecuted: number;
	lastRunId: string | null;
	alertPath: string | null;
	triage: AutoTriageSummary | null;
	remediationDispatch?: MainlineTrainAlertRemediationDispatch | null;
	dispatchEligibility?: MainlineTrainDispatchEligibilityResult | null;
	mainlineHealth?: MainlineHealthAssessment | null;
	missingHostTools?: MissingFullTestSuiteHostTool[];
	coordinationDeferred?: string;
	nextRetryAtMs?: number;
	stateFilePath: string;
}

function isDeferredDispatchOutcome(outcome: DebouncedTrainTriggerResult["outcome"]): boolean {
	return (
		outcome === "deferred_minimal_delta" ||
		outcome === "deferred_host_busy" ||
		outcome === "deferred_running_tasks_unavailable"
	);
}

export { resolveCanonicalMainRepositoryRoot } from "./train-workspace";

export function computeSafeBaseRefHash(baseRef: string): string {
	const safe = baseRef.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 32);
	const digest = createHash("sha256").update(baseRef, "utf8").digest("hex").slice(0, 12);
	return `${safe}-${digest}`;
}

export function resolveDebouncedTriggerPaths(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): {
	repoStateDir: string;
	baseRefHash: string;
	lockDatabasePath: string;
	stateLockDatabasePath: string;
	alertStateLockDatabasePath: string;
	alertDispatchLockDatabasePath: string;
	ownerSidecarPath: string;
	stateFilePath: string;
	alertFilePath: string;
} {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({
		gitCommonDirectory: options.gitCommonDirectory,
		stateRootDirectory: options.stateRootDirectory,
		env: options.env,
	});
	const baseRefHash = computeSafeBaseRefHash(options.baseRef);
	const safePlatform = options.platformKey.replace(/[^a-zA-Z0-9._-]/gu, "_");
	return {
		repoStateDir,
		baseRefHash,
		lockDatabasePath: join(repoStateDir, `trigger-coordinator-${baseRefHash}.lock.sqlite`),
		stateLockDatabasePath: join(repoStateDir, `trigger-state-${baseRefHash}.lock.sqlite`),
		alertStateLockDatabasePath: join(repoStateDir, `alert-state-${baseRefHash}-${safePlatform}.lock.sqlite`),
		alertDispatchLockDatabasePath: join(repoStateDir, `alert-dispatch-${baseRefHash}-${safePlatform}.lock.sqlite`),
		ownerSidecarPath: join(repoStateDir, `trigger-coordinator-${baseRefHash}.owner.json`),
		stateFilePath: join(repoStateDir, `trigger-state-${baseRefHash}.json`),
		alertFilePath: join(repoStateDir, `latest-alert-${baseRefHash}-${safePlatform}.json`),
	};
}

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

function decodeBasicXmlEntities(raw: string): string {
	return raw
		.replaceAll("&lt;", "<")
		.replaceAll("&gt;", ">")
		.replaceAll("&quot;", '"')
		.replaceAll("&apos;", "'")
		.replaceAll("&amp;", "&");
}

/**
 * 纯函数校验 launchd plist XML 是否指向目标主仓库根、防抖触发脚本与目标 baseRef。
 */
export function doesLaunchdPlistMatchTarget(
	plistXml: string,
	options: { expectedMainRepositoryRoot?: string; expectedBaseRef?: string },
): boolean {
	if (options.expectedMainRepositoryRoot !== undefined) {
		const workingDirMatch = /<key>WorkingDirectory<\/key>\s*<string>([\s\S]*?)<\/string>/u.exec(plistXml);
		if (!workingDirMatch?.[1]) return false;
		const actualWorkingDir = resolve(decodeBasicXmlEntities(workingDirMatch[1].trim()));
		if (actualWorkingDir !== resolve(options.expectedMainRepositoryRoot)) {
			return false;
		}
	}

	const programArgsMatch = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(plistXml);
	if (!programArgsMatch?.[1]) return false;

	const programArgs: string[] = [];
	const stringTagRegex = /<string>([\s\S]*?)<\/string>/gu;
	for (const match of programArgsMatch[1].matchAll(stringTagRegex)) {
		if (match[1] !== undefined) {
			programArgs.push(decodeBasicXmlEntities(match[1]));
		}
	}

	const hasTriggerScript = programArgs.some(
		(arg, index) =>
			basename(arg) === "trigger-mainline-test-train-debounced.ts" ||
			(basename(arg) === "launch-mainline-test-train.mjs" && programArgs[index + 1] === "trigger"),
	);
	if (!hasTriggerScript) return false;

	if (options.expectedBaseRef !== undefined) {
		let matchedBaseRef = false;
		for (let i = 0; i < programArgs.length; i++) {
			const arg = programArgs[i];
			if (arg === "--base-ref" && programArgs[i + 1] === options.expectedBaseRef) {
				matchedBaseRef = true;
				break;
			}
			if (arg === `--base-ref=${options.expectedBaseRef}`) {
				matchedBaseRef = true;
				break;
			}
		}
		if (!matchedBaseRef) return false;
	}

	return true;
}

export interface LaunchdMainlineTrainAgentLoadedOptions {
	label?: string;
	expectedMainRepositoryRoot?: string;
	expectedBaseRef?: string;
	userHome?: string;
	plistPath?: string;
}

/**
 * 只读检查是否已加载 macOS launchd 基线列车代理；提供目标仓库或 baseRef 时同步校验 plist 内容匹配。
 */
export function isLaunchdMainlineTrainAgentLoaded(options?: string | LaunchdMainlineTrainAgentLoadedOptions): boolean {
	if (process.platform !== "darwin") return false;
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	if (uid === null) return false;
	const normalized: LaunchdMainlineTrainAgentLoadedOptions =
		typeof options === "string" ? { label: options } : (options ?? {});
	const label = normalized.label ?? MAINLINE_TRAIN_LAUNCHD_LABEL;
	try {
		const res = spawnSync("launchctl", ["print", `gui/${uid}/${label}`], {
			encoding: "utf8",
			timeout: 3_000,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (res.status !== 0) return false;
	} catch {
		return false;
	}

	if (normalized.expectedMainRepositoryRoot !== undefined || normalized.expectedBaseRef !== undefined) {
		const homeDir = normalized.userHome?.trim() || process.env.HOME?.trim() || homedir();
		const resolvedPlistPath =
			normalized.plistPath ?? join(resolve(homeDir), "Library", "LaunchAgents", `${label}.plist`);
		try {
			const xml = readFileSync(resolvedPlistPath, "utf8");
			return doesLaunchdPlistMatchTarget(xml, {
				expectedMainRepositoryRoot: normalized.expectedMainRepositoryRoot,
				expectedBaseRef: normalized.expectedBaseRef,
			});
		} catch {
			return false;
		}
	}

	return true;
}

/** 经已登记的 LaunchAgent 交接，避免部署子进程的环境、停止信号或任务身份泄漏到下一趟。 */
export function wakeTrainAgent(repositoryPath: string, baseRef: string): boolean {
	if (
		!isLaunchdMainlineTrainAgentLoaded({
			expectedMainRepositoryRoot: repositoryPath,
			expectedBaseRef: baseRef === "refs/heads/main" ? "main" : baseRef,
		})
	)
		return false;
	return (
		spawnSync("launchctl", ["kickstart", `gui/${process.getuid?.()}/${MAINLINE_TRAIN_LAUNCHD_LABEL}`], {
			timeout: 3000,
			stdio: "ignore",
		}).status === 0
	);
}

/**
 * 只读检查当前平台列车锁或防抖协调器是否有存活的 owner 进程（不抢锁、不写盘）。
 */
export function hasLiveMainlineTrainOrCoordinatorOwner(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): boolean {
	const paths = resolveDebouncedTriggerPaths(options);
	const ownerFor = (key: string) => {
		const safePlatformHash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12);
		const safePlatformPrefix = key.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 48);
		return join(paths.repoStateDir, "locks", `${safePlatformPrefix}-${safePlatformHash}.owner.json`);
	};

	for (const candidatePath of [
		ownerFor(options.platformKey),
		ownerFor(`${options.platformKey}-overlap`),
		paths.ownerSidecarPath,
		`${paths.ownerSidecarPath}.overlap`,
	]) {
		if (!existsSync(candidatePath)) continue;
		try {
			const parsed = JSON.parse(readFileSync(candidatePath, "utf8")) as { pid?: unknown };
			if (
				typeof parsed.pid === "number" &&
				Number.isInteger(parsed.pid) &&
				parsed.pid > 0 &&
				isProcessAlive(parsed.pid)
			) {
				return true;
			}
		} catch {
			// 忽略损坏侧车
		}
	}
	return false;
}

function readBaseRefCommitSnapshotDefault(
	repositoryPath: string,
	baseRef: string,
	env: NodeJS.ProcessEnv | undefined,
	publicRef: string | null,
): BaseRefCommitSnapshot | null {
	const commitSha = publicRef
		? tryRunGit(repositoryPath, ["rev-parse", "--verify", `${publicRef}^{commit}`], env)
		: (tryRunGit(repositoryPath, ["rev-parse", "--verify", `refs/heads/${baseRef}^{commit}`], env) ??
			tryRunGit(repositoryPath, ["rev-parse", "--verify", `${baseRef}^{commit}`], env));
	if (!commitSha) return null;
	const treeOid = tryRunGit(repositoryPath, ["rev-parse", "--verify", `${commitSha}^{tree}`], env);
	if (!treeOid) return null;
	return { commitSha, treeOid };
}

export async function readTriggerState(stateFilePath: string): Promise<DebouncedTriggerState | null> {
	if (!existsSync(stateFilePath)) return null;
	try {
		const parsed = debouncedTriggerStateSchema.safeParse(JSON.parse(await readFile(stateFilePath, "utf8")));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * 在独立短生命周期 SQLite 内核互斥锁保护下执行 trigger-state 的原子 Read-Modify-Write，
 * 彻底消除外部并发触发与活跃协调器写回之间的 requestGeneration 丢失竞态。
 */
async function mutateTriggerStateAtomically(
	stateLockDatabasePath: string,
	stateFilePath: string,
	updater: (current: DebouncedTriggerState | null) => DebouncedTriggerState | null,
): Promise<DebouncedTriggerState | null> {
	let acquiredLock: { acquired: true; release: () => Promise<void> } | null = null;
	for (let attempt = 0; attempt < STATE_LOCK_RETRY_ATTEMPTS; attempt++) {
		const res = await acquireSqliteKernelLock(stateLockDatabasePath);
		if (res.acquired) {
			acquiredLock = res;
			break;
		}
		await new Promise<void>((r) => setTimeout(r, STATE_LOCK_RETRY_DELAY_MS));
	}
	if (!acquiredLock) {
		throw new Error(`无法在限定时间内获取 trigger-state 互斥锁：${stateLockDatabasePath}`);
	}

	try {
		const current = await readTriggerState(stateFilePath);
		const next = updater(current);
		if (next) {
			await writeJsonAtomically(stateFilePath, debouncedTriggerStateSchema.parse(next));
		}
		return next;
	} finally {
		await acquiredLock.release();
	}
}

export async function readMainlineTrainAlertRecord(alertFilePath: string): Promise<MainlineTrainAlertRecord | null> {
	if (!existsSync(alertFilePath)) return null;
	try {
		const parsed = mainlineTrainAlertRecordSchema.safeParse(JSON.parse(await readFile(alertFilePath, "utf8")));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * 在独立短生命周期 SQLite 内核互斥锁保护下执行 latest-alert 的原子 Read-Modify-Write，
 * 确保新失败落盘、绿灯解警、train:run 补建告警与派单回执写回之间零 TOCTOU 并发覆写窗口。
 */
async function mutateAlertRecordAtomically(
	alertStateLockDatabasePath: string,
	alertFilePath: string,
	updater: (current: MainlineTrainAlertRecord | null) => MainlineTrainAlertRecord | null,
	writeAlertRecord: (filePath: string, record: MainlineTrainAlertRecord) => Promise<void> = writeJsonAtomically,
): Promise<{ updated: boolean; record: MainlineTrainAlertRecord | null }> {
	let acquiredLock: { acquired: true; release: () => Promise<void> } | null = null;
	for (let attempt = 0; attempt < STATE_LOCK_RETRY_ATTEMPTS; attempt++) {
		const res = await acquireSqliteKernelLock(alertStateLockDatabasePath);
		if (res.acquired) {
			acquiredLock = res;
			break;
		}
		await new Promise<void>((r) => setTimeout(r, STATE_LOCK_RETRY_DELAY_MS));
	}
	if (!acquiredLock) {
		throw new Error(`无法在限定时间内获取 latest-alert 互斥锁：${alertStateLockDatabasePath}`);
	}

	try {
		const current = await readMainlineTrainAlertRecord(alertFilePath);
		const next = updater(current);
		if (next) {
			const validated = mainlineTrainAlertRecordSchema.parse(next);
			await writeAlertRecord(alertFilePath, validated);
			return { updated: true, record: validated };
		}
		return { updated: false, record: current };
	} finally {
		await acquiredLock.release().catch(() => {});
	}
}

function doesOpenAlertMatchSnapshot(options: {
	alert: MainlineTrainAlertRecord | null;
	snapshot: BaseRefCommitSnapshot;
	environmentKeySha256: string;
	webEnvironmentKeySha256: string | null | undefined;
}): boolean {
	const { alert, snapshot, environmentKeySha256, webEnvironmentKeySha256 } = options;
	return Boolean(
		alert &&
			alert.status === "open" &&
			alert.targetCommitSha === snapshot.commitSha &&
			(!alert.targetTreeOid || alert.targetTreeOid === snapshot.treeOid) &&
			(!alert.environmentKeySha256 || alert.environmentKeySha256 === environmentKeySha256) &&
			(!alert.webEnvironmentKeySha256 ||
				!webEnvironmentKeySha256 ||
				alert.webEnvironmentKeySha256 === webEnvironmentKeySha256),
	);
}

function normalizeSortedUniqueTestFiles(files: readonly string[]): string[] {
	return [...new Set(files.map((item) => item.trim()).filter(Boolean))].sort();
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function doesAlertFailureSignatureMatchRun(options: {
	alert: MainlineTrainAlertRecord;
	failedRun: MainlineTrainRunRecord;
	failedRunRemediationAction?: string | null;
}): boolean {
	const alertFiles = normalizeSortedUniqueTestFiles(options.alert.failingTestFiles);
	const runFiles = normalizeSortedUniqueTestFiles(options.failedRun.failingTestFiles);
	if (!areStringArraysEqual(alertFiles, runFiles)) {
		return false;
	}
	// 当新失败运行已有明确归因动作，而旧告警无归因（null，例如首次 --no-triage）或归因动作不同时，视为新归因不沿用旧终态
	if (options.failedRunRemediationAction && options.alert.remediationAction !== options.failedRunRemediationAction) {
		return false;
	}
	return true;
}

async function readValidatedTriageSummaryForRun(runRecord: MainlineTrainRunRecord): Promise<{
	remediationAction: string | null;
	remediationReason: string | null;
}> {
	if (!runRecord.triageReportPath || !existsSync(runRecord.triageReportPath)) {
		return { remediationAction: null, remediationReason: null };
	}
	try {
		const parsed = monitorAiTriageAndAttributionReportSchema.safeParse(
			JSON.parse(await readFile(runRecord.triageReportPath, "utf8")),
		);
		if (
			parsed.success &&
			parsed.data.runId === runRecord.runId &&
			parsed.data.targetCommitSha === runRecord.targetCommitSha
		) {
			return {
				remediationAction: parsed.data.remediationAction,
				remediationReason: parsed.data.remediationReason,
			};
		}
	} catch {
		// 忽略损坏或不可读的归因报告，交由后续调度器按 fail-closed 处理
	}
	return { remediationAction: null, remediationReason: null };
}

export function defaultVerifyWebReceiptEnvironmentMatches(
	watermark: PlatformGreenWatermark,
	expectedWebEnvKeySha256: string,
): boolean {
	if (matchesRemoteWebEvidence(watermark, expectedWebEnvKeySha256)) return true;
	const webReceiptPath = watermark.receiptPaths["web:test"];
	if (!webReceiptPath || !existsSync(webReceiptPath)) return false;
	try {
		const parsed = sharedValidationReceiptSchema.safeParse(JSON.parse(readFileSync(webReceiptPath, "utf8")));
		if (!parsed.success) return false;
		return (
			parsed.data.status === "passed" && parsed.data.environment.environmentKeySha256 === expectedWebEnvKeySha256
		);
	} catch {
		return false;
	}
}

export function isWatermarkAlreadyGreenForSnapshot(options: {
	watermark: PlatformGreenWatermark | null;
	snapshot: BaseRefCommitSnapshot;
	environmentKeySha256: string;
	webEnvironmentKeySha256: string | null | undefined;
	verifyWebReceipt: (watermark: PlatformGreenWatermark, expectedWebEnvKeySha256: string) => boolean;
}): boolean {
	const { watermark, snapshot, environmentKeySha256, webEnvironmentKeySha256, verifyWebReceipt } = options;
	if (!watermark) return false;
	if (
		watermark.lastGreenCommitSha !== snapshot.commitSha ||
		watermark.lastGreenTreeOid !== snapshot.treeOid ||
		watermark.environmentKeySha256 !== environmentKeySha256
	) {
		return false;
	}
	if (webEnvironmentKeySha256 && !verifyWebReceipt(watermark, webEnvironmentKeySha256)) {
		return false;
	}
	return true;
}

export function isSnapshotAlreadyRecordedFailed(options: {
	snapshot: BaseRefCommitSnapshot;
	environmentKeySha256: string;
	webEnvironmentKeySha256: string | null | undefined;
	alert: MainlineTrainAlertRecord | null;
	latestRun: MainlineTrainRunRecord | null;
	reverifyBudgetExhaustedForTree?: boolean;
}): { matched: boolean; runId: string | null } {
	const { snapshot, environmentKeySha256, webEnvironmentKeySha256, alert, latestRun, reverifyBudgetExhaustedForTree } =
		options;
	// 同一提交或同树且复验预算已耗尽（防空提交/同树 merge 绕过预算）时视为已记录失败
	if (
		latestRun &&
		latestRun.status === "failed" &&
		(latestRun.targetCommitSha === snapshot.commitSha || Boolean(reverifyBudgetExhaustedForTree)) &&
		latestRun.targetTreeOid === snapshot.treeOid &&
		latestRun.environmentKeySha256 === environmentKeySha256
	) {
		const sameRunAlertHasDifferentWebEnv =
			alert !== null &&
			alert.runId === latestRun.runId &&
			Boolean(alert.webEnvironmentKeySha256) &&
			Boolean(webEnvironmentKeySha256) &&
			alert.webEnvironmentKeySha256 !== webEnvironmentKeySha256;
		if (!sameRunAlertHasDifferentWebEnv) {
			return { matched: true, runId: latestRun.runId };
		}
	}

	const latestRunPassedForSnapshot =
		latestRun !== null &&
		(latestRun.status === "passed" || latestRun.status === "already_green") &&
		latestRun.targetCommitSha === snapshot.commitSha &&
		latestRun.targetTreeOid === snapshot.treeOid;

	if (
		!latestRunPassedForSnapshot &&
		alert &&
		alert.status === "open" &&
		(alert.targetCommitSha === snapshot.commitSha ||
			(Boolean(reverifyBudgetExhaustedForTree) &&
				Boolean(alert.targetTreeOid) &&
				alert.targetTreeOid === snapshot.treeOid)) &&
		(!alert.targetTreeOid || alert.targetTreeOid === snapshot.treeOid) &&
		(!alert.environmentKeySha256 || alert.environmentKeySha256 === environmentKeySha256) &&
		(!alert.webEnvironmentKeySha256 ||
			!webEnvironmentKeySha256 ||
			alert.webEnvironmentKeySha256 === webEnvironmentKeySha256)
	) {
		return { matched: true, runId: alert.runId };
	}
	return { matched: false, runId: null };
}

async function persistPendingFollowupGeneration(options: {
	stateLockDatabasePath: string;
	stateFilePath: string;
	observedBaseSha: string;
	now: () => number;
	followupDebounceMs: number;
}): Promise<void> {
	await mutateTriggerStateAtomically(options.stateLockDatabasePath, options.stateFilePath, (current) => {
		if (!current || current.lastConsumedGeneration < current.requestGeneration) return null;
		const stamp = options.now();
		return {
			...current,
			requestGeneration: current.requestGeneration + 1,
			observedBaseSha: options.observedBaseSha,
			firstRequestedAtMs: stamp,
			lastRequestedAtMs: stamp,
			debounceUntilMs: stamp + options.followupDebounceMs,
		};
	});
}

async function advanceConsumedGenerationAfterVerifiedNoop(options: {
	stateLockDatabasePath: string;
	stateFilePath: string;
	targetGeneration: number;
	verifiedCommitSha: string;
	clearForceRerun: boolean;
}): Promise<void> {
	await mutateTriggerStateAtomically(options.stateLockDatabasePath, options.stateFilePath, (current) => {
		if (!current) return null;
		const matchesVerifiedRequest =
			current.requestGeneration === options.targetGeneration ||
			current.observedBaseSha === options.verifiedCommitSha;
		if (!matchesVerifiedRequest) return null;
		const nextConsumed =
			current.lastConsumedGeneration < options.targetGeneration
				? Math.min(current.requestGeneration, options.targetGeneration)
				: current.lastConsumedGeneration;
		const nextForceRerunRequested =
			options.clearForceRerun && current.requestGeneration <= options.targetGeneration
				? false
				: current.forceRerunRequested;
		const nextIgnoreIdleGateRequested =
			current.requestGeneration <= options.targetGeneration ? false : current.ignoreIdleGateRequested;
		if (
			nextConsumed === current.lastConsumedGeneration &&
			nextForceRerunRequested === current.forceRerunRequested &&
			nextIgnoreIdleGateRequested === current.ignoreIdleGateRequested
		) {
			return null;
		}
		return {
			...current,
			lastConsumedGeneration: nextConsumed,
			...(nextForceRerunRequested !== undefined ? { forceRerunRequested: nextForceRerunRequested } : {}),
			...(nextIgnoreIdleGateRequested !== undefined ? { ignoreIdleGateRequested: nextIgnoreIdleGateRequested } : {}),
		};
	});
}

/**
 * 单飞防抖基线测试列车协调器：
 * 1) 入口 <50ms 核验已绿（含 root+web 依赖环境）与同提交已失败短路（彻底阻止红灯期 launchd 无限全量重跑风暴）；
 * 2) 通过独立短生命周期 SQLite 锁原子更新 trigger-state，彻底消除并发触发与协调器写回之间的丢代次竞态；
 * 3) 防抖合并窗口 90s / 封顶 300s；already_running 有界退避（默认 30m）且等待耗尽绝不误标已消费；
 * 4) 释锁后双重复检 trigger-state 与 baseRef，彻底消除关闭窗口 TOCTOU 丢触发。
 */
export async function runDebouncedMainlineTestTrainTrigger(
	options: DebouncedTrainTriggerOptions,
): Promise<DebouncedTrainTriggerResult> {
	const env = options.env ?? process.env;
	const rawRepoRoot = resolve(options.repositoryPath);
	const gitCommonDirectory = resolveGitCommonDirectory(rawRepoRoot, env);
	const canonicalRepoRoot = resolveCanonicalMainRepositoryRoot(rawRepoRoot, gitCommonDirectory);
	const now = options.deps?.now ?? (() => Date.now());
	const sleep = options.deps?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

	const readCurrentRuntimeEnv = (): DebouncedTriggerRuntimeEnvironment => {
		if (options.deps?.readRuntimeEnvironment) {
			return options.deps.readRuntimeEnvironment();
		}
		const rootComputed = computeValidationRuntimeEnvironment(canonicalRepoRoot, { dependencyScope: "root" });
		const hasWebUi = existsSync(join(canonicalRepoRoot, "web-ui", "package.json"));
		const webComputed = hasWebUi
			? computeValidationRuntimeEnvironment(canonicalRepoRoot, { dependencyScope: "web" })
			: null;
		return {
			platformKey: rootComputed.platformKey,
			environmentKeySha256: rootComputed.environmentKeySha256,
			webEnvironmentKeySha256: webComputed?.environmentKeySha256 ?? null,
		};
	};
	const initialRuntimeEnv = readCurrentRuntimeEnv();
	const supervision = {
		gitCommonDirectory,
		baseRef: options.baseRef,
		platformKey: initialRuntimeEnv.platformKey,
		stateRootDirectory: options.stateRootDirectory,
		env,
	};
	const snapshotKey = (snapshot: BaseRefCommitSnapshot, runtime: DebouncedTriggerRuntimeEnvironment) =>
		computeReverifySnapshotKey({
			...supervision,
			targetTreeOid: snapshot.treeOid,
			rootEnvironmentKeySha256: runtime.environmentKeySha256,
			webEnvironmentKeySha256: runtime.webEnvironmentKeySha256 ?? null,
		});
	const monitor = !options.dryRun && !options.dispatchRecordedFailureOnly;
	const observedAt = now();
	if (monitor) await inspectTrainSupervisor(supervision);

	const verifyWebReceipt =
		options.deps?.verifyWebReceiptEnvironmentMatches ?? defaultVerifyWebReceiptEnvironmentMatches;

	const paths = resolveDebouncedTriggerPaths({
		gitCommonDirectory,
		baseRef: options.baseRef,
		platformKey: initialRuntimeEnv.platformKey,
		stateRootDirectory: options.stateRootDirectory,
		env,
	});

	const writeAlertRecord = options.deps?.writeAlertRecord ?? writeJsonAtomically;
	const resolveStaleOpenAlertIfNeeded = async (
		alert: MainlineTrainAlertRecord | null,
		resolvedByRunId: string,
		greenVerificationContext?: { commitSha: string; verifiedAtIso: string },
	): Promise<boolean> => {
		if (options.dryRun || !alert || alert.status !== "open") return false;
		const expectedAlertRunId = alert.runId;
		const expectedAlertCommitSha = alert.targetCommitSha;
		const mutated = await mutateAlertRecordAtomically(
			paths.alertStateLockDatabasePath,
			paths.alertFilePath,
			(current) => {
				// 精确核对获得短锁时盘上仍是原先观察到的那条告警，且实时 baseRef 未切到告警所属的新红提交
				// （不依赖可能存在漂移的跨进程时钟，直接以实时 baseRef 快照判断防无锁三读竞态）
				if (
					!current ||
					current.status !== "open" ||
					current.runId !== expectedAlertRunId ||
					current.targetCommitSha !== expectedAlertCommitSha
				) {
					return null;
				}
				if (greenVerificationContext && current.targetCommitSha !== greenVerificationContext.commitSha) {
					const liveSnap = readBaseSnapshot();
					if (liveSnap && liveSnap.commitSha === current.targetCommitSha) {
						return null;
					}
				}
				return {
					...current,
					status: "resolved",
					updatedAtIso: new Date(now()).toISOString(),
					resolvedByRunId,
				} satisfies MainlineTrainAlertRecord;
			},
			writeAlertRecord,
		);
		return mutated.updated;
	};

	const snapshotRef = options.deps?.readBaseSnapshot ? null : await publicMainRef(canonicalRepoRoot, options.baseRef);
	const readBaseSnapshot =
		options.deps?.readBaseSnapshot ??
		(() => readBaseRefCommitSnapshotDefault(canonicalRepoRoot, options.baseRef, env, snapshotRef));
	const readPlatformStateStrict = async (
		platformKey: string,
		targetCommitSha: string,
	): Promise<{
		watermark: PlatformGreenWatermark | null;
		latestRun: MainlineTrainRunRecord | null;
		corruptedReason: string | null;
	}> => {
		if (options.deps?.readWatermark || options.deps?.readLatestRun) {
			const [watermark, latestRun] = await Promise.all([readWatermark(platformKey), readLatestRun(platformKey)]);
			return { watermark, latestRun, corruptedReason: null };
		}
		const detailed = await readPlatformMainlineTrainStateDetailed({
			gitCommonDirectory,
			baseRef: options.baseRef,
			platformKey,
			stateRootDirectory: options.stateRootDirectory,
			env,
		});
		const watermark = detailed.slot.kind === "valid" ? detailed.slot.value.watermark : null;
		const latestRun = detailed.latestRun?.kind === "valid" ? detailed.latestRun.value : null;
		return {
			watermark:
				detailed.corruptedReason ||
				options.dispatchRecordedFailureOnly ||
				(await readMainlineTrainAlertRecord(paths.alertFilePath))?.status === "open"
					? watermark
					: await effectiveTrainWatermark({
							repositoryPath: canonicalRepoRoot,
							baseRef: options.baseRef,
							platformKey,
							targetCommitSha,
							watermark,
							latestRun,
							env,
							cachedOnly: options.dryRun,
						}),
			latestRun,
			corruptedReason: detailed.corruptedReason,
		};
	};
	const readWatermark =
		options.deps?.readWatermark ??
		(async (platformKey: string) => {
			const slot = await readPlatformMainlineTrainWatermark({
				gitCommonDirectory,
				baseRef: options.baseRef,
				platformKey,
				stateRootDirectory: options.stateRootDirectory,
				env,
			});
			return slot?.watermark ?? null;
		});
	const readLatestRun =
		options.deps?.readLatestRun ??
		(async (platformKey: string) => {
			const slot = await readPlatformMainlineTrainWatermark({
				gitCommonDirectory,
				baseRef: options.baseRef,
				platformKey,
				stateRootDirectory: options.stateRootDirectory,
				env,
			});
			if (!slot?.latestRunId) return null;
			return readMainlineTrainRunRecord({
				gitCommonDirectory,
				runId: slot.latestRunId,
				stateRootDirectory: options.stateRootDirectory,
				env,
			});
		});
	const readRunTelemetry =
		options.deps?.readRunTelemetry ??
		((runId: string) =>
			readMainlineTrainRunTelemetrySidecar({
				gitCommonDirectory,
				runId,
				stateRootDirectory: options.stateRootDirectory,
				env,
			}));
	const readTriageReport =
		options.deps?.readTriageReport ??
		((runRecord: MainlineTrainRunRecord) => readTriageReportForRunStrict(runRecord));
	const acquireCoordinatorLock =
		options.deps?.acquireCoordinatorLock ?? ((lockDatabasePath: string) => acquireSqliteKernelLock(lockDatabasePath));
	const acquireAlertDispatchLock =
		options.deps?.acquireAlertDispatchLock ??
		((lockDatabasePath: string) => acquireSqliteKernelLock(lockDatabasePath));
	const readAlertRemediationPolicy = (): AlertRemediationDispatchPolicy => {
		if (options.deps?.readAlertRemediationPolicy) {
			return options.deps.readAlertRemediationPolicy();
		}
		if (options.alertRemediationDispatchPolicy) {
			const parsed = alertRemediationDispatchPolicySchema.safeParse(options.alertRemediationDispatchPolicy);
			return parsed.success ? parsed.data : { ...FAIL_CLOSED_ALERT_REMEDIATION_DISPATCH_POLICY };
		}
		return readAlertRemediationDispatchPolicyFromRepo(canonicalRepoRoot);
	};
	const dispatchAlertRemediation =
		options.deps?.dispatchAlertRemediation ??
		((dispatchInput: DispatchMainlineTrainAlertRemediationInput) =>
			dispatchMainlineTrainAlertRemediation(dispatchInput));

	let cachedReadOnlyTaskContextResolverPromise: Promise<
		(taskId: string) => Promise<TaskOwnershipExecutionContext | null>
	> | null = null;
	// 只要实际走外部真实 CLI（哪怕自定义了 resolveKanbanCli）就默认启用只读资格预检；
	// 仅当调用方注入 mock cliCommandRunner 且未提供 resolveLocalTaskContext 时才跳过，避免单测触碰宿主机 ~/.cline/kanban/
	const usesRealCliInProduction = !options.deps?.cliCommandRunner;
	const resolveLocalTaskContextForDispatch:
		| ((taskId: string) => Promise<TaskOwnershipExecutionContext | null>)
		| undefined =
		options.deps?.resolveLocalTaskContext ??
		(usesRealCliInProduction
			? async (taskId: string): Promise<TaskOwnershipExecutionContext | null> => {
					if (!cachedReadOnlyTaskContextResolverPromise) {
						cachedReadOnlyTaskContextResolverPromise = resolveCanonicalKanbanWorkspace(
							canonicalRepoRoot,
							gitCommonDirectory,
							options.workspaceId ?? null,
						).then((resolution) => createReadOnlyLocalTaskContextResolver(resolution));
					}
					const resolver = await cachedReadOnlyTaskContextResolverPromise;
					return resolver(taskId);
				}
			: undefined);

	const attemptOpenAlertRemediationDispatchIfEligible = async (params: {
		expectedRunId: string | null;
		observedAlert: MainlineTrainAlertRecord | null;
		latestFailedRun?: MainlineTrainRunRecord | null;
		snapshot?: BaseRefCommitSnapshot | null;
		runtimeEnv?: DebouncedTriggerRuntimeEnvironment | null;
		isFreshFailureRecord: boolean;
	}): Promise<{ dispatch: MainlineTrainAlertRemediationDispatch | null; alertPath: string | null }> => {
		const latestRunMatchesSnapshot = Boolean(
			params.latestFailedRun &&
				params.latestFailedRun.status === "failed" &&
				params.snapshot &&
				params.runtimeEnv &&
				params.latestFailedRun.targetCommitSha === params.snapshot.commitSha &&
				params.latestFailedRun.targetTreeOid === params.snapshot.treeOid &&
				params.latestFailedRun.environmentKeySha256 === params.runtimeEnv.environmentKeySha256,
		);
		const observedSnapshotMatches = Boolean(
			params.observedAlert &&
				params.snapshot &&
				params.runtimeEnv &&
				doesOpenAlertMatchSnapshot({
					alert: params.observedAlert,
					snapshot: params.snapshot,
					environmentKeySha256: params.runtimeEnv.environmentKeySha256,
					webEnvironmentKeySha256: params.runtimeEnv.webEnvironmentKeySha256,
				}),
		);

		// 若同提交再次运行产生不同 runId，或同一 runId 早期落盘了无归因占位告警（remediationAction=null）但现已产出真实归因报告，
		// 检查故障签名与归因动作是否变化，防止旧终态 escalated 吞掉新故障或延迟到达的真实归因结论。
		let latestRunTriageSummaryForSameSnapshot: {
			remediationAction: string | null;
			remediationReason: string | null;
		} | null = null;
		let sameSnapshotDifferentFailure = false;
		if (
			observedSnapshotMatches &&
			params.observedAlert &&
			latestRunMatchesSnapshot &&
			params.latestFailedRun &&
			(params.latestFailedRun.runId !== params.observedAlert.runId ||
				(params.observedAlert.remediationAction === null && Boolean(params.latestFailedRun.triageReportPath)))
		) {
			const filesMatch = doesAlertFailureSignatureMatchRun({
				alert: params.observedAlert,
				failedRun: params.latestFailedRun,
			});
			if (!filesMatch) {
				sameSnapshotDifferentFailure = true;
			} else if (
				params.latestFailedRun.triageReportPath &&
				params.latestFailedRun.triageReportPath !== params.observedAlert.triageReportPath
			) {
				latestRunTriageSummaryForSameSnapshot = await readValidatedTriageSummaryForRun(params.latestFailedRun);
				if (
					!doesAlertFailureSignatureMatchRun({
						alert: params.observedAlert,
						failedRun: params.latestFailedRun,
						failedRunRemediationAction: latestRunTriageSummaryForSameSnapshot.remediationAction,
					})
				) {
					sameSnapshotDifferentFailure = true;
				}
			}
		}

		const observedMatchesDirectly = Boolean(
			params.observedAlert &&
				params.observedAlert.status === "open" &&
				!sameSnapshotDifferentFailure &&
				(observedSnapshotMatches || !params.expectedRunId || params.observedAlert.runId === params.expectedRunId),
		);
		const matchingObservedAlert = observedMatchesDirectly ? params.observedAlert : null;
		const currentDispatch = matchingObservedAlert?.remediationDispatch ?? null;
		const existingAlertPath = matchingObservedAlert ? paths.alertFilePath : null;

		if (options.dryRun) {
			return { dispatch: currentDispatch, alertPath: existingAlertPath };
		}
		// 若运行器刚提前发布失败事实但锁内归因仍在进行中（triageStatus=pending 且尚无归因报告），
		// 并发巡检绝不提前补建无归因告警并写入不可重试终态 escalated，避免归因完成后永久阻断自动回派。
		if (!params.isFreshFailureRecord && params.latestFailedRun && !params.latestFailedRun.triageReportPath) {
			const latestTelemetry = await readRunTelemetry(params.latestFailedRun.runId);
			if (latestTelemetry?.triageStatus === "pending") {
				return { dispatch: null, alertPath: existingAlertPath };
			}
		}

		// 若尚无匹配本故障的 open 告警（含手动 train:run 首次跑红或同提交出现不同新故障），可从 latestFailedRun 补建/更新告警
		const canBackfillAlertFromLatestRun = Boolean(!matchingObservedAlert && latestRunMatchesSnapshot);

		if (!matchingObservedAlert && !canBackfillAlertFromLatestRun) {
			return { dispatch: currentDispatch, alertPath: existingAlertPath };
		}

		// 告警已处于终态时，零锁零额外 IO <50ms 快速短路
		if (matchingObservedAlert && isAlertRemediationDispatchTerminal(currentDispatch)) {
			return { dispatch: currentDispatch, alertPath: paths.alertFilePath };
		}

		const policy = readAlertRemediationPolicy();
		const isPolicyEffectiveSkip = !policy.enabled || (!currentDispatch && policy.maxRetryAttempts === 0);
		const isFreshOrBackfill = params.isFreshFailureRecord || canBackfillAlertFromLatestRun;
		if (isPolicyEffectiveSkip) {
			if (!isFreshOrBackfill) {
				return { dispatch: currentDispatch, alertPath: existingAlertPath };
			}
		} else if (!isFreshOrBackfill && matchingObservedAlert) {
			const decision = shouldAttemptAlertRemediationDispatch(currentDispatch, policy, now());
			if (!decision.shouldDispatch) {
				return { dispatch: currentDispatch, alertPath: paths.alertFilePath };
			}
		}

		let alertLock: DebouncedTriggerLockAcquisition;
		try {
			alertLock = await acquireAlertDispatchLock(paths.alertDispatchLockDatabasePath);
		} catch {
			return { dispatch: currentDispatch, alertPath: existingAlertPath };
		}
		if (!alertLock.acquired) {
			const latestWhileBusy = await readMainlineTrainAlertRecord(paths.alertFilePath);
			return {
				dispatch: latestWhileBusy?.remediationDispatch ?? currentDispatch,
				alertPath: latestWhileBusy ? paths.alertFilePath : existingAlertPath,
			};
		}

		try {
			let latestOnDisk = await readMainlineTrainAlertRecord(paths.alertFilePath);
			let diskMatchesTarget = Boolean(
				latestOnDisk &&
					latestOnDisk.status === "open" &&
					!(
						sameSnapshotDifferentFailure &&
						params.latestFailedRun &&
						latestOnDisk.runId !== params.latestFailedRun.runId
					) &&
					((params.snapshot &&
						params.runtimeEnv &&
						doesOpenAlertMatchSnapshot({
							alert: latestOnDisk,
							snapshot: params.snapshot,
							environmentKeySha256: params.runtimeEnv.environmentKeySha256,
							webEnvironmentKeySha256: params.runtimeEnv.webEnvironmentKeySha256,
						})) ||
						!params.expectedRunId ||
						latestOnDisk.runId === params.expectedRunId),
			);

			// 若磁盘尚无匹配该失败快照/故障的 open 告警，先验证实时快照与水位未前移/未变绿，再经短锁原子补建防回退
			let backfilledNow = false;
			if (!diskMatchesTarget && canBackfillAlertFromLatestRun && params.latestFailedRun && params.runtimeEnv) {
				const failedRun = params.latestFailedRun;
				const runtimeEnvForBackfill = params.runtimeEnv;
				const liveSnapshot = readBaseSnapshot();
				const liveWatermark = await readWatermark(runtimeEnvForBackfill.platformKey);
				const liveLatestRun = await readLatestRun(runtimeEnvForBackfill.platformKey);
				const liveAlreadyGreen =
					liveSnapshot !== null &&
					liveWatermark !== null &&
					isWatermarkAlreadyGreenForSnapshot({
						watermark: liveWatermark,
						snapshot: liveSnapshot,
						environmentKeySha256: runtimeEnvForBackfill.environmentKeySha256,
						webEnvironmentKeySha256: runtimeEnvForBackfill.webEnvironmentKeySha256,
						verifyWebReceipt,
					}) &&
					liveLatestRun?.status !== "failed";
				const liveStillAtFailedSnapshot =
					liveSnapshot !== null &&
					liveSnapshot.commitSha === failedRun.targetCommitSha &&
					liveSnapshot.treeOid === failedRun.targetTreeOid &&
					!liveAlreadyGreen &&
					(!liveLatestRun ||
						(liveLatestRun.runId === failedRun.runId &&
							liveLatestRun.status === "failed" &&
							liveLatestRun.targetCommitSha === failedRun.targetCommitSha));

				if (liveStillAtFailedSnapshot) {
					const triageMeta =
						latestRunTriageSummaryForSameSnapshot ?? (await readValidatedTriageSummaryForRun(failedRun));
					const failedRunConcludedMs = Date.parse(failedRun.concludedAtIso);
					try {
						const backfilled = await mutateAlertRecordAtomically(
							paths.alertStateLockDatabasePath,
							paths.alertFilePath,
							(current) => {
								if (current) {
									// 同 runId 已在盘上（无论是 open 还是已 resolved），绝不覆盖
									if (current.runId === failedRun.runId) return null;
									// 同提交已解警：仅当解警时间晚于或等于本次 failedRun 结束时间时拒绝回退；
									// 若本次 failedRun 是同提交解警后的新复红运行，允许补建新告警
									if (current.targetCommitSha === failedRun.targetCommitSha && current.status === "resolved") {
										const resolvedAtMs = Date.parse(current.updatedAtIso);
										if (
											!Number.isFinite(failedRunConcludedMs) ||
											!Number.isFinite(resolvedAtMs) ||
											resolvedAtMs >= failedRunConcludedMs
										) {
											return null;
										}
									}
									// 盘上已是同快照且同故障签名的 open 告警，沿用既有记录与派单计数
									if (
										current.status === "open" &&
										params.snapshot &&
										doesOpenAlertMatchSnapshot({
											alert: current,
											snapshot: params.snapshot,
											environmentKeySha256: runtimeEnvForBackfill.environmentKeySha256,
											webEnvironmentKeySha256: runtimeEnvForBackfill.webEnvironmentKeySha256,
										}) &&
										doesAlertFailureSignatureMatchRun({
											alert: current,
											failedRun,
											failedRunRemediationAction: triageMeta.remediationAction,
										})
									) {
										return null;
									}
									// 使用不可变的 failedRunConcludedAtIso（绝不用会随对账/补派刷新的 updatedAtIso）防止旧运行覆盖较新提交的告警
									if (
										current.targetCommitSha !== failedRun.targetCommitSha &&
										current.failedRunConcludedAtIso
									) {
										const currentFailedMs = Date.parse(current.failedRunConcludedAtIso);
										if (
											Number.isFinite(currentFailedMs) &&
											Number.isFinite(failedRunConcludedMs) &&
											currentFailedMs > failedRunConcludedMs
										) {
											return null;
										}
									}
								}
								return {
									schemaVersion: 1,
									status: "open",
									baseRef: options.baseRef,
									platformKey: runtimeEnvForBackfill.platformKey,
									runId: failedRun.runId,
									targetCommitSha: failedRun.targetCommitSha,
									targetTreeOid: failedRun.targetTreeOid,
									environmentKeySha256: failedRun.environmentKeySha256,
									webEnvironmentKeySha256: runtimeEnvForBackfill.webEnvironmentKeySha256 ?? null,
									failingTestFiles: [...failedRun.failingTestFiles],
									triageReportPath: failedRun.triageReportPath,
									remediationAction: triageMeta.remediationAction,
									remediationReason: triageMeta.remediationReason,
									failedRunConcludedAtIso: failedRun.concludedAtIso,
									updatedAtIso: new Date(now()).toISOString(),
									resolvedByRunId: null,
								} satisfies MainlineTrainAlertRecord;
							},
							writeAlertRecord,
						);
						latestOnDisk = backfilled.record;
						backfilledNow = backfilled.updated;
						diskMatchesTarget = Boolean(
							latestOnDisk &&
								latestOnDisk.status === "open" &&
								params.snapshot &&
								doesOpenAlertMatchSnapshot({
									alert: latestOnDisk,
									snapshot: params.snapshot,
									environmentKeySha256: runtimeEnvForBackfill.environmentKeySha256,
									webEnvironmentKeySha256: runtimeEnvForBackfill.webEnvironmentKeySha256,
								}),
						);
					} catch (error) {
						return {
							dispatch: {
								status: "failed",
								action: triageMeta.remediationAction,
								idempotencyKey: null,
								attemptCount: 1,
								lastAttemptAtIso: new Date(now()).toISOString(),
								dispatchedAtIso: null,
								targetTaskId: null,
								errorSummary: `从失败列车记录补建 latest-alert 持久化失败，已中止自动派单：${
									error instanceof Error ? error.message : String(error)
								}`,
								reason: null,
								deliveryStatus: null,
							},
							alertPath: existingAlertPath,
						};
					}
				}
			}

			if (!latestOnDisk || !diskMatchesTarget) {
				// 盘上告警不属于当前目标快照/运行时，绝不张冠李戴返回旧提交的 remediationDispatch
				return {
					dispatch: null,
					alertPath: existingAlertPath,
				};
			}

			const targetAlertRunId = latestOnDisk.runId;
			const latestDispatch = latestOnDisk.remediationDispatch ?? null;
			if (isAlertRemediationDispatchTerminal(latestDispatch)) {
				return { dispatch: latestDispatch, alertPath: paths.alertFilePath };
			}
			const treatAsFresh = params.isFreshFailureRecord || backfilledNow;
			const effectiveSkipInsideLock = !policy.enabled || (!latestDispatch && policy.maxRetryAttempts === 0);
			if (!effectiveSkipInsideLock) {
				const recheck = shouldAttemptAlertRemediationDispatch(latestDispatch, policy, now());
				if (!recheck.shouldDispatch) {
					return { dispatch: latestDispatch, alertPath: paths.alertFilePath };
				}
			} else if (!treatAsFresh) {
				return { dispatch: latestDispatch, alertPath: paths.alertFilePath };
			}

			if (effectiveSkipInsideLock) {
				const disabledDispatch: MainlineTrainAlertRemediationDispatch = {
					status: "skipped_disabled",
					action: latestOnDisk.remediationAction,
					idempotencyKey: latestDispatch?.idempotencyKey ?? null,
					attemptCount: latestDispatch?.attemptCount ?? 0,
					lastAttemptAtIso: new Date(now()).toISOString(),
					dispatchedAtIso: null,
					targetTaskId: latestDispatch?.targetTaskId ?? null,
					errorSummary: null,
					reason: !policy.enabled
						? "alertRemediationDispatch.enabled=false，已按策略跳过自动处置调度"
						: "alertRemediationDispatch.maxRetryAttempts=0，已按策略跳过自动处置调度",
					deliveryStatus: null,
				};
				try {
					await mutateAlertRecordAtomically(
						paths.alertStateLockDatabasePath,
						paths.alertFilePath,
						(current) => {
							if (!current || current.status !== "open" || current.runId !== targetAlertRunId) return null;
							return {
								...current,
								remediationDispatch: disabledDispatch,
								updatedAtIso: new Date(now()).toISOString(),
							} satisfies MainlineTrainAlertRecord;
						},
						writeAlertRecord,
					);
					return { dispatch: disabledDispatch, alertPath: paths.alertFilePath };
				} catch (error) {
					return {
						dispatch: {
							...disabledDispatch,
							status: "failed",
							errorSummary: `写入 skipped_disabled 回执失败：${error instanceof Error ? error.message : String(error)}`,
							reason: null,
						},
						alertPath: paths.alertFilePath,
					};
				}
			}

			// 发起外部 CLI 前先在短锁内预登记租约：
			// - 普通派单/补派：预登记 attemptCount+1 与 lastAttemptAtIso，若写盘失败 0 次调 CLI 防风暴；
			// - pending 对账：仅递增 pendingRecheckCount 与 lastAttemptAtIso，绝不消耗失败 attemptCount 或破坏 pending 态。
			const attemptStartedIso = new Date(now()).toISOString();
			const isPendingRecheck =
				latestDispatch?.status === "dispatched" &&
				latestDispatch.deliveryStatus === PENDING_MESSAGE_DELIVERY_STATUS;
			const reservedAttemptCount = isPendingRecheck
				? latestDispatch.attemptCount
				: (latestDispatch?.attemptCount ?? 0) + 1;
			const reservedPendingRecheckCount = isPendingRecheck
				? (latestDispatch.pendingRecheckCount ?? 0) + 1
				: undefined;
			const preflightLeaseDispatch: MainlineTrainAlertRemediationDispatch = isPendingRecheck
				? {
						...latestDispatch,
						lastAttemptAtIso: attemptStartedIso,
						pendingRecheckCount: reservedPendingRecheckCount,
					}
				: {
						status: "failed",
						action: latestOnDisk.remediationAction,
						idempotencyKey: latestDispatch?.idempotencyKey ?? null,
						attemptCount: reservedAttemptCount,
						lastAttemptAtIso: attemptStartedIso,
						dispatchedAtIso: null,
						targetTaskId: latestDispatch?.targetTaskId ?? null,
						errorSummary: "告警自动处置调度进行中（待回执落盘）",
						reason: null,
						deliveryStatus: null,
					};
			let leasePersisted = false;
			try {
				const leased = await mutateAlertRecordAtomically(
					paths.alertStateLockDatabasePath,
					paths.alertFilePath,
					(current) => {
						if (!current || current.status !== "open" || current.runId !== targetAlertRunId) return null;
						return {
							...current,
							remediationDispatch: preflightLeaseDispatch,
							updatedAtIso: attemptStartedIso,
						} satisfies MainlineTrainAlertRecord;
					},
					writeAlertRecord,
				);
				leasePersisted = leased.updated;
			} catch (error) {
				return {
					dispatch: isPendingRecheck
						? {
								...latestDispatch,
								reason: `待确认消息对账预写盘失败，保留待确认态待下次重试：${
									error instanceof Error ? error.message : String(error)
								}`,
							}
						: {
								status: "failed",
								action: latestOnDisk.remediationAction,
								idempotencyKey: latestDispatch?.idempotencyKey ?? null,
								attemptCount: latestDispatch?.attemptCount ?? 0,
								lastAttemptAtIso: attemptStartedIso,
								dispatchedAtIso: null,
								targetTaskId: latestDispatch?.targetTaskId ?? null,
								errorSummary: `告警回执预登记写盘失败，已中止外部派单以防重试风暴：${
									error instanceof Error ? error.message : String(error)
								}`,
								reason: null,
								deliveryStatus: null,
							},
					alertPath: paths.alertFilePath,
				};
			}
			if (!leasePersisted) {
				const latestAfterLeaseSkip = await readMainlineTrainAlertRecord(paths.alertFilePath);
				return {
					dispatch: latestAfterLeaseSkip?.remediationDispatch ?? currentDispatch,
					alertPath: latestAfterLeaseSkip ? paths.alertFilePath : existingAlertPath,
				};
			}

			let nextDispatch: MainlineTrainAlertRemediationDispatch;
			try {
				nextDispatch = await dispatchAlertRemediation({
					canonicalRepositoryPath: canonicalRepoRoot,
					alert: latestOnDisk,
					policy,
					env,
					deps: {
						now,
						...(resolveLocalTaskContextForDispatch
							? { resolveLocalTaskContext: resolveLocalTaskContextForDispatch }
							: {}),
						...(options.deps?.cliCommandRunner ? { cliCommandRunner: options.deps.cliCommandRunner } : {}),
						...(options.deps?.resolveKanbanCli ? { resolveKanbanCli: options.deps.resolveKanbanCli } : {}),
					},
				});
			} catch (error) {
				const catchNowMs = now();
				const catchNowIso = new Date(catchNowMs).toISOString();
				if (isPendingRecheck) {
					const deadlineMs = latestDispatch.pendingDeliveryDeadlineAtIso
						? Date.parse(latestDispatch.pendingDeliveryDeadlineAtIso)
						: NaN;
					const shouldFinalizePendingTimeout =
						(Number.isFinite(deadlineMs) && catchNowMs >= deadlineMs) ||
						(reservedPendingRecheckCount ?? 0) >= MAX_PENDING_DELIVERY_RECHECK_ATTEMPTS;
					nextDispatch = shouldFinalizePendingTimeout
						? {
								...latestDispatch,
								status: "failed",
								lastAttemptAtIso: catchNowIso,
								dispatchedAtIso: null,
								pendingRecheckCount: reservedPendingRecheckCount,
								deliveryStatus: "pending_recheck_timeout",
								errorSummary: `待确认消息对账超时且发生异常，已落定终态：${
									error instanceof Error ? error.message : String(error)
								}`,
								reason: null,
							}
						: {
								...latestDispatch,
								lastAttemptAtIso: catchNowIso,
								pendingRecheckCount: reservedPendingRecheckCount,
								reason: `待确认消息对账抛出异常，保留待确认态待下轮冷却重试：${
									error instanceof Error ? error.message : String(error)
								}`,
							};
				} else {
					nextDispatch = {
						status: "failed",
						action: latestOnDisk.remediationAction,
						idempotencyKey: latestDispatch?.idempotencyKey ?? null,
						attemptCount: reservedAttemptCount,
						lastAttemptAtIso: catchNowIso,
						dispatchedAtIso: null,
						targetTaskId: latestDispatch?.targetTaskId ?? null,
						errorSummary: `告警处置调度器抛出未预期异常：${error instanceof Error ? error.message : String(error)}`,
						reason: null,
						deliveryStatus: null,
					};
				}
			}

			// 跨设备认领延后（他人持有或状态未知）由 dispatcher 保留原 attemptCount，不消耗重试额度，这里不能再按预留值抬高。
			const isCrossDeviceClaimDeferral =
				nextDispatch.status === "failed" &&
				(nextDispatch.deliveryStatus === DEFERRED_CLAIMED_BY_OTHER_DEVICE_DELIVERY_STATUS ||
					nextDispatch.deliveryStatus === DEFERRED_CLAIM_STATE_UNKNOWN_DELIVERY_STATUS);
			const normalizedNextDispatch: MainlineTrainAlertRemediationDispatch = {
				...nextDispatch,
				attemptCount:
					isPendingRecheck || isCrossDeviceClaimDeferral
						? nextDispatch.attemptCount
						: Math.max(nextDispatch.attemptCount, reservedAttemptCount),
				...(reservedPendingRecheckCount !== undefined
					? { pendingRecheckCount: Math.max(nextDispatch.pendingRecheckCount ?? 0, reservedPendingRecheckCount) }
					: {}),
			};

			// 经与新失败落盘/绿灯解警共用的短锁原子校验并回写，零 TOCTOU 覆写窗口；写盘异常绝不静默吞错返成功
			try {
				await mutateAlertRecordAtomically(
					paths.alertStateLockDatabasePath,
					paths.alertFilePath,
					(current) => {
						if (!current || current.status !== "open" || current.runId !== targetAlertRunId) return null;
						return {
							...current,
							remediationDispatch: normalizedNextDispatch,
							updatedAtIso: new Date(now()).toISOString(),
						} satisfies MainlineTrainAlertRecord;
					},
					writeAlertRecord,
				);
				return { dispatch: normalizedNextDispatch, alertPath: paths.alertFilePath };
			} catch (error) {
				return {
					dispatch: {
						...normalizedNextDispatch,
						status: "failed",
						dispatchedAtIso: null,
						errorSummary: `告警回执写盘持久化失败（原派单状态=${normalizedNextDispatch.status}）：${
							error instanceof Error ? error.message : String(error)
						}`,
						reason: null,
					},
					alertPath: paths.alertFilePath,
				};
			}
		} finally {
			await alertLock.release().catch(() => {});
		}
	};
	const executeTrain =
		options.deps?.executeTrain ??
		((input) =>
			runMainlineTestTrainWithAutoTriage({
				repositoryPath: input.repositoryPath,
				baseRef: input.baseRef,
				workspaceId: input.workspaceId,
				autoTriage: true,
				targetCommitRef: input.targetCommitRef,
				automatic: input.automatic,
				ordinaryIntervalMinutes: input.ordinaryIntervalMinutes,
				resourcePriority: input.resourcePriority,
				retryTarget: input.retryTarget,
				onLockAcquiredTargetResolved: input.onLockAcquiredTargetResolved,
				stateRootDirectory: input.stateRootDirectory,
				receiptStoreRootDirectory: input.receiptStoreRootDirectory,
				env: input.env,
			}));

	const dedicated = options.dedicated ?? isDedicatedTrain(canonicalRepoRoot, options.baseRef);
	const debounceMs = dedicated
		? 0
		: Math.max(0, Math.round((options.debounceSeconds ?? DEFAULT_DEBOUNCE_SECONDS) * 1000));
	const maxDebounceMs = dedicated
		? 0
		: Math.max(debounceMs, Math.round((options.maxDebounceSeconds ?? DEFAULT_MAX_DEBOUNCE_SECONDS) * 1000));
	const followupDebounceMs = dedicated
		? 0
		: Math.max(0, Math.round((options.followupDebounceSeconds ?? DEFAULT_FOLLOWUP_DEBOUNCE_SECONDS) * 1000));
	const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
	const alreadyRunningBackoffMs = Math.max(10, options.alreadyRunningBackoffMs ?? DEFAULT_ALREADY_RUNNING_BACKOFF_MS);
	const maxAlreadyRunningWaitMs = Math.max(
		alreadyRunningBackoffMs,
		options.maxAlreadyRunningWaitMs ?? DEFAULT_MAX_ALREADY_RUNNING_WAIT_MS,
	);
	const maxConsecutiveRuns = Math.max(1, options.maxConsecutiveRuns ?? DEFAULT_MAX_CONSECUTIVE_RUNS);
	const forceRerunFailed = Boolean(options.forceRerunFailed);
	const ignoreIdleGate = Boolean(options.ignoreIdleGate);
	const triggerReason = options.reason?.trim() || "manual-trigger";

	const readPolicyForDispatchGate = (): MainlineTestTrainPolicyFile | null =>
		options.deps?.readPolicy ? options.deps.readPolicy() : readMainlineTestTrainPolicyFromRepo(canonicalRepoRoot);

	const assessMainlineHealth = async (params: {
		snapshot: BaseRefCommitSnapshot;
		runtimeEnv: DebouncedTriggerRuntimeEnvironment;
		watermark: PlatformGreenWatermark | null;
		latestRun: MainlineTrainRunRecord | null;
		stateIntegrityCorruptedReason?: string | null;
	}): Promise<MainlineHealthAssessment> => {
		const repoPolicy = readPolicyForDispatchGate();
		const effectiveRedRecoveryPolicy = resolveRedRecoveryPolicy(
			options.redRecoveryPolicy ?? repoPolicy?.redRecoveryPolicy,
		);
		const latestRunTelemetry = params.latestRun ? await readRunTelemetry(params.latestRun.runId) : null;
		const latestTriageReport =
			params.latestRun?.status === "failed" ? await readTriageReport(params.latestRun) : null;
		const pendingCoverage = options.deps?.collectPendingCoverage
			? options.deps.collectPendingCoverage({
					lastGreenCommitSha: params.watermark?.lastGreenCommitSha ?? null,
					targetCommitSha: params.snapshot.commitSha,
				})
			: collectPendingFirstParentCoverage({
					repositoryPath: canonicalRepoRoot,
					lastGreenCommitSha: params.watermark?.lastGreenCommitSha ?? null,
					targetCommitSha: params.snapshot.commitSha,
					env,
				});
		const currentLaunchdRuntime = inspectLaunchdRuntimeMetadata({ env });
		const fixSignalEvidence =
			params.latestRun?.status === "failed"
				? options.deps?.evaluateStrongFixSignal
					? options.deps.evaluateStrongFixSignal({
							failedRun: params.latestRun,
							targetCommitSha: params.snapshot.commitSha,
							currentRootEnvironmentKeySha256: params.runtimeEnv.environmentKeySha256,
							latestRunTelemetry,
							currentLaunchdRuntime,
						})
					: evaluateStrongFixSignalSinceFailedRun({
							repositoryPath: canonicalRepoRoot,
							failedRun: params.latestRun,
							targetCommitSha: params.snapshot.commitSha,
							currentRootEnvironmentKeySha256: params.runtimeEnv.environmentKeySha256,
							latestRunTelemetry,
							currentLaunchdRuntime,
							env,
							nowMs: now(),
						})
				: null;
		const budgetRead = await readReverifyBudgetStoreDetailed({
			gitCommonDirectory,
			baseRef: options.baseRef,
			platformKey: params.runtimeEnv.platformKey,
			stateRootDirectory: options.stateRootDirectory,
			env,
		});
		const budgetKey = computeReverifySnapshotKey({
			gitCommonDirectory,
			baseRef: options.baseRef,
			platformKey: params.runtimeEnv.platformKey,
			targetTreeOid: params.snapshot.treeOid,
			rootEnvironmentKeySha256: params.runtimeEnv.environmentKeySha256,
			webEnvironmentKeySha256: params.runtimeEnv.webEnvironmentKeySha256 ?? null,
		});
		const otherGreen =
			params.latestRun?.status === "failed" &&
			params.latestRun.targetCommitSha === params.snapshot.commitSha &&
			!options.deps?.readLatestRun
				? await readVerifiedRemoteTrainGreen({
						repoPath: canonicalRepoRoot,
						baseRef: options.baseRef,
						platformKey: params.runtimeEnv.platformKey,
						targetCommitSha: params.snapshot.commitSha,
						env,
						cachedOnly: !monitor,
					}).catch(() => null)
				: null;
		return deriveMainlineHealthAssessment({
			verifiedRemoteForFailedTarget: otherGreen?.lastGreenCommitSha === params.snapshot.commitSha,
			currentBaseCommitSha: params.snapshot.commitSha,
			currentBaseTreeOid: params.snapshot.treeOid,
			watermark: params.watermark,
			latestRun: params.latestRun,
			latestRunTelemetry,
			latestTriageReport,
			stateIntegrityCorruptedReason: params.stateIntegrityCorruptedReason,
			pendingCoverage,
			fixSignalEvidence,
			reverifyBudgetEntry: budgetRead.kind === "valid" ? (budgetRead.value.entries[budgetKey] ?? null) : null,
			reverifyBudgetCorrupted: budgetRead.kind === "corrupted",
			redRecoveryPolicy: effectiveRedRecoveryPolicy,
			nowMs: now(),
		});
	};

	const evaluateDispatchGate = async (params: {
		snapshot: BaseRefCommitSnapshot;
		runtimeEnv: DebouncedTriggerRuntimeEnvironment;
		watermark: PlatformGreenWatermark | null;
		latestRun: MainlineTrainRunRecord | null;
		health?: MainlineHealthAssessment | null;
		effectiveIgnoreIdleGate: boolean;
		effectiveForceRerun: boolean;
		sampleHostEvenIfDeltaDeferred?: boolean;
		includeTelemetryWhenBypassed?: boolean;
	}): Promise<MainlineTrainDispatchEligibilityResult> => {
		const repoPolicy = readPolicyForDispatchGate();
		// 环境漂移使证据失效，重新计时合批。
		const environmentChangedSinceWatermark =
			params.watermark !== null &&
			(params.watermark.environmentKeySha256 !== params.runtimeEnv.environmentKeySha256 ||
				(Boolean(params.runtimeEnv.webEnvironmentKeySha256) &&
					!verifyWebReceipt(params.watermark, params.runtimeEnv.webEnvironmentKeySha256 ?? "")));
		// 主线回退至历史绿灯、显式 --force-rerun-failed、平台状态损坏待自愈、或命中红灯恢复强/弱信号时，
		// 均豁免零/微增量抑制以解除红灯或损坏状态死锁
		const recoveryFromFailedLatestRun = Boolean(
			((params.latestRun?.status === "failed" || params.effectiveForceRerun) &&
				params.watermark !== null &&
				(params.watermark.lastGreenCommitSha === params.snapshot.commitSha ||
					params.watermark.lastGreenTreeOid === params.snapshot.treeOid)) ||
				params.health?.stateIntegrity === "corrupted" ||
				(params.latestRun?.status === "failed" &&
					(params.health?.recoveryEligibility.signalStrength === "strong_fix_landed" ||
						params.health?.recoveryEligibility.bypassMinimalDelta)),
		);
		const evalOptions: EvaluateMainlineTrainDispatchEligibilityOptions = {
			history: await readDispatchHistory(supervision),
			fixKey: params.health?.recoveryEligibility.fixKey,
			batchClock: (commits, at, baseline) =>
				pendingBatchSince(supervision, commits, at, baseline, monitor && !params.effectiveIgnoreIdleGate),
			repositoryPath: canonicalRepoRoot,
			targetCommitSha: params.snapshot.commitSha,
			watermark: params.watermark,
			latestRun: params.latestRun,
			policy: repoPolicy,
			idlePolicy: options.idleDispatchPolicy ?? repoPolicy?.idleDispatchPolicy,
			redRecoveryPolicy: options.redRecoveryPolicy ?? repoPolicy?.redRecoveryPolicy,
			ignoreIdleGate: params.effectiveIgnoreIdleGate || params.effectiveForceRerun,
			environmentChangedSinceWatermark,
			recoveryFromFailedLatestRun,
			hasPendingCoverageDebt: Boolean(params.health?.recoveryEligibility.bypassMinimalDelta),
			strongFixLandedForRecoveryOverride: params.health?.recoveryEligibility.signalStrength === "strong_fix_landed",
			allowQueueWhenTestGateBusyForRecovery: Boolean(
				params.health?.recoveryEligibility.eligibleForPriorityReverify &&
					params.health?.recoveryEligibility.shouldUseTrainRecoveryPriority,
			),
			sampleHostEvenIfDeltaDeferred: params.sampleHostEvenIfDeltaDeferred,
			includeTelemetryWhenBypassed: params.includeTelemetryWhenBypassed,
			env,
			nowMs: now(),
		};
		if (options.deps?.evaluateDispatchEligibility) {
			return options.deps.evaluateDispatchEligibility(evalOptions);
		}
		return evaluateMainlineTrainDispatchEligibility(evalOptions);
	};

	const hasUnconsumedPersistedIgnoreIdleGate = (state: DebouncedTriggerState | null): boolean =>
		state !== null &&
		state.lastConsumedGeneration < state.requestGeneration &&
		Boolean(state.ignoreIdleGateRequested);

	const hasUnconsumedPersistedForceRerun = (state: DebouncedTriggerState | null): boolean =>
		state !== null && state.lastConsumedGeneration < state.requestGeneration && Boolean(state.forceRerunRequested);

	// 1. 入口 <50ms 快速短路：校验已绿（root+web 环境）与同提交已失败（防红灯期无限重跑风暴）
	const initialSnapshot = readBaseSnapshot();
	if (!initialSnapshot) {
		return {
			evaluatedAtIso: new Date(now()).toISOString(),
			outcome: "base_ref_unresolvable",
			baseRef: options.baseRef,
			platformKey: initialRuntimeEnv.platformKey,
			observedBaseSha: null,
			runsExecuted: 0,
			lastRunId: null,
			alertPath: null,
			triage: null,
			stateFilePath: paths.stateFilePath,
		};
	}

	if (
		options.dispatchRecordedFailureOnly &&
		options.expectedBaseSha !== undefined &&
		initialSnapshot.commitSha !== options.expectedBaseSha
	) {
		return {
			evaluatedAtIso: new Date(now()).toISOString(),
			outcome: "no_dispatchable_failure",
			baseRef: options.baseRef,
			platformKey: initialRuntimeEnv.platformKey,
			observedBaseSha: initialSnapshot.commitSha,
			runsExecuted: 0,
			lastRunId: null,
			alertPath: null,
			triage: null,
			stateFilePath: paths.stateFilePath,
		};
	}

	const initialPlatformState = await readPlatformStateStrict(initialRuntimeEnv.platformKey, initialSnapshot.commitSha);
	const initialWatermark = initialPlatformState.watermark;
	const initialLatestRun = initialPlatformState.latestRun;
	const initialStateCorruptedReason = initialPlatformState.corruptedReason;
	const initialAlert = await readMainlineTrainAlertRecord(paths.alertFilePath);
	// 在入口失败短路与准入预检前读取未消费的持久化人工请求，防止早先登记的 --force-rerun-failed 或 --ignore-idle-gate 在延后后被搁置
	const existingStateAtEntry = await readTriggerState(paths.stateFilePath);
	// 只派修模式绝不重跑，重跑请求与复验资格都不能让它跳过已记录的失败
	const effectiveEntryForceRerun =
		!options.dispatchRecordedFailureOnly &&
		(forceRerunFailed || hasUnconsumedPersistedForceRerun(existingStateAtEntry));
	const effectiveEntryIgnoreIdleGate = ignoreIdleGate || hasUnconsumedPersistedIgnoreIdleGate(existingStateAtEntry);

	if (
		!initialStateCorruptedReason &&
		initialWatermark &&
		isWatermarkAlreadyGreenForSnapshot({
			watermark: initialWatermark,
			snapshot: initialSnapshot,
			environmentKeySha256: initialRuntimeEnv.environmentKeySha256,
			webEnvironmentKeySha256: initialRuntimeEnv.webEnvironmentKeySha256,
			verifyWebReceipt,
		}) &&
		initialLatestRun?.status !== "failed"
	) {
		if (monitor)
			await observeTrainOutcome(supervision, {
				target: initialSnapshot.commitSha,
				snapshot: snapshotKey(initialSnapshot, initialRuntimeEnv),
				started: observedAt,
				kind: "green",
			});
		const resolvedStaleAlert = await resolveStaleOpenAlertIfNeeded(initialAlert, initialWatermark.trainRunId, {
			commitSha: initialWatermark.lastGreenCommitSha,
			verifiedAtIso: initialWatermark.verifiedAtIso,
		});
		const dryRunEligibility = options.dryRun
			? await evaluateDispatchGate({
					snapshot: initialSnapshot,
					runtimeEnv: initialRuntimeEnv,
					watermark: initialWatermark,
					latestRun: initialLatestRun,
					effectiveIgnoreIdleGate: effectiveEntryIgnoreIdleGate,
					effectiveForceRerun: effectiveEntryForceRerun,
					sampleHostEvenIfDeltaDeferred: true,
					includeTelemetryWhenBypassed: true,
				})
			: undefined;
		return {
			evaluatedAtIso: new Date(now()).toISOString(),
			outcome: "already_green",
			baseRef: options.baseRef,
			platformKey: initialRuntimeEnv.platformKey,
			observedBaseSha: initialSnapshot.commitSha,
			runsExecuted: 0,
			lastRunId: initialWatermark.trainRunId,
			alertPath: resolvedStaleAlert ? paths.alertFilePath : null,
			triage: null,
			remediationDispatch: null,
			...(dryRunEligibility !== undefined ? { dispatchEligibility: dryRunEligibility } : {}),
			stateFilePath: paths.stateFilePath,
		};
	}

	const retry = await trainRetry(supervision, snapshotKey(initialSnapshot, initialRuntimeEnv));
	if (retry && retry.next > now() && !effectiveEntryForceRerun && !options.dispatchRecordedFailureOnly) {
		return {
			outcome: "retry_backoff",
			nextRetryAtMs: retry.next,
			evaluatedAtIso: new Date(now()).toISOString(),
			baseRef: options.baseRef,
			platformKey: initialRuntimeEnv.platformKey,
			observedBaseSha: initialSnapshot.commitSha,
			runsExecuted: 0,
			lastRunId: null,
			alertPath: null,
			triage: null,
			stateFilePath: paths.stateFilePath,
		};
	}
	const entryHealth =
		initialStateCorruptedReason || initialLatestRun?.status === "failed"
			? await assessMainlineHealth({
					snapshot: initialSnapshot,
					runtimeEnv: initialRuntimeEnv,
					watermark: initialWatermark,
					latestRun: initialLatestRun,
					stateIntegrityCorruptedReason: initialStateCorruptedReason,
				})
			: null;

	if (!effectiveEntryForceRerun) {
		const entrySameTreeRedBlocked = Boolean(
			entryHealth &&
				initialLatestRun?.status === "failed" &&
				initialLatestRun.targetTreeOid === initialSnapshot.treeOid &&
				!entryHealth.recoveryEligibility.bypassAlreadyFailedRecorded,
		);
		const failedMatch = isSnapshotAlreadyRecordedFailed({
			snapshot: initialSnapshot,
			environmentKeySha256: initialRuntimeEnv.environmentKeySha256,
			webEnvironmentKeySha256: initialRuntimeEnv.webEnvironmentKeySha256,
			alert: initialAlert,
			latestRun: initialLatestRun,
			reverifyBudgetExhaustedForTree: entrySameTreeRedBlocked,
		});
		const mayRerunRecordedFailure =
			Boolean(entryHealth?.recoveryEligibility.bypassAlreadyFailedRecorded) &&
			(!options.dispatchRecordedFailureOnly ||
				entryHealth?.recoveryEligibility.reason === AWAITS_FIRST_TRIAGE_REASON);
		if (failedMatch.matched && !mayRerunRecordedFailure) {
			if (
				monitor &&
				initialLatestRun?.status === "failed" &&
				now() - Date.parse(initialLatestRun.concludedAtIso) >= 30 * 60_000
			) {
				await observeTrainOutcome(supervision, {
					target: initialSnapshot.commitSha,
					snapshot: snapshotKey(initialSnapshot, initialRuntimeEnv),
					started: observedAt,
					runId: initialLatestRun.runId,
					kind: "persistent_failure",
				});
			}
			const remediationOutcome = await attemptOpenAlertRemediationDispatchIfEligible({
				expectedRunId: failedMatch.runId,
				observedAlert: initialAlert,
				latestFailedRun: initialLatestRun,
				snapshot: initialSnapshot,
				runtimeEnv: initialRuntimeEnv,
				isFreshFailureRecord: false,
			});
			const dryRunEligibility = options.dryRun
				? await evaluateDispatchGate({
						snapshot: initialSnapshot,
						runtimeEnv: initialRuntimeEnv,
						watermark: initialWatermark,
						latestRun: initialLatestRun,
						health: entryHealth,
						effectiveIgnoreIdleGate: effectiveEntryIgnoreIdleGate,
						effectiveForceRerun: effectiveEntryForceRerun,
						sampleHostEvenIfDeltaDeferred: true,
						includeTelemetryWhenBypassed: true,
					})
				: undefined;
			return {
				evaluatedAtIso: new Date(now()).toISOString(),
				outcome: "already_failed_recorded",
				baseRef: options.baseRef,
				platformKey: initialRuntimeEnv.platformKey,
				observedBaseSha: initialSnapshot.commitSha,
				runsExecuted: 0,
				lastRunId: failedMatch.runId,
				alertPath: remediationOutcome.alertPath ?? (initialAlert ? paths.alertFilePath : null),
				triage: null,
				remediationDispatch: remediationOutcome.dispatch,
				...(dryRunEligibility !== undefined ? { dispatchEligibility: dryRunEligibility } : {}),
				...(entryHealth ? { mainlineHealth: entryHealth } : {}),
				stateFilePath: paths.stateFilePath,
			};
		}
	}

	if (options.dispatchRecordedFailureOnly) {
		return {
			evaluatedAtIso: new Date(now()).toISOString(),
			outcome: "no_dispatchable_failure",
			baseRef: options.baseRef,
			platformKey: initialRuntimeEnv.platformKey,
			observedBaseSha: initialSnapshot.commitSha,
			runsExecuted: 0,
			lastRunId: null,
			alertPath: null,
			triage: null,
			...(entryHealth ? { mainlineHealth: entryHealth } : {}),
			stateFilePath: paths.stateFilePath,
		};
	}

	// 1.5 三元准入预检（先增量后活跃任务与宿主空闲度）：延后时不写 trigger-state、不推进消费代数、不写告警、不进 90s 等待
	const entryEligibility = await evaluateDispatchGate({
		snapshot: initialSnapshot,
		runtimeEnv: initialRuntimeEnv,
		watermark: initialWatermark,
		latestRun: initialLatestRun,
		health: entryHealth,
		effectiveIgnoreIdleGate: effectiveEntryIgnoreIdleGate,
		effectiveForceRerun: effectiveEntryForceRerun,
		sampleHostEvenIfDeltaDeferred: Boolean(options.dryRun),
		includeTelemetryWhenBypassed: Boolean(options.dryRun),
	});
	if (!entryEligibility.eligible) {
		return {
			evaluatedAtIso: new Date(now()).toISOString(),
			outcome: entryEligibility.triggerDeferOutcome ?? "deferred_host_busy",
			baseRef: options.baseRef,
			platformKey: initialRuntimeEnv.platformKey,
			observedBaseSha: initialSnapshot.commitSha,
			runsExecuted: 0,
			lastRunId: null,
			alertPath: null,
			triage: null,
			dispatchEligibility: entryEligibility,
			...(entryHealth ? { mainlineHealth: entryHealth } : {}),
			stateFilePath: paths.stateFilePath,
		};
	}

	if (options.dryRun) {
		return {
			evaluatedAtIso: new Date(now()).toISOString(),
			outcome: "dry_run_would_schedule",
			baseRef: options.baseRef,
			platformKey: initialRuntimeEnv.platformKey,
			observedBaseSha: initialSnapshot.commitSha,
			runsExecuted: 0,
			lastRunId: null,
			alertPath: null,
			triage: null,
			dispatchEligibility: entryEligibility,
			...(entryHealth ? { mainlineHealth: entryHealth } : {}),
			stateFilePath: paths.stateFilePath,
		};
	}

	// 2. 持短锁原子登记待办请求（保留未消费波次的 firstRequestedAtMs，防并发 RMW 覆盖）
	const registeredState = await mutateTriggerStateAtomically(
		paths.stateLockDatabasePath,
		paths.stateFilePath,
		(existingState) => {
			const requestNowMs = now();
			const hasUnconsumedPending =
				existingState !== null && existingState.lastConsumedGeneration < existingState.requestGeneration;
			const firstRequestedAtMs = hasUnconsumedPending ? existingState.firstRequestedAtMs : requestNowMs;
			const nextGeneration = (existingState?.requestGeneration ?? 0) + 1;
			const debounceUntilMs = Math.min(requestNowMs + debounceMs, firstRequestedAtMs + maxDebounceMs);
			return {
				schemaVersion: 1,
				baseRef: options.baseRef,
				requestGeneration: nextGeneration,
				lastConsumedGeneration: existingState?.lastConsumedGeneration ?? 0,
				observedBaseSha: initialSnapshot.commitSha,
				firstRequestedAtMs,
				lastRequestedAtMs: requestNowMs,
				debounceUntilMs,
				triggerReason,
				requestedByPid: process.pid,
				forceRerunRequested: Boolean(existingState?.forceRerunRequested) || forceRerunFailed,
				...(Boolean(existingState?.ignoreIdleGateRequested) || ignoreIdleGate
					? { ignoreIdleGateRequested: true }
					: {}),
			};
		},
	);
	const initialRegisteredGeneration = registeredState?.requestGeneration ?? 1;
	const initialDebounceUntilMs = registeredState?.debounceUntilMs ?? now() + debounceMs;

	let runsExecuted = 0;
	let lastRunId: string | null = null;
	let lastFreshFailedRunId: string | null = null;
	let requestImmediateFollowup = false;
	let refreshWarning: string | null = null;
	let refreshBlocked = false;
	let lastOutcome: DebouncedTrainTriggerResult["outcome"] = "completed_already_green";
	let lastTriage: AutoTriageSummary | null = null;
	let coordinationDeferred: string | undefined;
	let missingHostTools: MissingFullTestSuiteHostTool[] = [];
	let lastAlertPath: string | null = null;
	let lastDispatchEligibility: MainlineTrainDispatchEligibilityResult | null = entryEligibility;
	let lastMainlineHealth: MainlineHealthAssessment | null = entryHealth;
	let latestObservedBaseSha = initialSnapshot.commitSha;

	const finalizeAfterCoordinatorExit = async (): Promise<MainlineTrainAlertRemediationDispatch | null> => {
		if (options.dryRun) return null;
		const shouldDispatchFreshFailure = lastFreshFailedRunId !== null;
		const shouldHandleAlreadyFailed = lastOutcome === "already_failed_recorded";
		if (!shouldDispatchFreshFailure && !shouldHandleAlreadyFailed) {
			return null;
		}
		const latestAlertAfterUnlock = await readMainlineTrainAlertRecord(paths.alertFilePath);
		const currentSnapshot = readBaseSnapshot();
		const currentEnv = readCurrentRuntimeEnv();
		const latestRunAfterExit = shouldHandleAlreadyFailed ? await readLatestRun(initialRuntimeEnv.platformKey) : null;
		const outcome = await attemptOpenAlertRemediationDispatchIfEligible({
			expectedRunId: shouldDispatchFreshFailure ? lastFreshFailedRunId : lastRunId,
			observedAlert: latestAlertAfterUnlock,
			latestFailedRun: latestRunAfterExit,
			snapshot: currentSnapshot,
			runtimeEnv: currentEnv,
			isFreshFailureRecord: shouldDispatchFreshFailure,
		});
		if (outcome.alertPath && !lastAlertPath) {
			lastAlertPath = outcome.alertPath;
		}
		return outcome.dispatch;
	};

	// 外层循环用于关闭窗口 TOCTOU 复检：释放内核锁后若立刻发现新到达的未消费请求，重新抢锁接续
	for (;;) {
		let lockResult = await acquireCoordinatorLock(paths.lockDatabasePath);
		let ownerPath = paths.ownerSidecarPath;
		if (
			!lockResult.acquired &&
			!dedicated &&
			!options.deps?.acquireCoordinatorLock &&
			(await mayUseSecondCoordinator(supervision, latestObservedBaseSha, Boolean(retry && retry.attempts <= 3)))
		) {
			lockResult = await acquireCoordinatorLock(`${paths.lockDatabasePath}.overlap`);
			ownerPath += ".overlap";
		}
		if (!lockResult.acquired) {
			const remediationDispatch = runsExecuted > 0 ? await finalizeAfterCoordinatorExit() : null;
			return {
				evaluatedAtIso: new Date(now()).toISOString(),
				outcome: runsExecuted > 0 ? lastOutcome : "coalesced_into_active_coordinator",
				baseRef: options.baseRef,
				platformKey: initialRuntimeEnv.platformKey,
				observedBaseSha: latestObservedBaseSha,
				runsExecuted,
				lastRunId,
				alertPath: lastAlertPath,
				triage: lastTriage,
				...(refreshWarning ? { refreshWarning } : {}),
				...(runsExecuted > 0 ? { remediationDispatch } : {}),
				...(lastMainlineHealth ? { mainlineHealth: lastMainlineHealth } : {}),
				stateFilePath: paths.stateFilePath,
			};
		}

		let coordinatorFailure: { error: unknown } | undefined;
		let deferFollowupBecauseCapReached = false;
		let lastPreRunUsedIgnoreIdleGate = false;
		const coordinatorStarted = now();
		try {
			if (monitor)
				await observeTrainOutcome(supervision, {
					target: initialSnapshot.commitSha,
					snapshot: snapshotKey(initialSnapshot, initialRuntimeEnv),
					started: coordinatorStarted,
					kind: "pending",
				});
			await writeJsonAtomically(ownerPath, {
				pid: process.pid,
				startedAtIso: new Date(now()).toISOString(),
				baseRef: options.baseRef,
			} satisfies TriggerCoordinatorOwner).catch(() => {});

			let isFollowupIteration = false;
			for (;;) {
				// 3. 防抖等待循环
				if (isFollowupIteration) {
					if (followupDebounceMs > 0) {
						await sleep(followupDebounceMs);
					}
				} else {
					for (;;) {
						const stateNow = await readTriggerState(paths.stateFilePath);
						const targetUntilMs = stateNow?.debounceUntilMs ?? initialDebounceUntilMs;
						const remainingMs = targetUntilMs - now();
						if (remainingMs <= 0) break;
						await sleep(Math.min(pollIntervalMs, remainingMs));
					}
				}

				const stateBeforeRun = await readTriggerState(paths.stateFilePath);
				let consumedGeneration = stateBeforeRun?.requestGeneration ?? initialRegisteredGeneration;
				const preRunSnapshot = readBaseSnapshot();
				if (!preRunSnapshot) {
					lastOutcome = "base_ref_unresolvable";
					break;
				}
				latestObservedBaseSha = preRunSnapshot.commitSha;

				// 4. 执行列车（带 already_running 有界退避跟进，且仅在确认结果后才推进 lastConsumedGeneration）
				let alreadyRunningWaitedMs = 0;
				let postSampleBaseMoveRetries = 0;
				let iterationAbortOutcome: DebouncedTrainTriggerResult["outcome"] | null = null;
				let trainOutput: RunMainlineTestTrainWithAutoTriageOutput | null = null;
				let verifiedWithoutRun = false;
				let verifiedAlreadyGreen = false;
				let executedRuntimeEnv = initialRuntimeEnv;

				for (;;) {
					const latestPreCheckSnapshot = readBaseSnapshot();
					if (!latestPreCheckSnapshot) {
						iterationAbortOutcome = "base_ref_unresolvable";
						lastOutcome = "base_ref_unresolvable";
						break;
					}
					latestObservedBaseSha = latestPreCheckSnapshot.commitSha;
					const currentRuntimeEnv = readCurrentRuntimeEnv();
					const currentTriggerState = await readTriggerState(paths.stateFilePath);
					const currentKey = snapshotKey(latestPreCheckSnapshot, currentRuntimeEnv);
					const currentRetry = await trainRetry(supervision, currentKey);
					if (
						currentRetry &&
						currentRetry.next > now() &&
						!forceRerunFailed &&
						!hasUnconsumedPersistedForceRerun(currentTriggerState)
					) {
						iterationAbortOutcome = "retry_backoff";
						lastOutcome = "retry_backoff";
						break;
					}
					if (currentTriggerState) {
						consumedGeneration = Math.max(consumedGeneration, currentTriggerState.requestGeneration);
					}
					const effectiveForceRerun = hasUnconsumedPersistedForceRerun(currentTriggerState);
					const checkStarted = now();
					const currentPlatformState = await readPlatformStateStrict(
						initialRuntimeEnv.platformKey,
						latestPreCheckSnapshot.commitSha,
					);
					const currentWatermark = currentPlatformState.watermark;
					const currentLatestRun = currentPlatformState.latestRun;
					const currentStateCorruptedReason = currentPlatformState.corruptedReason;
					const currentAlert = await readMainlineTrainAlertRecord(paths.alertFilePath);

					if (
						!currentStateCorruptedReason &&
						currentWatermark &&
						isWatermarkAlreadyGreenForSnapshot({
							watermark: currentWatermark,
							snapshot: latestPreCheckSnapshot,
							environmentKeySha256: currentRuntimeEnv.environmentKeySha256,
							webEnvironmentKeySha256: currentRuntimeEnv.webEnvironmentKeySha256,
							verifyWebReceipt,
						}) &&
						currentLatestRun?.status !== "failed"
					) {
						if (
							await resolveStaleOpenAlertIfNeeded(currentAlert, currentWatermark.trainRunId, {
								commitSha: currentWatermark.lastGreenCommitSha,
								verifiedAtIso: currentWatermark.verifiedAtIso,
							})
						) {
							lastAlertPath = paths.alertFilePath;
						}
						trainOutput = null;
						verifiedWithoutRun = true;
						verifiedAlreadyGreen = true;
						if (monitor)
							await observeTrainOutcome(supervision, {
								kind: "green",
								target: latestPreCheckSnapshot.commitSha,
								snapshot: currentKey,
								started: checkStarted,
							});
						lastFreshFailedRunId = null;
						lastOutcome = "completed_already_green";
						lastRunId = currentWatermark.trainRunId;
						break;
					}

					const preRunHealth =
						currentStateCorruptedReason || currentLatestRun?.status === "failed"
							? await assessMainlineHealth({
									snapshot: latestPreCheckSnapshot,
									runtimeEnv: currentRuntimeEnv,
									watermark: currentWatermark,
									latestRun: currentLatestRun,
									stateIntegrityCorruptedReason: currentStateCorruptedReason,
								})
							: null;
					lastMainlineHealth = preRunHealth;

					if (!effectiveForceRerun) {
						const preRunSameTreeRedBlocked = Boolean(
							preRunHealth &&
								currentLatestRun?.status === "failed" &&
								currentLatestRun.targetTreeOid === latestPreCheckSnapshot.treeOid &&
								!preRunHealth.recoveryEligibility.bypassAlreadyFailedRecorded,
						);
						const failedMatch = isSnapshotAlreadyRecordedFailed({
							snapshot: latestPreCheckSnapshot,
							environmentKeySha256: currentRuntimeEnv.environmentKeySha256,
							webEnvironmentKeySha256: currentRuntimeEnv.webEnvironmentKeySha256,
							alert: currentAlert,
							latestRun: currentLatestRun,
							reverifyBudgetExhaustedForTree: preRunSameTreeRedBlocked,
						});
						if (failedMatch.matched && !preRunHealth?.recoveryEligibility.bypassAlreadyFailedRecorded) {
							trainOutput = null;
							verifiedWithoutRun = true;
							// 后续迭代在更新提交上命中已记录失败时清空旧提交的 lastFreshFailedRunId，防错派过时提交
							lastFreshFailedRunId = null;
							lastOutcome = "already_failed_recorded";
							lastRunId = failedMatch.runId;
							lastAlertPath = currentAlert ? paths.alertFilePath : lastAlertPath;
							break;
						}
					}

					const effectiveIgnoreIdleGate = hasUnconsumedPersistedIgnoreIdleGate(currentTriggerState);
					lastPreRunUsedIgnoreIdleGate = effectiveIgnoreIdleGate;
					const preRunEligibility = await evaluateDispatchGate({
						snapshot: latestPreCheckSnapshot,
						runtimeEnv: currentRuntimeEnv,
						watermark: currentWatermark,
						latestRun: currentLatestRun,
						health: preRunHealth,
						effectiveIgnoreIdleGate,
						effectiveForceRerun,
					});
					lastDispatchEligibility = preRunEligibility;
					if (!preRunEligibility.eligible) {
						// 准入计算期间若并发到达新的 --ignore-idle-gate 请求，立即重走本轮按人工豁免执行，绝不静默丢弃
						const stateAfterSample = await readTriggerState(paths.stateFilePath);
						if (!effectiveIgnoreIdleGate && hasUnconsumedPersistedIgnoreIdleGate(stateAfterSample)) {
							continue;
						}
						trainOutput = null;
						const deferOutcome = preRunEligibility.triggerDeferOutcome ?? "deferred_host_busy";
						iterationAbortOutcome = deferOutcome;
						lastOutcome = deferOutcome;
						break;
					}

					// 采样结束后发车前复核 baseRef：若 准入计算期间主线发生移动，重新针对最新提交执行快检与准入判定；
					// 若连续移动超过重试上限，按 fail-closed 延后而非对未经准入评估的新提交直接发车。
					const postSampleSnapshot = readBaseSnapshot();
					if (!postSampleSnapshot) {
						trainOutput = null;
						iterationAbortOutcome = "base_ref_unresolvable";
						lastOutcome = "base_ref_unresolvable";
						break;
					}
					if (
						postSampleSnapshot.commitSha !== latestPreCheckSnapshot.commitSha ||
						postSampleSnapshot.treeOid !== latestPreCheckSnapshot.treeOid
					) {
						if (postSampleBaseMoveRetries < 5) {
							postSampleBaseMoveRetries += 1;
							continue;
						}
						// 分支持续高速前移超出有界复核上限：以 deferred_pending_followup 退出本轮（不误报宿主繁忙、不反复抢锁），交由后续巡检跟进
						trainOutput = null;
						lastDispatchEligibility = null;
						iterationAbortOutcome = "deferred_pending_followup";
						lastOutcome = "deferred_pending_followup";
						deferFollowupBecauseCapReached = true;
						break;
					}

					executedRuntimeEnv = currentRuntimeEnv;
					const effectiveRedPolicy = resolveRedRecoveryPolicy(
						options.redRecoveryPolicy ?? readPolicyForDispatchGate()?.redRecoveryPolicy,
					);
					const isWeakZeroOfTwoReverify =
						!effectiveForceRerun &&
						(preRunHealth?.recoveryEligibility.signalStrength === "weak_verified_0_of_2_same_tree" ||
							preRunHealth?.recoveryEligibility.signalStrength === "bounded_clean_recheck") &&
						preRunHealth.recoveryEligibility.eligibleForPriorityReverify;
					let activeBudgetReservation: { snapshotKey: string; reservationId: string } | null = null;
					let budgetMarkedStarted = false;

					if (isWeakZeroOfTwoReverify && currentLatestRun) {
						const reservation = await reserveReverifyBudgetAttempt({
							gitCommonDirectory,
							baseRef: options.baseRef,
							platformKey: currentRuntimeEnv.platformKey,
							targetTreeOid: latestPreCheckSnapshot.treeOid,
							rootEnvironmentKeySha256: currentRuntimeEnv.environmentKeySha256,
							webEnvironmentKeySha256: currentRuntimeEnv.webEnvironmentKeySha256 ?? null,
							originFailureEventId: currentLatestRun.runId,
							maxAttempts: effectiveRedPolicy.zeroOfTwoMaxAttemptsPerSnapshot,
							stateRootDirectory: options.stateRootDirectory,
							env,
							nowMs: now(),
						});
						if (!reservation.reserved) {
							trainOutput = null;
							verifiedWithoutRun = true;
							lastFreshFailedRunId = null;
							lastOutcome = "already_failed_recorded";
							lastRunId = currentLatestRun.runId;
							lastAlertPath = currentAlert ? paths.alertFilePath : lastAlertPath;
							break;
						}
						activeBudgetReservation = {
							snapshotKey: reservation.snapshotKey,
							reservationId: reservation.reservationId,
						};
					}

					const resourcePriority: "normal" | "train_recovery" = preRunHealth?.recoveryEligibility
						.shouldUseTrainRecoveryPriority
						? "train_recovery"
						: "normal";

					let output: RunMainlineTestTrainWithAutoTriageOutput;
					// 只有实际尝试的这一代可以消费人工强制请求，排队和后来并入的请求仍受保护。
					const consumeForceAttempt = async () => {
						if (!effectiveForceRerun) return;
						await mutateTriggerStateAtomically(paths.stateLockDatabasePath, paths.stateFilePath, (current) =>
							current?.forceRerunRequested && current.requestGeneration <= consumedGeneration
								? { ...current, forceRerunRequested: false }
								: null,
						);
					};
					const dispatchAt = now();
					const recordOutcome = (
						kind: "interrupted" | "failed" | "green" | "environment_blocked",
						runId?: string,
					) =>
						observeTrainOutcome(supervision, {
							target: latestPreCheckSnapshot.commitSha,
							snapshot: currentKey,
							started: dispatchAt,
							runId,
							kind,
						});
					try {
						const automatic = !effectiveForceRerun && !effectiveIgnoreIdleGate;
						const ordinary =
							automatic &&
							!activeBudgetReservation &&
							(preRunEligibility.deltaEvaluationReason === "sufficient_delta" ||
								preRunEligibility.deltaEvaluationReason === "max_wait_elapsed");
						const fix =
							automatic && !ordinary && !activeBudgetReservation
								? preRunHealth?.recoveryEligibility.fixKey
								: undefined;
						const interval = preRunEligibility.appliedPolicy.minimumIntervalMinutes;
						output = await executeTrain({
							targetCommitRef: latestPreCheckSnapshot.commitSha,
							automatic,
							ordinaryIntervalMinutes: ordinary ? interval : undefined,
							repositoryPath: canonicalRepoRoot,
							baseRef: options.baseRef,
							workspaceId: options.workspaceId,
							resourcePriority,
							retryTarget: currentRetry && currentRetry.attempts <= 3 ? currentRetry.target : undefined,
							...(activeBudgetReservation || ordinary || fix
								? {
										onLockAcquiredTargetResolved: async ({
											runId,
											targetTreeOid,
											rootEnvironmentKeySha256,
											webEnvironmentKeySha256,
										}) => {
											if (!activeBudgetReservation)
												return {
													proceed: await recordDispatchStart(
														supervision,
														runId,
														now(),
														interval,
														currentKey,
														fix,
													),
												};
											// 拿到真实列车锁后复核目标树与环境指纹仍匹配预留快照；若漂移或预算置 started 失败则拒绝带错误预算继续执行
											const lockedMatchesReserved =
												targetTreeOid === latestPreCheckSnapshot.treeOid &&
												rootEnvironmentKeySha256 === currentRuntimeEnv.environmentKeySha256 &&
												(!currentRuntimeEnv.webEnvironmentKeySha256 ||
													webEnvironmentKeySha256 === currentRuntimeEnv.webEnvironmentKeySha256);
											if (!lockedMatchesReserved) {
												await releaseReverifyBudgetReservation({
													gitCommonDirectory,
													baseRef: options.baseRef,
													platformKey: currentRuntimeEnv.platformKey,
													snapshotKey: activeBudgetReservation.snapshotKey,
													reservationId: activeBudgetReservation.reservationId,
													stateRootDirectory: options.stateRootDirectory,
													env,
													nowMs: now(),
												}).catch(() => {});
												return { proceed: false };
											}
											const marked = await markReverifyBudgetStarted({
												gitCommonDirectory,
												baseRef: options.baseRef,
												platformKey: currentRuntimeEnv.platformKey,
												snapshotKey: activeBudgetReservation.snapshotKey,
												reservationId: activeBudgetReservation.reservationId,
												runId,
												stateRootDirectory: options.stateRootDirectory,
												env,
												nowMs: now(),
											});
											if (!marked) {
												return { proceed: false };
											}
											budgetMarkedStarted = true;
											return { proceed: true };
										},
									}
								: {}),
							stateRootDirectory: options.stateRootDirectory,
							receiptStoreRootDirectory: options.receiptStoreRootDirectory,
							env,
						});
					} catch (execError) {
						if (activeBudgetReservation) {
							await concludeReverifyBudgetAttempt({
								gitCommonDirectory,
								baseRef: options.baseRef,
								platformKey: currentRuntimeEnv.platformKey,
								snapshotKey: activeBudgetReservation.snapshotKey,
								reservationId: activeBudgetReservation.reservationId,
								outcome: "interrupted",
								runId: null,
								stateRootDirectory: options.stateRootDirectory,
								env,
								nowMs: now(),
							}).catch(() => {});
						}
						await consumeForceAttempt();
						await recordOutcome("interrupted");
						throw execError;
					}

					if (output.result.outcome === "already_running" && output.result.preconditionAborted) {
						if (activeBudgetReservation && !budgetMarkedStarted) {
							await releaseReverifyBudgetReservation({
								gitCommonDirectory,
								baseRef: options.baseRef,
								platformKey: currentRuntimeEnv.platformKey,
								snapshotKey: activeBudgetReservation.snapshotKey,
								reservationId: activeBudgetReservation.reservationId,
								stateRootDirectory: options.stateRootDirectory,
								env,
								nowMs: now(),
							}).catch(() => {});
						}
						if (postSampleBaseMoveRetries < 5) {
							postSampleBaseMoveRetries += 1;
							continue;
						}
						trainOutput = null;
						iterationAbortOutcome = "deferred_pending_followup";
						lastOutcome = "deferred_pending_followup";
						deferFollowupBecauseCapReached = true;
						break;
					}
					if (output.result.outcome === "environment_blocked") {
						// 缺宿主工具不是质量结论：释放复验预算，不写告警、不派修，也不消费待办，工具补齐后下次触发照常重跑
						if (activeBudgetReservation && !budgetMarkedStarted) {
							await releaseReverifyBudgetReservation({
								gitCommonDirectory,
								baseRef: options.baseRef,
								platformKey: currentRuntimeEnv.platformKey,
								snapshotKey: activeBudgetReservation.snapshotKey,
								reservationId: activeBudgetReservation.reservationId,
								stateRootDirectory: options.stateRootDirectory,
								env,
								nowMs: now(),
							}).catch(() => {});
						}
						await consumeForceAttempt();
						if (options.deps?.executeTrain) await recordOutcome("environment_blocked");
						missingHostTools = output.result.missingHostTools;
						trainOutput = null;
						iterationAbortOutcome = "environment_blocked";
						lastOutcome = "environment_blocked";
						break;
					}
					if ("runRecord" in output.result) {
						if (activeBudgetReservation) {
							// 兼容自定义 mock executeTrain 未触发 onLockAcquiredTargetResolved 的场景：先补记 started 再落终态
							if (!budgetMarkedStarted) {
								await markReverifyBudgetStarted({
									gitCommonDirectory,
									baseRef: options.baseRef,
									platformKey: currentRuntimeEnv.platformKey,
									snapshotKey: activeBudgetReservation.snapshotKey,
									reservationId: activeBudgetReservation.reservationId,
									runId: output.result.runRecord.runId,
									stateRootDirectory: options.stateRootDirectory,
									env,
									nowMs: now(),
								}).catch(() => {});
							}
							await concludeReverifyBudgetAttempt({
								gitCommonDirectory,
								baseRef: options.baseRef,
								platformKey: currentRuntimeEnv.platformKey,
								snapshotKey: activeBudgetReservation.snapshotKey,
								reservationId: activeBudgetReservation.reservationId,
								outcome:
									output.result.outcome === "aborted"
										? "interrupted"
										: output.result.outcome === "failed"
											? "failed"
											: "passed",
								runId: output.result.runRecord.runId,
								stateRootDirectory: options.stateRootDirectory,
								env,
								nowMs: now(),
							}).catch(() => {});
						}
						const liveSlot = options.deps?.executeTrain
							? null
							: await readPlatformMainlineTrainWatermark(supervision);
						if (
							output.result.superseded ||
							(output.result.outcome !== "aborted" &&
								liveSlot &&
								liveSlot.latestRunId !== output.result.runRecord.runId)
						) {
							iterationAbortOutcome = "deferred_pending_followup";
							lastOutcome = iterationAbortOutcome;
							deferFollowupBecauseCapReached = true;
							break;
						}
						if (output.result.outcome === "aborted" || output.result.interrupted) {
							await consumeForceAttempt();
							const run = output.result.runRecord;
							if (options.deps?.executeTrain) await recordOutcome("interrupted", run.runId);
							lastRunId = run.runId;
							runsExecuted += 1;
							iterationAbortOutcome = "interrupted";
							lastOutcome = "interrupted";
							break;
						}
						if (options.deps?.executeTrain)
							await recordOutcome(
								output.result.outcome === "failed" ? "failed" : "green",
								output.result.runRecord.runId,
							);
						trainOutput = output;
						break;
					}
					if (activeBudgetReservation && !budgetMarkedStarted) {
						await releaseReverifyBudgetReservation({
							gitCommonDirectory,
							baseRef: options.baseRef,
							platformKey: currentRuntimeEnv.platformKey,
							snapshotKey: activeBudgetReservation.snapshotKey,
							reservationId: activeBudgetReservation.reservationId,
							stateRootDirectory: options.stateRootDirectory,
							env,
							nowMs: now(),
						}).catch(() => {});
					}
					if (output.result.outcome === "already_running" && output.result.coordinationDeferred) {
						coordinationDeferred = output.result.coordinationDeferred;
						iterationAbortOutcome = "deferred_pending_followup";
						lastOutcome = iterationAbortOutcome;
						deferFollowupBecauseCapReached = true;
						break;
					}
					if (alreadyRunningWaitedMs >= maxAlreadyRunningWaitMs) {
						trainOutput = null;
						iterationAbortOutcome = "already_running_wait_exhausted";
						lastOutcome = "already_running_wait_exhausted";
						break;
					}
					await sleep(alreadyRunningBackoffMs);
					alreadyRunningWaitedMs += alreadyRunningBackoffMs;
				}

				if (
					monitor &&
					(coordinationDeferred ||
						iterationAbortOutcome === "deferred_minimal_delta" ||
						(verifiedWithoutRun && !verifiedAlreadyGreen))
				) {
					await observeTrainOutcome(supervision, {
						kind: "settled",
						target: initialSnapshot.commitSha,
						snapshot: snapshotKey(initialSnapshot, initialRuntimeEnv),
						started: coordinatorStarted,
					});
				}
				if (iterationAbortOutcome !== null) {
					// 本轮未实际完成验证或因增量门控延后时绝不提前推进 lastConsumedGeneration，保留未消费待办且不写告警；
					// 使用本轮局部中止标志而非跨外层循环残留的 lastOutcome，防止释锁重抢锁后吞掉新执行的 trainOutput。
					break;
				}

				if (trainOutput) {
					runsExecuted += 1;
					const trainResult = trainOutput.result;
					if ("runRecord" in trainResult) {
						lastRunId = trainResult.runRecord.runId;
						lastTriage = trainOutput.triage;
						// 同步为 runner 实际验证的 targetCommitSha，避免窗口边界失败时对同一提交重复重跑
						latestObservedBaseSha = trainResult.runRecord.targetCommitSha;
						if (trainResult.outcome === "failed") {
							lastOutcome = "completed_failed";
							lastFreshFailedRunId = trainResult.runRecord.runId;
							const alertRecord: MainlineTrainAlertRecord = {
								schemaVersion: 1,
								status: "open",
								baseRef: options.baseRef,
								platformKey: initialRuntimeEnv.platformKey,
								runId: trainResult.runRecord.runId,
								targetCommitSha: trainResult.runRecord.targetCommitSha,
								targetTreeOid: trainResult.runRecord.targetTreeOid,
								environmentKeySha256: trainResult.runRecord.environmentKeySha256,
								webEnvironmentKeySha256: executedRuntimeEnv.webEnvironmentKeySha256 ?? null,
								failingTestFiles: [...trainResult.runRecord.failingTestFiles],
								triageReportPath: trainOutput.triage?.reportPath ?? trainResult.runRecord.triageReportPath,
								remediationAction: trainOutput.triage?.remediationAction ?? null,
								remediationReason: trainOutput.triage?.remediationReason ?? null,
								failedRunConcludedAtIso: trainResult.runRecord.concludedAtIso,
								updatedAtIso: new Date(now()).toISOString(),
								resolvedByRunId: null,
							};
							await mutateAlertRecordAtomically(
								paths.alertStateLockDatabasePath,
								paths.alertFilePath,
								(current) => {
									// 若运行器先公布 latestRunId 后并发巡检已为同一 runId 补建告警并完成派单或已被解警，
									// 保留其既有状态与 remediationDispatch，绝不清空已登记的尝试次数与回执
									if (current && current.runId === alertRecord.runId) {
										if (current.status === "resolved") return null;
										// 若先前并发巡检在归因完成前（remediationAction=null）写下了过早的 escalated，而现在真实归因已出结论，
										// 清除陈旧无归因回执以便按真实归因结论重新派单！
										const supersededPreTriagePlaceholder =
											current.remediationAction === null && alertRecord.remediationAction !== null;
										return {
											...alertRecord,
											...(!supersededPreTriagePlaceholder && current.remediationDispatch
												? { remediationDispatch: current.remediationDispatch }
												: {}),
										} satisfies MainlineTrainAlertRecord;
									}
									return alertRecord;
								},
								writeAlertRecord,
							);
							lastAlertPath = paths.alertFilePath;
						} else {
							lastOutcome =
								trainResult.outcome === "already_green" ? "completed_already_green" : "completed_passed";
							lastFreshFailedRunId = null;
							const greenConcludedMs = Date.parse(trainResult.runRecord.concludedAtIso);
							const resolved = await mutateAlertRecordAtomically(
								paths.alertStateLockDatabasePath,
								paths.alertFilePath,
								(prevAlert) => {
									if (!prevAlert || prevAlert.status !== "open") return null;
									// 使用不可变的 failedRunConcludedAtIso（绝不用会随对账刷新的 updatedAtIso）保护晚于本趟绿灯落盘的新红灯
									if (
										prevAlert.targetCommitSha !== trainResult.runRecord.targetCommitSha &&
										prevAlert.failedRunConcludedAtIso
									) {
										const prevFailedMs = Date.parse(prevAlert.failedRunConcludedAtIso);
										if (
											Number.isFinite(prevFailedMs) &&
											Number.isFinite(greenConcludedMs) &&
											prevFailedMs > greenConcludedMs
										) {
											return null;
										}
									}
									return {
										...prevAlert,
										status: "resolved",
										updatedAtIso: new Date(now()).toISOString(),
										resolvedByRunId: trainResult.runRecord.runId,
									} satisfies MainlineTrainAlertRecord;
								},
								writeAlertRecord,
							);
							if (resolved.updated) {
								lastAlertPath = paths.alertFilePath;
							}
						}
					}
				}

				// 5. 持短锁原子推进 lastConsumedGeneration（绝不覆盖并发新写入的 requestGeneration 与 mid-run forceRerun！）
				if (trainOutput || verifiedWithoutRun) {
					const shouldClearForceRerun = trainOutput !== null || verifiedAlreadyGreen;
					await mutateTriggerStateAtomically(paths.stateLockDatabasePath, paths.stateFilePath, (current) => {
						if (!current) return null;
						const updatedConsumed = Math.max(current.lastConsumedGeneration, consumedGeneration);
						const nextForceRerunRequested =
							shouldClearForceRerun && current.requestGeneration <= consumedGeneration
								? false
								: current.forceRerunRequested;
						const nextIgnoreIdleGateRequested =
							current.requestGeneration <= consumedGeneration ? false : current.ignoreIdleGateRequested;
						if (
							updatedConsumed === current.lastConsumedGeneration &&
							nextForceRerunRequested === current.forceRerunRequested &&
							nextIgnoreIdleGateRequested === current.ignoreIdleGateRequested
						) {
							return null;
						}
						return {
							...current,
							lastConsumedGeneration: updatedConsumed,
							...(nextForceRerunRequested !== undefined ? { forceRerunRequested: nextForceRerunRequested } : {}),
							...(nextIgnoreIdleGateRequested !== undefined
								? { ignoreIdleGateRequested: nextIgnoreIdleGateRequested }
								: {}),
						};
					});
				}

				if (dedicated && trainOutput) {
					// 周期刷新可能已收到更新，联网失败仍须复查本地快照和代次。执行器会独立在线核验。
					const warning = await (options.deps?.refreshAfterTrain ?? refreshAfterTrain)(
						canonicalRepoRoot,
						options.baseRef,
					);
					refreshWarning = warning?.message ?? refreshWarning;
					refreshBlocked = warning?.blocked ?? false;
				}
				const postRunSnapshot = readBaseSnapshot();
				const postRunState = await readTriggerState(paths.stateFilePath);
				const baseMovedDuringRun = postRunSnapshot !== null && postRunSnapshot.commitSha !== latestObservedBaseSha;
				const newerGenerationArrived = postRunState !== null && postRunState.requestGeneration > consumedGeneration;

				if (!baseMovedDuringRun && !newerGenerationArrived) {
					break;
				}

				if (postRunSnapshot) {
					latestObservedBaseSha = postRunSnapshot.commitSha;
					const postRuntimeEnv = readCurrentRuntimeEnv();
					const effectiveForceRerunPostRun = hasUnconsumedPersistedForceRerun(postRunState);
					const postPlatformState = await readPlatformStateStrict(
						initialRuntimeEnv.platformKey,
						postRunSnapshot.commitSha,
					);
					const postWatermark = postPlatformState.watermark;
					const postLatestRun = postPlatformState.latestRun;
					const postStateCorruptedReason = postPlatformState.corruptedReason;
					const postAlert = await readMainlineTrainAlertRecord(paths.alertFilePath);
					const postAlreadyGreen =
						!postStateCorruptedReason &&
						postWatermark !== null &&
						isWatermarkAlreadyGreenForSnapshot({
							watermark: postWatermark,
							snapshot: postRunSnapshot,
							environmentKeySha256: postRuntimeEnv.environmentKeySha256,
							webEnvironmentKeySha256: postRuntimeEnv.webEnvironmentKeySha256,
							verifyWebReceipt,
						}) &&
						postLatestRun?.status !== "failed";
					if (postAlreadyGreen) {
						lastFreshFailedRunId = null;
						if (
							await resolveStaleOpenAlertIfNeeded(postAlert, postWatermark.trainRunId, {
								commitSha: postWatermark.lastGreenCommitSha,
								verifiedAtIso: postWatermark.verifiedAtIso,
							})
						) {
							lastAlertPath = paths.alertFilePath;
						}
					}
					const postHealth =
						postLatestRun?.status === "failed"
							? await assessMainlineHealth({
									snapshot: postRunSnapshot,
									runtimeEnv: postRuntimeEnv,
									watermark: postWatermark,
									latestRun: postLatestRun,
									stateIntegrityCorruptedReason: postStateCorruptedReason,
								})
							: null;
					const postSameTreeRedBlocked = Boolean(
						postHealth &&
							postLatestRun?.status === "failed" &&
							postLatestRun.targetTreeOid === postRunSnapshot.treeOid &&
							!postHealth.recoveryEligibility.bypassAlreadyFailedRecorded,
					);
					const postFailedMatch = !effectiveForceRerunPostRun
						? isSnapshotAlreadyRecordedFailed({
								snapshot: postRunSnapshot,
								environmentKeySha256: postRuntimeEnv.environmentKeySha256,
								webEnvironmentKeySha256: postRuntimeEnv.webEnvironmentKeySha256,
								alert: postAlert,
								latestRun: postLatestRun,
								reverifyBudgetExhaustedForTree: postSameTreeRedBlocked,
							})
						: { matched: false, runId: null };
					const postAlreadyFailed =
						postFailedMatch.matched && !postHealth?.recoveryEligibility.bypassAlreadyFailedRecorded;

					if (postAlreadyGreen || postAlreadyFailed) {
						// 无论上一轮是绿灯通过还是旧提交红灯，只要新提交命中已记录失败且不同于本轮新落盘 runId，均切换为 already_failed_recorded
						if (postAlreadyFailed && postFailedMatch.runId && postFailedMatch.runId !== lastFreshFailedRunId) {
							lastFreshFailedRunId = null;
							lastOutcome = "already_failed_recorded";
							lastRunId = postFailedMatch.runId;
						}
						if (postRunState && postRunState.lastConsumedGeneration < postRunState.requestGeneration) {
							await advanceConsumedGenerationAfterVerifiedNoop({
								stateLockDatabasePath: paths.stateLockDatabasePath,
								stateFilePath: paths.stateFilePath,
								targetGeneration: postRunState.requestGeneration,
								verifiedCommitSha: postRunSnapshot.commitSha,
								clearForceRerun: postAlreadyGreen,
							});
						}
						break;
					}
				}

				if (refreshBlocked || runsExecuted >= maxConsecutiveRuns) {
					requestImmediateFollowup = dedicated && !refreshBlocked;
					await persistPendingFollowupGeneration({
						stateLockDatabasePath: paths.stateLockDatabasePath,
						stateFilePath: paths.stateFilePath,
						observedBaseSha: latestObservedBaseSha,
						now,
						followupDebounceMs,
					});
					lastOutcome = "deferred_pending_followup";
					deferFollowupBecauseCapReached = true;
					break;
				}

				isFollowupIteration = true;
			}
		} catch (error) {
			coordinatorFailure = { error };
		} finally {
			await rm(ownerPath, { force: true }).catch(() => {});
			await lockResult.release();
		}

		if (coordinatorFailure) {
			// 接续时基线复核或执行异常，不得跳过前一趟已记录的红灯。
			if (dedicated && lastFreshFailedRunId) {
				try {
					await finalizeAfterCoordinatorExit();
				} catch (error) {
					throw new AggregateError([coordinatorFailure.error, error], "列车接续和前趟告警派修均失败", {
						cause: coordinatorFailure.error,
					});
				}
			}
			throw coordinatorFailure.error;
		}

		// 6. 释锁后双重复检（消除释放内核锁关闭窗口的 TOCTOU 丢触发；遇终端异常态立即退出防空转；
		//    若因增量延后但释放锁前并发到达了未消费的 --ignore-idle-gate 请求，须重新抢锁将其消费，其余延后立即退出）
		if (
			deferFollowupBecauseCapReached ||
			lastOutcome === "interrupted" ||
			lastOutcome === "retry_backoff" ||
			lastOutcome === "already_running_wait_exhausted" ||
			lastOutcome === "environment_blocked" ||
			lastOutcome === "base_ref_unresolvable"
		) {
			break;
		}
		const stateAfterUnlock = await readTriggerState(paths.stateFilePath);
		if (
			isDeferredDispatchOutcome(lastOutcome) &&
			(lastPreRunUsedIgnoreIdleGate || !hasUnconsumedPersistedIgnoreIdleGate(stateAfterUnlock))
		) {
			break;
		}
		const snapshotAfterUnlock = readBaseSnapshot();
		if (!snapshotAfterUnlock) {
			break;
		}
		const hasPendingAfterUnlock =
			stateAfterUnlock !== null && stateAfterUnlock.lastConsumedGeneration < stateAfterUnlock.requestGeneration;
		const baseMovedAfterUnlock = snapshotAfterUnlock.commitSha !== latestObservedBaseSha;

		if (!hasPendingAfterUnlock && !baseMovedAfterUnlock) {
			break;
		}
		latestObservedBaseSha = snapshotAfterUnlock.commitSha;
		const runtimeEnvAfterUnlock = readCurrentRuntimeEnv();
		const effectiveForceRerunAfterUnlock = hasUnconsumedPersistedForceRerun(stateAfterUnlock);
		const unlockPlatformState = await readPlatformStateStrict(
			initialRuntimeEnv.platformKey,
			snapshotAfterUnlock.commitSha,
		);
		const watermarkAfterUnlock = unlockPlatformState.watermark;
		const latestRunAfterUnlock = unlockPlatformState.latestRun;
		const unlockStateCorruptedReason = unlockPlatformState.corruptedReason;
		const alertAfterUnlock = await readMainlineTrainAlertRecord(paths.alertFilePath);
		const alreadyGreenAfterUnlock =
			!unlockStateCorruptedReason &&
			watermarkAfterUnlock !== null &&
			isWatermarkAlreadyGreenForSnapshot({
				watermark: watermarkAfterUnlock,
				snapshot: snapshotAfterUnlock,
				environmentKeySha256: runtimeEnvAfterUnlock.environmentKeySha256,
				webEnvironmentKeySha256: runtimeEnvAfterUnlock.webEnvironmentKeySha256,
				verifyWebReceipt,
			}) &&
			latestRunAfterUnlock?.status !== "failed";
		if (alreadyGreenAfterUnlock) {
			lastFreshFailedRunId = null;
			if (
				await resolveStaleOpenAlertIfNeeded(alertAfterUnlock, watermarkAfterUnlock.trainRunId, {
					commitSha: watermarkAfterUnlock.lastGreenCommitSha,
					verifiedAtIso: watermarkAfterUnlock.verifiedAtIso,
				})
			) {
				lastAlertPath = paths.alertFilePath;
			}
			if (hasPendingAfterUnlock && stateAfterUnlock) {
				await advanceConsumedGenerationAfterVerifiedNoop({
					stateLockDatabasePath: paths.stateLockDatabasePath,
					stateFilePath: paths.stateFilePath,
					targetGeneration: stateAfterUnlock.requestGeneration,
					verifiedCommitSha: snapshotAfterUnlock.commitSha,
					clearForceRerun: true,
				});
			}
			break;
		}
		const unlockHealth =
			latestRunAfterUnlock?.status === "failed"
				? await assessMainlineHealth({
						snapshot: snapshotAfterUnlock,
						runtimeEnv: runtimeEnvAfterUnlock,
						watermark: watermarkAfterUnlock,
						latestRun: latestRunAfterUnlock,
						stateIntegrityCorruptedReason: unlockStateCorruptedReason,
					})
				: null;
		const unlockSameTreeRedBlocked = Boolean(
			unlockHealth &&
				latestRunAfterUnlock?.status === "failed" &&
				latestRunAfterUnlock.targetTreeOid === snapshotAfterUnlock.treeOid &&
				!unlockHealth.recoveryEligibility.bypassAlreadyFailedRecorded,
		);
		const unlockFailedMatch = !effectiveForceRerunAfterUnlock
			? isSnapshotAlreadyRecordedFailed({
					snapshot: snapshotAfterUnlock,
					environmentKeySha256: runtimeEnvAfterUnlock.environmentKeySha256,
					webEnvironmentKeySha256: runtimeEnvAfterUnlock.webEnvironmentKeySha256,
					alert: alertAfterUnlock,
					latestRun: latestRunAfterUnlock,
					reverifyBudgetExhaustedForTree: unlockSameTreeRedBlocked,
				})
			: { matched: false, runId: null };
		if (unlockFailedMatch.matched && !unlockHealth?.recoveryEligibility.bypassAlreadyFailedRecorded) {
			if (unlockFailedMatch.runId && unlockFailedMatch.runId !== lastFreshFailedRunId) {
				lastFreshFailedRunId = null;
				lastOutcome = "already_failed_recorded";
				lastRunId = unlockFailedMatch.runId;
			}
			if (hasPendingAfterUnlock && stateAfterUnlock) {
				await advanceConsumedGenerationAfterVerifiedNoop({
					stateLockDatabasePath: paths.stateLockDatabasePath,
					stateFilePath: paths.stateFilePath,
					targetGeneration: stateAfterUnlock.requestGeneration,
					verifiedCommitSha: snapshotAfterUnlock.commitSha,
					clearForceRerun: false,
				});
			}
			break;
		}
		if (refreshBlocked || runsExecuted >= maxConsecutiveRuns) {
			requestImmediateFollowup = dedicated && !refreshBlocked;
			await persistPendingFollowupGeneration({
				stateLockDatabasePath: paths.stateLockDatabasePath,
				stateFilePath: paths.stateFilePath,
				observedBaseSha: latestObservedBaseSha,
				now,
				followupDebounceMs,
			});
			lastOutcome = "deferred_pending_followup";
			break;
		}
	}

	const finalRemediationDispatch = await finalizeAfterCoordinatorExit();

	return {
		evaluatedAtIso: new Date(now()).toISOString(),
		outcome: lastOutcome,
		...(coordinationDeferred ? { coordinationDeferred } : {}),
		...(requestImmediateFollowup ? { requestImmediateFollowup } : {}),
		...(refreshWarning ? { refreshWarning } : {}),
		baseRef: options.baseRef,
		platformKey: initialRuntimeEnv.platformKey,
		observedBaseSha: latestObservedBaseSha,
		runsExecuted,
		lastRunId,
		alertPath: lastAlertPath,
		triage: lastTriage,
		remediationDispatch: finalRemediationDispatch,
		...(missingHostTools.length > 0 ? { missingHostTools } : {}),
		dispatchEligibility: lastDispatchEligibility,
		...(lastMainlineHealth ? { mainlineHealth: lastMainlineHealth } : {}),
		stateFilePath: paths.stateFilePath,
	};
}
