import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as ownedLaunch from "../../../src/codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import * as control from "../../../src/codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { projectLegacyState } from "../../../src/core/session-activity";
import {
	CodexForkTurns,
	forwardHotForkExcerpt,
	type HotFork,
	type HotForkHost,
	openHotFork,
	openHotForkPair,
	ParentNotReadyError,
	type ParentObservation,
	queryHotFork,
	readHotForkResult,
	readHotForkStatus,
} from "../../../src/hot-fork";
import { assessCalibration, measureFirstRead, type RequestUsage } from "../../../src/hot-fork/cache";
import {
	builtInCodex,
	managedApplications,
	managedCodex,
	measuredCodex,
	requireMeasuredParent,
	taskCodex,
} from "../../../src/hot-fork/capability";
import { capturePairForMeasurement } from "../../../src/hot-fork/session";
import {
	readBoundSource,
	recoverDisconnectedChild,
	verifyCompletedTurn,
	withCodexTaskHotFork,
	withCodexTaskHotForkPair,
} from "../../../src/hot-fork/task-host";
import * as toolProfile from "../../../src/hot-fork/tool-profile";

const directories: string[] = [];
afterEach(async () => {
	for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});
const usage = (cachedInputTokens = 46300, inputTokens = 46400) => ({ inputTokens, cachedInputTokens, outputTokens: 5 });
type Row = {
	childTool?: boolean;
	extraIngests?: number;
	evidence?: string;
	role?: string;
	requests: RequestUsage[];
	thread: string;
	recalled?: boolean;
	child: string;
	childIds: string[];
	parent: string;
	toolCalls?: number;
	continued?: boolean;
	input: number;
	cached: number;
	output: number;
	compacted: boolean;
};
function rows(file: string) {
	return readFileSync(join("docs/measurement-evidence", file), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Row);
}
describe("原生首请求逐条校准", () => {
	it.each(["", "-builtin", "-readonly"])("复算 Codex %s 订阅数据", (suffix) => {
		const trace = rows(`hot-fork-codex-0.172.0${suffix}.jsonl`);
		const group = trace.filter((x) => x.role === "first");
		expect(new Set(group.map((x) => x.thread)).size).toBe(3);
		expect(new Set(trace.filter((x) => x.role === "seed").map((x) => x.thread)).size).toBe(3);
		for (const child of group) {
			const record = trace.find((x) => x.child === child.thread);
			expect(record?.recalled).toBe(true);
			const get = (role: string, thread?: string) => {
				const samples = trace.filter((x) => x.role === role && (!thread || x.thread === thread));
				expect(samples).toHaveLength(1);
				expect(samples[0].compacted).toBe(false);
				expect(samples[0].requests).toHaveLength(1);
				return samples[0].requests[0];
			};
			const parent = record?.parent;
			expect(parent).not.toBe(child.thread);
			const result = assessCalibration({
				empty: get("empty"),
				childEmpty: suffix === "-readonly" ? get("emptyChild") : undefined,
				seed: get("seed", parent),
				before: get("before", parent),
				after: get("after", parent),
				first: get("first", child.thread),
				recalled: record?.recalled === true,
			});
			expect(result.status).toBe("hit");
		}
		expect(trace.some((x) => x.toolCalls === 1 && x.continued)).toBe(true);
	});
	it("Antigravity 双向父热但原生子首请求为零", () => {
		const trace = rows("hot-fork-agy-1.6.2.jsonl");
		const get = (role: string) => {
			const row = [...trace].reverse().find((x) => x.role === role);
			if (!row) throw Error(role);
			return usage(row.cached, row.input);
		};
		expect(
			assessCalibration({
				empty: get("empty"),
				seed: get("seed"),
				before: get("before"),
				after: get("after"),
				first: get("first"),
				recalled: false,
			}).status,
		).toBe("unknown");
	});
	it("Claude SDK 按消息 UUID 的配对独立于订阅资格", () => {
		const records = readFileSync("docs/measurement-evidence/hot-fork-claude-isolated.jsonl", "utf8")
			.trim()
			.split("\n")
			.map(
				(value) =>
					JSON.parse(value) as {
						mode: string;
						profile: string;
						declaration: string;
						children: number;
						captureRequests: number | null;
						parentIsolated: boolean;
						read: boolean;
						continued: boolean;
					},
			);
		const snapshots = records.filter((x) => x.mode === "sdk/forkSession");
		expect(snapshots).toHaveLength(3);
		for (const sample of snapshots) {
			expect(sample).toMatchObject({
				children: 2,
				captureRequests: 0,
				parentIsolated: true,
				read: true,
				continued: true,
			});
			const cfg = {
				harness: "claude",
				version: "2.1.331",
				model: "claude-sonnet-4-6",
				effort: "default",
				route: "loopback",
				path: sample.mode,
				system: "bare",
				tools: `${sample.profile}/${sample.declaration}`,
				policy: "default",
			} as const;
			expect(queryHotFork(cfg).findings).toMatchObject({
				history: "verified",
				tools: "verified",
				continue: "verified",
				pair: "verified",
				cache: "unknown",
			});
			expect(queryHotFork({ ...cfg, route: "subscription" }).findings.cache).toBe("unknown");
		}
	});
	it("Claude Read 单工具与固定消息双分身按工具摘要查证，无法当成订阅首读", async () => {
		const { host, source, request } = await setup();
		const cfg = {
			harness: "claude",
			version: "2.1.331",
			model: "claude-sonnet-4-6",
			route: "loopback",
			path: "sdk/forkSession",
			system: "bare",
			tools: "Read/d2f5bc36d48b9df3bb93655340d1fb3a927c8621ad77f77cc05d7ed3ddd09238",
			policy: "allowedTools:Read",
			effort: "default",
		} as const;
		const direct = queryHotFork({ ...cfg, path: "resume/fork-session" });
		expect(direct).toMatchObject({
			admission: "evidence_only",
			findings: { tools: "verified", pair: "unknown", cache: "unknown" },
		});
		const pair = queryHotFork(cfg);
		expect(pair).toMatchObject({
			admission: "evidence_only",
			findings: { history: "verified", tools: "verified", continue: "verified", pair: "verified", cache: "unknown" },
		});
		if (!pair.evidence) throw Error("missing");
		const trace = rows(pair.evidence);
		expect(trace).toHaveLength(3);
		expect(new Set(trace.map((x) => x.parent)).size).toBe(3);
		for (const item of trace) {
			expect(item).toMatchObject({
				version: "2.1.331 (Claude Code)",
				sdk: "0.2.132",
				mode: cfg.path,
				model: cfg.model,
				declaration: cfg.tools.slice(5),
				childIds: [expect.any(String), expect.any(String)],
				toolCount: 1,
				independent: true,
				distinctToolResults: true,
				linkedToolIds: true,
				continued: true,
				parentIsolated: true,
				retained: true,
				read: true,
				loopback: true,
				captureRequests: 0,
				parentTool: true,
				prefixMessages: 4,
				sameChildPrefix: true,
				sameAsParentResume: true,
				sameSystem: true,
				sameSeedText: true,
				literalSeed: false,
				firstParentCacheMark: true,
				firstChildCacheMark: false,
				modelRequests: 9,
			});
			expect(new Set([item.parent, ...item.childIds]).size).toBe(3);
		}
		for (const mismatch of [
			{ route: "subscription" },
			{ tools: "Read" },
			{ tools: `${cfg.tools}0` },
			{ policy: "default" },
			{ model: "claude-opus" },
		]) {
			expect(queryHotFork({ ...cfg, ...mismatch })).toMatchObject({
				admission: "unmeasured",
				findings: { cache: "unknown", pair: "unknown" },
			});
		}
		source.config = cfg;
		await expect(openHotFork(host, "claude")).rejects.toThrow("订阅首请求");
		await expect(openHotForkPair(host, ["left", "right"])).rejects.toThrow("订阅首请求");
		expect(request).not.toHaveBeenCalled();
	});
	it("Gemini 双向父热、独立线程正确召回，首个新增请求零读即停止", async () => {
		const config = {
			harness: "antigravity",
			model: "gemini-4-neon-xhigh",
			version: "1.6.7",
			effort: "xhigh",
			path: "stream-json/no-server/acp",
			route: "google/subscription",
			tools: "builtin",
			system: "isolated-default",
			policy: "default",
		} as const;
		const c = queryHotFork(config);
		expect(c.admission).toBe("evidence_only");
		const { host, source, request } = await setup();
		source.config = config;
		await expect(openHotFork(host, "gemini")).rejects.toThrow("缓存读取为零");
		expect(request).not.toHaveBeenCalled();
		expect(c.findings).toMatchObject({ cache: "miss", history: "verified", continue: "unknown", tools: "unknown" });
		if (!c.evidence) throw Error("missing");
		const trace = rows(c.evidence);
		expect(trace[0]).toMatchObject({ version: config.version, model: config.model, credits: false, embedded: true });
		expect(trace.at(-1)).toMatchObject({ recalled: true, independent: true, credits: false, embedded: true });
		const requests = trace.filter((x) => x.role);
		expect(requests.map((x) => x.role)).toEqual(["empty", "seed", "before", "first", "after"]);
		for (const r of requests) expect(r).toMatchObject({ model: config.model });
		expect(requests.reduce((sum, r) => sum + r.input, 0)).toBe(191921);
		expect(requests.reduce((sum, r) => sum + r.output, 0)).toBe(443);
		const get = (role: string) => {
			const row = trace.find((x) => x.role === role);
			if (!row) throw Error(role);
			return usage(row.cached, row.input);
		};
		const before = trace.find((x) => x.role === "before")?.thread;
		expect(before).toBe(trace.find((x) => x.role === "after")?.thread);
		expect(before).toBe(trace.find((x) => x.role === "seed")?.thread);
		expect(before).not.toBe(trace.find((x) => x.role === "first")?.thread);
		expect(
			assessCalibration({
				empty: get("empty"),
				seed: get("seed"),
				before: get("before"),
				after: get("after"),
				first: get("first"),
				recalled: trace.at(-1)?.recalled === true,
			}),
		).toMatchObject({ status: "miss", read: { coldTokens: 45094, historyRead: 0 } });
	});
	it("公共前缀、无效对照和相对比例不能掩盖冷读", () => {
		expect(measureFirstRead(usage(25000, 100000), 10000, 100000)).toMatchObject({
			coldTokens: 75000,
			coverage: 1 / 6,
		});
		expect(
			assessCalibration({
				empty: usage(0, 10000),
				seed: usage(0),
				before: usage(),
				after: usage(0),
				first: usage(),
				recalled: true,
			}).status,
		).toBe("unknown");
		expect(() => measureFirstRead(usage(50000), 10000, 46400)).toThrow();
	});
});

async function setup() {
	const directory = await mkdtemp(join(tmpdir(), "hot-fork-"));
	directories.push(directory);
	const turns = new CodexForkTurns(),
		stop = new AbortController();
	const source: ParentObservation = {
		config: { ...builtInCodex },
		hostInstance: "host",
		lastRequest: usage(46299),
		cacheExpiresAt: Date.now() + 60000,
		generation: 2,
		turnId: "completed",
		session: {
			thread: { id: "source" },
			cwd: "/work",
			model: measuredCodex.model,
			modelProvider: "openai",
			serviceTier: null,
			approvalPolicy: "on-request",
			approvalsReviewer: "user",
			sandbox: { type: "workspaceWrite", networkAccess: false },
			activePermissionProfile: null,
			reasoningEffort: "xhigh",
			runtimeWorkspaceRoots: ["/work"],
			disabledPluginIds: [],
		},
	};
	const turn = { id: "branch-turn", status: "completed" };
	function complete(threadId = "child", read = 46300) {
		const emit = (method: string, extra: object) => turns.notify(method, { threadId, turnId: turn.id, ...extra });
		emit("item/started", { item: { type: "userMessage", content: [{ text: "hello" }] } });
		emit("item/completed", {
			item: { type: "agentMessage", text: threadId === "child" ? "answer private" : "unrelated" },
		});
		emit("thread/tokenUsage/updated", { tokenUsage: { last: usage(read) } });
		emit("turn/completed", { turn });
	}
	const request = vi.fn(async (method: string, args: Record<string, unknown>): Promise<unknown> => {
		if (method === "thread/goal/get") return { goal: null };
		if (method === "config/read") return { config: { shell_environment_policy: { exclude: ["PARENT_PRIVATE_*"] } } };
		if (method === "thread/fork")
			return {
				...source.session,
				thread: { id: "child", forkedFromId: "source", ephemeral: true },
				...(args.sandbox === "read-only"
					? { approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } }
					: {}),
			};
		if (method === "turn/start") {
			complete("source");
			complete();
			return { turn };
		}
		return {};
	});
	const host: HotForkHost = { port: { request }, directory, turns, signal: stop.signal, observe: async () => source };
	return { host, source, request, turn, stop, complete };
}

async function setupPair() {
	const setupResult = await setup();
	const { source, host, complete, turn } = setupResult;
	Object.assign(source, {
		config: { ...taskCodex, version: "0.180.0", protocol: "token_usage_record.model", createdThisLaunch: true },
		contextWindow: 258400,
		lastTurnRequestCount: 37,
		responseId: "last-response",
		transcriptDigest: "d".repeat(64),
		session: {
			...source.session,
			approvalPolicy: "never",
			sandbox: { type: "dangerFullAccess" },
			serviceTier: "default",
		},
	});
	let forks = 0;
	const request = vi.fn(async (method: string, params: Record<string, unknown>): Promise<unknown> => {
		if (method === "thread/fork") {
			const id = `child-${++forks}`;
			return { ...source.session, thread: { id, forkedFromId: "source", ephemeral: true } };
		}
		if (method === "turn/start") {
			complete(String(params.threadId));
			return { turn };
		}
		return setupResult.request(method, params);
	});
	host.port = { request };
	return { source, host, request };
}
it.each([false, undefined])("历史创建归属为 %s 时只拒绝配对，单分身仍可按实测条件使用", async (origin) => {
	const { source, host, request } = await setupPair();
	source.config.createdThisLaunch = origin;
	expect(queryHotFork(source.config).findings).toMatchObject({
		cache: "verified",
		tools: "verified",
		pair: "unknown",
	});
	await expect(openHotForkPair(host, ["left", "right"])).rejects.toMatchObject({
		code: "capability_unavailable",
		message: expect.stringContaining("续接"),
	});
	expect(request).not.toHaveBeenCalled();
	const child = await openHotFork(host, "single", ["cache", "tools"]);
	await child.close();
	expect(request.mock.calls.filter(([m]) => m === "thread/fork")).toHaveLength(1);
});
it("缺少默认应用配对证据时独立拒绝；明确要求双热对照也不得静默放行", async () => {
	const { host, source, request } = await setupPair();
	await expect(openHotForkPair(host, ["a", "b"], ["cache"])).rejects.toThrow("两路");
	source.config = { ...managedApplications };
	expect(requireMeasuredParent(source, ["cache"]).findings.cache).toBe("verified");
	await expect(openHotForkPair(host, ["a", "b"])).rejects.toThrow("pair");
	expect(request).not.toHaveBeenCalled();
});
it("官方目录变化需要独立自然上界与实时工具声明，不复用其他配置的工具摘要", async () => {
	const { source, host, request } = await setupPair();
	source.config = {
		...managedApplications,
		tools: `builtin+codex_tui+codex_apps/${"9".repeat(64)}`,
		toolDeclaration: "1".repeat(64),
	};
	expect(() => requireMeasuredParent(source, ["cache"])).toThrow(
		expect.objectContaining({ code: "parent_cache_unverified", detail: expect.stringContaining("上界") }),
	);
	source.priorInputUpper = 47000;
	expect(() => requireMeasuredParent(source, ["cache"])).toThrow("自然热读");
	source.priorInputUpper = 22000;
	expect(requireMeasuredParent(source, ["cache"]).calibration.upper).toBe(22000);
	const profile = vi
		.spyOn(toolProfile, "readNativeToolProfile")
		.mockResolvedValue({ tools: source.config.tools, declaration: "2".repeat(64) });
	try {
		const child = await openHotFork(host, "tool-change");
		await expect(child.send("one", "hello")).rejects.toThrow("工具目录");
		await child.close();
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
	} finally {
		profile.mockRestore();
	}
});
it("只对有真实窗口余量的临时子线程调整过低的自动压缩阈值", async () => {
	const { source, host, request } = await setupPair();
	source.autoCompactTokenLimit = 43000;
	const underlying = host.port;
	host.port = {
		request: (method, params) =>
			method === "config/read"
				? Promise.resolve({
						config: {
							shell_environment_policy: {},
							model_auto_compact_token_limit: source.autoCompactTokenLimit,
						},
					})
				: underlying.request(method, params),
	};
	const child = await openHotFork(host, "close-to-limit");
	const needed = source.lastRequest.inputTokens + source.lastRequest.outputTokens + 8192;
	expect(child.snapshot.childAutoCompactTokenLimit).toBe(needed);
	expect(request).toHaveBeenCalledWith(
		"thread/fork",
		expect.objectContaining({
			threadId: "source",
			ephemeral: true,
			config: expect.objectContaining({ model_auto_compact_token_limit: needed }),
		}),
	);
	expect(source.autoCompactTokenLimit).toBe(43000);
	expect(request.mock.calls.every(([m]) => !m.startsWith("config/"))).toBe(true);
	await child.close();
	source.contextWindow = needed - 1;
	await expect(openHotFork(host, "does-not-fit")).rejects.toMatchObject({ code: "window_too_small" });
	expect(request.mock.calls.filter(([m]) => m === "thread/fork")).toHaveLength(1);
});

it("计量保存可复算的父分母与公共前缀，拒绝不一致并兼容旧记录", async () => {
	const { host, source } = await setup();
	const fork = await openHotFork(host, "audit");
	try {
		const result = await fork.send("first", "hello");
		const read = result.read;
		if (!read) throw new Error("missing usage");
		expect(read).toEqual(measureFirstRead(result.requests[0], read.publicUpper, read.targetInput));
		const load = () => readHotForkResult(host, "audit", "first");
		const save = async (value: object) => writeFile(result.resultPath, JSON.stringify({ ...result, read: value }));
		await save({ ...read, publicUpper: read.publicUpper + 1 });
		await expect(load()).rejects.toThrow("计量");
		await save({ ...read, targetInput: undefined });
		await expect(load()).rejects.toThrow("计量");
		const { targetInput: _input, publicUpper: _upper, ...legacy } = read;
		await save(legacy);
		await expect(load()).rejects.toThrow("计量");
		await save(measureFirstRead(result.requests[0], read.publicUpper - 1, read.targetInput));
		await expect(load()).rejects.toThrow("计量");
		await writeFile(
			result.resultPath,
			JSON.stringify({
				...result,
				requests: [source.lastRequest],
				read: measureFirstRead(source.lastRequest, read.publicUpper, read.targetInput),
			}),
		);
		await expect(load()).rejects.toThrow("计量");
		const { publicUpper: _old, ...oldSnapshot } = fork.snapshot;
		await writeFile(join(dirname(dirname(result.resultPath)), "snapshot.json"), JSON.stringify(oldSnapshot));
		// 过渡版已经写入回复的分母，但还没有在快照持久化下限。
		await save(read);
		expect((await load()).read).toEqual(read);
		expect(await readHotForkStatus(host, "audit", "first")).toMatchObject({ status: "completed" });
		await save({ ...read, publicUpper: read.publicUpper + 1 });
		await expect(load()).rejects.toThrow("计量");
		await save(legacy);
		expect((await load()).read).toEqual(legacy);
		for (const invalid of [{ usageComplete: false }, { first: false }, { compacted: true }]) {
			await writeFile(result.resultPath, JSON.stringify({ ...result, read: legacy, ...invalid }));
			await expect(load()).rejects.toThrow("计量");
		}
		await writeFile(result.resultPath, JSON.stringify({ ...result, read: legacy, usageComplete: undefined }));
		expect((await load()).read).toBeNull();
	} finally {
		await fork.close();
	}
});
it("动态目录在首发前丢失自然对照时不提交，变化时按较大的公共前缀计量", async () => {
	const { host, source, request } = await setupPair();
	source.config = { ...managedApplications, toolDeclaration: "5".repeat(64) };
	source.priorInputUpper = 22000;
	const mockProfile = vi
		.spyOn(toolProfile, "readNativeToolProfile")
		.mockResolvedValue({ tools: source.config.tools, declaration: source.config.toolDeclaration });
	try {
		const a = await openHotFork(host, "dynamic");
		try {
			source.priorInputUpper = undefined;
			await expect(a.send("first", "hello")).rejects.toMatchObject({ code: "parent_cache_unverified" });
			expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
			expect(await readHotForkStatus(host, "dynamic", "first")).toMatchObject({
				status: "unregistered",
				cleanup: { terminals: "confirmed", subscription: "confirmed" },
			});
			await expect(a.send("first", "hello")).rejects.toThrow();
		} finally {
			await a.close();
		}
		for (const [from, to] of [
			[22000, 24000],
			[24000, 22000],
		]) {
			source.priorInputUpper = from;
			const key = `later-${from}`;
			const b = await openHotFork(host, key);
			try {
				source.priorInputUpper = to;
				const result = await b.send("first", "hello");
				expect(result.read).toMatchObject({ historyRead: 22300, publicUpper: 24000, targetInput: 46400 });
				expect(await readHotForkResult(host, key, "first")).toEqual(result);
			} finally {
				await b.close();
			}
		}
		expect(request.mock.calls.filter(([m]) => m === "turn/start")).toHaveLength(2);
	} finally {
		mockProfile.mockRestore();
	}
});
it.each(["expired", "source", "turn"] as const)("首发前 %s 分开分类并只回收子线程", async (reason) => {
	const { host, source, request } = await setup();
	const child = await openHotFork(host, "captured");
	if (reason === "expired") source.cacheExpiresAt = Date.now() - 1;
	if (reason === "source") source.hostInstance = "another";
	if (reason === "turn") source.turnId = "new-turn";
	await expect(child.send("first", "hello")).rejects.toMatchObject({
		code: reason === "expired" ? "cache_expired" : "source_changed",
	});
	expect(request.mock.calls.filter(([m]) => m === "thread/unsubscribe")).toEqual([
		["thread/unsubscribe", { threadId: child.snapshot.childId }],
	]);
	expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
	await child.close();
});
it.each(["caller", "heat"] as const)("等待子目录期间 %s 超时不可混同，未开始推理即回收", async (kind) => {
	const { host, source, request } = await setupPair();
	source.config = managedApplications;
	const child = await openHotFork(host, "catalog-deadline");
	const caller = new AbortController(),
		heat = new AbortController();
	const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(caller.signal).mockReturnValueOnce(heat.signal);
	const base = host.port;
	host.port = {
		request: (method, params) => {
			if (method !== "mcpServerStatus/list") return base.request(method, params);
			(kind === "heat" ? heat : caller).abort(new DOMException("test", "TimeoutError"));
			return new Promise<never>(() => {});
		},
	};
	try {
		await expect(child.send("first", "hello")).rejects.toMatchObject(
			kind === "heat" ? { code: "cache_expired" } : { name: "TimeoutError" },
		);
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
		expect(request.mock.calls.filter(([m]) => m === "thread/unsubscribe")).toHaveLength(1);
	} finally {
		timer.mockRestore();
		await child.close();
	}
});
it.each(["hung", "delay", "socket"] as const)("子应用目录内部时限 %s 单独归因并回收", async (mode) => {
	const { host, source, request } = await setupPair();
	source.config = managedApplications;
	const child = await openHotFork(host, "internal-timeout");
	const internal = new AbortController();
	const timers = vi
		.spyOn(AbortSignal, "timeout")
		.mockReturnValueOnce(new AbortController().signal)
		.mockReturnValueOnce(new AbortController().signal)
		.mockReturnValueOnce(internal.signal);
	const base = host.port;
	let pending: NodeJS.Immediate | undefined;
	host.port = {
		request: async (method, params) => {
			if (method !== "mcpServerStatus/list") return base.request(method, params);
			if (mode === "socket")
				throw new control.CodexAppServerControlSocketRequestError("request_timeout", "upstream");
			pending = setImmediate(() => internal.abort(new DOMException("timeout", "TimeoutError")));
			if (mode === "hung") return new Promise<never>(() => {});
			return {
				data: [{ name: "codex_apps", httpOrigin: "https://chatgpt.com", runtimeStatus: "starting", tools: {} }],
			};
		},
	};
	try {
		await expect(child.send("first", "hello")).rejects.toMatchObject({ code: "tool_profile_timeout" });
		expect(timers).toHaveBeenNthCalledWith(3, 30000);
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
		expect(request.mock.calls.filter(([m]) => m === "thread/unsubscribe")).toHaveLength(1);
	} finally {
		if (pending) clearImmediate(pending);
		timers.mockRestore();
		await child.close();
	}
});
it("首发前受管端丢失归属或底层请求失败，不依赖消费端回收", async () => {
	const { host, source, request } = await setup();
	const missing = {
		workspaceId: "test",
		conversationSessionId: "task",
		signal: host.signal,
		directory: host.directory,
		read: async () => null,
		handleChildRequest: async () => null,
	};
	await expect(readBoundSource(missing)).rejects.toMatchObject({ code: "source_changed" });
	for (const key of ["missing", "socket"]) {
		host.observe = async () => source;
		const child = await openHotFork(host, key);
		host.observe = async () => {
			if (key === "missing") return (await readBoundSource(missing)).source;
			throw Error("socket closed");
		};
		await expect(child.send("first", "hello")).rejects.toThrow();
		expect((await readHotForkStatus(host, key, "first")).cleanup).toMatchObject({ subscription: "confirmed" });
	}
	expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
});
it("同源捕获交付前拒绝任一子工具声明漂移，不发送请求且只回收两侧", async () => {
	const { host, source, request } = await setupPair();
	const catalog = (description: string) => ({
		data: [
			{
				name: "codex_apps",
				httpOrigin: "https://chatgpt.com",
				runtimeStatus: "connected",
				tools: { synthetic: { description } },
			},
		],
	});
	const profile = await toolProfile.readNativeToolProfile({ request: async () => catalog("parent") }, "source", true);
	source.config = { ...managedApplications, tools: profile.tools, toolDeclaration: profile.declaration };
	const reads: string[] = [];
	host.port = {
		request: async (method, params) => {
			if (method !== "mcpServerStatus/list") return request(method, params);
			reads.push(String(params.threadId));
			return catalog(params.threadId === "child-2" ? "changed" : "parent");
		},
	};
	await expect(capturePairForMeasurement(host, ["one", "two"], source, 20000)).rejects.toMatchObject({
		code: "tool_profile_changed",
	});
	expect(reads.sort()).toEqual(["child-1", "child-2"]);
	expect(request.mock.calls.some(([method]) => method === "turn/start")).toBe(false);
	for (const method of ["thread/unsubscribe", "thread/backgroundTerminals/clean"]) {
		expect(
			request.mock.calls
				.filter(([m]) => m === method)
				.map(([, p]) => p.threadId)
				.sort(),
		).toEqual(["child-1", "child-2"]);
	}
});
it.each(["drift", "cancel"])("隔离目录联调，分身一侧 %s 不影响另一侧的首发和回收", async (fault) => {
	const { host, source, request } = await setupPair();
	const catalog = {
		name: "codex_apps",
		httpOrigin: "https://chatgpt.com",
		runtimeStatus: "connected",
		tools: { synthetic: { description: "parent" } },
	};
	const ready = { data: [catalog] };
	const profile = await toolProfile.readNativeToolProfile({ request: async () => ready }, "source", true);
	source.config = { ...managedApplications, tools: profile.tools, toolDeclaration: profile.declaration };
	let release!: (value: unknown) => void;
	let started!: () => void;
	const pending = new Promise<unknown>((resolve) => {
		release = resolve;
	});
	const entered = new Promise<void>((resolve) => {
		started = resolve;
	});
	let heldId = "";
	host.port = {
		request: async (method, params) => {
			if (method !== "mcpServerStatus/list") return request(method, params);
			if (params.threadId !== heldId) return ready;
			started();
			return pending;
		},
	};
	// 只检查两个底层子线程，不为默认应用签发配对资格。
	const [held, other] = await capturePairForMeasurement(host, ["a", "b"], source, 20000);
	heldId = held.snapshot.childId;
	try {
		const result = held.send("first", "hello").catch((error: unknown) => error);
		await entered;
		expect((await other.send("first", "hello")).threadId).toBe(other.snapshot.childId);
		if (fault === "cancel") {
			await held.close();
			release(ready);
			expect(await result).toMatchObject({ name: "AbortError" });
		} else {
			release({ data: [{ ...catalog, tools: { synthetic: { description: "changed" } } }] });
			expect(await result).toMatchObject({ code: "tool_profile_changed" });
		}
		await held.close();
		expect((await other.send("next", "hello")).first).toBe(false);
		const dispatched = request.mock.calls
			.filter(([method]) => method === "turn/start")
			.map(([, params]) => params.threadId);
		expect(dispatched).toEqual([other.snapshot.childId, other.snapshot.childId]);
	} finally {
		release(ready);
		await Promise.all([held.close(), other.close()]);
	}
	for (const method of ["thread/unsubscribe", "thread/backgroundTerminals/clean"]) {
		expect(
			request.mock.calls
				.filter(([name]) => name === method)
				.map(([, p]) => p.threadId)
				.sort(),
		).toEqual([heldId, other.snapshot.childId].sort());
	}
});
it("闭合轮可用也不会开放预压缩、在途、任意工具集或重启恢复", async () => {
	const { host, source, request } = await setupPair();
	const report = queryHotFork(source.config);
	expect(report.admission).toBe("check_parent");
	expect(report.pairedCache).toBe("unknown");
	expect(requireMeasuredParent(source, ["cache", "tools"]).admission).toBe("ready");
	for (const option of ["preCompact", "inFlight", "toolSubset", "restart"] as const) {
		await expect(openHotFork(host, "refused", [option])).rejects.toMatchObject({
			code: "capability_unavailable",
			message: expect.stringContaining(option),
		});
		await expect(openHotForkPair(host, ["refused", "also-refused"], [option])).rejects.toThrow(option);
	}
	expect(request).not.toHaveBeenCalled();
});

describe("双分身在同一个闭合边界创建", () => {
	it("提交前核实相同父转录，独立工具与操作键，关闭一个不打断另一个", async () => {
		const { source, host, request } = await setupPair();
		const profile = vi
			.spyOn(toolProfile, "readNativeToolProfile")
			.mockResolvedValue({ tools: source.config.tools, declaration: undefined });
		try {
			const pair = await openHotForkPair(host, ["a", "b"], ["tools", "continue"]);
			expect(request.mock.calls.filter(([m]) => m === "turn/start")).toHaveLength(0);
			const ids = new Set(pair.map((x) => x.snapshot.childId));
			expect(ids.size).toBe(2);
			for (const child of pair) {
				expect(child.snapshot).toMatchObject({
					parentId: "source",
					turnId: "completed",
					generation: 2,
					responseId: source.responseId,
					transcriptDigest: source.transcriptDigest,
					historyFingerprint: source.transcriptDigest,
				});
			}
			for (const [, p] of request.mock.calls.filter(([m]) => m === "thread/fork"))
				expect(p).toMatchObject({ threadId: "source", lastTurnId: "completed", ephemeral: true });
			const [a, b] = await Promise.all(pair.map((x) => x.send("first", "hello")));
			expect(a.threadId).not.toBe(b.threadId);
			expect(profile).toHaveBeenCalledTimes(2);
			await pair[0].close();
			expect((await pair[1].send("second", "hello")).first).toBe(false);
			await pair[1].close();
			expect(
				request.mock.calls.filter(([m, p]) => m === "thread/unsubscribe" && ids.has(String(p.threadId))),
			).toHaveLength(2);
			await expect(openHotForkPair(host, ["a", "b"])).rejects.toThrow("已登记");
			expect(request.mock.calls.filter(([m]) => m === "thread/fork")).toHaveLength(2);
		} finally {
			profile.mockRestore();
		}
	});
	it("首发前转录发生变化，拒绝同源并回收两条未推理分身", async () => {
		const { source, host, request } = await setupPair();
		host.observe = vi
			.fn()
			.mockResolvedValueOnce(source)
			.mockResolvedValue({ ...source, transcriptDigest: "f".repeat(64) });
		await expect(openHotForkPair(host, ["a", "b"])).rejects.toThrow("捕获边界");
		expect(request.mock.calls.filter(([m]) => m === "thread/unsubscribe")).toHaveLength(2);
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
	});
	it("部分失败只释放有回执的一方，不重发、不触及父线程", async () => {
		const { host, request } = await setupPair();
		const port = host.port;
		let calls = 0;
		host.port = {
			request: async (m, p) => {
				if (m === "thread/fork" && ++calls === 2) throw new Error("missing receipt");
				return port.request(m, p);
			},
		};
		await expect(openHotForkPair(host, ["a", "b"])).rejects.toThrow("missing receipt");
		expect(calls).toBe(2);
		expect(request.mock.calls.filter(([m]) => m === "thread/unsubscribe")).toEqual([
			["thread/unsubscribe", { threadId: "child-1" }],
		]);
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
	});
	it("相同键、缺失截止证据和不兼容权限均不创建分身", async () => {
		const { host, source, request } = await setupPair();
		await expect(openHotForkPair(host, ["same", "same"])).rejects.toThrow("独立");
		await expect(openHotForkPair(host, ["a", "b"], ["readOnly"])).rejects.toThrow("readOnly");
		delete source.transcriptDigest;
		await expect(openHotForkPair(host, ["a", "b"])).rejects.toThrow("同源边界");
		expect(request).not.toHaveBeenCalled();
	});
});

describe("热分身隔离、取消和恢复", () => {
	it("能力按配置隔离，显式缺证零提交", async () => {
		const { host, request } = await setup();
		expect(queryHotFork(measuredCodex).findings.readOnly).toBe("unknown");
		expect(queryHotFork({ ...measuredCodex, model: "other" }).findings.cache).toBe("unknown");
		await expect(openHotFork(host, "test", ["toolSubset"])).rejects.toThrow("toolSubset");
		expect(request).not.toHaveBeenCalled();
		const child = await openHotFork(host, "test", ["readOnly"]);
		expect(child.snapshot.approval).toBe("never");
		await child.close();
	});
	it("提前通知只认子身份，结果可定位，定向回传限显式片段，重启不重发", async () => {
		const { host, request, source } = await setup();
		const child = await openHotFork(host, "test");
		const result = await child.send("one", "hello");
		expect(result.text).toBe("answer private");
		await expect(readHotForkStatus(host, "test", "one")).resolves.toMatchObject({
			status: "completed",
			threadId: "child",
		});
		expect(result.read?.coldTokens).toBe(100);
		expect(await readHotForkResult(host, "test", "one")).toEqual(result);
		const queue = vi.fn(async () => ({ accepted: true }));
		await forwardHotForkExcerpt(host, "test", "one", 0, 6, queue);
		expect(queue).toHaveBeenCalledWith(
			expect.objectContaining({ sourceNativeId: "child", targetNativeId: "source", text: "answer" }),
		);
		await child.close();
		await expect(openHotFork({ ...host, turns: new CodexForkTurns() }, "test")).rejects.toThrow("已登记");
		expect(request.mock.calls.filter(([m]) => m === "turn/start")).toHaveLength(1);
		source.session.thread.id = "new";
		await expect(forwardHotForkExcerpt(host, "test", "one", 0, 6, queue)).rejects.toThrow("目标");
	});
	it.each(["expired", "goal", "parent", "policy"])("启动拒绝 %s", async (reason) => {
		const { host, request, source } = await setup();
		if (reason === "expired") source.cacheExpiresAt = 0;
		if (reason === "goal") request.mockResolvedValueOnce({ goal: { status: "active" } });
		if (reason === "parent")
			request
				.mockResolvedValueOnce({ goal: null })
				.mockResolvedValueOnce({ config: { shell_environment_policy: {} } })
				.mockResolvedValueOnce(source.session);
		if (reason === "policy") source.session.approvalPolicy = "never";
		await expect(openHotFork(host, "test")).rejects.toThrow();
		expect(request.mock.calls.some(([m]) => m === "turn/start" || m === "thread/unsubscribe")).toBe(false);
	});
	it("同一轮追加计量或窗口漂移不能发送到旧快照", async () => {
		const { source, host, request } = await setup();
		source.responseId = "original";
		const child = await openHotFork(host, "meter-changed");
		source.responseId = "new";
		await expect(child.send("first", "stop")).rejects.toThrow("边界");
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
		await child.close();
	});
	it("压缩代次变化拒绝首次发送", async () => {
		const { host, source } = await setup();
		const child = await openHotFork(host, "test");
		source.generation++;
		await expect(child.send("one", "hello")).rejects.toThrow("过期");
	});
	it.each(["stop", "disconnect", "timeout"])("迟到成功通知不重发也不触及来源 %s", async (reason) => {
		const { host, request, stop, turn, complete } = await setup();
		const child = await openHotFork(host, "test");
		request.mockImplementationOnce(async () => {
			if (reason === "stop") stop.abort();
			if (reason === "disconnect") host.turns.close();
			return { turn };
		});
		await expect(child.send("one", "hello", reason === "timeout" ? 10 : 10000)).rejects.toThrow();
		complete();
		await expect(readHotForkResult(host, "test", "one")).rejects.toMatchObject({ code: "ENOENT" });
		expect(request.mock.calls.filter(([m]) => m === "turn/start")).toHaveLength(1);
		for (const [m, p] of request.mock.calls)
			if (m === "turn/interrupt" || m === "thread/unsubscribe") expect(p.threadId).toBe("child");
	});
	it("首轮冷读保留结果并停止", async () => {
		const { host, request, turn, complete } = await setup();
		const child = await openHotFork(host, "test");
		request.mockImplementationOnce(async () => {
			complete("child", 0);
			return { turn };
		});
		expect((await child.send("one", "hello")).read?.coverage).toBe(0);
		await expect(child.send("two", "hello")).rejects.toThrow();
	});
});

it("首轮多请求按首条计量，重复键与 commentary 不影响续接", async () => {
	const { host, request, turn, complete } = await setup();
	const child = await openHotFork(host, "test");
	request.mockImplementationOnce(async () => {
		const event = { threadId: "child", turnId: turn.id };
		host.turns.notify("thread/tokenUsage/updated", { ...event, turnId: "other", tokenUsage: { last: usage(0, 0) } });
		host.turns.notify("item/started", { ...event, item: { type: "userMessage", content: [{ text: "hello" }] } });
		host.turns.notify("item/completed", {
			...event,
			item: { type: "agentMessage", text: "internal", phase: "commentary" },
		});
		host.turns.notify("thread/tokenUsage/updated", { ...event, tokenUsage: { last: usage(46301) } });
		complete("child", 0);
		return { turn };
	});
	const first = await child.send("one", "hello");
	expect(first.text).toBe("answer private");
	expect(first.requests).toHaveLength(2);
	expect(first.read?.coldTokens).toBe(99);
	await expect(child.send("one", "hello")).rejects.toThrow("已登记");
	expect((await child.send("two", "hello")).first).toBe(false);
	await child.close();
});

it("控制宿主必须实际装载指定线程且末轮已完成", async () => {
	const { source, host, request } = await setup();
	request.mockResolvedValueOnce({ data: [], nextCursor: null });
	await expect(verifyCompletedTurn(host.port, source)).rejects.toThrow("当前执行宿主");
	request
		.mockResolvedValueOnce({ data: ["source"], nextCursor: null })
		.mockResolvedValueOnce({ data: [{ id: "completed", status: "inProgress" }] });
	await expect(verifyCompletedTurn(host.port, source)).rejects.toThrow("原生末轮");
	request
		.mockResolvedValueOnce({ data: ["source"], nextCursor: null })
		.mockResolvedValueOnce({ data: [{ id: "completed", status: "completed" }] });
	await verifyCompletedTurn(host.port, source);
});

it("早到取消后，迟到 turn/start 回执只中断一次子回合", async () => {
	const { host, request, stop, turn } = await setup();
	const child = await openHotFork(host, "test");
	let accept!: (value: unknown) => void;
	let started!: () => void;
	const dispatched = new Promise<void>((resolve) => {
		started = resolve;
	});
	request.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				accept = resolve;
				started();
			}),
	);
	const result = child.send("ask", "hello");
	await dispatched;
	stop.abort();
	accept({ turn });
	await expect(result).rejects.toThrow();
	await Promise.resolve();
	expect(request.mock.calls.filter(([m]) => m === "turn/interrupt")).toEqual([
		["turn/interrupt", { threadId: "child", turnId: turn.id }],
	]);
});

it("在途审批等到回合身份确认，单轮超时中断先于退订", async () => {
	const { host, request, turn } = await setup();
	const child = await openHotFork(host, "test");
	let approval: Promise<AbortSignal> | undefined;
	request.mockImplementationOnce(async () => {
		approval = host.turns.interactionSignal("child", turn.id);
		return { turn };
	});
	await expect(child.send("first", "hello", 50)).rejects.toThrow();
	expect((await approval)?.aborted).toBe(true);
	expect(request.mock.calls.slice(-3).map(([m]) => m)).toEqual([
		"turn/interrupt",
		"thread/backgroundTerminals/clean",
		"thread/unsubscribe",
	]);
});
it("早到的畸形完成通知使用嵌套回合标识", async () => {
	const { host, request, turn } = await setup();
	const child = await openHotFork(host, "test");
	request.mockImplementationOnce(async () => {
		host.turns.notify("turn/completed", { threadId: "child", turn: { id: turn.id } });
		return { turn };
	});
	await expect(child.send("one", "hello", 1000)).rejects.toThrow("通知无效");
});
async function prepareBinding() {
	const { source, host } = await setup();
	const now = Date.now();
	const facets = { liveness: "live", turnOwner: "user", userTurnKind: "review" } as const;
	const summary: RuntimeTaskSessionSummary = {
		...facets,
		state: projectLegacyState(facets),
		taskId: "task",
		agentId: "codex",
		workspacePath: "/work",
		pid: 10,
		startedAt: now - 500,
		updatedAt: now,
		lastOutputAt: now,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		runtimeSessionIncarnationId: "host",
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: "source",
			transcriptPath: "/work/log",
			observedAt: now,
		},
		codexNativeSessionControlEndpoint: {
			workspaceId: "workspace",
			conversationSessionId: "task",
			runtimeSessionIncarnationId: "host",
			socketPath: "/isolated/socket",
		},
		lastAgentConversationPromptCacheReferenceObservation: {
			observedAtMs: now,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		},
	};
	const binding = {
		workspaceId: "workspace",
		conversationSessionId: "task",
		signal: host.signal,
		directory: host.directory,
		read: async () => ({ summary, observation: source }),
		handleChildRequest: vi.fn(),
	};
	return { binding, source, host, summary };
}
it("原生先空闲时允许稍后复查，换代与实际档位不符仍独立拒绝", async () => {
	const { binding, summary, source } = await prepareBinding();
	const waiting = { liveness: "live", turnOwner: "agent", userTurnKind: null } as const;
	Object.assign(summary, waiting, { state: projectLegacyState(waiting) });
	await expect(readBoundSource(binding)).rejects.toBeInstanceOf(ParentNotReadyError);
	await expect(readBoundSource({ ...binding, workspaceId: "wrong" })).rejects.toMatchObject({
		code: "source_changed",
	});
	const ready = { liveness: "live", turnOwner: "user", userTurnKind: "review" } as const;
	Object.assign(summary, ready, { state: projectLegacyState(ready) });
	expect((await readBoundSource(binding)).source.turnId).toBe(source.turnId);
	expect(() => requireMeasuredParent({ ...source, session: { ...source.session, model: "other" } }, [])).toThrow(
		expect.objectContaining({ code: "source_changed" }),
	);
	const managed = await setupPair();
	expect(() => requireMeasuredParent({ ...managed.source, contextWindow: -1 }, [])).toThrow(
		expect.objectContaining({ code: "parent_usage_unavailable", detail: "缺少有效的父上下文容量" }),
	);
	expect(() => requireMeasuredParent({ ...managed.source, lastTurnRequestCount: 0 }, [])).toThrow(
		expect.objectContaining({ code: "parent_usage_unavailable", detail: "缺少有效的父轮原生请求数" }),
	);
	expect(() => requireMeasuredParent({ ...source, session: { ...source.session, serviceTier: "fast" } }, [])).toThrow(
		expect.objectContaining({ code: "capability_unavailable" }),
	);
});
it("任务接入检查归属、自然锚点及首发之前的原生末轮", async () => {
	const { binding, host } = await prepareBinding();
	await expect(readBoundSource({ ...binding, workspaceId: "wrong" })).rejects.toThrow("归属");
	let checks = 0;
	const request = vi.fn(async (method: string, args: Record<string, unknown>) => {
		if (method === "thread/loaded/list") return { data: ["source"], nextCursor: null };
		if (method === "thread/turns/list")
			return { data: [{ id: "completed", status: ++checks === 1 ? "completed" : "inProgress" }] };
		return host.port.request(method, args);
	});
	const socket = vi
		.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
		.mockImplementation(async (operation) => operation({ request }));
	try {
		await expect(withCodexTaskHotFork(binding, "task", [], (child) => child.send("one", "hello"))).rejects.toThrow(
			"原生末轮",
		);
		expect(checks).toBe(2);
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
	} finally {
		socket.mockRestore();
	}
});

describe("受管 TUI 真实订阅校准与公开入口", () => {
	it.each(["managed", "task", "verified"])("逐子首请求复核 %s", (profile) => {
		const trace = rows(`hot-fork-codex-0.172.0-${profile}.jsonl`);
		const config = profile === "managed" ? managedCodex : taskCodex;
		const report = queryHotFork(config);
		const baseline = (profile === "verified" ? rows("hot-fork-codex-0.172.0-task.jsonl") : trace).find(
			(r) => r.role === "empty",
		);
		if (!baseline) throw Error("缺少同配置基线");
		expect(report.calibration?.upper).toBe(baseline.requests[0].inputTokens);
		const children = trace.filter((r) => r.role === "first");
		expect(new Set(children.map((x) => x.thread)).size).toBe(profile === "verified" ? 1 : 3);
		for (const child of children) {
			const capture = trace.find((x) => x.child === child.thread && x.childTool);
			if (!capture) throw Error("缺少工具回执");
			expect(capture.recalled).toBe(true);
			expect(capture.extraIngests).toBe(0);
			if (profile === "verified") expect(capture.evidence).toBe(report.evidence);
			expect(capture.parent).not.toBe(child.thread);
			expect(child.requests).toHaveLength(2);
			const parent = (role: string) => {
				const request = trace.find((x) => x.role === role && x.thread === capture.parent);
				if (!request || request.requests.length !== 1) throw Error("父对照不完整");
				return request.requests[0];
			};
			const first = child.requests[0];
			const result = assessCalibration({
				empty: baseline.requests[0],
				seed: parent("seed"),
				before: parent("before"),
				first,
				after: parent("after"),
				recalled: true,
			});
			expect(result.status).toBe("hit");
			expect(result.read?.coldTokens).toBe(61);
		}
	});
	it("准入依赖实际 TUI 配置、时间、输入量级与上下文余量，不能授权未验证变体", async () => {
		const { source, host, request } = await setup();
		source.config = { ...taskCodex };
		source.session = {
			...source.session,
			approvalPolicy: "never",
			sandbox: { type: "dangerFullAccess" },
			serviceTier: "default",
		};
		source.lastRequest = usage(42371, 42418);
		source.generation = 0;
		source.contextWindow = 258400;
		source.lastTurnRequestCount = 1;
		const capability = requireMeasuredParent(source, ["continue", "tools"]);
		expect(capability.evidence).toContain("task.jsonl");
		for (const option of ["inFlight", "preCompact", "pair", "readOnly", "toolSubset", "restart"] as const) {
			await expect(openHotFork(host, "req", [option])).rejects.toThrow(option);
		}
		expect(request).not.toHaveBeenCalled();
		expect(() => requireMeasuredParent({ ...source, contextWindow: 43000 }, [])).toThrow();
		expect(() => requireMeasuredParent({ ...source, generation: 1 }, [])).not.toThrow();
		expect(() => requireMeasuredParent({ ...source, generation: -1 }, [])).toThrow();
		const large = {
			...source,
			generation: 3,
			contextWindow: 400000,
			lastTurnRequestCount: 251,
			lastRequest: usage(377001, 378383),
		};
		expect(requireMeasuredParent(large, ["cache"]).findings.cache).toBe("verified");
		for (const lastTurnRequestCount of [-1, 0, NaN, 1.5, Infinity])
			expect(() => requireMeasuredParent({ ...large, lastTurnRequestCount }, [])).toThrow();
		expect(() => requireMeasuredParent({ ...large, contextWindow: 380000 }, [])).toThrow();
		expect(() => requireMeasuredParent({ ...large, lastRequest: usage(80000, 378383) }, [])).toThrow();
		expect(() => requireMeasuredParent({ ...source, lastRequest: usage(0, 42418) }, [])).toThrow();
		expect(() =>
			requireMeasuredParent({ ...source, session: { ...source.session, approvalPolicy: "on-request" } }, []),
		).toThrow();
		expect(() =>
			requireMeasuredParent({ ...source, session: { ...source.session, serviceTier: null } }, []),
		).toThrow();
		const child = await openHotFork(host, "one", ["continue", "tools"]);
		expect(child.snapshot.evidence).toBe(capability.evidence);
		expect(request).toHaveBeenCalledWith(
			"thread/fork",
			expect.objectContaining({
				threadId: "source",
				lastTurnId: "completed",
				approvalPolicy: "never",
				sandbox: "danger-full-access",
				config: expect.objectContaining({
					"shell_environment_policy.exclude": expect.arrayContaining([
						"PARENT_PRIVATE_*",
						"KANBAN_TASK_ID",
						"CLINE_KANBAN_TASK_ID",
					]),
				}),
			}),
		);
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
		await child.close();
	});
});
it("父新轮不打断已捕获分身补证，任务绑定可直接回传片段且不回应父审批", async () => {
	const { binding, host, summary } = await prepareBinding();
	let calls = 0;
	const readOwner = vi.fn(async () => summary);
	const read = vi.fn(binding.read);
	const socket = vi
		.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
		.mockImplementation(async (operation, options) =>
			operation({
				request: async (method, params) => {
					if (method === "thread/loaded/list") return { data: ["source"], nextCursor: null };
					if (method === "thread/turns/list") return { data: [{ id: "completed", status: "completed" }] };
					if (method !== "turn/start") return host.port.request(method, params);
					const turnId = `child-turn-${++calls}`;
					expect(options?.acceptServerRequest?.("item/tool/call", { threadId: "source", turnId })).toBe(false);
					expect(options?.acceptServerRequest?.("item/tool/call", { threadId: "child", turnId })).toBe(true);
					const notify = (methodName: string, attrs: object) =>
						options?.onNotification?.(methodName, { threadId: "child", turnId, ...attrs });
					notify("item/started", {
						item: { type: "userMessage", content: [{ type: "image" }, { type: "text", text: "hello" }] },
					});
					notify("item/completed", { item: { type: "commandExecution", text: null } });
					notify("item/completed", { item: { type: "agentMessage", text: "message hidden" } });
					notify("thread/tokenUsage/updated", { tokenUsage: { last: usage(46302) } });
					notify("turn/completed", { turn: { id: turnId, status: "completed" } });
					return { turn: { id: turnId } };
				},
			}),
		);
	try {
		const active = { ...binding, read, readOwner };
		await withCodexTaskHotFork(active, "task", ["continue"], async (child) => {
			expect((await child.send("first", "hello")).first).toBe(true);
			Object.assign(summary, { turnOwner: "agent", userTurnKind: null, liveness: "live" });
			const previouslyRead = read.mock.calls.length;
			await expect(child.send("first", "hello")).rejects.toThrow("已登记");
			expect(readOwner).not.toHaveBeenCalled();
			expect((await child.send("more", "hello")).first).toBe(false);
			expect(read.mock.calls.length).toBe(previouslyRead);
		});
		const queue = vi.fn(async () => true);
		expect(await forwardHotForkExcerpt(active, "task", "more", 0, 7, queue)).toBe(true);
		expect(queue).toHaveBeenCalledWith(
			expect.objectContaining({ text: "message", sourceNativeId: "child", targetNativeId: "source" }),
		);
		expect(calls).toBe(2);
	} finally {
		socket.mockRestore();
	}
});
it("受管配对核验第二条连接的握手，拒绝父交互，消费者收到两个不同的同源子线程", async () => {
	const { binding, summary } = await prepareBinding();
	const { host, source, request } = await setupPair();
	const endpoint = summary.codexNativeSessionControlEndpoint;
	if (!endpoint) throw Error("missing");
	endpoint.cliVersion = source.config.version;
	const pairBinding = { ...binding, read: async () => ({ summary, observation: source }) };
	let version = "0.172.0";
	const socket = vi
		.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
		.mockImplementation(async (operation, options) => {
			const result = await operation({
				serverVersion: version,
				request: async (method, params) => {
					if (method === "thread/loaded/list") return { data: ["source"], nextCursor: null };
					if (method === "thread/turns/list") return { data: [{ id: "completed", status: "completed" }] };
					return host.port.request(method, params);
				},
			});
			expect(options?.acceptServerRequest?.("item/tool/call", { threadId: "source" })).toBe(false);
			return result;
		});
	try {
		const consume = vi.fn(async (left: HotFork, right: HotFork) => [left.snapshot.childId, right.snapshot.childId]);
		await expect(withCodexTaskHotForkPair(pairBinding, ["one", "two"], [], consume)).rejects.toThrow("版本");
		expect(consume).not.toHaveBeenCalled();
		expect(request).not.toHaveBeenCalled();
		version = source.config.version;
		const result = await withCodexTaskHotForkPair(pairBinding, ["one", "two"], ["tools"], consume);
		expect(new Set(result).size).toBe(2);
		expect(consume).toHaveBeenCalledTimes(1);
		expect(request.mock.calls.filter(([m]) => m === "thread/unsubscribe")).toHaveLength(2);
		expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
	} finally {
		socket.mockRestore();
	}
});
it.each(["stop", "timeout", "disconnect", "owner-change"])(
	"配对过程 %s 只按归属中断并等待子回执，审批不串线",
	async (mode) => {
		const { binding, summary } = await prepareBinding();
		const { source, host } = await setupPair();
		const endpoint = summary.codexNativeSessionControlEndpoint;
		if (!endpoint) throw Error("endpoint");
		endpoint.cliVersion = source.config.version;
		const owner = { current: summary as RuntimeTaskSessionSummary | null };
		const stop = new AbortController();
		const children = new Map<string, string>();
		const ended = new Set<string>();
		const interrupts: string[] = [];
		const cleanup: string[] = [];
		const approvals: string[] = [];
		const accepted: Promise<unknown>[] = [];
		let signalApproval!: () => void;
		const bothApprovals = new Promise<void>((yes) => {
			signalApproval = yes;
		});
		let drop = () => {};
		let release!: () => void;
		const held = new Promise<void>((yes) => {
			release = yes;
		});
		const pairBinding = {
			...binding,
			signal: stop.signal,
			read: async () => ({ summary, observation: source }),
			readOwner: async () => owner.current,
			handleChildRequest: async (_method: string, p: Record<string, unknown>) => {
				approvals.push(String(p.threadId));
				if (approvals.length === 2) signalApproval();
				await held;
				return "approved";
			},
		};
		const durable = vi
			.spyOn(ownedLaunch, "readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification")
			.mockResolvedValue(endpoint);
		let connected = false;
		const socket = vi
			.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
			.mockImplementation(async (operation, options) => {
				if (!connected) {
					connected = true;
					drop = () => options?.onConnectionClosed?.();
				}
				return operation({
					serverVersion: source.config.version,
					request: async (method, p) => {
						const id = String(p.threadId);
						if (method === "thread/loaded/list") return { data: ["source"], nextCursor: null };
						if (method === "thread/turns/list") return { data: [{ id: "completed", status: "completed" }] };
						if (method === "mcpServerStatus/list") return { data: [], nextCursor: null };
						if (method === "turn/start") {
							const turnId = `branch-${id}`;
							children.set(id, turnId);
							expect(options?.acceptServerRequest?.("approval", { threadId: "source", turnId })).toBe(false);
							expect(options?.acceptServerRequest?.("approval", { threadId: id, turnId })).toBe(true);
							const reply = options?.onServerRequest?.("approval", { threadId: id, turnId }, `approval-${id}`);
							accepted.push(Promise.resolve(reply).catch(() => "refused"));
							return { turn: { id: turnId } };
						}
						if (method === "thread/read") {
							expect(children.has(id)).toBe(true);
							return { thread: { id, ephemeral: true, status: { type: ended.has(id) ? "idle" : "active" } } };
						}
						if (method === "turn/interrupt") {
							expect(children.get(id)).toBe(p.turnId);
							interrupts.push(id);
							ended.add(id);
							return {};
						}
						if (method === "thread/backgroundTerminals/clean") {
							expect(ended.has(id)).toBe(true);
							cleanup.push(id);
							return {};
						}
						return host.port.request(method, p);
					},
				});
			});
		try {
			await withCodexTaskHotForkPair(pairBinding, ["a", "b"], ["tools"], async (left, right) => {
				const first = left.send("first", "hello", mode === "timeout" ? 1000 : 6000);
				const settled = Promise.allSettled([first, right.send("first", "hello", 6000)]);
				await bothApprovals;
				if (mode === "disconnect") drop();
				else if (mode === "owner-change") {
					owner.current = null;
					release();
					expect(await Promise.all(accepted)).toEqual(["refused", "refused"]);
					stop.abort();
				} else if (mode === "timeout") {
					await expect(first).rejects.toThrow();
					expect(interrupts).toEqual([left.snapshot.childId]);
					await expect(left.send("another", "hello")).rejects.toThrow();
					await left.close();
					await right.close();
				} else stop.abort();
				expect((await settled).every((r) => r.status === "rejected")).toBe(true);
			});
			release();
			expect(await Promise.all(accepted)).toEqual(["refused", "refused"]);
			for (const ids of [approvals, interrupts, cleanup]) expect(ids.sort()).toEqual(["child-1", "child-2"]);
		} finally {
			release();
			stop.abort();
			durable.mockRestore();
			socket.mockRestore();
		}
	},
	16000,
);

it("持久分支或错误来源不允许发送或代为退订", async () => {
	const { host, source, request } = await setup();
	const port = host.port;
	host.port = {
		request: async (m, p) =>
			m === "thread/fork"
				? { ...source.session, thread: { id: "not-owned", forkedFromId: "source", ephemeral: false } }
				: port.request(m, p),
	};
	await expect(openHotFork(host, "wrong-thread")).rejects.toThrow("身份");
	expect(request.mock.calls.some(([m]) => m === "thread/unsubscribe" || m === "turn/start")).toBe(false);
});
it("父目标未结束或预检中停止均不会占用未送出的捕获键", async () => {
	const { host, request } = await setup();
	request.mockResolvedValueOnce({ goal: { status: "active" } });
	await expect(openHotFork(host, "capture")).rejects.toThrow("目标");
	const stop = new AbortController();
	request.mockImplementationOnce(async () => {
		stop.abort();
		return { goal: null };
	});
	await expect(openHotFork({ ...host, signal: stop.signal }, "capture")).rejects.toThrow();
	expect(request.mock.calls.some(([m]) => m === "thread/fork")).toBe(false);
	const child = await openHotFork(host, "capture");
	await child.close();
});
it("首项无法归属时保留原有请求计量，不用后续响应冒充首读", async () => {
	const { host, request, complete, turn } = await setup();
	const child = await openHotFork(host, "test");
	request.mockImplementationOnce(async () => {
		const p = { threadId: "child", turnId: turn.id };
		host.turns.notify("item/started", { ...p, item: { type: "userMessage", content: [{ text: "hello" }] } });
		host.turns.notify("thread/tokenUsage/updated", { ...p, tokenUsage: { last: usage(0, 0) } });
		complete();
		return { turn };
	});
	const reply = await child.send("ask", "hello");
	expect(reply.usageComplete).toBe(false);
	expect(reply.requests).toHaveLength(1);
	expect(reply.read).toBeNull();
});
it("缺少 turn/start 回执时只认同子线程同正文的接受事件", async () => {
	const { host, request } = await setup();
	const child = await openHotFork(host, "test");
	request.mockImplementationOnce(async () => {
		host.turns.notify("item/started", {
			threadId: "child",
			turnId: "observed",
			item: { type: "userMessage", content: [{ text: "hello" }] },
		});
		throw Error("control timeout");
	});
	await expect(child.send("ask", "hello")).rejects.toThrow("control timeout");
	expect(request).toHaveBeenCalledWith("turn/interrupt", { threadId: "child", turnId: "observed" });
});
it("无法确认提交时持久标记可能仍在运行，重启后只查不重发", async () => {
	const { host, request } = await setup();
	const child = await openHotFork(host, "test");
	request.mockRejectedValueOnce(Error("disconnected"));
	await expect(child.send("ask", "hello")).rejects.toThrow("可能仍在运行");
	await expect(readHotForkStatus({ directory: host.directory }, "test", "ask")).resolves.toMatchObject({
		status: "unconfirmed",
		mayStillBeRunning: true,
		turnId: null,
		threadId: "child",
	});
	expect(request.mock.calls.some(([m]) => m === "turn/interrupt")).toBe(false);
	await expect(openHotFork(host, "test")).rejects.toThrow("已登记");
});
it("Stop 发生在观察期间时不登记未发出的操作", async () => {
	const { host, request, stop, source } = await setup();
	const child = await openHotFork(host, "test");
	host.observe = async () => {
		stop.abort();
		return source;
	};
	await expect(child.send("ask", "hello")).rejects.toThrow();
	await child.close();
	expect((await readHotForkStatus(host, "test", "ask")).status).toBe("unregistered");
	expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
});

it("只有捕获占位、还没有子回执时不将键误报为可用", async () => {
	const { host, request } = await setup();
	request
		.mockResolvedValueOnce({ goal: null })
		.mockResolvedValueOnce({ config: { shell_environment_policy: {} } })
		.mockRejectedValueOnce(Error("unknown"));
	await expect(openHotFork(host, "capture")).rejects.toThrow("unknown");
	expect(await readHotForkStatus(host, "capture", "first")).toMatchObject({
		status: "unknown",
		capture: "unconfirmed",
	});
	await expect(openHotFork(host, "capture")).rejects.toThrow("已登记");
});
it("两种实际容量下都按窗口比例判断强制压缩，不能把小窗口配置值用作真实容量", async () => {
	const { source, host, request } = await setupPair();
	for (const [window, available, forced] of [
		[258400, 244000, 244799],
		[828400, 784000, 784799],
	]) {
		source.contextWindow = window;
		source.lastRequest = usage(available - 30, available);
		expect(() => requireMeasuredParent(source, ["cache"])).not.toThrow();
		source.lastRequest = usage(forced - 30, forced);
		expect(() => requireMeasuredParent(source, ["cache"])).toThrow(
			expect.objectContaining({ code: "window_too_small" }),
		);
	}
	source.contextWindow = 828400;
	source.lastRequest = usage(609920, 610000);
	expect(() => requireMeasuredParent(source, ["cache"])).not.toThrow();
	source.contextWindow = 258400;
	source.lastRequest = usage(243900, 244000);
	const child = await openHotFork(host, "test-window");
	await expect(child.send("initial", "x".repeat(900))).rejects.toMatchObject({ code: "window_too_small" });
	await child.close();
	expect(request.mock.calls.some(([m]) => m === "turn/start")).toBe(false);
});
it("同名目录的定义变化也必须补充同一目录下的自然前缀证据", async () => {
	const { source } = await setupPair();
	const drift = { ...managedApplications, toolDeclaration: "5".repeat(64) };
	expect(queryHotFork(drift).calibration?.requiresNaturalUpper).toBe(true);
	expect(() => requireMeasuredParent({ ...source, config: drift }, ["cache"])).toThrow(
		expect.objectContaining({ code: "parent_cache_unverified" }),
	);
	for (const config of [
		{ ...managedApplications, toolDeclaration: undefined },
		{ ...managedApplications, toolDeclaration: "malformed" },
		{ ...source.config, toolDeclaration: "5".repeat(64) },
	]) {
		expect(queryHotFork(config).findings.cache).toBe("unknown");
	}
	expect(
		requireMeasuredParent({ ...source, config: managedApplications, guidanceBytes: 2000 }, []).calibration.upper,
	).toBe(16883);
});
it("显式自动压缩阈值下调或由默认值变为显式值时，不分叉、不发模型", async () => {
	for (const old of [undefined, 70000]) {
		const { source, host, request } = await setupPair();
		source.autoCompactTokenLimit = old;
		const port = host.port;
		host.port = {
			request: (m, p) =>
				m === "config/read"
					? Promise.resolve({ config: { shell_environment_policy: {}, model_auto_compact_token_limit: 30000 } })
					: port.request(m, p),
		};
		await expect(openHotFork(host, "threshold")).rejects.toMatchObject({
			code: "source_changed",
			detail: "父自动压缩阈值已变化",
		});
		expect(request.mock.calls.some(([m]) => m === "thread/fork")).toBe(false);
	}
});
it("重连必须核对原始握手，即使持久描述未写入探测版本也不能错连", async () => {
	const { summary } = await prepareBinding();
	const endpoint = summary.codexNativeSessionControlEndpoint;
	if (!endpoint) throw Error("missing");
	const durable = vi
		.spyOn(ownedLaunch, "readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification")
		.mockResolvedValue(endpoint);
	const request = vi.fn();
	const socket = vi
		.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
		.mockImplementation(async (operation) => operation({ serverVersion: "0.199.0", request }));
	try {
		await expect(
			recoverDisconnectedChild(
				endpoint,
				"child",
				"thread/backgroundTerminals/clean",
				{ threadId: "child" },
				"0.180.0",
			),
		).rejects.toThrow("绑定");
		expect(request).not.toHaveBeenCalled();
	} finally {
		socket.mockRestore();
		durable.mockRestore();
	}
});
it("第二份快照丢连接时回收已获得身份的一方，不向父会话投递", async () => {
	const { binding, summary } = await prepareBinding();
	const { source, host } = await setupPair();
	const endpoint = summary.codexNativeSessionControlEndpoint;
	if (!endpoint) throw Error("missing");
	endpoint.cliVersion = source.config.version;
	const durable = vi
		.spyOn(ownedLaunch, "readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification")
		.mockResolvedValue(endpoint);
	const repair = vi.fn(async (m: string, p: Record<string, unknown>) => {
		expect(p.threadId).toBe("child-1");
		if (m === "thread/read") return { thread: { id: "child-1", ephemeral: true, status: { type: "idle" } } };
		return {};
	});
	let connected = false,
		forks = 0;
	const socket = vi
		.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
		.mockImplementation(async (operation, options) => {
			if (connected) return operation({ serverVersion: source.config.version, request: repair });
			connected = true;
			return operation({
				serverVersion: source.config.version,
				request: async (method, params) => {
					if (method === "thread/loaded/list") return { data: ["source"], nextCursor: null };
					if (method === "thread/turns/list") return { data: [{ id: "completed", status: "completed" }] };
					if (method === "thread/fork" && ++forks === 2) {
						options?.onConnectionClosed?.();
						throw new Error("closed while capturing");
					}
					return host.port.request(method, params);
				},
			});
		});
	const consume = vi.fn();
	try {
		await expect(
			withCodexTaskHotForkPair(
				{ ...binding, read: async () => ({ summary, observation: source }) },
				["a", "b"],
				[],
				consume,
			),
		).rejects.toThrow();
		expect(consume).not.toHaveBeenCalled();
		expect(repair.mock.calls.filter(([m]) => m !== "thread/read")).toEqual([
			["thread/backgroundTerminals/clean", { threadId: "child-1" }],
		]);
	} finally {
		socket.mockRestore();
		durable.mockRestore();
	}
});

it.each(["before_close", "during_interrupt", "after_ack"])(
	"控制连接 %s 时只恢复同代临时子线程的清理",
	async (timing) => {
		const { binding, host, summary } = await prepareBinding();
		const durable = vi
			.spyOn(ownedLaunch, "readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification")
			.mockResolvedValue(summary.codexNativeSessionControlEndpoint ?? null);
		let afterInterrupt = 0;
		const repair = vi.fn(async (method: string, params: Record<string, unknown>) => {
			if (method === "turn/interrupt") afterInterrupt = 1;
			if (method === "thread/backgroundTerminals/clean") expect(afterInterrupt).toBeGreaterThan(2);
			expect(params.threadId).toBe("child");
			if (method === "thread/read")
				return {
					thread: {
						id: "child",
						ephemeral: true,
						status: { type: afterInterrupt && ++afterInterrupt > 2 ? "idle" : "active" },
					},
				};
			return {};
		});
		let opened = false;
		const socket = vi
			.spyOn(control, "withRunningCodexAppServerControlSocketConnection")
			.mockImplementation(async (operation, options) => {
				if (opened) return operation({ serverVersion: "0.172.0", request: repair });
				opened = true;
				return operation({
					request: async (method, params) => {
						if (method === "thread/loaded/list") return { data: ["source"], nextCursor: null };
						if (method === "thread/turns/list") return { data: [{ id: "completed", status: "completed" }] };
						if (method === "turn/start") {
							if (timing === "before_close") options?.onConnectionClosed?.();
							return { turn: { id: "child-turn" } };
						}
						if (timing === "after_ack" && method === "turn/interrupt") {
							afterInterrupt = 1;
							return {};
						}
						if (timing === "after_ack" && method === "thread/read") {
							options?.onConnectionClosed?.();
							throw new control.CodexAppServerControlSocketRequestError("connection_closed", "closed");
						}
						if (method === "turn/interrupt" || method === "thread/backgroundTerminals/clean")
							throw new control.CodexAppServerControlSocketRequestError("connection_error", "socket");
						return host.port.request(method, params);
					},
				});
			});
		try {
			await expect(
				withCodexTaskHotFork(binding, "recover", [], (child) => child.send("first", "hello", 200)),
			).rejects.toThrow();
			expect(afterInterrupt).toBeGreaterThan(2);
			expect(repair.mock.calls.filter(([m]) => m !== "thread/read")).toEqual([
				...(timing === "after_ack" ? [] : [["turn/interrupt", { threadId: "child", turnId: "child-turn" }]]),
				["thread/backgroundTerminals/clean", { threadId: "child" }],
			]);
		} finally {
			socket.mockRestore();
			durable.mockRestore();
		}
	},
);
