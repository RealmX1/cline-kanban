import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";

export const MAINLINE_TEST_TRAIN_SCHEMA_VERSION = 1 as const;
export const MAINLINE_TEST_TRAIN_STATE_DIR_ENV_VAR = "KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const GIT_OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
// 进程内互斥表：防止同一进程对同一 SQLite 锁文件二次打开/关闭触发 POSIX fcntl 同进程释放锁语义。
const activeInProcessTrainLockDatabasePaths = new Set<string>();

export const mainlineTrainStageNameSchema = z.enum(["typecheck", "web:typecheck", "lint", "web:test", "root-tests"]);
export type MainlineTrainStageName = z.infer<typeof mainlineTrainStageNameSchema>;

export const platformGreenWatermarkSchema = z.strictObject({
	platformKey: z.string().min(1),
	osPlatform: z.string().min(1),
	cpuArch: z.string().min(1),
	nodeVersion: z.string().min(1),
	environmentKeySha256: z.string().regex(SHA256_PATTERN),
	lastGreenCommitSha: z.string().regex(GIT_OBJECT_ID_PATTERN),
	lastGreenTreeOid: z.string().regex(GIT_OBJECT_ID_PATTERN),
	lastGreenContentManifestSha256: z.string().regex(SHA256_PATTERN),
	verifiedAtIso: z.string().min(1),
	trainRunId: z.string().min(1),
	receiptPaths: z.record(z.string(), z.string()),
});
export type PlatformGreenWatermark = z.infer<typeof platformGreenWatermarkSchema>;

export const mainlineTrainStageOutcomeSchema = z.strictObject({
	stage: mainlineTrainStageNameSchema,
	status: z.enum(["passed", "reused", "failed", "skipped"]),
	durationMs: z.number().nonnegative(),
	exitCode: z.number().int(),
	receiptPath: z.string().nullable(),
	failingTestFiles: z.array(z.string()),
	errorSummary: z.string().nullable(),
});
export type MainlineTrainStageOutcome = z.infer<typeof mainlineTrainStageOutcomeSchema>;

export const mainlineTrainRunRecordSchema = z.strictObject({
	schemaVersion: z.literal(MAINLINE_TEST_TRAIN_SCHEMA_VERSION),
	runId: z.string().min(1),
	gitCommonDirectory: z.string().min(1),
	baseRef: z.string().min(1),
	platformKey: z.string().min(1),
	environmentKeySha256: z.string().regex(SHA256_PATTERN),
	previousWatermarkCommitSha: z.string().regex(GIT_OBJECT_ID_PATTERN).nullable(),
	targetCommitSha: z.string().regex(GIT_OBJECT_ID_PATTERN),
	targetTreeOid: z.string().regex(GIT_OBJECT_ID_PATTERN),
	batchedCommitShas: z.array(z.string().regex(GIT_OBJECT_ID_PATTERN)),
	status: z.enum(["already_green", "passed", "failed", "aborted"]),
	startedAtIso: z.string().min(1),
	concludedAtIso: z.string().min(1),
	stages: z.array(mainlineTrainStageOutcomeSchema),
	failingTestFiles: z.array(z.string()),
	receiptPaths: z.record(z.string(), z.string()),
	triageReportPath: z.string().nullable(),
});
export type MainlineTrainRunRecord = z.infer<typeof mainlineTrainRunRecordSchema>;

export const platformWatermarkSlotFileSchema = z.strictObject({
	schemaVersion: z.literal(MAINLINE_TEST_TRAIN_SCHEMA_VERSION),
	gitCommonDirectory: z.string().min(1),
	baseRef: z.string().min(1),
	platformKey: z.string().min(1),
	updatedAtIso: z.string().min(1),
	watermark: platformGreenWatermarkSchema.nullable(),
	latestRunId: z.string().min(1).nullable(),
});
export type PlatformWatermarkSlotFile = z.infer<typeof platformWatermarkSlotFileSchema>;

export const mainlineTrainWatermarksFileSchema = z.strictObject({
	schemaVersion: z.literal(MAINLINE_TEST_TRAIN_SCHEMA_VERSION),
	gitCommonDirectory: z.string().min(1),
	baseRef: z.string().min(1),
	updatedAtIso: z.string().min(1),
	watermarksByPlatform: z.record(z.string(), platformGreenWatermarkSchema),
	latestRunIdByPlatform: z.record(z.string(), z.string()),
});
export type MainlineTrainWatermarksFile = z.infer<typeof mainlineTrainWatermarksFileSchema>;

const trainLockOwnerSchema = z.strictObject({
	pid: z.number().int().positive(),
	processStartedAt: z.string().nullable(),
	runId: z.string().min(1),
	acquiredAtIso: z.string().min(1),
});
export type MainlineTrainLockOwner = z.infer<typeof trainLockOwnerSchema>;

export function resolveMainlineTestTrainRepoStateDirectory(options: {
	gitCommonDirectory: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): string {
	const env = options.env ?? process.env;
	const baseRoot = options.stateRootDirectory?.trim()
		? resolve(options.stateRootDirectory.trim())
		: env[MAINLINE_TEST_TRAIN_STATE_DIR_ENV_VAR]?.trim()
			? resolve(env[MAINLINE_TEST_TRAIN_STATE_DIR_ENV_VAR].trim())
			: join(resolve(env.HOME?.trim() || homedir()), ".cline", "kanban-test-ephemeral", "mainline-test-train");
	const repoKey = createHash("sha256").update(resolve(options.gitCommonDirectory)).digest("hex").slice(0, 16);
	return join(baseRoot, repoKey);
}

function getPlatformWatermarksDirectory(repoStateDir: string, baseRef: string): string {
	// 同时附带完整 baseRef 的 SHA-256 摘要，彻底消除 release/next 与 release_next 的目录名碰撞
	const safeRef = baseRef.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 48);
	const refDigest = createHash("sha256").update(baseRef).digest("hex").slice(0, 12);
	return join(repoStateDir, `watermarks-${safeRef}-${refDigest}`);
}

function getLegacyPlatformWatermarksDirectory(repoStateDir: string, baseRef: string): string {
	const safeRef = baseRef.replace(/[^a-zA-Z0-9._-]/gu, "_");
	return join(repoStateDir, `watermarks-${safeRef}`);
}

export function getPlatformWatermarkSlotFilePath(repoStateDir: string, baseRef: string, platformKey: string): string {
	const safePlatform = platformKey.replace(/[^a-zA-Z0-9._-]/gu, "_");
	return join(getPlatformWatermarksDirectory(repoStateDir, baseRef), `${safePlatform}.json`);
}

export function getMainlineTrainRunRecordPath(repoStateDir: string, runId: string): string {
	const safeRunId = runId.replace(/[^a-zA-Z0-9._-]/gu, "_");
	return join(repoStateDir, "runs", `${safeRunId}.json`);
}

async function writeJsonAtomically(filePath: string, payload: unknown): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	const handle = await open(tempPath, "wx", 0o600);
	try {
		await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(tempPath, filePath);
	await chmod(filePath, 0o600);
}

/**
 * 按 platformKey 独立落盘水位，避免不同平台/Node 版本并发列车产生跨平台 RMW 丢更新。
 */
export async function writePlatformMainlineTrainWatermark(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	watermark: PlatformGreenWatermark | null;
	latestRunId: string | null;
	updatedAtIso: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<string> {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	const slotPath = getPlatformWatermarkSlotFilePath(repoStateDir, options.baseRef, options.platformKey);
	const payload = platformWatermarkSlotFileSchema.parse({
		schemaVersion: MAINLINE_TEST_TRAIN_SCHEMA_VERSION,
		gitCommonDirectory: options.gitCommonDirectory,
		baseRef: options.baseRef,
		platformKey: options.platformKey,
		updatedAtIso: options.updatedAtIso,
		watermark: options.watermark,
		latestRunId: options.latestRunId,
	});
	await writeJsonAtomically(slotPath, payload);
	return slotPath;
}

export async function readPlatformMainlineTrainWatermark(options: {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<PlatformWatermarkSlotFile | null> {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	const safePlatform = options.platformKey.replace(/[^a-zA-Z0-9._-]/gu, "_");
	const candidatePaths = [
		getPlatformWatermarkSlotFilePath(repoStateDir, options.baseRef, options.platformKey),
		// 兼容旧版未带哈希后缀的水位目录（仍严格核对 slot.baseRef 与 gitCommonDirectory）
		join(getLegacyPlatformWatermarksDirectory(repoStateDir, options.baseRef), `${safePlatform}.json`),
	];
	for (const slotPath of candidatePaths) {
		if (!existsSync(slotPath)) continue;
		try {
			const parsed = platformWatermarkSlotFileSchema.safeParse(JSON.parse(await readFile(slotPath, "utf8")));
			if (!parsed.success) continue;
			const slot = parsed.data;
			if (
				slot.baseRef !== options.baseRef ||
				slot.platformKey !== options.platformKey ||
				resolve(slot.gitCommonDirectory) !== resolve(options.gitCommonDirectory)
			) {
				continue;
			}
			return slot;
		} catch {
			// 继续回退检查旧路径
		}
	}
	return null;
}

export async function readMainlineTrainWatermarks(options: {
	gitCommonDirectory: string;
	baseRef: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<MainlineTrainWatermarksFile | null> {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	// 先读旧目录再读新目录，确保新目录同平台记录覆盖旧目录且严格校验 baseRef 身份
	const candidateDirs = [
		getLegacyPlatformWatermarksDirectory(repoStateDir, options.baseRef),
		getPlatformWatermarksDirectory(repoStateDir, options.baseRef),
	];
	const watermarksByPlatform: Record<string, PlatformGreenWatermark> = {};
	const latestRunIdByPlatform: Record<string, string> = {};
	let latestUpdatedAtIso = "";

	for (const dirPath of candidateDirs) {
		if (!existsSync(dirPath)) continue;
		const entries = await readdir(dirPath, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
			try {
				const parsed = platformWatermarkSlotFileSchema.safeParse(
					JSON.parse(await readFile(join(dirPath, entry.name), "utf8")),
				);
				if (!parsed.success) continue;
				const slot = parsed.data;
				if (
					slot.baseRef !== options.baseRef ||
					resolve(slot.gitCommonDirectory) !== resolve(options.gitCommonDirectory)
				) {
					continue;
				}
				if (slot.watermark) {
					watermarksByPlatform[slot.platformKey] = slot.watermark;
				} else {
					// 新目录若显式写入 watermark=null，清除从旧目录读到的过期绿水位，避免聚合视图与单槽读取分叉
					delete watermarksByPlatform[slot.platformKey];
				}
				if (slot.latestRunId) {
					latestRunIdByPlatform[slot.platformKey] = slot.latestRunId;
				}
				if (slot.updatedAtIso > latestUpdatedAtIso) {
					latestUpdatedAtIso = slot.updatedAtIso;
				}
			} catch {
				// 忽略损坏单文件，不影响其他平台读取
			}
		}
	}

	if (Object.keys(watermarksByPlatform).length === 0 && Object.keys(latestRunIdByPlatform).length === 0) {
		return null;
	}
	return mainlineTrainWatermarksFileSchema.parse({
		schemaVersion: MAINLINE_TEST_TRAIN_SCHEMA_VERSION,
		gitCommonDirectory: options.gitCommonDirectory,
		baseRef: options.baseRef,
		updatedAtIso: latestUpdatedAtIso || new Date().toISOString(),
		watermarksByPlatform,
		latestRunIdByPlatform,
	});
}

export async function writeMainlineTrainRunRecord(options: {
	gitCommonDirectory: string;
	record: MainlineTrainRunRecord;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<string> {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	const filePath = getMainlineTrainRunRecordPath(repoStateDir, options.record.runId);
	const validated = mainlineTrainRunRecordSchema.parse(options.record);
	await writeJsonAtomically(filePath, validated);
	return filePath;
}

export async function readMainlineTrainRunRecord(options: {
	gitCommonDirectory: string;
	runId: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<MainlineTrainRunRecord | null> {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	const filePath = getMainlineTrainRunRecordPath(repoStateDir, options.runId);
	if (!existsSync(filePath)) return null;
	try {
		const raw = await readFile(filePath, "utf8");
		const parsed = mainlineTrainRunRecordSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function readProcessStartedAt(pid: number): string | null {
	try {
		const result = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
			encoding: "utf8",
			timeout: 5_000,
			env: { ...process.env, LC_ALL: "C" },
		});
		if (result.status !== 0) return null;
		const trimmed = result.stdout.trim();
		return trimmed.length > 0 ? trimmed : null;
	} catch {
		return null;
	}
}

async function readLockOwnerFileBestEffort(ownerPath: string): Promise<MainlineTrainLockOwner | null> {
	try {
		const raw = await readFile(ownerPath, "utf8");
		const parsed = trainLockOwnerSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

function isSqliteLockContentionError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = (error as { code?: unknown }).code;
	return (
		typeof code === "string" &&
		(code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || code.startsWith("SQLITE_BUSY_"))
	);
}

/**
 * 基于操作系统内核文件锁（SQLite BEGIN IMMEDIATE 持久锁库，从不删除或改名）的单飞列车互斥锁：
 * - 进程异常崩溃或被 SIGKILL 时由 OS 内核原子自动释放，彻底消除目录 rename 并发双回收者偷锁竞态与 PID 复用问题；
 * - 搭配进程内互斥集合屏蔽同一进程重复打开关闭触发 POSIX fcntl 释放。
 */
const activeStageProcessGroupSchema = z.strictObject({
	pgid: z.number().int().positive(),
	pid: z.number().int().positive(),
	processStartedAt: z.string().nullable(),
	runId: z.string().min(1),
	recordedAtIso: z.string().min(1),
});
export type ActiveStageProcessGroupRecord = z.infer<typeof activeStageProcessGroupSchema>;

function getActiveStageProcessGroupFilePath(options: {
	gitCommonDirectory: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): string {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	const safeKey = options.platformKey.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 48);
	const keyDigest = createHash("sha256").update(options.platformKey).digest("hex").slice(0, 12);
	return join(repoStateDir, "locks", `${safeKey}-${keyDigest}.active-stage.json`);
}

function isProcessGroupAlive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export function recordActiveTrainStageProcessGroupSync(options: {
	gitCommonDirectory: string;
	platformKey: string;
	runId: string;
	pgid: number;
	pid: number;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): void {
	const filePath = getActiveStageProcessGroupFilePath(options);
	const writeAtomic = (processStartedAt: string | null): void => {
		const payload = activeStageProcessGroupSchema.parse({
			pgid: options.pgid,
			pid: options.pid,
			processStartedAt,
			runId: options.runId,
			recordedAtIso: new Date().toISOString(),
		});
		mkdirSync(dirname(filePath), { recursive: true });
		const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
		writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, flag: "wx" });
		renameSync(tempPath, filePath);
	};

	// 第一阶段立刻同步落盘 pgid/pid（不等待 ps 外部命令），彻底消除 spawn 后到 ps 返回前被 SIGKILL 的登记窗口
	writeAtomic(null);
	// 第二阶段尽最大努力补充进程启动时间用于后续防 PID 复用核验
	const startedAt = readProcessStartedAt(options.pid);
	if (startedAt) {
		try {
			writeAtomic(startedAt);
		} catch {
			// 第一阶段标记已落盘，补充失败不影响孤儿进程组回收
		}
	}
}

export function clearActiveTrainStageProcessGroupSync(options: {
	gitCommonDirectory: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): void {
	const filePath = getActiveStageProcessGroupFilePath(options);
	rmSync(filePath, { force: true });
}

export async function recordActiveTrainStageProcessGroup(options: {
	gitCommonDirectory: string;
	platformKey: string;
	runId: string;
	pgid: number;
	pid: number;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<void> {
	recordActiveTrainStageProcessGroupSync(options);
}

export async function clearActiveTrainStageProcessGroup(options: {
	gitCommonDirectory: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<void> {
	clearActiveTrainStageProcessGroupSync(options);
}

/**
 * 若上一趟列车父进程被 SIGKILL 但其 detached 阶段子进程组仍在使用同一隔离工作树，
 * 在持锁状态下先彻底终止并等待该孤儿进程组退出，再允许 checkout/clean 隔离工作树。
 * 若孤儿进程组仍无法终止则返回 false，调用方 fail-closed 放弃本轮操作。
 */
export async function reapOrphanTrainStageProcessGroupIfAlive(options: {
	gitCommonDirectory: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
	testHooks?: {
		isProcessGroupAlive?: (pgid: number) => boolean;
		readProcessStartedAt?: (pid: number) => string | null;
		sendSignalToProcessGroup?: (pgid: number, signal: NodeJS.Signals) => void;
		waitTimeoutMs?: number;
		pollIntervalMs?: number;
	};
}): Promise<boolean> {
	const filePath = getActiveStageProcessGroupFilePath(options);
	if (!existsSync(filePath)) return true;
	let record: ActiveStageProcessGroupRecord | null = null;
	try {
		const parsed = activeStageProcessGroupSchema.safeParse(JSON.parse(await readFile(filePath, "utf8")));
		record = parsed.success ? parsed.data : null;
	} catch {
		record = null;
	}
	if (!record) {
		await rm(filePath, { force: true }).catch(() => {});
		return true;
	}

	const checkGroupAlive = options.testHooks?.isProcessGroupAlive ?? isProcessGroupAlive;
	const readLeaderStartedAt = options.testHooks?.readProcessStartedAt ?? readProcessStartedAt;
	const sendSignal =
		options.testHooks?.sendSignalToProcessGroup ??
		((pgid: number, signal: NodeJS.Signals) => {
			process.kill(-pgid, signal);
		});
	const waitTimeoutMs = options.testHooks?.waitTimeoutMs ?? 2_000;
	const pollIntervalMs = options.testHooks?.pollIntervalMs ?? 50;

	const groupStillAlive = (): boolean => checkGroupAlive(record.pgid);

	const verifyLeaderIdentityOrCleanupReused = async (): Promise<"matched" | "reused" | "unverified"> => {
		// detached 子进程恒为进程组 leader（pgid === pid）；若记录不一致则按 fail-closed 拒绝发信号
		if (!record.processStartedAt || record.pgid !== record.pid) {
			return "unverified";
		}
		const currentLeaderStart = readLeaderStartedAt(record.pid);
		if (currentLeaderStart === null) {
			return "unverified";
		}
		if (currentLeaderStart !== record.processStartedAt) {
			// 原进程组 leader PID 已被完全不同进程复用（POSIX 内核在整组进程退出前不会复用其 PGID/PID），
			// 确认原进程组已彻底退出，安全清理标记且绝不发信号
			await rm(filePath, { force: true }).catch(() => {});
			return "reused";
		}
		return "matched";
	};

	if (groupStillAlive()) {
		// 仅当记录了原进程启动时间且可核验当前 leader 启动时间匹配时，才允许向该 PGID 发信号；
		// 若父进程在写入启动时间前被 SIGKILL（processStartedAt=null）或无法读取启动时间，
		// 为彻底杜绝 PGID 复用误杀无关进程，按 fail-closed 返回 false 拒绝覆写工作树（待原进程自然退出后自动恢复）。
		const beforeTermStatus = await verifyLeaderIdentityOrCleanupReused();
		if (beforeTermStatus === "unverified") {
			return false;
		}
		if (beforeTermStatus === "reused") {
			return true;
		}

		try {
			sendSignal(record.pgid, "SIGTERM");
		} catch {
			// 忽略已退出或无权限错误，后续继续校验存活状态
		}
		const termDeadline = Date.now() + waitTimeoutMs;
		while (Date.now() < termDeadline && groupStillAlive()) {
			await new Promise((resolvePromise) => setTimeout(resolvePromise, pollIntervalMs));
		}
		if (groupStillAlive()) {
			// 升级 SIGKILL 前必须再次核验 leader 启动时间，防止等待 SIGTERM 期间原进程退出且 PGID 被无关进程复用
			const beforeKillStatus = await verifyLeaderIdentityOrCleanupReused();
			if (beforeKillStatus === "unverified") {
				return false;
			}
			if (beforeKillStatus === "reused") {
				return true;
			}
			try {
				sendSignal(record.pgid, "SIGKILL");
			} catch {
				// 忽略错误
			}
			const killDeadline = Date.now() + waitTimeoutMs;
			while (Date.now() < killDeadline && groupStillAlive()) {
				await new Promise((resolvePromise) => setTimeout(resolvePromise, pollIntervalMs));
			}
		}
		if (groupStillAlive()) {
			const afterKillStatus = await verifyLeaderIdentityOrCleanupReused();
			if (afterKillStatus === "reused") {
				return true;
			}
			return false;
		}
	}

	await rm(filePath, { force: true }).catch(() => {});
	return true;
}

export async function acquireMainlineTestTrainLock(options: {
	gitCommonDirectory: string;
	platformKey: string;
	runId: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<
	{ acquired: true; release: () => Promise<void> } | { acquired: false; holder: MainlineTrainLockOwner | null }
> {
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory(options);
	const locksDir = join(repoStateDir, "locks");
	await mkdir(locksDir, { recursive: true });
	const safeKey = options.platformKey.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 48);
	const keyDigest = createHash("sha256").update(options.platformKey).digest("hex").slice(0, 12);
	const lockDatabasePath = resolve(join(locksDir, `${safeKey}-${keyDigest}.lock.sqlite`));
	const ownerPath = join(locksDir, `${safeKey}-${keyDigest}.owner.json`);

	if (activeInProcessTrainLockDatabasePaths.has(lockDatabasePath)) {
		return {
			acquired: false,
			holder: await readLockOwnerFileBestEffort(ownerPath),
		};
	}

	activeInProcessTrainLockDatabasePaths.add(lockDatabasePath);
	let database: Database.Database | null = null;
	try {
		database = new Database(lockDatabasePath, { timeout: 0 });
		database.pragma("busy_timeout = 0");
		database.exec("BEGIN IMMEDIATE");
	} catch (error) {
		if (database) {
			try {
				if (database.inTransaction) database.exec("ROLLBACK");
			} catch {
				// 忽略未开事务回滚错误
			}
			try {
				database.close();
			} catch {
				// 忽略关闭错误
			}
		}
		activeInProcessTrainLockDatabasePaths.delete(lockDatabasePath);
		if (isSqliteLockContentionError(error)) {
			return {
				acquired: false,
				holder: await readLockOwnerFileBestEffort(ownerPath),
			};
		}
		throw error;
	}

	const owner: MainlineTrainLockOwner = {
		pid: process.pid,
		processStartedAt: readProcessStartedAt(process.pid),
		runId: options.runId,
		acquiredAtIso: new Date().toISOString(),
	};
	try {
		await writeJsonAtomically(ownerPath, owner);
	} catch {
		// owner.json 仅作诊断展示，写盘失败不影响内核锁互斥语义
	}

	let released = false;
	return {
		acquired: true,
		release: async () => {
			if (released) return;
			released = true;
			try {
				await rm(ownerPath, { force: true });
			} catch {
				// 忽略诊断文件清理错误
			}
			try {
				if (database?.inTransaction) {
					database.exec("ROLLBACK");
				}
			} catch {
				// 忽略回滚错误
			}
			try {
				database?.close();
			} finally {
				activeInProcessTrainLockDatabasePaths.delete(lockDatabasePath);
			}
		},
	};
}
