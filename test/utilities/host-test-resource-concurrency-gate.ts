import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { setPriority } from "node:os";
import { basename, join } from "node:path";

import { reserveDependencies, resolveHostTestResourceGateRootDirectory } from "../../scripts/dependency-gate.mjs";
import type { CleanCandidateTreeSnapshot } from "../../src/validation-cache/shared-validation-receipt-store";
export { resolveHostTestResourceGateRootDirectory };

import { RUNTIME_INTEGRATION_SERIAL_FILES } from "../runtime-integration-serial-files";

export type HostTestResourcePool = "heavy-test" | "medium-test" | "light-test" | "typecheck";
export const ALL_HOST_TEST_RESOURCE_POOLS: readonly HostTestResourcePool[] = [
	"heavy-test",
	"medium-test",
	"light-test",
	"typecheck",
];
export type HostTestResourcePriority = "high" | "train_recovery" | "normal";

export type TestRunIdentity = {
	runId: string;
	suite: "root" | "web" | "incremental" | "train";
	stage: string;
	started?: number;
	projectPath?: string;
	taskId?: string;
};
export interface HostTestResourceWaitEventRecord {
	wasQueued?: boolean;
	testRun?: TestRunIdentity | null;
	schemaVersion: 1;
	pool: HostTestResourcePool;
	priority: HostTestResourcePriority;
	commandLabel: string;
	worktreePath: string;
	pid: number;
	slotIndex: number | null;
	enqueuedAtIso: string;
	acquiredAtIso: string | null;
	releasedAtIso: string;
	waitedMs: number;
	heldMs: number;
	outcome: "released" | "aborted";
}

export interface HostTestResourcePoolActivity {
	pool: HostTestResourcePool;
	limit: number;
	activeSlots: number;
	queuedWaiters: number;
	activeCommands: string[];
	queuedCommands: string[];
}

export interface HostTestResourceGateActivitySnapshot {
	gateRootDirectory: string;
	busy: boolean;
	totalActiveSlots: number;
	totalQueuedWaiters: number;
	unreadablePools: HostTestResourcePool[];
	inspectErrors: string[];
	pools: Record<HostTestResourcePool, HostTestResourcePoolActivity>;
}

export interface InspectHostTestResourceGateActivityDeps {
	/** 仅用于提示观测不完整。损坏的文件不证明进程存活，不能改变调度判忙。 */
	onMalformedEntry?: () => void;
	onLiveEntry?: (entry: {
		pool: HostTestResourcePool;
		testRun?: TestRunIdentity | null;
		since: string;
		enqueuedAtIso?: string;
		position: number | null;
	}) => void;
	isProcessAlive?: (pid: number) => boolean;
	readProcessStartedAtSignature?: (pid: number) => string | null;
	observeProcesses?: (
		pids: readonly number[],
	) => ReadonlyMap<number, { alive: boolean; stopped?: boolean; startedAt: string | null }>;
}

export interface HostTestResourceLeaseRecord {
	enqueuedAtIso?: string;
	testRun?: TestRunIdentity | null;
	leaseToken: string;
	pid: number;
	processStartedAt: string | null;
	childPid: number | null;
	childProcessStartedAt: string | null;
	worktreePath: string;
	pool: HostTestResourcePool;
	commandLabel: string;
	acquiredAtIso: string;
}

interface HostTestResourceQueueTicket {
	testRun?: TestRunIdentity | null;
	pid: number;
	processStartedAt: string | null;
	worktreePath: string;
	commandLabel: string;
	enqueuedAtIso: string;
	priority?: HostTestResourcePriority;
}

interface HostTestResourcePriorityState {
	consecutiveHighAcquisitions: number;
}

interface ProcessRuntimeObservation {
	alive: boolean;
	stopped: boolean;
	startedAt: string | null;
}

export interface AcquireHostTestResourceSlotOptions {
	testRun?: TestRunIdentity | null;
	pool: HostTestResourcePool;
	commandLabel: string;
	priority?: HostTestResourcePriority;
	maxConsecutiveHighAcquisitions?: number;
	worktreePath?: string;
	gateRootDirectoryPath?: string;
	slotLimit?: number;
	pollIntervalMs?: number;
	waitNoticeDelayMs?: number;
	waitNoticeRepeatIntervalMs?: number;
	incompleteSlotReclaimGraceMs?: number;
	forceEnable?: boolean;
	signal?: AbortSignal;
	env?: NodeJS.ProcessEnv;
	stderrWrite?: (text: string) => void;
}

export interface AcquiredHostTestResourceSlot {
	pool: HostTestResourcePool;
	bypassed: boolean;
	slotIndex: number | null;
	waitedMs: number;
	updateChildProcess: (childPid: number) => void;
	release: () => void;
}

export const HOST_TEST_RESOURCE_GATE_ENV_VAR = "KANBAN_TEST_RESOURCE_GATE";
export const HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR = "KANBAN_TEST_RESOURCE_GATE_DIR";
export const HOST_TEST_HEAVY_SLOT_EXCLUSIVE_ENV_VAR = "KANBAN_TEST_HEAVY_SLOT_EXCLUSIVE";
export const HOST_TEST_LOW_PRIORITY_ENV_VAR = "KANBAN_TEST_LOW_PRIORITY";
export const HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR = "KANBAN_TEST_RESOURCE_POOL";
export const HOST_TEST_RESOURCE_PRIORITY_ENV_VAR = "KANBAN_TEST_RESOURCE_PRIORITY";
export const HOST_TEST_PRIORITY_MAX_CONSECUTIVE_HIGH_ACQUISITIONS = 3;
export const HOST_TEST_RVF_REVIEWER_SESSION_ENV_VAR = "KANBAN_RVF_REVIEWER_SESSION";
export const HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR = "KANBAN_ALLOW_FULL_TEST_SUITE";
export const HOST_TEST_LOCAL_DEPLOYMENT_EXECUTION_ID_ENV_VAR = "KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID";

// 看板 PTY 强制彩色，Codex 命令又设置 NO_COLOR。两者并存时 Node 查询颜色深度会向 stderr 写警告。
// 只清理测试子进程的环境副本。FORCE_COLOR 即使设为 "0"，Vitest 也会因变量存在而强制输出颜色。
export function normalizeTestColorEnvironment(env: NodeJS.ProcessEnv): void {
	delete env.FORCE_COLOR;
	delete env.NO_COLOR;
	delete env.NODE_DISABLE_COLORS;
	delete env.CLICOLOR;
	delete env.CLICOLOR_FORCE;
	delete env.COLORTERM;
}

export const STAGED_FULL_ROOT_TEST_PROJECTS = [
	"precommit-safe",
	"runtime-integration-parallel",
	"runtime-integration-serial",
] as const;

export type StagedFullRootTestProjectName = (typeof STAGED_FULL_ROOT_TEST_PROJECTS)[number];

const ALL_INVOKING_REPOSITORY_MUTATION_CATEGORIES = [
	"worktree-identity",
	"git-directory-identity",
	"common-git-directory-identity",
	"symbolic-head",
	"head-oid",
	"local-config",
	"index",
	"working-tree-status",
	"evidence-unavailable",
] as const;

export type InvokingRepositoryMutationCategory = (typeof ALL_INVOKING_REPOSITORY_MUTATION_CATEGORIES)[number];

// 只读契约与可执行入口分离。打包 CLI 也读取列车状态，不能在其依赖图中加载 canary 的命令入口。
export const CANARY_OUTCOME_FILE_ENV_VAR = "KANBAN_TEST_CANARY_OUTCOME_FILE";
export const CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR = "KANBAN_TEST_CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT";
export const CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR = "KANBAN_TEST_CANARY_EXPECTED_ENVIRONMENT_KEY";
export const CANARY_PACKAGED_TEST_ENV_VAR = "KANBAN_TEST_CANARY_PACKAGED_TEST";

export function formatCleanTreeBaselineFingerprint(snapshot: CleanCandidateTreeSnapshot): string {
	return `${snapshot.commitSha}:${snapshot.treeOid}:${snapshot.contentManifestSha256}`;
}

export interface CanaryStructuredOutcome {
	toolUnavailable?: true;
	forwardedSignal?: "SIGINT" | "SIGTERM";
	packagedCliSha256?: string;
	mutationCategories?: InvokingRepositoryMutationCategory[];
	exitCode: number;
	originalChildExitCode: number | null;
	originalChildSignal: NodeJS.Signals | null;
	spawnError: boolean;
	canaryDrifted: boolean;
	postSlotBaselineMatched: boolean | null;
	postExecBaselineMatched: boolean | null;
}

export function readCanaryStructuredOutcome(outcomeFilePath: string): CanaryStructuredOutcome | null {
	try {
		if (!existsSync(outcomeFilePath)) return null;
		const parsed = JSON.parse(readFileSync(outcomeFilePath, "utf8")) as Partial<CanaryStructuredOutcome>;
		if (
			typeof parsed.exitCode !== "number" ||
			typeof parsed.spawnError !== "boolean" ||
			typeof parsed.canaryDrifted !== "boolean" ||
			(parsed.mutationCategories !== undefined &&
				(!Array.isArray(parsed.mutationCategories) ||
					parsed.canaryDrifted !== parsed.mutationCategories.length > 0 ||
					!parsed.mutationCategories.every((category) =>
						ALL_INVOKING_REPOSITORY_MUTATION_CATEGORIES.includes(category),
					)))
		) {
			return null;
		}
		return {
			...(parsed.spawnError && parsed.toolUnavailable === true ? { toolUnavailable: true as const } : {}),
			...((parsed.forwardedSignal === "SIGINT" && parsed.originalChildExitCode === 130) ||
			(parsed.forwardedSignal === "SIGTERM" && parsed.originalChildExitCode === 143)
				? { forwardedSignal: parsed.forwardedSignal }
				: {}),
			...(typeof parsed.packagedCliSha256 === "string" && /^[0-9a-f]{64}$/u.test(parsed.packagedCliSha256)
				? { packagedCliSha256: parsed.packagedCliSha256 }
				: {}),
			exitCode: parsed.exitCode,
			originalChildExitCode: typeof parsed.originalChildExitCode === "number" ? parsed.originalChildExitCode : null,
			originalChildSignal:
				typeof parsed.originalChildSignal === "string" ? (parsed.originalChildSignal as NodeJS.Signals) : null,
			spawnError: parsed.spawnError,
			canaryDrifted: parsed.canaryDrifted,
			...(parsed.mutationCategories ? { mutationCategories: parsed.mutationCategories } : {}),
			postSlotBaselineMatched:
				typeof parsed.postSlotBaselineMatched === "boolean" ? parsed.postSlotBaselineMatched : null,
			postExecBaselineMatched:
				typeof parsed.postExecBaselineMatched === "boolean" ? parsed.postExecBaselineMatched : null,
		};
	} catch {
		return null;
	}
}

export type FullTestSuiteGuardTarget = "root-vitest" | "web-vitest" | "check-command";

export interface FullTestSuiteExecutionGuardResult {
	allowed: boolean;
	reason: "allowed" | "rvf_reviewer_unfiltered_suite" | "kanban_task_agent_unfiltered_heavy_suite";
	message: string | null;
}

const DEFAULT_POOL_LIMITS: Record<HostTestResourcePool, number> = {
	"heavy-test": 1,
	"medium-test": 1,
	"light-test": 3,
	typecheck: 2,
};

const POOL_LIMIT_ENV_VARS: Record<HostTestResourcePool, string> = {
	"heavy-test": "KANBAN_TEST_HEAVY_SLOT_LIMIT",
	"medium-test": "KANBAN_TEST_MEDIUM_SLOT_LIMIT",
	"light-test": "KANBAN_TEST_LIGHT_SLOT_LIMIT",
	typecheck: "KANBAN_TEST_TYPECHECK_SLOT_LIMIT",
};

const DEFAULT_POLL_INTERVAL_MS = 500;
const ADAPTIVE_POLL_BACKOFF_TIER1_AFTER_MS = 5_000;
const ADAPTIVE_POLL_BACKOFF_TIER1_MS = 1_000;
const ADAPTIVE_POLL_BACKOFF_TIER2_AFTER_MS = 30_000;
const ADAPTIVE_POLL_BACKOFF_TIER2_MS = 2_000;
const HIGH_PRIORITY_HEAVY_EXPLICIT_MAX_FILES = 3;
const DEFAULT_WAIT_NOTICE_DELAY_MS = 2_000;
const DEFAULT_WAIT_NOTICE_REPEAT_INTERVAL_MS = 30_000;
const DEFAULT_INCOMPLETE_SLOT_RECLAIM_GRACE_MS = 5_000;
const MUTEX_STALE_RECLAIM_MS = 5_000;
const MUTEX_RETRY_SLEEP_MS = 15;
// 重试预算（9s）大于 MUTEX_STALE_RECLAIM_MS（5s），确保遗留锁可被回收而非提前失败。
const MUTEX_ACQUIRE_MAX_ATTEMPTS = 600;
const LIGHT_TEST_MAX_EXPLICIT_FILE_COUNT = 12;

const SERIAL_INTEGRATION_FILE_SUFFIXES = RUNTIME_INTEGRATION_SERIAL_FILES.map((file) =>
	file.replaceAll("\\", "/").replace(/^\.\//u, ""),
);

// Vitest 4 CLI 带必选值的选项集合（已统一转为 camelCase；短选项单独列出）。
// 对照 node_modules/vitest/dist/chunks/cac.*.js 的 cliOptionsConfig；解析器会自动把 kebab-case 归一化到 camelCase。
const VITEST_FLAGS_TAKING_REQUIRED_VALUE = new Set([
	"--root",
	"-r",
	"--config",
	"-c",
	"--testNamePattern",
	"-t",
	"--dir",
	"--reporters",
	"--reporter",
	"--outputFile",
	"--mode",
	"--browser",
	"--pool",
	"--execArgv",
	"--vmMemoryLimit",
	"--maxWorkers",
	"--minWorkers",
	"--environment",
	"--shard",
	"--sequence",
	"--testTimeout",
	"--hookTimeout",
	"--teardownTimeout",
	"--slowTestThreshold",
	"--bail",
	"--retry",
	"--diff",
	"--exclude",
	"--include",
	"--setupFiles",
	"--project",
	"-p",
	"--maxConcurrency",
	"--attachmentsDir",
	"--configLoader",
	"--tagsFilter",
	"--experimental",
	"--coverage.provider",
	"--coverage.include",
	"--coverage.exclude",
	"--coverage.reportsDirectory",
	"--coverage.reporter",
	"--coverage.thresholds.lines",
	"--coverage.thresholds.functions",
	"--coverage.thresholds.branches",
	"--coverage.thresholds.statements",
	"--coverage.thresholds.autoUpdate",
	"--sequence.seed",
	"--sequence.hooks",
	"--sequence.setupFiles",
	"--sequence.groupOrder",
]);

const VITEST_SILENT_OPTIONAL_VALUES = new Set(["true", "false", "yes", "no", "passed-only"]);
const VITEST_UPDATE_OPTIONAL_VALUES = new Set(["true", "false", "new", "all", "none"]);
const VITEST_BROAD_UNFILTERED_PATH_TARGETS = new Set([
	"",
	".",
	"*",
	"**",
	"test",
	"tests",
	"src",
	"web-ui",
	"web-ui/src",
	"web-ui/tests",
]);

function normalizeVitestFlagName(rawFlag: string): string {
	if (!rawFlag.startsWith("--")) return rawFlag;
	const withoutDashes = rawFlag.slice(2);
	const camelCased = withoutDashes.replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase());
	return `--${camelCased}`;
}

function vitestFlagTakesRequiredValue(normalizedFlag: string): boolean {
	if (VITEST_FLAGS_TAKING_REQUIRED_VALUE.has(normalizedFlag)) return true;
	if (normalizedFlag.startsWith("--outputFile.")) return true;
	return false;
}

function isBooleanLiteralToken(token: string | undefined): boolean {
	return token === "true" || token === "false";
}

function vitestOptionalFlagConsumesNextToken(normalizedFlag: string, nextToken: string | undefined): boolean {
	if (!nextToken || nextToken.startsWith("-")) return false;
	if (normalizedFlag === "--silent") {
		return VITEST_SILENT_OPTIONAL_VALUES.has(nextToken);
	}
	if (normalizedFlag === "--update" || normalizedFlag === "-u") {
		return VITEST_UPDATE_OPTIONAL_VALUES.has(nextToken);
	}
	if (normalizedFlag === "--api" || normalizedFlag === "--inspect" || normalizedFlag === "--inspectBrk") {
		return /^(?:[^:\s]+:)?\d+$/u.test(nextToken);
	}
	if (normalizedFlag === "--changed" || normalizedFlag === "--mergeReports" || normalizedFlag === "--listTags") {
		return !TEST_FILE_PATTERN.test(nextToken);
	}
	// Vitest 4 (cac) 中，任意布尔开关后紧跟字面量 `true` / `false`（如 `--watch true`）会被当作选项值而非文件路径过滤。
	if (isBooleanLiteralToken(nextToken)) {
		return true;
	}
	return false;
}

function isBroadUnfilteredPositionalTarget(rawTarget: string): boolean {
	const normalized = rawTarget
		.replaceAll("\\", "/")
		.replace(/^(?:\.\/)+/u, "")
		.replace(/\/+$/u, "");
	return VITEST_BROAD_UNFILTERED_PATH_TARGETS.has(normalized);
}

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const INTEGRATION_TEST_FILE_PATTERN = /\.integration\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function parsePositiveIntegerEnv(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number.parseInt(value.trim(), 10);
	return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
}

export function resolveHostTestResourcePoolLimit(
	pool: HostTestResourcePool,
	env: NodeJS.ProcessEnv = process.env,
): number {
	return parsePositiveIntegerEnv(env[POOL_LIMIT_ENV_VARS[pool]], DEFAULT_POOL_LIMITS[pool]);
}

export function isHostTestResourceGateBypassed(env: NodeJS.ProcessEnv = process.env, forceEnable = false): boolean {
	if (forceEnable) return false;
	const rawMode = env[HOST_TEST_RESOURCE_GATE_ENV_VAR]?.trim().toLowerCase();
	if (rawMode === "off" || rawMode === "0" || rawMode === "false") {
		return true;
	}
	if (rawMode === "on" || rawMode === "1" || rawMode === "force" || rawMode === "true") {
		return false;
	}
	return env.GITHUB_ACTIONS === "true" || env.CI === "true";
}

export function resolveExplicitHostTestResourcePoolOverride(
	env: NodeJS.ProcessEnv = process.env,
): HostTestResourcePool | null {
	const raw = env[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR]?.trim();
	if (raw === "heavy-test" || raw === "medium-test" || raw === "light-test" || raw === "typecheck") {
		return raw;
	}
	return null;
}

export function resolveExplicitHostTestResourcePriority(
	env: NodeJS.ProcessEnv = process.env,
): HostTestResourcePriority | null {
	const raw = env[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR]?.trim().toLowerCase();
	if (raw === "high" || raw === "train_recovery" || raw === "normal") {
		return raw;
	}
	return null;
}

/**
 * 结构化判定 Vitest 调用在闸门内的排队优先级：
 * - 显式 KANBAN_TEST_RESOURCE_PRIORITY 优先；
 * - 否则在 heavy-test 池内，1–3 个显式测试文件（如 local-deploy 前台 2 文件协议冒烟、单文件串行复测）自动标为 high，
 *   全量套件与大批量调用保持 normal。
 */
export function resolveVitestResourcePriority(
	args: readonly string[],
	options: { pool: HostTestResourcePool; env?: NodeJS.ProcessEnv },
): HostTestResourcePriority {
	const explicit = resolveExplicitHostTestResourcePriority(options.env ?? process.env);
	if (explicit !== null) return explicit;
	if (options.pool !== "heavy-test") return "normal";
	const parsed = parseVitestArguments(args);
	if (
		parsed.subcommand !== "related" &&
		parsed.positionalArguments.length >= 1 &&
		parsed.positionalArguments.length <= HIGH_PRIORITY_HEAVY_EXPLICIT_MAX_FILES &&
		parsed.positionalArguments.every((arg) => TEST_FILE_PATTERN.test(arg))
	) {
		return "high";
	}
	return "normal";
}

function matchesSerialIntegrationTestPath(candidatePath: string): boolean {
	const normalized = candidatePath.replaceAll("\\", "/").replace(/^\.\//u, "");
	if (!normalized) return false;
	return SERIAL_INTEGRATION_FILE_SUFFIXES.some(
		(serialPath) =>
			normalized === serialPath ||
			normalized.endsWith(`/${serialPath}`) ||
			serialPath.endsWith(`/${normalized}`) ||
			serialPath.includes(normalized),
	);
}

export function isVitestWatchMode(
	args: readonly string[],
	options: { isTty?: boolean; env?: NodeJS.ProcessEnv } = {},
): boolean {
	const isTty = options.isTty ?? Boolean(process.stdout.isTTY);
	const env = options.env ?? process.env;
	let subcommand: string | null = null;
	let explicitWatchState: boolean | null = null;
	let hasRunFlag = false;
	let expectValueForPreviousFlag = false;

	for (let index = 0; index < args.length; index++) {
		const token = args[index] ?? "";
		if (expectValueForPreviousFlag) {
			expectValueForPreviousFlag = false;
			continue;
		}
		if (token === "--") continue;
		if (token.startsWith("-")) {
			if (token === "--run" || token === "--run=true") {
				hasRunFlag = true;
			} else if (token === "--watch" || token === "-w" || token === "--watch=true") {
				explicitWatchState = args[index + 1] !== "false";
			} else if (token === "--watch=false" || token === "--no-watch") {
				explicitWatchState = false;
			}
			const equalsIndex = token.indexOf("=");
			if (equalsIndex < 0) {
				const normalizedFlag = normalizeVitestFlagName(token);
				if (
					vitestFlagTakesRequiredValue(normalizedFlag) ||
					vitestOptionalFlagConsumesNextToken(normalizedFlag, args[index + 1])
				) {
					expectValueForPreviousFlag = true;
				}
			}
			continue;
		}
		if (
			subcommand === null &&
			(token === "run" ||
				token === "watch" ||
				token === "related" ||
				token === "list" ||
				token === "bench" ||
				token === "typecheck")
		) {
			subcommand = token;
		}
	}

	if (subcommand === "list" || subcommand === "bench" || subcommand === "typecheck") {
		return false;
	}
	// Vitest 4 中显式 `--watch`（即使与 `run` 同传）会进入 watch 模式；显式 `--watch=false` / `--no-watch` 关闭。
	if (explicitWatchState !== null) {
		return explicitWatchState;
	}
	if (hasRunFlag || subcommand === "run") {
		return false;
	}
	if (subcommand === "watch") {
		return true;
	}
	// 无子命令或 `related` 未带 `--run` 时：非 CI 且 TTY 才进交互 watch，无 TTY/CI 下为单次批处理。
	return isTty && env.CI !== "true" && env.GITHUB_ACTIONS !== "true";
}

interface ParsedVitestArguments {
	subcommand: string | null;
	projects: string[];
	positionalArguments: string[];
	hasHelpFlag: boolean;
	hasVersionFlag: boolean;
}

function parseVitestArguments(args: readonly string[]): ParsedVitestArguments {
	const positionalArguments: string[] = [];
	const projects: string[] = [];
	let subcommand: string | null = null;
	let pendingFlagName: string | null = null;
	let hasHelpFlag = false;
	let hasVersionFlag = false;

	for (let index = 0; index < args.length; index++) {
		const token = args[index] ?? "";
		if (pendingFlagName !== null) {
			if (pendingFlagName === "--project" || pendingFlagName === "-p") {
				projects.push(token);
			}
			pendingFlagName = null;
			continue;
		}
		if (token === "--") {
			continue;
		}
		if (token.startsWith("-")) {
			if (token === "--help" || token === "-h") {
				hasHelpFlag = true;
			} else if (token === "--version" || token === "-v") {
				hasVersionFlag = true;
			}
			const equalsIndex = token.indexOf("=");
			const rawFlagName = equalsIndex >= 0 ? token.slice(0, equalsIndex) : token;
			const normalizedFlag = normalizeVitestFlagName(rawFlagName);
			if (equalsIndex >= 0) {
				if (normalizedFlag === "--project" || normalizedFlag === "-p") {
					const value = token.slice(equalsIndex + 1);
					if (value) projects.push(value);
				}
			} else if (
				vitestFlagTakesRequiredValue(normalizedFlag) ||
				vitestOptionalFlagConsumesNextToken(normalizedFlag, args[index + 1])
			) {
				pendingFlagName = normalizedFlag;
			}
			continue;
		}
		if (
			subcommand === null &&
			(token === "run" ||
				token === "watch" ||
				token === "related" ||
				token === "list" ||
				token === "bench" ||
				token === "typecheck")
		) {
			subcommand = token;
			continue;
		}
		positionalArguments.push(token);
	}

	return { subcommand, projects, positionalArguments, hasHelpFlag, hasVersionFlag };
}

function isTruthyEnvironmentFlag(value: string | undefined): boolean {
	const normalized = value?.trim().toLowerCase();
	return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function isRvfReviewerSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return isTruthyEnvironmentFlag(env[HOST_TEST_RVF_REVIEWER_SESSION_ENV_VAR]);
}

// 闸门元数据只属于本次获槽。传给实际测试会污染收据安全检查，也会让嵌套命令继承错误归属。
export function clearTestRunIdentity(env: NodeJS.ProcessEnv) {
	for (const key of [
		"KANBAN_FULL_TEST_RUN_ID",
		"KANBAN_FULL_TEST_STARTED_AT",
		"KANBAN_INCREMENTAL_FULL_SUITE",
		"KANBAN_TEST_STAGE",
		"KANBAN_OBSERVED_TRAIN_ID",
	])
		delete env[key];
}

/** 仅在全量入口或列车显式标记时归属。普通带路径的定向调用即使占用 heavy 也不入列。 */
export function identifyTestRun(
	suite: "root" | "web",
	args: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
): TestRunIdentity | undefined {
	const parsed = parseVitestArguments(args);
	const train = env.KANBAN_OBSERVED_TRAIN_ID;
	const runId = env.KANBAN_FULL_TEST_RUN_ID;
	const incremental = env.KANBAN_INCREMENTAL_FULL_SUITE === "1";
	const stage = env.KANBAN_TEST_STAGE ?? (suite === "web" ? "web:test" : "root-tests");
	if (train) return { runId: train, suite: "train", stage };
	if (
		!incremental &&
		!(runId && stage === "packaged") &&
		(parsed.subcommand !== "run" ||
			parsed.hasHelpFlag ||
			parsed.hasVersionFlag ||
			(parsed.positionalArguments.length > 0 &&
				!parsed.positionalArguments.some(isBroadUnfilteredPositionalTarget)) ||
			(!runId &&
				parsed.projects.length > 0 &&
				!STAGED_FULL_ROOT_TEST_PROJECTS.every((name) => parsed.projects.includes(name))) ||
			args.some((arg) => /^(?:--(?:shard|changed|related|testNamePattern)|-t)(?:=|$)/u.test(arg)))
	)
		return;
	return {
		runId: runId ?? randomBytes(16).toString("hex"),
		suite: incremental ? "incremental" : suite,
		stage,
		started: Number(env.KANBAN_FULL_TEST_STARTED_AT) || Date.now(),
		projectPath: env.KANBAN_PROJECT_PATH,
		taskId: env.KANBAN_TASK_ID,
	};
}

export function evaluateFullTestSuiteExecutionGuard(options: {
	target: FullTestSuiteGuardTarget;
	args: readonly string[];
	env?: NodeJS.ProcessEnv;
	isTty?: boolean;
}): FullTestSuiteExecutionGuardResult {
	const env = options.env ?? process.env;
	const parsed = options.target === "check-command" ? null : parseVitestArguments(options.args);

	if (
		parsed !== null &&
		(parsed.subcommand === "list" ||
			parsed.subcommand === "bench" ||
			parsed.subcommand === "typecheck" ||
			parsed.hasHelpFlag ||
			(parsed.hasVersionFlag && parsed.subcommand === null))
	) {
		return { allowed: true, reason: "allowed", message: null };
	}

	const watchMode =
		options.target !== "check-command" && isVitestWatchMode(options.args, { env, isTty: options.isTty });
	// Vitest 对多个路径过滤取并集：只要存在任一宽泛路径（如 `.` / `test` / `src`），整个调用仍会命中全套。
	const hasBroadTarget = (parsed?.positionalArguments ?? []).some((target) =>
		isBroadUnfilteredPositionalTarget(target),
	);
	const isUnfiltered =
		options.target === "check-command" || (parsed?.positionalArguments.length ?? 0) === 0 || hasBroadTarget;

	// 1. 简化 RVF 审核席：禁止一切无文件过滤的全量套件及交互式 watch 模式（watch 可在会话内清除过滤并绕过资源槽位）。
	if (isRvfReviewerSession(env)) {
		if (!isUnfiltered && !watchMode) {
			return { allowed: true, reason: "allowed", message: null };
		}
		return {
			allowed: false,
			reason: "rvf_reviewer_unfiltered_suite",
			message:
				"[host-test-guard] 已拦截：当前处于简化 RVF 审核席会话（KANBAN_RVF_REVIEWER_SESSION=1），禁止运行全量/无文件过滤测试套件或 watch 模式。请仅运行单次定向测试（如 npm run test:guarded -- --project precommit-safe <test-file> 或 npm run web:test -- <test-file>）。",
		};
	}

	if (!isUnfiltered && !watchMode) {
		return { allowed: true, reason: "allowed", message: null };
	}

	// 2. CI、本机部署编排验证与显式声明全量意图均放行。
	if (
		env.GITHUB_ACTIONS === "true" ||
		env.CI === "true" ||
		Boolean(env[HOST_TEST_LOCAL_DEPLOYMENT_EXECUTION_ID_ENV_VAR]?.trim()) ||
		isTruthyEnvironmentFlag(env[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR])
	) {
		return { allowed: true, reason: "allowed", message: null };
	}

	// 3. 看板任务 Agent 会话：默认拦住无文件过滤的全量重型套件及 watch 模式（watch 可清除过滤且不占宿主并发槽位）。
	const isKanbanTaskAgentSession = Boolean(
		env.KANBAN_TASK_ID?.trim() || env.CLINE_KANBAN_TASK_ID?.trim() || env.KANBAN_HOT_FORK_SESSION === "1",
	);
	if (!isKanbanTaskAgentSession) {
		return { allowed: true, reason: "allowed", message: null };
	}

	if (
		!watchMode &&
		options.target === "root-vitest" &&
		parsed !== null &&
		parsed.projects.length > 0 &&
		parsed.projects.every((project) => project === "precommit-safe")
	) {
		// npm run test:precommit / test:fast 属于轻量单测集（不含长程集成测试），受 medium-test 并发闸门保护（不与长程全量/串行集成争抢 heavy-test 槽位）。
		return { allowed: true, reason: "allowed", message: null };
	}

	if (options.target === "web-vitest") {
		return {
			allowed: false,
			reason: "kanban_task_agent_unfiltered_heavy_suite",
			message:
				"[host-test-guard] 已拦截：看板任务 Agent 会话默认禁止直接运行全量 web:test（请优先使用 npm run check:task、npm run web:test -- <test-file> 或 npm run web:test -- related <file>）。确需运行全量前端测试时，请改用 npm run web:test:full 或显式设置 KANBAN_ALLOW_FULL_TEST_SUITE=1。",
		};
	}

	return {
		allowed: false,
		reason: "kanban_task_agent_unfiltered_heavy_suite",
		message:
			"[host-test-guard] 已拦截：看板任务 Agent 会话默认禁止直接运行全量重型测试（请优先使用 npm run check:task、npm run test:affected、npm run test:precommit 或传入具体测试文件路径）。确需运行全量套件（如命中高扇出路径、上线验收或用户明确要求）时，请改用 npm run check:full / npm run test:full，或显式设置 KANBAN_ALLOW_FULL_TEST_SUITE=1。",
	};
}

export function classifyVitestResourcePool(
	args: readonly string[],
	options: { target?: "root-vitest" | "web-vitest" } = {},
): "heavy-test" | "medium-test" | "light-test" {
	const target = options.target ?? "root-vitest";
	const parsed = parseVitestArguments(args);
	const { subcommand, projects, positionalArguments } = parsed;

	// Web UI 测试全部是纯 jsdom 单测（无 tmux / PTY host / 真实 runtime / 串行绊线），
	// 不进入 heavy-test，避免被 25+ 分钟的根全量/列车回归队头阻塞。
	if (target === "web-vitest") {
		if (subcommand === "related") {
			return "medium-test";
		}
		if (
			positionalArguments.length > 0 &&
			positionalArguments.length <= LIGHT_TEST_MAX_EXPLICIT_FILE_COUNT &&
			positionalArguments.every((arg) => TEST_FILE_PATTERN.test(arg))
		) {
			return "light-test";
		}
		return "medium-test";
	}

	const isPrecommitSafeOnly = projects.length > 0 && projects.every((project) => project === "precommit-safe");
	const isParallelIntegrationOnly =
		projects.length > 0 && projects.every((project) => project === "runtime-integration-parallel");

	if (subcommand === "related") {
		// 仅限 precommit-safe 的 related 归入 medium-test（避免与全量/串行集成抢同一单槽）；
		// 未限定 project 的 related 可能命含串行集成测试，继续保守归入 heavy-test。
		return isPrecommitSafeOnly ? "medium-test" : "heavy-test";
	}

	// vitest.config.ts 将所有 *.integration.test.ts 排除在 precommit-safe 之外，而串行清单全部为 *.integration.test.ts；
	// 因此仅限定 precommit-safe 时不可能执行任何串行集成测试，不得因目录/关键词子串（如 test/runtime/deployment/）误升为 heavy-test。
	if (isPrecommitSafeOnly) {
		if (
			positionalArguments.length > 0 &&
			positionalArguments.length <= LIGHT_TEST_MAX_EXPLICIT_FILE_COUNT &&
			positionalArguments.every((arg) => TEST_FILE_PATTERN.test(arg) && !INTEGRATION_TEST_FILE_PATTERN.test(arg))
		) {
			return "light-test";
		}
		return "medium-test";
	}

	// 命中串行集成清单的用例（tmux、PTY host、Playwright、进程表快照、RSS/墙钟绊线）严禁离开 heavy-test。
	if (positionalArguments.some((arg) => matchesSerialIntegrationTestPath(arg))) {
		return "heavy-test";
	}

	if (positionalArguments.length > 0 && positionalArguments.every((arg) => TEST_FILE_PATTERN.test(arg))) {
		if (positionalArguments.length <= LIGHT_TEST_MAX_EXPLICIT_FILE_COUNT) {
			return "light-test";
		}
		// 超过 12 个显式非串行测试文件时：纯单测或显式限定 runtime-integration-parallel 走 medium-test，避免与根全量/串行集成队头互堵。
		if (isParallelIntegrationOnly || positionalArguments.every((arg) => !INTEGRATION_TEST_FILE_PATTERN.test(arg))) {
			return "medium-test";
		}
		return "heavy-test";
	}

	return "heavy-test";
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error: unknown) {
		const code = (error as NodeJS.ErrnoException | undefined)?.code;
		return code === "EPERM";
	}
}

export function readProcessStartedAtSignature(pid: number): string | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	if (process.platform === "linux") {
		try {
			const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
			const closingParenIndex = statText.lastIndexOf(")");
			if (closingParenIndex < 0) return null;
			const fieldsAfterComm = statText
				.slice(closingParenIndex + 2)
				.trim()
				.split(/\s+/u);
			return fieldsAfterComm[19] ?? null;
		} catch {
			return null;
		}
	}
	if (process.platform === "darwin") {
		try {
			const output = execFileSync("ps", ["-p", String(pid), "-o", "lstart="], {
				env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
				encoding: "utf8",
				timeout: 2_000,
				stdio: ["ignore", "pipe", "ignore"],
			}).trim();
			return output.length > 0 ? output : null;
		} catch {
			return null;
		}
	}
	return null;
}

function readBatchProcessObservations(pids: readonly number[]): Map<number, ProcessRuntimeObservation> {
	const results = new Map<number, ProcessRuntimeObservation>();
	const uniqueExternalPids: number[] = [];

	for (const pid of new Set(pids)) {
		if (!Number.isInteger(pid) || pid <= 0) continue;
		if (pid === process.pid) {
			results.set(pid, { alive: true, stopped: false, startedAt: null });
			continue;
		}
		if (!isProcessAlive(pid)) {
			results.set(pid, { alive: false, stopped: false, startedAt: null });
			continue;
		}
		uniqueExternalPids.push(pid);
	}

	if (uniqueExternalPids.length === 0) return results;

	if (process.platform === "linux") {
		for (const pid of uniqueExternalPids) {
			try {
				const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
				const closingParenIndex = statText.lastIndexOf(")");
				if (closingParenIndex < 0) {
					results.set(pid, { alive: true, stopped: false, startedAt: null });
					continue;
				}
				const fieldsAfterComm = statText
					.slice(closingParenIndex + 2)
					.trim()
					.split(/\s+/u);
				const state = fieldsAfterComm[0] ?? "";
				const startedAt = fieldsAfterComm[19] ?? null;
				results.set(pid, {
					alive: state !== "Z" && state !== "X",
					stopped: state.startsWith("T"),
					startedAt,
				});
			} catch {
				results.set(pid, { alive: isProcessAlive(pid), stopped: false, startedAt: null });
			}
		}
		return results;
	}

	if (process.platform === "darwin") {
		try {
			const output = execFileSync("ps", ["-p", uniqueExternalPids.join(","), "-o", "pid=,state=,lstart="], {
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
				const startedAt = match[3] ?? null;
				results.set(pid, {
					alive: !state.startsWith("Z"),
					stopped: state.startsWith("T"),
					startedAt,
				});
			}
		} catch {
			// ps 不可用或全部 PID 刚退出，按逐个 process.kill(pid, 0) 补齐。
		}
	}

	for (const pid of uniqueExternalPids) {
		if (!results.has(pid)) {
			results.set(pid, { alive: isProcessAlive(pid), stopped: false, startedAt: null });
		}
	}
	return results;
}

function isProcessObservedLive(
	pid: number | null | undefined,
	expectedStartedAt: string | null | undefined,
	observations: ReadonlyMap<number, ProcessRuntimeObservation>,
): boolean {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return true;
	const observed = observations.get(pid);
	if (!observed || !observed.alive) return false;
	if (expectedStartedAt && observed.startedAt && observed.startedAt !== expectedStartedAt) {
		return false;
	}
	return true;
}

function isLeaseStillLive(
	lease: HostTestResourceLeaseRecord,
	observations: ReadonlyMap<number, ProcessRuntimeObservation>,
): boolean {
	if (isProcessObservedLive(lease.pid, lease.processStartedAt, observations)) {
		return true;
	}
	// 包装进程被 SIGKILL 后，只要实际被包装的测试/tsc 子进程仍存活，槽位不得提前回收。
	return isProcessObservedLive(lease.childPid, lease.childProcessStartedAt, observations);
}

function readJsonFileOrNull<T>(filePath: string): T | null {
	try {
		return JSON.parse(readFileSync(filePath, "utf8")) as T;
	} catch {
		return null;
	}
}

function writeJsonAtomically(targetFilePath: string, payload: unknown): void {
	const tempFilePath = `${targetFilePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	try {
		writeFileSync(tempFilePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
		renameSync(tempFilePath, targetFilePath);
	} catch (error) {
		try {
			rmSync(tempFilePath, { force: true });
		} catch {
			// 忽略临时文件清理失败。
		}
		throw error;
	}
}

function ensureDirectoryWithUserPermissions(directoryPath: string): void {
	mkdirSync(directoryPath, { recursive: true, mode: 0o700 });
}

function sleepSyncBrief(durationMs: number): void {
	const sharedArray = new Int32Array(new SharedArrayBuffer(4));
	Atomics.wait(sharedArray, 0, 0, durationMs);
}

interface GateMutexOwnerRecord {
	token: string;
	pid: number;
}

function withPoolGateMutex<T>(poolDirectoryPath: string, action: () => T): T {
	const mutexDir = join(poolDirectoryPath, ".gate-mutex");
	const ownerFilePath = join(mutexDir, "owner.json");
	const myToken = `${process.pid}-${randomBytes(6).toString("hex")}`;
	let acquired = false;
	for (let attempt = 0; attempt < MUTEX_ACQUIRE_MAX_ATTEMPTS; attempt++) {
		try {
			mkdirSync(mutexDir, { mode: 0o700 });
			writeJsonAtomically(ownerFilePath, { token: myToken, pid: process.pid } satisfies GateMutexOwnerRecord);
			acquired = true;
			break;
		} catch (error: unknown) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code !== "EEXIST") throw error;
			try {
				const owner = readJsonFileOrNull<GateMutexOwnerRecord>(ownerFilePath);
				const stats = statSync(mutexDir);
				const holderDead = owner && Number.isInteger(owner.pid) && !isProcessAlive(owner.pid);
				const expiredByAge = Date.now() - stats.mtimeMs >= MUTEX_STALE_RECLAIM_MS;
				if (holderDead || expiredByAge) {
					const staleTarget = `${mutexDir}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
					try {
						renameSync(mutexDir, staleTarget);
						rmSync(staleTarget, { recursive: true, force: true });
					} catch {
						// 另一进程已先回收。
					}
					continue;
				}
			} catch {
				continue;
			}
			sleepSyncBrief(MUTEX_RETRY_SLEEP_MS);
		}
	}
	if (!acquired) {
		throw new Error(`无法在限定时间内获取宿主测试闸门内部互斥锁：${mutexDir}`);
	}
	try {
		return action();
	} finally {
		try {
			const currentOwner = readJsonFileOrNull<GateMutexOwnerRecord>(ownerFilePath);
			// 仅在仍持有同一 token 时删除互斥锁目录，避免长时间挂起恢复后误删继任者的活锁。
			if (!currentOwner || currentOwner.token === myToken) {
				rmSync(mutexDir, { recursive: true, force: true });
			}
		} catch {
			// 忽略释放错误。
		}
	}
}

function reclaimStaleSlotInsideMutex(
	slotDirectoryPath: string,
	incompleteSlotReclaimGraceMs: number,
	observations: ReadonlyMap<number, ProcessRuntimeObservation>,
): void {
	if (!existsSync(slotDirectoryPath)) return;
	const leaseFilePath = join(slotDirectoryPath, "lease.json");
	const lease = readJsonFileOrNull<HostTestResourceLeaseRecord>(leaseFilePath);
	if (!lease) {
		try {
			const stats = statSync(slotDirectoryPath);
			if (Date.now() - stats.mtimeMs >= incompleteSlotReclaimGraceMs) {
				rmSync(slotDirectoryPath, { recursive: true, force: true });
			}
		} catch {
			// 忽略。
		}
		return;
	}
	if (!isLeaseStillLive(lease, observations)) {
		try {
			rmSync(slotDirectoryPath, { recursive: true, force: true });
		} catch {
			// 忽略。
		}
	}
}

interface EligibleQueueTicketEntry {
	name: string;
	priority: HostTestResourcePriority;
}

function inspectAndReconcilePoolInsideMutex(options: {
	slotsDirectoryPath: string;
	queueDirectoryPath: string;
	slotLimit: number;
	incompleteSlotReclaimGraceMs: number;
}): {
	eligibleTickets: EligibleQueueTicketEntry[];
	freeSlotIndexes: number[];
	activeHolders: HostTestResourceLeaseRecord[];
} {
	const rawLeases = new Map<number, HostTestResourceLeaseRecord | null>();
	const pidsToCheck: number[] = [];

	for (let slotIndex = 0; slotIndex < options.slotLimit; slotIndex++) {
		const slotDirectoryPath = join(options.slotsDirectoryPath, `slot-${slotIndex}`);
		if (!existsSync(slotDirectoryPath)) continue;
		const lease = readJsonFileOrNull<HostTestResourceLeaseRecord>(join(slotDirectoryPath, "lease.json"));
		rawLeases.set(slotIndex, lease);
		if (lease) {
			pidsToCheck.push(lease.pid);
			if (lease.childPid) pidsToCheck.push(lease.childPid);
		}
	}

	let ticketEntryNames: string[] = [];
	try {
		ticketEntryNames = readdirSync(options.queueDirectoryPath)
			.filter((name) => name.endsWith(".json"))
			.sort();
	} catch {
		ticketEntryNames = [];
	}

	const rawTickets = new Map<string, HostTestResourceQueueTicket | null>();
	for (const entryName of ticketEntryNames) {
		const ticket = readJsonFileOrNull<HostTestResourceQueueTicket>(join(options.queueDirectoryPath, entryName));
		rawTickets.set(entryName, ticket);
		if (ticket) pidsToCheck.push(ticket.pid);
	}

	const observations = readBatchProcessObservations(pidsToCheck);

	const freeSlotIndexes: number[] = [];
	const activeHolders: HostTestResourceLeaseRecord[] = [];
	for (let slotIndex = 0; slotIndex < options.slotLimit; slotIndex++) {
		const slotDirectoryPath = join(options.slotsDirectoryPath, `slot-${slotIndex}`);
		reclaimStaleSlotInsideMutex(slotDirectoryPath, options.incompleteSlotReclaimGraceMs, observations);
		if (!existsSync(slotDirectoryPath)) {
			freeSlotIndexes.push(slotIndex);
		} else {
			const lease = rawLeases.get(slotIndex);
			if (lease) activeHolders.push(lease);
		}
	}

	const eligibleTickets: EligibleQueueTicketEntry[] = [];
	for (const entryName of ticketEntryNames) {
		const ticketFilePath = join(options.queueDirectoryPath, entryName);
		const ticket = rawTickets.get(entryName);
		if (!ticket) {
			try {
				const stats = statSync(ticketFilePath);
				if (Date.now() - stats.mtimeMs >= DEFAULT_INCOMPLETE_SLOT_RECLAIM_GRACE_MS) {
					rmSync(ticketFilePath, { force: true });
				}
			} catch {
				// 忽略。
			}
			continue;
		}
		if (!isProcessObservedLive(ticket.pid, ticket.processStartedAt, observations)) {
			try {
				rmSync(ticketFilePath, { force: true });
			} catch {
				// 忽略。
			}
			continue;
		}
		// 若队首进程被 SIGSTOP（如终端 Ctrl-Z）挂起，不让它无限卡死后续等待者。
		const obs = observations.get(ticket.pid);
		if (obs?.stopped) {
			continue;
		}
		eligibleTickets.push({
			name: entryName,
			priority:
				ticket.priority === "high" ? "high" : ticket.priority === "train_recovery" ? "train_recovery" : "normal",
		});
	}

	return { eligibleTickets, freeSlotIndexes, activeHolders };
}

function orderQueueTicketsWithStarvationGuard(
	eligibleTickets: readonly EligibleQueueTicketEntry[],
	consecutiveHighAcquisitions: number,
	maxConsecutiveHighAcquisitions: number,
): string[] {
	const hasLiveNormal = eligibleTickets.some((ticket) => ticket.priority === "normal");
	const hasLiveElevated = eligibleTickets.some((ticket) => ticket.priority !== "normal");
	// high 与 train_recovery 合并计入防饿死额度，确保连续插队达到上限后 normal 必然按 FIFO 获槽；
	// 优先级序：high（1-3 文件短单测）> train_recovery（主线恢复列车）> normal（常规重型任务）。
	if (hasLiveElevated && (!hasLiveNormal || consecutiveHighAcquisitions < maxConsecutiveHighAcquisitions)) {
		const highNames = eligibleTickets.filter((ticket) => ticket.priority === "high").map((ticket) => ticket.name);
		const recoveryNames = eligibleTickets
			.filter((ticket) => ticket.priority === "train_recovery")
			.map((ticket) => ticket.name);
		const normalNames = eligibleTickets.filter((ticket) => ticket.priority === "normal").map((ticket) => ticket.name);
		return [...highNames, ...recoveryNames, ...normalNames];
	}
	return eligibleTickets.map((ticket) => ticket.name);
}

function computeNextPollIntervalMs(options: {
	explicitPollIntervalMs: number | undefined;
	priority: HostTestResourcePriority;
	queueIndex: number;
	waitedMs: number;
}): number {
	if (options.explicitPollIntervalMs !== undefined) {
		return options.explicitPollIntervalMs;
	}
	// high 与 train_recovery 队首均保持 500ms，防止旧版 500ms 轮询 worktree 抢占刚释放的槽位；
	// normal 或非队首等待者随等待时长阶梯退避，显著降低 .gate-mutex 与 ps 争用。
	if (options.priority !== "normal" && options.queueIndex <= 0) {
		return DEFAULT_POLL_INTERVAL_MS;
	}
	if (options.waitedMs >= ADAPTIVE_POLL_BACKOFF_TIER2_AFTER_MS) {
		return ADAPTIVE_POLL_BACKOFF_TIER2_MS;
	}
	if (options.waitedMs >= ADAPTIVE_POLL_BACKOFF_TIER1_AFTER_MS) {
		return ADAPTIVE_POLL_BACKOFF_TIER1_MS;
	}
	return DEFAULT_POLL_INTERVAL_MS;
}

function formatHoldersSummary(holders: readonly HostTestResourceLeaseRecord[]): string {
	if (holders.length === 0) return "unknown";
	return holders
		.map((lease) => {
			const elapsedSeconds = Math.max(0, Math.round((Date.now() - Date.parse(lease.acquiredAtIso)) / 1000));
			const worktreeLabel = basename(lease.worktreePath) || lease.worktreePath;
			const childSuffix = lease.childPid ? `, child=${lease.childPid}` : "";
			return `pid=${lease.pid}${childSuffix}(${worktreeLabel}, ${lease.commandLabel}, ${elapsedSeconds}s)`;
		})
		.join("; ");
}

function sleepMs(durationMs: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolvePromise, rejectPromise) => {
		if (signal?.aborted) {
			rejectPromise(new Error("Aborted while waiting for host test resource slot"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			rejectPromise(new Error("Aborted while waiting for host test resource slot"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolvePromise();
		}, durationMs);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

const WAIT_EVENTS_TELEMETRY_RELATIVE_DIR = "telemetry";
const WAIT_EVENTS_TELEMETRY_FILE_NAME = "wait-events.jsonl";
const WAIT_EVENTS_MAX_FILE_BYTES = 512 * 1024;
const WAIT_EVENTS_TRIM_KEEP_LINES = 1000;

export function getHostTestResourceWaitEventsPath(gateRootDirectory: string): string {
	return join(gateRootDirectory, WAIT_EVENTS_TELEMETRY_RELATIVE_DIR, WAIT_EVENTS_TELEMETRY_FILE_NAME);
}

function appendHostTestResourceWaitEventBestEffort(
	gateRootDirectory: string,
	event: HostTestResourceWaitEventRecord,
): void {
	try {
		const telemetryDir = join(gateRootDirectory, WAIT_EVENTS_TELEMETRY_RELATIVE_DIR);
		ensureDirectoryWithUserPermissions(telemetryDir);
		const eventsPath = join(telemetryDir, WAIT_EVENTS_TELEMETRY_FILE_NAME);
		appendFileSync(eventsPath, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
		try {
			const stats = statSync(eventsPath);
			if (stats.size > WAIT_EVENTS_MAX_FILE_BYTES) {
				const lines = readFileSync(eventsPath, "utf8")
					.split(/\r?\n/u)
					.filter((line) => line.trim().length > 0);
				if (lines.length > WAIT_EVENTS_TRIM_KEEP_LINES) {
					const trimmed = `${lines.slice(-WAIT_EVENTS_TRIM_KEEP_LINES).join("\n")}\n`;
					const tempPath = `${eventsPath}.trim.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
					writeFileSync(tempPath, trimmed, { encoding: "utf8", mode: 0o600 });
					renameSync(tempPath, eventsPath);
				}
			}
		} catch {
			// 滚动截断非致命
		}
	} catch {
		// 等待遥测写入非致命，绝不阻断或拖慢测试闸门
	}
}

export function readHostTestResourceWaitEvents(options?: {
	gateRootDirectoryPath?: string;
	sinceEpochMs?: number;
	untilEpochMs?: number;
	pid?: number;
	pool?: HostTestResourcePool;
	limit?: number;
	env?: NodeJS.ProcessEnv;
}): HostTestResourceWaitEventRecord[] {
	const gateRootDirectory =
		options?.gateRootDirectoryPath ?? resolveHostTestResourceGateRootDirectory(options?.env ?? process.env);
	const eventsPath = getHostTestResourceWaitEventsPath(gateRootDirectory);
	if (!existsSync(eventsPath)) return [];
	let raw: string;
	try {
		raw = readFileSync(eventsPath, "utf8");
	} catch {
		return [];
	}
	const out: HostTestResourceWaitEventRecord[] = [];
	for (const line of raw.split(/\r?\n/u)) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as Partial<HostTestResourceWaitEventRecord>;
			if (
				parsed.schemaVersion !== 1 ||
				typeof parsed.pool !== "string" ||
				typeof parsed.waitedMs !== "number" ||
				typeof parsed.heldMs !== "number" ||
				typeof parsed.worktreePath !== "string" ||
				typeof parsed.releasedAtIso !== "string" ||
				typeof parsed.enqueuedAtIso !== "string"
			) {
				continue;
			}
			const releasedMs = Date.parse(parsed.releasedAtIso);
			if (options?.sinceEpochMs !== undefined && Number.isFinite(releasedMs) && releasedMs < options.sinceEpochMs) {
				continue;
			}
			if (options?.untilEpochMs !== undefined && Number.isFinite(releasedMs) && releasedMs > options.untilEpochMs) {
				continue;
			}
			if (options?.pid !== undefined && parsed.pid !== options.pid) continue;
			if (options?.pool !== undefined && parsed.pool !== options.pool) continue;
			out.push(parsed as HostTestResourceWaitEventRecord);
		} catch {
			// 跳过损坏行
		}
	}
	if (options?.limit !== undefined && options.limit > 0 && out.length > options.limit) {
		return out.slice(-options.limit);
	}
	return out;
}

function applyOptionalLowPriority(env: NodeJS.ProcessEnv): void {
	const raw = env[HOST_TEST_LOW_PRIORITY_ENV_VAR]?.trim().toLowerCase();
	if (raw !== "1" && raw !== "true") return;
	try {
		setPriority(0, 10);
	} catch {
		// 部分受限环境不允许调整 nice 值，非致命。
	}
}

export async function acquireHostTestResourceSlot(
	options: AcquireHostTestResourceSlotOptions,
): Promise<AcquiredHostTestResourceSlot> {
	const env = options.env ?? process.env;
	applyOptionalLowPriority(env);

	if (isHostTestResourceGateBypassed(env, options.forceEnable)) {
		return {
			pool: options.pool,
			bypassed: true,
			slotIndex: null,
			waitedMs: 0,
			updateChildProcess: () => {},
			release: () => {},
		};
	}

	const slotLimit = options.slotLimit ?? resolveHostTestResourcePoolLimit(options.pool, env);
	const explicitPollIntervalMs = options.pollIntervalMs;
	const waitNoticeDelayMs = options.waitNoticeDelayMs ?? DEFAULT_WAIT_NOTICE_DELAY_MS;
	const waitNoticeRepeatIntervalMs = options.waitNoticeRepeatIntervalMs ?? DEFAULT_WAIT_NOTICE_REPEAT_INTERVAL_MS;
	const incompleteSlotReclaimGraceMs =
		options.incompleteSlotReclaimGraceMs ?? DEFAULT_INCOMPLETE_SLOT_RECLAIM_GRACE_MS;
	const myPriority: HostTestResourcePriority =
		options.priority ?? resolveExplicitHostTestResourcePriority(env) ?? "normal";
	const maxConsecutiveHighAcquisitions = Math.max(
		1,
		options.maxConsecutiveHighAcquisitions ?? HOST_TEST_PRIORITY_MAX_CONSECUTIVE_HIGH_ACQUISITIONS,
	);
	const stderrWrite = options.stderrWrite ?? ((text: string) => process.stderr.write(text));
	const worktreePath = options.worktreePath ?? process.cwd();

	const gateRootDirectoryPath = options.gateRootDirectoryPath ?? resolveHostTestResourceGateRootDirectory(env);
	const poolDirectoryPath = join(gateRootDirectoryPath, options.pool);
	const slotsDirectoryPath = join(poolDirectoryPath, "slots");
	const queueDirectoryPath = join(poolDirectoryPath, "queue");
	const priorityStateFilePath = join(poolDirectoryPath, "priority-state.json");
	ensureDirectoryWithUserPermissions(slotsDirectoryPath);
	ensureDirectoryWithUserPermissions(queueDirectoryPath);

	const selfPid = process.pid;
	const selfStartedAt = readProcessStartedAtSignature(selfPid);
	const leaseToken = `${selfPid}-${randomBytes(8).toString("hex")}`;
	const waitStartedAtMs = Date.now();
	const ticketFileName = `${String(waitStartedAtMs).padStart(15, "0")}-${String(selfPid).padStart(7, "0")}-${randomBytes(4).toString("hex")}.json`;
	const ticketFilePath = join(queueDirectoryPath, ticketFileName);

	const ticketRecord: HostTestResourceQueueTicket = {
		pid: selfPid,
		processStartedAt: selfStartedAt,
		worktreePath,
		testRun: options.testRun ?? null,
		commandLabel: options.commandLabel,
		enqueuedAtIso: new Date(waitStartedAtMs).toISOString(),
		priority: myPriority,
	};
	writeJsonAtomically(ticketFilePath, ticketRecord);

	let released = false;
	let releaseDependencies: (() => void) | undefined;
	let acquiredSlotDirectoryPath: string | null = null;
	let acquiredSlotIndex: number | null = null;
	let acquiredAtMs: number | null = null;
	let recordedWaitedMs = 0;
	// 写票和进程检查也会耗时。只有实际未能获槽才算排队。
	let wasQueued = false;
	let activeLeaseRecord: HostTestResourceLeaseRecord | null = null;
	let printedWaitNotice = false;
	let lastNoticeAtMs = 0;

	const recordWaitEventOnce = (outcome: "released" | "aborted") => {
		const releasedAtMs = Date.now();
		const effectiveWaitedMs = acquiredAtMs !== null ? recordedWaitedMs : Math.max(0, releasedAtMs - waitStartedAtMs);
		const heldMs = acquiredAtMs !== null ? Math.max(0, releasedAtMs - acquiredAtMs) : 0;
		appendHostTestResourceWaitEventBestEffort(gateRootDirectoryPath, {
			schemaVersion: 1,
			pool: options.pool,
			priority: myPriority,
			testRun: options.testRun ?? null,
			commandLabel: options.commandLabel,
			worktreePath,
			pid: selfPid,
			slotIndex: acquiredSlotIndex,
			enqueuedAtIso: ticketRecord.enqueuedAtIso,
			acquiredAtIso: acquiredAtMs !== null ? new Date(acquiredAtMs).toISOString() : null,
			releasedAtIso: new Date(releasedAtMs).toISOString(),
			wasQueued,
			waitedMs: effectiveWaitedMs,
			heldMs,
			outcome,
		});
	};

	const removeTicketSafely = () => {
		try {
			rmSync(ticketFilePath, { force: true });
		} catch {
			// 忽略已清理票据。
		}
	};

	const updateChildProcess = (childPid: number) => {
		if (released || !acquiredSlotDirectoryPath || !activeLeaseRecord) return;
		if (!Number.isInteger(childPid) || childPid <= 0) return;
		const childStartedAt = readProcessStartedAtSignature(childPid);
		try {
			withPoolGateMutex(poolDirectoryPath, () => {
				if (released || !acquiredSlotDirectoryPath || !activeLeaseRecord) return;
				const leasePath = join(acquiredSlotDirectoryPath, "lease.json");
				const currentLease = readJsonFileOrNull<HostTestResourceLeaseRecord>(leasePath);
				if (currentLease?.leaseToken !== leaseToken) return;
				activeLeaseRecord = {
					...currentLease,
					childPid,
					childProcessStartedAt: childStartedAt,
				};
				writeJsonAtomically(leasePath, activeLeaseRecord);
			});
		} catch {
			// 记录子进程失败不影响主流程。
		}
	};

	const releaseWithOutcome = (outcome: "released" | "aborted") => {
		if (released) return;
		released = true;
		process.removeListener("exit", exitCleanupHandler);
		removeTicketSafely();
		const slotDirToRelease = acquiredSlotDirectoryPath;
		acquiredSlotDirectoryPath = null;
		activeLeaseRecord = null;
		if (slotDirToRelease) {
			try {
				withPoolGateMutex(poolDirectoryPath, () => {
					const leasePath = join(slotDirToRelease, "lease.json");
					const currentLease = readJsonFileOrNull<HostTestResourceLeaseRecord>(leasePath);
					// 仅当槽位租约仍属于本实例时才删除，绝不误删已被他人接管的活槽位。
					if (currentLease && currentLease.leaseToken !== leaseToken) return;
					rmSync(slotDirToRelease, { recursive: true, force: true });
				});
			} catch {
				// 忽略已清理槽位。
			}
		}
		recordWaitEventOnce(outcome);
		releaseDependencies?.();
	};

	const release = () => {
		releaseWithOutcome("released");
	};

	const exitCleanupHandler = () => {
		release();
	};
	process.on("exit", exitCleanupHandler);

	try {
		releaseDependencies = await reserveDependencies("read", gateRootDirectoryPath, options.signal);
		while (true) {
			if (options.signal?.aborted) {
				throw new Error("Aborted while waiting for host test resource slot");
			}

			const pollOutcome = withPoolGateMutex(poolDirectoryPath, () => {
				const { eligibleTickets, freeSlotIndexes, activeHolders } = inspectAndReconcilePoolInsideMutex({
					slotsDirectoryPath,
					queueDirectoryPath,
					slotLimit,
					incompleteSlotReclaimGraceMs,
				});
				const currentPriorityState = readJsonFileOrNull<HostTestResourcePriorityState>(priorityStateFilePath);
				const consecutiveHighAcquisitions = Math.max(
					0,
					Math.floor(currentPriorityState?.consecutiveHighAcquisitions ?? 0),
				);
				const orderedTicketNames = orderQueueTicketsWithStarvationGuard(
					eligibleTickets,
					consecutiveHighAcquisitions,
					maxConsecutiveHighAcquisitions,
				);
				const myQueueIndex = orderedTicketNames.indexOf(ticketFileName);
				const eligibleByOrder = myQueueIndex < 0 || myQueueIndex < Math.max(1, freeSlotIndexes.length);

				const chosenSlotIndex = freeSlotIndexes[0];
				if (chosenSlotIndex !== undefined && eligibleByOrder) {
					const slotDirectoryPath = join(slotsDirectoryPath, `slot-${chosenSlotIndex}`);
					const leaseRecord: HostTestResourceLeaseRecord = {
						leaseToken,
						pid: selfPid,
						processStartedAt: selfStartedAt,
						childPid: null,
						childProcessStartedAt: null,
						worktreePath,
						pool: options.pool,
						testRun: options.testRun ?? null,
						commandLabel: options.commandLabel,
						enqueuedAtIso: wasQueued ? ticketRecord.enqueuedAtIso : undefined,
						acquiredAtIso: new Date().toISOString(),
					};
					mkdirSync(slotDirectoryPath, { mode: 0o700 });
					try {
						writeJsonAtomically(join(slotDirectoryPath, "lease.json"), leaseRecord);
					} catch (error) {
						rmSync(slotDirectoryPath, { recursive: true, force: true });
						throw error;
					}
					const hasEarlierLiveNormal = eligibleTickets.some(
						(ticket) => ticket.priority === "normal" && ticket.name < ticketFileName,
					);
					const nextConsecutiveHigh =
						myPriority !== "normal" && hasEarlierLiveNormal ? consecutiveHighAcquisitions + 1 : 0;
					if (nextConsecutiveHigh !== consecutiveHighAcquisitions || currentPriorityState === null) {
						try {
							writeJsonAtomically(priorityStateFilePath, {
								consecutiveHighAcquisitions: nextConsecutiveHigh,
							} satisfies HostTestResourcePriorityState);
						} catch {
							// 优先级状态写入失败不阻断已获槽执行。
						}
					}
					removeTicketSafely();
					return {
						acquired: true as const,
						slotIndex: chosenSlotIndex,
						slotDirectoryPath,
						leaseRecord,
					};
				}

				return {
					acquired: false as const,
					myQueueIndex,
					queueLength: eligibleTickets.length,
					activeHolders,
				};
			});

			if (pollOutcome.acquired) {
				acquiredSlotDirectoryPath = pollOutcome.slotDirectoryPath;
				acquiredSlotIndex = pollOutcome.slotIndex;
				acquiredAtMs = Date.now();
				activeLeaseRecord = pollOutcome.leaseRecord;
				const waitedMs = Math.max(0, acquiredAtMs - waitStartedAtMs);
				recordedWaitedMs = waitedMs;
				if (printedWaitNotice) {
					stderrWrite(
						`[test-resource-gate] 已获得 ${options.pool} 槽位 #${pollOutcome.slotIndex}（等待 ${(waitedMs / 1000).toFixed(1)}s）。\n`,
					);
				}
				return {
					pool: options.pool,
					bypassed: false,
					slotIndex: pollOutcome.slotIndex,
					waitedMs,
					updateChildProcess,
					release,
				};
			}

			wasQueued = true;
			const nowMs = Date.now();
			const waitedMs = nowMs - waitStartedAtMs;
			if (
				waitedMs >= waitNoticeDelayMs &&
				(!printedWaitNotice || nowMs - lastNoticeAtMs >= waitNoticeRepeatIntervalMs)
			) {
				printedWaitNotice = true;
				lastNoticeAtMs = nowMs;
				const position = pollOutcome.myQueueIndex >= 0 ? pollOutcome.myQueueIndex + 1 : 1;
				const holders = formatHoldersSummary(pollOutcome.activeHolders);
				const prioritySuffix = myPriority !== "normal" ? `, priority=${myPriority}` : "";
				stderrWrite(
					`[test-resource-gate] 排队等待 ${options.pool} 槽位 (limit=${slotLimit}${prioritySuffix}, queue=${position}/${Math.max(position, pollOutcome.queueLength)})；当前持有者: ${holders}\n`,
				);
			}

			await sleepMs(
				computeNextPollIntervalMs({
					explicitPollIntervalMs,
					priority: myPriority,
					queueIndex: pollOutcome.myQueueIndex,
					waitedMs,
				}),
				options.signal,
			);
		}
	} catch (error) {
		releaseWithOutcome("aborted");
		throw error;
	}
}

function isValidLeaseRecord(raw: unknown): raw is HostTestResourceLeaseRecord {
	if (!raw || typeof raw !== "object") return false;
	const candidate = raw as Partial<HostTestResourceLeaseRecord>;
	return typeof candidate.pid === "number" && Number.isInteger(candidate.pid) && candidate.pid > 0;
}

function isValidQueueTicket(raw: unknown): raw is HostTestResourceQueueTicket {
	if (!raw || typeof raw !== "object") return false;
	const candidate = raw as Partial<HostTestResourceQueueTicket>;
	return typeof candidate.pid === "number" && Number.isInteger(candidate.pid) && candidate.pid > 0;
}

function observeProcessesForGateInspection(
	pids: readonly number[],
	deps?: InspectHostTestResourceGateActivityDeps,
): ReadonlyMap<number, ProcessRuntimeObservation> {
	if (deps?.observeProcesses) {
		const rawMap = deps.observeProcesses(pids);
		const normalized = new Map<number, ProcessRuntimeObservation>();
		for (const [pid, obs] of rawMap.entries()) {
			normalized.set(pid, {
				alive: obs.alive,
				stopped: Boolean(obs.stopped),
				startedAt: obs.startedAt,
			});
		}
		return normalized;
	}
	if (deps?.isProcessAlive || deps?.readProcessStartedAtSignature) {
		const checkAlive = deps.isProcessAlive ?? isProcessAlive;
		const readStartedAt = deps.readProcessStartedAtSignature ?? readProcessStartedAtSignature;
		const normalized = new Map<number, ProcessRuntimeObservation>();
		for (const pid of new Set(pids)) {
			if (!Number.isInteger(pid) || pid <= 0) continue;
			const alive = checkAlive(pid);
			normalized.set(pid, {
				alive,
				stopped: false,
				startedAt: alive ? readStartedAt(pid) : null,
			});
		}
		return normalized;
	}
	const observations = readBatchProcessObservations(pids);
	// 对当前进程自身补齐启动签名，避免测试或同进程调用传入过期 processStartedAt 时跳过比对。
	const selfObservation = observations.get(process.pid);
	if (selfObservation && selfObservation.startedAt === null) {
		observations.set(process.pid, {
			...selfObservation,
			startedAt: readProcessStartedAtSignature(process.pid),
		});
	}
	return observations;
}

function isInspectProcessLive(
	pid: number | null | undefined,
	expectedStartedAt: string | null | undefined,
	observations: ReadonlyMap<number, ProcessRuntimeObservation>,
	options?: { excludeStopped?: boolean },
): boolean {
	if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
	const observed = observations.get(pid);
	if (!observed || !observed.alive) return false;
	if (options?.excludeStopped && observed.stopped) return false;
	if (expectedStartedAt && observed.startedAt && observed.startedAt !== expectedStartedAt) {
		return false;
	}
	return true;
}

function isMissingDirectoryError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

type GateInspectionFileReadResult =
	| { status: "ok"; value: unknown }
	| { status: "missing" }
	| { status: "malformed" }
	| { status: "unreadable"; error: unknown };

function readJsonFileForGateInspection(filePath: string): GateInspectionFileReadResult {
	let rawText: string;
	try {
		rawText = readFileSync(filePath, "utf8");
	} catch (error) {
		if (isMissingDirectoryError(error)) {
			return { status: "missing" };
		}
		return { status: "unreadable", error };
	}
	try {
		return { status: "ok", value: JSON.parse(rawText) };
	} catch {
		return { status: "malformed" };
	}
}

/**
 * 纯只读扫描宿主机测试资源并发闸门四池的实时占槽与排队活跃度：
 * - 绝不获取 `.gate-mutex`，绝不创建或修改任何目录/文件；
 * - 严格按「先 queue 后 slots」扫描（与获槽「先写 lease 再删 queue」相反），彻底消除交接瞬间漏报窗口；
 * - 结合进程存活、僵尸过滤与启动签名剔除已退出僵尸记录，排队项同步排除 Ctrl-Z 挂起（SIGSTOP）进程；
 * - 目录或单文件不存在（ENOENT）视为空；目录或单文件遇到非 ENOENT/ENOTDIR 的权限或 I/O 读取失败按 fail-closed 标记 `busy: true`。
 */
export function inspectHostTestResourceGateActivity(
	env: NodeJS.ProcessEnv = process.env,
	deps?: InspectHostTestResourceGateActivityDeps,
): HostTestResourceGateActivitySnapshot {
	const gateRootDirectory = resolveHostTestResourceGateRootDirectory(env);
	const rawByPool = new Map<
		HostTestResourcePool,
		{
			leases: HostTestResourceLeaseRecord[];
			tickets: HostTestResourceQueueTicket[];
		}
	>();
	const candidatePids: number[] = [];
	const unreadablePoolSet = new Set<HostTestResourcePool>();
	const inspectErrors: string[] = [];

	for (const pool of ALL_HOST_TEST_RESOURCE_POOLS) {
		const leases: HostTestResourceLeaseRecord[] = [];
		const tickets: HostTestResourceQueueTicket[] = [];
		const poolDir = join(gateRootDirectory, pool);
		const slotsDir = join(poolDir, "slots");
		const queueDir = join(poolDir, "queue");

		// 1) 先扫 queue 再扫 slots，与 acquire「先落盘 lease.json 再删 queue 票据」逆序，防止获槽瞬间两端双漏。
		try {
			for (const entry of readdirSync(queueDir).sort()) {
				if (!entry.endsWith(".json")) continue;
				const ticketPath = join(queueDir, entry);
				const readResult = readJsonFileForGateInspection(ticketPath);
				if (readResult.status === "unreadable") {
					unreadablePoolSet.add(pool);
					inspectErrors.push(
						`读取 ${pool}/queue/${entry} 失败：${readResult.error instanceof Error ? readResult.error.message : String(readResult.error)}`,
					);
					continue;
				}
				if (readResult.status === "missing") continue;
				if (readResult.status === "malformed" || !isValidQueueTicket(readResult.value)) {
					deps?.onMalformedEntry?.();
					continue;
				}
				tickets.push(readResult.value);
				candidatePids.push(readResult.value.pid);
			}
		} catch (error) {
			if (!isMissingDirectoryError(error)) {
				unreadablePoolSet.add(pool);
				inspectErrors.push(`读取 ${pool}/queue 失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}

		// 2) 再扫 slots
		try {
			for (const entry of readdirSync(slotsDir)) {
				if (!entry.startsWith("slot-")) continue;
				const leasePath = join(slotsDir, entry, "lease.json");
				const readResult = readJsonFileForGateInspection(leasePath);
				if (readResult.status === "unreadable") {
					unreadablePoolSet.add(pool);
					inspectErrors.push(
						`读取 ${pool}/slots/${entry}/lease.json 失败：${readResult.error instanceof Error ? readResult.error.message : String(readResult.error)}`,
					);
					continue;
				}
				if (readResult.status === "missing") continue;
				if (readResult.status === "malformed" || !isValidLeaseRecord(readResult.value)) {
					deps?.onMalformedEntry?.();
					continue;
				}
				leases.push(readResult.value);
				candidatePids.push(readResult.value.pid);
				if (
					readResult.value.childPid &&
					Number.isInteger(readResult.value.childPid) &&
					readResult.value.childPid > 0
				) {
					candidatePids.push(readResult.value.childPid);
				}
			}
		} catch (error) {
			if (!isMissingDirectoryError(error)) {
				unreadablePoolSet.add(pool);
				inspectErrors.push(`读取 ${pool}/slots 失败：${error instanceof Error ? error.message : String(error)}`);
			}
		}

		rawByPool.set(pool, { leases, tickets });
	}

	const observations = observeProcessesForGateInspection(candidatePids, deps);
	const pools = {} as Record<HostTestResourcePool, HostTestResourcePoolActivity>;
	let totalActiveSlots = 0;
	let totalQueuedWaiters = 0;

	for (const pool of ALL_HOST_TEST_RESOURCE_POOLS) {
		const raw = rawByPool.get(pool) ?? { leases: [], tickets: [] };
		const activeLeasePids = new Set<number>();
		const activeCommands: string[] = [];
		let activeSlots = 0;

		for (const lease of raw.leases) {
			const live =
				isInspectProcessLive(lease.pid, lease.processStartedAt, observations) ||
				isInspectProcessLive(lease.childPid, lease.childProcessStartedAt, observations);
			if (!live) continue;
			activeSlots += 1;
			activeLeasePids.add(lease.pid);
			deps?.onLiveEntry?.({
				pool,
				testRun: lease.testRun,
				since: lease.acquiredAtIso,
				enqueuedAtIso: lease.enqueuedAtIso,
				position: null,
			});
			if (lease.childPid && Number.isInteger(lease.childPid) && lease.childPid > 0) {
				activeLeasePids.add(lease.childPid);
			}
			if (typeof lease.commandLabel === "string" && lease.commandLabel.trim().length > 0) {
				activeCommands.push(lease.commandLabel.trim());
			}
		}

		const seenQueuedPids = new Set<number>();
		const liveTickets: HostTestResourceQueueTicket[] = [];
		const queuedCommands: string[] = [];
		let queuedWaiters = 0;

		for (const ticket of raw.tickets) {
			if (activeLeasePids.has(ticket.pid) || seenQueuedPids.has(ticket.pid)) continue;
			if (!isInspectProcessLive(ticket.pid, ticket.processStartedAt, observations, { excludeStopped: true })) {
				continue;
			}
			seenQueuedPids.add(ticket.pid);
			liveTickets.push(ticket);
			queuedWaiters += 1;
			if (typeof ticket.commandLabel === "string" && ticket.commandLabel.trim().length > 0) {
				queuedCommands.push(ticket.commandLabel.trim());
			}
		}

		if (deps?.onLiveEntry && liveTickets.length) {
			const state = readJsonFileOrNull<HostTestResourcePriorityState>(
				join(gateRootDirectory, pool, "priority-state.json"),
			);
			const ordered = orderQueueTicketsWithStarvationGuard(
				liveTickets.map((ticket, index) => ({ name: String(index), priority: ticket.priority ?? "normal" })),
				state?.consecutiveHighAcquisitions ?? 0,
				HOST_TEST_PRIORITY_MAX_CONSECUTIVE_HIGH_ACQUISITIONS,
			);
			for (const [position, key] of ordered.entries()) {
				const ticket = liveTickets[Number(key)];
				if (ticket)
					deps.onLiveEntry({ pool, testRun: ticket.testRun, since: ticket.enqueuedAtIso, position: position + 1 });
			}
		}
		totalActiveSlots += activeSlots;
		totalQueuedWaiters += queuedWaiters;
		pools[pool] = {
			pool,
			limit: resolveHostTestResourcePoolLimit(pool, env),
			activeSlots,
			queuedWaiters,
			activeCommands,
			queuedCommands,
		};
	}

	const unreadablePools = [...unreadablePoolSet];
	return {
		gateRootDirectory,
		busy: totalActiveSlots > 0 || totalQueuedWaiters > 0 || unreadablePools.length > 0,
		totalActiveSlots,
		totalQueuedWaiters,
		unreadablePools,
		inspectErrors,
		pools,
	};
}
