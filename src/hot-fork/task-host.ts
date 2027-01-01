import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification } from "../codex-native-session-control-host/prepare-codex-native-session-control-host-launch";
import {
	CodexAppServerControlSocketRequestError,
	withRunningCodexAppServerControlSocketConnection,
} from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import {
	assertCodexNativeConversationLoadedByCurrentHost,
	type CodexAppServerRequestPort,
	readCodexConversationTurnPageWithCapabilityFallback,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import { resolveLastAgentConversationPromptCacheReferenceObservation } from "../core/agent-conversation-activity-observation";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import type { CodexNativeSessionControlEndpoint } from "../core/codex-native-session-control-endpoint-contract";
import { resolveSessionFacets } from "../core/session-activity";
import { type Capability, hotForkObservationWindowMs, type ParentObservation } from "./capability";
import { CodexForkTurns } from "./codex";
import { verifyControlVersion } from "./parent-observation";
import { HotForkRejection, ParentNotReadyError } from "./rejection";
import { type HotFork, type HotForkHost, openHotFork, openHotForkPair } from "./session";

export interface TaskForkBinding {
	workspaceId: string;
	conversationSessionId: string;
	directory: string;
	signal: AbortSignal;
	// 由任务宿主在归属、Stop、权限检查后读取。缺少真实启动快照或单请求用量返回 null。
	readOwner?: () => Promise<RuntimeTaskSessionSummary | null>;
	read: (
		connection?: CodexAppServerRequestPort,
		signal?: AbortSignal,
	) => Promise<{ summary: RuntimeTaskSessionSummary; observation: ParentObservation } | null>;
	handleChildRequest: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
}
export async function readBoundSource(
	binding: TaskForkBinding,
	requireBoundary = true,
	port?: CodexAppServerRequestPort,
	signal?: AbortSignal,
) {
	binding.signal.throwIfAborted();
	const current = await binding.read(port, signal);
	if (!current) throw HotForkRejection.withMessage("source_changed", "缺少原生启动配置或父请求用量");
	const { summary, observation } = current;
	const endpoint = summary.codexNativeSessionControlEndpoint;
	const id = summary.agentNativeConversationSessionIdentity;
	const facets = resolveSessionFacets(summary);
	const anchor = resolveLastAgentConversationPromptCacheReferenceObservation(summary);
	if (
		summary.agentId !== "codex" ||
		id?.sourceAgentId !== "codex" ||
		id.nativeSessionId !== observation.session.thread.id ||
		!endpoint ||
		endpoint.workspaceId !== binding.workspaceId ||
		summary.taskId !== binding.conversationSessionId ||
		endpoint.conversationSessionId !== summary.taskId ||
		endpoint.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId ||
		endpoint.runtimeSessionIncarnationId !== observation.hostInstance ||
		facets.liveness !== "live"
	)
		throw HotForkRejection.withMessage("source_changed", "控制端点与父会话归属不符");
	// 原生线程可能先于 Stop Hook 退回空闲。仅在同一活体且交棒待确认时允许重试。
	if (requireBoundary && facets.turnOwner === "agent") throw new ParentNotReadyError("父会话尚未完成交棒");
	if (requireBoundary && (facets.turnOwner !== "user" || facets.userTurnKind !== "review"))
		throw HotForkRejection.withMessage("source_changed", "父会话不在完整回合边界");
	if (
		!summary.startedAt ||
		!anchor ||
		anchor.observedAtMs < summary.startedAt ||
		anchor.observedAtMs > Date.now() ||
		anchor.evidenceKind ===
			"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request"
	)
		throw HotForkRejection.withMessage("cache_expired", "当前进程没有有效父缓存锚点");
	return {
		endpoint: structuredClone(endpoint),
		source: {
			...observation,
			cacheExpiresAt: Math.min(
				observation.cacheExpiresAt,
				(observation.lastUsageAt ?? anchor.observedAtMs) + hotForkObservationWindowMs,
			),
		},
	};
}
export async function verifyCompletedTurn(port: CodexAppServerRequestPort, source: ParentObservation) {
	const threadId = source.session.thread.id;
	await assertCodexNativeConversationLoadedByCurrentHost(port, threadId);
	const page = await readCodexConversationTurnPageWithCapabilityFallback(port, threadId, {
		cursor: null,
		sortDirection: "desc",
		limit: 1,
		itemsView: "summary",
	});
	if (page.data[0]?.id !== source.turnId || page.data[0].status !== "completed")
		throw HotForkRejection.withMessage("source_changed", "原生末轮与捕获边界不符");
}

async function childStatus(port: CodexAppServerRequestPort, childId: string) {
	const state = z
		.object({
			thread: z.object({
				id: z.literal(childId),
				ephemeral: z.literal(true),
				status: z.object({ type: z.string() }),
			}),
		})
		.parse(await port.request("thread/read", { threadId: childId, includeTurns: false }));
	return state.thread.status.type;
}
// interrupt 回执仅表示原生端接受了请求。子线程停止后再清终端，避免迟到的后台进程漏清。
async function waitForIdle(port: CodexAppServerRequestPort, childId: string) {
	const deadline = Date.now() + 5000;
	while ((await childStatus(port, childId)) !== "idle") {
		if (Date.now() >= deadline) throw new Error("子回合中断状态未确认");
		await delay(100);
	}
}
// 断开时仅对持有创建回执的临时子线程做善后，禁止恢复、重新投递或凭历史猜测 turnId。
export async function recoverDisconnectedChild(
	endpoint: CodexNativeSessionControlEndpoint,
	childId: string,
	method: string,
	params: Record<string, unknown>,
	observedVersion?: string,
	interruptAcknowledged = false,
) {
	if (params.threadId !== childId || !(method === "turn/interrupt" || method === "thread/backgroundTerminals/clean"))
		throw new Error("不支持的断连操作");
	if (method === "turn/interrupt" && !(typeof params.turnId === "string" && params.turnId))
		throw new Error("缺少子回合身份");
	if (!isDeepStrictEqual(await readOwnedCodexNativeControlEndpointFromDurableLaunchSpecification(endpoint), endpoint))
		throw HotForkRejection.withMessage("source_changed", "原宿主不可核实");
	return withRunningCodexAppServerControlSocketConnection(
		async (repair) => {
			const version = verifyControlVersion(repair, endpoint.cliVersion);
			if (observedVersion !== undefined && version !== observedVersion) throw new HotForkRejection("source_changed");
			const status = await childStatus(repair, childId);
			if (method === "turn/interrupt" && status === "idle") return;
			if (method === "turn/interrupt" && interruptAcknowledged) return waitForIdle(repair, childId);
			if (method === "thread/backgroundTerminals/clean" && status !== "idle") await waitForIdle(repair, childId);
			const result = await repair.request(method, params);
			if (method === "turn/interrupt") await waitForIdle(repair, childId);
			return result;
		},
		{ socketPath: endpoint.socketPath, requestTimeoutMs: 3000 },
	);
}

// 只占用本次连接，禁止对主线程 unsubscribe。Stop 先中止子回合，再关闭客户端。
async function withBoundForks<T, Children extends readonly HotFork[]>(
	binding: TaskForkBinding,
	capture: (host: HotForkHost) => Promise<Children>,
	consume: (children: Children) => Promise<T>,
) {
	const { endpoint, source } = await readBoundSource(binding);
	const turns = new CodexForkTurns();
	const stop = new AbortController();
	const signal = AbortSignal.any([binding.signal, stop.signal]);
	const assertOwner = async () => {
		if (!binding.readOwner) return;
		const owner = await binding.readOwner();
		if (
			!owner ||
			owner.taskId !== binding.conversationSessionId ||
			owner.agentId !== "codex" ||
			owner.agentNativeConversationSessionIdentity?.sourceAgentId !== "codex" ||
			resolveSessionFacets(owner).liveness !== "live" ||
			!isDeepStrictEqual(owner.codexNativeSessionControlEndpoint, endpoint) ||
			owner.agentNativeConversationSessionIdentity.nativeSessionId !== source.session.thread.id ||
			owner.runtimeSessionIncarnationId !== source.hostInstance
		)
			throw HotForkRejection.withMessage("source_changed", "父会话执行归属已改变");
	};
	const childIds = new Set<string>();
	const owns = (id: unknown): id is string =>
		typeof id === "string" && id !== source.session.thread.id && childIds.has(id);
	let disconnected = false;
	return withRunningCodexAppServerControlSocketConnection(
		async (connection) => {
			if (endpoint.cliVersion || source.config.protocol) {
				if (verifyControlVersion(connection, endpoint.cliVersion) !== source.config.version)
					throw new HotForkRejection("source_changed");
			}
			const port: CodexAppServerRequestPort = {
				...connection,
				request: async (method, params) => {
					const childId = params.threadId;
					if (!owns(childId) || (method !== "turn/interrupt" && method !== "thread/backgroundTerminals/clean"))
						return connection.request(method, params);
					let acknowledged = false;
					if (!disconnected) {
						try {
							const result = await connection.request(method, params);
							if (method === "turn/interrupt") {
								acknowledged = true;
								await waitForIdle(connection, childId);
							}
							return result;
						} catch (error) {
							if (
								!disconnected &&
								!(
									error instanceof CodexAppServerControlSocketRequestError &&
									["connection_error", "connection_closed", "protocol_error"].includes(error.outcome)
								)
							)
								throw error;
						}
					}
					// 已收到中断回执时，恢复连接仅确认 idle，不再发一次中断。
					return recoverDisconnectedChild(endpoint, childId, method, params, source.config.version, acknowledged);
				},
			};
			let initial = true;
			const observe = async (requireBoundary = true, turnSignal?: AbortSignal) => {
				if (!requireBoundary && binding.readOwner) {
					await assertOwner();
					return source;
				}
				const latest = initial
					? { source, endpoint }
					: await readBoundSource(binding, requireBoundary, connection, turnSignal);
				initial = false;
				if (
					!isDeepStrictEqual(latest.endpoint, endpoint) ||
					latest.source.session.thread.id !== source.session.thread.id
				)
					throw HotForkRejection.withMessage("source_changed", "控制宿主已变化");
				if (requireBoundary) await verifyCompletedTurn(port, latest.source);
				return latest.source;
			};
			const children = await capture({
				observe,
				signal,
				port,
				turns,
				directory: binding.directory,
				registerChild: (id) => {
					childIds.add(id);
				},
			});
			const close = () => {
				stop.abort();
				return Promise.allSettled(children.map((child) => child.close()));
			};
			let result: T;
			try {
				signal.throwIfAborted();
				result = await consume(children);
			} catch (error) {
				await close();
				throw error;
			}
			for (const cleanup of await close()) if (cleanup.status === "rejected") throw cleanup.reason;
			return result;
		},
		{
			socketPath: endpoint.socketPath,
			requestTimeoutMs: 10000,
			onNotification: turns.notify,
			onConnectionClosed: () => {
				disconnected = true;
				stop.abort();
				turns.close();
			},
			acceptServerRequest: (_method, params) => owns(params.threadId),
			onServerRequest: async (method, params) => {
				signal.throwIfAborted();
				const childId = params.threadId;
				if (!owns(childId)) throw new Error("拒绝无归属的分身交互");
				const turnSignal = await turns.interactionSignal(childId, params.turnId);
				await assertOwner();
				turnSignal.throwIfAborted();
				const reply = await binding.handleChildRequest(method, params, turnSignal);
				await assertOwner();
				signal.throwIfAborted();
				turnSignal.throwIfAborted();
				return reply;
			},
		},
	);
}
export function withCodexTaskHotFork<T>(
	binding: TaskForkBinding,
	key: string,
	requested: Capability[],
	consume: (child: HotFork) => Promise<T>,
) {
	return withBoundForks(
		binding,
		async (host) => [await openHotFork(host, key, requested)] as const,
		([child]) => consume(child),
	);
}

export function withCodexTaskHotForkPair<T>(
	binding: TaskForkBinding,
	keys: readonly [string, string],
	requested: Capability[],
	consume: (left: HotFork, right: HotFork) => Promise<T>,
) {
	return withBoundForks(
		binding,
		(host) => openHotForkPair(host, keys, requested),
		([left, right]) => consume(left, right),
	);
}
