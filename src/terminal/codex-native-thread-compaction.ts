import { z } from "zod";
import {
	type AgentConversationCurrentContextSnapshot,
	readAgentConversationCurrentContextSnapshot,
} from "../agent-session-history/agent-conversation-current-context-tokens-reader";
import { withRunningCodexAppServerControlSocketConnection } from "../codex-native-session-protocol/codex-app-server-control-socket-request-connection";
import {
	type CodexAppServerRequestPort,
	readCodexConversationTurnPageWithCapabilityFallback,
} from "../codex-native-session-protocol/codex-native-conversation-history";
import { resolveLastAgentConversationPromptCacheReferenceObservation } from "../core/agent-conversation-activity-observation";
import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolveSessionFacets } from "../core/session-activity";
import type { SilentIdleCompactionExecutionOutcome } from "../server/agent-session-idle-compaction-scheduler";

const loadedPageSchema = z.object({ data: z.array(z.string()), nextCursor: z.string().nullable() });
const nativeTurnsPageSchema = z.object({
	data: z.array(
		z.object({
			id: z.string().min(1),
			status: z.enum(["completed", "inProgress", "interrupted", "failed"]),
		}),
	),
	nextCursor: z.string().nullable(),
});

const DEFAULT_POLL_INTERVAL_MS = 1_000;

async function isCodexThreadLoaded(port: CodexAppServerRequestPort, threadId: string): Promise<boolean> {
	let cursor: string | null = null;
	const seenCursors = new Set<string>();
	do {
		const page = loadedPageSchema.parse(await port.request("thread/loaded/list", { cursor, limit: 100 }));
		if (page.data.includes(threadId)) return true;
		cursor = page.nextCursor;
		if (cursor !== null) {
			if (seenCursors.has(cursor)) return false;
			seenCursors.add(cursor);
		}
	} while (cursor !== null && seenCursors.size < 100);
	return false;
}

export interface ExecuteCodexSilentIdleCompactionInput {
	workspaceId: string;
	summary: RuntimeTaskSessionSummary;
	contextSnapshot: AgentConversationCurrentContextSnapshot;
	timeoutMs: number;
	signal?: AbortSignal;
	getLatestSummary?: () => RuntimeTaskSessionSummary | null;
	onCompactionCompleted?: (contextTokensAfter: number | null) => void;
	withControlSocket?: typeof withRunningCodexAppServerControlSocketConnection;
	readCurrentContextSnapshot?: typeof readAgentConversationCurrentContextSnapshot;
	pollIntervalMs?: number;
	now?: () => number;
	waitMilliseconds?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultWaitMillisecondsWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function doesSummaryStillMatchCodexSession(
	latest: RuntimeTaskSessionSummary | null | undefined,
	expectedIncarnationId: string | null | undefined,
	expectedThreadId: string,
	expectedTurnSequence: number | null | undefined,
	requireReviewUserTurn: boolean,
): boolean {
	if (!latest) return false;
	if (latest.agentId !== "codex") return false;
	if (expectedIncarnationId && latest.runtimeSessionIncarnationId !== expectedIncarnationId) return false;
	if (
		expectedTurnSequence !== undefined &&
		expectedTurnSequence !== null &&
		latest.agentResponseGenerationTurnSequence !== expectedTurnSequence
	) {
		return false;
	}
	const latestIdentity = latest.agentNativeConversationSessionIdentity;
	if (latestIdentity?.sourceAgentId !== "codex" || latestIdentity.nativeSessionId !== expectedThreadId) {
		return false;
	}
	if (requireReviewUserTurn) {
		const facets = resolveSessionFacets(latest);
		if (facets.liveness !== "live" || facets.turnOwner !== "user" || facets.userTurnKind !== "review") {
			return false;
		}
	}
	return true;
}

export async function executeCodexSilentIdleCompaction(
	input: ExecuteCodexSilentIdleCompactionInput,
): Promise<SilentIdleCompactionExecutionOutcome> {
	const { summary, workspaceId, contextSnapshot } = input;
	const endpoint = summary.codexNativeSessionControlEndpoint;
	const identity = summary.agentNativeConversationSessionIdentity;
	if (
		summary.agentId !== "codex" ||
		identity?.sourceAgentId !== "codex" ||
		!identity.nativeSessionId ||
		!endpoint ||
		endpoint.workspaceId !== workspaceId ||
		endpoint.conversationSessionId !== summary.taskId ||
		endpoint.runtimeSessionIncarnationId !== summary.runtimeSessionIncarnationId
	) {
		return {
			status: "failed",
			reason: "codex_control_socket_unavailable",
			detail: "Codex native control socket endpoint or thread identity is unavailable.",
		};
	}

	const threadId = identity.nativeSessionId;
	const capturedIncarnationId = summary.runtimeSessionIncarnationId;
	const capturedTurnSequence = summary.agentResponseGenerationTurnSequence;
	const withSocket = input.withControlSocket ?? withRunningCodexAppServerControlSocketConnection;
	const readSnapshot = input.readCurrentContextSnapshot ?? readAgentConversationCurrentContextSnapshot;
	const now = input.now ?? Date.now;
	const pollIntervalMs = input.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
	const waitMs = input.waitMilliseconds ?? defaultWaitMillisecondsWithSignal;
	const startedAt = now();
	const deadlineAt = startedAt + input.timeoutMs;
	const baselineCompactionCount = contextSnapshot.latestCompactionObservedCount;

	if (input.signal?.aborted) {
		return {
			status: "failed",
			reason: "compaction_aborted",
			detail: "Codex idle compaction was aborted before RPC dispatch.",
		};
	}

	let preflightOutcome: SilentIdleCompactionExecutionOutcome | null = null;
	try {
		preflightOutcome = await withSocket<SilentIdleCompactionExecutionOutcome | null>(
			async (port) => {
				if (input.signal?.aborted) {
					return {
						status: "failed",
						reason: "compaction_aborted",
						detail: "Codex idle compaction was aborted before thread check.",
					};
				}
				const loaded = await isCodexThreadLoaded(port, threadId);
				if (!loaded) {
					return {
						status: "failed",
						reason: "codex_thread_not_loaded",
						detail: `Codex thread ${threadId} is not loaded in app-server.`,
					};
				}
				const turnsPage = nativeTurnsPageSchema.parse(
					await readCodexConversationTurnPageWithCapabilityFallback(port, threadId, {
						cursor: null,
						limit: 5,
						sortDirection: "desc",
						itemsView: "summary",
					}),
				);
				if (turnsPage.data.some((turn) => turn.status === "inProgress")) {
					return {
						status: "skipped",
						reason: "native_execution_still_active",
						detail: "Codex thread has an inProgress turn; skipping idle compaction.",
					};
				}
				if (input.signal?.aborted) {
					return {
						status: "failed",
						reason: "compaction_aborted",
						detail: "Codex idle compaction was aborted before thread/compact/start.",
					};
				}
				if (
					input.getLatestSummary &&
					!doesSummaryStillMatchCodexSession(
						input.getLatestSummary(),
						capturedIncarnationId,
						threadId,
						capturedTurnSequence,
						true,
					)
				) {
					return {
						status: "skipped",
						reason: "native_execution_still_active",
						detail:
							"Codex session state, turn sequence, or awaiting-user-decision kind changed before thread/compact/start.",
					};
				}
				// 通过 app-server RPC 触发压缩，不触碰 TUI 输入框，完整保留用户草稿。
				await port.request("thread/compact/start", { threadId });
				return null;
			},
			{
				socketPath: endpoint.socketPath,
				clientName: "kanban_idle_context_compaction",
				requestTimeoutMs: Math.min(10_000, Math.max(1_000, input.timeoutMs)),
			},
		);
	} catch (error) {
		return {
			status: "failed",
			reason: "codex_compact_rpc_failed",
			detail: error instanceof Error ? error.message : String(error),
		};
	}

	if (preflightOutcome !== null) {
		return preflightOutcome;
	}

	// 等待 PostCompact hook 或 rollout context_compacted 证据确认完成，严格核对代际与原生线程 ID 一致。
	while (now() < deadlineAt) {
		if (input.signal?.aborted) {
			return {
				status: "failed",
				reason: "compaction_aborted",
				detail: "Codex idle compaction aborted while waiting for confirmation.",
			};
		}
		const latestSummary = input.getLatestSummary ? input.getLatestSummary() : summary;
		if (
			!doesSummaryStillMatchCodexSession(latestSummary, capturedIncarnationId, threadId, capturedTurnSequence, false)
		) {
			return {
				status: "failed",
				reason: "session_identity_changed_during_compaction",
				detail: "Codex session restarted or switched thread while awaiting compaction confirmation.",
			};
		}
		const verifiedSummary = latestSummary as RuntimeTaskSessionSummary;
		const cacheRef = resolveLastAgentConversationPromptCacheReferenceObservation(verifiedSummary);
		if (
			cacheRef?.evidenceKind ===
				"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request" &&
			cacheRef.observedAtMs >= startedAt
		) {
			const afterTokens = cacheRef.mainAgentConversationContextTokenCountAfterCompactionReportedByHarness ?? null;
			if (!input.signal?.aborted) {
				input.onCompactionCompleted?.(afterTokens);
			}
			return {
				status: "completed",
				contextTokensAfter: afterTokens,
				detail: "Codex idle compaction confirmed via PostCompact hook.",
			};
		}

		const latestSnapshot = await readSnapshot({ summary: verifiedSummary });
		if (input.signal?.aborted) {
			return {
				status: "failed",
				reason: "compaction_aborted",
				detail: "Codex idle compaction aborted after transcript poll.",
			};
		}
		const postReadSummary = input.getLatestSummary ? input.getLatestSummary() : verifiedSummary;
		if (
			!doesSummaryStillMatchCodexSession(
				postReadSummary,
				capturedIncarnationId,
				threadId,
				capturedTurnSequence,
				false,
			)
		) {
			return {
				status: "failed",
				reason: "session_identity_changed_during_compaction",
				detail: "Codex session changed before recording compaction completion.",
			};
		}
		if (
			latestSnapshot &&
			(latestSnapshot.latestCompactionObservedCount > baselineCompactionCount ||
				(latestSnapshot.recentlyCompactedWithoutNewTurn && !contextSnapshot.recentlyCompactedWithoutNewTurn))
		) {
			input.onCompactionCompleted?.(latestSnapshot.currentContextTokens);
			return {
				status: "completed",
				contextTokensAfter: latestSnapshot.currentContextTokens,
				detail: "Codex idle compaction confirmed via rollout transcript.",
			};
		}

		await waitMs(Math.min(pollIntervalMs, Math.max(50, deadlineAt - now())), input.signal);
	}

	return {
		status: "failed",
		reason: "codex_compaction_confirmation_timeout",
		detail: `Timed out after ${input.timeoutMs}ms waiting for Codex compaction confirmation.`,
	};
}
