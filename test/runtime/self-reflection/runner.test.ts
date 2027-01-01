import { existsSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { digest, groupDisclosure, instructions, instructionVersion } from "../../../src/self-reflection/analysis";
import { ReflectionRunner, Rejected } from "../../../src/self-reflection/runner";
import { createReflectionSignalReader, ReflectionStore } from "../../../src/self-reflection/store";
import {
	hasSessionOwnedBackgroundAgentExecutionRequiringRetention,
	requestSessionOwnedBackgroundAgentExecutionCancellation,
} from "../../../src/state/session-owned-background-agent-executions";
import { createTempDir } from "../../utilities/temp-dir";
import { pilot, prepareWorkspace, provider, request, scope } from "./fixture";

let dir: ReturnType<typeof createTempDir>, store: ReflectionStore;
beforeEach(() => {
	dir = createTempDir("reflection-");
	vi.stubEnv("HOME", dir.path);
	prepareWorkspace();
	store = new ReflectionStore(scope);
});
afterEach(() => {
	vi.unstubAllEnvs();
	dir.cleanup();
});

describe("热反思实验和冻结", () => {
	it("只提示报告中明确的组别自述，不把实验建议视作自述", () => {
		for (const text of ["我在开放组", "我被分到对照组", "本报告来自标准组", "I am in the open group"])
			expect(groupDisclosure(text)).toBe("possible");
		for (const text of ["把旧版本作为对照组", "建议保留标准组", "Compare with the control group"])
			expect(groupDisclosure(text)).toBe("unknown");
	});

	it("解盲附录冻结后立刻切换配置，两组都能读到同一次完成结果", async () => {
		store.configure(0, pilot);
		const freeze = store.freeze.bind(store);
		vi.spyOn(store, "freeze").mockImplementation((...args) => {
			freeze(...args);
			if (args[1].phase === "unblind") store.configure(1, { ...pilot, mode: "off" });
		});
		const runner = new ReflectionRunner(provider().driver, () => store);
		await runner.request(request(store, true));
		await runner.drain();
		const reader = createReflectionSignalReader(scope, async () => true);
		expect(store.status()).toMatchObject({ completePairs: 1, reports: 2, config: { mode: "off" } });
		for (const { reportId } of reader.read({}).items) {
			const result = await reader.reviewed(reportId);
			expect(result?.experiment.pairCompleted).toBe(true);
			expect(result?.appendices.some((item) => item.phase === "unblind")).toBe(result?.experiment.arm === "open");
		}
	});

	it("解盲附录有异常时保留原文但不计入成功配对", async () => {
		store.configure(0, pilot);
		const fork = provider({
			reply: async (op, _text, _i, result) => (op === "unblind" ? { ...result, compacted: true } : result),
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store, true));
		await runner.drain();
		const reader = createReflectionSignalReader(scope, async () => true);
		const results = await Promise.all(reader.read({}).items.map((item) => reader.reviewed(item.reportId)));
		expect(results.find((r) => r?.experiment.arm === "open")).toMatchObject({
			experiment: { pairCompleted: false },
			appendices: [{ phase: "unblind", report: { warnings: ["child_compacted"] } }],
		});
		expect(store.status().completePairs).toBe(0);
	});
	it("只够标准首报时不建第二个分身，也不为无法完成的解盲预扣", async () => {
		store.configure(0, { ...pilot, maxCalls: 2, allowSupplement: false });
		const fork = provider(),
			runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store, true));
		await runner.drain();
		expect(fork.opened()).toBe(1);
		expect(fork.calls).toHaveLength(1);
		expect(store.status()).toMatchObject({ chargedCalls: 1, reports: 1, eligiblePairs: 0 });
	});
	it("预算连一次首报都不够时不捕获，三组操作未开始前关停只释放未派发预留", async () => {
		store.configure(0, { ...pilot, maxColdInputTokens: 100 });
		const fork = provider(),
			runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store));
		await runner.drain();
		expect(fork.opened()).toBe(0);
		expect(store.status().recent[0]).toMatchObject({ minimumCalls: 1, minimumColdInputTokens: 10000 });
		store.configure(1, pilot);
		const cancel = provider({
			capture: async (_branch, i) => {
				if (!i) {
					expect(store.status().chargedCalls).toBe(3);
					store.configure(2, { ...pilot, mode: "off" });
					active.cancel(scope);
				}
			},
		});
		const active = new ReflectionRunner(cancel.driver, () => store);
		await active.request(request(store, true));
		await active.drain();
		expect(cancel.calls).toHaveLength(0);
		expect(store.status().chargedCalls).toBe(0);
	});
	it("关闭不建库，观察不创建分身，试点必须有预算，配置写入有代际", async () => {
		const fork = provider(),
			runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store));
		expect(store.read({}).items).toEqual([]);
		expect(store.status().config.mode).toBe("off");
		const root = join(dir.path, ".cline", "kanban", "self-reflection");
		expect(existsSync(root)).toBe(false);
		expect(() => store.configure(0, { ...pilot, maxCalls: 0 })).toThrow();
		store.configure(0, { ...pilot, mode: "observe" });
		expect(() => store.configure(0, pilot)).toThrow(/更新/);
		await runner.request(request(store));
		expect(store.status()).toMatchObject({ observations: 1, chargedCalls: 0, recent: [{ reason: "observe_only" }] });
		expect(fork.opened()).toBe(0);
		expect(statSync(join(root, readdirSync(root).find((f) => f.endsWith(".sqlite")) ?? "")).mode & 0o777).toBe(0o600);
	});

	it("旧目录被移走且同名项目重新登记，旧试点、报告和在途读取器不跨代", async () => {
		store.configure(0, pilot);
		const fork = provider();
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store));
		await runner.drain();
		const reader = createReflectionSignalReader(scope, async () => true);
		expect(reader.read({}).items).toHaveLength(1);
		const workspace = prepareWorkspace();
		renameSync(workspace, join(dir.path, "old-workspace"));
		expect(() => reader.read({})).toThrow();
		expect(new ReflectionStore(scope).status().config.mode).toBe("off");
		prepareWorkspace();
		const fresh = new ReflectionStore(scope);
		expect(fresh.status()).toMatchObject({ config: { mode: "off" }, chargedCalls: 0, reports: 0 });
		expect(fresh.read({}).items).toEqual([]);
		expect(() => store.status()).toThrow();
		expect(() => store.configure(1, pilot)).toThrow();
	});
	it("按原文冻结两组，补证完结后最后解盲，首报游标不泄露组别且跨项目拒绝", async () => {
		store.configure(0, { ...pilot, allowSupplement: true });
		const input = request(store, true, true);
		const fork = provider({
			reply: async (op, _text, _branch, result) => {
				if (op === "unblind") {
					const frozen = store.read({}).items;
					expect(frozen).toHaveLength(2);
					expect(await store.reviewed(frozen[0].reportId, async () => true)).toBeNull();
				}
				return result;
			},
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(input);
		await runner.drain();
		expect(fork.calls.map((c) => c.op)).toEqual(["first", "first", "supplement", "supplement", "unblind"]);
		const prompt = instructions(input.source);
		expect(fork.calls[1].text).toBe(prompt.open);
		expect(prompt.open).not.toContain("维度");
		expect(fork.calls.at(-1)).toMatchObject({ text: expect.stringContaining(fork.calls[0].text), branch: 1 });
		const page = store.read({ limit: 1 });
		const next = store.read({ after: page.cursor ?? "", limit: 1 });
		expect(page.more).toBe(true);
		expect(next.more).toBe(false);
		expect(next.items[0].sourceId).toBe(page.items[0].sourceId);
		for (const r of [page.items[0], next.items[0]]) {
			expect(r.text).toBe("  没有新发现。\n");
			expect(r.sha256).toBe(digest(r.text));
			expect(r.source.influences).toEqual(["prior_instructions", "unknown"]);
			expect(JSON.stringify(r)).not.toMatch(
				/unblind|appendix|\barm\b|supplement|standard|instructionVersion|sampled|childId/u,
			);
		}
		const locked = new Set<string>();
		const consumer = createReflectionSignalReader(scope, async (id) => locked.has(id));
		const blind = consumer.read({});
		expect(blind.items).toHaveLength(2);
		for (const item of blind.items) expect(Object.keys(item).sort()).toEqual(["reportId", "sha256", "text"]);
		locked.add(page.items[0].reportId);
		expect(await consumer.reviewed(page.items[0].reportId)).toBeNull();
		locked.add(next.items[0].reportId);
		const results = await Promise.all(blind.items.map((r) => consumer.reviewed(r.reportId)));
		expect(results.map((r) => r?.appendices.length).sort()).toEqual([1, 2]);
		expect(results.map((r) => r?.experiment.arm).sort()).toEqual(["open", "standard"]);
		for (const r of results) {
			expect(r?.experiment).toMatchObject({ instructionVersion, pairSampled: true, pairCompleted: true });
			expect(r?.appendices.some((item) => item.phase === "unblind")).toBe(r?.experiment.arm === "open");
		}
		expect(new ReflectionStore(scope).read({})).toEqual(store.read({}));
		expect(() => new ReflectionStore("other").read({ after: page.cursor ?? "" })).toThrow();
		expect(store.status()).toMatchObject({
			chargedCalls: 5,
			chargedColdInputTokens: 1000,
			measuredColdInputTokens: 1000,
			eligiblePairs: 1,
			sampledPairs: 1,
			measuredPairs: 1,
			frozenPairs: 1,
			completePairs: 1,
		});
		expect(fork.closed.sort()).toEqual([0, 1]);
	});

	it("不支持配对时仍有标准反思，触发合并，重启不重扣", async () => {
		store.configure(0, pilot);
		const input = request(store, true);
		const fork = provider({ override: { pair: false } });
		const first = new ReflectionRunner(fork.driver, () => store);
		await Promise.all([first.request(input), first.request(input)]);
		await first.drain();
		const second = new ReflectionRunner(fork.driver, (id) => new ReflectionStore(id));
		await second.request({ ...input, triggers: ["pre_compact"] });
		await second.drain();
		expect(fork.calls).toHaveLength(1);
		expect(store.status()).toMatchObject({
			chargedCalls: 1,
			eligiblePairs: 0,
			recent: [{ triggers: ["before_cold", "pre_compact"] }],
		});
	});

	it("按各自首报提示可能自述组别，解盲失败也要等双方按原文封存", async () => {
		store.configure(0, pilot);
		const fork = provider({
			reply: async (op, _prompt, index, result) => {
				if (op === "unblind") throw new Rejected("cache_expired");
				return {
					...result,
					text: index === 1 ? "我属于开放组，以下为独立观察。" : "建议记录开放组与标准组的差异。",
				};
			},
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store, true));
		await runner.drain();
		const locks = new Map<string, string>();
		const consumer = createReflectionSignalReader(scope, async (id, sha) => locks.get(id) === sha);
		const { items } = consumer.read({});
		expect(items).toHaveLength(2);
		const open = items.find((r) => r.text.startsWith("我属于"));
		const standard = items.find((r) => r.text.startsWith("建议"));
		if (!open || !standard) throw Error("缺少两组独立首报");
		locks.set(open.reportId, open.sha256);
		locks.set(standard.reportId, open.sha256);
		expect(await consumer.reviewed(open.reportId)).toBeNull();
		expect(await consumer.reviewed(standard.reportId)).toBeNull();
		const invalid = createReflectionSignalReader(scope, async () => JSON.parse('"false"'));
		expect(await invalid.reviewed(open.reportId)).toBeNull();
		const unavailable = createReflectionSignalReader(scope, async () => {
			throw new Error("封存记录不可用");
		});
		await expect(unavailable.reviewed(open.reportId)).rejects.toThrow("封存记录不可用");
		locks.set(standard.reportId, standard.sha256);
		const result = await consumer.reviewed(open.reportId);
		expect(result).toMatchObject({
			original: open,
			experiment: {
				arm: "open",
				instructionVersion,
				pairSampled: true,
				pairCompleted: false,
				groupDisclosure: "possible",
			},
			appendices: [],
		});
		expect((await consumer.reviewed(standard.reportId))?.experiment).toMatchObject({
			arm: "standard",
			groupDisclosure: "unknown",
			pairCompleted: false,
		});
		expect(await consumer.reviewed(open.reportId)).toEqual(result);
		expect(consumer.read({}).items).toEqual(items);
		expect(JSON.stringify(store.read({}))).not.toMatch(
			/groupDisclosure|pairSampled|pairCompleted|instructionVersion/u,
		);
	});

	it("首轮在私人计量回执中保留两次上界及目标输入，首评和管理读面均不携带", async () => {
		store.configure(0, pilot);
		const measure = vi.spyOn(store, "measure");
		const fork = provider({
			capture: async (b) => {
				b.snapshot.publicUpper = 500;
			},
			reply: async (_op, _prompt, _index, result) => ({
				...result,
				read: { coverage: 0.975, publicUpper: 2000, targetInput: 10000 },
			}),
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store));
		await runner.drain();
		expect(measure.mock.calls[0][3]).toMatchObject({
			capturePublicUpper: 500,
			publicUpper: 2000,
			targetInput: 10000,
			coverage: 0.975,
		});
		const reader = createReflectionSignalReader(scope, async () => true);
		const blind = reader.read({});
		const reviewed = await reader.reviewed(blind.items[0].reportId);
		expect(reviewed?.experiment).toMatchObject({ arm: "standard", pairSampled: false, pairCompleted: false });
		expect(JSON.stringify([blind, reviewed, store.read({}), store.status()])).not.toMatch(
			/publicUpper|targetInput|capturePublicUpper/u,
		);
	});

	it("异源快照不可比较，开放组不启动", async () => {
		store.configure(0, pilot);
		const fork = provider({
			capture: async (b, i) => {
				b.snapshot.historyFingerprint = String(i);
			},
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store, true));
		await runner.drain();
		expect(fork.calls.map((c) => c.branch)).toEqual([0]);
		expect(store.status()).toMatchObject({ reports: 1, completePairs: 0, recent: [{ reason: "pair_unavailable" }] });
	});

	it("SQLite 短时间繁忙时仅重试入账与冻结，同一模型请求不重发", async () => {
		store.configure(0, pilot);
		const lock = () => {
			throw Object.assign(new Error("busy"), { code: "SQLITE_BUSY" });
		};
		const reserve = vi.spyOn(store, "reserve").mockImplementationOnce(() => {
			throw Object.assign(new Error("retry"), { code: "SQLITE_BUSY_SNAPSHOT" });
		});
		const measure = vi.spyOn(store, "measure").mockImplementationOnce(lock);
		const freeze = vi.spyOn(store, "freeze").mockImplementationOnce(lock);
		const fork = provider();
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store));
		await runner.drain();
		expect(reserve).toHaveBeenCalledTimes(2);
		expect(measure).toHaveBeenCalledTimes(2);
		expect(freeze).toHaveBeenCalledTimes(2);
		expect(fork.calls).toHaveLength(1);
		expect(store.status()).toMatchObject({ reports: 1, chargedCalls: 1, chargedColdInputTokens: 200 });
	});
	it("快照尚未建立时失败可回到观察，不把已经交给分身的请求当作可重试", async () => {
		store.configure(0, pilot);
		const input = request(store);
		const first = provider({
			override: {
				capture: async () => {
					throw new Error("capture");
				},
			},
		});
		const runner = new ReflectionRunner(first.driver, () => store);
		await runner.request(input);
		await runner.drain();
		expect(store.status()).toMatchObject({
			chargedCalls: 0,
			recent: [{ status: "observed", reason: "capture_unavailable" }],
		});
		const retry = provider();
		const next = new ReflectionRunner(retry.driver, () => store);
		await next.request(input);
		await next.drain();
		expect(store.status()).toMatchObject({ reports: 1, chargedCalls: 1 });
	});
	it("缓存未达标只暂停对应配置，不能用旧回执恢复", async () => {
		store.configure(0, pilot);
		const fork = provider({ reply: async (_op, _prompt, _branch, result) => ({ ...result, read: { coverage: 0 } }) });
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store));
		await runner.drain();
		const [entry] = store.status().paused;
		expect(entry).toMatchObject({ profile: digest("synthetic"), reason: "unverified_cache" });
		const next = request(store, true);
		await runner.request(next);
		await runner.drain();
		expect(fork.calls).toHaveLength(1);
		expect(store.resumeProfile(entry.profile, entry.at - 1)).toBe(false);
		expect(store.resumeProfile(entry.profile, entry.at)).toBe(true);
		expect(store.status().paused).toEqual([]);
	});
	it("并发和重启共享上限，结果未知的已派发请求也不可重发", async () => {
		store.configure(0, { ...pilot, maxCalls: 1, maxColdInputTokens: 10_000 });
		const fork = provider({
			reply: async () => {
				throw Error("断连");
			},
		});
		const input = request(store);
		const other = { ...input, source: { ...input.source, taskId: "second" } };
		const runners = [0, 1].map(() => new ReflectionRunner(fork.driver, (id) => new ReflectionStore(id)));
		await Promise.all([runners[0].request(input), runners[1].request(other)]);
		await Promise.all(runners.map((r) => r.drain()));
		await runners[0].request(input);
		await runners[0].drain();
		expect(fork.calls.length).toBe(1);
		expect(store.status()).toMatchObject({ chargedCalls: 1, chargedColdInputTokens: 10000, reports: 0 });
	});

	it("Stop 代次变更阻断发布，在途分身不参与主会话保留", async () => {
		store.configure(0, pilot);
		let resolve!: () => void;
		const blocked = new Promise<void>((r) => {
			resolve = r;
		});
		let started!: () => void;
		const active = new Promise<void>((r) => {
			started = r;
		});
		const fork = provider({
			reply: async (_op, _prompt, _index, result) => {
				started();
				await blocked;
				return result;
			},
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		const input = request(store);
		await runner.request(input);
		await active;
		const owner = { workspaceId: scope, taskId: input.source.sessionId };
		expect(await hasSessionOwnedBackgroundAgentExecutionRequiringRetention(owner)).toBe(false);
		const ack = await requestSessionOwnedBackgroundAgentExecutionCancellation(owner);
		await ack.processCancellationConfirmationCompleted;
		resolve();
		await runner.drain();
		expect(store.status()).toMatchObject({ reports: 0, chargedCalls: 1 });
		expect(fork.closed).toEqual([0]);
	});

	it("重启后只读查询也能识别过期租约，释放未派发预留并允许封存后的来源读取", async () => {
		store.configure(0, pilot);
		vi.spyOn(store, "finish").mockImplementationOnce(() => false);
		const fork = provider({
			reply: async (_op, _text, i, r) => {
				if (i === 1) throw Error("interrupted");
				return r;
			},
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store, true));
		await runner.drain();
		const id = store.read({}).items[0].reportId;
		expect(store.status()).toMatchObject({ chargedCalls: 3, recent: [{ status: "active" }] });
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 310000);
		try {
			const next = new ReflectionStore(scope);
			expect(next.status()).toMatchObject({
				chargedCalls: 2,
				recent: [{ status: "unknown", reason: "lease_expired" }],
			});
			expect(await next.reviewed(id, async () => true)).toMatchObject({ original: { reportId: id } });
		} finally {
			clock.mockRestore();
		}
	});
	it("同一交回候选出现在多个查看回合只留一次观察", () => {
		store.configure(0, { ...pilot, mode: "observe" });
		const event = request(store);
		for (const turnId of ["a", "b", "c"]) {
			store.observe(
				{
					...event,
					source: {
						...event.source,
						turnId,
						handback: { base: "main", candidate: "a".repeat(40), operationId: "synced" },
					},
				},
				"observe_only",
			);
		}
		expect(store.status().observations).toBe(1);
	});
	it("工具续轮超额仍冻结可归属报告，标明异常后停止补证和解盲", async () => {
		store.configure(0, { ...pilot, allowSupplement: true });
		const fork = provider({
			reply: async (_op, _text, _i, r) => ({ ...r, requests: [...r.requests, ...r.requests] }),
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store, false, true));
		await runner.drain();
		expect(store.read({}).items).toMatchObject([{ warnings: ["limit_exceeded"], text: "  没有新发现。\n" }]);
		expect(store.status()).toMatchObject({ reports: 1, chargedCalls: 2, paused: [{ reason: "limit_exceeded" }] });
		expect(fork.calls).toHaveLength(1);
	});
	it("空补证允许结束，不修改首报或制造附录", async () => {
		store.configure(0, { ...pilot, allowSupplement: true });
		const fork = provider({ reply: async (op, _text, _i, r) => ({ ...r, text: op === "supplement" ? "" : r.text }) });
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request(request(store, false, true));
		await runner.drain();
		expect(fork.calls.map((c) => c.op)).toEqual(["first", "supplement"]);
		expect(store.status().recent[0].status).toBe("complete");
		expect((await store.reviewed(store.read({}).items[0].reportId, async () => true))?.appendices).toEqual([]);
	});
	it("超时仍放行压缩，迟到的清理失败保留独立暂停信号", async () => {
		store.configure(0, pilot);
		let release!: () => void;
		const wait = new Promise<void>((done) => {
			release = done;
		});
		const fork = provider({
			override: {
				capture: async () => {
					await wait;
					throw new Rejected("cleanup_unconfirmed", true);
				},
			},
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request({ ...request(store), deadline: Date.now() + 150 });
		release();
		await runner.drain();
		expect(store.status()).toMatchObject({ chargedCalls: 0, paused: [{ reason: "cleanup_unconfirmed" }] });
	});
	it("快照超时立即放行，迟到的分身只关闭，无模型请求", async () => {
		store.configure(0, pilot);
		let done!: () => void;
		const blocked = new Promise<void>((r) => {
			done = r;
		});
		const fork = provider({
			capture: async () => {
				await blocked;
			},
		});
		const runner = new ReflectionRunner(fork.driver, () => store);
		await runner.request({ ...request(store), deadline: Date.now() + 100 });
		done();
		await runner.drain();
		expect(fork.calls).toHaveLength(0);
		expect(fork.closed).toEqual([0]);
	});

	it.each(["compacted", "unmetered", "partial", "cold", "empty"] as const)(
		"异常回复 %s 不可冒充零发现或完成配对",
		async (kind) => {
			store.configure(0, pilot);
			const fork = provider({
				reply: async (_op, _prompt, i, r) => {
					if (i === 1) {
						if (kind === "compacted") r.compacted = true;
						if (kind === "unmetered") r.requests = [];
						if (kind === "partial") r.usageComplete = false;
						if (kind === "cold") r.read = { coverage: 0.4 };
						if (kind === "empty") r.text = " ";
					}
					return r;
				},
			});
			const runner = new ReflectionRunner(fork.driver, () => store);
			await runner.request(request(store, true));
			await runner.drain();
			expect(store.status()).toMatchObject({ reports: kind === "empty" ? 1 : 2, completePairs: 0 });
			if (kind !== "empty") expect(store.read({}).items.some((r) => r.warnings.length > 0)).toBe(true);
			expect(fork.calls).toHaveLength(2);
		},
	);
});
