import { isDeepStrictEqual } from "node:util";
import { withRunningCodexAppServerControlSocketConnection } from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import {
	assertCodexNativeConversationLoadedByCurrentHost,
	type CodexAppServerRequestPort,
	readCodexConversationTurnPageWithCapabilityFallback,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import { resolveLastAgentConversationPromptCacheReferenceObservation } from "../core/agent-conversation-activity-observation";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolveSessionFacets } from "../core/session-activity";
import type { Capability, ParentObservation } from "./capability";
import { CodexForkTurns } from "./codex";
import { openHotFork } from "./session";

export interface TaskForkBinding {
	workspaceId: string;
	conversationSessionId: string;
	directory: string;
	signal: AbortSignal;
	// 由任务宿主在归属、Stop、权限检查后读取。缺少真实启动快照或单请求用量返回 null。
	read: () => Promise<{ summary: RuntimeTaskSessionSummary; observation: ParentObservation } | null>;
	handleChildRequest: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
}
export async function readBoundSource(binding: TaskForkBinding, requireBoundary = true) {
	binding.signal.throwIfAborted();
	const current = await binding.read();
	if (!current) throw new Error("缺少原生启动配置或父请求用量");
	const { summary, observation } = current;
	const endpoint = summary.codexNativeSessionControlEndpoint;
	const id = summary.agentNativeConversationSessionIdentity;
	const facets = resolveSessionFacets(summary);
	if (requireBoundary && (facets.turnOwner !== "user" || facets.userTurnKind !== "review"))
		throw new Error("父会话不在完整回合边界");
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
		throw new Error("控制端点与父会话归属不符");
	if (
		!summary.startedAt ||
		!anchor ||
		anchor.observedAtMs < summary.startedAt ||
		anchor.observedAtMs > Date.now() ||
		anchor.evidenceKind ===
			"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request"
	)
		throw new Error("当前进程没有有效父缓存锚点");
	return {
		endpoint: structuredClone(endpoint),
		source: { ...observation, cacheExpiresAt: Math.min(observation.cacheExpiresAt, anchor.observedAtMs + 60000) },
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
		throw new Error("原生末轮与捕获边界不符");
}

// 只占用本次连接，禁止对主线程 unsubscribe。Stop 先中止子回合，再关闭客户端。
export async function withCodexTaskHotFork<T>(
	binding: TaskForkBinding,
	key: string,
	requested: Capability[],
	consume: (child: Awaited<ReturnType<typeof openHotFork>>) => Promise<T>,
) {
	const { endpoint, source } = await readBoundSource(binding);
	const turns = new CodexForkTurns();
	const stop = new AbortController();
	const signal = AbortSignal.any([binding.signal, stop.signal]);
	let childId: string | undefined;
	return withRunningCodexAppServerControlSocketConnection(
		async (port) => {
			const observe = async (requireBoundary = true) => {
				const latest = await readBoundSource(binding, requireBoundary);
				if (
					!isDeepStrictEqual(latest.endpoint, endpoint) ||
					latest.source.session.thread.id !== source.session.thread.id
				)
					throw new Error("控制宿主已变化");
				if (requireBoundary) await verifyCompletedTurn(port, latest.source);
				return latest.source;
			};
			const child = await openHotFork(
				{ observe, signal, port, turns, directory: binding.directory },
				key,
				requested,
			);
			childId = child.snapshot.childId;
			try {
				return await consume(child);
			} finally {
				await child.close();
				stop.abort();
			}
		},
		{
			socketPath: endpoint.socketPath,
			requestTimeoutMs: 10000,
			onNotification: turns.notify,
			onConnectionClosed: () => {
				stop.abort();
				turns.close();
			},
			onServerRequest: async (method, params) => {
				signal.throwIfAborted();
				if (!childId || params.threadId !== childId) throw new Error("拒绝无归属的分身交互");
				const turnSignal = await turns.interactionSignal(childId, params.turnId);
				const reply = await binding.handleChildRequest(method, params, turnSignal);
				signal.throwIfAborted();
				turnSignal.throwIfAborted();
				return reply;
			},
		},
	);
}
