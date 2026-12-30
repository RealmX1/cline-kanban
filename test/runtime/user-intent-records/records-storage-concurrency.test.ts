import type * as ChildProcessModule from "node:child_process";
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, type TestContext, vi } from "vitest";
import {
	appendRecordLines,
	isLockHolderProcessReplaced,
	isRecordsLockActive,
	readJsonFileIfPresent,
	readRecordLines,
	withRecordsFileLock,
	writeJsonFileAtomic,
} from "../../../src/user-intent-records/records-storage";
import {
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline,
} from "../../integration/runtime-integration-test-spawned-child-process-lifecycle";

// 只换掉 execFile（存储模块用它起 ps），其余照旧：本文件自己起子进程用的 spawn 不受影响。
const processStatusCommand = vi.hoisted(() => ({ throwsSynchronously: false, calls: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcessModule>();
	return {
		...actual,
		execFile: (...argumentsList: unknown[]) => {
			if (argumentsList[0] === "ps") processStatusCommand.calls++;
			if (processStatusCommand.throwsSynchronously)
				throw Object.assign(new Error("spawn EPERM"), { code: "EPERM", syscall: "spawn" });
			return Reflect.apply(actual.execFile, undefined, argumentsList);
		},
	};
});

const repositoryRootPath = fileURLToPath(new URL("../../../", import.meta.url));
const recordsStorageModuleUrl = new URL("../../../src/user-intent-records/records-storage.ts", import.meta.url).href;
const spawnedChildProcesses = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
const ownProcessStartedAt = Math.round(performance.timeOrigin);

let directory = "";
beforeEach(async () => {
	processStatusCommand.calls = 0;
	directory = await mkdtemp(join(tmpdir(), "user-intent-storage-concurrency-"));
});
afterEach(async () => {
	processStatusCommand.throwsSynchronously = false;
	vi.restoreAllMocks();
	await spawnedChildProcesses.sigkillEveryStillRunningChildProcessAndWaitForExit();
	await rm(directory, { recursive: true, force: true });
});

interface SpawnedScript {
	child: ChildProcess;
	/** 下一行标准输出；子进程已退出且没有更多输出时为 null。 */
	readLine(): Promise<string | null>;
	readStandardError(): string;
}

function spawnScript(source: string): SpawnedScript {
	const child = spawnedChildProcesses.register(
		spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", source], {
			cwd: repositoryRootPath,
			env: { PATH: process.env.PATH, HOME: directory, NODE_OPTIONS: process.env.NODE_OPTIONS },
			stdio: ["pipe", "pipe", "pipe"],
		}),
	);
	const unreadLines: string[] = [];
	const waitingReaders: ((line: string | null) => void)[] = [];
	let buffered = "";
	let closed = false;
	let standardError = "";
	child.stdout?.on("data", (chunk) => {
		buffered += String(chunk);
		for (let newline = buffered.indexOf("\n"); newline >= 0; newline = buffered.indexOf("\n")) {
			const line = buffered.slice(0, newline);
			buffered = buffered.slice(newline + 1);
			const reader = waitingReaders.shift();
			if (reader) reader(line);
			else unreadLines.push(line);
		}
	});
	child.stderr?.on("data", (chunk) => {
		standardError += String(chunk);
	});
	child.once("close", () => {
		closed = true;
		for (const reader of waitingReaders.splice(0)) reader(null);
	});
	return {
		child,
		readLine: () => {
			const line = unreadLines.shift();
			if (line !== undefined) return Promise.resolve(line);
			if (closed) return Promise.resolve(null);
			return new Promise((resolve) => waitingReaders.push(resolve));
		},
		readStandardError: () => standardError,
	};
}

async function waitForScriptExit(testContext: TestContext, script: SpawnedScript): Promise<void> {
	await waitForChildProcessExitWithinLoadSensitiveTwoTierDeadline(
		testContext,
		script.child,
		{
			waitedForDescription: "测试脚本子进程退出",
			softDeadlineMsExpectedOnUncontendedHost: 5_000,
			hardDeadlineMsOnlyExplainedByRealHangOrRegression: 30_000,
		},
		{ describeChildProcessOutputForFailureMessage: script.readStandardError },
	);
	expect(script.child.exitCode, script.readStandardError()).toBe(0);
}

/** 一个确实存在过、现在已经退出的进程号。 */
async function exitedProcessId(testContext: TestContext): Promise<number> {
	const script = spawnScript("");
	await waitForScriptExit(testContext, script);
	const pid = script.child.pid;
	if (pid === undefined) throw new Error("子进程没有进程号");
	return pid;
}

function sleep(milliseconds: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// 每条约 12 KB、每批 100 条：一批 1.2 MB，远超 Node 写文件时的分块大小，也超过存储模块自己的一块。
const RECORD_PAYLOAD_LENGTH = 12_000;
const RECORD_COUNT_PER_BATCH = 100;

function batchOfRecords(writer: number, round: number): Record<string, unknown>[] {
	return Array.from({ length: RECORD_COUNT_PER_BATCH }, (_, index) => ({
		writer,
		round,
		index,
		payload: String.fromCharCode(97 + writer).repeat(RECORD_PAYLOAD_LENGTH),
	}));
}

/** 回读后每个写入者每一轮的记录都在、内容完整、顺序没乱，没有读不懂的行。 */
async function expectEveryAppendedBatchIntact(path: string, writerCount: number, roundCount: number): Promise<void> {
	const { records, unreadableLineCount } = await readRecordLines(path);
	expect(unreadableLineCount).toBe(0);
	expect(records).toHaveLength(writerCount * roundCount * RECORD_COUNT_PER_BATCH);
	const indexesByBatch = new Map<string, number[]>();
	let damagedPayloadCount = 0;
	for (const record of records) {
		const expectedPayload = String.fromCharCode(97 + Number(record.writer)).repeat(RECORD_PAYLOAD_LENGTH);
		if (record.payload !== expectedPayload) damagedPayloadCount += 1;
		const batch = `${String(record.writer)}/${String(record.round)}`;
		indexesByBatch.set(batch, [...(indexesByBatch.get(batch) ?? []), Number(record.index)]);
	}
	expect(damagedPayloadCount).toBe(0);
	expect(indexesByBatch.size).toBe(writerCount * roundCount);
	const expectedIndexes = Array.from({ length: RECORD_COUNT_PER_BATCH }, (_, index) => index);
	for (const indexes of indexesByBatch.values()) expect(indexes).toEqual(expectedIndexes);
}

it("同一进程里多批大数据同时追加：不丢行、不坏行", async () => {
	const target = join(directory, "records.jsonl");
	const writerCount = 8;
	await Promise.all(
		Array.from({ length: writerCount }, (_, writer) => appendRecordLines(target, batchOfRecords(writer, 0))),
	);
	await expectEveryAppendedBatchIntact(target, writerCount, 1);
});

it("单行超过一块的上限时整行一次写入，前后的行不受影响", async () => {
	const target = join(directory, "records.jsonl");
	const oversized = "超".repeat(200_000);
	await Promise.all(
		Array.from({ length: 4 }, (_, writer) =>
			appendRecordLines(target, [
				{ writer, position: "before" },
				{ writer, oversized },
				{ writer, position: "after" },
			]),
		),
	);
	const { records, unreadableLineCount } = await readRecordLines(target);
	expect(unreadableLineCount).toBe(0);
	expect(records).toHaveLength(12);
	expect(records.filter((record) => record.oversized === oversized)).toHaveLength(4);
});

it("多个进程同时追加大批量记录：不丢行、不坏行", { timeout: 60_000 }, async (testContext) => {
	const target = join(directory, "records.jsonl");
	const startSignalPath = join(directory, "start");
	const writerCount = 4;
	const roundCount = 2;
	const scripts = Array.from({ length: writerCount }, (_, writer) =>
		spawnScript(`
import { existsSync } from "node:fs";
import { appendRecordLines } from ${JSON.stringify(recordsStorageModuleUrl)};
process.stdout.write("ready\\n");
// 等所有写入者都起来了再一起写，否则各写各的碰不到一起。
while (!existsSync(${JSON.stringify(startSignalPath)})) await new Promise((resolve) => setTimeout(resolve, 2));
for (let round = 0; round < ${roundCount}; round += 1) {
	await appendRecordLines(
		${JSON.stringify(target)},
		Array.from({ length: ${RECORD_COUNT_PER_BATCH} }, (_, index) => ({
			writer: ${writer},
			round,
			index,
			payload: String.fromCharCode(${97 + writer}).repeat(${RECORD_PAYLOAD_LENGTH}),
		})),
	);
}
`),
	);
	for (const script of scripts) expect(await script.readLine(), script.readStandardError()).toBe("ready");
	await writeFile(startSignalPath, "");
	for (const script of scripts) await waitForScriptExit(testContext, script);
	await expectEveryAppendedBatchIntact(target, writerCount, roundCount);
});

it("快照锁只对精确匹配的本进程身份省去 ps，PID 相同但启动时间不同仍核对", async () => {
	const snapshot = join(directory, ".snapshot");
	await withRecordsFileLock(snapshot, async () => {
		expect(await isRecordsLockActive(snapshot)).toBe(true);
	});
	await Promise.all(
		Array.from({ length: 8 }, (_, writer) => appendRecordLines(join(directory, "writes.jsonl"), [{ writer }])),
	);
	expect(processStatusCommand.calls).toBe(0);
	await writeFile(
		`${snapshot}.lock`,
		JSON.stringify({
			pid: process.pid,
			processStartedAt: 1,
			acquiredAt: Date.now(),
			token: randomUUID(),
		}),
	);
	await isRecordsLockActive(snapshot);
	expect(processStatusCommand.calls).toBe(1);
});

it("起不了 ps（沙箱里同步抛 spawn EPERM）：不抛错，按查不到处理，退回按时间判断", async () => {
	processStatusCommand.throwsSynchronously = true;
	expect(await isLockHolderProcessReplaced({ pid: process.pid, processStartedAt: 1 })).toBe(false);

	const target = join(directory, "records.jsonl");
	const leftBehindLock = (acquiredAt: number) =>
		JSON.stringify({ pid: process.pid, processStartedAt: 1, acquiredAt, token: randomUUID() });
	// 进程号还在、确认不了是不是它、锁还新：等到上限报「等不到写锁」，而不是把 EPERM 抛出来。
	await writeFile(`${target}.lock`, leftBehindLock(Date.now()));
	let operationRan = false;
	await expect(
		withRecordsFileLock(
			target,
			async () => {
				operationRan = true;
			},
			{ acquireTimeoutMs: 200, retryIntervalMs: 5 },
		),
	).rejects.toThrow("等不到写锁");
	expect(operationRan).toBe(false);
	// 同样确认不了，但锁文件已经一分钟没被改过（持有者的心跳停了）：接管。
	await writeFile(`${target}.lock`, leftBehindLock(Date.now() - 60_000));
	const longAgo = new Date(Date.now() - 60_000);
	await utimes(`${target}.lock`, longAgo, longAgo);
	await withRecordsFileLock(target, async () => {
		operationRan = true;
	});
	expect(operationRan).toBe(true);
	expect(await readdir(directory)).toEqual([]);
});

it("本进程的时区与系统不同：查到的启动时间仍对得上，活着的持有者不会被当成换了进程", async () => {
	const originalTimeZone = process.env.TZ;
	try {
		// 两个相差 25 小时的时区，至少一个与系统时区差出好几个小时。
		for (const timeZone of ["Pacific/Kiritimati", "Pacific/Pago_Pago"]) {
			process.env.TZ = timeZone;
			expect(await isLockHolderProcessReplaced({ pid: process.pid, processStartedAt: ownProcessStartedAt })).toBe(
				false,
			);
		}
	} finally {
		if (originalTimeZone === undefined) delete process.env.TZ;
		else process.env.TZ = originalTimeZone;
	}
});

it("释放只删自己的锁：锁被别人接管后，原持有者做完不会删掉接管者的新锁", async () => {
	const target = join(directory, "records.jsonl");
	const lockPath = `${target}.lock`;
	const takenOverLock = JSON.stringify({
		pid: process.pid,
		processStartedAt: ownProcessStartedAt,
		acquiredAt: Date.now(),
		token: randomUUID(),
	});
	let ownLock = "";
	await withRecordsFileLock(target, async () => {
		ownLock = await readFile(lockPath, "utf8");
		await writeFile(lockPath, takenOverLock);
	});
	expect(typeof JSON.parse(ownLock).token).toBe("string");
	expect(await readFile(lockPath, "utf8")).toBe(takenOverLock);
	await rm(lockPath);

	// 没被接管时照常删掉，操作抛错也一样。
	const tokens: unknown[] = [];
	await withRecordsFileLock(target, async () => {
		tokens.push(JSON.parse(await readFile(lockPath, "utf8")).token);
	});
	await expect(
		withRecordsFileLock(target, async () => {
			tokens.push(JSON.parse(await readFile(lockPath, "utf8")).token);
			throw new Error("操作失败");
		}),
	).rejects.toThrow("操作失败");
	expect(await readdir(directory)).toEqual([]);
	// 每次持锁的 token 都不一样。
	expect(new Set([JSON.parse(ownLock).token, ...tokens]).size).toBe(3);
});

it("同一进程里多个竞争者抢一把残留锁：任一时刻只有一个持锁", async (testContext) => {
	const target = join(directory, "records.jsonl");
	const lockPath = `${target}.lock`;
	const deadProcessId = await exitedProcessId(testContext);
	const contenderCount = 6;
	const roundCount = 12;
	let holderCount = 0;
	let largestSimultaneousHolderCount = 0;
	let completedOperationCount = 0;
	for (let round = 0; round < roundCount; round += 1) {
		if (round % 2 === 0) {
			// 持有者进程已经不在的锁。
			await writeFile(lockPath, JSON.stringify({ pid: deadProcessId, processStartedAt: 1, acquiredAt: Date.now() }));
		} else {
			// 写到一半就没了下文的锁文件，已经放了一分钟。
			await writeFile(lockPath, "");
			const longAgo = new Date(Date.now() - 60_000);
			await utimes(lockPath, longAgo, longAgo);
		}
		await Promise.all(
			Array.from({ length: contenderCount }, () =>
				withRecordsFileLock(
					target,
					async () => {
						holderCount += 1;
						largestSimultaneousHolderCount = Math.max(largestSimultaneousHolderCount, holderCount);
						await sleep(2);
						holderCount -= 1;
						completedOperationCount += 1;
					},
					{ retryIntervalMs: 2 },
				),
			),
		);
		// 锁文件和接管时的临时文件都不留。
		expect(await readdir(directory)).toEqual([]);
	}
	expect(largestSimultaneousHolderCount).toBe(1);
	expect(completedOperationCount).toBe(contenderCount * roundCount);
});

it("多个进程抢一把残留锁：任一时刻只有一个持锁", { timeout: 60_000 }, async (testContext) => {
	const target = join(directory, "records.jsonl");
	const lockPath = `${target}.lock`;
	// 持锁期间独占创建这个标记：创建失败就是有人同时持锁。
	const holderMarkerPath = join(directory, "holder-marker");
	const deadProcessId = await exitedProcessId(testContext);
	const contenderCount = 4;
	const roundCount = 10;
	const scripts = Array.from({ length: contenderCount }, () =>
		spawnScript(`
import { open, rm } from "node:fs/promises";
import { createInterface } from "node:readline";
import { withRecordsFileLock } from ${JSON.stringify(recordsStorageModuleUrl)};
process.stdout.write("ready\\n");
// 标准输入每来一行抢一次锁，抢到并做完后回报这一次有没有和别人撞上。
for await (const _line of createInterface({ input: process.stdin })) {
	let outcome = "exclusive";
	await withRecordsFileLock(
		${JSON.stringify(target)},
		async () => {
			try {
				await (await open(${JSON.stringify(holderMarkerPath)}, "wx")).close();
			} catch {
				outcome = "overlapped";
			}
			await new Promise((resolve) => setTimeout(resolve, 3));
			await rm(${JSON.stringify(holderMarkerPath)}, { force: true });
		},
		{ retryIntervalMs: 2 },
	);
	process.stdout.write(outcome + "\\n");
}
`),
	);
	for (const script of scripts) expect(await script.readLine(), script.readStandardError()).toBe("ready");
	const outcomes: (string | null)[] = [];
	for (let round = 0; round < roundCount; round += 1) {
		await writeFile(lockPath, JSON.stringify({ pid: deadProcessId, processStartedAt: 1, acquiredAt: Date.now() }));
		for (const script of scripts) script.child.stdin?.write("contend\n");
		for (const script of scripts) outcomes.push(await script.readLine());
		expect(await readdir(directory)).toEqual([]);
	}
	for (const script of scripts) script.child.stdin?.end();
	for (const script of scripts) await waitForScriptExit(testContext, script);
	expect(outcomes.filter((outcome) => outcome !== "exclusive")).toEqual([]);
	expect(outcomes).toHaveLength(contenderCount * roundCount);
});

it("持有者确认还活着：持锁再久也不接管，等到上限报错", async () => {
	const target = join(directory, "records.jsonl");
	const lockPath = `${target}.lock`;
	const readOwnProcessStartedAt = async () => ownProcessStartedAt;
	// 留下的锁：进程号在、启动时间对得上，已经持有十分钟。
	const longHeldLock = JSON.stringify({
		pid: process.pid,
		processStartedAt: ownProcessStartedAt,
		acquiredAt: Date.now() - 600_000,
		token: randomUUID(),
	});
	await writeFile(lockPath, longHeldLock);
	let operationRan = false;
	await expect(
		withRecordsFileLock(
			target,
			async () => {
				operationRan = true;
			},
			{ acquireTimeoutMs: 200, retryIntervalMs: 5, readProcessStartedAt: readOwnProcessStartedAt },
		),
	).rejects.toThrow("等不到写锁");
	expect(operationRan).toBe(false);
	expect(await readFile(lockPath, "utf8")).toBe(longHeldLock);
	await rm(lockPath);

	// 真的持锁者：操作比过期时间长得多，等的一方照样不接管；持有者做完后别人正常拿到。
	let releaseHolder = () => {};
	const holderMayFinish = new Promise<void>((resolve) => {
		releaseHolder = resolve;
	});
	let reportHolderEntered = () => {};
	const holderEntered = new Promise<void>((resolve) => {
		reportHolderEntered = resolve;
	});
	const holder = withRecordsFileLock(target, async () => {
		reportHolderEntered();
		await holderMayFinish;
	});
	await holderEntered;
	const heldLock = await readFile(lockPath, "utf8");
	await expect(
		withRecordsFileLock(
			target,
			async () => {
				operationRan = true;
			},
			{ staleAfterMs: 20, acquireTimeoutMs: 250, retryIntervalMs: 5, readProcessStartedAt: readOwnProcessStartedAt },
		),
	).rejects.toThrow("等不到写锁");
	expect(operationRan).toBe(false);
	expect(await readFile(lockPath, "utf8")).toBe(heldLock);
	releaseHolder();
	await holder;
	await withRecordsFileLock(target, async () => {
		operationRan = true;
	});
	expect(operationRan).toBe(true);
	expect(await readdir(directory)).toEqual([]);
});

const readNoProcessStartedAt = async () => null;

/** 一个在临界区里停住、等测试放行的持锁者。 */
function holdRecordsFileLockUntilReleased(
	target: string,
	options: Parameters<typeof withRecordsFileLock>[2],
	onEntered: () => void = () => {},
	onLeaving: () => void = () => {},
): { entered: Promise<void>; release(): void; finished: Promise<void> } {
	let release = () => {};
	const mayFinish = new Promise<void>((resolve) => {
		release = resolve;
	});
	let reportEntered = () => {};
	const entered = new Promise<void>((resolve) => {
		reportEntered = resolve;
	});
	const finished = withRecordsFileLock(
		target,
		async () => {
			onEntered();
			reportEntered();
			await mayFinish;
			onLeaving();
		},
		options,
	);
	return { entered, release, finished };
}

it("查不到启动时间、持有者持锁远超过期时间但还在转：靠心跳不显得过期，别人等到它释放才拿到锁", async () => {
	const target = join(directory, "records.jsonl");
	const lockPath = `${target}.lock`;
	const staleAfterMs = 300;
	const events: string[] = [];
	let holderCount = 0;
	let largestSimultaneousHolderCount = 0;
	const enter = (name: string) => () => {
		holderCount += 1;
		largestSimultaneousHolderCount = Math.max(largestSimultaneousHolderCount, holderCount);
		events.push(`${name} 进入`);
	};
	const leave = (name: string) => () => {
		holderCount -= 1;
		events.push(`${name} 离开`);
	};
	// 心跳间隔用默认值（过期时间的五分之一）。
	const holder = holdRecordsFileLockUntilReleased(
		target,
		{ staleAfterMs, readProcessStartedAt: readNoProcessStartedAt },
		enter("持有者"),
		leave("持有者"),
	);
	await holder.entered;
	const heldLock = await readFile(lockPath, "utf8");
	const modifiedAtWhenAcquired = (await stat(lockPath)).mtimeMs;
	let processStartedAtReadCount = 0;
	const contenderStartedAt = Date.now();
	const contender = withRecordsFileLock(
		target,
		async () => {
			enter("争锁者")();
			leave("争锁者")();
		},
		{
			staleAfterMs,
			acquireTimeoutMs: 20_000,
			retryIntervalMs: 5,
			readProcessStartedAt: async () => {
				processStartedAtReadCount += 1;
				return null;
			},
		},
	);
	// 持有者在临界区里停四倍的过期时间。
	await sleep(staleAfterMs * 4);
	const contenderWaitedMs = Date.now() - contenderStartedAt;
	expect(events).toEqual(["持有者 进入"]);
	expect(await readFile(lockPath, "utf8")).toBe(heldLock);
	// 锁文件内容没变，修改时间被心跳往前推了。
	expect((await stat(lockPath)).mtimeMs).toBeGreaterThan(modifiedAtWhenAcquired);
	// 持锁期间即使一直有心跳，身份也会到期重查，但不会每轮重试都查。
	expect(processStartedAtReadCount).toBeGreaterThanOrEqual(2);
	expect(processStartedAtReadCount).toBeLessThanOrEqual(Math.ceil(contenderWaitedMs / (staleAfterMs / 4)) + 1);
	holder.release();
	await holder.finished;
	await contender;
	expect(events).toEqual(["持有者 进入", "持有者 离开", "争锁者 进入", "争锁者 离开"]);
	expect(largestSimultaneousHolderCount).toBe(1);
	expect(await readdir(directory)).toEqual([]);
});

it("查不到启动时间、心跳停了：过了过期时间被接管；看的是锁文件最近一次修改，不是拿锁的时刻", async () => {
	const target = join(directory, "records.jsonl");
	const lockPath = `${target}.lock`;
	const staleAfterMs = 300;
	const lockHeldByThisProcess = (acquiredAt: number) =>
		JSON.stringify({ pid: process.pid, processStartedAt: ownProcessStartedAt, acquiredAt, token: randomUUID() });
	let operationRunCount = 0;
	const contend = (acquireTimeoutMs: number) =>
		withRecordsFileLock(
			target,
			async () => {
				operationRunCount += 1;
			},
			{ staleAfterMs, acquireTimeoutMs, retryIntervalMs: 5, readProcessStartedAt: readNoProcessStartedAt },
		);

	// 卡死的持有者：进程号还在，但锁文件从一分钟前起就没人刷过。
	await writeFile(lockPath, lockHeldByThisProcess(Date.now() - 60_000));
	const longAgo = new Date(Date.now() - 60_000);
	await utimes(lockPath, longAgo, longAgo);
	await contend(5_000);
	expect(operationRunCount).toBe(1);
	expect(await readdir(directory)).toEqual([]);

	// 拿锁是一分钟前、但刚刚还刷过（修改时间是现在）：不接管。
	const recentlyRefreshedLock = lockHeldByThisProcess(Date.now() - 60_000);
	await writeFile(lockPath, recentlyRefreshedLock);
	await expect(contend(150)).rejects.toThrow("等不到写锁");
	expect(operationRunCount).toBe(1);
	expect(await readFile(lockPath, "utf8")).toBe(recentlyRefreshedLock);
	await rm(lockPath);

	// 对照：真的持锁者，只是心跳间隔远长于过期时间（等于没有心跳），同样会被接管，两边同时持锁。
	// 这就是心跳要堵的口子，也是进程被冻住再恢复时仍然存在的窗口。
	let holderCount = 0;
	let largestSimultaneousHolderCount = 0;
	const holder = holdRecordsFileLockUntilReleased(
		target,
		{ staleAfterMs, heartbeatIntervalMs: 600_000, readProcessStartedAt: readNoProcessStartedAt },
		() => {
			holderCount += 1;
		},
		() => {
			holderCount -= 1;
		},
	);
	await holder.entered;
	let takeoverLock = "";
	await withRecordsFileLock(
		target,
		async () => {
			holderCount += 1;
			largestSimultaneousHolderCount = Math.max(largestSimultaneousHolderCount, holderCount);
			takeoverLock = await readFile(lockPath, "utf8");
			holderCount -= 1;
			// 被接管的一方做完：认得出锁已不是自己的，不删接管者的锁。
			holder.release();
			await holder.finished;
			expect(await readFile(lockPath, "utf8")).toBe(takeoverLock);
		},
		{ staleAfterMs, acquireTimeoutMs: 5_000, retryIntervalMs: 5, readProcessStartedAt: readNoProcessStartedAt },
	);
	expect(largestSimultaneousHolderCount).toBe(2);
	expect(await readdir(directory)).toEqual([]);
});

it("锁被接管后，原持有者的心跳不去刷接管者的锁", async () => {
	const target = join(directory, "records.jsonl");
	const lockPath = `${target}.lock`;
	const heartbeatIntervalMs = 20;
	const holder = holdRecordsFileLockUntilReleased(target, { heartbeatIntervalMs });
	await holder.entered;
	// 先确认心跳在刷自己的锁：把修改时间拨回过去，几个间隔之后被刷回现在。
	const longAgo = new Date(Date.now() - 60_000);
	const notRefreshedSince = longAgo.getTime() + 1_000;
	await utimes(lockPath, longAgo, longAgo);
	const refreshDeadline = Date.now() + 10_000;
	while ((await stat(lockPath)).mtimeMs < notRefreshedSince && Date.now() < refreshDeadline) await sleep(5);
	expect((await stat(lockPath)).mtimeMs).toBeGreaterThan(notRefreshedSince);

	// 被接管：和真的接管一样，原来那份改名挪走，原名下新建一份别人的锁（正在进行的那次心跳只会刷到挪走的那份）。
	// 新锁的修改时间同样拨回过去：之后的心跳认出 token 不是自己的，不去刷。
	const takenOverLock = JSON.stringify({
		pid: process.pid,
		processStartedAt: ownProcessStartedAt,
		acquiredAt: Date.now(),
		token: randomUUID(),
	});
	const displacedPath = `${lockPath}.displaced-by-test`;
	await rename(lockPath, displacedPath);
	await writeFile(lockPath, takenOverLock);
	await utimes(lockPath, longAgo, longAgo);
	await sleep(heartbeatIntervalMs * 10);
	expect((await stat(lockPath)).mtimeMs).toBeLessThan(notRefreshedSince);
	holder.release();
	await holder.finished;
	expect(await readFile(lockPath, "utf8")).toBe(takenOverLock);
	expect((await stat(lockPath)).mtimeMs).toBeLessThan(notRefreshedSince);
	expect((await readdir(directory)).sort()).toEqual(["records.jsonl.lock", "records.jsonl.lock.displaced-by-test"]);
});

it("等锁的中途持有者没了、进程号被新进程用上：对持有者身份的判断到期后重查，不用等到上限", async () => {
	const target = join(directory, "records.jsonl");
	const lockPath = `${target}.lock`;
	const staleAfterMs = 200;
	// 进程号一直是活的；头一次查，启动时间对得上（还是它），之后查到的是另一个进程的启动时间。
	await writeFile(
		lockPath,
		JSON.stringify({
			pid: process.pid,
			processStartedAt: ownProcessStartedAt,
			acquiredAt: Date.now(),
			token: randomUUID(),
		}),
	);
	let processStartedAtReadCount = 0;
	let operationRan = false;
	const startedAt = Date.now();
	await withRecordsFileLock(
		target,
		async () => {
			operationRan = true;
		},
		{
			staleAfterMs,
			acquireTimeoutMs: 20_000,
			retryIntervalMs: 5,
			readProcessStartedAt: async () => {
				processStartedAtReadCount += 1;
				return processStartedAtReadCount === 1 ? ownProcessStartedAt : ownProcessStartedAt + 3_600_000;
			},
		},
	);
	expect(operationRan).toBe(true);
	expect(processStartedAtReadCount).toBe(2);
	// 重查发生在判断到期（过期时间的四分之一）之后，而不是一开始。
	expect(Date.now() - startedAt).toBeGreaterThanOrEqual(staleAfterMs / 4);
	expect(await readdir(directory)).toEqual([]);
});

it("同一毫秒里并发原子写同一个文件：临时文件不撞名，全部成功", async () => {
	const target = join(directory, "ledger.json");
	vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
	const writeCount = 24;
	await Promise.all(Array.from({ length: writeCount }, (_, writer) => writeJsonFileAtomic(target, { writer })));
	vi.restoreAllMocks();
	const written = await readJsonFileIfPresent(target);
	expect(Array.from({ length: writeCount }, (_, writer) => ({ writer }))).toContainEqual(written);
	// 临时文件都已改名成正式文件，没有剩下的。
	expect(await readdir(directory)).toEqual(["ledger.json"]);
});
