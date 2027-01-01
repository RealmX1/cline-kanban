import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { readControllerHealth } from "../../scripts/train-controller.mjs";
import { acquireSqliteKernelLock } from "../validation-cache/sqlite-kernel-lock";
import { tryRunGit, writeJsonAtomically } from "../validation-cache/validation-cache-io";
import { isDedicatedTrain } from "./dedicated-train";
import { writeMainlineTestTrainWarning } from "./mainline-test-train-warning";
import {
	acquireMainlineTestTrainLock,
	type MainlineTrainLockOwner,
	readPlatformMainlineTrainWatermark,
	resolveMainlineTestTrainRepoStateDirectory,
} from "./mainline-test-train-watermark-store";

type Scope = {
	gitCommonDirectory: string;
	baseRef: string;
	platformKey: string;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
};
const minute = 60_000;
const spacing = 30 * minute;
const budgets = { checkout: 15, stage: 120, triage: 180, publication: 10, concluding: 5 } as const;
type Phase = keyof typeof budgets;
const flight = z.object({
	runId: z.string(),
	key: z.string(),
	target: z.string(),
	started: z.number(),
	heartbeat: z.number(),
	retired: z.boolean().optional(),
	dispatch: z.object({ at: z.number(), fix: z.string().optional(), snapshot: z.string() }).optional(),
	phase: z.enum(["checkout", "stage", "triage", "publication", "concluding"]),
	progress: z.number(),
});
const environmentCause = z.enum(["python3", "tmux", "chromium", "node_modules", "coordination", "native_abi"]);
export type TrainEnvironmentCause = z.infer<typeof environmentCause>;
const schema = z.object({
	version: z.literal(1),
	active: z.array(flight),
	latestStart: z.number(),
	lastOrdinaryStart: z.number().optional(),
	lastFix: z.string().optional(),
	latestRunId: z.string().optional(),
	latestTarget: z.string().optional(),
	pendingSince: z.number().optional(),
	pendingOwner: z.number().optional(),
	batch: z
		.object({
			baseline: z.string().nullable(),
			checked: z.number(),
			since: z.number(),
			observed: z.record(z.string(), z.number()),
		})
		.optional(),
	issue: z
		.object({
			kind: z.enum(["interrupted", "environment_blocked", "integrity", "persistent_failure", "stalled"]),
			target: z.string(),
			snapshot: z.string(),
			attempts: z.number(),
			causes: z.array(environmentCause).optional(),
			next: z.number(),
			since: z.number(),
		})
		.nullable(),
});
type State = z.infer<typeof schema>;
function pathFor(scope: Scope) {
	const key = createHash("sha256")
		.update(JSON.stringify([scope.platformKey, scope.baseRef]))
		.digest("hex");
	return join(resolveMainlineTestTrainRepoStateDirectory(scope), "supervision", key);
}

async function readState(scope: Scope): Promise<State> {
	try {
		return schema.parse(JSON.parse(await readFile(`${pathFor(scope)}.json`, "utf8")));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return { version: 1, active: [], latestStart: 0, issue: null };
	}
}

function expired(run: z.infer<typeof flight>, now: number) {
	return now - run.heartbeat > 15 * minute || now - run.progress > budgets[run.phase] * minute;
}

export { expired as isTrainFlightStalled };
function outage(state: State, now: number) {
	if (
		state.active.some((run) => !run.retired && expired(run, now)) ||
		(!state.active.length && state.pendingSince && now - state.pendingSince > 15 * minute)
	)
		return "stalled";
	const issue = state.issue;
	if (!issue || issue.kind === "persistent_failure") return null;
	if (issue.kind === "interrupted") return issue.attempts >= 3 || now > issue.next + 15 * minute ? "stalled" : null;
	return issue.kind;
}

export async function readTrainOutage(scope: Scope) {
	try {
		const current = outage(await readState(scope), Date.now());
		if (!current && scope.baseRef === "main" && !scope.stateRootDirectory) {
			const health = readControllerHealth(scope.gitCommonDirectory);
			if (health.status === "unavailable") return "environment_blocked" as const;
			if (health.pendingSinceMs !== null) return "stalled" as const;
		}
		return current;
	} catch {
		return "integrity" as const;
	}
}

// 与发车后的停滞计时分开。记录尚未覆盖的提交，防止分支开发时间和验证耗时提前触发超时。
export async function pendingBatchSince(
	scope: Scope,
	commits: string[],
	now: number,
	baseline: string | null,
	record: boolean,
) {
	// 仅让实际待验集合与停摆时已观察到的提交交集继承等待。不能用本地 tip 代替公开主线，
	// 也不能因同一时间上游另有工作就提前消费整轮的调度间隔。
	const controller =
		scope.baseRef === "main" && !scope.stateRootDirectory ? readControllerHealth(scope.gitCommonDirectory) : null;
	const first = controller?.firstObservedLocalTip;
	const sinceOutage = controller?.pendingSinceMs;
	const seen =
		baseline &&
		first &&
		first !== baseline &&
		sinceOutage &&
		commits.length &&
		tryRunGit(scope.gitCommonDirectory, ["--no-replace-objects", "merge-base", "--is-ancestor", baseline, first]) !==
			null
			? new Set(
					tryRunGit(scope.gitCommonDirectory, [
						"--no-replace-objects",
						"rev-list",
						`${baseline}..${first}`,
					])?.split("\n"),
				)
			: null;
	const observe = async () => {
		const state = await readState(scope);
		const previous = state.batch;
		const observed = Object.fromEntries(
			commits.map((sha) => [
				sha,
				Math.min(previous?.observed[sha] ?? now, seen?.has(sha) ? (sinceOutage ?? now) : now, now),
			]),
		);
		// 水位不动时整批共用时钟，包括仅合并解冲突的变化。水位推进时只继承未覆盖提交的等待。
		const since = Object.values(observed).reduce(
			(earliest, at) => Math.min(earliest, at),
			baseline && previous?.baseline === baseline ? Math.min(previous.since, now) : now,
		);
		if (record && (baseline || previous?.baseline) && (!previous || previous.checked <= now)) {
			state.batch = { baseline, checked: now, since, observed };
			await writeJsonAtomically(`${pathFor(scope)}.json`, state);
		}
		return since;
	};
	// 查询时由外层 supervision 报告损坏，仍展示其余诊断。实际触发不能覆盖损坏现场。
	return record ? withTrainStateLock(scope, observe) : observe().catch(() => now);
}

export async function readDispatchHistory(scope: Scope) {
	const state = await readState(scope);
	return {
		lastOrdinaryStart: state.lastOrdinaryStart,
		lastFix: state.lastFix,
		inFlight: state.active.some((run) => !run.retired && !expired(run, Date.now())),
	};
}

// 放在执行槽中暂存。只有列车给出真实结论才消费发车间隔或修复机会。
export async function recordDispatchStart(
	scope: Scope,
	runId: string,
	at: number,
	interval: number,
	snapshot: string,
	fix?: string,
) {
	return withTrainStateLock(scope, async () => {
		const state = await readState(scope);
		const flight = state.active.find((item) => item.runId === runId && !item.retired);
		if (
			!flight ||
			flight.dispatch ||
			state.active.some((run) => run.runId !== runId && !run.retired && !expired(run, Date.now()))
		)
			return false;
		if (
			fix
				? state.lastFix === fix
				: state.lastOrdinaryStart !== undefined && at < state.lastOrdinaryStart + interval * minute
		)
			return false;
		flight.dispatch = { at, fix, snapshot };
		await writeJsonAtomically(`${pathFor(scope)}.json`, state);
		return true;
	});
}

function commitDispatch(state: State, run: z.infer<typeof flight>) {
	if (!run.dispatch || run.retired) return;
	if (run.dispatch.fix) state.lastFix = run.dispatch.fix;
	else state.lastOrdinaryStart = Math.max(state.lastOrdinaryStart ?? 0, run.dispatch.at);
	delete run.dispatch;
}

// 进程在写槽位后、记结论前退出时按同一 runId 对账，不让中断占用下一次资格。
async function finishDispatch(scope: Scope, state: State, run: z.infer<typeof flight>) {
	if (!run.dispatch || run.retired || state.latestRunId !== run.runId) return;
	if ((await readPlatformMainlineTrainWatermark(scope))?.latestRunId === run.runId) commitDispatch(state, run);
	else interrupt(state, "interrupted", run.target, run.dispatch.snapshot, Date.now());
}

export async function readTrainSupervision(scope: Scope) {
	const state = await readState(scope);
	return { inFlight: state.active, issue: state.issue, outage: outage(state, Date.now()) };
}
export async function trainRetry(scope: Scope, snapshot: string) {
	const state = await readState(scope);
	return state.issue?.snapshot === snapshot && state.issue.kind !== "persistent_failure" ? state.issue : null;
}

/** 只在登记、发布和更新运行状态时持有。耗时测试、Git 网络及归因不占此锁。 */
export async function withTrainStateLock<T>(scope: Scope, fn: () => Promise<T>): Promise<T> {
	for (let i = 0; i < 200; i++) {
		const lock = await acquireSqliteKernelLock(`${pathFor(scope)}.sqlite`);
		if (!lock.acquired) {
			await sleep(25);
			continue;
		}
		try {
			return await fn();
		} finally {
			await lock.release();
		}
	}
	throw new Error("列车状态更新超时");
}

async function save(scope: Scope, state: State, pending = false) {
	const now = Date.now();
	await writeJsonAtomically(`${pathFor(scope)}.json`, state);
	const issue = state.issue;
	const reason = outage(state, now) ?? (issue?.kind === "persistent_failure" ? "persistent_failure" : undefined);
	await writeMainlineTestTrainWarning({
		...scope,
		targetCommit: issue?.target || [...state.active].reverse().find((r) => !r.retired)?.target || undefined,
		reason,
		pending: Boolean(pending || issue || state.active.some((r) => !r.retired)),
		inFlight: state.active.length,
		severity:
			reason === "integrity"
				? "critical"
				: reason === "persistent_failure"
					? "error"
					: reason
						? "warning"
						: undefined,
		nextRetryAtMs: issue?.next || undefined,
		observedAtMs: now,
	}).catch(() => {});
}

export function retryDelayMs(attempt: number) {
	return ([5, 15, 30][attempt - 1] ?? 60) * minute;
}

function interrupt(
	state: State,
	kind: NonNullable<State["issue"]>["kind"],
	target: string,
	snapshot: string,
	now: number,
) {
	const previous = state.issue?.snapshot === snapshot ? state.issue : null;
	const attempts = (previous?.attempts ?? 0) + 1;
	state.issue = {
		kind,
		target,
		snapshot,
		attempts,
		next: kind === "persistent_failure" ? 0 : now + retryDelayMs(attempts),
		since: previous?.since ?? now,
	};
}

// 在短锁内依据内核锁核实活性。不能用心跳过期推断进程已退出，更不能直接删除被占用的执行槽。
async function reconcileFlights(scope: Scope, state: State) {
	for (const run of [...state.active]) {
		if (run.key !== scope.platformKey && run.key !== `${scope.platformKey}-overlap`) throw new Error("未知列车槽位");
		const lease = await acquireMainlineTestTrainLock({ ...scope, platformKey: run.key, runId: "inspect" });
		if (lease.acquired) {
			await lease.release();
			await finishDispatch(scope, state, run);
			state.active = state.active.filter((item) => item !== run);
		}
	}
}

export async function inspectTrainSupervisor(scope: Scope) {
	try {
		await withTrainStateLock(scope, async () => {
			const state = await readState(scope);
			if (!state.active.length) return;
			await reconcileFlights(scope, state);
			await save(scope, state);
		});
	} catch (error) {
		if (error instanceof SyntaxError || error instanceof z.ZodError)
			await writeMainlineTestTrainWarning({
				...scope,
				pending: true,
				reason: "integrity",
				severity: "critical",
			}).catch(() => {});
		throw error;
	}
}

export async function observeTrainOutcome(
	scope: Scope,
	input: {
		target: string;
		snapshot: string;
		started: number;
		runId?: string | null;
		causes?: TrainEnvironmentCause[];
		kind: NonNullable<State["issue"]>["kind"] | "green" | "failed" | "pending" | "settled";
	},
) {
	await withTrainStateLock(scope, async () => {
		const state = await readState(scope);
		if (input.runId && state.active.some((item) => item.runId === input.runId && item.retired)) return;
		if (input.runId && state.latestRunId && input.runId !== state.latestRunId && input.started <= state.latestStart)
			return;
		if (!input.runId && input.started < state.latestStart && input.target !== state.latestTarget) return;
		if (input.runId && (input.kind === "green" || input.kind === "failed" || input.kind === "persistent_failure")) {
			const slot = await readPlatformMainlineTrainWatermark(scope);
			if (slot && slot.latestRunId !== input.runId) return;
		}
		const execution = state.active.find((item) => item.runId === input.runId);
		if (execution?.dispatch) {
			if (input.kind === "green" || input.kind === "failed") commitDispatch(state, execution);
			else if (input.kind === "interrupted" || input.kind === "integrity" || input.kind === "environment_blocked")
				delete execution.dispatch;
		}
		if (input.kind === "pending" && !state.active.length && !state.issue) {
			state.pendingSince ??= Date.now();
			state.pendingOwner = input.started;
		}

		if (input.kind === "settled" && state.pendingOwner !== input.started) return;
		if (input.kind !== "pending") {
			delete state.pendingSince;
			delete state.pendingOwner;
		}
		if (input.kind === "green" || input.kind === "failed") {
			state.issue = null;
			if (input.kind === "green") {
				await reconcileFlights(scope, state);
				for (const run of state.active)
					if (run.runId !== input.runId && run.started <= input.started && expired(run, Date.now()))
						run.retired = true;
			}
		} else if (input.kind !== "pending" && input.kind !== "settled")
			interrupt(state, input.kind, input.target, input.snapshot, Date.now());
		if (input.kind === "environment_blocked" && state.issue && input.causes?.length)
			state.issue.causes = [...new Set(input.causes)].sort();
		await save(scope, state, input.kind === "pending");
		if (input.kind === "green")
			await writeMainlineTestTrainWarning({
				...scope,
				producer: "planner",
				pending: false,
				observedAtMs: input.started,
			}).catch(() => {});
	});
}

export function canOverlap(
	active: readonly { target: string; started: number; stalled?: boolean }[],
	target: string,
	now: number,
	retry = false,
) {
	return (
		active.length < 2 &&
		active.every((run) => (run.target === target ? Boolean(retry && run.stalled) : now - run.started >= spacing))
	);
}

function canRegister(state: State, target: string, now: number, retry: boolean) {
	const active = state.active.map((run) => ({ ...run, stalled: expired(run, now) || run.retired }));
	return canOverlap(active, target, now, retry || active.some((run) => run.target === target && run.stalled));
}
export async function isRetiredTrain(scope: Scope, runId: string) {
	return (await readState(scope)).active.find((run) => run.runId === runId)?.retired === true;
}
export async function mayUseSecondCoordinator(scope: Scope, target: string, retry: boolean) {
	const state = await readState(scope);
	return (
		state.active.length === 1 &&
		!isDedicatedTrain(scope.gitCommonDirectory, scope.baseRef) &&
		canRegister(state, target, Date.now(), retry)
	);
}

type Admission =
	| { acquired: false; holder: MainlineTrainLockOwner | null }
	| {
			acquired: true;
			key: string;
			progress: (phase: Phase) => Promise<void>;
			release: () => Promise<void>;
	  };

/** 两个独立执行槽。第一槽兼容原有单飞锁，第二槽必须有已登记的同协议前车才可启用。 */
export async function registerTrain(scope: Scope, runId: string, target: string, retry: boolean): Promise<Admission> {
	return withTrainStateLock(scope, async (): Promise<Admission> => {
		const state = await readState(scope);
		const now = Date.now();
		const keys = [scope.platformKey, `${scope.platformKey}-overlap`];
		const free = new Map<string, () => Promise<void>>();
		let holder: MainlineTrainLockOwner | null = null;
		try {
			for (const key of keys) {
				const lock = await acquireMainlineTestTrainLock({ ...scope, platformKey: key, runId });
				if (lock.acquired) free.set(key, lock.release);
				else {
					holder = lock.holder;
					if (!state.active.some((run) => run.key === key && run.runId === lock.holder?.runId))
						return { acquired: false, holder };
				}
			}
			// 内核锁已释放但未结案的旧记录不能再占槽。
			for (const run of state.active) if (free.has(run.key)) await finishDispatch(scope, state, run);
			state.active = state.active.filter((run) => !free.has(run.key));
			const dedicated = isDedicatedTrain(scope.gitCommonDirectory, scope.baseRef);
			const key = keys.find((k) => free.has(k));
			if (!key || (state.active.length > 0 && dedicated) || !canRegister(state, target, now, retry)) {
				await save(scope, state);
				return { acquired: false, holder };
			}
			const unlock = free.get(key);
			if (!unlock) throw new Error("列车槽位丢失");
			// 同一目标只有已证停滞的前车可被替换。前车仍持有自己的锁，但失去发布资格。
			for (const run of state.active) if (run.target === target) run.retired = true;
			state.active.push({ runId, key, target, started: now, heartbeat: now, phase: "checkout", progress: now });
			delete state.pendingSince;
			delete state.pendingOwner;
			state.latestStart = now;
			state.latestRunId = runId;
			state.latestTarget = target;
			await save(scope, state);
			const update = async (phase?: Phase) =>
				withTrainStateLock(scope, async () => {
					const latest = await readState(scope);
					const active = latest.active.find((item) => item.runId === runId);
					if (!active) return;
					active.heartbeat = Date.now();
					if (phase) {
						active.phase = phase;
						active.progress = Date.now();
					}
					await save(scope, latest);
				});
			const timer = setInterval(() => void update().catch(() => {}), 2 * minute);
			timer.unref();
			free.delete(key);
			// 已冻结的旧部署候选可能不认识专机配置，持有备用锁，防止它按旧规则重叠发车。
			const spare = dedicated ? free.get(`${scope.platformKey}-overlap`) : undefined;
			if (spare) free.clear();
			return {
				acquired: true,
				key,
				progress: update,
				release: async () => {
					clearInterval(timer);
					try {
						await withTrainStateLock(scope, async () => {
							const latest = await readState(scope);
							const run = latest.active.find((item) => item.runId === runId);
							if (run) await finishDispatch(scope, latest, run);
							latest.active = latest.active.filter((item) => item.runId !== runId);
							await save(scope, latest);
						});
					} finally {
						try {
							await spare?.();
						} finally {
							await unlock();
						}
					}
				},
			};
		} finally {
			for (const unlock of free.values()) await unlock();
		}
	});
}
