import { randomUUID } from "node:crypto";
import { setImmediate as background, setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { type ReflectionReport, reflectionSourceSchema } from "../core/self-reflection-contract";
import { watchSessionOwnedCancellation } from "../state/session-owned-background-agent-executions";
import {
	type Arm,
	boundaryKey,
	identity,
	instructions,
	type Phase,
	sampled,
	supplementPrompt,
	unblindPrompt,
} from "./analysis";
import type { Admission, Observation, ReflectionStore, Reservation } from "./store";

// 和热分身提供方的交界。observe/capture 不允许模型调用，send 只能在登记操作意图后执行。
export interface HotBranch {
	snapshot: {
		parentId: string;
		childId: string;
		turnId: string;
		generation: number;
		config: unknown;
		waitMs: number;
		publicUpper?: number;
		readOnly?: boolean;
		// 两次派生均有可复核的模型输入证据时才允许严格配对。
		historyFingerprint?: string;
	};
	send(
		operation: string,
		text: string,
		timeoutMs: number,
	): Promise<{
		threadId: string;
		turnId: string;
		text: string;
		compacted: boolean;
		first: boolean;
		usageComplete?: boolean;
		requests: { inputTokens: number; cachedInputTokens: number; outputTokens: number }[];
		read: { coverage: number; publicUpper?: number; targetInput?: number } | null;
	}>;
	close(): Promise<void>;
}
export interface VerifiedRoute {
	profile: string;
	version: string;
	model: string;
	evidence: string;
	expiresAt: number;
	generation: number;
	limit: Reservation;
	pair: boolean;
	canContinue: boolean;
	capture(
		key: string,
		pairedKey: string | null,
		consume: (primary: HotBranch, other?: HotBranch) => Promise<void>,
	): Promise<void>;
}
export interface ReflectionRequest extends Observation {
	summary: RuntimeTaskSessionSummary;
	deadline?: number;
	inFlight: boolean;
	revalidate: (owned?: boolean) => Promise<boolean>;
	reconsider?: () => void;
	handleChildRequest?: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
}
export interface ForkProvider {
	withSource(
		request: ReflectionRequest,
		signal: AbortSignal,
		run: (route: VerifiedRoute) => Promise<void>,
	): Promise<void>;
}
const usage = z
	.array(
		z
			.object({
				inputTokens: z.int().positive(),
				cachedInputTokens: z.int().nonnegative(),
				outputTokens: z.int().nonnegative(),
			})
			.refine((u) => u.cachedInputTokens <= u.inputTokens),
	)
	.min(1);

export class Rejected extends Error {
	constructor(
		readonly reason: string,
		readonly pause = false,
	) {
		super(reason);
	}
}
// 仅原生持久登记可以证明“没有发出”。普通异常、超时和断连都不能据此退还预扣。
export class DispatchFailure extends Rejected {
	constructor(
		readonly delivery: "unregistered" | "unconfirmed" | "unknown",
		readonly turnId: string | null,
		unsubmittedReason = "not_submitted",
	) {
		super(
			delivery === "unregistered"
				? unsubmittedReason
				: delivery === "unconfirmed"
					? "interrupt_unconfirmed"
					: "native_result_unknown",
			delivery === "unconfirmed",
		);
	}
}
const jobDuration = 5 * 60_000;

// 只重试本地记账和发布。不能重放 native send，快照路径也不等待数据库写锁。
async function persist<T>(run: () => T, beforeRetry?: () => Promise<void>): Promise<T> {
	for (const wait of [25, 75, 200]) {
		try {
			return run();
		} catch (error) {
			if (
				!(
					error instanceof Error &&
					"code" in error &&
					typeof error.code === "string" &&
					/^SQLITE_BUSY(?:_|$)/u.test(error.code)
				)
			)
				throw error;
		}
		await sleep(wait);
		await beforeRetry?.();
	}
	return run();
}

export class ReflectionRunner {
	private readonly running = new Map<string, { abort: AbortController; work: Promise<void> }>();
	private stopped = false;

	constructor(
		private readonly provider: ForkProvider | undefined,
		private readonly storeFor: (workspaceId: string) => ReflectionStore,
	) {}

	cancel(workspaceId: string) {
		for (const [key, job] of this.running) if (key.startsWith(`${workspaceId}\0`)) job.abort.abort();
	}
	stop() {
		this.stopped = true;
		for (const job of this.running.values()) job.abort.abort();
	}
	async drain() {
		await Promise.allSettled([...this.running.values()].map((job) => job.work));
	}

	/** 返回只代表快照阶段已结束，不能用作派发或完成回执。 */
	async request(request: ReflectionRequest, store = this.storeFor(request.source.workspaceId)) {
		if (this.stopped) return;
		const { source, deadline } = request;
		const policy = store.policy();
		if (policy.config.mode === "off" || request.revision !== policy.revision) return;
		reflectionSourceSchema.parse(source);
		if (policy.config.mode === "observe" || !this.provider) {
			store.observe(request, policy.config.mode === "observe" ? "observe_only" : "provider_unavailable");
			return;
		}
		const key = `${source.workspaceId}\0${boundaryKey(source)}`;
		if (this.running.has(key)) {
			store.observe(request, "duplicate");
			return "retry";
		}
		if (deadline !== undefined && deadline <= Date.now()) {
			store.observe(request, "snapshot_expired");
			return;
		}
		const abort = new AbortController();
		const stop = watchSessionOwnedCancellation(source.workspaceId, source.sessionId);
		const lifetime = AbortSignal.any([stop.signal, abort.signal, AbortSignal.timeout(jobDuration)]);
		let release!: () => void;
		const ready = new Promise<void>((res) => {
			release = res;
		});
		let timedOut = false;
		let detached = false;
		const timeout =
			deadline === undefined
				? // 只交还扫表线程。历史读取、工具就绪和预算仍按原作业上限核验，不因大上下文取消。
					setTimeout(() => {
						detached = true;
						release();
					}, 2500)
				: setTimeout(() => {
						timedOut = true;
						abort.abort();
						release();
					}, deadline - Date.now());
		const unlock = () => {
			clearTimeout(timeout);
			release();
		};
		const check = async (owned = false) => {
			lifetime.throwIfAborted();
			if (!(await request.revalidate(owned))) throw new Rejected("source_changed");
			stop.check();
			lifetime.throwIfAborted();
			if (store.policy().revision !== request.revision) throw new Rejected("config_changed");
		};
		let retryWhenIdle = false;
		const execute = async () => {
			let entered = false;
			try {
				await check();
				await this.provider?.withSource(request, lifetime, async (route) => {
					entered = true;
					const event = boundaryKey(source);
					const pairEligible = route.pair && route.canContinue;
					const seed = store.samplingSeed();
					const requestedPair = pairEligible && sampled(event, "open", seed);
					const prompts = instructions(source);
					const admission: Admission = {
						source,
						triggers: request.triggers,
						revision: request.revision,
						lease: randomUUID(),
						profile: route.profile,
						evidence: route.evidence,
						harnessVersion: route.version,
						model: route.model,
						standard: prompts.standard,
						pairEligible,
						pair: requestedPair,
						supplement: policy.config.allowSupplement && route.canContinue && sampled(event, "supplement", seed),
					};
					lifetime.throwIfAborted();
					const job = store.claim(admission, route.limit, Date.now() + jobDuration);
					if (job === "busy") {
						retryWhenIdle = true;
						return;
					}
					if (!job) return;
					const { pair } = job;
					let reason: string | null = null,
						pause = false;
					try {
						const key = (arm: Arm) => identity(event, job.lease, arm);
						await route.capture(key("standard"), pair ? key("open") : null, async (main, extra) => {
							lifetime.throwIfAborted();
							if (deadline !== undefined && Date.now() >= deadline) throw new Rejected("snapshot_expired");
							for (const { snapshot } of extra ? [main, extra] : [main]) {
								if (
									snapshot.parentId !== source.nativeSessionId ||
									!snapshot.childId ||
									snapshot.childId === snapshot.parentId ||
									snapshot.turnId !== source.turnId ||
									snapshot.generation !== route.generation ||
									snapshot.readOnly
								)
									throw new Rejected("fork_mismatch", true);
							}
							if (extra && !pair) throw new Rejected("unexpected_fork", true);
							const a = main.snapshot,
								b = extra?.snapshot;
							if (b && a.childId === b.childId) throw new Rejected("fork_alias", true);
							const comparable =
								!!b &&
								!!a.historyFingerprint &&
								a.historyFingerprint === b.historyFingerprint &&
								identity(a.config) === identity(b.config);
							if (pair && !comparable) reason = "pair_unavailable";
							unlock();
							// 先释放 hook 调用者，之后才允许模型提交。
							await background();
							const continuationExpiry = new Map<HotBranch, number>();
							const send = async (branch: HotBranch, arm: Arm, phase: Phase, text: string) => {
								const validate = async () => {
									await check(phase !== "first" || deadline !== undefined);
									const expires = continuationExpiry.get(branch) ?? route.expiresAt;
									if (!Number.isSafeInteger(expires) || Date.now() >= expires)
										throw new Rejected("cache_expired");
								};
								await validate();
								const op = { arm, phase };
								if (!(await persist(() => store.reserve(job, op, branch.snapshot.childId), validate)))
									throw new Rejected("budget_or_path_unavailable");
								const reply = await branch.send(phase, text, 120_000).catch(async (error: unknown) => {
									if (error instanceof DispatchFailure)
										await persist(() =>
											store.recordFailure(job, op, branch.snapshot.childId, error.delivery, error.turnId),
										);
									throw error;
								});
								if (
									reply.threadId !== branch.snapshot.childId ||
									!reply.turnId ||
									reply.first !== (phase === "first")
								)
									throw new Rejected("reply_mismatch", true);
								const parsed = usage.safeParse(reply.requests);
								const warnings: ReflectionReport["warnings"] = [];
								if (!parsed.success || reply.usageComplete === false) warnings.push("missing_usage");
								else {
									const actual = parsed.data.reduce((n, u) => n + u.inputTokens - u.cachedInputTokens, 0);
									await persist(() =>
										store.measure(
											job,
											op,
											{ requests: parsed.data.length, coldTokens: actual },
											{
												turnId: reply.turnId,
												usage: parsed.data,
												coverage: reply.read?.coverage,
												// 工具目录就绪后可能上调上界。临时分身清理前留下复算首读所需的证据。
												capturePublicUpper: reply.first ? branch.snapshot.publicUpper : undefined,
												publicUpper: reply.read?.publicUpper,
												targetInput: reply.read?.targetInput,
												generation: branch.snapshot.generation,
												proof: branch.snapshot.historyFingerprint,
												waitMs: branch.snapshot.waitMs,
											},
										),
									);
									if (parsed.data.length > route.limit.requests || actual > route.limit.coldTokens)
										warnings.push("limit_exceeded");
								}
								if (reply.compacted) warnings.push("child_compacted");
								if (
									phase === "first" &&
									(!reply.read || !Number.isFinite(reply.read.coverage) || reply.read.coverage < 0.9)
								)
									warnings.push("unverified_cache");
								// 归属无误的非空原文先冻结。未达实验门槛只阻止后续操作，不抹除已付费的结果。
								if (reply.text.trim()) {
									await check(true);
									await persist(
										() => store.freeze(job, op, reply.text, warnings),
										() => check(true),
									);
								}
								if (warnings[0]) throw new Rejected(warnings[0], true);
								if (!reply.text.trim() && phase !== "supplement") throw new Rejected("empty_response");
								// 续轮只复用该子会话刚收到的自然响应，不改变父会话的计时锚点。
								continuationExpiry.set(branch, Date.now() + 60_000);
							};

							const participants: [Arm, HotBranch][] = [["standard", main]];
							if (comparable && extra) participants.push(["open", extra]);
							const both = async (phase: "first" | "supplement") => {
								const results = await Promise.allSettled(
									participants.map(([arm, branch]) =>
										send(branch, arm, phase, phase === "first" ? prompts[arm] : supplementPrompt),
									),
								);
								// 两组先分别冻结。任一首报或补证不完整，保留有效报告，但禁止解盲。
								const failures = results.filter((r) => r.status === "rejected");
								const failure =
									failures.find((f) => f.reason instanceof Rejected && f.reason.pause) ?? failures[0];
								if (failure) throw failure.reason;
							};
							await both("first");
							if (job.supplement) await both("supplement");
							if (comparable && extra) {
								await send(extra, "open", "unblind", unblindPrompt(job.standard));
							}
						});
					} catch (e) {
						pause = e instanceof Rejected && e.pause;
						reason =
							timedOut && !pause
								? "snapshot_expired"
								: e instanceof Rejected
									? e.reason
									: lifetime.aborted
										? "cancelled"
										: "native_result_unknown";
						if (reason === "parent_not_ready") retryWhenIdle = true;
					} finally {
						unlock();
						const pending = await persist(() => store.finish(job, reason, pause));
						if (pending && reason === "parent_not_ready" && !lifetime.aborted) request.reconsider?.();
					}
				});
				if (!entered) store.observe(request, timedOut ? "snapshot_expired" : "unverified_configuration");
			} catch (e) {
				if (
					!entered &&
					e instanceof Rejected &&
					(e.reason === "parent_not_ready" || e.reason === "native_observation_timeout")
				)
					retryWhenIdle = true;
				if (!entered)
					store.observe(
						request,
						timedOut ? "snapshot_expired" : e instanceof Rejected ? e.reason : "source_unavailable",
					);
			} finally {
				unlock();
				stop.dispose();
				this.running.delete(key);
				if (detached && retryWhenIdle && !lifetime.aborted) request.reconsider?.();
			}
		};
		const work = Promise.resolve()
			.then(execute)
			.catch(() => {
				/* 私库异常不能向主会话传播或重发未知请求。 */
			});
		this.running.set(key, { abort, work });
		await ready;
		return retryWhenIdle ? "retry" : undefined;
	}
}
