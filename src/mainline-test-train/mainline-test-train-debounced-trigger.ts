import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";

import {
	computeValidationRuntimeEnvironment,
	resolveGitCommonDirectory,
	sharedValidationReceiptSchema,
} from "../validation-cache/shared-validation-receipt-store";
import { acquireSqliteKernelLock } from "../validation-cache/sqlite-kernel-lock";
import { tryRunGit, writeJsonAtomically } from "../validation-cache/validation-cache-io";
import {
	type MainlineTrainRunRecord,
	type PlatformGreenWatermark,
	readMainlineTrainRunRecord,
	readPlatformMainlineTrainWatermark,
	resolveMainlineTestTrainRepoStateDirectory,
} from "./mainline-test-train-watermark-store";
import {
	type AutoTriageSummary,
	type RunMainlineTestTrainWithAutoTriageOutput,
	runMainlineTestTrainWithAutoTriage,
} from "./run-mainline-test-train-with-auto-triage";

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
	reason?: string;
	workspaceId?: string | null;
	dryRun?: boolean;
	stateRootDirectory?: string;
	receiptStoreRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	deps?: {
		now?: () => number;
		sleep?: (ms: number) => Promise<void>;
		readBaseSnapshot?: () => BaseRefCommitSnapshot | null;
		readRuntimeEnvironment?: () => DebouncedTriggerRuntimeEnvironment;
		readWatermark?: (platformKey: string) => Promise<PlatformGreenWatermark | null>;
		readLatestRun?: (platformKey: string) => Promise<MainlineTrainRunRecord | null>;
		verifyWebReceiptEnvironmentMatches?: (
			watermark: PlatformGreenWatermark,
			expectedWebEnvKeySha256: string,
		) => boolean;
		acquireCoordinatorLock?: (lockDatabasePath: string) => Promise<DebouncedTriggerLockAcquisition>;
		executeTrain?: (input: {
			repositoryPath: string;
			baseRef: string;
			workspaceId?: string | null;
			stateRootDirectory?: string;
			receiptStoreRootDirectory?: string;
			env?: NodeJS.ProcessEnv;
		}) => Promise<RunMainlineTestTrainWithAutoTriageOutput>;
	};
}

export interface DebouncedTrainTriggerResult {
	outcome:
		| "already_green"
		| "already_failed_recorded"
		| "dry_run_would_schedule"
		| "coalesced_into_active_coordinator"
		| "completed_passed"
		| "completed_already_green"
		| "completed_failed"
		| "deferred_pending_followup"
		| "already_running_wait_exhausted"
		| "base_ref_unresolvable";
	baseRef: string;
	platformKey: string;
	observedBaseSha: string | null;
	runsExecuted: number;
	lastRunId: string | null;
	alertPath: string | null;
	triage: AutoTriageSummary | null;
	stateFilePath: string;
}

export function resolveCanonicalMainRepositoryRoot(repoRoot: string, gitCommonDirectory: string): string {
	return basename(gitCommonDirectory) === ".git" ? dirname(gitCommonDirectory) : resolve(repoRoot);
}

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

	const hasTriggerScript = programArgs.some((arg) => basename(arg) === "trigger-mainline-test-train-debounced.ts");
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
	const safePlatformHash = createHash("sha256").update(options.platformKey, "utf8").digest("hex").slice(0, 12);
	const safePlatformPrefix = options.platformKey.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 48);
	const trainOwnerPath = join(paths.repoStateDir, "locks", `${safePlatformPrefix}-${safePlatformHash}.owner.json`);

	for (const candidatePath of [trainOwnerPath, paths.ownerSidecarPath]) {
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
	env?: NodeJS.ProcessEnv,
): BaseRefCommitSnapshot | null {
	const commitSha =
		tryRunGit(repositoryPath, ["rev-parse", "--verify", `refs/heads/${baseRef}^{commit}`], env) ??
		tryRunGit(repositoryPath, ["rev-parse", "--verify", `${baseRef}^{commit}`], env);
	if (!commitSha) return null;
	const treeOid = tryRunGit(repositoryPath, ["rev-parse", "--verify", `${commitSha}^{tree}`], env);
	if (!treeOid) return null;
	return { commitSha, treeOid };
}

async function readTriggerState(stateFilePath: string): Promise<DebouncedTriggerState | null> {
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

async function readAlertRecord(alertFilePath: string): Promise<MainlineTrainAlertRecord | null> {
	if (!existsSync(alertFilePath)) return null;
	try {
		const parsed = mainlineTrainAlertRecordSchema.safeParse(JSON.parse(await readFile(alertFilePath, "utf8")));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function defaultVerifyWebReceiptEnvironmentMatches(
	watermark: PlatformGreenWatermark,
	expectedWebEnvKeySha256: string,
): boolean {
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

function isWatermarkAlreadyGreenForSnapshot(options: {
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

function isSnapshotAlreadyRecordedFailed(options: {
	snapshot: BaseRefCommitSnapshot;
	environmentKeySha256: string;
	webEnvironmentKeySha256: string | null | undefined;
	alert: MainlineTrainAlertRecord | null;
	latestRun: MainlineTrainRunRecord | null;
}): { matched: boolean; runId: string | null } {
	const { snapshot, environmentKeySha256, webEnvironmentKeySha256, alert, latestRun } = options;
	if (
		latestRun &&
		latestRun.status === "failed" &&
		latestRun.targetCommitSha === snapshot.commitSha &&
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
		alert.targetCommitSha === snapshot.commitSha &&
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
		if (nextConsumed === current.lastConsumedGeneration && nextForceRerunRequested === current.forceRerunRequested) {
			return null;
		}
		return {
			...current,
			lastConsumedGeneration: nextConsumed,
			...(nextForceRerunRequested !== undefined ? { forceRerunRequested: nextForceRerunRequested } : {}),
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

	const verifyWebReceipt =
		options.deps?.verifyWebReceiptEnvironmentMatches ?? defaultVerifyWebReceiptEnvironmentMatches;

	const paths = resolveDebouncedTriggerPaths({
		gitCommonDirectory,
		baseRef: options.baseRef,
		platformKey: initialRuntimeEnv.platformKey,
		stateRootDirectory: options.stateRootDirectory,
		env,
	});

	const resolveStaleOpenAlertIfNeeded = async (
		alert: MainlineTrainAlertRecord | null,
		resolvedByRunId: string,
	): Promise<boolean> => {
		if (options.dryRun || !alert || alert.status !== "open") return false;
		await writeJsonAtomically(paths.alertFilePath, {
			...alert,
			status: "resolved",
			updatedAtIso: new Date(now()).toISOString(),
			resolvedByRunId,
		} satisfies MainlineTrainAlertRecord);
		return true;
	};

	const readBaseSnapshot =
		options.deps?.readBaseSnapshot ??
		(() => readBaseRefCommitSnapshotDefault(canonicalRepoRoot, options.baseRef, env));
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
	const acquireCoordinatorLock =
		options.deps?.acquireCoordinatorLock ?? ((lockDatabasePath: string) => acquireSqliteKernelLock(lockDatabasePath));
	const executeTrain =
		options.deps?.executeTrain ??
		((input) =>
			runMainlineTestTrainWithAutoTriage({
				repositoryPath: input.repositoryPath,
				baseRef: input.baseRef,
				workspaceId: input.workspaceId,
				autoTriage: true,
				stateRootDirectory: input.stateRootDirectory,
				receiptStoreRootDirectory: input.receiptStoreRootDirectory,
				env: input.env,
			}));

	const debounceMs = Math.max(0, Math.round((options.debounceSeconds ?? DEFAULT_DEBOUNCE_SECONDS) * 1000));
	const maxDebounceMs = Math.max(
		debounceMs,
		Math.round((options.maxDebounceSeconds ?? DEFAULT_MAX_DEBOUNCE_SECONDS) * 1000),
	);
	const followupDebounceMs = Math.max(
		0,
		Math.round((options.followupDebounceSeconds ?? DEFAULT_FOLLOWUP_DEBOUNCE_SECONDS) * 1000),
	);
	const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
	const alreadyRunningBackoffMs = Math.max(10, options.alreadyRunningBackoffMs ?? DEFAULT_ALREADY_RUNNING_BACKOFF_MS);
	const maxAlreadyRunningWaitMs = Math.max(
		alreadyRunningBackoffMs,
		options.maxAlreadyRunningWaitMs ?? DEFAULT_MAX_ALREADY_RUNNING_WAIT_MS,
	);
	const maxConsecutiveRuns = Math.max(1, options.maxConsecutiveRuns ?? DEFAULT_MAX_CONSECUTIVE_RUNS);
	const forceRerunFailed = Boolean(options.forceRerunFailed);
	const triggerReason = options.reason?.trim() || "manual-trigger";

	// 1. 入口 <50ms 快速短路：校验已绿（root+web 环境）与同提交已失败（防红灯期无限重跑风暴）
	const initialSnapshot = readBaseSnapshot();
	if (!initialSnapshot) {
		return {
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

	const initialWatermark = await readWatermark(initialRuntimeEnv.platformKey);
	const initialLatestRun = await readLatestRun(initialRuntimeEnv.platformKey);
	const initialAlert = await readAlertRecord(paths.alertFilePath);

	if (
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
		const resolvedStaleAlert = await resolveStaleOpenAlertIfNeeded(initialAlert, initialWatermark.trainRunId);
		return {
			outcome: "already_green",
			baseRef: options.baseRef,
			platformKey: initialRuntimeEnv.platformKey,
			observedBaseSha: initialSnapshot.commitSha,
			runsExecuted: 0,
			lastRunId: initialWatermark.trainRunId,
			alertPath: resolvedStaleAlert ? paths.alertFilePath : null,
			triage: null,
			stateFilePath: paths.stateFilePath,
		};
	}

	if (!forceRerunFailed) {
		const failedMatch = isSnapshotAlreadyRecordedFailed({
			snapshot: initialSnapshot,
			environmentKeySha256: initialRuntimeEnv.environmentKeySha256,
			webEnvironmentKeySha256: initialRuntimeEnv.webEnvironmentKeySha256,
			alert: initialAlert,
			latestRun: initialLatestRun,
		});
		if (failedMatch.matched) {
			return {
				outcome: "already_failed_recorded",
				baseRef: options.baseRef,
				platformKey: initialRuntimeEnv.platformKey,
				observedBaseSha: initialSnapshot.commitSha,
				runsExecuted: 0,
				lastRunId: failedMatch.runId,
				alertPath: initialAlert ? paths.alertFilePath : null,
				triage: null,
				stateFilePath: paths.stateFilePath,
			};
		}
	}

	if (options.dryRun) {
		return {
			outcome: "dry_run_would_schedule",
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
			};
		},
	);
	const initialRegisteredGeneration = registeredState?.requestGeneration ?? 1;
	const initialDebounceUntilMs = registeredState?.debounceUntilMs ?? now() + debounceMs;

	let runsExecuted = 0;
	let lastRunId: string | null = null;
	let lastOutcome: DebouncedTrainTriggerResult["outcome"] = "completed_already_green";
	let lastTriage: AutoTriageSummary | null = null;
	let lastAlertPath: string | null = null;
	let latestObservedBaseSha = initialSnapshot.commitSha;

	// 外层循环用于关闭窗口 TOCTOU 复检：释放内核锁后若立刻发现新到达的未消费请求，重新抢锁接续
	for (;;) {
		const lockResult = await acquireCoordinatorLock(paths.lockDatabasePath);
		if (!lockResult.acquired) {
			return {
				outcome: runsExecuted > 0 ? lastOutcome : "coalesced_into_active_coordinator",
				baseRef: options.baseRef,
				platformKey: initialRuntimeEnv.platformKey,
				observedBaseSha: latestObservedBaseSha,
				runsExecuted,
				lastRunId,
				alertPath: lastAlertPath,
				triage: lastTriage,
				stateFilePath: paths.stateFilePath,
			};
		}

		let deferFollowupBecauseCapReached = false;
		try {
			await writeJsonAtomically(paths.ownerSidecarPath, {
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
				let trainOutput: RunMainlineTestTrainWithAutoTriageOutput | null = null;
				let verifiedWithoutRun = false;
				let verifiedAlreadyGreen = false;
				let executedRuntimeEnv = initialRuntimeEnv;

				for (;;) {
					const latestPreCheckSnapshot = readBaseSnapshot();
					if (!latestPreCheckSnapshot) {
						lastOutcome = "base_ref_unresolvable";
						break;
					}
					latestObservedBaseSha = latestPreCheckSnapshot.commitSha;
					const currentRuntimeEnv = readCurrentRuntimeEnv();
					const currentTriggerState = await readTriggerState(paths.stateFilePath);
					if (currentTriggerState) {
						consumedGeneration = Math.max(consumedGeneration, currentTriggerState.requestGeneration);
					}
					const effectiveForceRerun = forceRerunFailed || Boolean(currentTriggerState?.forceRerunRequested);
					const currentWatermark = await readWatermark(initialRuntimeEnv.platformKey);
					const currentLatestRun = await readLatestRun(initialRuntimeEnv.platformKey);
					const currentAlert = await readAlertRecord(paths.alertFilePath);

					if (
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
						if (await resolveStaleOpenAlertIfNeeded(currentAlert, currentWatermark.trainRunId)) {
							lastAlertPath = paths.alertFilePath;
						}
						trainOutput = null;
						verifiedWithoutRun = true;
						verifiedAlreadyGreen = true;
						lastOutcome = "completed_already_green";
						lastRunId = currentWatermark.trainRunId;
						break;
					}

					if (!effectiveForceRerun) {
						const failedMatch = isSnapshotAlreadyRecordedFailed({
							snapshot: latestPreCheckSnapshot,
							environmentKeySha256: currentRuntimeEnv.environmentKeySha256,
							webEnvironmentKeySha256: currentRuntimeEnv.webEnvironmentKeySha256,
							alert: currentAlert,
							latestRun: currentLatestRun,
						});
						if (failedMatch.matched) {
							trainOutput = null;
							verifiedWithoutRun = true;
							lastOutcome = "already_failed_recorded";
							lastRunId = failedMatch.runId;
							lastAlertPath = currentAlert ? paths.alertFilePath : lastAlertPath;
							break;
						}
					}

					executedRuntimeEnv = currentRuntimeEnv;
					const output = await executeTrain({
						repositoryPath: canonicalRepoRoot,
						baseRef: options.baseRef,
						workspaceId: options.workspaceId,
						stateRootDirectory: options.stateRootDirectory,
						receiptStoreRootDirectory: options.receiptStoreRootDirectory,
						env,
					});
					if (output.result.outcome !== "already_running") {
						trainOutput = output;
						break;
					}
					if (alreadyRunningWaitedMs >= maxAlreadyRunningWaitMs) {
						trainOutput = null;
						lastOutcome = "already_running_wait_exhausted";
						break;
					}
					await sleep(alreadyRunningBackoffMs);
					alreadyRunningWaitedMs += alreadyRunningBackoffMs;
				}

				if (lastOutcome === "base_ref_unresolvable" || lastOutcome === "already_running_wait_exhausted") {
					// 未实际完成验证时绝不提前推进 lastConsumedGeneration，保留未消费待办
					break;
				}

				if (trainOutput) {
					runsExecuted += 1;
					const trainResult = trainOutput.result;
					if (trainResult.outcome !== "already_running") {
						lastRunId = trainResult.runRecord.runId;
						lastTriage = trainOutput.triage;
						// 同步为 runner 实际验证的 targetCommitSha，避免窗口边界失败时对同一提交重复重跑
						latestObservedBaseSha = trainResult.runRecord.targetCommitSha;
						if (trainResult.outcome === "failed") {
							lastOutcome = "completed_failed";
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
								updatedAtIso: new Date(now()).toISOString(),
								resolvedByRunId: null,
							};
							await writeJsonAtomically(paths.alertFilePath, alertRecord);
							lastAlertPath = paths.alertFilePath;
						} else {
							lastOutcome =
								trainResult.outcome === "already_green" ? "completed_already_green" : "completed_passed";
							const prevAlert = await readAlertRecord(paths.alertFilePath);
							if (prevAlert && prevAlert.status === "open") {
								await writeJsonAtomically(paths.alertFilePath, {
									...prevAlert,
									status: "resolved",
									updatedAtIso: new Date(now()).toISOString(),
									resolvedByRunId: trainResult.runRecord.runId,
								} satisfies MainlineTrainAlertRecord);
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
						if (
							updatedConsumed === current.lastConsumedGeneration &&
							nextForceRerunRequested === current.forceRerunRequested
						) {
							return null;
						}
						return {
							...current,
							lastConsumedGeneration: updatedConsumed,
							...(nextForceRerunRequested !== undefined ? { forceRerunRequested: nextForceRerunRequested } : {}),
						};
					});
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
					const effectiveForceRerunPostRun = forceRerunFailed || Boolean(postRunState?.forceRerunRequested);
					const postWatermark = await readWatermark(initialRuntimeEnv.platformKey);
					const postLatestRun = await readLatestRun(initialRuntimeEnv.platformKey);
					const postAlert = await readAlertRecord(paths.alertFilePath);
					const postAlreadyGreen =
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
						if (await resolveStaleOpenAlertIfNeeded(postAlert, postWatermark.trainRunId)) {
							lastAlertPath = paths.alertFilePath;
						}
					}
					const postAlreadyFailed =
						!effectiveForceRerunPostRun &&
						isSnapshotAlreadyRecordedFailed({
							snapshot: postRunSnapshot,
							environmentKeySha256: postRuntimeEnv.environmentKeySha256,
							webEnvironmentKeySha256: postRuntimeEnv.webEnvironmentKeySha256,
							alert: postAlert,
							latestRun: postLatestRun,
						}).matched;

					if (postAlreadyGreen || postAlreadyFailed) {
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

				if (runsExecuted >= maxConsecutiveRuns) {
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
		} finally {
			await rm(paths.ownerSidecarPath, { force: true }).catch(() => {});
			await lockResult.release();
		}

		// 6. 释锁后双重复检（消除释放内核锁关闭窗口的 TOCTOU 丢触发；遇终端异常态立即退出防空转）
		if (
			deferFollowupBecauseCapReached ||
			lastOutcome === "already_running_wait_exhausted" ||
			lastOutcome === "base_ref_unresolvable"
		) {
			break;
		}
		const stateAfterUnlock = await readTriggerState(paths.stateFilePath);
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
		const effectiveForceRerunAfterUnlock = forceRerunFailed || Boolean(stateAfterUnlock?.forceRerunRequested);
		const watermarkAfterUnlock = await readWatermark(initialRuntimeEnv.platformKey);
		const latestRunAfterUnlock = await readLatestRun(initialRuntimeEnv.platformKey);
		const alertAfterUnlock = await readAlertRecord(paths.alertFilePath);
		const alreadyGreenAfterUnlock =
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
			if (await resolveStaleOpenAlertIfNeeded(alertAfterUnlock, watermarkAfterUnlock.trainRunId)) {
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
		if (
			!effectiveForceRerunAfterUnlock &&
			isSnapshotAlreadyRecordedFailed({
				snapshot: snapshotAfterUnlock,
				environmentKeySha256: runtimeEnvAfterUnlock.environmentKeySha256,
				webEnvironmentKeySha256: runtimeEnvAfterUnlock.webEnvironmentKeySha256,
				alert: alertAfterUnlock,
				latestRun: latestRunAfterUnlock,
			}).matched
		) {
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
		if (runsExecuted >= maxConsecutiveRuns) {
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

	return {
		outcome: lastOutcome,
		baseRef: options.baseRef,
		platformKey: initialRuntimeEnv.platformKey,
		observedBaseSha: latestObservedBaseSha,
		runsExecuted,
		lastRunId,
		alertPath: lastAlertPath,
		triage: lastTriage,
		stateFilePath: paths.stateFilePath,
	};
}
