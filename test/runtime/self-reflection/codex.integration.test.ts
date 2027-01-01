import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer } from "ws";
import { managedCodex } from "../../../src/hot-fork/capability";
import { HotForkRejection } from "../../../src/hot-fork/rejection";
import * as toolProfile from "../../../src/hot-fork/tool-profile";
import * as analysis from "../../../src/self-reflection/analysis";
import { codexReflectionProvider } from "../../../src/self-reflection/codex";
import { ReflectionRunner } from "../../../src/self-reflection/runner";
import { ReflectionService } from "../../../src/self-reflection/service";
import { ReflectionStore } from "../../../src/self-reflection/store";
import { getRuntimeHomePath } from "../../../src/state/runtime-home-path";
import { pilot, prepareWorkspace, provider, request, scope, summary } from "./fixture";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

// 真实控制 socket 和原生适配器，app-server 与计量均为桩，不连接真实账户。
async function setup(variation: string) {
	const root = await mkdtemp("/tmp/kanban-reflection-");
	vi.stubEnv("HOME", root);
	prepareWorkspace();
	const socketPath = join(root, "s");
	const parent = summary(),
		incarnation = parent.runtimeSessionIncarnationId;
	if (!incarnation) throw Error("fixture");
	if (variation === "native-chat" || variation === "stale-endpoint")
		parent.sessionTransport = "codex_app_server_subprocess";
	if (variation === "switch-transport") parent.sessionTransport = "pty_terminal";
	const now = Date.now();
	let live = parent;
	if (variation === "advance")
		vi.spyOn(analysis, "sampled").mockImplementation((_id, purpose) => purpose === "supplement");
	parent.workspacePath = root;
	if (variation === "alias") {
		const alias = join(root, "workspace-link");
		await symlink(root, alias, "dir");
		parent.workspacePath = alias;
	}
	parent.codexNativeSessionControlEndpoint = {
		socketPath,
		cliVersion: variation === "resumed" ? "0.180.0" : "0.172.0",
		workspaceId: scope,
		conversationSessionId: parent.taskId,
		runtimeSessionIncarnationId: incarnation,
	};
	const path = join(root, "rollout-parent.jsonl");
	parent.agentNativeConversationSessionIdentity = {
		sourceAgentId: "codex",
		nativeSessionId: "parent",
		transcriptPath: path,
		observedAt: now - 5000,
	};
	parent.lastAgentConversationPromptCacheReferenceObservation = {
		observedAtMs: now - 5000,
		evidenceKind: "main_agent_conversation_request_processing_cache_reference_estimate",
	};
	parent.agentSessionRuntimeReclamationEligibleAt = now + 60000;
	const row = (type: string, payload: Record<string, unknown>) =>
		JSON.stringify({ timestamp: new Date(now - 4000).toISOString(), type, payload });
	if (variation !== "unowned") {
		const dir = join(getRuntimeHomePath(), "codex-native-session-control-host-launches", incarnation);
		await mkdir(dir, { recursive: true });
		const owner = async (path: string) => {
			const meta = await lstat(path, { bigint: true });
			return { path, device: String(meta.dev), inode: String(meta.ino) };
		};
		await writeFile(
			join(dir, "launch-specification.json"),
			JSON.stringify({
				schemaVersion: 1,
				endpoint: parent.codexNativeSessionControlEndpoint,
				codexBinary: "fixture",
				codexTuiArguments: [],
				appServerRootArguments: [],
				workingDirectoryPath: root,
				ownedLaunchDirectory: await owner(dir),
				ownedSocketDirectory: await owner(root),
			}),
		);
	}
	const inputTokens = 41432,
		cachedInputTokens = variation === "cold" ? 0 : inputTokens - 83;
	const usage = { input_tokens: inputTokens, cached_input_tokens: cachedInputTokens, output_tokens: 4 };
	const tools = [
		"list_threads",
		"list_archived_threads",
		"read_thread",
		"wait_threads",
		"set_thread_title",
		"set_thread_archived",
	];
	const settings = {
		model: "gpt-6.3-astra",
		cwd: root,
		approval_policy: "never",
		approvals_reviewer: "user",
		permission_profile: { type: "disabled" },
		collaboration_mode: { mode: "default" },
		disabled_plugin_ids: [],
	};
	const records = [
		row("session_meta", {
			id: "parent",
			...(variation === "previous-launch" ? { timestamp: new Date(now - 9_000_000).toISOString() } : {}),
			source: "vscode",
			thread_source: "user",
			originator: "codex-tui",
			cwd: root,
			cli_version: "0.172.0",
			model_provider: "openai",
			runtime_workspace_roots: [root],
			dynamic_tools: variation === "dynamic" ? [] : [{ name: "codex_tui", tools: tools.map((name) => ({ name })) }],
		}),
		row("event_msg", {
			type: "thread_settings_applied",
			thread_id: "parent",
			thread_settings: {
				...settings,
				model_provider_id: "openai",
				runtime_workspace_roots: [root],
				service_tier: "default",
				reasoning_effort: "xhigh",
			},
		}),
		row("event_msg", { type: "task_started", turn_id: "last" }),
		row("turn_context", {
			...settings,
			turn_id: "last",
			effort: "xhigh",
			sandbox_policy: { type: "danger-full-access" },
		}),
		...(variation === "resumed"
			? [
					row("compacted", {}),
					row("event_msg", { type: "context_compacted" }),
					...Array.from({ length: 16 }, (_, i) =>
						row("token_usage_record", {
							turn_id: "last",
							thread_id: "parent",
							response_id: `earlier-${i}`,
							usage,
						}),
					),
				]
			: []),
		row("response_item", {
			type: "message",
			role: "assistant",
			content: variation === "oversized" ? [{ type: "output_text", text: "x".repeat(8 * 1024 * 1024) }] : [],
		}),
		row("token_usage_record", { turn_id: "last", thread_id: "parent", response_id: "res", usage }),
		row("event_msg", {
			type: "token_count",
			info: { last_token_usage: usage, model_context_window: variation === "full" ? 49000 : 128000 },
		}),
		row("event_msg", { type: "token_count", info: null }),
		row("event_msg", { type: "task_complete", turn_id: "last", error: variation === "failed" ? "cancelled" : null }),
	];
	await writeFile(path, `${records.join("\n")}\n`);
	if (variation === "native-chat") {
		delete parent.codexNativeSessionControlEndpoint;
		parent.agentNativeConversationSessionIdentity.transcriptPath = null;
	}
	let continueTools: (() => void) | undefined;
	const calls: { method: string; params: Record<string, unknown> }[] = [];
	const server = createServer();
	const sockets = new WebSocketServer({ server });
	const profile = {
		model: "gpt-6.3-astra",
		modelProvider: "openai",
		reasoningEffort: "xhigh",
		serviceTier: "default",
		approvalPolicy: "never",
		approvalsReviewer: "user",
		sandbox: { type: "dangerFullAccess" },
		activePermissionProfile: null,
		cwd: root,
		runtimeWorkspaceRoots: [root],
		disabledPluginIds: [],
		collaborationMode: { mode: "default" },
		instructionSources: [],
	};
	sockets.on("connection", (socket) =>
		socket.on("message", (raw) => {
			const r = JSON.parse(raw.toString()) as { id?: number; method: string; params: Record<string, unknown> };
			if (!r.id) return;
			calls.push(r);
			const result = (value: unknown) => socket.send(JSON.stringify({ id: r.id, result: value }));
			const portVersion = variation === "version" ? "0.175.0" : variation === "resumed" ? "0.180.0" : "0.172.0";
			switch (r.method) {
				case "initialize":
					return result({ userAgent: `codex/${portVersion} (darwin)` });
				case "thread/loaded/list":
					return result({ data: ["parent"], nextCursor: null });
				case "thread/turns/list":
					return result({
						data: [
							{
								id: "last",
								status:
									variation === "busy" ||
									((variation === "changed" || variation === "changed-unclean") &&
										calls.some((c) => c.method === "thread/fork"))
										? "inProgress"
										: "completed",
							},
						],
						nextCursor: null,
					});
				case "thread/goal/get":
					return result({ goal: variation === "goal" ? { status: "active" } : null });
				case "thread/read":
					return result({
						thread: {
							...profile,
							id: "parent",
							path,
							ephemeral: false,
							forkedFromId: null,
							status: {
								type:
									variation === "pending" && calls.filter((c) => c.method === "thread/read").length === 1
										? "active"
										: "idle",
							},
							originator: "codex-tui",
						},
					});
				case "account/read":
					return result({ account: { type: "chatgpt" } });
				case "mcpServerStatus/list":
					if (variation === "stamp-legacy") live = { ...parent, sessionTransport: "pty_terminal" };
					if (variation === "switch-transport")
						live = { ...parent, sessionTransport: "codex_app_server_subprocess" };
					if (variation === "slow" && calls.filter((c) => c.method === "mcpServerStatus/list").length === 1) {
						continueTools = () => result({ data: [], nextCursor: null });
						return;
					}
					return result({ data: [], nextCursor: null });
				case "config/read":
					return result({
						config: {
							features: { plugins: variation === "plugin", hooks: true, apps: false, remote_plugin: false },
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
							model_providers: {},
							shell_environment_policy: { set: null, include_only: null, exclude: ["EXISTING_*"] },
						},
					});
				case "thread/fork":
					return result({ ...profile, thread: { id: "child", forkedFromId: "parent", ephemeral: true } });
				case "turn/start": {
					if (variation === "no_ack") return socket.terminate();
					if (variation === "advance") {
						live = { ...parent, agentResponseGenerationTurnSequence: 4, turnOwner: "agent", userTurnKind: null };
					}
					const notify = (method: string, params: Record<string, unknown>) =>
						socket.send(JSON.stringify({ method, params: { threadId: "child", turnId: "reply", ...params } }));
					notify("item/started", { item: { type: "userMessage", content: r.params.input } });
					result({ turn: { id: "reply" } });
					for (const n of [inputTokens, inputTokens + 187]) {
						notify("thread/tokenUsage/updated", {
							tokenUsage: { last: { inputTokens: n, cachedInputTokens, outputTokens: 120 } },
						});
					}
					notify("item/completed", { item: { type: "agentMessage", text: "一次可追溯的观察" } });
					notify("turn/completed", { turn: { id: "reply", status: "completed" } });
					return;
				}
				case "thread/backgroundTerminals/clean":
					if (variation === "unclean" || variation === "changed-unclean")
						return socket.send(
							JSON.stringify({ id: r.id, error: { message: "background terminal cleanup failed" } }),
						);
					return result({});
				case "thread/unsubscribe":
					if (variation === "no_unsubscribe")
						return socket.send(JSON.stringify({ id: r.id, error: { message: "already closed" } }));
					return result({});
				default:
					socket.send(JSON.stringify({ id: r.id, error: { message: "unexpected request" } }));
			}
		}),
	);
	await new Promise<void>((done, fail) => {
		server.once("error", fail);
		server.listen(socketPath, done);
	});
	const current = () => live;
	const service = new ReflectionService({
		current,
		list: () => [parent],
		provider: codexReflectionProvider(current),
		inspect: async () => ({
			cardId: "task",
			createdAt: 1,
			reclamationEligibleAtEpochMs: parent.agentSessionRuntimeReclamationEligibleAt ?? null,
			cardContext: {
				column: "review",
				isShelved: false,
				isStopped: false,
				isPeerTransferBlocked: false,
				hasActiveMainSessionHandover: false,
				hasQueuedPromptDelivery: false,
				hasBackgroundAgentExecutionRequiringRetention: false,
			},
		}),
	});
	onTestFinished(async () => {
		service.stop();
		for (const socket of sockets.clients) socket.terminate();
		await new Promise<void>((done) => sockets.close(() => done()));
		await new Promise<void>((done) => server.close(() => done()));
		await rm(root, { force: true, recursive: true });
	});
	const policy = service.configure(
		scope,
		0,
		variation === "advance" ? { ...pilot, allowSupplement: true, maxColdInputTokens: 2_000_000 } : pilot,
	);
	parent.lastAgentConversationUserHandoffObservation = {
		observedAtMs: policy.changedAt,
		turnSequence: 3,
		signalConfidence: "harness_turn_complete",
	};
	const scan = async () => {
		await service.sweep([{ workspaceId: scope }]);
		await service.drain();
	};
	return { service, calls, scan, parent, readyTools: () => continueTools?.() };
}

describe("已校准控制面联调", () => {
	it.each(["native-chat", "stale-endpoint"])("%s 即使残留可用终端绑定也只记原生对话缺口", async (kind) => {
		const { service, calls, scan } = await setup(kind);
		await scan();
		await scan();
		expect(calls).toHaveLength(0);
		expect(service.status(scope)).toMatchObject({
			observations: 1,
			recent: [{ status: "skipped", triggers: ["before_cold"], reason: "native_chat_unavailable" }],
			chargedCalls: 0,
			reports: 0,
		});
	});
	it("取证中切换到原生对话，旧终端即使仍然在线也不能用于分叉", async () => {
		const { service, calls, scan } = await setup("switch-transport");
		await scan();
		expect(calls.some((c) => c.method === "mcpServerStatus/list")).toBe(true);
		expect(calls.some((c) => c.method === "thread/fork" || c.method === "turn/start")).toBe(false);
		expect(service.status(scope)).toMatchObject({ chargedCalls: 0, chargedColdInputTokens: 0, reports: 0 });
	});
	it.each(["managed", "previous-launch", "other-tools"])(
		"%s 按旧版有效配置保留暂停，创建代次不改变暂停范围",
		async (kind) => {
			const { service, calls, scan } = await setup(kind);
			const store = new ReflectionStore(scope);
			// 原有持久键按宿主序列化顺序生成，当时还没有 createdThisLaunch。
			const { harness, version, ...rest } = managedCodex;
			const profile = analysis.identity({
				harness,
				version,
				protocol: "turn_context.model",
				...rest,
				tools: kind === "other-tools" ? "builtin" : rest.tools,
			});
			const old = provider({
				override: { profile },
				reply: async (_op, _text, _branch, result) => ({ ...result, read: null }),
			});
			const runner = new ReflectionRunner(old.driver, () => store);
			await runner.request(request(store));
			await runner.drain();
			expect(store.status().paused).toMatchObject([{ profile, reason: "unverified_cache" }]);
			await scan();
			const allowed = kind === "other-tools";
			expect(calls.filter((c) => c.method === "thread/fork")).toHaveLength(allowed ? 1 : 0);
			expect(calls.filter((c) => c.method === "turn/start")).toHaveLength(allowed ? 1 : 0);
			if (!allowed) expect(service.status(scope).recent[0]?.reason).toBe("path_paused");
		},
	);
	it("子工具目录超时未提交模型请求，退还预扣并只传递稳定原因", async () => {
		const { service, calls, scan } = await setup("managed");
		const read = toolProfile.readNativeToolProfile;
		vi.spyOn(toolProfile, "readNativeToolProfile").mockImplementation(async (...args) => {
			if (args[1] === "child") throw new HotForkRejection("tool_profile_timeout", "private-tool-detail");
			return read(...args);
		});
		await scan();
		expect(calls.some((c) => c.method === "turn/start")).toBe(false);
		expect(calls.some((c) => c.method === "thread/backgroundTerminals/clean" && c.params.threadId === "child")).toBe(
			true,
		);
		expect(service.status(scope)).toMatchObject({
			recent: [{ reason: "tool_profile_timeout" }],
			reports: 0,
			chargedCalls: 0,
			chargedColdInputTokens: 0,
			paused: [],
		});
		expect(JSON.stringify(service.status(scope))).not.toContain("private-tool-detail");
	});
	it("来源的单条记录超限只记原因，未预留调用或分叉", async () => {
		const { service, calls, scan } = await setup("oversized");
		await scan();
		expect(calls.some((c) => c.method === "thread/fork" || c.method === "turn/start")).toBe(false);
		expect(service.status(scope)).toMatchObject({
			recent: [{ reason: "history_record_too_large" }],
			chargedCalls: 0,
			reports: 0,
			paused: [],
		});
	});
	it.each(["managed", "alias", "resumed", "stamp-legacy"])(
		"%s 受管完成轮仅派一个继承工具权限的子分身，冻结且不操作父线程",
		async (kind) => {
			const { service, calls, scan } = await setup(kind);
			await scan();
			await scan();
			expect(
				calls.filter((c) => c.method === "thread/fork").map((c) => c.params),
				JSON.stringify([calls.map((c) => c.method), service.status(scope).recent]),
			).toEqual([
				expect.objectContaining({
					threadId: "parent",
					lastTurnId: "last",
					ephemeral: true,
					sandbox: "danger-full-access",
					approvalPolicy: "never",
					config: expect.objectContaining({
						"shell_environment_policy.exclude": expect.arrayContaining([
							"EXISTING_*",
							"KANBAN_TASK_ID",
							"CLINE_KANBAN_TASK_ID",
							"KANBAN_HOOK_RUNTIME_SESSION_INCARNATION_ID",
						]),
						"shell_environment_policy.set.KANBAN_HOT_FORK_SESSION": "1",
					}),
				}),
			]);
			expect(
				calls
					.filter((c) =>
						["turn/start", "turn/interrupt", "thread/backgroundTerminals/clean", "thread/unsubscribe"].includes(
							c.method,
						),
					)
					.map((c) => [c.method, c.params.threadId]),
			).toEqual([
				["turn/start", "child"],
				["thread/backgroundTerminals/clean", "child"],
				["thread/unsubscribe", "child"],
			]);
			expect(calls.some((c) => c.method === "thread/resume")).toBe(false);
			expect(service.read(scope, {}).items).toMatchObject([
				{ text: "一次可追溯的观察", source: { turnId: "last", nativeSessionId: "parent" } },
			]);
		},
	);
	it("应用目录未就绪时释放扫表，查询继续且只派发一次", async () => {
		const { service, calls, readyTools } = await setup("slow");
		await service.sweep([{ workspaceId: scope }]);
		expect(calls.some((c) => c.method === "thread/fork")).toBe(false);
		readyTools();
		await service.drain();
		expect(calls.filter((c) => c.method === "thread/fork")).toHaveLength(1);
		expect(service.status(scope).reports).toBe(1);
	});
	it("Stop 信号早于原生父回合收尾时保留资格，下一次确认空闲才派发", async () => {
		const { service, scan, calls } = await setup("pending");
		await scan();
		expect(service.status(scope)).toMatchObject({ chargedCalls: 0, recent: [{ reason: "parent_not_ready" }] });
		await scan();
		expect(calls.filter((c) => c.method === "turn/start")).toHaveLength(1);
		expect(service.status(scope).reports).toBe(1);
	});
	it.each(["changed", "changed-unclean"])("%s 已捕获且确认首发未登记，退回预扣并保留原拒因", async (kind) => {
		const { service, scan, calls } = await setup(kind);
		await scan();
		await scan();
		expect(calls.filter((c) => c.method === "thread/fork")).toHaveLength(1);
		expect(calls.some((c) => c.method === "thread/backgroundTerminals/clean")).toBe(true);
		expect(calls.some((c) => c.method === "turn/start")).toBe(false);
		expect(service.status(scope)).toMatchObject({
			paused: [],
			chargedCalls: 0,
			chargedColdInputTokens: 0,
			recent: [{ reason: "source_changed" }],
		});
	});
	it("父回合已继续工作时同一个子线程仍可补证", async () => {
		const { service, scan, calls } = await setup("advance");
		await scan();
		expect(calls.filter((c) => c.method === "turn/start").map((c) => c.params.threadId)).toEqual(["child", "child"]);
		expect(service.status(scope)).toMatchObject({
			chargedCalls: 4,
			measuredCalls: 4,
			reports: 1,
			recent: [{ status: "complete" }],
		});
	});
	it("未校准的压缩前边界不请求原生端口", async () => {
		const { service, parent, calls } = await setup("managed");
		await service.beforeCompact(scope, parent);
		await service.drain();
		expect(calls).toHaveLength(0);
		expect(service.status(scope).recent[0].reason).toBe("boundary_not_measured");
	});
	it("专属连接已关闭且终端已清理，旧连接无退订回执不暂停配置", async () => {
		const { service, scan } = await setup("no_unsubscribe");
		await scan();
		expect(service.status(scope)).toMatchObject({ reports: 1, paused: [] });
	});
	it("丢失启动回执时不以清理异常遮住中断风险，也不重发", async () => {
		const { service, scan, calls } = await setup("no_ack");
		await scan();
		await scan();
		expect(service.status(scope)).toMatchObject({
			reports: 0,
			chargedCalls: 4,
			paused: [{ reason: "interrupt_unconfirmed" }],
		});
		expect(calls.filter((c) => c.method === "turn/start")).toHaveLength(1);
	});
	it("未获子终端清理确认时暂停配置，仍可读取已冻结的首报", async () => {
		const { service, scan } = await setup("unclean");
		await scan();
		expect(service.status(scope)).toMatchObject({ reports: 1, paused: [{ reason: "cleanup_unconfirmed" }] });
	});
	it.each(["cold", "busy", "goal", "plugin", "dynamic", "version", "failed", "full", "unowned"])(
		"未通过核实的 %s 不提交模型请求",
		async (kind) => {
			const { service, calls, scan } = await setup(kind);
			await scan();
			expect(calls.some((c) => c.method === "turn/start" || c.method === "thread/fork")).toBe(false);
			expect(service.read(scope, {}).items).toEqual([]);
			if (kind === "unowned") expect(calls).toEqual([]);
			if (kind === "version") expect(service.status(scope).recent[0]?.reason).toBe("host_version_mismatch");
		},
	);
});
