import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as launch from "../../../src/codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { projectLegacyState } from "../../../src/core/session-activity";
import { assessCalibration, type RequestUsage } from "../../../src/hot-fork/cache";
import { nativeTaskCodex, requireMeasuredParent } from "../../../src/hot-fork/capability";
import { childShellExclusions } from "../../../src/hot-fork/codex";
import { completedParentRequest, createCodexTaskForkBinding } from "../../../src/hot-fork/parent-observation";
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
	it("以原生单请求为准，保留实际服务档位", () => {
		expect(completedParentRequest(transcript(), source)).toEqual({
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

it("真实摘要适配使用同代 socket、原生单次记录与生效配置，不恢复父线程", async () => {
	const dir = await mkdtemp(join(tmpdir(), "measured-native-source-"));
	const path = join(dir, "source.jsonl");
	const endpoint = {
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
