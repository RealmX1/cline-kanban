import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
	parseTranscriptJsonRecord,
	readTranscriptRecord,
} from "../agent-session-history/bounded-agent-transcript-reader";
import { withCodexNativeObservationReadSlot } from "../agent-session-history/codex-native-agent-turn-execution-reader";
import { openCodexTranscriptHistoryReadSource } from "../agent-session-history/codex-transcript-history-read-source";
import {
	CodexTranscriptRecordTooLargeError,
	CodexTranscriptSourceChangedError,
	codexTranscriptMetadataMatchesPersistentMainConversation,
	scanNativeTranscriptPrefix,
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
import { HotForkRejection, ParentNotReadyError } from "./rejection";
import type { TaskForkBinding } from "./task-host";
import { observedCatalogUpper, readNativeToolProfile } from "./tool-profile";

// 单条 JSONL 的原始字节数，不含 LF。与转录总长、单轮请求数和模型窗口无关。
const maximumRecordBytes = 8 * 1024 * 1024;
function checkRecordBytes(bytes: number) {
	if (bytes > maximumRecordBytes) throw new HotForkRejection("history_record_too_large");
}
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

function checkSettings(settings: Record<string, unknown> | null, source: Source, context = false) {
	return (
		settings?.cwd === source.cwd &&
		settings.model === source.model &&
		settings.approval_policy === "never" &&
		settings.approvals_reviewer === "user" &&
		readTranscriptRecord(settings.permission_profile)?.type === "disabled" &&
		// 新转录仅在 thread_settings_applied 中保存协作模式。两处都给值时必须一致。
		((context && settings.collaboration_mode === undefined) ||
			readTranscriptRecord(settings.collaboration_mode)?.mode === "default") &&
		isDeepStrictEqual(settings.disabled_plugin_ids, [])
	);
}

function validThreadSettings(
	settings: Record<string, unknown> | null,
	source: Source,
): settings is Record<string, unknown> {
	return (
		!!settings &&
		checkSettings(settings, source) &&
		settings.model_provider_id === source.provider &&
		settings.reasoning_effort === source.effort &&
		(settings.service_tier == null || settings.service_tier === "default") &&
		isDeepStrictEqual(settings.runtime_workspace_roots, [source.cwd])
	);
}

// 会话头描述创建者。续接后真实执行版本由本代启动描述和连接握手确认。
// 逐行归约，只保留当前轮计量。compacted 与相邻的 context_compacted 描述同一次压缩。
function parentHistory(source: Source) {
	let reason: string | undefined;
	let previous: { at: number; input: number } | undefined, priorRequest: typeof previous;
	let taggedModel = false;
	let usageBeforeContext = false;
	let createdThisLaunch = false;
	let header = false,
		generation = 0,
		marker: "record" | "event" | undefined;
	let settings: Record<string, unknown> | null = null;
	let turnId: string | undefined,
		context = false,
		contextWindow: number | undefined,
		startedAt = 0,
		finishedAt = 0,
		lastRequest: RequestUsage | undefined,
		confirmed = false,
		lastUsageAt = 0,
		lastTurnRequestCount = 0,
		responseId: string | undefined;
	const responses = new Set<string>();

	function clearMeter() {
		confirmed = false;
		contextWindow = undefined;
		lastRequest = undefined;
		responseId = undefined;
		lastUsageAt = 0;
	}
	function invalidate(failure?: string) {
		if (failure) reason ??= failure;
		usageBeforeContext = false;
		clearMeter();
		turnId = undefined;
		context = false;
		finishedAt = 0;
	}
	function consume(line: string, segmentStart = false) {
		const row = parseTranscriptJsonRecord(line);
		const p = readTranscriptRecord(row?.payload);
		if (!row || !p || row.synthetic || row.isSidechain || p.synthetic || p.isSidechain)
			throw HotForkRejection.withMessage("source_changed", "转录不完整或不属于主线");
		if (!header || segmentStart) {
			const tools = tuiTools.safeParse(p.dynamic_tools);
			if (
				!codexTranscriptMetadataMatchesPersistentMainConversation(source.threadId, row) ||
				(segmentStart ? p.history_base == null || p.history_mode !== "paginated" : p.history_base != null) ||
				p.forked_from_id != null ||
				p.originator !== "codex-tui" ||
				p.thread_source !== "user" ||
				p.cwd !== source.cwd ||
				typeof p.cli_version !== "string" ||
				!p.cli_version ||
				!isDeepStrictEqual(p.runtime_workspace_roots, [source.cwd])
			)
				throw HotForkRejection.withMessage("source_changed", "未识别的 TUI 工具或历史来源");
			if (p.model_provider !== source.provider)
				throw HotForkRejection.withMessage("route_not_measured", "历史模型服务与当前路由不一致");
			if (
				!tools.success ||
				!isDeepStrictEqual(
					tools.data[0].tools.map((x) => x.name),
					nativeTools,
				)
			)
				throw HotForkRejection.withMessage("tools_not_measured", "未识别的 TUI 工具或历史来源");
			// 升级续接仍可使用基础单分身。配对只对本次启动创建且各段来源一致的历史签发。
			if (!header) {
				const created = Date.parse(String(p.timestamp ?? row.timestamp));
				createdThisLaunch = created >= source.startedAt && created <= Date.now();
			}
			if (p.cli_version !== source.version) createdThisLaunch = false;
			header = true;
			return;
		}
		if (row.type === "session_meta") throw HotForkRejection.withMessage("source_changed", "主线历史身份发生变化");
		if (row.type === "compacted" || (row.type === "event_msg" && p.type === "context_compacted")) {
			const kind = row.type === "compacted" ? "record" : "event";
			if (!marker || marker === kind) {
				generation++;
				marker = kind;
			} else marker = undefined;
			usageBeforeContext = false;
			previous = priorRequest = undefined;
			// 自动压缩可以发生在同一轮。必须再次看到此代的完整单请求和对应窗口。
			if (finishedAt) invalidate("父会话压缩后尚无已确认的新请求");
			else clearMeter();
			return;
		}
		marker = undefined;
		if (row.type === "event_msg") {
			switch (p.type) {
				case "thread_settings_applied":
					settings = p.thread_id === source.threadId ? readTranscriptRecord(p.thread_settings) : null;
					if (finishedAt) invalidate("父会话在末轮结束后切换了设置");
					if (!validThreadSettings(settings, source)) {
						previous = undefined;
						if (turnId) invalidate("父回合中途改变了协作模式、路由或权限");
					}
					break;
				case "task_started":
					if (turnId && !finishedAt && startedAt >= source.startedAt)
						throw HotForkRejection.withMessage("parent_usage_unavailable", "上个父轮尚未闭合");
					invalidate();
					reason = undefined;
					marker = undefined;
					turnId = typeof p.turn_id === "string" ? p.turn_id : undefined;
					startedAt = Date.parse(String(row.timestamp));
					lastTurnRequestCount = 0;
					break;
				case "token_count": {
					if (p.info == null) break;
					if (!turnId || finishedAt) {
						invalidate();
						break;
					}
					const info = readTranscriptRecord(p.info);
					const usage = nativeUsage.safeParse(info?.last_token_usage);
					contextWindow = z.int().positive().safeParse(info?.model_context_window).data;
					confirmed =
						usage.success &&
						isDeepStrictEqual(usage.data, lastRequest) &&
						(p.turn_id == null || p.turn_id === turnId);
					if (
						confirmed &&
						lastRequest &&
						contextWindow &&
						startedAt >= source.startedAt &&
						validThreadSettings(settings, source)
					)
						previous = { at: lastUsageAt, input: lastRequest.inputTokens };
					break;
				}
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
						invalidate();
					else finishedAt = Date.parse(String(row.timestamp));
					break;
				case "thread_rolled_back":
				case "thread_reverted":
				case "conversation_reverted":
					previous = undefined;
					invalidate("父历史发生回退，尚未确认下一正常轮");
					break;
				case "turn_aborted":
				case "error":
					invalidate("父回合中止或失败");
					break;
				case "user_message":
					if (finishedAt) invalidate();
					break;
			}
		} else if (row.type === "turn_context") {
			if (
				!turnId ||
				usageBeforeContext ||
				finishedAt ||
				p.turn_id !== turnId ||
				!checkSettings(p, source, true) ||
				p.effort !== source.effort ||
				readTranscriptRecord(p.sandbox_policy)?.type !== "danger-full-access"
			)
				invalidate("实际父回合的模型、工具或权限与实测不符");
			else context = true;
		} else if (row.type === "token_usage_record") {
			marker = undefined;
			if (typeof p.response_id !== "string" || !p.response_id || responses.has(p.response_id)) {
				invalidate();
				return;
			}
			responses.add(p.response_id);
			if (
				!turnId ||
				finishedAt ||
				p.thread_id !== source.threadId ||
				p.turn_id !== turnId ||
				(p.model != null && p.model !== source.model)
			) {
				invalidate();
				return;
			}
			const usage = nativeUsage.safeParse(p.usage);
			if (!usage.success) {
				invalidate();
				return;
			}
			clearMeter();
			lastTurnRequestCount++;
			// 自动压缩的单次计量可能先于 turn_context。仅在出现压缩记录后继续，绝不沿用这次热读。
			if (!context) {
				usageBeforeContext = true;
				return;
			}
			if (!validThreadSettings(settings, source)) {
				invalidate("父请求缺少匹配的生效设置");
				return;
			}
			priorRequest = previous;
			responseId = p.response_id;
			taggedModel = p.model === source.model;
			lastUsageAt = Date.parse(String(row.timestamp));
			lastRequest = usage.data;
		} else if (finishedAt && row.type === "response_item") invalidate();
	}

	function finish() {
		if (reason) throw new HotForkRejection("parent_usage_unavailable", reason);
		if (turnId && !finishedAt && startedAt >= source.startedAt) throw new ParentNotReadyError();
		if (
			!turnId ||
			!finishedAt ||
			!(
				startedAt >= source.startedAt &&
				lastUsageAt >= startedAt &&
				lastUsageAt <= finishedAt &&
				finishedAt <= Date.now()
			) ||
			!confirmed ||
			!lastRequest ||
			!responseId ||
			!contextWindow ||
			!validThreadSettings(settings, source)
		)
			throw new HotForkRejection("parent_usage_unavailable");
		return {
			turnId,
			generation,
			responseId,
			priorRequest,
			createdThisLaunch,
			protocol: taggedModel ? ("token_usage_record.model" as const) : ("turn_context.model" as const),
			lastRequest,
			finishedAt,
			lastUsageAt,
			lastTurnRequestCount,
			contextWindow,
			serviceTier: settings.service_tier === "default" ? "default" : null,
		};
	}
	return { consume, finish };
}

export function completedParentRequest(lines: readonly string[], source: Source) {
	const history = parentHistory(source);
	for (const line of lines) {
		checkRecordBytes(Buffer.byteLength(line));
		history.consume(line);
	}
	return history.finish();
}

type Transcript = Awaited<ReturnType<typeof openCodexTranscriptHistoryReadSource>>;
type MeterEvidence = ReturnType<typeof completedParentRequest> & { transcriptDigest: string };
type EvidenceCache = { entry?: { version: string; evidence: MeterEvidence } };
async function fileVersion(file: Transcript, source: Source) {
	const meta = await file.stat();
	return {
		size: meta.size,
		version: JSON.stringify([
			source,
			file.nativePath,
			meta.dev,
			meta.ino,
			meta.size,
			meta.mtimeMs,
			meta.ctimeMs,
			file.segmentVersion,
		]),
	};
}
async function openParentHistory(path: string, threadId: string) {
	try {
		return await openCodexTranscriptHistoryReadSource(path, threadId, maximumRecordBytes);
	} catch (error) {
		if (error instanceof CodexTranscriptRecordTooLargeError) throw new HotForkRejection("history_record_too_large");
		if (error instanceof CodexTranscriptSourceChangedError)
			throw new ParentNotReadyError("父转录未写完或核验期间已变化");
		throw error;
	}
}
// 每个绑定最多保留一份无正文的观测。缓存命中仍需重新核验宿主和每段物理版本。
async function readCompletion(path: string, source: Source, signal?: AbortSignal, cache?: EvidenceCache) {
	const file = await openParentHistory(path, source.threadId);
	try {
		const stat = await fileVersion(file, source);
		signal?.throwIfAborted();
		if (cache?.entry?.version === stat.version) return structuredClone(cache.entry.evidence);
		const history = parentHistory(source);
		const digest = createHash("sha256");
		const decoder = new TextDecoder("utf-8", { fatal: true });
		// 读取器复用块内存。跨块只保留尚未结束的行，换行后一次解码完整 UTF-8。
		const tail: Buffer[] = [];
		let lineStart = 0,
			offset = 0;
		await scanNativeTranscriptPrefix(file, stat.size, (chunk) => {
			signal?.throwIfAborted();
			digest.update(chunk);
			let start = 0;
			for (;;) {
				const eol = chunk.indexOf(10, start);
				if (eol < 0) break;
				checkRecordBytes(offset + eol - lineStart);
				const part = chunk.subarray(start, eol);
				const segmentStart = lineStart > 0 && file.segmentStartOffsets?.has(lineStart) === true;
				lineStart = offset + eol + 1;
				if (tail.length) {
					const bytes = Buffer.concat([...tail, part]);
					tail.length = 0;
					history.consume(decoder.decode(bytes), segmentStart);
				} else history.consume(decoder.decode(part), segmentStart);
				start = eol + 1;
			}
			checkRecordBytes(offset + chunk.length - lineStart);
			if (start < chunk.length) tail.push(Buffer.from(chunk.subarray(start)));
			offset += chunk.length;
		});
		signal?.throwIfAborted();
		if (tail.length || offset !== stat.size) throw new ParentNotReadyError("父转录未写完或核验期间已变化");
		const latest = await openParentHistory(path, source.threadId);
		try {
			if ((await fileVersion(latest, source)).version !== stat.version)
				throw new ParentNotReadyError("父转录未写完或核验期间已变化");
		} finally {
			await latest.close();
		}
		signal?.throwIfAborted();
		const evidence = { ...history.finish(), transcriptDigest: digest.digest("hex") };
		if (cache) cache.entry = { version: stat.version, evidence: structuredClone(evidence) };
		return evidence;
	} catch (error) {
		if (error instanceof CodexTranscriptSourceChangedError)
			throw new ParentNotReadyError("父转录未写完或核验期间已变化");
		throw error;
	} finally {
		await file.close();
	}
}

export { ParentNotReadyError };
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
		model_auto_compact_token_limit: z.int().positive().nullish(),
		model_context_window: z.int().positive().nullish(),
		default_permissions: z.null(),
		profile: z.null(),
		model_provider: z.string().nullable(),
		shell_environment_policy: z.object({ set: z.null(), include_only: z.null() }),
	}),
});

async function samePath(left: string, right: string) {
	return left === right || (await realpath(left)) === (await realpath(right));
}

// 只有经过持久描述和受管 socket 归属核验的调用者进入这里。旧端点可缺启动探测值；有值时必须与当前握手一致。
export function verifyControlVersion(port: Pick<CodexAppServerRequestPort, "serverVersion">, launchVersion?: string) {
	const version = port.serverVersion;
	if (!version || !/^\d+\.\d+\.\d+$/u.test(version) || (launchVersion !== undefined && version !== launchVersion))
		throw new HotForkRejection("host_version_mismatch");
	return version;
}

export async function observeManagedParent(
	port: CodexAppServerRequestPort,
	summary: RuntimeTaskSessionSummary,
	signal?: AbortSignal,
	cache?: EvidenceCache,
): Promise<ParentObservation> {
	const identity = summary.agentNativeConversationSessionIdentity;
	const threadId = identity?.nativeSessionId;
	const anchor = resolveLastAgentConversationPromptCacheReferenceObservation(summary);
	const hostInstance = summary.runtimeSessionIncarnationId;
	if (!threadId || identity.sourceAgentId !== "codex" || !hostInstance || !summary.startedAt || !summary.workspacePath)
		throw new HotForkRejection("source_changed");
	if (
		!anchor ||
		!Number.isSafeInteger(anchor.observedAtMs) ||
		anchor.observedAtMs < summary.startedAt ||
		anchor.observedAtMs > Date.now()
	)
		throw HotForkRejection.withMessage("cache_expired", "没有同代父缓存锚点");
	const startedAt = summary.startedAt;
	const version = verifyControlVersion(port, summary.codexNativeSessionControlEndpoint?.cliVersion);
	await assertCodexNativeConversationLoadedByCurrentHost(port, threadId);
	const read = idleThread.safeParse(await port.request("thread/read", { threadId, includeTurns: false }));
	if (!read.success) throw HotForkRejection.withMessage("source_changed", "原生来源不符合受管 TUI 身份或模型要求");
	if (read.data.thread.status.type === "active") throw new ParentNotReadyError();
	if (read.data.thread.status.type !== "idle")
		throw HotForkRejection.withMessage("source_changed", "父线程已卸载或状态未知");
	const t = read.data.thread;
	if (
		t.id !== threadId ||
		!identity.transcriptPath ||
		!(await samePath(t.path, identity.transcriptPath)) ||
		!(await samePath(t.cwd, summary.workspacePath))
	)
		throw HotForkRejection.withMessage("source_changed", "原生身份、转录或工作目录不一致");
	const actual = await port.request("config/read", { cwd: t.cwd });
	const checked = effectiveConfig.safeParse(actual);
	if (!checked.success) {
		const fields = new Set(checked.error.issues.map((issue) => issue.path[1]));
		if (["openai_base_url", "chatgpt_base_url", "model_provider"].some((field) => fields.has(field)))
			throw new HotForkRejection("route_not_measured");
		if (["instructions", "developer_instructions", "model_instructions_file"].some((field) => fields.has(field)))
			throw new HotForkRejection("guidance_not_measured");
		if (
			[
				"service_tier",
				"profile",
				"default_permissions",
				"model_context_window",
				"model_auto_compact_token_limit",
			].some((field) => fields.has(field))
		)
			throw HotForkRejection.withMessage("capability_unavailable", "父会话权限、服务档或上下文配置尚未校准");
		throw HotForkRejection.withMessage("tools_not_measured", "插件、MCP 或启动配置尚未校准");
	}
	if ((checked.data.config.model_provider ?? "openai") !== t.modelProvider)
		throw new HotForkRejection("route_not_measured");
	const defaults = checked.data.config.features.remote_plugin;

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
		throw HotForkRejection.withMessage("guidance_not_measured", "当前任务存在未校准的自定义指导");
	const guidance = checked.data.config.developer_instructions;
	if (guidance !== (recorded?.append.text ?? null))
		throw HotForkRejection.withMessage("guidance_not_measured", "任务启动指导与当前宿主配置不符");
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
		throw HotForkRejection.withMessage("guidance_not_measured", "当前任务指导不属于已核验的主会话配置");
	childShellExclusions(actual);
	const provider = t.modelProvider;
	if (provider === "openai") {
		if (!z.object({ config: z.object({ model_providers: noEntries }) }).safeParse(actual).success)
			throw HotForkRejection.withMessage("route_not_measured", "存在未校准的自定义模型路由");
		const account = z
			.object({ account: z.object({ type: z.literal("chatgpt") }) })
			.safeParse(await port.request("account/read", { refreshToken: false }));
		if (!account.success) throw HotForkRejection.withMessage("route_not_measured", "未确认 ChatGPT 订阅通道");
	}
	const {
		turnId,
		generation,
		responseId,
		transcriptDigest,
		priorRequest,
		createdThisLaunch,
		protocol,
		lastRequest,
		lastUsageAt,
		lastTurnRequestCount,
		serviceTier,
		contextWindow,
	} = await withCodexNativeObservationReadSlot(() =>
		readCompletion(
			t.path,
			{
				threadId,
				cwd: t.cwd,
				startedAt,
				version,
				provider,
				model: t.model,
				effort: t.reasoningEffort,
			},
			signal,
			cache,
		),
	);
	const cacheExpiresAt = lastUsageAt + hotForkObservationWindowMs;
	const { tools, declaration } = await readNativeToolProfile(port, threadId, defaults, signal, cacheExpiresAt);
	const config: ForkConfiguration = {
		harness: "codex",
		version,
		createdThisLaunch,
		protocol,
		model: t.model,
		effort: t.reasoningEffort,
		route: provider === "openai" ? "chatgpt/openai/standard" : "unverified",
		path: "app-server/ephemeral/lastTurnId",
		tools,
		...(declaration ? { toolDeclaration: declaration } : {}),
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
		generation,
		responseId,
		transcriptDigest,
		lastUsageAt,
		lastTurnRequestCount,
		contextWindow: Math.min(contextWindow, checked.data.config.model_context_window ?? contextWindow),
		autoCompactTokenLimit: checked.data.config.model_auto_compact_token_limit ?? undefined,
		priorInputUpper: declaration
			? observedCatalogUpper(
					hostInstance,
					createHash("sha256")
						.update(JSON.stringify([threadId, generation, config, guidance]))
						.digest("hex"),
					priorRequest && priorRequest.at < lastUsageAt ? priorRequest : undefined,
					Date.now(),
				)
			: undefined,
		guidanceBytes: guidance ? Buffer.byteLength(guidance) : 0,
		cacheExpiresAt,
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
	const cache: EvidenceCache = {};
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
			const observe = (connection: CodexAppServerRequestPort) =>
				observeManagedParent(connection, summary, signal, cache);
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
