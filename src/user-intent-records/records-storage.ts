// 「原话与决定」的本机存储：带版本号的纯文本，一行一条，放在仓库和看板状态目录之外。
// 这里只管目录、权限和追加读写；每类记录的含义见各自的模块。
import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, type FileHandle, link, mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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
 * 存储访问的环境。「读了再写」的操作（发号、升版本、答复）先拿业务文件锁。
 * 最内层的快照锁只包住实际写入。追加仍保留整行分块与换行保护。
 */
export interface RecordsStorage {
	rootDirectory: string;
	withFileLock<T>(path: string, operation: () => Promise<T>): Promise<T>;
	now(): Date;
}

const LOCK_STALE_AFTER_MS = 30_000;
/** 心跳间隔是过期时间的这么多分之一（默认 30 秒过期、每 6 秒一次）：连着漏掉四次才会显得过期。 */
const LOCK_HEARTBEATS_PER_STALE_PERIOD = 5;
/**
 * 持有者身份最多缓存过期时间的四分之一（默认 7.5 秒）。心跳只刷新锁文件，
 * 不延长进程身份的有效期，否则过早的一次心跳就可能把复查推迟到等锁超时之后。
 */
const LOCK_HOLDER_IDENTITY_JUDGEMENTS_PER_STALE_PERIOD = 4;
/** setInterval 的上限；超过它 Node 会把间隔改成 1 毫秒。 */
const LONGEST_TIMER_INTERVAL_MS = 2_147_483_647;
export class RecordsLockTimeout extends Error {}
const LOCK_ACQUIRE_TIMEOUT_MS = 15_000;
const LOCK_RETRY_INTERVAL_MS = 25;
/** 接管只有几次文件操作；接管闸放了这么久还在，就是建它的进程中途没了。比等锁上限短，等的一方来得及恢复。 */
const TAKEOVER_GUARD_ABANDONED_AFTER_MS = 10_000;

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

/** 同一目录下的临时名都带这个后缀：只靠进程号和毫秒，同一进程同一毫秒的并发调用会撞名。 */
function randomFileNameSuffix(): string {
	return randomBytes(8).toString("hex");
}

/**
 * 这个进程号现在对应的进程是什么时候启动的；查不到（进程不在、平台没有 ps、沙箱不让起子进程）时为 null。
 * ps 输出的是不带时区的墙上时间，所以让 ps 固定按 UTC 输出、这边也按 UTC 解析：
 * 两边各用各的时区（ps 用系统时区、本进程自己设了 TZ）会差出几小时，把活着的持有者误判成换了进程；
 * 两边都跟本进程的时区走，遇到夏令时回拨重复的那一小时也会差出一小时。
 */
function readProcessStartedAt(pid: number): Promise<number | null> {
	return new Promise((resolve) => {
		try {
			execFile(
				"ps",
				["-o", "lstart=", "-p", String(pid)],
				{ env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC0" }, timeout: 2_000 },
				(error, stdout) => {
					const startedAt = error ? Number.NaN : Date.parse(`${stdout.trim()} UTC`);
					resolve(Number.isNaN(startedAt) ? null : startedAt);
				},
			);
		} catch {
			// 沙箱里起子进程会同步抛 spawn EPERM：按查不到处理，不能让抢锁的操作因此失败。
			resolve(null);
		}
	});
}

type LockHolderProcessIdentity = "same_process" | "replaced" | "unknown";

async function identifyLockHolderProcess(
	holder: { pid: number; processStartedAt: number | null },
	readStartedAt: (pid: number) => Promise<number | null>,
): Promise<LockHolderProcessIdentity> {
	if (holder.processStartedAt === null) return "unknown";
	const startedAt = await readStartedAt(holder.pid);
	if (startedAt === null) return "unknown";
	return Math.abs(startedAt - holder.processStartedAt) > PROCESS_START_TIME_TOLERANCE_MS ? "replaced" : "same_process";
}

/**
 * 锁文件里的进程号还活着，但它是不是当初拿锁的那个进程：进程号会被重用，
 * 拿锁的进程死后同一个号可能分给了别的进程。对不上启动时间就是换了进程；查不到时按「还是它」处理。
 */
export async function isLockHolderProcessReplaced(
	holder: { pid: number; processStartedAt: number | null },
	readStartedAt: (pid: number) => Promise<number | null> = readProcessStartedAt,
): Promise<boolean> {
	return (await identifyLockHolderProcess(holder, readStartedAt)) === "replaced";
}

interface LockFileHolder {
	pid: number;
	acquiredAt: number;
	/** 旧格式的锁文件没有这两项。 */
	processStartedAt: number | null;
	token: string | null;
}

/** 读不出进程号或拿锁时间（写到一半、内容损坏）时为 null。 */
function parseLockFileHolder(raw: string): LockFileHolder | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!isPlainRecord(parsed) || typeof parsed.pid !== "number" || typeof parsed.acquiredAt !== "number") return null;
	return {
		pid: parsed.pid,
		acquiredAt: parsed.acquiredAt,
		processStartedAt: typeof parsed.processStartedAt === "number" ? parsed.processStartedAt : null,
		token: typeof parsed.token === "string" ? parsed.token : null,
	};
}

/**
 * 某一刻看到的那一份锁文件。除了内容还记 inode 和修改时间：
 * 写到一半的锁文件内容里没有 token，两份空文件只能靠这两项分开。
 * 修改时间同时是持有者最近一次心跳的时间（见 startLockFileHeartbeat）：判为过期之后持有者又打了一次心跳，
 * 这里就不再是「同一份」，接管会放手。
 */
interface ObservedLockFile {
	raw: string;
	inode: number;
	modifiedAtMs: number;
}

async function observeLockFile(lockFilePath: string): Promise<ObservedLockFile | null> {
	let handle: FileHandle;
	try {
		handle = await open(lockFilePath, "r");
	} catch (error) {
		if (isMissingFileError(error)) return null;
		throw error;
	}
	try {
		// 状态和内容从同一个句柄取：分两次按路径取，中间文件可能已经换了一份。
		const status = await handle.stat();
		return { raw: await handle.readFile("utf8"), inode: status.ino, modifiedAtMs: status.mtimeMs };
	} finally {
		await handle.close();
	}
}

function isSameLockFile(left: ObservedLockFile, right: ObservedLockFile): boolean {
	return left.raw === right.raw && left.inode === right.inode && left.modifiedAtMs === right.modifiedAtMs;
}

/** 可选参数只给测试用：正式调用一律用默认值。 */
export interface RecordsFileLockOptions {
	/** 等锁上限，过了就报错。 */
	acquireTimeoutMs?: number;
	/** 锁文件多久没被改过（建锁或最近一次心跳算起）之后，「读不出来的锁文件」和「确认不了持有者身份的锁」可以被接管。 */
	staleAfterMs?: number;
	/** 自己持锁期间隔多久刷新一次锁文件的修改时间；默认是过期时间的五分之一。 */
	heartbeatIntervalMs?: number;
	retryIntervalMs?: number;
	/** 查进程启动时间的办法；返回 null 表示查不到。 */
	readProcessStartedAt?: (pid: number) => Promise<number | null>;
}

interface JudgedLockHolderIdentity {
	identity: LockHolderProcessIdentity;
	judgedAt: number;
}

interface LockStalenessJudgement {
	staleAfterMs: number;
	readProcessStartedAt: (pid: number) => Promise<number | null>;
	/**
	 * 对每个持有者身份的判断留着用一阵：等锁时每 25 毫秒重试一轮，不能每轮都起一个 ps。键是锁文件内容。
	 * 但不能留一整轮等锁：持有者在别人等锁的中途崩了、进程号很快分给了新进程，
	 * 拿着「还是它」的旧判断会一直等到上限。到期后怎么办见 identifyObservedLockHolder。
	 */
	identitiesByLockContent: Map<string, JudgedLockHolderIdentity>;
}

/**
 * 锁文件里的持有者现在是不是当初拿锁的进程；判断过且没到期的直接用。
 */
async function identifyObservedLockHolder(
	observed: ObservedLockFile,
	holder: LockFileHolder,
	judgement: LockStalenessJudgement,
): Promise<LockHolderProcessIdentity> {
	// tryCreateOwnLockFile 写入的本进程身份可以直接核对。否则每轮换手都会让所有等待者各起一次 ps。
	if (
		judgement.readProcessStartedAt === readProcessStartedAt &&
		holder.pid === process.pid &&
		holder.processStartedAt === Math.round(performance.timeOrigin)
	)
		return "same_process";
	const judged = judgement.identitiesByLockContent.get(observed.raw);
	if (judged !== undefined) {
		const expiresAfterMs = judgement.staleAfterMs / LOCK_HOLDER_IDENTITY_JUDGEMENTS_PER_STALE_PERIOD;
		if (Date.now() - judged.judgedAt <= expiresAfterMs) return judged.identity;
	}
	const identity = await identifyLockHolderProcess(holder, judgement.readProcessStartedAt);
	judgement.identitiesByLockContent.set(observed.raw, {
		identity,
		judgedAt: Date.now(),
	});
	return identity;
}

/**
 * 持有者确认还活着（进程号在、启动时间对得上）的锁永远不算过期：操作慢不等于持有者死了，
 * 接管一把还在用的锁会让两边同时「读了再写」。等的一方等到上限就报错。
 *
 * 确认不了持有者身份的两档（锁文件内容读不懂；查不到启动时间）按锁文件的修改时间判断，
 * 也就是建锁或最近一次心跳的时间，不看拿锁的时刻：持有者只要还在转，持锁再久修改时间也是新的；
 * 卡死或已经没了的持有者心跳停了，过了过期时间才被接管。
 */
async function isObservedLockFileStale(
	observed: ObservedLockFile,
	now: number,
	judgement: LockStalenessJudgement,
): Promise<boolean> {
	const holder = parseLockFileHolder(observed.raw);
	// 读不出来或写到一半的锁文件：按文件修改时间判断，给写入者留出时间。
	if (holder === null) return now - observed.modifiedAtMs > judgement.staleAfterMs;
	if (!isProcessAlive(holder.pid)) return true;
	const identity = await identifyObservedLockHolder(observed, holder, judgement);
	if (identity === "replaced") return true;
	if (identity === "same_process") return false;
	// 查不到启动时间（没有 ps、沙箱不让起子进程、旧格式的锁文件）：进程号在不代表还是它，只能看心跳停了多久。
	// 不打心跳的旧版本持有者，修改时间就是建锁时间，结果与原先按拿锁时刻判断一样。
	return now - observed.modifiedAtMs > judgement.staleAfterMs;
}

/**
 * 把判为过期的那一份文件从原名挪走；只在拿着接管闸时调用（见 takeOverStaleLockFile）。
 *
 * 「判为过期」和「删除」之间原名下可能已经换了一份，按路径删会删掉新的那一份。
 * 所以先再看一眼还是不是那一份，用改名挪到随机临时名，挪走之后再核对一次；
 * 挪走的不是判为过期的那一份（误挪了别人刚建的新锁）就用硬链接放回原名。
 * 误挪到放回之间原名是空的，这时第三方可以建锁，放回会失败，被误挪的持有者与第三方同时持锁。
 */
async function displaceStaleLockFile(lockFilePath: string, judgedStale: ObservedLockFile): Promise<void> {
	const current = await observeLockFile(lockFilePath);
	if (current === null || !isSameLockFile(current, judgedStale)) return;
	const displacedPath = `${lockFilePath}.displaced-${randomFileNameSuffix()}`;
	try {
		await rename(lockFilePath, displacedPath);
	} catch (error) {
		// 持有者刚好自己释放了。
		if (isMissingFileError(error)) return;
		throw error;
	}
	const displaced = await observeLockFile(displacedPath);
	if (displaced !== null && !isSameLockFile(displaced, judgedStale)) {
		try {
			await link(displacedPath, lockFilePath);
		} catch {
			// 原名已被第三方占了，或文件系统不支持硬链接：放不回去。被误挪的持有者释放时认不出自己的锁，不会误删别人的。
		}
	}
	await rm(displacedPath, { force: true });
}

/** 排它创建自己的锁文件；已有锁文件时返回 false。 */
async function tryCreateOwnLockFile(lockFilePath: string, token: string): Promise<boolean> {
	let handle: FileHandle;
	try {
		handle = await open(lockFilePath, "wx", FILE_MODE);
	} catch (error) {
		if (isPlainRecord(error) && error.code === "EEXIST") return false;
		throw error;
	}
	try {
		await handle.writeFile(
			JSON.stringify({
				pid: process.pid,
				processStartedAt: Math.round(performance.timeOrigin),
				acquiredAt: Date.now(),
				token,
			}),
			"utf8",
		);
	} catch (error) {
		// 写不进去（盘满）：刚建的空文件是自己的，删掉，别让别人对着一个空锁等到过期。
		await rm(lockFilePath, { force: true }).catch(() => undefined);
		throw error;
	} finally {
		await handle.close();
	}
	return true;
}

/** 只删自己的锁：锁已被别人接管时，原名下是接管者的新锁，不能动。 */
async function releaseOwnLockFile(lockFilePath: string, token: string): Promise<void> {
	let raw: string;
	try {
		raw = await readFile(lockFilePath, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) return;
		throw error;
	}
	if (parseLockFileHolder(raw)?.token !== token) return;
	await rm(lockFilePath, { force: true });
}

interface LockFileHeartbeat {
	/** 停掉定时器，并等正在进行的那一次刷新结束：返回之后不会再碰锁文件。 */
	stop(): Promise<void>;
}

/**
 * 持锁期间定时把自己那份锁文件的修改时间刷成当前时间，让确认不了持有者身份的等锁方看得出持有者还在转
 * （见 isObservedLockFileStale）。没有它，沙箱里查不到启动时间时，一个活着、只是持锁超过过期时间的持有者
 * 会被接管，两边同时「读了再写」，拿到同一个版本号，重放时其中一条被跳过。
 *
 * 每次刷新先核对锁文件里的 token 还是自己的：锁文件不在了或换成了别人的，说明已被接管，
 * 不去刷接管者的锁，心跳就此停止。核对和刷新用同一个打开的句柄，中途原名下换了一份也只会刷到自己那一份。
 * 刷新失败不抛错，下一次再试：心跳只是给别人看的信号，不能让持锁的操作因此失败。
 * 定时器不拖住进程退出。
 */
function startLockFileHeartbeat(lockFilePath: string, token: string, intervalMs: number): LockFileHeartbeat {
	let stopped = false;
	let beatInFlight: Promise<void> | null = null;
	const timer = setInterval(
		() => {
			// 上一次还没做完（盘慢）就不叠着再来一次。
			if (stopped || beatInFlight !== null) return;
			beatInFlight = refreshOwnLockFile().finally(() => {
				beatInFlight = null;
			});
		},
		Math.min(Math.max(1, intervalMs), LONGEST_TIMER_INTERVAL_MS),
	);
	timer.unref();
	const stopTimer = () => {
		stopped = true;
		clearInterval(timer);
	};
	async function refreshOwnLockFile(): Promise<void> {
		let handle: FileHandle | null = null;
		try {
			handle = await open(lockFilePath, "r");
			if (parseLockFileHolder(await handle.readFile("utf8"))?.token !== token) {
				stopTimer();
				return;
			}
			if (stopped) return;
			const now = new Date();
			await handle.utimes(now, now);
		} catch (error) {
			if (isMissingFileError(error)) stopTimer();
		} finally {
			await handle?.close().catch(() => undefined);
		}
	}
	return {
		stop: async () => {
			stopTimer();
			await beatInFlight;
		},
	};
}

/** 接管闸是不是被中途没了的进程留下的：建它的进程已不在，或已经放了远超一次接管所需的时间。 */
function isTakeoverGuardAbandoned(guard: ObservedLockFile, now: number): boolean {
	const holder = parseLockFileHolder(guard.raw);
	if (holder === null) return now - guard.modifiedAtMs > TAKEOVER_GUARD_ABANDONED_AFTER_MS;
	return !isProcessAlive(holder.pid) || now - holder.acquiredAt > TAKEOVER_GUARD_ABANDONED_AFTER_MS;
}

/**
 * 接管一把判为过期的锁：把它从原名挪走。返回 true 表示挪过了（不代表抢到，调用方回到排它创建那一步和别人一起重新抢）；
 * false 表示别人正在接管，过一会儿再来。
 *
 * 接管要先排它创建「接管闸」（锁文件名加 .takeover），同一时刻只有一个进程在接管。
 * 光靠「改名挪走 → 核对 → 误挪了再放回」不够：几个进程同时判定同一把残留锁过期时，
 * 慢半拍的那个经常把快的那个刚建好的新锁挪走，放回之前第三个进程又建了锁，两边同时持锁
 * （4 个进程抢一把残留锁，10 轮里有好几轮）。
 * 有了闸，锁文件只会被拿着闸的进程挪走或被持有者自己释放；持有者进程已不在时后一种不会发生，
 * 所以拿到闸之后再看到的还是判为过期的那一份，挪走的就一定是它。
 * 剩下的缝只在「确认不了持有者身份、只按心跳停了多久判过期」而持有者其实还活着时才有：
 * 它恰好在核对与改名之间释放、别人又建了新锁，新锁会被误挪，这时靠改名后的核对与放回补救。
 * 持有者在这中间补上了一次心跳也一样：修改时间变了，核对时认得出不是判为过期的那一份，不挪或挪了放回。
 *
 * 拿着闸的进程中途没了，闸会留下：这样的闸按同样的办法挪走，下一轮再抢。
 */
async function takeOverStaleLockFile(lockFilePath: string, judgedStale: ObservedLockFile): Promise<boolean> {
	const guardPath = `${lockFilePath}.takeover`;
	const guardToken = randomUUID();
	if (!(await tryCreateOwnLockFile(guardPath, guardToken))) {
		const guard = await observeLockFile(guardPath);
		if (guard !== null && isTakeoverGuardAbandoned(guard, Date.now())) await displaceStaleLockFile(guardPath, guard);
		return false;
	}
	try {
		await displaceStaleLockFile(lockFilePath, judgedStale);
	} finally {
		await releaseOwnLockFile(guardPath, guardToken);
	}
	return true;
}

export async function isRecordsLockActive(path: string) {
	const observed = await observeLockFile(path + ".lock");
	return (
		observed !== null &&
		!(await isObservedLockFileStale(observed, Date.now(), {
			staleAfterMs: LOCK_STALE_AFTER_MS,
			readProcessStartedAt,
			identitiesByLockContent: new Map(),
		}))
	);
}

/**
 * 用独占创建的锁文件做互斥。不用看板现成的写锁：那把锁依赖原生模块，
 * 锁库固定放在系统账号主目录下，不随隔离环境变，也不适合被每次工具调用都要跑的 hook 引入。
 *
 * 会被接管的锁：持有者进程已不在；进程号已换成别的进程（核对启动时间）；
 * 锁文件读不出来或写得不完整，或查不到启动时间而进程号还在，且锁文件已超过 30 秒没被改过。
 * 持有者确认还活着的锁不接管，等到上限就报错。
 * 每次持锁有自己的随机 token，释放时只删 token 是自己的锁文件。
 *
 * 持锁期间每隔几秒打一次心跳（刷新锁文件的修改时间），所以「超过 30 秒没被改过」说的是心跳停了 30 秒，
 * 不是持锁满了 30 秒：活着、事件循环还在转的持有者持锁再久也不会被接管。
 *
 * 仍然存在的窗口，都只在等锁方确认不了持有者身份（查不到启动时间）时才有：
 * 持有者的心跳连着停了超过过期时间、之后又接着干活，就可能与接管者同时「读了再写」。会让心跳停这么久的情形：
 * 整个进程被冻住（被暂停、机器休眠、调试器停住）之后又恢复；同步代码把事件循环堵住；
 * 刷新修改时间一直失败或磁盘卡住。恢复后的持有者不知道自己已被接管，会把手上的操作做完。
 * 真被接管时，被接管的一方最坏是多追加一条记录，重放时版本对不上的记录会被跳过并计数。
 */
export async function withRecordsFileLock<T>(
	path: string,
	operation: () => Promise<T>,
	options: RecordsFileLockOptions = {},
): Promise<T> {
	const lockPath = `${path}.lock`;
	await ensureRecordsDirectory(dirname(path));
	const retryIntervalMs = options.retryIntervalMs ?? LOCK_RETRY_INTERVAL_MS;
	const deadline = Date.now() + (options.acquireTimeoutMs ?? LOCK_ACQUIRE_TIMEOUT_MS);
	const judgement: LockStalenessJudgement = {
		staleAfterMs: options.staleAfterMs ?? LOCK_STALE_AFTER_MS,
		readProcessStartedAt: options.readProcessStartedAt ?? readProcessStartedAt,
		identitiesByLockContent: new Map(),
	};
	const heartbeatIntervalMs = options.heartbeatIntervalMs ?? judgement.staleAfterMs / LOCK_HEARTBEATS_PER_STALE_PERIOD;
	const token = randomUUID();
	while (!(await tryCreateOwnLockFile(lockPath, token))) {
		const observed = await observeLockFile(lockPath);
		// 读不到是持有者刚好释放了：不算过期，直接重试创建。
		let retriesImmediately = observed === null;
		if (observed !== null && (await isObservedLockFileStale(observed, Date.now(), judgement)))
			retriesImmediately = await takeOverStaleLockFile(lockPath, observed);
		if (Date.now() > deadline) throw new RecordsLockTimeout(`等不到写锁：${lockPath}`);
		if (!retriesImmediately) await new Promise((resolve) => setTimeout(resolve, retryIntervalMs));
	}
	const heartbeat = startLockFileHeartbeat(lockPath, token, heartbeatIntervalMs);
	try {
		return await operation();
	} finally {
		await heartbeat.stop();
		await releaseOwnLockFile(lockPath, token);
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
	browserSubmissions: (root: string) => join(root, "browser-submissions.jsonl"),
	cockpitProgress: (root: string, localKey: string) =>
		join(root, "cockpit-progress", `${encodeURIComponent(localKey)}.json`),
	cockpitCursor: (root: string, sourceKey: string) =>
		join(root, "cockpit-cursors", `${encodeURIComponent(sourceKey)}.json`),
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

export function isMissingFileError(error: unknown): boolean {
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

/** 业务锁（依据、决定等）在外，快照锁在内。子目录的写入须显式传台账根目录。 */
export function withSnapshotLock<T>(root: string, operation: () => Promise<T>): Promise<T> {
	return withRecordsFileLock(join(root, ".snapshot"), operation);
}

export async function writeJsonFileAtomic(path: string, payload: unknown, root = dirname(path)): Promise<void> {
	await ensureRecordsDirectory(dirname(path));
	const temporaryPath = `${path}.${process.pid}.${Date.now()}.${randomFileNameSuffix()}.tmp`;
	await writeFile(temporaryPath, `${JSON.stringify(payload, null, 1)}\n`, { encoding: "utf8", mode: FILE_MODE });
	await withSnapshotLock(root, () => rename(temporaryPath, path));
}

/** 一次底层写入最多带多少字节。 */
const APPEND_CHUNK_MAX_BYTES = 256 * 1024;

/** 把记录按整行拼成若干块：每块不超过上限，绝不从一行中间切开；单行超过上限时自己成一块。 */
function groupRecordLinesIntoChunks(records: readonly unknown[]): Buffer[] {
	const chunks: Buffer[] = [];
	let pendingLines: Buffer[] = [];
	let pendingBytes = 0;
	for (const record of records) {
		const line = Buffer.from(`\n${JSON.stringify(record)}\n`, "utf8");
		if (pendingBytes > 0 && pendingBytes + line.length > APPEND_CHUNK_MAX_BYTES) {
			chunks.push(Buffer.concat(pendingLines, pendingBytes));
			pendingLines = [];
			pendingBytes = 0;
		}
		pendingLines.push(line);
		pendingBytes += line.length;
	}
	if (pendingBytes > 0) chunks.push(Buffer.concat(pendingLines, pendingBytes));
	return chunks;
}

async function writeChunk(handle: FileHandle, chunk: Buffer): Promise<void> {
	let offset = 0;
	while (offset < chunk.length) {
		const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, null);
		if (bytesWritten <= 0) throw new Error("追加写入没有进展");
		// 系统只收下一部分（盘快满、被信号打断）：剩下的接着写。这时这一块不再是一次写入，
		// 别的进程的行可能插在中间，坏掉的那一行读取时计入读不懂的行。属极端情况。
		offset += bytesWritten;
	}
}

/**
 * 追加若干行。每条记录写成「换行 + JSON + 换行」：
 * 上一个写入者若在半行处崩溃，这个前导换行把残行隔开，读取时只丢残行；
 * 多个进程同时追加时不需要先看文件末尾，所以没有「先看后写」的竞争。空行在读取时跳过。
 *
 * 真实保证：以追加方式打开后，每一块（若干整行）是一次底层 write 调用，本机文件系统上同一个文件的
 * 一次 write 不会和别人的写入交错，所以别的进程的数据只会落在块与块之间，也就是行与行之间。
 * 不能把全部内容交给 writeFile：它会把大内容按固定大小切成多次 write，切口落在行中间。
 * 不保证的：一批记录在文件里连续（批量大于一块时中间可能夹着别人的行）；
 * 系统只收下半块、网络文件系统等不保证追加原子性的地方，行仍可能被写坏。
 * 不重复拿业务文件锁，快照锁覆盖一次追加的所有分块。
 */
export async function appendRecordLines(
	path: string,
	records: readonly unknown[],
	root = dirname(path),
): Promise<void> {
	if (records.length === 0) return;
	await ensureRecordsDirectory(dirname(path));
	const chunks = groupRecordLinesIntoChunks(records);
	await withSnapshotLock(root, async () => {
		const handle = await open(path, "a", FILE_MODE);
		try {
			for (const chunk of chunks) await writeChunk(handle, chunk);
			await handle.datasync();
		} finally {
			await handle.close();
		}
	});
}

export interface RecordLinesReadResult {
	records: Record<string, unknown>[];
	/** 读不懂的行数（半行、非对象）。不为零时调用方要让人看得见。 */
	unreadableLineCount: number;
}

export async function readRecordLines(path: string, sourceLines?: number[]): Promise<RecordLinesReadResult> {
	let raw: string;
	try {
		raw = await readFile(path, "utf8");
	} catch (error) {
		if (isMissingFileError(error)) return { records: [], unreadableLineCount: 0 };
		throw error;
	}
	const records: Record<string, unknown>[] = [];
	let unreadableLineCount = 0;
	for (const [i, line] of raw.split("\n").entries()) {
		if (!line.trim()) continue;
		try {
			const parsed = JSON.parse(line) as unknown;
			if (isPlainRecord(parsed)) {
				records.push(parsed);
				sourceLines?.push(i + 1);
			} else unreadableLineCount += 1;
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

/** 标记和依据记录共同受外层依据锁保护，快照也先拿该锁。 */
export async function writeEmptyMarkerFile(path: string): Promise<void> {
	await ensureRecordsDirectory(dirname(path));
	const handle = await open(path, "a", FILE_MODE);
	await handle.close();
}
