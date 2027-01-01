import { isLocalNativeChatSession } from "@runtime-agent-catalog";
import { isNeverStartedPlaceholderTaskSessionSummary } from "@runtime-session-activity";
import {
	RUNTIME_WORKSPACE_METADATA_PROBE_SCOPE_URL_SEARCH_PARAM,
	resolveWorkspaceMetadataProbeScopeDeclaredForWorkspace,
} from "@runtime-state-stream-workspace-metadata-probe-scope-declaration";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { getDetailTerminalTaskId } from "@/hooks/use-terminal-panels";
import {
	attachPtyHostDiagnosticsSubscriptionSender,
	notifyAgentSessionPtyHostDiagnosticsUpdated,
} from "@/runtime/agent-session-pty-host-diagnostics-query";
import { reloadBrowserIfServedBuildAssetsChanged } from "@/runtime/browser-build-asset-refresh";
import { readClaudeAccountUsageMonitorSnapshot } from "@/runtime/claude-account-usage-monitor-query";
import { observeDailyWorkProgressStatisticsUpdated } from "@/runtime/daily-work-progress-statistics-invalidation-events";
import {
	isWebSocketClosedBecauseKanbanRuntimeIsHotRestarting,
	KANBAN_RUNTIME_HOT_RESTART_RECONNECTING_MESSAGE,
} from "@/runtime/kanban-runtime-hot-restart-websocket-close";
import { reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime } from "@/runtime/kanban-web-ui-page-load-request-origin-nonce-store";
import { notifyPeerKanbanInstanceRecovered } from "@/runtime/peer-kanban-instance-recovery-events";
import { notifyPromptLibraryInvalidated } from "@/runtime/prompt-library-invalidation-events";
import {
	MAX_SNAPSHOT_RECOVERY_ATTEMPTS,
	RuntimeStateStreamVersionedReceiver,
	SNAPSHOT_RECOVERY_INTERVAL_MS,
} from "@/runtime/runtime-state-stream-versioned-receiver";
import type {
	RuntimeExploratoryFindingEntry,
	RuntimeInitiative,
	RuntimeNotificationFeedEntry,
	RuntimeProjectSummary,
	RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	RuntimeStateStreamClientMessage,
	RuntimeStateStreamExplorationThreadGraphUpdatedMessage,
	RuntimeStateStreamExploratoryFindingsUpdatedMessage,
	RuntimeStateStreamMessage,
	RuntimeStateStreamNotificationLogUpdatedMessage,
	RuntimeStateStreamPeerUnreadHandoffTasksUpdatedMessage,
	RuntimeStateStreamProjectsMessage,
	RuntimeStateStreamQueuedTaskPromptDeliveriesUpdatedMessage,
	RuntimeStateStreamSnapshotMessage,
	RuntimeStateStreamTaskChatClearedMessage,
	RuntimeStateStreamTaskChatMessage,
	RuntimeStateStreamTaskReadyForReviewMessage,
	RuntimeTaskChatMessage,
	RuntimeTaskSessionSummary,
	RuntimeWorkspaceMetadata,
	RuntimeWorkspaceMetadataProbeScopeDeclaredByStreamClient,
	RuntimeWorkspaceStateResponse,
} from "@/runtime/types";
import { fetchWorkspaceState } from "@/runtime/workspace-state-query";
import { observeClaudeAccountUsageMonitorSnapshot } from "@/stores/claude-account-usage-monitor-store";
import {
	observeRuntimeSystemLoadAndRuntimeStatusSnapshot,
	updateRuntimeSystemStatusStreamConnectionState,
} from "@/stores/runtime-system-load-and-runtime-status-store";
import { notifySubscriptionQuotaForecastInvalidated } from "@/stores/subscription-quota-forecast-store";
import { observeTaskLookupConversationUpdated } from "@/stores/task-lookup-conversation-update-store";
import {
	replaceTaskResourceUsageSnapshots,
	resetTaskResourceUsageSnapshotStore,
} from "@/stores/task-resource-usage-snapshot-store";
import {
	attachTaskVisualizationRuntimeStreamSender,
	deliverTaskVisualizationStreamMessage,
	notifyTaskVisualizationStreamDisconnected,
	notifyTaskVisualizationStreamReconnected,
} from "@/stores/task-visualization-browser-bridge";
import {
	readWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab,
	subscribeToWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab,
} from "@/stores/workspace-metadata-probe-scope-declaration-inputs-of-browser-tab-store";
import { startBrowserMeasurement } from "./browser-performance";

const STREAM_RECONNECT_BASE_DELAY_MS = 500;
const STREAM_RECONNECT_MAX_DELAY_MS = 5_000;

// 旧协议和主动刷新允许省略会话。只有旧看板上的卡片消失或被同号新卡取代，才丢弃它的历史摘要。
export function discardSessionsOfReplacedCards(
	sessions: RuntimeWorkspaceStateResponse["sessions"],
	previousBoard: RuntimeWorkspaceStateResponse["board"] | undefined,
	nextBoard: RuntimeWorkspaceStateResponse["board"],
): RuntimeWorkspaceStateResponse["sessions"] {
	if (!previousBoard || previousBoard === nextBoard) return sessions;
	const nextIdentities = new Map<string, number>();
	for (const column of nextBoard.columns) for (const card of column.cards) nextIdentities.set(card.id, card.createdAt);
	const replaced = new Set<string>();
	for (const column of previousBoard.columns) {
		for (const card of column.cards) {
			if (nextIdentities.get(card.id) === card.createdAt) continue;
			replaced.add(card.id);
			replaced.add(getDetailTerminalTaskId(card.id));
		}
	}
	if (!replaced.size) return sessions;
	let retained: typeof sessions | undefined;
	for (const [id, summary] of Object.entries(sessions)) {
		if (!replaced.has(summary.taskConversationSessionMetadata?.workspaceTaskId ?? id)) continue;
		retained ??= { ...sessions };
		delete retained[id];
	}
	return retained ?? sessions;
}

// 合并规则是「updatedAt 单调」：只接受不比手上更旧的记录。
//
// 注意本函数**只合并、从不删除**：某个 taskId 一旦进过这张表，就不会因为后续推流不再包含它而消失。
// 「跨 workspace 的外来条目在此累积」是另一个已知问题（看板卡 c0724），本文件的守卫不覆盖它——
// 别因为这里有守卫就以为归属问题已经解决了。
//
// 引用纪律：整批没有任何 key 被实际替换时返回入参原引用（惰性拷贝，首个真实写入才 spread），
// 让 reducer / setSessions 的 Object.is bailout 生效——150ms 一批的推流里大量批次内容并没动，
// 为它们白产新对象就是白触发一轮渲染。
export function mergeTaskSessionSummaries(
	currentSessions: Record<string, RuntimeTaskSessionSummary>,
	summaries: RuntimeTaskSessionSummary[],
): Record<string, RuntimeTaskSessionSummary> {
	if (summaries.length === 0) {
		return currentSessions;
	}
	let nextSessions: Record<string, RuntimeTaskSessionSummary> | null = null;
	for (const summary of summaries) {
		const existing = (nextSessions ?? currentSessions)[summary.taskId];
		// 唯一一种「更新的 updatedAt 反而信息更少」的情况：服务端因为前端聚焦了这张卡而就地造出一条
		// 全 null 的占位 summary（session-manager 的 ensureEntry）。它的 updatedAt 是「刚被凭空造出来」，
		// 不是「掌握了更新的事实」。放它盖掉手上那条记着 agentId 的记录，就会让 TUI 变全白、
		// 「重启终端会话」灰掉，且这条空壳还会随下一次 saveState 落盘、把损坏变成永久性的。
		if (
			existing &&
			!isNeverStartedPlaceholderTaskSessionSummary(existing) &&
			isNeverStartedPlaceholderTaskSessionSummary(summary)
		) {
			continue;
		}
		if (!existing || existing.updatedAt <= summary.updatedAt) {
			if (nextSessions === null) {
				nextSessions = { ...currentSessions };
			}
			nextSessions[summary.taskId] = summary;
		}
	}
	return nextSessions ?? currentSessions;
}

// task_sessions_updated 的旁路出口：这条消息 150ms 一批、是最高频推流，不再进 reducer（不为它新建
// workspaceState、不让 App 多渲染一次）。useWorkspaceSync 挂载时把「summaries → 一次 setSessions 合并」
// 注册成 applier，stream hook 收到该批消息直接调用；App 持有这个 ref 并在两个 hook 之间接线。
// workspaceId 是这批摘要所属的项目（流只转发当前连着的项目的批次）。接收方据此分辨「切项目之后新项目推来的
// 摘要」与「上一个项目残留的同号任务摘要」——taskId 跨项目会撞号。
export type StreamedTaskSessionSummariesApplier = (
	summaries: RuntimeTaskSessionSummary[],
	workspaceId: string,
	options?: { replaceSessionMembership: boolean },
) => void;
export interface StreamedTaskSessionSummariesApplierRef {
	current: StreamedTaskSessionSummariesApplier | null;
}

// 快照下发的是「跨全部 workspace 的扁平 feed」，按 workspaceId 分桶存，便于 notification_log_updated 增量按桶替换。
function bucketNotificationFeedByWorkspaceId(
	entries: RuntimeNotificationFeedEntry[],
): Record<string, RuntimeNotificationFeedEntry[]> {
	const byWorkspaceId: Record<string, RuntimeNotificationFeedEntry[]> = {};
	for (const entry of entries) {
		const bucket = byWorkspaceId[entry.workspaceId] ?? [];
		bucket.push(entry);
		byWorkspaceId[entry.workspaceId] = bucket;
	}
	return byWorkspaceId;
}

// project 被移除后裁剪通知桶：只保留仍存在的 workspace。removeProject 只广播 projects_updated、不发通知增量，
// 若不裁剪，被删 repo 的桶会原样留在客户端内存——铃铛残留其通知且点击跳转失败（切到已删 project 是 no-op）。
// 无 stale 桶时返回原对象，保持引用稳定、不触发无谓重渲染。
function pruneNotificationLogToWorkspaces(
	byWorkspaceId: Record<string, RuntimeNotificationFeedEntry[]>,
	liveWorkspaceIds: ReadonlySet<string>,
): Record<string, RuntimeNotificationFeedEntry[]> {
	const staleWorkspaceIds = Object.keys(byWorkspaceId).filter((workspaceId) => !liveWorkspaceIds.has(workspaceId));
	if (staleWorkspaceIds.length === 0) {
		return byWorkspaceId;
	}
	const pruned = { ...byWorkspaceId };
	for (const workspaceId of staleWorkspaceIds) {
		delete pruned[workspaceId];
	}
	return pruned;
}

function getRuntimeStreamUrl(
	workspaceId: string | null,
	workspaceMetadataProbeScope: RuntimeWorkspaceMetadataProbeScopeDeclaredByStreamClient,
	options: { forceRecheckPeerAvailability?: boolean } = {},
): string {
	const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
	const url = new URL(`${protocol}//${window.location.host}/api/runtime/ws`);
	url.searchParams.set("stateProtocolVersion", "2");
	if (workspaceId) {
		url.searchParams.set("workspaceId", workspaceId);
	}
	if (options.forceRecheckPeerAvailability) {
		url.searchParams.set("forceRecheck", "1");
	}
	url.searchParams.set(
		RUNTIME_WORKSPACE_METADATA_PROBE_SCOPE_URL_SEARCH_PARAM,
		JSON.stringify(workspaceMetadataProbeScope),
	);
	return url.toString();
}

function resolveWorkspaceMetadataProbeScopeOfThisBrowserTabForWorkspace(
	workspaceId: string | null,
): RuntimeWorkspaceMetadataProbeScopeDeclaredByStreamClient {
	return resolveWorkspaceMetadataProbeScopeDeclaredForWorkspace(
		readWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab(),
		workspaceId ?? "",
	);
}

export interface UseRuntimeStateStreamResult {
	streamServerError: string | null;
	currentProjectId: string | null;
	projects: RuntimeProjectSummary[];
	initiatives: RuntimeInitiative[] | undefined;
	hasAuthoritativeInitiativeSnapshot: boolean;
	workspaceState: RuntimeWorkspaceStateResponse | null;
	workspaceMetadata: RuntimeWorkspaceMetadata | null;
	latestTaskChatMessage: RuntimeStateStreamTaskChatMessage | null;
	taskChatMessagesByTaskId: Record<string, RuntimeTaskChatMessage[]>;
	taskChatGapRevisionByTaskId: Record<string, number>;
	latestTaskReadyForReview: RuntimeStateStreamTaskReadyForReviewMessage | null;
	taskReadyForReviewEvents: RuntimeStateStreamTaskReadyForReviewMessage[];
	// 流（重）连握手代数：每次快照递增（每次快照 = 一次（重）连握手完成）。推送只覆盖「在场期间」
	// 的变更；断连窗口的变更不补发，消费者以它为重连信号重查对齐。
	streamSnapshotGeneration: number;
	// Exploratory findings 推送（蓝图 §D.3 exploratory_findings_updated）：workspace 级全量
	// 替换（集合恒小，上限 500）；null = 尚未收到过推送。不搭车 summary 广播，
	// 断连窗口的变更靠重连后 getFindings 重查对齐（重连信号 = streamSnapshotGeneration）。
	exploratoryFindings: RuntimeExploratoryFindingEntry[] | null;
	// exploration thread graph 推送（B.2 exploration_thread_graph_updated）：**按 exploration 分**，
	// 不是 workspace 级全量——一个 workspace 下可以有多张图。这里只保留最近一条推送（同
	// latestTaskReadyForReview 的模式），由 use-exploration-thread-graph 按 explorationId 过滤后消费；
	// 存成按 id 索引的表会随打开过的卡片数无界增长。
	latestExplorationThreadGraphUpdate: RuntimeStateStreamExplorationThreadGraphUpdatedMessage | null;
	// 排队 prompt 投影推送（queued_task_prompt_deliveries_updated）：当前 workspace 的整份替换；null = 尚未
	// 收到过推送。与 findings 同一纪律——断连窗口不补发，重连后由消费者经 streamSnapshotGeneration 重查对齐。
	queuedTaskPromptDeliveryProjectionsByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId | null;
	// 跨 repo 聚合的通知 feed，按 workspaceId 分桶（切项目不清空——铃铛看整台服务器）。
	notificationLogByWorkspaceId: Record<string, RuntimeNotificationFeedEntry[]>;
	// 跨实例对端未读交棒红点映射（<peerId>~<workspaceId> -> taskId[]），严格独立于本机通知铃铛与 OS 弹窗。
	peerUnreadHandoffTaskIdsByWorkspaceId: Record<string, string[]>;
	streamError: string | null;
	isRuntimeDisconnected: boolean;
	hasReceivedSnapshot: boolean;
	initialSnapshotRecoveryFailed: boolean;
	recheckProjectAvailability: () => void;
}

interface RuntimeStateStreamStore {
	streamServerError: string | null;
	requestedWorkspaceId: string | null;
	currentProjectId: string | null;
	projects: RuntimeProjectSummary[];
	initiatives: RuntimeInitiative[] | undefined;
	hasAuthoritativeInitiativeSnapshot: boolean;
	workspaceState: RuntimeWorkspaceStateResponse | null;
	workspaceMetadata: RuntimeWorkspaceMetadata | null;
	latestTaskChatMessage: RuntimeStateStreamTaskChatMessage | null;
	taskChatMessagesByTaskId: Record<string, RuntimeTaskChatMessage[]>;
	taskChatGapRevisionByTaskId: Record<string, number>;
	latestTaskReadyForReview: RuntimeStateStreamTaskReadyForReviewMessage | null;
	taskReadyForReviewEvents: RuntimeStateStreamTaskReadyForReviewMessage[];
	streamSnapshotGeneration: number;
	exploratoryFindings: RuntimeExploratoryFindingEntry[] | null;
	latestExplorationThreadGraphUpdate: RuntimeStateStreamExplorationThreadGraphUpdatedMessage | null;
	queuedTaskPromptDeliveryProjectionsByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId | null;
	notificationLogByWorkspaceId: Record<string, RuntimeNotificationFeedEntry[]>;
	peerUnreadHandoffTaskIdsByWorkspaceId: Record<string, string[]>;
	streamError: string | null;
	isRuntimeDisconnected: boolean;
	hasReceivedSnapshot: boolean;
	initialSnapshotRecoveryFailed: boolean;
}

type RuntimeStateStreamAction =
	| { type: "connection_requested"; workspaceId: string | null; forceReset?: boolean }
	| { type: "stream_connected" }
	| { type: "stream_server_error"; message: string | null }
	| { type: "initial_snapshot_recovery_exhausted" }
	| { type: "snapshot"; payload: RuntimeStateStreamSnapshotMessage; authoritativeSessions?: boolean }
	| {
			type: "projects_updated";
			payload: RuntimeStateStreamProjectsMessage;
			nextProjectId: string | null;
	  }
	| { type: "task_chat_message"; payload: RuntimeStateStreamTaskChatMessage; gap: boolean }
	| { type: "task_chat_generation_changed"; taskId: string }
	| { type: "task_chat_cleared"; payload: RuntimeStateStreamTaskChatClearedMessage }
	| { type: "workspace_metadata_updated"; workspaceMetadata: RuntimeWorkspaceMetadata }
	| { type: "task_ready_for_review"; payload: RuntimeStateStreamTaskReadyForReviewMessage }
	| { type: "notification_log_updated"; payload: RuntimeStateStreamNotificationLogUpdatedMessage }
	| { type: "peer_unread_handoff_tasks_updated"; payload: RuntimeStateStreamPeerUnreadHandoffTasksUpdatedMessage }
	| { type: "exploratory_findings_updated"; payload: RuntimeStateStreamExploratoryFindingsUpdatedMessage }
	| {
			type: "queued_task_prompt_deliveries_updated";
			payload: RuntimeStateStreamQueuedTaskPromptDeliveriesUpdatedMessage;
	  }
	| {
			type: "exploration_thread_graph_updated";
			payload: RuntimeStateStreamExplorationThreadGraphUpdatedMessage;
	  }
	| { type: "workspace_state_updated"; workspaceState: RuntimeWorkspaceStateResponse; authoritativeSessions?: boolean }
	| { type: "stream_error"; message: string; isRecoveringInitialSnapshot?: boolean }
	| { type: "stream_disconnected"; message: string };

function createInitialRuntimeStateStreamStore(requestedWorkspaceId: string | null): RuntimeStateStreamStore {
	return {
		streamServerError: null,
		requestedWorkspaceId,
		currentProjectId: requestedWorkspaceId,
		projects: [],
		initiatives: undefined,
		hasAuthoritativeInitiativeSnapshot: false,
		workspaceState: null,
		workspaceMetadata: null,
		latestTaskChatMessage: null,
		taskChatMessagesByTaskId: {},
		taskChatGapRevisionByTaskId: {},
		latestTaskReadyForReview: null,
		taskReadyForReviewEvents: [],
		streamSnapshotGeneration: 0,
		exploratoryFindings: null,
		latestExplorationThreadGraphUpdate: null,
		queuedTaskPromptDeliveryProjectionsByTaskId: null,
		notificationLogByWorkspaceId: {},
		peerUnreadHandoffTaskIdsByWorkspaceId: {},
		streamError: null,
		isRuntimeDisconnected: false,
		hasReceivedSnapshot: false,
		initialSnapshotRecoveryFailed: false,
	};
}

function upsertTaskChatMessage(
	currentMessages: RuntimeTaskChatMessage[],
	nextMessage: RuntimeTaskChatMessage,
): RuntimeTaskChatMessage[] {
	const existingIndex = currentMessages.findIndex((message) => message.id === nextMessage.id);
	if (existingIndex < 0) {
		return [...currentMessages, nextMessage];
	}
	const existingMessage = currentMessages[existingIndex];
	if (
		existingMessage &&
		existingMessage.projection?.sequence === nextMessage.projection?.sequence &&
		existingMessage.content === nextMessage.content &&
		existingMessage.role === nextMessage.role &&
		existingMessage.createdAt === nextMessage.createdAt &&
		JSON.stringify(existingMessage.meta ?? null) === JSON.stringify(nextMessage.meta ?? null)
	) {
		return currentMessages;
	}
	const nextMessages = [...currentMessages];
	nextMessages[existingIndex] = nextMessage;
	return nextMessages;
}

function resolveProjectIdAfterProjectsUpdate(
	currentProjectId: string | null,
	payload: RuntimeStateStreamProjectsMessage,
): string | null {
	if (currentProjectId && payload.projects.some((project) => project.id === currentProjectId)) {
		return currentProjectId;
	}
	return payload.currentProjectId;
}

function isPeerAccessDenied(project: RuntimeProjectSummary | undefined): boolean {
	return (
		project?.availability?.status === "unavailable" &&
		project.availability.reason === "owning_peer_kanban_instance_access_denied"
	);
}

function runtimeStateStreamReducer(
	state: RuntimeStateStreamStore,
	action: RuntimeStateStreamAction,
): RuntimeStateStreamStore {
	if (action.type === "connection_requested") {
		const preserveWorkspace =
			!action.forceReset &&
			state.workspaceState !== null &&
			(action.workspaceId === state.requestedWorkspaceId || action.workspaceId === state.currentProjectId);
		return {
			...state,
			...(!preserveWorkspace && {
				workspaceState: null,
				workspaceMetadata: null,
				latestTaskChatMessage: null,
				taskChatMessagesByTaskId: {},
				taskChatGapRevisionByTaskId: {},
				exploratoryFindings: null,
				latestExplorationThreadGraphUpdate: null,
				queuedTaskPromptDeliveryProjectionsByTaskId: null,
				streamSnapshotGeneration: 0,
				hasReceivedSnapshot: false,
			}),
			requestedWorkspaceId: action.workspaceId,
			streamServerError: null,
			streamError: preserveWorkspace ? (state.streamError ?? state.streamServerError) : null,
			isRuntimeDisconnected: false,
			initialSnapshotRecoveryFailed: false,
		};
	}
	if (action.type === "stream_connected") {
		return {
			...state,
			// WS 握手完成时还没有新快照，已打开的任务继续显示同一条同步提示。
			streamError: state.workspaceState && state.streamError ? "正在同步最新状态" : null,
			isRuntimeDisconnected: false,
			initialSnapshotRecoveryFailed: false,
		};
	}
	if (action.type === "snapshot") {
		const targetProjectInSnapshot = action.payload.projects.find(
			(project) => project.id === action.payload.currentProjectId,
		);
		const accessDenied = isPeerAccessDenied(targetProjectInSnapshot);
		const sameWorkspace = !accessDenied && state.currentProjectId === action.payload.currentProjectId;
		const shouldPreserveHydratedPeerWorkspaceOnTransientOfflineSnapshot =
			action.payload.workspaceState === null &&
			state.workspaceState !== null &&
			action.payload.currentProjectId !== null &&
			state.currentProjectId === action.payload.currentProjectId &&
			targetProjectInSnapshot?.owningPeerKanbanInstance !== undefined &&
			targetProjectInSnapshot.availability.status === "unavailable" &&
			targetProjectInSnapshot.availability.reason === "owning_peer_kanban_instance_unreachable";
		const nextWorkspaceState =
			!accessDenied && action.payload.workspaceState
				? {
						...action.payload.workspaceState,
						sessions:
							action.authoritativeSessions || !sameWorkspace
								? action.payload.workspaceState.sessions
								: mergeTaskSessionSummaries(
										discardSessionsOfReplacedCards(
											state.workspaceState?.sessions ?? {},
											state.workspaceState?.board,
											action.payload.workspaceState.board,
										),
										Object.values(action.payload.workspaceState.sessions ?? {}),
									),
					}
				: shouldPreserveHydratedPeerWorkspaceOnTransientOfflineSnapshot
					? state.workspaceState
					: null;
		return {
			requestedWorkspaceId: state.requestedWorkspaceId,
			currentProjectId: action.payload.currentProjectId,
			projects: action.payload.projects,
			initiatives: action.payload.initiatives ?? state.initiatives,
			hasAuthoritativeInitiativeSnapshot:
				action.payload.initiativeSnapshotIsAuthoritative ?? action.payload.initiatives !== undefined,
			workspaceState: nextWorkspaceState,
			workspaceMetadata: accessDenied ? null : action.payload.workspaceMetadata,
			latestTaskChatMessage: null,
			taskChatMessagesByTaskId: {},
			taskChatGapRevisionByTaskId: {},
			latestTaskReadyForReview: state.latestTaskReadyForReview,
			taskReadyForReviewEvents: state.taskReadyForReviewEvents,
			// 快照是聚合日志的权威源：整体替换分桶（含重连后从后端恢复已访问态）。
			// ?? [] 兜底旧服务端/异常 payload——缺字段时不因 for-of undefined 抛错而丢掉整个 snapshot。
			notificationLogByWorkspaceId: bucketNotificationFeedByWorkspaceId(action.payload.notificationLog ?? []),
			peerUnreadHandoffTaskIdsByWorkspaceId: action.payload.peerUnreadHandoffTaskIdsByWorkspaceId ?? {},
			// 每次快照 = 一次（重）连握手完成：递增代数给消费者做「重连后重查对齐」的触发
			// （断连窗口的变更不补发）。findings 保留作 last-known（重连后由 use-exploratory-findings
			// 经快照代数重拉对齐），查询落定前不出现空窗。
			exploratoryFindings: sameWorkspace ? state.exploratoryFindings : null,
			// 图同样保留作 last-known：重连后由 use-exploration-thread-graph 经快照代数重拉对齐，
			// 查询落定前不出现空窗（读图免费，重拉没有成本顾虑）。
			latestExplorationThreadGraphUpdate: sameWorkspace ? state.latestExplorationThreadGraphUpdate : null,
			// 队列投影同样保留作 last-known，重连后由 use-queued-task-prompt-delivery-projection-sync 重拉对齐。
			queuedTaskPromptDeliveryProjectionsByTaskId: sameWorkspace
				? state.queuedTaskPromptDeliveryProjectionsByTaskId
				: null,
			streamSnapshotGeneration: state.streamSnapshotGeneration + 1,
			streamServerError: null,
			streamError: null,
			isRuntimeDisconnected: false,
			hasReceivedSnapshot: true,
			initialSnapshotRecoveryFailed: false,
		};
	}
	if (action.type === "projects_updated") {
		const didProjectChange =
			action.nextProjectId !== state.currentProjectId ||
			isPeerAccessDenied(action.payload.projects.find((project) => project.id === action.nextProjectId));
		// project.id 即 workspaceId（通知桶键）；裁剪已移除 workspace 的桶（见 pruneNotificationLogToWorkspaces）。
		const liveWorkspaceIds = new Set(action.payload.projects.map((project) => project.id));
		return {
			...state,
			currentProjectId: action.nextProjectId,
			projects: action.payload.projects,
			initiatives: action.payload.initiatives ?? state.initiatives,
			hasAuthoritativeInitiativeSnapshot:
				action.payload.initiativeSnapshotIsAuthoritative ?? action.payload.initiatives !== undefined,
			workspaceState: didProjectChange ? null : state.workspaceState,
			workspaceMetadata: didProjectChange ? null : state.workspaceMetadata,
			taskChatGapRevisionByTaskId: didProjectChange ? {} : state.taskChatGapRevisionByTaskId,
			latestTaskChatMessage: didProjectChange ? null : state.latestTaskChatMessage,
			taskChatMessagesByTaskId: didProjectChange ? {} : state.taskChatMessagesByTaskId,
			exploratoryFindings: didProjectChange ? null : state.exploratoryFindings,
			// 就绪通知是跨项目的（服务端投给所有客户端），切项目不清：单标签页切项目途中别的项目刚完成的任务
			// 还要弹通知。事件本身 60 秒过期，消费侧按 candidateId 去重。
			latestTaskReadyForReview: state.latestTaskReadyForReview,
			taskReadyForReviewEvents: state.taskReadyForReviewEvents,
			// 切项目必须清：图是 per-exploration 的，换了 project 之后旧推送里的 explorationId
			// 可能与新 project 的某张卡片撞号（taskId 是 board-local 短 id）。
			latestExplorationThreadGraphUpdate: didProjectChange ? null : state.latestExplorationThreadGraphUpdate,
			queuedTaskPromptDeliveryProjectionsByTaskId: didProjectChange
				? null
				: state.queuedTaskPromptDeliveryProjectionsByTaskId,
			notificationLogByWorkspaceId: pruneNotificationLogToWorkspaces(
				state.notificationLogByWorkspaceId,
				liveWorkspaceIds,
			),
		};
	}
	if (action.type === "task_chat_generation_changed") {
		// 撤下旧缓存，不能以 [] 模拟清空帧，否则会忽略同时在途的新代快照。
		const { [action.taskId]: _previous, ...taskChatMessagesByTaskId } = state.taskChatMessagesByTaskId;
		return {
			...state,
			taskChatMessagesByTaskId,
			latestTaskChatMessage:
				state.latestTaskChatMessage?.taskId === action.taskId ? null : state.latestTaskChatMessage,
			taskChatGapRevisionByTaskId: {
				...state.taskChatGapRevisionByTaskId,
				[action.taskId]: (state.taskChatGapRevisionByTaskId[action.taskId] ?? 0) + 1,
			},
		};
	}
	if (action.type === "task_chat_message") {
		let currentTaskMessages = state.taskChatMessagesByTaskId[action.payload.taskId] ?? [];
		const cursor = action.payload.message.projection;
		if (cursor && currentTaskMessages[0]?.projection?.generation !== cursor.generation) currentTaskMessages = [];
		return {
			...state,
			latestTaskChatMessage: action.payload,
			...(action.gap && {
				taskChatGapRevisionByTaskId: {
					...state.taskChatGapRevisionByTaskId,
					[action.payload.taskId]: (state.taskChatGapRevisionByTaskId[action.payload.taskId] ?? 0) + 1,
				},
			}),
			taskChatMessagesByTaskId: {
				...state.taskChatMessagesByTaskId,
				[action.payload.taskId]: upsertTaskChatMessage(currentTaskMessages, action.payload.message),
			},
		};
	}
	if (action.type === "task_chat_cleared") {
		return {
			...state,
			latestTaskChatMessage: null,
			taskChatMessagesByTaskId: {
				...state.taskChatMessagesByTaskId,
				[action.payload.taskId]: [],
			},
		};
	}
	if (action.type === "workspace_metadata_updated") {
		return {
			...state,
			workspaceMetadata: action.workspaceMetadata,
		};
	}
	if (action.type === "task_ready_for_review") {
		return {
			...state,
			latestTaskReadyForReview: action.payload,
			taskReadyForReviewEvents: [
				...state.taskReadyForReviewEvents.filter((event) => Date.now() - event.triggeredAt < 60_000),
				action.payload,
			],
		};
	}
	if (action.type === "notification_log_updated") {
		// 按桶替换该 workspace 的整段 feed（后端每次发的是完整 feed，非增量条目）。跨 repo：其它桶不动。
		return {
			...state,
			notificationLogByWorkspaceId: {
				...state.notificationLogByWorkspaceId,
				[action.payload.workspaceId]: action.payload.entries,
			},
		};
	}
	if (action.type === "peer_unread_handoff_tasks_updated") {
		return {
			...state,
			peerUnreadHandoffTaskIdsByWorkspaceId: action.payload.peerUnreadHandoffTaskIdsByWorkspaceId,
		};
	}
	if (action.type === "exploration_thread_graph_updated") {
		// 单张图的全量替换。按 exploration 分发，消费侧负责过滤出当前卡片那张。
		return {
			...state,
			latestExplorationThreadGraphUpdate: action.payload,
		};
	}
	if (action.type === "queued_task_prompt_deliveries_updated") {
		// workspace 级整份替换：一次认领 / 落定会同时改好几条的状态与阻塞原因，增量补丁在断连重连之间极易错位。
		return {
			...state,
			queuedTaskPromptDeliveryProjectionsByTaskId: action.payload.projectedEntriesByTaskId,
		};
	}
	if (action.type === "exploratory_findings_updated") {
		// workspace 级全量替换（推送恒为完整集合，上限 500）——save/confirm/reject/archive/
		// ingest 落盘成功后服务端广播，本地不做乐观更新，状态经推送收敛。
		return {
			...state,
			exploratoryFindings: action.payload.findings,
		};
	}
	if (action.type === "workspace_state_updated") {
		const mergedWorkspaceState = {
			...action.workspaceState,
			sessions: action.authoritativeSessions
				? action.workspaceState.sessions
				: mergeTaskSessionSummaries(
						discardSessionsOfReplacedCards(
							state.workspaceState?.sessions ?? {},
							state.workspaceState?.board,
							action.workspaceState.board,
						),
						Object.values(action.workspaceState.sessions ?? {}),
					),
		};
		return {
			...state,
			workspaceState: mergedWorkspaceState,
			streamServerError: null,
		};
	}
	if (action.type === "stream_server_error") {
		return { ...state, streamServerError: action.message };
	}
	if (action.type === "stream_error") {
		return {
			...state,
			streamError: action.message,
			isRuntimeDisconnected: false,
			initialSnapshotRecoveryFailed: state.initialSnapshotRecoveryFailed && !action.isRecoveringInitialSnapshot,
		};
	}
	if (action.type === "initial_snapshot_recovery_exhausted") {
		return {
			...state,
			streamError: "状态同步恢复暂未成功",
			initialSnapshotRecoveryFailed: true,
		};
	}
	if (action.type === "stream_disconnected") {
		return {
			...state,
			streamError: action.message,
			streamServerError: null,
			isRuntimeDisconnected: true,
		};
	}
	return state;
}

export function useRuntimeStateStream(
	requestedWorkspaceId: string | null,
	onTaskSessionSummaries?: StreamedTaskSessionSummariesApplier,
): UseRuntimeStateStreamResult {
	const [state, dispatch] = useReducer(
		runtimeStateStreamReducer,
		requestedWorkspaceId,
		createInitialRuntimeStateStreamStore,
	);
	// render 期同步赋值（react-use useLatest 的标准实现，本仓库同款写法见 use-notification-task-focus-routing）：
	// WS 回调经此 ref 读最新 applier，避免把回调身份编进连接 effect 的依赖（那会每次渲染都重连）。
	const onTaskSessionSummariesRef = useRef<StreamedTaskSessionSummariesApplier | undefined>(undefined);
	onTaskSessionSummariesRef.current = onTaskSessionSummaries;
	const snapshotMeasurement = useRef<ReturnType<typeof startBrowserMeasurement>>(undefined);
	const activeSocketRef = useRef<WebSocket | null>(null);
	const currentProjectIdRef = useRef<string | null>(requestedWorkspaceId);
	currentProjectIdRef.current = state.currentProjectId;
	const streamNeedsRecoveryRef = useRef(false);
	streamNeedsRecoveryRef.current = state.streamError !== null || state.streamServerError !== null;
	const forceRecheckOnNextConnectRef = useRef(false);
	const previousPeerAccessByInstanceIdRef = useRef(
		new Map<string, { reachabilityStatus: string; grantedPermissionLevel: string | null }>(),
	);
	const observePeerAccessTransitions = useCallback((projects: readonly RuntimeProjectSummary[]) => {
		const seenThisFrame = new Map<string, { reachabilityStatus: string; grantedPermissionLevel: string | null }>();
		for (const project of projects) {
			const owner = project.owningPeerKanbanInstance;
			if (!owner || seenThisFrame.has(owner.persistentKanbanInstanceId)) continue;
			seenThisFrame.set(owner.persistentKanbanInstanceId, {
				reachabilityStatus: owner.reachabilityStatus,
				grantedPermissionLevel: owner.grantedPermissionLevel ?? null,
			});
		}
		for (const [peerId, next] of seenThisFrame) {
			const previous = previousPeerAccessByInstanceIdRef.current.get(peerId);
			if (previous) {
				const becameTerminalPermitted =
					previous.grantedPermissionLevel !== "act_as_user" && next.grantedPermissionLevel === "act_as_user";
				const becameReachable =
					previous.reachabilityStatus !== "reachable" && next.reachabilityStatus === "reachable";
				// 同一帧同时发生恢复在线与权限升档时只派发一次（terminal_permission_granted 语义更强），
				// 避免终端在同一 tick 内被连续触发两次重连。
				if (becameTerminalPermitted) {
					notifyPeerKanbanInstanceRecovered({
						persistentKanbanInstanceId: peerId,
						kind: "terminal_permission_granted",
					});
				} else if (becameReachable) {
					notifyPeerKanbanInstanceRecovered({
						persistentKanbanInstanceId: peerId,
						kind: "reachable",
					});
				}
			}
			previousPeerAccessByInstanceIdRef.current.set(peerId, next);
		}
		for (const trackedPeerId of [...previousPeerAccessByInstanceIdRef.current.keys()]) {
			if (!seenThisFrame.has(trackedPeerId)) {
				previousPeerAccessByInstanceIdRef.current.delete(trackedPeerId);
			}
		}
	}, []);
	const [runtimeStreamConnectionGeneration, setRuntimeStreamConnectionGeneration] = useState(0);
	const recheckProjectAvailability = useCallback(() => {
		const currentId = currentProjectIdRef.current ?? requestedWorkspaceId;
		const isPeerProject = typeof currentId === "string" && currentId.includes("~");
		const openSocket = activeSocketRef.current;
		if (isPeerProject && !streamNeedsRecoveryRef.current && openSocket && openSocket.readyState === WebSocket.OPEN) {
			try {
				openSocket.send(
					JSON.stringify({
						type: "recheck_peer_project_availability",
						workspaceId: currentId,
					} satisfies RuntimeStateStreamClientMessage),
				);
				return;
			} catch {
				// 发送失败时回退到重连。
			}
		}
		forceRecheckOnNextConnectRef.current = true;
		setRuntimeStreamConnectionGeneration((currentGeneration) => currentGeneration + 1);
	}, [requestedWorkspaceId]);
	useEffect(() => {
		let cancelled = false;
		let socket: WebSocket | null = null;
		let reconnectTimer: number | null = null;
		let reconnectAttempt = 0;
		let interruptedInitialSnapshotAttempts = 0;
		let activeWorkspaceId = requestedWorkspaceId;
		let requestedWorkspaceForConnection = requestedWorkspaceId;
		let hasOpenedRuntimeStream = false;
		let shouldCheckServedBuildAssetsOnOpen = false;

		dispatch({ type: "connection_requested", workspaceId: requestedWorkspaceId });
		// 卡片 id 只在一个看板内唯一：换 workspace（重建连接）先清掉上一个 workspace 的资源快照，
		// 新 workspace 的最新一份由 hub 在连接建立后立即补发（hub 尚无缓存时要等下一个采样 tick）。
		resetTaskResourceUsageSnapshotStore();

		// activeWorkspaceId 在本 effect 内还有两处换值、而 effect 不重建：projects_updated 自动切走，以及未指定
		// workspace 的重连握手被服务端落到另一个 active workspace（snapshot）。两处都必须同样先清空资源快照，
		// 否则新 workspace 首份快照到达前，同 id 的卡片会一直显示旧仓库的 RSS/CPU。落回同一 workspace 则保留
		// last-known，不在下一个 tick 前闪空。
		const switchActiveWorkspaceIdAndResetTaskResourceUsageSnapshotsOnChange = (nextWorkspaceId: string | null) => {
			if (nextWorkspaceId !== activeWorkspaceId) {
				resetTaskResourceUsageSnapshotStore();
			}
			activeWorkspaceId = nextWorkspaceId;
		};

		// 当前 socket 已经向服务端声明过的 git 元数据探测范围（连接 URL 里的，或之后经消息发过的）。
		let workspaceMetadataProbeScopeJsonDeclaredOnSocket: string | null = null;
		const declareWorkspaceMetadataProbeScopeOnOpenSocketIfChanged = () => {
			if (!socket || socket.readyState !== WebSocket.OPEN) {
				return;
			}
			const workspaceMetadataProbeScope = resolveWorkspaceMetadataProbeScopeOfThisBrowserTabForWorkspace(
				activeWorkspaceId ?? requestedWorkspaceForConnection,
			);
			const workspaceMetadataProbeScopeJson = JSON.stringify(workspaceMetadataProbeScope);
			if (workspaceMetadataProbeScopeJson === workspaceMetadataProbeScopeJsonDeclaredOnSocket) {
				return;
			}
			workspaceMetadataProbeScopeJsonDeclaredOnSocket = workspaceMetadataProbeScopeJson;
			socket.send(
				JSON.stringify({
					type: "declare_workspace_metadata_probe_scope",
					workspaceMetadataProbeScope,
				} satisfies RuntimeStateStreamClientMessage),
			);
			versionedReceiver?.resumeRecoveryAfterScopeChange();
		};
		let accessDenied = false;
		const resumeStateSynchronization = () => {
			if (socket?.readyState !== WebSocket.OPEN) {
				if (interruptedInitialSnapshotAttempts >= MAX_SNAPSHOT_RECOVERY_ATTEMPTS && reconnectTimer === null) {
					interruptedInitialSnapshotAttempts = 0;
					connect();
				}
				return;
			}
			if (
				versionedReceiver?.resumeExhaustedRecovery() ||
				!versionedReceiver?.hasReceivedInitialSnapshot ||
				accessDenied
			)
				return;
			if (versionedReceiver.hasVersionedBaseline) versionedReceiver.confirmVersion();
			else if (activeWorkspaceId) {
				const requestingSocket = socket;
				const workspaceId = activeWorkspaceId;
				void fetchWorkspaceState(workspaceId)
					.then((workspaceState) => {
						if (!cancelled && requestingSocket === socket && !accessDenied && workspaceId === activeWorkspaceId)
							dispatch({ type: "workspace_state_updated", workspaceState });
					})
					.catch(() => {});
			}
		};
		const confirmStateWhenDocumentBecomesVisible = () => {
			if (document.visibilityState === "visible") resumeStateSynchronization();
		};
		document.addEventListener("visibilitychange", confirmStateWhenDocumentBecomesVisible);
		window.addEventListener("online", resumeStateSynchronization);
		const unsubscribeFromWorkspaceMetadataProbeScopeDeclarationInputs =
			subscribeToWorkspaceMetadataProbeScopeDeclarationInputsOfBrowserTab(
				declareWorkspaceMetadataProbeScopeOnOpenSocketIfChanged,
			);

		let versionedReceiver: RuntimeStateStreamVersionedReceiver | null = null;
		let detachDiagnosticsSender: (() => void) | null = null;
		let detachTaskVisualizationStreamSender: (() => void) | null = null;
		let nonceRetryTimer: number | undefined;
		const cleanupSocket = () => {
			snapshotMeasurement.current = undefined;
			window.clearTimeout(nonceRetryTimer);
			nonceRetryTimer = undefined;
			versionedReceiver?.dispose();
			versionedReceiver = null;
			detachDiagnosticsSender?.();
			detachDiagnosticsSender = null;
			notifyTaskVisualizationStreamDisconnected(activeWorkspaceId);
			detachTaskVisualizationStreamSender?.();
			detachTaskVisualizationStreamSender = null;
			if (socket) {
				if (activeSocketRef.current === socket) {
					activeSocketRef.current = null;
				}
				socket.onopen = null;
				socket.onmessage = null;
				socket.onerror = null;
				socket.onclose = null;
				socket.close();
				socket = null;
			}
		};

		const scheduleReconnect = (minimumDelay = 0) => {
			if (cancelled) {
				return;
			}
			if (reconnectTimer !== null) {
				return;
			}
			const delay = Math.max(
				minimumDelay,
				Math.min(STREAM_RECONNECT_MAX_DELAY_MS, STREAM_RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt),
			);
			reconnectAttempt += 1;
			reconnectTimer = window.setTimeout(() => {
				connect();
			}, delay);
		};

		const connect = () => {
			if (cancelled) {
				return;
			}
			const finishSnapshot = startBrowserMeasurement(
				hasOpenedRuntimeStream ? "reconnectSnapshot" : "initialSnapshot",
			);
			updateRuntimeSystemStatusStreamConnectionState(hasOpenedRuntimeStream ? "reconnecting" : "connecting");
			if (reconnectTimer !== null) {
				window.clearTimeout(reconnectTimer);
				reconnectTimer = null;
			}
			cleanupSocket();
			try {
				const workspaceMetadataProbeScope = resolveWorkspaceMetadataProbeScopeOfThisBrowserTabForWorkspace(
					requestedWorkspaceForConnection,
				);
				const forceRecheckPeerAvailability = forceRecheckOnNextConnectRef.current;
				forceRecheckOnNextConnectRef.current = false;
				socket = new WebSocket(
					getRuntimeStreamUrl(requestedWorkspaceForConnection, workspaceMetadataProbeScope, {
						forceRecheckPeerAvailability,
					}),
				);
				activeSocketRef.current = socket;
				workspaceMetadataProbeScopeJsonDeclaredOnSocket = JSON.stringify(workspaceMetadataProbeScope);
			} catch (error) {
				updateRuntimeSystemStatusStreamConnectionState(hasOpenedRuntimeStream ? "reconnecting" : "connecting");
				notifyTaskVisualizationStreamDisconnected(activeWorkspaceId);
				dispatch({
					type: "stream_disconnected",
					message: error instanceof Error ? error.message : String(error),
				});
				scheduleReconnect();
				return;
			}
			let serverErrorPending = false;
			const clearServerError = () => {
				if (!serverErrorPending) return;
				serverErrorPending = false;
				dispatch({ type: "stream_server_error", message: null });
			};
			versionedReceiver = new RuntimeStateStreamVersionedReceiver(
				(message) => {
					if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
				},
				(message, isRecoveringInitialSnapshot) =>
					dispatch({ type: "stream_error", message, isRecoveringInitialSnapshot }),
				() => dispatch({ type: "initial_snapshot_recovery_exhausted" }),
				interruptedInitialSnapshotAttempts,
				clearServerError,
			);
			const connectedSocket = socket;
			// 同一消息的多个分片会在 React 一次渲染内合并。断档必须在折叠前按原始帧判断。
			// 只有会话摘要可切换代次，不能让迟到的消息或清空帧接管当前缓存。
			const chatCursors = new Map<
				string,
				{ generation: string | null; sequence?: number; summaryUpdatedAt?: number }
			>();
			const observeChatGenerations = (sessions: RuntimeTaskSessionSummary[]) => {
				for (const session of sessions) {
					const previous = chatCursors.get(session.taskId);
					// 已切回终端也要记住边界，防止旧 GUI 的迟到帧重新写入。
					const terminal = session.sessionTransport === "pty_terminal";
					if (terminal ? !previous : !isLocalNativeChatSession(session)) continue;
					const generation = terminal ? null : (session.runtimeSessionIncarnationId ?? "cold");
					if (previous?.summaryUpdatedAt !== undefined && previous.summaryUpdatedAt > session.updatedAt) continue;
					const changed = previous !== undefined && previous.generation !== generation;
					chatCursors.set(session.taskId, {
						generation,
						sequence: changed ? undefined : previous?.sequence,
						summaryUpdatedAt: session.updatedAt,
					});
					// 早期消息可在批量摘要之前到达。用摘要确认新代后必须回填，即使后续再无新帧，
					// 或启动 HTTP 回执已经触发过一次过早的读取。
					if (changed) dispatch({ type: "task_chat_generation_changed", taskId: session.taskId });
				}
			};
			const isConnected = () =>
				!cancelled && socket === connectedSocket && connectedSocket.readyState === WebSocket.OPEN;
			// 首次推送可能早于页面 nonce 签发完成，合并到签发后的首次读取。
			let noncePending = true;
			const refreshClaudeUsage = () => {
				if (noncePending || !isConnected()) return;
				void readClaudeAccountUsageMonitorSnapshot()
					.then((snapshot) => {
						if (isConnected()) observeClaudeAccountUsageMonitorSnapshot(snapshot);
					})
					.catch(() => {
						// 下一次更新或重连时重新读取，禁止共享流携带明细。
					});
			};
			// 每次连上或重连重新签发 nonce。首次失败也要主动补拉，已暂停的监测可能长期没有新推送。
			const acquirePageNonce = (retry = 0) => {
				if (!isConnected()) return;
				void reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime().then(
					() => {
						if (!isConnected()) return;
						noncePending = false;
						notifySubscriptionQuotaForecastInvalidated();
						refreshClaudeUsage();
					},
					() => {
						if (!isConnected()) return;
						if (retry < 3) {
							nonceRetryTimer = window.setTimeout(
								() => acquirePageNonce(retry + 1),
								STREAM_RECONNECT_BASE_DELAY_MS * 2 ** retry,
							);
						} else {
							noncePending = false;
						}
					},
				);
			};
			socket.onopen = () => {
				updateRuntimeSystemStatusStreamConnectionState("connected");
				detachDiagnosticsSender = attachPtyHostDiagnosticsSubscriptionSender((subscribed) =>
					socket?.send(
						JSON.stringify({
							type: "declare_pty_host_diagnostics_subscription",
							subscribed,
						} satisfies RuntimeStateStreamClientMessage),
					),
				);
				notifyAgentSessionPtyHostDiagnosticsUpdated();
				detachTaskVisualizationStreamSender = attachTaskVisualizationRuntimeStreamSender(
					requestedWorkspaceForConnection,
					(message) => {
						if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
					},
				);
				acquirePageNonce();
				if (hasOpenedRuntimeStream && shouldCheckServedBuildAssetsOnOpen) {
					void reloadBrowserIfServedBuildAssetsChanged();
				}
				hasOpenedRuntimeStream = true;
				shouldCheckServedBuildAssetsOnOpen = false;
				reconnectAttempt = 0;
				dispatch({ type: "stream_connected" });
				versionedReceiver?.waitForInitialSnapshot();
				// 建连到 open 之间焦点任务 / 范围变过：补发一次。
				declareWorkspaceMetadataProbeScopeOnOpenSocketIfChanged();
			};
			socket.onmessage = (event) => {
				try {
					const receivedMessage = JSON.parse(String(event.data)) as RuntimeStateStreamMessage;
					const payload = versionedReceiver?.receive(receivedMessage) ?? null;
					if (!payload) return;
					// 增量须通过版本校验才表示恢复。高频会话更新正常走旁路，不额外触发 reducer。
					if (receivedMessage.type === "state_delta_v2") clearServerError();
					if (payload.type === "system_load_and_runtime_status_updated") {
						observeRuntimeSystemLoadAndRuntimeStatusSnapshot(payload.snapshot);
						return;
					}
					if (payload.type === "subscription_quota_forecast_updated") {
						notifySubscriptionQuotaForecastInvalidated(payload.revision);
						return;
					}
					if (payload.type === "claude_account_usage_monitor_updated") {
						refreshClaudeUsage();
						return;
					}
					if (payload.type === "agent_session_pty_host_diagnostics_updated") {
						notifyAgentSessionPtyHostDiagnosticsUpdated();
						return;
					}
					if (payload.type === "daily_work_progress_statistics_updated") {
						// 旧运行时不带 changedParts：按进展与 token 都可能变化处理。
						observeDailyWorkProgressStatisticsUpdated(false, payload.changedParts);
						return;
					}
					if (
						payload.type === "task_visualization_artifacts_updated" ||
						payload.type === "task_visualization_preview_requested"
					) {
						deliverTaskVisualizationStreamMessage(payload);
						return;
					}
					if (payload.type === "prompt_library_updated") {
						notifyPromptLibraryInvalidated(payload.workspaceId);
						return;
					}
					if (payload.type === "snapshot") {
						snapshotMeasurement.current = finishSnapshot;
						serverErrorPending = false;
						interruptedInitialSnapshotAttempts = 0;
						accessDenied = isPeerAccessDenied(
							payload.projects.find((project) => project.id === payload.currentProjectId),
						);
						observePeerAccessTransitions(payload.projects);
						observeDailyWorkProgressStatisticsUpdated(true);
						notifySubscriptionQuotaForecastInvalidated();
						chatCursors.clear();
						observeChatGenerations(Object.values(payload.workspaceState?.sessions ?? {}));
						detachTaskVisualizationStreamSender?.();
						detachTaskVisualizationStreamSender = attachTaskVisualizationRuntimeStreamSender(
							payload.currentProjectId,
							(message) => {
								if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
							},
						);
						notifyTaskVisualizationStreamReconnected(payload.currentProjectId);
						notifyPromptLibraryInvalidated(payload.currentProjectId);
						switchActiveWorkspaceIdAndResetTaskResourceUsageSnapshotsOnChange(payload.currentProjectId);
						if (
							!accessDenied &&
							receivedMessage.type === "state_snapshot_v2" &&
							payload.currentProjectId &&
							payload.workspaceState
						)
							onTaskSessionSummariesRef.current?.(
								Object.values(payload.workspaceState.sessions),
								payload.currentProjectId,
								{ replaceSessionMembership: true },
							);
						dispatch({
							type: "snapshot",
							payload,
							authoritativeSessions: receivedMessage.type === "state_snapshot_v2",
						});
						return;
					}
					if (payload.type === "projects_updated") {
						observePeerAccessTransitions(payload.projects);
						const previousWorkspaceId = activeWorkspaceId;
						const nextProjectId = resolveProjectIdAfterProjectsUpdate(activeWorkspaceId, payload);
						accessDenied = isPeerAccessDenied(payload.projects.find((project) => project.id === nextProjectId));
						if (accessDenied) resetTaskResourceUsageSnapshotStore();
						switchActiveWorkspaceIdAndResetTaskResourceUsageSnapshotsOnChange(nextProjectId);
						dispatch({
							type: "projects_updated",
							payload,
							nextProjectId,
						});
						if (nextProjectId && nextProjectId !== previousWorkspaceId) {
							requestedWorkspaceForConnection = nextProjectId;
							interruptedInitialSnapshotAttempts = 0;
							dispatch({ type: "connection_requested", workspaceId: requestedWorkspaceId, forceReset: true });
							connect();
						}
						return;
					}
					if (accessDenied && "workspaceId" in payload && payload.workspaceId === activeWorkspaceId) return;
					if (payload.type === "workspace_state_updated") {
						if (payload.workspaceId !== activeWorkspaceId) {
							return;
						}
						observeChatGenerations(Object.values(payload.workspaceState.sessions ?? {}));
						if (receivedMessage.type === "state_delta_v2")
							onTaskSessionSummariesRef.current?.(
								Object.values(payload.workspaceState.sessions),
								payload.workspaceId,
								{ replaceSessionMembership: true },
							);
						dispatch({
							type: "workspace_state_updated",
							authoritativeSessions: receivedMessage.type === "state_delta_v2",
							workspaceState: payload.workspaceState,
						});
						return;
					}
					if (payload.type === "workspace_metadata_updated") {
						if (payload.workspaceId !== activeWorkspaceId) {
							return;
						}
						dispatch({
							type: "workspace_metadata_updated",
							workspaceMetadata: payload.workspaceMetadata,
						});
						return;
					}
					if (payload.type === "task_chat_message" || payload.type === "task_chat_cleared") {
						if (payload.workspaceId !== activeWorkspaceId) {
							return;
						}
						const cursor = payload.type === "task_chat_message" ? payload.message.projection : payload.projection;
						const previous = chatCursors.get(payload.taskId);
						if (previous && previous.generation !== (cursor?.generation ?? null)) return;
						let gap = false;
						if (cursor) {
							if (cursor.conversationSessionId !== payload.taskId || cursor.workspaceTaskId !== payload.taskId)
								return;
							if (previous?.sequence !== undefined) {
								if (
									cursor.sequence < previous.sequence ||
									(cursor.sequence === previous.sequence && payload.type === "task_chat_message")
								)
									return;
								gap = cursor.sequence > previous.sequence + 1;
							}
							chatCursors.set(payload.taskId, {
								generation: cursor.generation,
								sequence: cursor.sequence,
								summaryUpdatedAt: previous?.summaryUpdatedAt,
							});
						}
						if (payload.type === "task_chat_message") dispatch({ type: "task_chat_message", payload, gap });
						else dispatch({ type: "task_chat_cleared", payload });
						return;
					}
					if (payload.type === "task_sessions_updated") {
						if (payload.workspaceId !== activeWorkspaceId) {
							return;
						}
						// 旁路（见 StreamedTaskSessionSummariesApplier）：summaries 直送 useWorkspaceSync 注册的
						// applier，一次 setSessions 并入；reducer 不再为该消息产新 state，App 每批只渲染一次。
						observeChatGenerations(payload.summaries);
						onTaskSessionSummariesRef.current?.(payload.summaries, payload.workspaceId);
						return;
					}
					if (payload.type === "task_ready_for_review") {
						// 不按当前 workspace 过滤：就绪通知跨项目投递（服务端投给所有客户端），单标签页管全部项目时
						// 别的项目的完成通知只能由这个标签页来弹。消费侧（use-review-ready-notifications）只对当前项目
						// 按前台可见让位，并以 claimDelivery 在标签页之间去重。
						dispatch({
							type: "task_ready_for_review",
							payload,
						});
						return;
					}
					if (payload.type === "task_resource_usage_snapshots_updated") {
						if (payload.workspaceId !== activeWorkspaceId) {
							return;
						}
						// 旁路：直写按卡片订阅的 store，不 dispatch——每 15 秒一次的全量快照不应让 App 重渲染。
						replaceTaskResourceUsageSnapshots(payload.snapshots);
						return;
					}
					if (payload.type === "exploration_thread_graph_updated") {
						if (payload.workspaceId !== activeWorkspaceId) {
							return;
						}
						dispatch({
							type: "exploration_thread_graph_updated",
							payload,
						});
						return;
					}
					if (payload.type === "notification_log_updated") {
						// 全局广播：不按 activeWorkspaceId 过滤（铃铛跨 repo，需接收其它 workspace 的更新）。
						dispatch({
							type: "notification_log_updated",
							payload,
						});
						return;
					}
					if (payload.type === "peer_unread_handoff_tasks_updated") {
						// 全局广播：不按 activeWorkspaceId 过滤，严格不混入 notificationLogByWorkspaceId。
						dispatch({
							type: "peer_unread_handoff_tasks_updated",
							payload,
						});
						return;
					}
					if (payload.type === "queued_task_prompt_deliveries_updated") {
						if (payload.workspaceId !== activeWorkspaceId) {
							return;
						}
						dispatch({
							type: "queued_task_prompt_deliveries_updated",
							payload,
						});
						return;
					}
					if (payload.type === "task_lookup_conversation_updated") {
						observeTaskLookupConversationUpdated(payload.conversationId, payload.revision);
						return;
					}
					if (payload.type === "exploratory_findings_updated") {
						if (payload.workspaceId !== activeWorkspaceId) {
							return;
						}
						dispatch({
							type: "exploratory_findings_updated",
							payload,
						});
						return;
					}
					if (payload.type === "error") {
						serverErrorPending = true;
						dispatch({
							type: "stream_server_error",
							message: payload.message,
						});
						versionedReceiver?.recoverMissingInitialSnapshot();
					}
				} catch {
					// Ignore malformed stream messages.
				}
			};
			socket.onclose = (closeEvent) => {
				if (cancelled) {
					return;
				}
				// 服务端可能在发出首帧错误后随即关闭。沿用这轮已用预算，避免反复建立新连接。
				interruptedInitialSnapshotAttempts = versionedReceiver?.initialSnapshotRecoveryAttempts ?? 0;
				versionedReceiver?.dispose();
				notifyTaskVisualizationStreamDisconnected(activeWorkspaceId);
				updateRuntimeSystemStatusStreamConnectionState(hasOpenedRuntimeStream ? "reconnecting" : "connecting");
				// 热重启：agent 还在跑，新 runtime 几秒内就回来——如实说明，并从最短退避开始重连。
				const runtimeIsHotRestarting = isWebSocketClosedBecauseKanbanRuntimeIsHotRestarting(closeEvent);
				if (runtimeIsHotRestarting) {
					reconnectAttempt = 0;
				}
				dispatch({
					type: "stream_disconnected",
					message: runtimeIsHotRestarting
						? KANBAN_RUNTIME_HOT_RESTART_RECONNECTING_MESSAGE
						: "Runtime stream disconnected.",
				});
				if (hasOpenedRuntimeStream) {
					shouldCheckServedBuildAssetsOnOpen = true;
				}
				if (!runtimeIsHotRestarting && interruptedInitialSnapshotAttempts >= MAX_SNAPSHOT_RECOVERY_ATTEMPTS) {
					dispatch({ type: "initial_snapshot_recovery_exhausted" });
					return;
				}
				if (runtimeIsHotRestarting) interruptedInitialSnapshotAttempts = 0;
				scheduleReconnect(interruptedInitialSnapshotAttempts > 0 ? SNAPSHOT_RECOVERY_INTERVAL_MS : 0);
			};
			socket.onerror = () => {
				if (cancelled) {
					return;
				}
				notifyTaskVisualizationStreamDisconnected(activeWorkspaceId);
				updateRuntimeSystemStatusStreamConnectionState(hasOpenedRuntimeStream ? "reconnecting" : "connecting");
				dispatch({
					type: "stream_disconnected",
					message: "Runtime stream connection failed.",
				});
			};
		};

		connect();

		return () => {
			cancelled = true;
			unsubscribeFromWorkspaceMetadataProbeScopeDeclarationInputs();
			document.removeEventListener("visibilitychange", confirmStateWhenDocumentBecomesVisible);
			window.removeEventListener("online", resumeStateSynchronization);
			if (reconnectTimer != null) {
				window.clearTimeout(reconnectTimer);
			}
			cleanupSocket();
		};
	}, [requestedWorkspaceId, runtimeStreamConnectionGeneration]);

	const isCurrentConnectionRequest = state.requestedWorkspaceId === requestedWorkspaceId;

	useEffect(() => {
		if (isCurrentConnectionRequest && state.streamSnapshotGeneration > 0) {
			snapshotMeasurement.current?.();
			snapshotMeasurement.current = undefined;
		}
	}, [isCurrentConnectionRequest, state.streamSnapshotGeneration]);
	return {
		currentProjectId: state.currentProjectId,
		projects: state.projects,
		initiatives: state.initiatives,
		hasAuthoritativeInitiativeSnapshot: state.hasAuthoritativeInitiativeSnapshot,
		workspaceState: state.workspaceState,
		workspaceMetadata: state.workspaceMetadata,
		latestTaskChatMessage: state.latestTaskChatMessage,
		taskChatMessagesByTaskId: state.taskChatMessagesByTaskId,
		taskChatGapRevisionByTaskId: state.taskChatGapRevisionByTaskId,
		latestTaskReadyForReview: state.latestTaskReadyForReview,
		taskReadyForReviewEvents: state.taskReadyForReviewEvents,
		streamSnapshotGeneration: state.streamSnapshotGeneration,
		exploratoryFindings: state.exploratoryFindings,
		latestExplorationThreadGraphUpdate: state.latestExplorationThreadGraphUpdate,
		queuedTaskPromptDeliveryProjectionsByTaskId: state.queuedTaskPromptDeliveryProjectionsByTaskId,
		notificationLogByWorkspaceId: state.notificationLogByWorkspaceId,
		peerUnreadHandoffTaskIdsByWorkspaceId: state.peerUnreadHandoffTaskIdsByWorkspaceId,
		streamError: state.streamError ?? state.streamServerError,
		streamServerError: state.streamServerError,
		isRuntimeDisconnected: state.isRuntimeDisconnected,
		hasReceivedSnapshot: isCurrentConnectionRequest && state.hasReceivedSnapshot,
		initialSnapshotRecoveryFailed: isCurrentConnectionRequest && state.initialSnapshotRecoveryFailed,
		recheckProjectAvailability,
	};
}
