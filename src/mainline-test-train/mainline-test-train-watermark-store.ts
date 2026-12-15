import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { acquireSqliteKernelLock } from "../validation-cache/sqlite-kernel-lock";
import { writeJsonAtomically } from "../validation-cache/validation-cache-io";

export const MAINLINE_TEST_TRAIN_SCHEMA_VERSION = 1 as const;
export const MAINLINE_TEST_TRAIN_STATE_DIR_ENV_VAR = "KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR";

const SHA256_PATTERN = /^[a-f0-9]{64}$/u;
const GIT_OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

export const mainlineTrainStageNameSchema = z.enum([
	"typecheck",
	"web:typecheck",
	"lint",
	"web:test",
	"root-tests",
	"packaged-browser-acceptance",
]);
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

const activeStageProcessGroupSchema = z.strictObject({
	pgid: z.number().int().positive(),
	pid: z.number().int().positive(),
	processStartedAt: z.string().nullable(),
	runId: z.string().min(1),
	recordedAtIso: z.string().min(1),
});
export type ActiveStageProcessGroupRecord = z.infer<typeof activeStageProcessGroupSchema>;

function safeHashedKey(raw: string): string {
	const safe = raw.replace(/[^a-zA-Z0-9._-]/gu, "_").slice(0, 48);
	const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
	return `${safe}-${digest}`;
}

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
	return join(repoStateDir, `watermarks-${safeHashedKey(baseRef)}`);
}

export function getPlatformWatermarkSlotFilePath(repoStateDir: string, baseRef: string, platformKey: string): string {
	const safePlatform = platformKey.replace(/[^a-zA-Z0-9._-]/gu, "_");
	return join(getPlatformWatermarksDirectory(repoStateDir, baseRef), `${safePlatform}.json`);
}

export function getMainlineTrainRunRecordPath(repoStateDir: string, runId: string): string {
	return join(repoStateDir, "runs", `${runId.replace(/[^a-zA-Z0-9._-]/gu, "_")}.json`);
}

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
	const slotPath = getPlatformWatermarkSlotFilePath(
		resolveMainlineTestTrainRepoStateDirectory(options),
		options.baseRef,
		options.platformKey,
	);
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
	const slotPath = getPlatformWatermarkSlotFilePath(
		resolveMainlineTestTrainRepoStateDirectory(options),
		options.baseRef,
		options.platformKey,
	);
	if (!existsSync(slotPath)) return null;
	try {
		const parsed = platformWatermarkSlotFileSchema.safeParse(JSON.parse(await readFile(slotPath, "utf8")));
		if (!parsed.success) return null;
		const slot = parsed.data;
		if (
			slot.baseRef !== options.baseRef ||
			slot.platformKey !== options.platformKey ||
			resolve(slot.gitCommonDirectory) !== resolve(options.gitCommonDirectory)
		) {
			return null;
		}
		return slot;
	} catch {
		return null;
	}
}

export async function readMainlineTrainWatermarks(options: {
	gitCommonDirectory: string;
	baseRef: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<MainlineTrainWatermarksFile | null> {
	const dirPath = getPlatformWatermarksDirectory(resolveMainlineTestTrainRepoStateDirectory(options), options.baseRef);
	if (!existsSync(dirPath)) return null;

	const watermarksByPlatform: Record<string, PlatformGreenWatermark> = {};
	const latestRunIdByPlatform: Record<string, string> = {};
	let latestUpdatedAtIso = "";

	for (const entry of await readdir(dirPath, { withFileTypes: true })) {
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
			if (slot.watermark) watermarksByPlatform[slot.platformKey] = slot.watermark;
			if (slot.latestRunId) latestRunIdByPlatform[slot.platformKey] = slot.latestRunId;
			if (slot.updatedAtIso > latestUpdatedAtIso) latestUpdatedAtIso = slot.updatedAtIso;
		} catch {
			// 忽略损坏单文件，不影响其他平台读取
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
	const filePath = getMainlineTrainRunRecordPath(
		resolveMainlineTestTrainRepoStateDirectory(options),
		options.record.runId,
	);
	await writeJsonAtomically(filePath, mainlineTrainRunRecordSchema.parse(options.record));
	return filePath;
}

export async function readMainlineTrainRunRecord(options: {
	gitCommonDirectory: string;
	runId: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<MainlineTrainRunRecord | null> {
	const filePath = getMainlineTrainRunRecordPath(resolveMainlineTestTrainRepoStateDirectory(options), options.runId);
	if (!existsSync(filePath)) return null;
	try {
		const parsed = mainlineTrainRunRecordSchema.safeParse(JSON.parse(await readFile(filePath, "utf8")));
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
		return result.stdout.trim() || null;
	} catch {
		return null;
	}
}

function getActiveStageProcessGroupFilePath(options: {
	gitCommonDirectory: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): string {
	return join(
		resolveMainlineTestTrainRepoStateDirectory(options),
		"locks",
		`${safeHashedKey(options.platformKey)}.active-stage.json`,
	);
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

	// 先立刻同步落盘 pgid/pid，再补充进程启动时间用于防 PID 复用核验
	writeAtomic(null);
	const startedAt = readProcessStartedAt(options.pid);
	if (startedAt) {
		try {
			writeAtomic(startedAt);
		} catch {
			// 第一阶段标记已落盘，补充失败不影响安全阻断语义
		}
	}
}

export function clearActiveTrainStageProcessGroupSync(options: {
	gitCommonDirectory: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): void {
	rmSync(getActiveStageProcessGroupFilePath(options), { force: true });
}

/**
 * 在持锁状态下清理被 SIGKILL 遗留的 detached 阶段子进程组；
 * 仅在 leader 启动时间核验匹配后发 SIGTERM/SIGKILL，无法核验或无法终止时 fail-closed 返回 false。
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

	const checkAlive = options.testHooks?.isProcessGroupAlive ?? isProcessGroupAlive;
	const readStart = options.testHooks?.readProcessStartedAt ?? readProcessStartedAt;
	const sendSignal =
		options.testHooks?.sendSignalToProcessGroup ?? ((pgid: number, sig: NodeJS.Signals) => process.kill(-pgid, sig));
	const waitTimeoutMs = options.testHooks?.waitTimeoutMs ?? 2_000;
	const pollIntervalMs = options.testHooks?.pollIntervalMs ?? 50;

	const verifyLeaderIdentity = async (): Promise<"matched" | "reused" | "unverified"> => {
		if (!record.processStartedAt || record.pgid !== record.pid) return "unverified";
		const currentStart = readStart(record.pid);
		if (currentStart === null) return "unverified";
		if (currentStart !== record.processStartedAt) {
			await rm(filePath, { force: true }).catch(() => {});
			return "reused";
		}
		return "matched";
	};

	const waitUntilDead = async (): Promise<void> => {
		const deadline = Date.now() + waitTimeoutMs;
		while (Date.now() < deadline && checkAlive(record.pgid)) {
			await new Promise((r) => setTimeout(r, pollIntervalMs));
		}
	};

	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		if (!checkAlive(record.pgid)) break;
		const identity = await verifyLeaderIdentity();
		if (identity === "reused") return true;
		if (identity === "unverified") return false;
		try {
			sendSignal(record.pgid, signal);
		} catch {
			// 忽略已退出或权限错误，继续校验存活
		}
		await waitUntilDead();
	}

	if (checkAlive(record.pgid)) {
		return (await verifyLeaderIdentity()) === "reused";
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
	const locksDir = join(resolveMainlineTestTrainRepoStateDirectory(options), "locks");
	const keyPrefix = safeHashedKey(options.platformKey);
	const lockDatabasePath = join(locksDir, `${keyPrefix}.lock.sqlite`);
	const ownerPath = join(locksDir, `${keyPrefix}.owner.json`);

	const readOwner = async (): Promise<MainlineTrainLockOwner | null> => {
		try {
			const parsed = trainLockOwnerSchema.safeParse(JSON.parse(await readFile(ownerPath, "utf8")));
			return parsed.success ? parsed.data : null;
		} catch {
			return null;
		}
	};

	const lock = await acquireSqliteKernelLock(lockDatabasePath);
	if (!lock.acquired) {
		return { acquired: false, holder: await readOwner() };
	}

	await writeJsonAtomically(ownerPath, {
		pid: process.pid,
		processStartedAt: readProcessStartedAt(process.pid),
		runId: options.runId,
		acquiredAtIso: new Date().toISOString(),
	} satisfies MainlineTrainLockOwner).catch(() => {});

	return {
		acquired: true,
		release: async () => {
			await rm(ownerPath, { force: true }).catch(() => {});
			await lock.release();
		},
	};
}
