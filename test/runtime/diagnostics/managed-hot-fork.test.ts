import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as launch from "../../../src/codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { projectLegacyState } from "../../../src/core/session-activity";
import { assessCalibration, measureFirstRead, type RequestUsage } from "../../../src/hot-fork/cache";
import { managedApplications, nativeTaskCodex, queryHotFork } from "../../../src/hot-fork/capability";
import { childShellExclusions } from "../../../src/hot-fork/codex";
import {
	completedParentRequest,
	createCodexTaskForkBinding,
	ParentNotReadyError,
	verifyControlVersion,
} from "../../../src/hot-fork/parent-observation";
import { observedCatalogUpper, readNativeToolProfile } from "../../../src/hot-fork/tool-profile";

const source = {
	threadId: "test-parent",
	cwd: "/isolated",
	startedAt: 100,
	version: "0.172.0",
	provider: "openai",
	model: "gpt-6.3-astra",
	effort: "xhigh",
};
const names = [
	"list_threads",
	"list_archived_threads",
	"read_thread",
	"wait_threads",
	"set_thread_title",
	"set_thread_archived",
];
const meta = {
	id: source.threadId,
	thread_source: "user",
	source: "vscode",
	cli_version: source.version,
	model_provider: source.provider,
	originator: "codex-tui",
	cwd: source.cwd,
	runtime_workspace_roots: [source.cwd],
	dynamic_tools: [{ name: "codex_tui", tools: names.map((name) => ({ name })) }],
};
const base = {
	model: source.model,
	cwd: source.cwd,
	approval_policy: "never",
	approvals_reviewer: "user",
	permission_profile: { type: "disabled" },
	collaboration_mode: { mode: "default" },
	disabled_plugin_ids: [],
};
const settings = {
	...base,
	model_provider_id: "openai",
	service_tier: "default",
	runtime_workspace_roots: [source.cwd],
	reasoning_effort: source.effort,
};
const context = { ...base, turn_id: "completed", effort: "xhigh", sandbox_policy: { type: "danger-full-access" } };
const usage = { input_tokens: 42445, cached_input_tokens: 42355, output_tokens: 22 };
const row = (type: string, payload: unknown, at = 150) =>
	JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload });
const event = (type: string, extra: Record<string, unknown> = {}) => row("event_msg", { type, ...extra });
const meter = {
	thread_id: source.threadId,
	turn_id: "completed",
	response_id: "resp-A",
	usage,
	thread_token_usage: { input_tokens: 92222 },
};
function transcript() {
	return [
		row("session_meta", meta),
		event("thread_settings_applied", { thread_id: source.threadId, thread_settings: settings }),
		event("task_started", { turn_id: "completed" }),
		row("turn_context", context),
		row("token_usage_record", meter),
		event("token_count", { info: { model_context_window: 258400, last_token_usage: usage } }),
		event("task_complete", { turn_id: "completed" }),
	];
}
describe("受管 Codex 自然计量", () => {
	it("自动压缩计量早于回合上下文时只保留之后的请求", () => {
		const lines = transcript();
		const pre = {
			...meter,
			response_id: "compact-request",
			usage: { ...usage, input_tokens: 41040, cached_input_tokens: 0 },
		};
		const early = [
			row("token_usage_record", pre),
			event("token_count", { info: { model_context_window: 48000, last_token_usage: pre.usage } }),
		];
		lines.splice(3, 0, ...early, row("compacted", { replacement_history: [] }));
		expect(completedParentRequest(lines, source)).toMatchObject({
			generation: 1,
			lastTurnRequestCount: 2,
			contextWindow: 258400,
			responseId: "resp-A",
			lastRequest: { inputTokens: usage.input_tokens },
		});
		const noMarker = transcript();
		noMarker.splice(3, 0, ...early);
		expect(() => completedParentRequest(noMarker, source)).toThrow();
		const stale = [
			...transcript().slice(0, 3),
			...early,
			event("context_compacted"),
			row("turn_context", context),
			event("task_complete", { turn_id: "completed" }),
		];
		expect(() => completedParentRequest(stale, source)).toThrow();
	});
	it("同一轮中间切换协作模式，恢复配置也不能沿用计量", () => {
		const lines = transcript();
		const { collaboration_mode: _mode, ...partial } = context;
		lines[3] = row("turn_context", partial);
		lines.splice(
			5,
			0,
			event("thread_settings_applied", {
				thread_id: source.threadId,
				thread_settings: { ...settings, collaboration_mode: { mode: "plan" } },
			}),
			lines[1],
		);
		expect(() => completedParentRequest(lines, source)).toThrow(
			expect.objectContaining({ code: "parent_usage_unavailable", detail: expect.stringContaining("协作模式") }),
		);
	});
	it("只把相邻的压缩事件和记录合并为一代", () => {
		const lines = transcript();
		lines.splice(
			1,
			0,
			row("compacted", {}),
			event("task_complete", { turn_id: "not-current" }),
			event("context_compacted"),
		);
		expect(completedParentRequest(lines, source).generation).toBe(2);
	});
	it("绑定的启动版本探测缺失时仍核验原生握手，空字符串与冲突不能放行", () => {
		expect(verifyControlVersion({ serverVersion: "0.180.0" })).toBe("0.180.0");
		expect(() => verifyControlVersion({ serverVersion: "0.180.0" }, "")).toThrow("版本");
		expect(() => verifyControlVersion({})).toThrow("版本");
	});

	it("只认实际启动版本与当前连接，历史创建者可早于升级，PATH 与版本名单不参与", () => {
		expect(verifyControlVersion({ serverVersion: "0.180.0" }, "0.180.0")).toBe("0.180.0");
		expect(verifyControlVersion({ serverVersion: "0.199.1" }, "0.199.1")).toBe("0.199.1");
		for (const [launch, serverVersion] of [
			["0.172.0", "0.180.0"],
			["0.180.0", "0.172.0"],
			["", "0.180.0"],
			["0.180.0", undefined],
			["dev", "dev"],
		]) {
			expect(() => verifyControlVersion({ serverVersion }, launch)).toThrow("版本");
		}
		const lines = transcript();
		const { collaboration_mode: _mode, ...newContext } = context;
		lines[3] = row("turn_context", { ...newContext, comp_hash: "native" });
		lines[4] = row("token_usage_record", { ...meter, model: source.model });
		expect(completedParentRequest(lines, { ...source, version: "0.180.0" }).turnId).toBe("completed");
		lines[1] = event("thread_settings_applied", {
			thread_id: source.threadId,
			thread_settings: { ...settings, collaboration_mode: { mode: "plan" } },
		});
		expect(() => completedParentRequest(lines, source)).toThrow();
	});
	it("跨宿主、压缩代次及长工具回合只核对压缩后最新请求", () => {
		const lines = transcript();
		const complete = lines.pop();
		if (!complete) throw new Error("fixture");
		// 丢弃上个进程的旧计量，当前轮在自动压缩后可继续。
		lines.splice(
			1,
			0,
			row("event_msg", { type: "task_started", turn_id: "earlier" }, 10),
			event("turn_aborted"),
			row("compacted", { replacement_history: [] }),
			event("context_compacted"),
		);
		lines.push(row("compacted", { replacement_history: [] }), event("context_compacted"));
		expect(() => completedParentRequest([...lines, complete], source)).toThrow();
		for (let i = 1; i <= 250; i++) {
			const usageNow = { ...usage, input_tokens: 378133 + i, cached_input_tokens: 376000 + i };
			lines.push(
				row("token_usage_record", { ...meter, response_id: `request-${i}`, usage: usageNow }),
				event("token_count", { info: { model_context_window: 400000, last_token_usage: usageNow } }),
			);
		}
		lines.push(complete);
		expect(completedParentRequest(lines, source)).toMatchObject({
			generation: 2,
			responseId: "request-250",
			lastTurnRequestCount: 251,
			lastRequest: { inputTokens: 378383, cachedInputTokens: 376250 },
			contextWindow: 400000,
		});
		for (const k of [
			"thread_rolled_back",
			"thread_reverted",
			"conversation_reverted",
			"turn_aborted",
			"error",
			"context_compacted",
		])
			expect(() => completedParentRequest([...lines, event(k)], source)).toThrow();
	});
	it("未闭合的末轮可稍后重读，重叠开始的历史不能当成单纯落盘等待", () => {
		const pending = transcript().slice(0, -1);
		expect(() => completedParentRequest(pending, source)).toThrow(ParentNotReadyError);
		expect(() => completedParentRequest([...pending, event("task_started", { turn_id: "next" })], source)).toThrow(
			expect.objectContaining({ code: "parent_usage_unavailable" }),
		);
		for (const [header, code] of [
			[{ ...meta, cwd: "/other" }, "source_changed"],
			[{ ...meta, model_provider: "other" }, "route_not_measured"],
			[{ ...meta, dynamic_tools: [] }, "tools_not_measured"],
		] as const) {
			expect(() => completedParentRequest([row("session_meta", header), ...transcript().slice(1)], source)).toThrow(
				expect.objectContaining({ code }),
			);
		}
	});
	it("手动压缩本身没有父热读，下一正常轮重新核验配置与计量", () => {
		const lines = [
			...transcript(),
			event("task_started", { turn_id: "manual" }),
			row("compacted", { replacement_history: [] }),
			event("task_complete", { turn_id: "manual" }),
		];
		expect(() => completedParentRequest(lines, source)).toThrow();
		const next = transcript()
			.slice(1)
			.map((s) => s.replaceAll("completed", "new").replaceAll("resp-A", "resp-B"));
		expect(completedParentRequest([...lines, ...next], source)).toMatchObject({
			generation: 1,
			responseId: "resp-B",
			turnId: "new",
		});
	});
	it("旧会话头、跨代和缺创建时间不作为本次启动的同源配对证据", () => {
		for (const head of [
			row("session_meta", meta, source.startedAt - 1),
			row("session_meta", { ...meta, cli_version: "earlier" }),
			JSON.stringify({ type: "session_meta", payload: meta }),
		]) {
			const lines = transcript();
			lines[0] = head;
			expect(completedParentRequest(lines, source)).toMatchObject({
				createdThisLaunch: false,
				responseId: "resp-A",
			});
		}
	});
	it("以原生单请求为准，保留实际服务档位", () => {
		expect(completedParentRequest(transcript(), source)).toEqual({
			createdThisLaunch: true,
			generation: 0,
			responseId: "resp-A",
			protocol: "turn_context.model",
			turnId: "completed",
			finishedAt: 150,
			lastUsageAt: 150,
			lastTurnRequestCount: 1,
			contextWindow: 258400,
			lastRequest: { inputTokens: 42445, cachedInputTokens: 42355, outputTokens: 22 },
			serviceTier: "default",
		});
	});
	it("工具回合不累计读取", () => {
		const lines = transcript();
		const last = { ...usage, input_tokens: 43544 };
		lines.splice(
			6,
			0,
			row("token_usage_record", { ...meter, usage: last, response_id: "resp-B" }),
			event("token_count", { info: { model_context_window: 258400, last_token_usage: last } }),
		);
		expect(completedParentRequest(lines, source).lastRequest.inputTokens).toBe(last.input_tokens);
	});
	it.each([
		[0, row("session_meta", { ...meta, history_base: {} })],
		[0, row("session_meta", { ...meta, originator: "other" })],
		[0, row("session_meta", { ...meta, dynamic_tools: [...meta.dynamic_tools, { name: "fixture_read" }] })],
		[
			1,
			event("thread_settings_applied", {
				thread_id: source.threadId,
				thread_settings: { ...settings, service_tier: "priority" },
			}),
		],
		[2, row("event_msg", { type: "task_started", turn_id: "completed" }, 1)],
		[3, row("turn_context", { ...context, approval_policy: "on-request" })],
		[3, row("turn_context", { ...context, model: "other" })],
		[4, row("token_usage_record", { ...meter, turn_id: "obsolete" })],
		[4, row("token_usage_record", { ...meter, thread_id: "other" })],
		[
			5,
			event("token_count", {
				info: { model_context_window: 258400, last_token_usage: { ...usage, output_tokens: 34 } },
			}),
		],
		[5, row("token_usage_record", meter)],
		[6, event("task_complete", { turn_id: "other" })],
		[7, event("context_compacted")],
		[7, event("thread_rolled_back")],
		[7, event("task_started", { turn_id: "new" })],
		[7, "{"],
	] as const)("拒绝来源、配置或边界漂移（行 %i）", (index, replacement) => {
		const lines = transcript();
		lines[index] = replacement;
		expect(() => completedParentRequest(lines, source)).toThrow();
	});
});
it("核对两版非阻塞捕获原件，保留未锚定的反例，不把回环用量记为订阅热读", () => {
	const records = readFileSync("docs/measurement-evidence/hot-fork-codex-boundaries-compat.jsonl", "utf8")
		.trim()
		.split("\n")
		.map(
			(line) =>
				JSON.parse(line) as {
					kind: string;
					version: string;
					upgrade?: boolean;
					sameThread?: boolean;
					creator?: string;
					bound?: string;
					compact: {
						trigger: string;
						pinned?: boolean;
						retained: boolean;
						identityIsolated: boolean;
						childCompacted: boolean;
						hookCalls: number;
						handlerMs: number;
						forkMs: number;
						postMs: number;
					}[];
					branches: { calls: number; continued: boolean }[];
					cutoffs: { first: boolean; second: boolean; aborted: boolean }[];
				},
		);
	expect(records.some((x) => x.kind === "unpinned" && x.compact.some((c) => !c.retained))).toBe(true);
	for (const version of ["0.172.0", "0.180.0"]) {
		const samples = records.filter((x) => x.kind === "loopback" && x.version === version);
		expect(samples).toHaveLength(3);
		for (const sample of samples) {
			expect(sample.branches).toHaveLength(4);
			expect(sample.branches.every((b) => b.calls === 1 && b.continued)).toBe(true);
			expect(sample.cutoffs).toMatchObject([
				{ first: false, second: false, aborted: true },
				{ first: true, second: false, aborted: true },
			]);
			expect(sample.compact.map((c) => c.trigger)).toEqual(["manual", "auto"]);
			expect(
				sample.compact.every(
					(c) =>
						c.pinned &&
						c.hookCalls === 1 &&
						c.handlerMs < c.forkMs &&
						c.retained &&
						c.identityIsolated &&
						!c.childCompacted,
				),
			).toBe(true);
		}
		const late = records.find((x) => x.kind === "delayed-until-post" && x.version === version);
		expect(late?.compact.every((c) => c.forkMs >= c.postMs && c.retained)).toBe(true);
	}
	expect(records.find((x) => x.kind === "resume-upgrade")).toMatchObject({
		sameThread: true,
		creator: "0.172.0",
		bound: "0.180.0",
	});
	expect(records.filter((x) => x.kind === "managed-pair")).toHaveLength(3);
	for (const p of records.filter((x) => x.kind === "managed-pair"))
		expect(p).toMatchObject({
			sameParent: true,
			sameTools: true,
			independent: true,
			initialRequests: 0,
			toolCalls: 2,
			siblingContinued: true,
			extraIngests: 0,
		});
});
describe("工具隔离", () => {
	const config = (settings: object) => ({ config: { shell_environment_policy: settings } });
	it("保留已有排除项并屏蔽父任务身份", () => {
		const deny = childShellExclusions(config({ exclude: ["MAIN_ONLY"] }));
		expect(deny).toEqual(
			expect.arrayContaining([
				"MAIN_ONLY",
				"KANBAN_TASK_ID",
				"CLINE_KANBAN_TASK_ID",
				"KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID",
			]),
		);
		for (const key of [
			"KANBAN_*",
			"KANBAN_RUNTIME_PORT",
			"KANBAN_RVF_REVIEWER_SESSION",
			"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
		])
			expect(deny).not.toContain(key);
	});
	it.each([
		{ set: { KANBAN_TASK_ID: "source" } },
		{ set: { CODEX_THREAD_ID: "source" } },
		{ filters: [{}] },
		{ experimental_use_profile: true },
	])("拒绝可覆盖身份或语义未知的环境设置", (settings) => {
		expect(() => childShellExclusions(config(settings))).toThrow();
	});
});

it("默认工具目录四个首请求逐个核验，父热读不足者先拒绝", () => {
	interface RecordRow {
		role?: string;
		thread: string;
		parent?: string;
		child?: string;
		recalled?: boolean;
		childTool?: boolean;
		extraIngests?: number;
		inventory?: string;
		childInventory?: string;
		requests: RequestUsage[];
	}
	const load = (tag: string) =>
		readFileSync(`docs/measurement-evidence/hot-fork-codex-0.172.0-${tag}.jsonl`, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as RecordRow);
	const empty = load("starting").find((x) => x.role === "empty")?.requests[0];
	if (!empty) throw Error("缺少空历史");
	const all = [...load("native"), ...load("controls")];
	const outcomes = [];
	expect(all.filter((r) => r.childInventory)).toHaveLength(4);
	for (const row of all)
		if (row.inventory || row.childInventory) expect(row.inventory ?? row.childInventory).toBe(nativeTaskCodex.tools);
	for (const x of all.filter((r) => r.role === "first")) {
		const proof = all.find((r) => r.child === x.thread && r.childTool);
		if (!proof) throw Error("缺少工具证据");
		expect(proof.extraIngests).toBe(0);
		const parent = (role: string) => {
			const sampled = all.find((r) => r.role === role && r.thread === proof.parent);
			if (!sampled) throw Error("无父对照");
			expect(sampled.requests).toHaveLength(role === "before" ? 2 : 1);
			return sampled.requests[sampled.requests.length - 1];
		};
		const before = parent("before");
		const measured = assessCalibration({
			empty,
			before,
			seed: parent("seed"),
			after: parent("after"),
			first: x.requests[0],
			recalled: proof.recalled === true,
		});
		outcomes.push(measured.status);
		// 旧证据只有名字摘要，单独重算热度；不能用它替代当前的完整声明。
		const coverage = measureFirstRead(before, empty.inputTokens, before.inputTokens).coverage;
		expect(coverage >= 0.9).toBe(measured.status === "hit");
		expect(queryHotFork(nativeTaskCodex).findings.cache).toBe("unknown");
	}
	expect(outcomes).toEqual(["hit", "unknown", "hit", "hit"]);
});

it("重算受管订阅三组证据，仅依据实际协议、工具和生效配置匹配", () => {
	type Entry = {
		role?: string;
		observed?: string;
		thread?: string;
		requests?: RequestUsage[];
		inventory?: string;
		childInventory?: string;
		protocol?: string;
		window?: number;
		version?: string;
		control?: string;
		parent?: string;
		child?: string;
		recalled?: boolean;
		childTool?: boolean;
		extraIngests?: number;
	};
	const capability = queryHotFork(managedApplications);
	const rows = readFileSync(`docs/measurement-evidence/${capability.evidence}`, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Entry);
	const empty = rows.find((row) => row.role === "empty")?.requests?.[0];
	if (!empty) throw Error("缺少同配置空历史对照");
	expect(capability.calibration?.upper).toBe(empty.inputTokens);
	for (const row of rows) {
		if (row.inventory || row.childInventory)
			expect(row.inventory ?? row.childInventory).toBe(managedApplications.tools);
		if (row.version) expect(row.version.replace("codex-cli ", "")).toBe(capability.calibration?.measuredVersion);
		if (row.protocol) expect(row.protocol).toBe(managedApplications.protocol);
	}
	const cold: number[] = [];
	for (const proof of rows.filter((row) => row.childTool)) {
		expect(proof.parent).not.toBe(proof.child);
		expect(proof.extraIngests).toBe(0);
		const last = (role: string, thread = proof.parent) => {
			const r = rows.find((row) => row.thread === thread && row.role === role)?.requests;
			if (!r?.length) throw Error("缺少独立单次请求");
			return r[r.length - 1];
		};
		const before = last("before");
		const requests = rows.find((row) => row.thread === proof.child && row.role === "first")?.requests;
		if (!requests || requests.length !== 2) throw Error("需要首轮工具证据");
		const checked = assessCalibration({
			empty,
			seed: last("seed"),
			before,
			after: last("after"),
			first: requests[0],
			recalled: proof.recalled === true,
		});
		expect(checked.status).toBe("hit");
		cold.push(requests[0].inputTokens - requests[0].cachedInputTokens);
	}
	expect(cold).toEqual([108, 85, 85]);
	expect(rows.filter((row) => row.childInventory)).toHaveLength(3);
	expect(rows.filter((row) => row.role === "continue")).toHaveLength(1);
	// 模拟将来版本仍满足相同的连接、工具和计量协议；仅报版本号不签发资格。
	const upgrade = { ...managedApplications, version: "0.199.0" };
	expect(queryHotFork(upgrade).calibration?.measuredVersion).toBe("0.180.0");
	expect(queryHotFork({ ...upgrade, protocol: "turn_context.model" }).findings.cache).toBe("verified");
	expect(queryHotFork({ ...upgrade, tools: nativeTaskCodex.tools }).findings.cache).toBe("verified");
	expect(capability.findings.pair).toBe("unknown");
	for (const config of [
		{ ...upgrade, protocol: undefined },
		{ ...upgrade, tools: "custom" },
		{ ...upgrade, model: "other" },
		{ ...upgrade, route: "loopback" },
		{ ...upgrade, system: "custom" },
		{ ...upgrade, policy: "never" },
		{ ...upgrade, toolDeclaration: undefined },
	])
		expect(queryHotFork(config).findings.cache).toBe("unknown");
});

it("两个版本的官方应用目录、压缩对照与复用原件可以复算", () => {
	const catalog = readFileSync("docs/measurement-evidence/hot-fork-codex-apps-catalog.jsonl", "utf8")
		.trim()
		.split("\n")
		.map(
			(x) =>
				JSON.parse(x) as {
					version: string;
					inventory: string;
					declaration: string;
					secondDeclaration: string;
					modelRequests: number;
				},
		);
	expect(catalog.map((x) => x.version).sort()).toEqual(["0.172.0", "0.180.0"]);
	for (const row of catalog) {
		expect(row).toMatchObject({
			modelRequests: 0,
			inventory: managedApplications.tools,
			declaration: managedApplications.toolDeclaration,
			secondDeclaration: managedApplications.toolDeclaration,
		});
	}
	const records = readFileSync("docs/measurement-evidence/hot-fork-codex-recovery.jsonl", "utf8")
		.trim()
		.split("\n")
		.map(
			(x) =>
				JSON.parse(x) as {
					kind: string;
					bytes: number;
					firstMs: number;
					unchangedMs: number;
					version: string;
					mode: string;
					input: number;
					output: number;
					override: number | null;
					window: number;
					profile: string;
				},
		);
	const times = records.filter((x) => x.kind === "synthetic-reuse");
	expect(times).toHaveLength(3);
	for (const row of times) {
		expect(row.bytes).toBeGreaterThan(32 * 1024 * 1024);
		expect(row.firstMs).toBeGreaterThan(0);
		expect(row.unchangedMs).toBeGreaterThanOrEqual(0);
		expect(row).toMatchObject({ sameDigest: true });
	}
	for (const version of ["0.172.0", "0.180.0"]) {
		const managed = records.filter((row) => row.kind === "managed" && row.version === `codex-cli ${version}`);
		expect(managed).toHaveLength(2);
		for (const row of managed) {
			expect(row).toMatchObject({
				generation: 1,
				compacted: false,
				parentUnchanged: true,
				retained: true,
				extraIngests: 0,
				captureRequests: 0,
			});
			if (row.mode === "auto") {
				expect(row.override).toBe(row.input + row.output + 8192);
				expect(row.override).toBeLessThanOrEqual(row.window);
			} else expect(row.override).toBeNull();
		}
		const controls = records.filter((row) => row.kind === "control" && row.version === version);
		expect(controls).toMatchObject([
			{ adjust: false, compacted: true, retained: false, hooks: 1 },
			{ adjust: true, compacted: false, retained: true, hooks: 0 },
		]);
		const edges = records.filter(
			(row) => row.kind === "window" && row.profile === "--implicit-window" && row.version === version,
		);
		expect(edges).toMatchObject([
			{ adjust: false, compacted: true, retained: false },
			{ adjust: true, compacted: true, retained: false },
		]);
	}
});

it("真实摘要适配使用同代 socket、原生单次记录与生效配置，不恢复父线程", async () => {
	const dir = await mkdtemp(join(tmpdir(), "measured-native-source-"));
	const path = join(dir, "source.jsonl");
	const endpoint = {
		cliVersion: source.version,
		workspaceId: "workspace",
		conversationSessionId: "task",
		runtimeSessionIncarnationId: "host",
		socketPath: join(dir, "s"),
	};
	const facets = { liveness: "live", turnOwner: "user", userTurnKind: "review" } as const;
	const summary: RuntimeTaskSessionSummary = {
		taskId: "task",
		...facets,
		state: projectLegacyState(facets),
		agentId: "codex",
		runtimeSessionIncarnationId: "host",
		workspacePath: source.cwd,
		startedAt: source.startedAt,
		pid: 1,
		updatedAt: 160,
		lastOutputAt: 160,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		codexNativeSessionControlEndpoint: endpoint,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "codex",
			nativeSessionId: source.threadId,
			observedAt: 120,
			transcriptPath: path,
		},
		lastAgentConversationPromptCacheReferenceObservation: {
			observedAtMs: 130,
			evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
		},
	};
	const config = {
		features: { apps: false, plugins: false, remote_plugin: false, hooks: true },
		plugins: {},
		mcp_servers: {},
		tools: null,
		instructions: null,
		model_instructions_file: null,
		developer_instructions: null,
		openai_base_url: null,
		chatgpt_base_url: "https://chatgpt.com/backend-api/",
		web_search: null,
		service_tier: null,
		default_permissions: null,
		profile: null,
		model_provider: "openai",
		shell_environment_policy: { set: null, include_only: null },
		model_providers: {},
	};
	const thread = {
		id: source.threadId,
		path,
		cwd: source.cwd,
		model: source.model,
		reasoningEffort: source.effort,
		modelProvider: "openai",
		ephemeral: false,
		forkedFromId: null,
		status: { type: "idle" },
		originator: "codex-tui",
	};
	const request = vi.fn(async (method: string) => {
		switch (method) {
			case "thread/loaded/list":
				return { data: [source.threadId], nextCursor: null };
			case "thread/read":
				return { thread };
			case "config/read":
				return { config };
			case "mcpServerStatus/list":
				return { data: [] };
			case "account/read":
				return { account: { type: "chatgpt" } };
			default:
				throw Error(method);
		}
	});
	const port = { serverVersion: "0.172.0", request };
	const guard = vi
		.spyOn(launch, "readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification")
		.mockResolvedValue(endpoint);
	const makeBinding = () =>
		createCodexTaskForkBinding({
			workspaceId: "workspace",
			conversationSessionId: "task",
			directory: dir,
			signal: AbortSignal.timeout(30000),
			readSummary: async () => summary,
			handleChildRequest: vi.fn(),
		});
	const binding = makeBinding();
	try {
		if (process.env.KANBAN_HOT_FORK_READ_BENCHMARK === "1") {
			const data = transcript();
			const record = row("response_item", { type: "message", role: "assistant", text: "中".repeat(32768) });
			data.splice(4, 0, ...Array.from({ length: 343 }, () => record));
			const file = `${data.join("\n")}\n`;
			await writeFile(path, file);
			for (let i = 0; i < 3; i++) {
				const sample = makeBinding();
				const start = performance.now(),
					first = await sample.read(port),
					middle = performance.now(),
					again = await sample.read(port);
				const end = performance.now();
				expect(again?.observation.transcriptDigest).toEqual(first?.observation.transcriptDigest);
				expect(first?.observation.responseId).toBe("resp-A");
				process.stdout.write(
					`${JSON.stringify({ kind: "synthetic-reuse", bytes: Buffer.byteLength(file), firstMs: Math.round(middle - start), unchangedMs: Math.round(end - middle), sameDigest: true })}\n`,
				);
			}
		}
		await writeFile(path, `${transcript().join("\n")}\n`);
		const current = await binding.read(port);
		expect(current?.observation).toMatchObject({
			turnId: "completed",
			hostInstance: "host",
			lastRequest: { cachedInputTokens: 42355 },
			lastTurnRequestCount: 1,
			contextWindow: 258400,
		});
		await expect(binding.read({ ...port, serverVersion: "new" })).rejects.toThrow("版本");
		for (const [overrides, code] of [
			[{ instructions: "custom" }, "guidance_not_measured"],
			[{ openai_base_url: "https://example.invalid" }, "route_not_measured"],
			[{ model_provider: "other" }, "route_not_measured"],
			[{ shell_environment_policy: { ...config.shell_environment_policy, filters: ["*"] } }, "tools_not_measured"],
			[{ default_permissions: "other" }, "capability_unavailable"],
		] as const) {
			const changed = {
				...port,
				request: async (method: string) =>
					method === "config/read" ? { config: { ...config, ...overrides } } : port.request(method),
			};
			await expect(binding.read(changed)).rejects.toMatchObject({ code });
		}
		// 单轮总量大于 8 MiB，单行恰好 8 MiB 仍可解码。长度含多字节正文，不含 LF。
		const maxBytes = 8 * 1024 * 1024;
		const prefix = row("response_item", { type: "message", role: "assistant", text: "汉字🙂".repeat(420000) });
		const exact = prefix + " ".repeat(maxBytes - Buffer.byteLength(prefix));
		const large = transcript();
		large.splice(4, 0, prefix, exact);
		await writeFile(path, `${large.join("\n")}\n`);
		expect((await binding.read(port))?.observation.lastRequest.inputTokens).toBe(42445);
		const overflow = { code: "history_record_too_large", message: "父转录单条记录超过 8 MiB" };
		const listCount = () => request.mock.calls.filter(([method]) => method === "mcpServerStatus/list").length;
		const previous = listCount();
		const tooLarge = `${exact} `;
		// 超限不能跳行继续，不能丢掉末尾半行，也不应再尝试取工具目录。
		const bad = transcript();
		bad.splice(4, 0, tooLarge);
		expect(() => completedParentRequest(bad, source)).toThrow(expect.objectContaining(overflow));
		await writeFile(path, `${bad.join("\n")}\n`);
		await expect(binding.read(port)).rejects.toMatchObject(overflow);
		await writeFile(path, `${transcript().join("\n")}\n${tooLarge}`);
		await expect(binding.read(port)).rejects.toMatchObject(overflow);
		// session_meta 有单独的流式预读路径；被过滤掉的 base_instructions 也要计字节。
		const hugeHeader = row("session_meta", { ...meta, base_instructions: { text: "x".repeat(maxBytes) } });
		await writeFile(path, `${hugeHeader}\n`);
		await expect(binding.read(port)).rejects.toMatchObject(overflow);
		await writeFile(path, hugeHeader);
		await expect(binding.read(port)).rejects.toMatchObject(overflow);
		// 白名单字段的元数据预算不能抢在原始行限长前报错。
		await writeFile(path, `${row("session_meta", { ...meta, title: "x".repeat(maxBytes) })}\n`);
		await expect(binding.read(port)).rejects.toMatchObject(overflow);
		expect(listCount()).toBe(previous);
		const boundary = transcript();
		boundary[0] += " ".repeat(maxBytes - Buffer.byteLength(boundary[0]));
		await writeFile(path, `${boundary.join("\n")}\n`);
		expect((await binding.read(port))?.observation.turnId).toBe("completed");
		await writeFile(path, `${transcript().join("\n")}\n`);
		config.features.plugins = true;
		await expect(binding.read(port)).rejects.toMatchObject({
			code: "tools_not_measured",
			message: expect.stringContaining("插件"),
		});
		config.features.plugins = false;
		thread.status.type = "active";
		await expect(binding.read(port)).rejects.toThrow();
		expect(await binding.readOwner?.()).toEqual(summary);
		thread.status.type = "idle";
		await writeFile(path, transcript().join("\n"));
		await expect(binding.read(port)).rejects.toThrow();
		// 同一会话的 paginated 祖先可跨越一个进行中回合，父段的截止点之后不属于当前历史。
		const nativeId = "01a10000-0000-7000-8000-000000000000";
		const pageId = "01a10001-0000-7000-8000-000000000000";
		const pages = join(dir, "sessions", "2026", "12", "31");
		await mkdir(pages, { recursive: true });
		const parentPath = join(pages, `rollout-parent-${nativeId}.jsonl`);
		const currentPath = join(pages, `rollout-current-${nativeId}_${pageId}.jsonl`);
		const header = { ...meta, id: nativeId, history_mode: "paginated" };
		const records = transcript().map((s) => s.replaceAll(source.threadId, nativeId));
		const ancestor = [row("session_meta", header), row("compacted", {}), ...records.slice(1, 4)];
		const bytes = `${ancestor.join("\n")}\n`;
		const base = {
			thread_id: nativeId,
			end_byte_offset: Buffer.byteLength(bytes),
			end_ordinal_exclusive: ancestor.length,
		};
		const currentSegment = (history_base: object) =>
			[row("session_meta", { ...header, history_base }), ...records.slice(4), ""].join("\n");
		await writeFile(parentPath, `${bytes + row("compacted", {})}\n`);
		await writeFile(currentPath, currentSegment(base));
		const original = summary.agentNativeConversationSessionIdentity;
		if (!original) throw Error("identity");
		summary.agentNativeConversationSessionIdentity = {
			...original,
			nativeSessionId: nativeId,
			transcriptPath: currentPath,
		};
		const paginated = {
			...port,
			request: async (method: string) => {
				if (method === "thread/loaded/list") return { data: [nativeId], nextCursor: null };
				if (method === "thread/read") return { thread: { ...thread, id: nativeId, path: currentPath } };
				return request(method);
			},
		};
		const split = await binding.read(paginated);
		expect(split?.observation).toMatchObject({ generation: 1, turnId: "completed", responseId: "resp-A" });
		const digest = split?.observation.transcriptDigest;
		expect(digest).toMatch(/^[0-9a-f]{64}$/);
		if (split) split.observation.lastRequest.inputTokens = 1;
		expect((await binding.read(paginated))?.observation.lastRequest.inputTokens).toBe(usage.input_tokens);
		await writeFile(parentPath, `${bytes.replace('"disabled"', '"forbidXX"') + row("compacted", {})}\n`);
		await expect(binding.read(paginated)).rejects.toThrow();
		await writeFile(parentPath, `${bytes}\n`);
		await writeFile(currentPath, currentSegment({ ...base, end_ordinal_exclusive: base.end_ordinal_exclusive - 1 }));
		await expect(binding.read(paginated)).rejects.toThrow("分片");
		await writeFile(
			currentPath,
			`${currentSegment(base) + row("session_meta", { ...header, history_base: base })}\n`,
		);
		await expect(binding.read(paginated)).rejects.toThrow();
		await writeFile(
			parentPath,
			`${row("session_meta", { ...header, base_instructions: { text: "x".repeat(maxBytes) } })}\n`,
		);
		await writeFile(currentPath, currentSegment(base));
		await expect(binding.read(paginated)).rejects.toMatchObject(overflow);
		const longAncestor = `${bytes + tooLarge}\n`;
		await writeFile(parentPath, longAncestor);
		await writeFile(
			currentPath,
			currentSegment({
				...base,
				end_byte_offset: Buffer.byteLength(longAncestor),
				end_ordinal_exclusive: base.end_ordinal_exclusive + 1,
			}),
		);
		await expect(binding.read(paginated)).rejects.toMatchObject(overflow);
		// 同一个物理父段的无关尾部不在当前会话来源之内。
		await writeFile(currentPath, currentSegment(base));
		expect((await binding.read(paginated))?.observation.transcriptDigest).toBe(digest);
		guard.mockResolvedValue(null);
		expect(await binding.read(port)).toBeNull();
		expect(request.mock.calls.some(([m]) => m === "thread/resume" || m === "turn/start")).toBe(false);
	} finally {
		guard.mockRestore();
		await rm(dir, { recursive: true, force: true });
	}
});

it("自然上界仅接受声明就绪之后、再次观测之前的独立父请求，不共用旧代最小值", () => {
	const owner = "suite-owner";
	const record = { input: 27000, at: 100 };
	expect(observedCatalogUpper(owner, "app", record, 101)).toBeUndefined();
	expect(observedCatalogUpper(owner, "app", record, 150)).toBeUndefined();
	expect(observedCatalogUpper(owner, "app", { ...record, at: 125 }, 201)).toBe(27000);
	expect(observedCatalogUpper(owner, "different-schema", { ...record, at: 160 }, 220)).toBeUndefined();
	expect(observedCatalogUpper("another", "different-schema", { ...record, at: 218 }, 240)).toBeUndefined();
});
it("热窗边界前后都允许一次就绪响应，无响应时归入过期，非法时间不查目录", async () => {
	const request = vi.fn(async () => {
		await new Promise((r) => setTimeout(r, 20));
		return {
			data: [
				{
					name: "codex_apps",
					httpOrigin: "https://chatgpt.com",
					runtimeStatus: "connected",
					tools: { example: {} },
				},
			],
		};
	});
	for (const invalid of [NaN, Infinity]) {
		await expect(readNativeToolProfile({ request }, "parent", true, undefined, invalid)).rejects.toMatchObject({
			code: "cache_expired",
		});
	}
	expect(request).not.toHaveBeenCalled();
	expect(
		(await readNativeToolProfile({ request }, "parent", true, undefined, Date.now() + 1)).declaration,
	).toBeTruthy();
	expect(request).toHaveBeenCalledTimes(1);
	const hung = vi.fn(() => new Promise<unknown>(() => {}));
	await Promise.all(
		[Date.now() - 1, Date.now() + 2].map((expires) =>
			expect(readNativeToolProfile({ request: hung }, "parent", true, undefined, expires)).rejects.toMatchObject({
				code: "cache_expired",
			}),
		),
	);
	expect(hung).toHaveBeenCalledTimes(2);
});
it("父目录正在启动时只查一次，下一次观察可用；子线程等待保持独立", async () => {
	const app = { name: "codex_apps", httpOrigin: "https://chatgpt.com", runtimeStatus: "starting", tools: {} };
	const ready = { data: [{ ...app, runtimeStatus: "connected", tools: { tool: {} } }] };
	const request = vi
		.fn()
		.mockResolvedValueOnce({ data: [app] })
		.mockResolvedValue(ready);
	const expires = Date.now() + 60000;
	await expect(readNativeToolProfile({ request }, "parent", true, undefined, expires)).rejects.toBeInstanceOf(
		ParentNotReadyError,
	);
	expect(request).toHaveBeenCalledTimes(1);
	const current = await readNativeToolProfile({ request }, "parent", true, undefined, expires);
	request.mockClear().mockResolvedValueOnce({ data: [app] });
	expect(await readNativeToolProfile({ request }, "child", true)).toEqual(current);
	expect(request).toHaveBeenCalledTimes(2);
});
it("单次目录查询允许暖来源在调用方释放扫表后继续，热窗边界两侧仍有相同下限", async () => {
	const clock = vi.spyOn(Date, "now").mockReturnValue(30000);
	const signals = vi.spyOn(AbortSignal, "timeout");
	const request = vi.fn().mockResolvedValue({ data: [] });
	try {
		for (const [ttl, limit] of [
			[-1, 1000],
			[2, 1000],
			[1800, 1800],
			[60000, 4000],
		]) {
			await readNativeToolProfile({ request }, "parent", false, undefined, 30000 + ttl);
			expect(signals).toHaveBeenLastCalledWith(limit);
		}
		expect(request).toHaveBeenCalledTimes(4);
	} finally {
		signals.mockRestore();
		clock.mockRestore();
	}
});
it("父目录无响应时有独立的时限，外部 Stop 的原因优先", async () => {
	const deadline = new AbortController();
	const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
	try {
		const request = vi.fn(() => new Promise<unknown>(() => {}));
		const hung = readNativeToolProfile({ request }, "parent", true, undefined, Date.now() + 60000);
		deadline.abort();
		await expect(hung).rejects.toBeInstanceOf(ParentNotReadyError);
		expect(request).toHaveBeenCalledTimes(1);
		const stop = new AbortController();
		const pending = readNativeToolProfile({ request }, "parent", true, stop.signal, Date.now() + 60000);
		stop.abort(Error("explicit-stop"));
		await expect(pending).rejects.toThrow("explicit-stop");
	} finally {
		timer.mockRestore();
	}
});

it("热窗过期可以读取已就绪的应用目录，不为尚在启动的目录延长资格", async () => {
	const app = {
		name: "codex_apps",
		httpOrigin: "https://chatgpt.com",
		runtimeStatus: "connected",
		tools: { example: {} },
	};
	const request = vi.fn().mockResolvedValue({ data: [app] });
	expect((await readNativeToolProfile({ request }, "child", true, undefined, 10)).declaration).toBeTruthy();
	request.mockResolvedValue({ data: [{ ...app, runtimeStatus: "starting" }] });
	await expect(readNativeToolProfile({ request }, "child", true, undefined, 10)).rejects.toMatchObject({
		code: "cache_expired",
	});
	expect(request).toHaveBeenCalledTimes(2);
});
it("应用目录仅接受官方服务并核验声明，不接受额外 MCP 或未知页", async () => {
	const app = {
		name: "codex_apps",
		httpOrigin: "https://chatgpt.com",
		runtimeStatus: "connected",
		tools: { synthetic: {} },
	};
	const request = vi.fn().mockResolvedValue({ data: [app], nextCursor: null });
	const profile = await readNativeToolProfile({ request }, "child", true);
	expect(profile.tools).not.toBe(nativeTaskCodex.tools);
	expect(profile.declaration).toMatch(/^[a-f0-9]{64}$/);
	expect(request).toHaveBeenCalledWith("mcpServerStatus/list", {
		threadId: "child",
		limit: 2,
		detail: "toolsAndAuthOnly",
	});
	request.mockResolvedValue({ data: [{ ...app, tools: { synthetic: { description: "different" } } }] });
	const drift = await readNativeToolProfile({ request }, "child", true);
	expect(drift.tools).toBe(profile.tools);
	expect(drift.declaration).not.toBe(profile.declaration);
	for (const data of [[], [{ ...app, runtimeStatus: "notStarted" }]]) {
		request.mockClear().mockResolvedValue({ data });
		await expect(readNativeToolProfile({ request }, "child", true)).rejects.toThrow("实际应用注册");
		expect(request).toHaveBeenCalledTimes(1);
		request.mockClear();
		await expect(readNativeToolProfile({ request }, "parent", true, undefined, Date.now() + 60000)).rejects.toThrow(
			"实际应用注册",
		);
		expect(request).toHaveBeenCalledTimes(1);
	}
	request.mockResolvedValue({ data: [app], nextCursor: "next" });
	await expect(readNativeToolProfile({ request }, "child", true)).rejects.toMatchObject({
		code: "tools_not_measured",
	});
	request.mockResolvedValue({ data: [{ ...app, name: "separate" }] });
	await expect(readNativeToolProfile({ request }, "child", true)).rejects.toThrow("MCP");
});

it("工具目录查询未返回时 Stop 可立即结束等待", async () => {
	const control = new AbortController();
	const pending = readNativeToolProfile({ request: () => new Promise(() => {}) }, "child", true, control.signal);
	control.abort(new Error("stop-now"));
	await expect(pending).rejects.toThrow("stop-now");
});
