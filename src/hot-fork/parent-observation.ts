import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
} from "../agent-session-history/bounded-agent-transcript-reader";
import { withCodexNativeObservationReadSlot } from "../agent-session-history/codex-native-agent-turn-execution-reader";
import {
	codexTranscriptMetadataMatchesPersistentMainConversation,
	openCodexTranscriptReadSource,
	readCodexTranscriptCompleteLinesFromSource,
	statCodexTranscriptReadSource,
} from "../agent-session-history/codex-transcript-read-source";
import { readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification } from "../codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import { withRunningCodexAppServerControlSocketConnection } from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import {
	assertCodexNativeConversationLoadedByCurrentHost,
	type CodexAppServerRequestPort,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import { resolveLastAgentConversationPromptCacheReferenceObservation } from "../core/agent-conversation-activity-observation";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolveSessionFacets } from "../core/session-activity";
import { type RequestUsage, requestUsage } from "./cache";
import { type ForkConfiguration, hotForkObservationWindowMs, type ParentObservation } from "./capability";
import { childShellExclusions } from "./codex";
import type { TaskForkBinding } from "./task-host";
import { readNativeToolProfile } from "./tool-profile";

// 只校准了新建、未分片、未压缩的受管 TUI。拒绝超预算转录，不能由尾窗推断绝对代次。
const maximumBytes = 8 * 1024 * 1024;
const nativeUsage = z
	.object({ input_tokens: z.int(), cached_input_tokens: z.int(), output_tokens: z.int() })
	.transform((x) => ({
		inputTokens: x.input_tokens,
		cachedInputTokens: x.cached_input_tokens,
		outputTokens: x.output_tokens,
	}))
	.pipe(requestUsage);
const nativeTools = [
	"list_threads",
	"list_archived_threads",
	"read_thread",
	"wait_threads",
	"set_thread_title",
	"set_thread_archived",
];
const tuiTools = z.tuple([z.object({ name: z.literal("codex_tui"), tools: z.array(z.object({ name: z.string() })) })]);
type Source = {
	threadId: string;
	cwd: string;
	startedAt: number;
	version: string;
	provider: string;
	model: string;
	effort: string;
};

function checkSettings(settings: Record<string, unknown> | null, source: Source) {
	return (
		settings?.cwd === source.cwd &&
		settings.model === source.model &&
		settings.approval_policy === "never" &&
		settings.approvals_reviewer === "user" &&
		readTranscriptRecord(settings.permission_profile)?.type === "disabled" &&
		readTranscriptRecord(settings.collaboration_mode)?.mode === "default" &&
		isDeepStrictEqual(settings.disabled_plugin_ids, [])
	);
}

// 只提取协议元数据，绝不把原文、累计用量、继承计数或子回合当成本轮单次请求。
export function completedParentRequest(lines: readonly string[], source: Source) {
	const meta = parseTranscriptJsonRecord(lines[0] ?? "");
	const head = readTranscriptRecord(meta?.payload);
	const tools = tuiTools.safeParse(head?.dynamic_tools);
	if (
		!meta ||
		!codexTranscriptMetadataMatchesPersistentMainConversation(source.threadId, meta) ||
		!head ||
		head.history_base != null ||
		head.forked_from_id != null ||
		head.originator !== "codex-tui" ||
		head.thread_source !== "user" ||
		head.cwd !== source.cwd ||
		head.cli_version !== source.version ||
		head.model_provider !== source.provider ||
		!isDeepStrictEqual(head.runtime_workspace_roots, [source.cwd]) ||
		!tools.success ||
		!isDeepStrictEqual(
			tools.data[0].tools.map((x) => x.name),
			nativeTools,
		)
	)
		throw new Error("未识别的 TUI 工具或历史来源");
	let settings: Record<string, unknown> | null = null;
	let turnId: string | undefined,
		context = false,
		contextWindow: number | undefined,
		startedAt = 0,
		finishedAt = 0,
		lastRequest: RequestUsage | undefined,
		confirmed = false;
	const responses = new Set<string>();
	let lastUsageAt = 0,
		lastTurnRequestCount = 0;
	for (let i = 1; i < lines.length; i++) {
		const row = parseTranscriptJsonRecord(lines[i]);
		const p = readTranscriptRecord(row?.payload);
		if (!row || row.synthetic || row.isSidechain || !p || row.type === "session_meta" || row.type === "compacted")
			throw new Error("转录不完整或不属于已校准的未压缩主线");
		if (row.type === "event_msg") {
			switch (p.type) {
				case "thread_settings_applied":
					settings = p.thread_id === source.threadId ? readTranscriptRecord(p.thread_settings) : null;
					if (finishedAt) turnId = undefined;
					finishedAt = 0;
					break;
				case "task_started":
					if (turnId && !finishedAt) throw new Error("上个父轮尚未闭合");
					turnId = typeof p.turn_id === "string" ? p.turn_id : undefined;
					startedAt = Date.parse(String(row.timestamp));
					context = false;
					lastTurnRequestCount = 0;
					lastUsageAt = 0;
					contextWindow = undefined;
					lastRequest = undefined;
					confirmed = false;
					finishedAt = 0;
					if (!turnId || !(startedAt >= source.startedAt)) throw new Error("启动回合不属于当前宿主");
					break;
				case "token_count":
					if (p.info == null) break;
					if (!turnId || finishedAt) throw new Error("计量越过回合边界");
					if (p.info != null) {
						const info = readTranscriptRecord(p.info);
						const usage = nativeUsage.safeParse(info?.last_token_usage);
						if (info?.model_context_window != null)
							contextWindow = z.int().positive().safeParse(info.model_context_window).data;
						confirmed = usage.success && isDeepStrictEqual(usage.data, lastRequest);
					}
					break;
				case "task_complete":
					if (
						!turnId ||
						finishedAt ||
						p.turn_id !== turnId ||
						p.error != null ||
						!context ||
						!confirmed ||
						!lastRequest ||
						!contextWindow
					)
						throw new Error("父回合未正常完成");
					finishedAt = Date.parse(String(row.timestamp));
					if (!(finishedAt >= startedAt)) throw new Error("父轮时间顺序不可确认");
					break;
				case "context_compacted":
				case "thread_rolled_back":
				case "turn_aborted":
				case "error":
					throw new Error("压缩、回退或异常历史未校准");
				case "user_message":
					if (finishedAt) throw new Error("存在尚未完成的新输入");
					break;
			}
		} else if (row.type === "turn_context") {
			if (
				!turnId ||
				finishedAt ||
				p.turn_id !== turnId ||
				!checkSettings(p, source) ||
				p.effort !== source.effort ||
				readTranscriptRecord(p.sandbox_policy)?.type !== "danger-full-access"
			)
				throw new Error("实际父回合的模型、工具或权限与实测不符");
			context = true;
		} else if (row.type === "token_usage_record") {
			if (
				!turnId ||
				!context ||
				finishedAt ||
				p.thread_id !== source.threadId ||
				p.turn_id !== turnId ||
				typeof p.response_id !== "string" ||
				!p.response_id ||
				responses.has(p.response_id)
			)
				throw new Error("单次计量归属不明");
			responses.add(p.response_id);
			lastTurnRequestCount++;
			lastUsageAt = Date.parse(String(row.timestamp));
			const usage = nativeUsage.safeParse(p.usage);
			if (!usage.success) throw new Error("缺少有效单次计量");
			lastRequest = usage.data;
			confirmed = false;
		} else if (finishedAt && row.type === "response_item") throw new Error("父历史已有后续追加");
	}
	if (
		!turnId ||
		!finishedAt ||
		!(lastUsageAt >= startedAt && lastUsageAt <= finishedAt && finishedAt <= Date.now()) ||
		!confirmed ||
		!lastRequest ||
		!settings ||
		!checkSettings(settings, source) ||
		settings.model_provider_id !== source.provider ||
		settings.reasoning_effort !== source.effort ||
		(settings.service_tier != null && settings.service_tier !== "default") ||
		!isDeepStrictEqual(settings.runtime_workspace_roots, [source.cwd])
	)
		throw new Error("缺少可交叉核验的父轮、配置或单次用量");
	return {
		turnId,
		lastRequest,
		finishedAt,
		lastUsageAt,
		lastTurnRequestCount,
		contextWindow,
		serviceTier: settings.service_tier === "default" ? "default" : null,
	};
}

async function readCompletion(path: string, source: Source) {
	const file = await openCodexTranscriptReadSource(path, source.threadId);
	try {
		const stat = await file.stat();
		if (stat.size > maximumBytes) throw new Error("父转录超过热分身核验范围");
		const { completeLines, nextByteOffset } = await readCodexTranscriptCompleteLinesFromSource(file, 0, maximumBytes);
		const evidence = completedParentRequest(completeLines, source);
		const latest = await statCodexTranscriptReadSource(path, source.threadId);
		if (
			nextByteOffset !== stat.size ||
			latest.size !== stat.size ||
			latest.mtimeMs !== stat.mtimeMs ||
			latest.ino !== stat.ino ||
			latest.dev !== stat.dev
		)
			throw new Error("父转录未写完或核验期间已变化");
		return evidence;
	} finally {
		await file.close();
	}
}

export class ParentNotReadyError extends Error {
	constructor() {
		super("原生父回合尚未进入空闲边界，未提交分身请求");
	}
}
const idleThread = z.object({
	thread: z.object({
		id: z.string(),
		path: z.string(),
		cwd: z.string(),
		model: z.string(),
		reasoningEffort: z.string(),
		modelProvider: z.string(),
		ephemeral: z.literal(false),
		forkedFromId: z.null(),
		status: z.object({ type: z.string() }),
		originator: z.literal("codex-tui"),
	}),
});
const noEntries = z.record(z.string(), z.unknown()).refine((x) => Object.keys(x).length === 0);
const effectiveConfig = z.object({
	config: z.object({
		features: z.union([
			z.object({
				apps: z.literal(false),
				plugins: z.literal(false),
				remote_plugin: z.literal(false),
				hooks: z.literal(true),
			}),
			z.object({
				apps: z.nullish(z.null()),
				plugins: z.nullish(z.null()),
				remote_plugin: z.literal(true),
				hooks: z.literal(true),
			}),
		]),
		plugins: noEntries,
		mcp_servers: noEntries,
		tools: z.null(),
		instructions: z.null(),
		model_instructions_file: z.null(),
		developer_instructions: z.string().nullable(),
		openai_base_url: z.null(),
		chatgpt_base_url: z.literal("https://chatgpt.com/backend-api/"),
		web_search: z.null(),
		service_tier: z.null(),
		default_permissions: z.null(),
		profile: z.null(),
		model_provider: z.string().nullable(),
		shell_environment_policy: z.object({ set: z.null(), include_only: z.null() }),
	}),
});

async function samePath(left: string, right: string) {
	return left === right || (await realpath(left)) === (await realpath(right));
}

export async function observeManagedParent(
	port: CodexAppServerRequestPort,
	summary: RuntimeTaskSessionSummary,
	signal?: AbortSignal,
): Promise<ParentObservation> {
	const identity = summary.agentNativeConversationSessionIdentity;
	const threadId = identity?.nativeSessionId;
	const anchor = resolveLastAgentConversationPromptCacheReferenceObservation(summary);
	const hostInstance = summary.runtimeSessionIncarnationId;
	if (
		!threadId ||
		identity.sourceAgentId !== "codex" ||
		!hostInstance ||
		!summary.startedAt ||
		!summary.workspacePath ||
		!anchor ||
		anchor.observedAtMs < summary.startedAt ||
		anchor.observedAtMs > Date.now()
	)
		throw new Error("没有同代父缓存锚点");
	const startedAt = summary.startedAt;
	const version = port.serverVersion;
	if (version !== "0.172.0") throw new Error("未校准当前控制宿主版本");
	await assertCodexNativeConversationLoadedByCurrentHost(port, threadId);
	const read = idleThread.safeParse(await port.request("thread/read", { threadId, includeTurns: false }));
	if (!read.success) throw new Error("原生来源不符合受管 TUI 身份或模型要求");
	if (read.data.thread.status.type === "active") throw new ParentNotReadyError();
	if (read.data.thread.status.type !== "idle") throw new Error("父线程已卸载或状态未知");
	const t = read.data.thread;
	if (
		t.id !== threadId ||
		!identity.transcriptPath ||
		!(await samePath(t.path, identity.transcriptPath)) ||
		!(await samePath(t.cwd, summary.workspacePath))
	)
		throw new Error("原生身份、转录或工作目录不一致");
	const actual = await port.request("config/read", { cwd: t.cwd });
	const checked = effectiveConfig.safeParse(actual);
	if (!checked.success || (checked.data.config.model_provider ?? "openai") !== t.modelProvider)
		throw new Error("插件、MCP 或启动配置尚未校准");
	const defaults = checked.data.config.features.remote_plugin;
	const tools = await readNativeToolProfile(port, threadId, defaults, signal);
	const recorded = summary.sessionSystemPromptSnapshot;
	if (
		recorded &&
		(recorded.harness !== "codex" ||
			recorded.usesCustomGuidance ||
			recorded.extraAppend ||
			recorded.replayNativeBase ||
			recorded.replayCodexExplicitAppend ||
			recorded.base.source ||
			recorded.nativeAppend?.source)
	)
		throw new Error("当前任务存在未校准的自定义指导");
	const guidance = checked.data.config.developer_instructions;
	if (guidance !== (recorded?.append.text ?? null)) throw new Error("任务启动指导与当前宿主配置不符");
	if (
		guidance !== null &&
		(!recorded?.kanbanGuidance ||
			recorded.append.status !== "handed_to_harness" ||
			recorded.append.source !== "-c developer_instructions" ||
			recorded.generatedGuidance.some((item) => item.title !== "关系邻域") ||
			[recorded.kanbanGuidance, ...recorded.generatedGuidance.map((item) => item.text)]
				.map((x) => x.trim())
				.join("\n\n") !== guidance)
	)
		throw new Error("当前任务指导不属于已核验的主会话配置");
	childShellExclusions(actual);
	const provider = t.modelProvider;
	if (provider === "openai") {
		if (!z.object({ config: z.object({ model_providers: noEntries }) }).safeParse(actual).success)
			throw new Error("存在未校准的自定义模型路由");
		const account = z
			.object({ account: z.object({ type: z.literal("chatgpt") }) })
			.safeParse(await port.request("account/read", { refreshToken: false }));
		if (!account.success) throw new Error("未确认 ChatGPT 订阅通道");
	}
	const { turnId, lastRequest, lastUsageAt, lastTurnRequestCount, serviceTier, contextWindow } =
		await withCodexNativeObservationReadSlot(() =>
			readCompletion(t.path, {
				threadId,
				cwd: t.cwd,
				startedAt,
				version,
				provider,
				model: t.model,
				effort: t.reasoningEffort,
			}),
		);
	const config: ForkConfiguration = {
		harness: "codex",
		version,
		model: t.model,
		effort: t.reasoningEffort,
		route: provider === "openai" ? "chatgpt/openai/standard" : "unverified",
		path: "app-server/ephemeral/lastTurnId",
		tools,
		policy: "dangerFullAccess/never",
		system: defaults
			? guidance === null
				? "kanban-remote-tui/default"
				: "kanban-remote-tui/task-guidance"
			: guidance === null
				? "kanban-remote-tui/default/no-plugins/no-apps"
				: "kanban-remote-tui/task-guidance/no-plugins/no-apps",
	};
	return {
		config,
		turnId,
		lastRequest,
		hostInstance,
		generation: 0,
		lastUsageAt,
		lastTurnRequestCount,
		contextWindow,
		cacheExpiresAt: lastUsageAt + hotForkObservationWindowMs,
		session: {
			thread: { id: t.id, forkedFromId: null },
			cwd: t.cwd,
			model: t.model,
			modelProvider: provider,
			reasoningEffort: t.reasoningEffort,
			approvalPolicy: "never",
			approvalsReviewer: "user",
			runtimeWorkspaceRoots: [t.cwd],
			sandbox: { type: "dangerFullAccess" },
			activePermissionProfile: null,
			disabledPluginIds: [],
			serviceTier,
		},
	};
}

export type TaskForkSource = Omit<TaskForkBinding, "read" | "readOwner"> & {
	readSummary: () => Promise<RuntimeTaskSessionSummary | null>;
};
export function createCodexTaskForkBinding(input: TaskForkSource): TaskForkBinding {
	const { readSummary, ...binding } = input;
	const readOwner = async () => {
		input.signal.throwIfAborted();
		const summary = await readSummary();
		if (!summary) return null;
		const endpoint = summary.codexNativeSessionControlEndpoint;
		if (
			!endpoint ||
			summary.agentId !== "codex" ||
			summary.taskId !== input.conversationSessionId ||
			endpoint.workspaceId !== input.workspaceId ||
			endpoint.conversationSessionId !== summary.taskId ||
			endpoint.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId ||
			resolveSessionFacets(summary).liveness !== "live"
		)
			return null;
		const owned = await readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification(endpoint);
		if (!isDeepStrictEqual(owned, endpoint)) return null;
		if (summary.agentNativeConversationSessionIdentity?.sourceAgentId !== "codex") return null;
		return summary;
	};
	return {
		...binding,
		readOwner,
		async read(port, turnSignal) {
			const signal = turnSignal ? AbortSignal.any([input.signal, turnSignal]) : input.signal;
			signal.throwIfAborted();
			const summary = await readOwner();
			if (!summary?.codexNativeSessionControlEndpoint) return null;
			const endpoint = summary.codexNativeSessionControlEndpoint;
			const observe = (connection: CodexAppServerRequestPort) => observeManagedParent(connection, summary, signal);
			const observation = port
				? await observe(port)
				: await withRunningCodexAppServerControlSocketConnection(observe, {
						socketPath: endpoint.socketPath,
						signal,
						requestTimeoutMs: 10000,
					});
			signal.throwIfAborted();
			return { summary, observation };
		},
	};
}
