// 「原话与决定」的本机存储：带版本号的纯文本，一行一条，放在仓库和看板状态目录之外。
// 这里只管目录、权限和追加读写；每类记录的含义见各自的模块。
import { execFile } from "node:child_process";
import { chmod, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const USER_INTENT_RECORDS_FORMAT_VERSION = 1;

/**
 * 写给 agent 看的命令用这个前缀：agent 会话里 `kanban` 不一定在 PATH 上，看板给每个会话的是这个变量。
 * 与看板自己的 RUNTIME_BOUND_KANBAN_CLI_SHELL_COMMAND_PREFIX 相同（有测试对着）。
 */
export const AGENT_FACING_KANBAN_COMMAND_PREFIX = '"$KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH"';
export const USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE = "KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT";

const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

/**
 * 存储访问的环境。只有「读了再写」的操作（发号、升版本、答复）才需要锁；
 * 单纯追加靠 O_APPEND 与下面的换行保护。
 */
export interface RecordsStorage {
	rootDirectory: string;
	withFileLock<T>(path: string, operation: () => Promise<T>): Promise<T>;
	now(): Date;
}

const LOCK_STALE_AFTER_MS = 30_000;
const LOCK_ACQUIRE_TIMEOUT_MS = 15_000;
const LOCK_RETRY_INTERVAL_MS = 25;

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM 表示进程在、只是无权发信号。
		return isPlainRecord(error) && error.code === "EPERM";
	}
}

const PROCESS_START_TIME_TOLERANCE_MS = 5_000;

/** 这个进程号现在对应的进程是什么时候启动的；查不到（进程不在、平台没有 ps）时为 null。 */
function readProcessStartedAt(pid: number): Promise<number | null> {
	return new Promise((resolve) => {
		execFile(
			"ps",
			["-o", "lstart=", "-p", String(pid)],
			{ env: { PATH: process.env.PATH, LC_ALL: "C" }, timeout: 2_000 },
			(error, stdout) => {
				const startedAt = error ? Number.NaN : Date.parse(stdout.trim());
				resolve(Number.isNaN(startedAt) ? null : startedAt);
			},
		);
	});
}

/**
 * 锁文件里的进程号还活着，但它是不是当初拿锁的那个进程：进程号会被重用，
 * 拿锁的进程死后同一个号可能分给了别的进程。对不上启动时间就是换了进程；查不到时按「还是它」处理。
 */
export async function isLockHolderProcessReplaced(
	holder: { pid: number; processStartedAt: number | null },
	readStartedAt: (pid: number) => Promise<number | null> = readProcessStartedAt,
): Promise<boolean> {
	if (holder.processStartedAt === null) return false;
	const startedAt = await readStartedAt(holder.pid);
	return startedAt !== null && Math.abs(startedAt - holder.processStartedAt) > PROCESS_START_TIME_TOLERANCE_MS;
}

async function isLockFileStale(lockPath: string, now: number, alreadyVerifiedHolders: Set<string>): Promise<boolean> {
	let raw: string;
	try {
		raw = await readFile(lockPath, "utf8");
	} catch (error) {
		// 持有者刚好释放了：不算过期，下一轮直接重试创建。
		if (isMissingFileError(error)) return false;
		throw error;
	}
	let holder: unknown;
	try {
		holder = JSON.parse(raw);
	} catch {
		holder = null;
	}
	const pid = isPlainRecord(holder) && typeof holder.pid === "number" ? holder.pid : null;
	const acquiredAt = isPlainRecord(holder) && typeof holder.acquiredAt === "number" ? holder.acquiredAt : null;
	if (pid === null || acquiredAt === null) {
		// 写到一半的锁文件：按文件修改时间判断，给写入者留出时间。
		const modifiedAt = (await stat(lockPath).catch(() => null))?.mtimeMs ?? now;
		return now - modifiedAt > LOCK_STALE_AFTER_MS;
	}
	if (!isProcessAlive(pid) || now - acquiredAt > LOCK_STALE_AFTER_MS) return true;
	// 每个持有者只核对一次启动时间：等锁时每 25 毫秒重试一轮，不能每轮都起一个 ps。
	if (alreadyVerifiedHolders.has(raw)) return false;
	alreadyVerifiedHolders.add(raw);
	const processStartedAt =
		isPlainRecord(holder) && typeof holder.processStartedAt === "number" ? holder.processStartedAt : null;
	return isLockHolderProcessReplaced({ pid, processStartedAt });
}

/**
 * 用独占创建的锁文件做互斥。不用看板现成的写锁：那把锁依赖原生模块，
 * 锁库固定放在系统账号主目录下，不随隔离环境变，也不适合被每次工具调用都要跑的 hook 引入。
 * 持有者进程已不在、进程号已换成别的进程（核对启动时间）、或持有超过 30 秒的锁会被接管；
 * 被接管的一方最坏是多追加一条记录，
 * 重放时版本对不上的记录会被跳过并计数。
 */
export async function withRecordsFileLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
	const lockPath = `${path}.lock`;
	await ensureRecordsDirectory(dirname(path));
	const deadline = Date.now() + LOCK_ACQUIRE_TIMEOUT_MS;
	const alreadyVerifiedHolders = new Set<string>();
	for (;;) {
		try {
			const handle = await open(lockPath, "wx", FILE_MODE);
			try {
				await handle.writeFile(
					JSON.stringify({
						pid: process.pid,
						processStartedAt: Math.round(performance.timeOrigin),
						acquiredAt: Date.now(),
					}),
					"utf8",
				);
			} finally {
				await handle.close();
			}
			break;
		} catch (error) {
			if (!isPlainRecord(error) || error.code !== "EEXIST") throw error;
			if (await isLockFileStale(lockPath, Date.now(), alreadyVerifiedHolders)) {
				await rm(lockPath, { force: true });
				continue;
			}
			if (Date.now() > deadline) throw new Error(`等不到写锁：${lockPath}`);
			await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));
		}
	}
	try {
		return await operation();
	} finally {
		await rm(lockPath, { force: true });
	}
}

export function createRecordsStorage(rootDirectory: string, now: () => Date = () => new Date()): RecordsStorage {
	return { rootDirectory, withFileLock: withRecordsFileLock, now };
}

export function resolveUserIntentRecordsRootDirectory(environment: NodeJS.ProcessEnv = process.env): string {
	const configured = environment[USER_INTENT_RECORDS_STORAGE_ROOT_ENVIRONMENT_VARIABLE]?.trim();
	return configured ? configured : join(homedir(), ".cline", "user-intent-records");
}

export const recordsPaths = {
	formatVersion: (root: string) => join(root, "format-version.json"),
	utteranceDirectory: (root: string) => join(root, "utterances"),
	utteranceMonthFile: (root: string, yearMonth: string) => join(root, "utterances", `${yearMonth}.jsonl`),
	utteranceCoverage: (root: string) => join(root, "utterance-coverage.json"),
	decisionChanges: (root: string) => join(root, "decision-changes.jsonl"),
	decisionLedger: (root: string) => join(root, "decision-ledger.json"),
	taskDecisionDependencies: (root: string) => join(root, "task-decision-dependencies.jsonl"),
	revisionNotifications: (root: string) => join(root, "revision-notifications.jsonl"),
	gateMode: (root: string) => join(root, "gate", "mode.json"),
	gateVerdicts: (root: string) => join(root, "gate", "verdicts.jsonl"),
	/** 只按卡号放标记：卡可能带着卡号换项目，hook 也只有卡号是现成的。 */
	gateTaskMarker: (root: string, taskId: string) => join(root, "gate", "task-markers", encodeURIComponent(taskId)),
	pendingItems: (root: string) => join(root, "pending-items.jsonl"),
};

export async function ensureRecordsDirectory(directoryPath: string): Promise<void> {
	await mkdir(directoryPath, { recursive: true, mode: DIRECTORY_MODE });
}

/** 首次使用时建好根目录并写下格式版本；已存在时核对版本，读不懂的版本直接报错而不是硬读。 */
export async function ensureRecordsRoot(storage: RecordsStorage): Promise<void> {
	await ensureRecordsDirectory(storage.rootDirectory);
	await chmod(storage.rootDirectory, DIRECTORY_MODE);
	const versionPath = recordsPaths.formatVersion(storage.rootDirectory);
	const existing = await readJsonFileIfPresent(versionPath);
	if (existing === null) {
		await writeJsonFileAtomic(versionPath, { formatVersion: USER_INTENT_RECORDS_FORMAT_VERSION });
		return;
	}
	const found = isPlainRecord(existing) ? existing.formatVersion : undefined;
	if (found !== USER_INTENT_RECORDS_FORMAT_VERSION)
		throw new Error(
			`原话与决定的存储格式版本是 ${String(found)}，本程序只认 ${USER_INTENT_RECORDS_FORMAT_VERSION}：${storage.rootDirectory}`,
		);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissingFileError(error: unknown): boolean {
	return isPlainRecord(error) && error.code === "ENOENT";
}

export async function readJsonFileIfPresent(path: string): Promise<unknown | null> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) return null;
		throw error;
	}
	return JSON.parse(raw) as unknown;
}

export async function writeJsonFileAtomic(path: string, payload: unknown): Promise<void> {
	await ensureRecordsDirectory(dirname(path));
	const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
	await writeFile(temporaryPath, `${JSON.stringify(payload, null, 1)}\n`, { encoding: "utf8", mode: FILE_MODE });
	await rename(temporaryPath, path);
}

/**
 * 追加若干行。每条记录写成「换行 + JSON + 换行」并一次写入：
 * 上一个写入者若在半行处崩溃，这个前导换行把残行隔开，读取时只丢残行；
 * 多个进程同时追加时不需要先看文件末尾，所以没有「先看后写」的竞争。空行在读取时跳过。
 */
export async function appendRecordLines(path: string, records: readonly unknown[]): Promise<void> {
	if (records.length === 0) return;
	await ensureRecordsDirectory(dirname(path));
	const handle = await open(path, "a", FILE_MODE);
	try {
		await handle.writeFile(records.map((record) => `\n${JSON.stringify(record)}\n`).join(""), "utf8");
		await handle.datasync();
	} finally {
		await handle.close();
	}
}

export interface RecordLinesReadResult {
	records: Record<string, unknown>[];
	/** 读不懂的行数（半行、非对象）。不为零时调用方要让人看得见。 */
	unreadableLineCount: number;
}

export async function readRecordLines(path: string): Promise<RecordLinesReadResult> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) return { records: [], unreadableLineCount: 0 };
		throw error;
	}
	const records: Record<string, unknown>[] = [];
	let unreadableLineCount = 0;
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isPlainRecord(parsed)) records.push(parsed);
			else unreadableLineCount += 1;
		} catch {
			unreadableLineCount += 1;
		}
	}
	return { records, unreadableLineCount };
}

export async function fileExists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (isMissingFileError(error)) return false;
		throw error;
	}
}

export async function writeEmptyMarkerFile(path: string): Promise<void> {
	await ensureRecordsDirectory(dirname(path));
	const handle = await open(path, "a", FILE_MODE);
	await handle.close();
}
