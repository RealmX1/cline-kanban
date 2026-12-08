import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { setPriority, tmpdir } from "node:os";
import { basename, join } from "node:path";

import { RUNTIME_INTEGRATION_SERIAL_FILES } from "../runtime-integration-serial-files";

export type HostTestResourcePool = "heavy-test" | "light-test" | "typecheck";

export interface HostTestResourceLeaseRecord {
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
	pid: number;
	processStartedAt: string | null;
	worktreePath: string;
	commandLabel: string;
	enqueuedAtIso: string;
}

interface ProcessRuntimeObservation {
	alive: boolean;
	stopped: boolean;
	startedAt: string | null;
}

export interface AcquireHostTestResourceSlotOptions {
	pool: HostTestResourcePool;
	commandLabel: string;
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

const DEFAULT_POOL_LIMITS: Record<HostTestResourcePool, number> = {
	"heavy-test": 1,
	"light-test": 3,
	typecheck: 2,
};

const POOL_LIMIT_ENV_VARS: Record<HostTestResourcePool, string> = {
	"heavy-test": "KANBAN_TEST_HEAVY_SLOT_LIMIT",
	"light-test": "KANBAN_TEST_LIGHT_SLOT_LIMIT",
	typecheck: "KANBAN_TEST_TYPECHECK_SLOT_LIMIT",
};

const DEFAULT_POLL_INTERVAL_MS = 500;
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

const VITEST_FLAGS_TAKING_VALUE = new Set([
	"--project",
	"-p",
	"--reporter",
	"--outputFile",
	"-c",
	"--config",
	"-t",
	"--testNamePattern",
	"--maxWorkers",
	"--minWorkers",
	"--pool",
	"--testTimeout",
	"--hookTimeout",
	"--bail",
	"--retry",
	"--root",
	"-r",
	"--dir",
	"--mode",
	"--shard",
	"--exclude",
	"--include",
	"--setupFiles",
	"--environment",
	"--sequence.seed",
	"--coverage.reporter",
	"--mergeReports",
]);

const TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;

function parsePositiveIntegerEnv(value: string | undefined, fallback: number): number {
	if (!value) return fallback;
	const parsed = Number.parseInt(value.trim(), 10);
	return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
}

export function resolveHostTestResourceGateRootDirectory(env: NodeJS.ProcessEnv = process.env): string {
	const explicitDir = env[HOST_TEST_RESOURCE_GATE_DIR_ENV_VAR]?.trim();
	if (explicitDir) return explicitDir;
	const uid = typeof process.getuid === "function" ? String(process.getuid()) : "default";
	// 在 POSIX 上固定落到 /tmp，确保同一物理机上不同 $HOME / $TMPDIR 的多 Kanban 实例与全部 worktree 共享同一闸门。
	const baseTempDirectory = process.platform === "win32" ? tmpdir() : "/tmp";
	return join(baseTempDirectory, `cline-kanban-host-test-gate-${uid}`);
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
	if (raw === "heavy-test" || raw === "light-test" || raw === "typecheck") {
		return raw;
	}
	return null;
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

	for (const token of args) {
		if (expectValueForPreviousFlag) {
			expectValueForPreviousFlag = false;
			continue;
		}
		if (token === "--") continue;
		if (token.startsWith("-")) {
			if (token === "--run" || token === "--run=true") {
				hasRunFlag = true;
			} else if (token === "--watch" || token === "-w" || token === "--watch=true") {
				explicitWatchState = true;
			} else if (token === "--watch=false" || token === "--no-watch") {
				explicitWatchState = false;
			}
			const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
			if (!token.includes("=") && VITEST_FLAGS_TAKING_VALUE.has(flagName)) {
				expectValueForPreviousFlag = true;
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

export function classifyVitestResourcePool(args: readonly string[]): "heavy-test" | "light-test" {
	const positionalArguments: string[] = [];
	let subcommandSkipped = false;
	let expectValueForPreviousFlag = false;

	for (const token of args) {
		if (expectValueForPreviousFlag) {
			expectValueForPreviousFlag = false;
			continue;
		}
		if (token === "--") {
			continue;
		}
		if (token.startsWith("-")) {
			const flagName = token.includes("=") ? token.slice(0, token.indexOf("=")) : token;
			if (!token.includes("=") && VITEST_FLAGS_TAKING_VALUE.has(flagName)) {
				expectValueForPreviousFlag = true;
			}
			continue;
		}
		if (!subcommandSkipped && (token === "run" || token === "watch" || token === "related" || token === "list")) {
			subcommandSkipped = true;
			if (token === "related") {
				// `vitest related` 传入源码文件可能扇出大量测试，保守归入 heavy-test。
				return "heavy-test";
			}
			continue;
		}
		positionalArguments.push(token);
	}

	if (positionalArguments.length === 0 || positionalArguments.length > LIGHT_TEST_MAX_EXPLICIT_FILE_COUNT) {
		return "heavy-test";
	}
	const allAreExplicitTestFiles = positionalArguments.every((arg) => TEST_FILE_PATTERN.test(arg));
	if (!allAreExplicitTestFiles) return "heavy-test";
	// 命中串行集成清单的用例（tmux、PTY host、Playwright、进程表快照、RSS/墙钟绊线）严禁进入并发 light-test 池。
	if (positionalArguments.some((arg) => matchesSerialIntegrationTestPath(arg))) {
		return "heavy-test";
	}
	return "light-test";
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

function inspectAndReconcilePoolInsideMutex(options: {
	slotsDirectoryPath: string;
	queueDirectoryPath: string;
	slotLimit: number;
	incompleteSlotReclaimGraceMs: number;
}): {
	eligibleTicketNames: string[];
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

	const eligibleTicketNames: string[] = [];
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
		eligibleTicketNames.push(entryName);
	}

	return { eligibleTicketNames, freeSlotIndexes, activeHolders };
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
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const waitNoticeDelayMs = options.waitNoticeDelayMs ?? DEFAULT_WAIT_NOTICE_DELAY_MS;
	const waitNoticeRepeatIntervalMs = options.waitNoticeRepeatIntervalMs ?? DEFAULT_WAIT_NOTICE_REPEAT_INTERVAL_MS;
	const incompleteSlotReclaimGraceMs =
		options.incompleteSlotReclaimGraceMs ?? DEFAULT_INCOMPLETE_SLOT_RECLAIM_GRACE_MS;
	const stderrWrite = options.stderrWrite ?? ((text: string) => process.stderr.write(text));
	const worktreePath = options.worktreePath ?? process.cwd();

	const gateRootDirectoryPath = options.gateRootDirectoryPath ?? resolveHostTestResourceGateRootDirectory(env);
	const poolDirectoryPath = join(gateRootDirectoryPath, options.pool);
	const slotsDirectoryPath = join(poolDirectoryPath, "slots");
	const queueDirectoryPath = join(poolDirectoryPath, "queue");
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
		commandLabel: options.commandLabel,
		enqueuedAtIso: new Date(waitStartedAtMs).toISOString(),
	};
	writeJsonAtomically(ticketFilePath, ticketRecord);

	let released = false;
	let acquiredSlotDirectoryPath: string | null = null;
	let activeLeaseRecord: HostTestResourceLeaseRecord | null = null;
	let printedWaitNotice = false;
	let lastNoticeAtMs = 0;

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

	const release = () => {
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
	};

	const exitCleanupHandler = () => {
		release();
	};
	process.on("exit", exitCleanupHandler);

	try {
		while (true) {
			if (options.signal?.aborted) {
				throw new Error("Aborted while waiting for host test resource slot");
			}

			const pollOutcome = withPoolGateMutex(poolDirectoryPath, () => {
				const { eligibleTicketNames, freeSlotIndexes, activeHolders } = inspectAndReconcilePoolInsideMutex({
					slotsDirectoryPath,
					queueDirectoryPath,
					slotLimit,
					incompleteSlotReclaimGraceMs,
				});
				const myQueueIndex = eligibleTicketNames.indexOf(ticketFileName);
				const eligibleByFifo = myQueueIndex < 0 || myQueueIndex < Math.max(1, freeSlotIndexes.length);

				const chosenSlotIndex = freeSlotIndexes[0];
				if (chosenSlotIndex !== undefined && eligibleByFifo) {
					const slotDirectoryPath = join(slotsDirectoryPath, `slot-${chosenSlotIndex}`);
					const leaseRecord: HostTestResourceLeaseRecord = {
						leaseToken,
						pid: selfPid,
						processStartedAt: selfStartedAt,
						childPid: null,
						childProcessStartedAt: null,
						worktreePath,
						pool: options.pool,
						commandLabel: options.commandLabel,
						acquiredAtIso: new Date().toISOString(),
					};
					mkdirSync(slotDirectoryPath, { mode: 0o700 });
					try {
						writeJsonAtomically(join(slotDirectoryPath, "lease.json"), leaseRecord);
					} catch (error) {
						rmSync(slotDirectoryPath, { recursive: true, force: true });
						throw error;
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
					queueLength: eligibleTicketNames.length,
					activeHolders,
				};
			});

			if (pollOutcome.acquired) {
				acquiredSlotDirectoryPath = pollOutcome.slotDirectoryPath;
				activeLeaseRecord = pollOutcome.leaseRecord;
				const waitedMs = Date.now() - waitStartedAtMs;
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
				stderrWrite(
					`[test-resource-gate] 排队等待 ${options.pool} 槽位 (limit=${slotLimit}, queue=${position}/${Math.max(position, pollOutcome.queueLength)})；当前持有者: ${holders}\n`,
				);
			}

			await sleepMs(pollIntervalMs, options.signal);
		}
	} catch (error) {
		release();
		throw error;
	}
}
