import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as launch from "../../../src/codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { projectLegacyState } from "../../../src/core/session-activity";
import { assessCalibration, type RequestUsage } from "../../../src/hot-fork/cache";
import {
	managedApplications,
	nativeTaskCodex,
	queryHotFork,
	requireMeasuredParent,
} from "../../../src/hot-fork/capability";
import { childShellExclusions } from "../../../src/hot-fork/codex";
import {
	completedParentRequest,
	createCodexTaskForkBinding,
	verifyControlVersion,
} from "../../../src/hot-fork/parent-observation";
import { readNativeToolProfile } from "../../../src/hot-fork/tool-profile";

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
	it("以原生单请求为准，保留实际服务档位", () => {
		expect(completedParentRequest(transcript(), source)).toEqual({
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
		const requireObserved = () =>
			requireMeasuredParent(
				{
					config: nativeTaskCodex,
					generation: 0,
					hostInstance: "instance",
					cacheExpiresAt: Date.now() + 60000,
					lastTurnRequestCount: 2,
					contextWindow: 258400,
					lastRequest: before,
					turnId: "completed",
					session: {
						thread: { id: "source" },
						model: nativeTaskCodex.model,
						modelProvider: "openai",
						approvalPolicy: "never",
						serviceTier: "default",
						runtimeWorkspaceRoots: ["/work"],
						sandbox: { type: "dangerFullAccess" },
						cwd: "/work",
						disabledPluginIds: [],
						reasoningEffort: "xhigh",
						approvalsReviewer: "user",
						activePermissionProfile: null,
					},
				},
				["tools", "continue"],
			);
		if (measured.status === "hit") expect(requireObserved().findings.cache).toBe("verified");
		else expect(requireObserved).toThrow("自然热读");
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
	for (const config of [
		{ ...upgrade, protocol: undefined },
		{ ...upgrade, tools: nativeTaskCodex.tools },
		{ ...upgrade, model: "other" },
		{ ...upgrade, route: "loopback" },
		{ ...upgrade, system: "custom" },
		{ ...upgrade, policy: "never" },
		{ ...upgrade, protocol: "turn_context.model" as const },
	])
		expect(queryHotFork(config).findings.cache).toBe("unknown");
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
	const binding = createCodexTaskForkBinding({
		workspaceId: "workspace",
		conversationSessionId: "task",
		directory: dir,
		signal: AbortSignal.timeout(30000),
		readSummary: async () => summary,
		handleChildRequest: vi.fn(),
	});
	try {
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
		const large = transcript();
		large.splice(4, 0, row("response_item", { type: "message", role: "assistant", text: "汉字🙂".repeat(860000) }));
		await writeFile(path, `${large.join("\n")}\n`);
		expect((await binding.read(port))?.observation.lastRequest.inputTokens).toBe(42445);
		await writeFile(path, `${transcript().join("\n")}\n`);
		config.features.plugins = true;
		await expect(binding.read(port)).rejects.toThrow("插件");
		config.features.plugins = false;
		thread.status.type = "active";
		await expect(binding.read(port)).rejects.toThrow();
		expect(await binding.readOwner?.()).toEqual(summary);
		thread.status.type = "idle";
		await writeFile(path, transcript().join("\n"));
		await expect(binding.read(port)).rejects.toThrow();
		guard.mockResolvedValue(null);
		expect(await binding.read(port)).toBeNull();
		expect(request.mock.calls.some(([m]) => m === "thread/resume" || m === "turn/start")).toBe(false);
	} finally {
		guard.mockRestore();
		await rm(dir, { recursive: true, force: true });
	}
});

it("应用目录只验证官方服务及工具名，不接受额外 MCP 或未知页", async () => {
	const app = {
		name: "codex_apps",
		httpOrigin: "https://chatgpt.com",
		runtimeStatus: "connected",
		tools: { synthetic: {} },
	};
	const request = vi.fn().mockResolvedValue({ data: [app], nextCursor: null });
	const profile = await readNativeToolProfile({ request }, "child", true);
	expect(profile).not.toBe(nativeTaskCodex.tools);
	expect(request).toHaveBeenCalledWith("mcpServerStatus/list", {
		threadId: "child",
		limit: 2,
		detail: "toolsAndAuthOnly",
	});
	request.mockResolvedValue({ data: [app], nextCursor: "next" });
	await expect(readNativeToolProfile({ request }, "child", true)).rejects.toThrow("MCP");
	request.mockResolvedValue({ data: [{ ...app, name: "separate" }] });
	await expect(readNativeToolProfile({ request }, "child", true)).rejects.toThrow("MCP");
});

it("工具目录查询未返回时 Stop 可立即结束等待", async () => {
	const control = new AbortController();
	const pending = readNativeToolProfile({ request: () => new Promise(() => {}) }, "child", true, control.signal);
	control.abort(new Error("stop-now"));
	await expect(pending).rejects.toThrow("stop-now");
});
