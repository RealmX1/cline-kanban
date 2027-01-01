import { createHash, randomUUID } from "node:crypto";
// Streams live runtime state to browser clients over websocket.
// It listens to terminal and native Cline updates, normalizes them into the
// shared API contract, and fans out workspace-scoped snapshots and deltas.
import type { IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { subscribeToAgentSessionPtyHostDiagnosticsChanges } from "../agent-session-pty-host/runtime-client/agent-session-pty-host-runtime-diagnostics";
import {
	projectTaskSessionSummaryForBrowser,
	projectWorkspaceStateForBrowser,
} from "../core/browser-task-session-summary-projection";
import { isHomeAgentSessionId } from "../core/home-agent-session";
import {
	applyRuntimeStateEntityUpdate,
	buildRuntimeStateEntityUpdate,
} from "../core/runtime-state-stream-entity-synchronization";
import { markNetworkUpgrade, recordNetworkMessage, stateMessageFeature } from "../diagnostics/network-usage";
import {
	createNotificationAssessmentService,
	isNotificationSpeechSuppressedBecauseAgentEventWasDeliveredLate,
	type NotificationAssessmentInput,
} from "../notifications/notification-assessment-service";
import { getNotificationLifecycleArchive } from "../notifications/notification-lifecycle-archive";
import { persistCodexNativeDirectInputReadinessReconciliation } from "../state/persist-codex-native-direct-input-readiness-reconciliation";
import {
	listWorkspaceIndexEntries,
	loadPersistedWorkspaceStateById,
	loadWorkspaceBoardById,
} from "../state/workspace-state";
import {
	type ConversationRuntimeExitSessionSource,
	listConversationSessionsInterruptedByRuntimeExit,
} from "./active-runtime-session-shutdown";

// 「会话型」任务来源：Kanban 直接持有结构化消息、在卡片详情里渲染成会话面板的那一类 agent。
// 目前是 Cline SDK（进程内）与 ACP（stdio 子进程）两种。
export type ConversationTaskSessionSourceKind = "acp";
const CONVERSATION_TASK_SESSION_SOURCE_KINDS: readonly ConversationTaskSessionSourceKind[] = ["acp"];

export interface ConversationTaskSessionSubscriptionSource extends ConversationRuntimeExitSessionSource {
	getChatProjection?(taskId: string): RuntimeTaskChatMessage["projection"];
	onSummary(listener: (summary: RuntimeTaskSessionSummary) => void): () => void;
	onMessage(listener: (taskId: string, message: RuntimeTaskChatMessage) => void): () => void;
}

import type {
	RuntimeExplorationThreadGraphProjectionView,
	RuntimeExploratoryFindingEntry,
	RuntimeLiveTaskResourceUsageSnapshot,
	RuntimeNotificationFeedEntry,
	RuntimeProjectSummary,
	RuntimeProjectUnavailableReason,
	RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	RuntimeStateStreamErrorMessage,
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
	RuntimeStateStreamTaskResourceUsageSnapshotsUpdatedMessage,
	RuntimeStateStreamTaskSessionsMessage,
	RuntimeStateStreamWorkspaceMetadataMessage,
	RuntimeStateStreamWorkspaceStateMessage,
	RuntimeSystemLoadAndRuntimeStatusSnapshot,
	RuntimeTaskChatMessage,
	RuntimeTaskSessionSummary,
	RuntimeTaskSessionUserTurnKind,
	RuntimeWorkspaceMetadataProbeScopeDeclaredByStreamClient,
	RuntimeWorkspaceStateResponse,
} from "../core/api-contract";
import { runtimeStateStreamClientMessageSchema } from "../core/api-contract";
import {
	WEBSOCKET_CLOSE_CODE_SERVICE_RESTART,
	WEBSOCKET_CLOSE_REASON_KANBAN_RUNTIME_HANDOVER_RESTART,
} from "../core/kanban-runtime-handover-restart-websocket-close";
import type { PeerKanbanInstanceAccessorPrincipal } from "../core/peer-kanban-instance-access-contract";
import {
	isSessionTaskIdOutsideTaskAgentSessions,
	sanitizeResponseDataForPeerKanbanInstance,
} from "../core/peer-kanban-instance-ingress-request-and-response-safeguards";
import type { PeerKanbanInstanceOwningAdvertisedAccess } from "../core/peer-kanban-instance-project-catalog-contract";
import {
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	type PeerKanbanInstanceStateStreamServerMessage,
	peerKanbanInstanceStateStreamClientMessageSchema,
} from "../core/peer-kanban-instance-state-stream-contract";
import { ALL_TRACKED_TASK_WORKTREES_OF_WORKSPACE_METADATA_PROBE_SCOPE } from "../core/runtime-state-stream-workspace-metadata-probe-scope-declaration";
import {
	isNotifiableUserTurn,
	isParkedAwaitingDispatchedBackgroundWork,
	isTaskConversationSessionWithoutTaskLifecycleAuthority,
	resolveSessionFacets,
} from "../core/session-activity";
import { logAgentSessionRetentionWarning } from "../diagnostics/agent-session-retention-logger";
import {
	createRuntimeStateBroadcastCostRecorder,
	type RuntimeStateBroadcastCostOperation,
	type RuntimeStateBroadcastCostRecorder,
	type RuntimeStateWebSocketSendOutcome,
} from "../diagnostics/runtime-state-broadcast-cost-recorder";
import { reportSuppressedFailure } from "../diagnostics/suppressed-failure-reporter";
import { captureTaskMainSessionHandoverReportNativeIdentity } from "../state/capture-task-main-session-handover-report-native-identity";
import { completeTaskMainSessionHandoverAfterUserMessage } from "../state/complete-task-main-session-handover-after-user-message";
import { buildNotificationFeedEntries } from "../state/notification-feed-builder";
import { readAllNotificationLogs, readNotificationLog } from "../state/notification-log-store";
import { subscribeToPromptLibraryChanges } from "../state/prompt-library-store";
import { loadWorkspaceContextById } from "../state/workspace-state";
import {
	recordTaskIncidentEvents,
	type TaskIncidentEventDraft,
} from "../task-incident-event-archive/task-incident-event-recording";
import { createTaskIncidentSummaryEdgeObserver } from "../task-incident-event-archive/task-incident-summary-edge-observer";
import type { TaskVisualizationArtifactService } from "../task-visualization-artifacts/task-visualization-artifact-service";
import type { TerminalSessionManager } from "../terminal/session-manager";
import {
	moveTaskCardIntoInProgressAfterAcceptedMainConversationInput,
	moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification,
} from "../trpc/task-card-action-api";
import {
	createTaskCardActionPerTaskCommandSerializer,
	type TaskCardActionPerTaskCommandSerializer,
} from "../trpc/task-card-action-per-task-command-serializer";
import { createAgentSessionResponseGenerationStopObserver } from "./agent-session-response-generation-stop-observer";
import { reconcileAntigravityUserQuestionTranscriptForTask } from "./antigravity-user-question-transcript-reconciliation";
import { createCoalescedBroadcast } from "./coalesced-broadcast";
import { readCodexReplacedQuestionSelectorEvidence } from "./codex-user-question-transcript-reconciliation";
import {
	confirmManagedDeliveriesFromCompleteClaudeBaseline,
	confirmUnconfirmedManagedPromptDeliveryFromLateNativeAcceptance,
} from "./late-native-acceptance-confirmation-of-unconfirmed-managed-prompt-deliveries";
import { createNativeAgentConversationActivityObserver } from "./native-agent-conversation-activity-observer";
import {
	type PeerKanbanInstanceRuntimeStateSource,
	PeerKanbanInstanceWorkspaceStateUnavailableError,
} from "./peer-kanban-instance-runtime-state-source";
import { createPersistedAgentTranscriptConversationProgressObserver } from "./persisted-agent-transcript-conversation-progress-observer";
import { RUNTIME_WEBSOCKET_COMPRESSION_OPTIONS } from "./runtime-websocket-compression-options";
import { createWorkspaceMetadataMonitor } from "./workspace-metadata-monitor";
import type { ResolvedWorkspaceStreamTarget, WorkspaceRegistry } from "./workspace-registry";

const TASK_SESSION_STREAM_BATCH_MS = 150;
/**
 * summary flush 触发的 projects_updated 合并窗口。projects payload 是全局的（约 115 KB，每次构建要读、解析、校验
 * 全部项目的 board），而 flush 每个工作区每 150ms 就可能来一次；窗口内的多次 flush 只在窗口结束时构建、广播一次。
 * 只合并 flush 这一路：board 变化、tRPC mutation、首帧后补发仍即时广播。
 */
// EXPERIMENT_NODE: summary flush 触发的 projects_updated 合并窗口（1 秒）
const PROJECTS_BROADCAST_COALESCING_WINDOW_AFTER_TASK_SESSION_SUMMARY_FLUSH_MS = 1_000;
// 远端项目首帧读取的最长阻塞时间：浏览器 v2 首帧恢复预算为 5s + 3×5s = 20s，
// 服务端控制在 10s 内先下发一致的 unavailable 首帧并保留后台读取，避免超时落入「任务加载失败」。
const INITIAL_PEER_WORKSPACE_SNAPSHOT_WAIT_MS = 10_000;
// 最后一个浏览器连接断开后的状态流保活宽限：单标签页切换项目或刷新页面时旧 WS 关闭与新 WS 建立之间有短暂空窗，
// 延迟 10s 再停用对端 state_stream_ws，避免切项目瞬间拆掉暖长连接而重交数秒冷 TLS 握手税。
const PEER_KANBAN_INSTANCE_STATE_STREAM_IDLE_DEACTIVATION_GRACE_MS = 10_000;

function synthesizePendingPeerProjectSummary(
	qualifiedWorkspaceId: string,
	reason: RuntimeProjectUnavailableReason,
): RuntimeProjectSummary | null {
	const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
	if (!parsed) return null;
	return {
		id: qualifiedWorkspaceId,
		path: "",
		name: parsed.workspaceId,
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		availability: { status: "unavailable", reason },
		owningPeerKanbanInstance: {
			persistentKanbanInstanceId: parsed.persistentKanbanInstanceId,
			displayName: parsed.persistentKanbanInstanceId,
			reachabilityStatus:
				reason === "owning_peer_kanban_instance_access_denied"
					? "access_denied"
					: reason === "owning_peer_kanban_instance_reported_error"
						? "peer_reported_error"
						: "unreachable",
			lastSuccessfulReadAtEpochMs: null,
			grantedPermissionLevel: null,
			acceptsNewTasksFromPeerInstances: null,
			releasesTasksToPeerInstances: null,
			acceptsPeerFileTransfers: null,
			peerProtocolVersionCompatible: null,
		},
	};
}

function reconcilePeerProjectsForClientAwaitingBaseline(
	projects: RuntimeStateStreamProjectsMessage["projects"],
	awaiting: { workspaceId: string; reason: RuntimeProjectUnavailableReason },
	options: { synthesizeIfMissing?: boolean } = {},
): RuntimeStateStreamProjectsMessage["projects"] {
	let found = false;
	let changed = false;
	const nextProjects = projects.map((project) => {
		if (project.id !== awaiting.workspaceId) return project;
		found = true;
		// 若目录本身已经给出不可用状态（例如 access_denied / project_path_missing 等更精确原因），直接保留。
		if (project.availability.status === "unavailable") return project;
		changed = true;
		return {
			...project,
			availability: {
				status: "unavailable" as const,
				reason: awaiting.reason,
			},
		};
	});
	if (!found && options.synthesizeIfMissing) {
		const placeholder = synthesizePendingPeerProjectSummary(awaiting.workspaceId, awaiting.reason);
		if (placeholder) {
			return [...nextProjects, placeholder];
		}
	}
	return changed ? nextProjects : projects;
}

export { getTaskConversationHistoryCacheStore } from "../agent-session-history/task-conversation-history-cache-store";
export { getPeerKanbanInstanceLastReadTokenUsageStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-token-usage-store";
export { getPeerKanbanInstanceLastReadWorkspaceBoardStore } from "../peer-kanban-instance-access/peer-kanban-instance-last-read-workspace-board-store";

// 启动入口只懒加载本模块，顺带从这里取远端状态源的构造函数。
import {
	getPeerKanbanInstanceConfigurationGeneration,
	registerPairedPeerConfigurationChangedNotifier,
	registerPeerKanbanInstanceForceRecheckHandler,
} from "../peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import { createPeerKanbanInstanceRuntimeStateSource } from "./peer-kanban-instance-runtime-state-source";
export { createPeerKanbanInstanceRuntimeStateSource };

export interface CreateRuntimeStateHubDependencies {
	// undefined 使用常驻刻度；null 仅用于隔离的开销对照，不新增运行时设置或推流字段。
	runtimeStateBroadcastCostRecorder?: RuntimeStateBroadcastCostRecorder | null;
	// 任务告警与失败档案的写入口；缺省写默认档案。测试可注入以断言边沿或关闭写入。
	recordTaskIncidentEvents?: (drafts: TaskIncidentEventDraft[]) => void;
	workspaceRegistry: Pick<
		WorkspaceRegistry,
		| "resolveWorkspaceForStream"
		| "buildProjectsPayloadUsingCachedRuntimeProjectAvailability"
		| "refreshMainlineTestTrainWarnings"
		| "buildWorkspaceStateSnapshot"
	>;
	// 跨实例统一看板：其他已配对实例的项目与看板来源。不注入则没有远端项目（单测与不需要它的调用方）。
	peerKanbanInstanceRuntimeStateSource?: PeerKanbanInstanceRuntimeStateSource;
	// 远端项目首帧读取有界等待上限（毫秒），缺省 10_000ms；测试可注入较小值避免真实等待。
	initialPeerWorkspaceSnapshotWaitMs?: number;
	// 无浏览器连接时停用对端状态流的宽限（毫秒），缺省 10_000ms；测试可注入较小值。
	peerStateStreamIdleDeactivationGraceMs?: number;
}

export interface RuntimeStateHub {
	taskCardActionSerializer?: TaskCardActionPerTaskCommandSerializer;
	registerWorkspaceSessionLifecycleObserver?: (observer: WorkspaceSessionLifecycleObserver) => () => void;
	broadcastSystemLoadAndRuntimeStatusUpdated: (snapshot: RuntimeSystemLoadAndRuntimeStatusSnapshot) => void;
	broadcastSubscriptionQuotaForecastUpdated?: (revision: number) => void;
	broadcastClaudeAccountUsageMonitorUpdated?: () => void;
	registerTaskSessionSummaryObserver?: (
		listener: (workspaceId: string, summary: RuntimeTaskSessionSummary) => void,
	) => () => void;
	broadcastDailyWorkProgressStatisticsUpdated?: (
		revision: number,
		changedParts?: Array<"progress" | "token_usage">,
	) => void;
	attachTaskVisualizationArtifactService?: (service: TaskVisualizationArtifactService) => void;
	broadcastTaskVisualizationArtifactsUpdated?: (workspaceId: string, taskId: string) => void;
	registerAgentConversationInputAcceptedListener?: (
		listener: (input: {
			workspaceId: string;
			summary: RuntimeTaskSessionSummary;
			submittedPromptText?: string;
		}) => void,
	) => () => void;
	broadcastTaskLookupConversationUpdated: (conversationId: string, revision: number) => void;
	trackTerminalManager: (workspaceId: string, manager: TerminalSessionManager) => void;
	broadcastTaskChatMessage: (workspaceId: string, taskId: string, message: RuntimeTaskChatMessage) => void;
	// ACP 会话与 Cline SDK 会话共用同一套 summary/message 推流；两者只是来源不同。
	trackAcpTaskSessionService: (
		workspaceId: string,
		workspacePath: string,
		service: ConversationTaskSessionSubscriptionSource,
	) => void;
	broadcastTaskChatCleared: (workspaceId: string, taskId: string) => void;
	// 本 hub 订阅着的 Cline SDK / ACP 服务当前仍持有的 summary。workspace-registry 拼跨项目视图时用它补齐
	// TerminalSessionManager 看不到的两种 transport。
	listTrackedConversationTaskSessionSummaries: (workspaceId: string) => RuntimeTaskSessionSummary[];
	// 包含尚未登记 PTY workspace、也包含 ACP 握手中的会话。
	listTrackedConversationSessionsInterruptedByRuntimeExit: () => ReturnType<
		typeof listConversationSessionsInterruptedByRuntimeExit
	>;
	handleUpgrade: (
		request: IncomingMessage,
		socket: Parameters<WebSocketServer["handleUpgrade"]>[1],
		head: Buffer,
		context: {
			requestedWorkspaceId: string | null;
			// WS URL 带来的初始 git 元数据探测范围；null = 没声明（旧客户端），按整个项目。
			initialWorkspaceMetadataProbeScope: RuntimeWorkspaceMetadataProbeScopeDeclaredByStreamClient | null;
			// 浏览器点击「立即重试」重连时带上：穿透对端目录重试退避，立即重检所属实例。
			forceRecheckPeerAvailability?: boolean;
			// R1：为本机浏览器状态流握手下发 HttpOnly SameSite=Strict 会话 Cookie，绑定浏览器人类身份。
			setCookieHeader?: string;
		},
	) => void;
	// 对端入口（所属实例侧）鉴权通过后的只读状态流升级（/api/peer-state/ws）。
	handlePeerInstanceStateStreamUpgrade?: (
		request: IncomingMessage,
		socket: Parameters<WebSocketServer["handleUpgrade"]>[1],
		head: Buffer,
		context: {
			principal: PeerKanbanInstanceAccessorPrincipal;
			readOwningInstanceAdvertisedAccess: () => Promise<PeerKanbanInstanceOwningAdvertisedAccess | null>;
		},
	) => void;
	// 已知处于离线 / 撤权 / 协议不兼容状态的对端实例判定（供跨实例 Git 扇出跳过无谓超时）。
	readDeploymentPeerTasks?: (
		instanceId: string,
		workspaceId: string,
	) => Promise<{ device: string; titles: Map<string, string>; stillAuthorized: () => boolean } | null>;
	isPeerKanbanInstanceKnownUnavailable?: (persistentKanbanInstanceId: string) => boolean;
	// 对端实例连接代次（每次重连递增，供 Git 扇出冷却在升级重连后自动失效）。
	getPeerKanbanInstanceConnectionGeneration?: (persistentKanbanInstanceId: string) => number;
	// 监听对端实例可达状态或连接代次变化（用于跨机 token 用量扇出清冷却与刷新通知）。
	registerPeerKanbanInstanceReachabilityObserver?: (
		observer: (changedPeerIds: readonly string[]) => void,
	) => () => void;
	// 所属实例修改 acceptsNewTasksFromPeerInstances / releasesTasksToPeerInstances 等对端能力开关后，
	// 立即向已连接的对端状态流客户端重发 peer_projects_updated。
	notifyPeerAccessSettingsChanged?: () => void;
	disposeWorkspace: (workspaceId: string) => void;
	broadcastRuntimeWorkspaceStateUpdated: (workspaceId: string, workspacePath: string) => Promise<void>;
	broadcastRuntimeProjectsUpdated: (preferredCurrentProjectId: string | null) => Promise<void>;
	broadcastTaskReadyForReview: (
		workspaceId: string,
		taskId: string,
		userTurnKind: RuntimeTaskSessionUserTurnKind,
		evidence?: Pick<
			NotificationAssessmentInput,
			"candidateId" | "summary" | "finalMessage" | "agentEventDeliveredLateToRuntimeByMilliseconds"
		>,
		options?: { requireDurableRegistration: boolean },
	) => Promise<void>;
	// 通知中心：某 workspace 的日志变更（mark-visited / clear / board 变更导致 isDone 刷新）后，
	// 重建该 workspace 的派生 feed 并全局广播给所有客户端（铃铛跨 repo 聚合）。
	broadcastNotificationLogUpdated: (workspaceId: string) => Promise<void>;
	// Exploratory findings 集合变更（save/confirm/reject/archive/ingest 落盘成功）后，把该
	// workspace 的完整 finding 集合全量替换推送给在场客户端（恒小，上限 500；蓝图 §D.3）。
	// 不搭车 summary 广播。
	broadcastExploratoryFindingsUpdated: (workspaceId: string, findings: RuntimeExploratoryFindingEntry[]) => void;
	// exploration thread graph（B.2）：某个 exploration 的整张图变更后全量替换推送。
	// 按 exploration 分发而不是按 workspace 合并：一个 workspace 下可以有多张图，合并推送会让
	// 打开 A 卡片的客户端因为 B 卡片判完图而整份重渲染。
	broadcastExplorationThreadGraphUpdated: (
		workspaceId: string,
		explorationId: string,
		view: RuntimeExplorationThreadGraphProjectionView,
	) => void;
	// 排队 prompt 的出队观察器。**后绑定**：hub 在 cli.ts 里早于 runtime server 创建，而 dispatcher 要用
	// server 作用域里的三 transport 服务，只能等 server 起来之后再挂上。返回解绑函数。
	registerQueuedTaskPromptDeliveryDispatchObserver: (observer: QueuedTaskPromptDeliveryDispatchObserver) => () => void;
	// 排队 prompt 投影变更推送：本 workspace 在场客户端整份替换。0 客户端时跳过——客户端重连后靠
	// getTaskPromptDeliveryQueue 重查对齐，不补发。
	broadcastQueuedTaskPromptDeliveriesUpdated: (
		workspaceId: string,
		projectedEntriesByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	) => void;
	// 按 task 归因的资源占用：某 workspace 全部卡片的实时快照（全量替换）。每个采样 tick 调一次；
	// hub 缓存最近一份，新客户端连上后立即补发，首屏不必等下一个 tick。
	broadcastTaskResourceUsageSnapshotsUpdated: (
		workspaceId: string,
		snapshots: RuntimeLiveTaskResourceUsageSnapshot[],
	) => void;
	// 计划内 handover：以 1012（Service Restart）关闭全部状态流连接，浏览器据此提示「正在热重启」。
	closeBrowserConnectionsBecauseRuntimeIsRestarting: () => void;
	close: () => Promise<void>;
}

// hub 只需要知道「把每条 summary 交出去」与「workspace 没了就忘掉它」，不依赖 dispatcher 的具体实现。
export interface QueuedTaskPromptDeliveryDispatchObserver {
	observeTaskSessionSummary(workspaceId: string, summary: RuntimeTaskSessionSummary): void;
	forgetWorkspace(workspaceId: string): void;
}

// 迟到改判的尝试时刻：立即一次；实时回执可能尚未把失败写盘（15 秒确认窗口边界），20 秒后再试一次。
const LATE_NATIVE_ACCEPTANCE_CONFIRMATION_ATTEMPT_DELAYS_MS = [0, 20_000] as const;

interface WorkspaceSessionLifecycleObserver {
	scan(workspaceId: string): void;
	forget(workspaceId: string): void;
}

export function createRuntimeStateHub(deps: CreateRuntimeStateHubDependencies): RuntimeStateHub {
	const taskCardActionSerializer = createTaskCardActionPerTaskCommandSerializer();
	const workspaceSessionObservers = new Set<WorkspaceSessionLifecycleObserver>();
	const broadcastCostRecorder =
		deps.runtimeStateBroadcastCostRecorder === undefined
			? createRuntimeStateBroadcastCostRecorder()
			: deps.runtimeStateBroadcastCostRecorder;
	const peerKanbanInstanceRuntimeStateSource = deps.peerKanbanInstanceRuntimeStateSource ?? null;
	const initialPeerWorkspaceSnapshotWaitMs =
		deps.initialPeerWorkspaceSnapshotWaitMs ?? INITIAL_PEER_WORKSPACE_SNAPSHOT_WAIT_MS;
	const peerStateStreamIdleDeactivationGraceMs =
		deps.peerStateStreamIdleDeactivationGraceMs ?? PEER_KANBAN_INSTANCE_STATE_STREAM_IDLE_DEACTIVATION_GRACE_MS;
	if (peerKanbanInstanceRuntimeStateSource) {
		const recheckPeer = async (peerId: string | null): Promise<boolean> => {
			if (peerKanbanInstanceRuntimeStateSource.forceRecheckPeer) {
				return await peerKanbanInstanceRuntimeStateSource.forceRecheckPeer(peerId);
			}
			return await peerKanbanInstanceRuntimeStateSource.refreshProjectCatalogs();
		};
		registerPairedPeerConfigurationChangedNotifier(recheckPeer);
		registerPeerKanbanInstanceForceRecheckHandler(recheckPeer);
	}
	const isPeerKanbanInstanceWorkspaceId = (workspaceId: string | null | undefined): workspaceId is string =>
		typeof workspaceId === "string" && looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
	const requirePeerKanbanInstanceRuntimeStateSource = (): PeerKanbanInstanceRuntimeStateSource => {
		if (!peerKanbanInstanceRuntimeStateSource) {
			throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
				"owning_peer_kanban_instance_unreachable",
				"这个 runtime 没有启用跨实例访问。",
			);
		}
		return peerKanbanInstanceRuntimeStateSource;
	};
	const buildProjectsPayloadForStream = (
		operation: RuntimeStateBroadcastCostOperation | undefined,
		preferredCurrentProjectId: string | null,
		includePeerSubscribers = false,
	) => {
		const build = async () => {
			const localRead =
				deps.workspaceRegistry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(preferredCurrentProjectId);
			if (includePeerSubscribers && peerStateStreamClients.size > 0) {
				void broadcastLocalProjectsToPeerStateStreamClients(localRead).catch(() => undefined);
			}
			const local = await localRead;
			const peerProjects = peerKanbanInstanceRuntimeStateSource?.listPeerProjectSummaries() ?? [];
			if (peerProjects.length === 0 && !isPeerKanbanInstanceWorkspaceId(preferredCurrentProjectId)) return local;
			return {
				// 本机登记簿不认识远端项目 ID，会回落成某个本机项目；连接要的是远端项目时如实保留它。
				currentProjectId: isPeerKanbanInstanceWorkspaceId(preferredCurrentProjectId)
					? preferredCurrentProjectId
					: local.currentProjectId,
				projects: [...local.projects, ...peerProjects],
				initiatives: local.initiatives,
			};
		};
		return operation ? operation.measureAsynchronousStage("projects_payload_build", build) : build();
	};
	const buildWorkspacePayloadForStream = (
		operation: RuntimeStateBroadcastCostOperation | undefined,
		workspaceId: string,
		workspacePath: string,
	) => {
		const build = async () => {
			// 远端项目的看板由所属实例给出（已是浏览器投影、项目 ID 已带限定）；绝不拿它的 ID 去读本机状态。
			if (isPeerKanbanInstanceWorkspaceId(workspaceId))
				return await requirePeerKanbanInstanceRuntimeStateSource().readWorkspaceState(workspaceId);
			const snapshot = await deps.workspaceRegistry.buildWorkspaceStateSnapshot(
				workspaceId,
				workspacePath,
				operation,
			);
			const project = () => projectWorkspaceStateForBrowser(snapshot);
			return operation ? operation.measureSynchronousStage("browser_projection", project) : project();
		};
		return operation ? operation.measureAsynchronousStage("workspace_payload_build", build) : build();
	};
	let taskVisualizationArtifactService: TaskVisualizationArtifactService | null = null;
	const terminalManagersByWorkspaceId = new Map<string, TerminalSessionManager>();
	const acceptedEdgeBySession = new Map<string, string | null>();
	const pendingAttemptBySession = new Map<string, string>();
	const capturedAntigravityHandoverIdentityKeyBySession = new Map<string, string>();
	const inFlightAntigravityHandoverIdentityKeyBySession = new Map<string, string>();
	const acceptedTransitionsInFlight = new Set<string>();
	const acceptedTransitionRetryTimers = new Set<ReturnType<typeof setTimeout>>();
	const acceptedTransitionAttemptCount = new Map<string, number>();
	const antigravityQuestionReconciliationInFlight = new Set<string>();
	const antigravityQuestionReconciliationPendingByKey = new Map<
		string,
		{
			workspaceId: string;
			conversationSessionId: string;
			runtimeSessionIncarnationId: string | null;
			nativeSessionId: string;
		}
	>();
	const scheduleAntigravityUserQuestionTranscriptReconciliation = (request: {
		workspaceId: string;
		conversationSessionId: string;
		runtimeSessionIncarnationId: string | null;
		nativeSessionId: string;
	}) => {
		const key = `${request.workspaceId}:${request.conversationSessionId}`;
		if (antigravityQuestionReconciliationInFlight.has(key)) {
			antigravityQuestionReconciliationPendingByKey.set(key, request);
			return;
		}
		antigravityQuestionReconciliationInFlight.add(key);
		void (async () => {
			let currentRequest: typeof request | undefined = request;
			while (currentRequest) {
				const manager = terminalManagersByWorkspaceId.get(currentRequest.workspaceId);
				const summary = manager?.getSummary(currentRequest.conversationSessionId) ?? null;
				const identity = summary?.agentNativeConversationSessionIdentity;
				if (
					summary &&
					summary.agentId === "antigravity" &&
					(!currentRequest.runtimeSessionIncarnationId ||
						summary.runtimeSessionIncarnationId === currentRequest.runtimeSessionIncarnationId) &&
					identity?.sourceAgentId === "antigravity" &&
					identity.nativeSessionId === currentRequest.nativeSessionId
				) {
					try {
						const reconciled = await reconcileAntigravityUserQuestionTranscriptForTask({
							workspaceId: currentRequest.workspaceId,
							taskId: currentRequest.conversationSessionId,
							sessionId: currentRequest.nativeSessionId,
							transcriptPath: identity.transcriptPath ?? null,
							summary,
						});
						manager?.recordAgentRaisedUserQuestionLedgerRevision?.(
							currentRequest.conversationSessionId,
							reconciled.ledgerRevision,
							currentRequest.runtimeSessionIncarnationId,
						);
					} catch (error) {
						reportSuppressedFailure("runtime-state-hub.antigravity-user-question-reconciliation", error, {
							workspaceId: currentRequest.workspaceId,
							conversationSessionId: currentRequest.conversationSessionId,
						});
					}
				}
				currentRequest = antigravityQuestionReconciliationPendingByKey.get(key);
				if (currentRequest) antigravityQuestionReconciliationPendingByKey.delete(key);
			}
		})().finally(() => {
			antigravityQuestionReconciliationInFlight.delete(key);
			const queued = antigravityQuestionReconciliationPendingByKey.get(key);
			if (queued) {
				antigravityQuestionReconciliationPendingByKey.delete(key);
				scheduleAntigravityUserQuestionTranscriptReconciliation(queued);
			}
		});
	};
	let acceptedInputListener:
		| ((input: { workspaceId: string; summary: RuntimeTaskSessionSummary; submittedPromptText?: string }) => void)
		| null = null;
	const nativeActivityObserver = createNativeAgentConversationActivityObserver({
		cooldownMs: 1_000,
		onCodexNativeAgentTurnExecution: async (observation, summaryBeforeRead) => {
			const manager = terminalManagersByWorkspaceId.get(observation.workspaceId);
			if (observation.executionStatus === "finished") {
				await manager?.reconcileCodexNativeTurnTerminalOutcome(
					observation.conversationSessionId,
					summaryBeforeRead,
					observation,
				);
			} else {
				await manager?.reconcileCodexReviewMisclassificationWithNativeAgentTurnExecution(
					observation.conversationSessionId,
					summaryBeforeRead,
					observation,
				);
			}
		},
		onCodexNativeTurnVerificationPending: (summaryBeforeRead, workspaceId, nextCheckAtMs) => {
			terminalManagersByWorkspaceId
				.get(workspaceId)
				?.recordCodexNativeTurnVerificationPending?.(summaryBeforeRead, nextCheckAtMs);
		},
		onCodexNativeDirectInputReadiness: async (observation, summaryBeforeRead) => {
			const manager = terminalManagersByWorkspaceId.get(observation.workspaceId);
			if (!manager) return;
			if (resolveSessionFacets(summaryBeforeRead).userTurnKind === "question") {
				const replacedQuestionSelector = await readCodexReplacedQuestionSelectorEvidence(
					observation.workspaceId,
					summaryBeforeRead,
				);
				if (!replacedQuestionSelector) return;
				observation = { ...observation, replacedQuestionSelector };
			}
			if (
				!(await persistCodexNativeDirectInputReadinessReconciliation({
					workspaceId: observation.workspaceId,
					summaryBeforeRead,
					getCurrentSummary: () => manager.getSummary(observation.conversationSessionId),
					change: { observation },
				}))
			)
				return;
			manager.reconcileCodexAwaitingInputWithNativeDirectInputReadiness(
				observation.conversationSessionId,
				summaryBeforeRead,
				observation,
			);
		},
		onCodexNativeDirectInputReadinessReconciliation: async (context, summaryBeforeRead, progress) => {
			const manager = terminalManagersByWorkspaceId.get(context.workspaceId);
			if (
				!manager ||
				!(await persistCodexNativeDirectInputReadinessReconciliation({
					workspaceId: context.workspaceId,
					summaryBeforeRead,
					getCurrentSummary: () => manager.getSummary(context.conversationSessionId),
					change: { progress },
				}))
			)
				return;
			manager.recordCodexNativeDirectInputReadinessReconciliation(
				context.conversationSessionId,
				summaryBeforeRead,
				progress,
			);
		},
		onActivity: (observation) => {
			if (observation.activityKind === "accepted_user_input") return;
			const manager = terminalManagersByWorkspaceId.get(observation.workspaceId);
			const current = manager?.getSummary(observation.conversationSessionId);
			if (current?.runtimeSessionIncarnationId !== observation.runtimeSessionIncarnationId) return;
			manager?.recordEffectiveAgentConversationActivity(observation.conversationSessionId, observation, {
				nativeAgentResponsePromptCacheReferenceObservation:
					observation.nativeAgentResponsePromptCacheReferenceObservation,
				nativeAgentResponseAcceptedUserInputEventId: observation.nativeAgentResponseAcceptedUserInputEventId,
			});
		},
		onConversationRewind: (observation) => {
			terminalManagersByWorkspaceId
				.get(observation.workspaceId)
				?.invalidateContextAfterRewind(
					observation.conversationSessionId,
					observation.runtimeSessionIncarnationId,
					observation.nativeSessionId,
				);
		},
		onContextUsage: (observation, usage) => {
			terminalManagersByWorkspaceId
				.get(observation.workspaceId)
				?.recordContextUsage(
					observation.conversationSessionId,
					observation.runtimeSessionIncarnationId,
					observation.nativeSessionId,
					usage,
				);
		},
		onAntigravityPromptCacheReference: (observation, reference) => {
			terminalManagersByWorkspaceId
				.get(observation.workspaceId)
				?.recordAntigravityPromptCacheReference(
					observation.conversationSessionId,
					observation.runtimeSessionIncarnationId,
					reference,
				);
		},
		onAntigravityTranscriptTailStep: (observation, tailStep) => {
			const manager = terminalManagersByWorkspaceId.get(observation.workspaceId);
			manager?.reconcileAntigravityTranscriptTailStep?.(observation.conversationSessionId, {
				runtimeSessionIncarnationId: observation.runtimeSessionIncarnationId,
				nativeSessionId: observation.nativeSessionId,
				tailStep,
			});
			if (tailStep.observedAskQuestionLifecycleActivity || tailStep.pendingAskQuestion !== null) {
				scheduleAntigravityUserQuestionTranscriptReconciliation({
					workspaceId: observation.workspaceId,
					conversationSessionId: observation.conversationSessionId,
					runtimeSessionIncarnationId: observation.runtimeSessionIncarnationId,
					nativeSessionId: observation.nativeSessionId,
				});
			}
		},
		onClaudeCodeUserInterruptionObserved: (observation, marker) => {
			terminalManagersByWorkspaceId
				.get(observation.workspaceId)
				?.returnTurnToUserAfterClaudeCodeUserInterruption?.(observation.conversationSessionId, {
					runtimeSessionIncarnationId: observation.runtimeSessionIncarnationId,
					nativeSessionId: observation.nativeSessionId,
					interruptedAtMs: marker.observedAtMs,
				});
		},
		onAcceptedUserInputsAlreadyPresentWhenActivityBaselineWasEstablished: (
			observation,
			acceptedUserInputs,
			baselineCoversWholeIncarnation,
		) => {
			const manager = terminalManagersByWorkspaceId.get(observation.workspaceId);
			manager?.reconcileAcceptedAgentConversationInputsAlreadyPresentWhenActivityBaselineWasEstablished?.(
				observation.conversationSessionId,
				{
					runtimeSessionIncarnationId: observation.runtimeSessionIncarnationId,
					nativeSessionId: observation.nativeSessionId,
					acceptedUserInputs,
					baselineCoversWholeIncarnation,
				},
			);
			const taskId = observation.conversationSessionId;
			if (!baselineCoversWholeIncarnation || manager?.getSummary(taskId)?.agentId !== "claude") return;
			void confirmManagedDeliveriesFromCompleteClaudeBaseline({
				...observation,
				events: acceptedUserInputs,
				mayAttribute: (eventId) => {
					const summary = manager.getSummary(taskId);
					return (
						summary?.runtimeSessionIncarnationId === observation.runtimeSessionIncarnationId &&
						summary.agentNativeConversationSessionIdentity?.nativeSessionId === observation.nativeSessionId &&
						manager.isAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt?.(taskId, eventId) === false
					);
				},
				remember: (eventId) =>
					manager.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt?.(taskId, eventId),
			}).catch(() =>
				logAgentSessionRetentionWarning(`historical-native-acceptance-reconciliation-failed taskId=${taskId}`),
			);
		},
		onPromptSubmissionAcceptanceReconciliation: (sessionId, workspaceId, result) => {
			terminalManagersByWorkspaceId
				.get(workspaceId)
				?.reconcileAgentConversationPromptSubmissionAcceptance(sessionId, result);
		},
		onAccepted: async (observation) => {
			const manager = terminalManagersByWorkspaceId.get(observation.workspaceId);
			if (!manager || !observation.runtimeSessionIncarnationId || !observation.eventId) return false;
			const before = manager.getSummary(observation.conversationSessionId);
			if (
				before?.runtimeSessionIncarnationId !== observation.runtimeSessionIncarnationId ||
				before.agentNativeConversationSessionIdentity?.nativeSessionId !== observation.nativeSessionId
			)
				return false;
			const candidate = before.agentConversationPromptSubmissionAcceptance;
			if (
				candidate &&
				candidate.status !== "accepted" &&
				(candidate.attemptedAtMs !== observation.observedSubmissionAttemptedAtMs ||
					candidate.submissionId !== observation.observedSubmissionId)
			)
				return false;
			if (before.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover) {
				const workspace = await loadWorkspaceContextById(observation.workspaceId);
				if (!workspace) throw new Error("原生输入已接受，但暂时无法定位主会话交接工作区");
				await completeTaskMainSessionHandoverAfterUserMessage({
					workspaceId: observation.workspaceId,
					workspacePath: workspace.repoPath,
					taskConversationSessionId: observation.conversationSessionId,
					promptText: observation.submittedPromptText,
					isAcceptedConversationIdentityStillCurrent: () => {
						const current = manager.getSummary(observation.conversationSessionId);
						return (
							current?.runtimeSessionIncarnationId === observation.runtimeSessionIncarnationId &&
							current.agentNativeConversationSessionIdentity?.nativeSessionId === observation.nativeSessionId &&
							current.agentNativeConversationSessionIdentity?.transcriptPath ===
								before.agentNativeConversationSessionIdentity?.transcriptPath
						);
					},
					onTaskConversationSessionMetadataChanged: (sessionId, metadata) =>
						manager.applyTaskConversationSessionMetadata(sessionId, metadata),
				});
			}
			const confirmed = manager.confirmAcceptedAgentConversationInput(observation.conversationSessionId, {
				...observation,
				eventId: observation.eventId,
				runtimeSessionIncarnationId: observation.runtimeSessionIncarnationId,
			});
			if (confirmed)
				acceptedInputListener?.({
					workspaceId: observation.workspaceId,
					summary: confirmed,
					submittedPromptText: observation.submittedPromptText,
				});
			const acceptedEventId = observation.eventId;
			const acceptedRuntimeSessionIncarnationId = observation.runtimeSessionIncarnationId;
			if (
				confirmed &&
				observation.submittedPromptText !== undefined &&
				// manager 不提供归属判断（例如只实现部分接口的测试替身）时不做迟到改判。
				manager.isAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt?.(
					observation.conversationSessionId,
					acceptedEventId,
				) === false
			)
				// 迟到证据改判不阻塞观察器：失败只少一次改判，不影响已应用的接受边沿。接受事件可能早于实时回执把
				// 失败写盘（15 秒确认窗口的边界），那时还选不到条目；稍后再试一次，覆盖这个窄窗口。
				void (async () => {
					const lateAcceptance = {
						eventId: acceptedEventId,
						workspaceId: observation.workspaceId,
						conversationSessionId: observation.conversationSessionId,
						runtimeSessionIncarnationId: acceptedRuntimeSessionIncarnationId,
						nativeSessionId: observation.nativeSessionId,
						acceptedAtMs: observation.observedAtMs,
						submittedPromptText: observation.submittedPromptText ?? "",
						agentId: before.agentId,
						// 只有 Claude 的排队输入（queued_command）以此表示「排在当前回合之后」；其他 agent 语义不同。
						acceptedNativeAgentTurnIsInProgress:
							before.agentId === "claude" ? observation.acceptedNativeAgentTurnIsInProgress : undefined,
					};
					for (const delayMs of LATE_NATIVE_ACCEPTANCE_CONFIRMATION_ATTEMPT_DELAYS_MS) {
						if (delayMs > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, delayMs).unref?.());
						if (
							manager.isAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt?.(
								observation.conversationSessionId,
								acceptedEventId,
							)
						)
							return;
						const lateConfirmedEntry =
							await confirmUnconfirmedManagedPromptDeliveryFromLateNativeAcceptance(lateAcceptance);
						if (lateConfirmedEntry) {
							manager.rememberAcceptedAgentConversationInputAttributedToKanbanDeliveryReceipt?.(
								observation.conversationSessionId,
								acceptedEventId,
							);
							return;
						}
					}
				})().catch((error: unknown) =>
					logAgentSessionRetentionWarning(
						`late-native-acceptance-confirmation-failed workspaceId=${observation.workspaceId} taskId=${observation.conversationSessionId} reason=${error instanceof Error ? error.message : String(error)}`,
					),
				);
			return confirmed !== null;
		},
		onReadFailed: (error, context) =>
			logAgentSessionRetentionWarning(
				`native-activity-read-failed workspaceId=${context.workspaceId} taskId=${context.conversationSessionId} reason=${error instanceof Error ? error.message : String(error)}`,
			),
	});

	const latestNotificationAssistantMessages = new Map<string, string>();
	const latestNotificationSummaries = new Map<string, RuntimeTaskSessionSummary>();
	const terminalSummaryUnsubscribeByWorkspaceId = new Map<string, () => void>();
	// 一个 workspace 可能同时挂着多种「会话型」来源（Cline SDK 与 ACP），故按
	// `${workspaceId}::${sourceKind}` 复合键登记订阅，避免二者互相顶掉。
	const conversationSummaryUnsubscribeBySubscriptionKey = new Map<string, () => void>();
	const conversationMessageUnsubscribeBySubscriptionKey = new Map<string, () => void>();
	const conversationSessionSourcesBySubscriptionKey = new Map<string, ConversationTaskSessionSubscriptionSource>();
	const conversationPreviousSummariesBySubscriptionKey = new Map<string, Map<string, RuntimeTaskSessionSummary>>();
	const buildConversationSubscriptionKey = (workspaceId: string, sourceKind: ConversationTaskSessionSourceKind) =>
		`${workspaceId}::${sourceKind}`;
	const listConversationSubscriptionKeys = (workspaceId: string) =>
		CONVERSATION_TASK_SESSION_SOURCE_KINDS.map((sourceKind) =>
			buildConversationSubscriptionKey(workspaceId, sourceKind),
		);
	const collectTrackedConversationSummaries = (workspaceId: string): RuntimeTaskSessionSummary[] =>
		listConversationSubscriptionKeys(workspaceId).flatMap(
			(key) =>
				// 边沿缓存含已弃置条目；只有服务当前持有的账本条目才有资格覆盖整板快照。
				conversationSessionSourcesBySubscriptionKey.get(key)?.listSummaries() ?? [],
		);
	const listTrackedConversationSessionsInterruptedByRuntimeExit = () => {
		const sessions: ReturnType<typeof listConversationSessionsInterruptedByRuntimeExit> = [];
		for (const sourceKind of CONVERSATION_TASK_SESSION_SOURCE_KINDS) {
			const suffix = `::${sourceKind}`;
			for (const [subscriptionKey, source] of conversationSessionSourcesBySubscriptionKey) {
				if (!subscriptionKey.endsWith(suffix)) continue;
				const workspaceId = subscriptionKey.slice(0, -suffix.length);
				sessions.push(...listConversationSessionsInterruptedByRuntimeExit(workspaceId, source));
			}
		}
		return sessions;
	};
	const pendingTaskSessionSummariesByWorkspaceId = new Map<string, Map<string, RuntimeTaskSessionSummary>>();
	// 三 transport 共用的「停止生成响应」边沿观察器（见 queueTaskSessionSummaryBroadcast 的挂载点注释）。
	let queuedTaskPromptDeliveryDispatchObserver: QueuedTaskPromptDeliveryDispatchObserver | null = null;
	// 任务告警 / 失败边沿观察器（见 queueTaskSessionSummaryBroadcast 的挂载点）：把单槽字段的每一次变化落进档案。
	const recordTaskIncidentEventDrafts =
		deps.recordTaskIncidentEvents ??
		((drafts: TaskIncidentEventDraft[]) => {
			void recordTaskIncidentEvents(drafts);
		});
	const taskIncidentSummaryEdgeObserver = createTaskIncidentSummaryEdgeObserver({
		record: recordTaskIncidentEventDrafts,
	});
	const agentSessionResponseGenerationStopObserver = createAgentSessionResponseGenerationStopObserver({
		onPersistError: (error, context) => {
			logAgentSessionRetentionWarning(
				`deadline-persist-failed workspaceId=${context.workspaceId} taskId=${context.taskId} reason=${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		},
	});
	const persistedAgentTranscriptConversationProgressObserver =
		createPersistedAgentTranscriptConversationProgressObserver({
			onProbeFailed: (error, context) => {
				logAgentSessionRetentionWarning(
					`transcript-conversation-progress-probe-failed workspaceId=${context.workspaceId} taskId=${
						context.taskId
					} reason=${error instanceof Error ? error.message : String(error)}`,
				);
			},
		});
	const taskSessionBroadcastTimersByWorkspaceId = new Map<string, NodeJS.Timeout>();
	const runtimeStateClientsByWorkspaceId = new Map<string, Set<WebSocket>>();
	const runtimeStateClients = new Set<WebSocket>();
	const maximumBufferedBytesByClient = new WeakMap<WebSocket, number>();
	const runtimeGenerationId = randomUUID();
	const versionedStateByClient = new Map<
		WebSocket,
		{
			snapshot: RuntimeStateStreamSnapshotMessage | null;
			sequenceNumber: number;
			sourceFingerprintByMessageTypeWhileMissingSnapshot: Map<string, string>;
		}
	>();
	const workspaceChangeSerialById = new Map<string, number>();
	const diagnosticsSubscribers = new Set<WebSocket>();
	let pendingDiagnosticsRevision: number | null = null;
	let diagnosticsBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
	const unsubscribePtyHostDiagnostics = subscribeToAgentSessionPtyHostDiagnosticsChanges((revision) => {
		pendingDiagnosticsRevision = revision;
		if (diagnosticsBroadcastTimer || diagnosticsSubscribers.size === 0) return;
		diagnosticsBroadcastTimer = setTimeout(() => {
			diagnosticsBroadcastTimer = null;
			if (pendingDiagnosticsRevision === null) return;
			for (const client of diagnosticsSubscribers)
				sendRuntimeStateMessage(client, {
					type: "agent_session_pty_host_diagnostics_updated",
					revision: pendingDiagnosticsRevision,
				});
			pendingDiagnosticsRevision = null;
		}, 250);
		diagnosticsBroadcastTimer.unref();
	});
	const unsubscribePromptLibraryChanges = subscribeToPromptLibraryChanges((workspaceId) => {
		for (const client of runtimeStateClients) {
			sendRuntimeStateMessage(client, { type: "prompt_library_updated", workspaceId });
		}
	});
	// 已进全局广播集合、首帧 snapshot 尚未发出的连接：projects_updated 广播跳过它们（不变式见连接握手处）。
	const runtimeStateClientsStillAwaitingInitialSnapshotMessage = new Set<WebSocket>();
	// 上面集合里被某次 projects_updated 广播跳过的连接：首帧发出后要补发一次最新 projects。
	const runtimeStateClientsSkippedByProjectsBroadcastWhileAwaitingInitialSnapshot = new Set<WebSocket>();
	const runtimeStateWorkspaceIdByClient = new Map<WebSocket, string>();
	// 每个连接在 git 元数据监视器里的订阅（调用 connectWorkspace 之前就登记，好让首轮刷新失败或等待期间断开时都能断开它；
	// 与 runtimeStateWorkspaceIdByClient 一起在首帧之后登记，握手期间不直接改监视器），
	// 与它最近声明的探测范围（握手期间到达的声明先记在这里，订阅建立后补上）。
	const workspaceMetadataSubscriptionByClient = new Map<WebSocket, { workspaceId: string; subscriberId: string }>();
	const latestWorkspaceMetadataProbeScopeDeclaredByClient = new Map<
		WebSocket,
		RuntimeWorkspaceMetadataProbeScopeDeclaredByStreamClient
	>();
	let workspaceMetadataSubscriberSequenceNumber = 0;
	const disconnectWorkspaceMetadataSubscriptionOfClient = (client: WebSocket) => {
		const subscription = workspaceMetadataSubscriptionByClient.get(client);
		if (!subscription) {
			return;
		}
		workspaceMetadataSubscriptionByClient.delete(client);
		workspaceMetadataMonitor.disconnectWorkspace(subscription.workspaceId, subscription.subscriberId);
	};
	const runtimeStateWebSocketServer = new WebSocketServer({
		noServer: true,
		perMessageDeflate: RUNTIME_WEBSOCKET_COMPRESSION_OPTIONS,
	});
	const runtimeStateUpgradeSetCookieHeaderByRequest = new WeakMap<IncomingMessage, string>();
	runtimeStateWebSocketServer.on("headers", (headers, request) => {
		const cookieHeader = runtimeStateUpgradeSetCookieHeaderByRequest.get(request);
		if (cookieHeader) {
			headers.push(`Set-Cookie: ${cookieHeader}`);
			runtimeStateUpgradeSetCookieHeaderByRequest.delete(request);
		}
	});

	// ── 所属实例侧：对端只读状态流（/api/peer-state/ws） ──────────────────────────────────────────
	// 严格只读：不调用 setActiveWorkspace、不挂载 git 元数据监视器、不发本机通知日志、不转推第三台实例的项目。
	// 所有对外消息均经浏览器投影、过滤合成会话（__ 开头）以及出口脱敏（抹去本机控制端点与 git 凭据）。
	const PEER_STATE_STREAM_PING_INTERVAL_MS = 15_000;
	const PEER_STATE_STREAM_MAX_MISSED_PONGS = 2;
	interface PeerStateStreamClientState {
		peer: string;
		ws: WebSocket;
		subscribedWorkspaceIds: Set<string>;
		workspaceBaselineByWorkspaceId: Map<
			string,
			{ sequenceNumber: number; snapshot: RuntimeStateStreamSnapshotMessage }
		>;
		workspaceSnapshotInFlightByWorkspaceId: Set<string>;
		readOwningInstanceAdvertisedAccess: () => Promise<PeerKanbanInstanceOwningAdvertisedAccess | null>;
		lastSentProjectsSerializedPayload: string | null;
		lastSentProjectsBroadcastSequence: number;
		initialUnreadHandoffSnapshotSent: boolean;
		lastSentUnreadHandoffTaskIdsFingerprintByWorkspaceId: Map<string, string>;
		pingTimer: NodeJS.Timeout | null;
		missedPongCount: number;
	}
	const peerStateStreamWebSocketServer = new WebSocketServer({
		noServer: true,
		perMessageDeflate: RUNTIME_WEBSOCKET_COMPRESSION_OPTIONS,
	});
	const peerStateStreamClients = new Set<PeerStateStreamClientState>();
	const peerWorkspaceBuildStartedSequenceById = new Map<string, number>();
	const peerWorkspaceBuildCompletedSequenceById = new Map<string, number>();
	let peerProjectsBroadcastStartedSequence = 0;

	const sanitizeWorkspaceStateForPeerStateStream = (
		rawState: RuntimeWorkspaceStateResponse,
	): RuntimeWorkspaceStateResponse => {
		const browserProjected = projectWorkspaceStateForBrowser(rawState);
		const filteredSessions = Object.fromEntries(
			Object.entries(browserProjected.sessions).filter(
				([taskId]) => !isSessionTaskIdOutsideTaskAgentSessions(taskId),
			),
		);
		return sanitizeResponseDataForPeerKanbanInstance({
			...browserProjected,
			sessions: filteredSessions,
		});
	};

	const wrapLocalWorkspaceStateForPeerDelta = (
		workspaceId: string,
		workspaceState: RuntimeWorkspaceStateResponse,
	): RuntimeStateStreamSnapshotMessage => ({
		type: "snapshot",
		currentProjectId: workspaceId,
		projects: [],
		workspaceState,
		workspaceMetadata: null,
		notificationLog: [],
	});

	const sendPeerStateStreamMessage = (
		clientState: PeerStateStreamClientState,
		message: PeerKanbanInstanceStateStreamServerMessage,
	): boolean => {
		if (clientState.ws.readyState !== WebSocket.OPEN) return false;
		if (clientState.ws.bufferedAmount > 16 * 1024 * 1024) {
			try {
				clientState.ws.close(1013, "对端状态流接收过慢，请重新建立基线");
			} catch {
				// 忽略关闭异常。
			}
			return false;
		}
		try {
			const serialized = JSON.stringify(message);
			const byteLength = Buffer.byteLength(serialized, "utf8");
			clientState.ws.send(serialized, { compress: byteLength >= 1024 });
			recordNetworkMessage("peer." + message.type, byteLength, false, clientState.peer);
			return true;
		} catch {
			return false;
		}
	};

	const sendPeerWorkspaceSnapshotToClient = async (
		clientState: PeerStateStreamClientState,
		workspaceId: string,
	): Promise<void> => {
		if (clientState.ws.readyState !== WebSocket.OPEN) return;
		if (clientState.workspaceSnapshotInFlightByWorkspaceId.has(workspaceId)) return;
		if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(workspaceId)) {
			sendPeerStateStreamMessage(clientState, {
				type: "peer_workspace_unavailable",
				workspaceId,
				reason: "project_path_access_could_not_be_verified",
				message: "对端入口不转发指向其他实例的项目。",
			});
			return;
		}
		clientState.workspaceSnapshotInFlightByWorkspaceId.add(workspaceId);
		try {
			const entries = await listWorkspaceIndexEntries();
			const entry = entries.find((candidate) => candidate.workspaceId === workspaceId);
			if (!entry) {
				sendPeerStateStreamMessage(clientState, {
					type: "peer_workspace_unavailable",
					workspaceId,
					reason: "project_path_access_could_not_be_verified",
					message: "项目未在所属实例注册。",
				});
				return;
			}
			const rawState = await deps.workspaceRegistry.buildWorkspaceStateSnapshot(workspaceId, entry.repoPath);
			if (clientState.ws.readyState !== WebSocket.OPEN || !clientState.subscribedWorkspaceIds.has(workspaceId)) {
				return;
			}
			const sanitized = sanitizeWorkspaceStateForPeerStateStream(rawState);
			const previous = clientState.workspaceBaselineByWorkspaceId.get(workspaceId);
			// 若快照异步读盘期间已有更新的 revision 建立了 baseline，放弃旧快照，避免倒退。
			if (previous?.snapshot.workspaceState && sanitized.revision < previous.snapshot.workspaceState.revision) {
				return;
			}
			const sequenceNumber = (previous?.sequenceNumber ?? 0) + 1;
			clientState.workspaceBaselineByWorkspaceId.set(workspaceId, {
				sequenceNumber,
				snapshot: wrapLocalWorkspaceStateForPeerDelta(workspaceId, sanitized),
			});
			sendPeerStateStreamMessage(clientState, {
				type: "peer_workspace_snapshot",
				workspaceId,
				sequenceNumber,
				workspaceState: sanitized,
			});
			const latestResourceUsageSnapshots = latestTaskResourceUsageSnapshotsByWorkspaceId.get(workspaceId) ?? [];
			sendPeerStateStreamMessage(clientState, {
				type: "peer_task_resource_usage_snapshots_updated",
				workspaceId,
				snapshots: sanitizeTaskCardOnlyResourceUsageSnapshotsForPeer(latestResourceUsageSnapshots),
			});
			const latestQueuedPromptDeliveries = latestQueuedTaskPromptDeliveriesByWorkspaceId.get(workspaceId);
			if (latestQueuedPromptDeliveries !== undefined) {
				sendPeerStateStreamMessage(clientState, {
					type: "peer_queued_task_prompt_deliveries_updated",
					workspaceId,
					projectedEntriesByTaskId: sanitizeResponseDataForPeerKanbanInstance(latestQueuedPromptDeliveries),
				});
			}
		} catch (error) {
			if (clientState.ws.readyState !== WebSocket.OPEN || !clientState.subscribedWorkspaceIds.has(workspaceId)) {
				return;
			}
			sendPeerStateStreamMessage(clientState, {
				type: "peer_workspace_unavailable",
				workspaceId,
				reason: "project_path_access_could_not_be_verified",
				message: error instanceof Error ? error.message : String(error),
			});
		} finally {
			clientState.workspaceSnapshotInFlightByWorkspaceId.delete(workspaceId);
		}
	};

	const broadcastLocalProjectsToPeerStateStreamClients = async (
		localRead?: ReturnType<typeof deps.workspaceRegistry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability>,
	): Promise<void> => {
		if (peerStateStreamClients.size === 0) return;
		const sequence = ++peerProjectsBroadcastStartedSequence;
		const localProjectsPayload = await (localRead ??
			deps.workspaceRegistry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(null));
		const sanitizedProjects = sanitizeResponseDataForPeerKanbanInstance(localProjectsPayload.projects);
		for (const clientState of [...peerStateStreamClients]) {
			if (clientState.ws.readyState !== WebSocket.OPEN) continue;
			if (sequence <= clientState.lastSentProjectsBroadcastSequence) continue;
			const advertisedAccess = await clientState.readOwningInstanceAdvertisedAccess();
			if (clientState.ws.readyState !== WebSocket.OPEN) continue;
			if (sequence <= clientState.lastSentProjectsBroadcastSequence) continue;
			if (!advertisedAccess) {
				try {
					clientState.ws.close(1008, "grant_revoked");
				} catch {
					// 忽略关闭异常。
				}
				continue;
			}
			const message: PeerKanbanInstanceStateStreamServerMessage = {
				type: "peer_projects_updated",
				projects: sanitizedProjects,
				owningInstanceAdvertisedAccess: advertisedAccess,
			};
			const serialized = JSON.stringify(message);
			if (clientState.lastSentProjectsSerializedPayload === serialized) {
				clientState.lastSentProjectsBroadcastSequence = sequence;
				continue;
			}
			if (sendPeerStateStreamMessage(clientState, message)) {
				clientState.lastSentProjectsSerializedPayload = serialized;
				clientState.lastSentProjectsBroadcastSequence = sequence;
			}
		}
	};

	const broadcastLocalWorkspaceStateToPeerStateStreamClients = async (
		workspaceId: string,
		workspacePath: string,
		prebuiltBrowserWorkspaceState?: RuntimeWorkspaceStateResponse,
	): Promise<void> => {
		if (isPeerKanbanInstanceWorkspaceId(workspaceId)) return;
		const subscribedClients = [...peerStateStreamClients].filter(
			(clientState) =>
				clientState.ws.readyState === WebSocket.OPEN && clientState.subscribedWorkspaceIds.has(workspaceId),
		);
		if (subscribedClients.length === 0) return;
		const sequence = (peerWorkspaceBuildStartedSequenceById.get(workspaceId) ?? 0) + 1;
		peerWorkspaceBuildStartedSequenceById.set(workspaceId, sequence);
		const sanitized = prebuiltBrowserWorkspaceState
			? sanitizeWorkspaceStateForPeerStateStream(prebuiltBrowserWorkspaceState)
			: sanitizeWorkspaceStateForPeerStateStream(
					await deps.workspaceRegistry.buildWorkspaceStateSnapshot(workspaceId, workspacePath),
				);
		if (sequence < (peerWorkspaceBuildCompletedSequenceById.get(workspaceId) ?? 0)) {
			return;
		}
		peerWorkspaceBuildCompletedSequenceById.set(workspaceId, sequence);
		for (const clientState of subscribedClients) {
			if (clientState.ws.readyState !== WebSocket.OPEN || !clientState.subscribedWorkspaceIds.has(workspaceId)) {
				continue;
			}
			const baseline = clientState.workspaceBaselineByWorkspaceId.get(workspaceId);
			if (!baseline) {
				const sequenceNumber = 1;
				clientState.workspaceBaselineByWorkspaceId.set(workspaceId, {
					sequenceNumber,
					snapshot: wrapLocalWorkspaceStateForPeerDelta(workspaceId, sanitized),
				});
				sendPeerStateStreamMessage(clientState, {
					type: "peer_workspace_snapshot",
					workspaceId,
					sequenceNumber,
					workspaceState: sanitized,
				});
				continue;
			}
			// 绝不向来访方下发低于已发基线 revision 的反向 delta。
			if (baseline.snapshot.workspaceState && sanitized.revision < baseline.snapshot.workspaceState.revision) {
				continue;
			}
			const update = buildRuntimeStateEntityUpdate(baseline.snapshot, {
				type: "workspace_state_updated",
				workspaceId,
				workspaceState: sanitized,
			});
			if (!update) continue;
			const nextSnapshot = applyRuntimeStateEntityUpdate(baseline.snapshot, update);
			const previousSequenceNumber = baseline.sequenceNumber;
			const sequenceNumber = previousSequenceNumber + 1;
			clientState.workspaceBaselineByWorkspaceId.set(workspaceId, {
				sequenceNumber,
				snapshot: nextSnapshot,
			});
			sendPeerStateStreamMessage(clientState, {
				type: "peer_workspace_delta",
				workspaceId,
				previousSequenceNumber,
				sequenceNumber,
				update,
			});
		}
	};

	const broadcastLocalTaskSessionSummariesToPeerStateStreamClients = (
		workspaceId: string,
		browserProjectedSummaries: readonly RuntimeTaskSessionSummary[],
	): void => {
		if (isPeerKanbanInstanceWorkspaceId(workspaceId)) return;
		const subscribedClients = [...peerStateStreamClients].filter(
			(clientState) =>
				clientState.ws.readyState === WebSocket.OPEN && clientState.subscribedWorkspaceIds.has(workspaceId),
		);
		if (subscribedClients.length === 0) return;
		const sanitizedSummaries = sanitizeResponseDataForPeerKanbanInstance(
			browserProjectedSummaries.filter((summary) => !isSessionTaskIdOutsideTaskAgentSessions(summary.taskId)),
		);
		if (sanitizedSummaries.length === 0) return;
		for (const clientState of subscribedClients) {
			const baseline = clientState.workspaceBaselineByWorkspaceId.get(workspaceId);
			if (baseline?.snapshot.workspaceState) {
				const nextSessions = { ...baseline.snapshot.workspaceState.sessions };
				for (const summary of sanitizedSummaries) {
					nextSessions[summary.taskId] = summary;
				}
				baseline.snapshot = {
					...baseline.snapshot,
					workspaceState: {
						...baseline.snapshot.workspaceState,
						sessions: nextSessions,
					},
				};
			}
			sendPeerStateStreamMessage(clientState, {
				type: "peer_task_sessions_updated",
				workspaceId,
				summaries: sanitizedSummaries,
			});
		}
	};

	// 仅外发归属到具体任务卡的资源遥测，严格过滤 attributedTaskCardId === null（首页个人 shell / 历史侧栏会话）。
	const sanitizeTaskCardOnlyResourceUsageSnapshotsForPeer = (
		snapshots: readonly RuntimeLiveTaskResourceUsageSnapshot[],
	): RuntimeLiveTaskResourceUsageSnapshot[] =>
		sanitizeResponseDataForPeerKanbanInstance(snapshots.filter((snapshot) => snapshot.attributedTaskCardId !== null));

	const broadcastLocalTaskResourceUsageSnapshotsToPeerStateStreamClients = (
		workspaceId: string,
		snapshots: readonly RuntimeLiveTaskResourceUsageSnapshot[],
	): void => {
		if (isPeerKanbanInstanceWorkspaceId(workspaceId)) return;
		const subscribedClients = [...peerStateStreamClients].filter(
			(clientState) =>
				clientState.ws.readyState === WebSocket.OPEN && clientState.subscribedWorkspaceIds.has(workspaceId),
		);
		if (subscribedClients.length === 0) return;
		const sanitizedSnapshots = sanitizeTaskCardOnlyResourceUsageSnapshotsForPeer(snapshots);
		for (const clientState of subscribedClients) {
			sendPeerStateStreamMessage(clientState, {
				type: "peer_task_resource_usage_snapshots_updated",
				workspaceId,
				snapshots: sanitizedSnapshots,
			});
		}
	};

	const broadcastLocalQueuedTaskPromptDeliveriesToPeerStateStreamClients = (
		workspaceId: string,
		projectedEntriesByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	): void => {
		if (isPeerKanbanInstanceWorkspaceId(workspaceId)) return;
		const subscribedClients = [...peerStateStreamClients].filter(
			(clientState) =>
				clientState.ws.readyState === WebSocket.OPEN && clientState.subscribedWorkspaceIds.has(workspaceId),
		);
		if (subscribedClients.length === 0) return;
		const sanitizedProjectedEntriesByTaskId = sanitizeResponseDataForPeerKanbanInstance(projectedEntriesByTaskId);
		for (const clientState of subscribedClients) {
			sendPeerStateStreamMessage(clientState, {
				type: "peer_queued_task_prompt_deliveries_updated",
				workspaceId,
				projectedEntriesByTaskId: sanitizedProjectedEntriesByTaskId,
			});
		}
	};

	const cleanupPeerStateStreamClient = (clientState: PeerStateStreamClientState): void => {
		if (clientState.pingTimer) {
			clearInterval(clientState.pingTimer);
			clientState.pingTimer = null;
		}
		peerStateStreamClients.delete(clientState);
		clientState.subscribedWorkspaceIds.clear();
		clientState.workspaceBaselineByWorkspaceId.clear();
		clientState.workspaceSnapshotInFlightByWorkspaceId.clear();
	};
	const workspaceMetadataMonitor = createWorkspaceMetadataMonitor({
		onMetadataUpdated: (workspaceId, workspaceMetadata) => {
			const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
			if (!clients || clients.size === 0) {
				return;
			}
			const payload: RuntimeStateStreamWorkspaceMetadataMessage = {
				type: "workspace_metadata_updated",
				workspaceId,
				workspaceMetadata,
			};
			const serializedPayload = JSON.stringify(payload);
			for (const client of clients) {
				sendSerializedRuntimeStateMessage(client, serializedPayload);
			}
		},
	});

	let lastParsedSerializedMessage: string | null = null;
	let lastParsedMessage: RuntimeStateStreamMessage | null = null;
	const sendSerializedRuntimeStateMessage = (
		client: WebSocket,
		serializedPayload: string,
	): RuntimeStateWebSocketSendOutcome => {
		if (client.readyState !== WebSocket.OPEN) {
			return { outcome: "client_not_open" };
		}
		if (client.bufferedAmount > (maximumBufferedBytesByClient.get(client) ?? 4 * 1024 * 1024)) {
			client.close(1013, "状态流接收过慢，请重新建立同步基线");
			return { outcome: "client_not_open" };
		}
		let sendAttempted = false;
		try {
			const awaitingPeerBaseline = peerKanbanInstanceAwaitingBaselineByClient.get(client);
			const versioned = versionedStateByClient.get(client);
			if (versioned || awaitingPeerBaseline) {
				if (lastParsedSerializedMessage !== serializedPayload) {
					lastParsedSerializedMessage = serializedPayload;
					lastParsedMessage = JSON.parse(serializedPayload) as RuntimeStateStreamMessage;
				}
				let message = lastParsedMessage!;
				let messageReconciledForAwaitingBaseline = false;
				if (
					awaitingPeerBaseline &&
					(message.type === "projects_updated" || (message.type === "snapshot" && message.workspaceState === null))
				) {
					const isDirectoryStillPending =
						peerKanbanInstanceRuntimeStateSource?.isPeerProjectDirectoryPending?.(
							awaitingPeerBaseline.workspaceId,
						) ?? false;
					const shouldSynthesizePlaceholderIfMissing =
						awaitingPeerBaseline.allowSyntheticPlaceholder && isDirectoryStillPending;
					if (
						message.type === "projects_updated" &&
						awaitingPeerBaseline.allowSyntheticPlaceholder &&
						!isDirectoryStillPending &&
						!message.projects.some((project) => project.id === awaitingPeerBaseline.workspaceId)
					) {
						// 权威目录已到达并确认该远端项目不存在：停止占位并解除基线等待。
						clearClientAwaitingPeerBaseline(client);
					} else {
						const reconciledProjects = reconcilePeerProjectsForClientAwaitingBaseline(
							message.projects,
							awaitingPeerBaseline,
							{ synthesizeIfMissing: shouldSynthesizePlaceholderIfMissing },
						);
						if (reconciledProjects !== message.projects) {
							message = { ...message, projects: reconciledProjects };
							messageReconciledForAwaitingBaseline = true;
						}
					}
				}
				if (versioned) {
					if (message.type === "workspace_state_updated" && versioned.snapshot?.workspaceState) {
						const previous = versioned.snapshot.workspaceState;
						if (message.workspaceState.revision < previous.revision) return { outcome: "deduplicated" };
						message = {
							...message,
							workspaceState: {
								...message.workspaceState,
								sessions: Object.fromEntries(
									Object.entries(message.workspaceState.sessions).map(([id, incoming]) => {
										const current = previous.sessions[id];
										const sameGeneration =
											current?.runtimeSessionIncarnationId === incoming.runtimeSessionIncarnationId &&
											current?.startedAt === incoming.startedAt;
										return [
											id,
											current && sameGeneration && current.updatedAt > incoming.updatedAt
												? current
												: incoming,
										];
									}),
								),
							},
						};
					}
					if (
						message.type === "workspace_metadata_updated" &&
						versioned.snapshot?.workspaceState &&
						!isPeerKanbanInstanceWorkspaceId(message.workspaceId)
					) {
						message = {
							...message,
							workspaceMetadata: workspaceMetadataMonitor.readCachedWorkspaceMetadataSnapshot({
								workspaceId: message.workspaceId,
								board: versioned.snapshot.workspaceState.board,
								probeScope:
									latestWorkspaceMetadataProbeScopeDeclaredByClient.get(client) ??
									ALL_TRACKED_TASK_WORKTREES_OF_WORKSPACE_METADATA_PROBE_SCOPE,
							}),
						};
					}
					if (message.type === "notification_log_updated" && versioned.snapshot) {
						const workspaceId = message.workspaceId;
						versioned.snapshot = {
							...versioned.snapshot,
							notificationLog: [
								...versioned.snapshot.notificationLog.filter((entry) => entry.workspaceId !== workspaceId),
								...message.entries,
							],
						};
					}
					if (message.type === "peer_unread_handoff_tasks_updated" && versioned.snapshot) {
						versioned.snapshot = {
							...versioned.snapshot,
							peerUnreadHandoffTaskIdsByWorkspaceId: message.peerUnreadHandoffTaskIdsByWorkspaceId,
						};
					}
					if (message.type === "snapshot") {
						versioned.snapshot = message;
						versioned.sourceFingerprintByMessageTypeWhileMissingSnapshot.clear();
						versioned.sequenceNumber += 1;
						serializedPayload = JSON.stringify({
							type: "state_snapshot_v2",
							runtimeGenerationId,
							workspaceId: message.currentProjectId,
							sequenceNumber: versioned.sequenceNumber,
							snapshot: message,
						});
					} else if (
						[
							"workspace_state_updated",
							"task_sessions_updated",
							"workspace_metadata_updated",
							"projects_updated",
						].includes(message.type)
					) {
						if (!versioned.snapshot) {
							const fingerprint = createHash("sha256").update(serializedPayload).digest("hex");
							if (versioned.sourceFingerprintByMessageTypeWhileMissingSnapshot.get(message.type) === fingerprint)
								return { outcome: "deduplicated" };
							versioned.sourceFingerprintByMessageTypeWhileMissingSnapshot.set(message.type, fingerprint);
							versioned.sequenceNumber += 1;
							// 首帧失败后只通知来源变化，浏览器据此重开有界恢复，不能应用没有基线的增量。
							return sendSerializedRuntimeStateMessage(
								client,
								JSON.stringify({
									type: "state_version_v2",
									runtimeGenerationId,
									workspaceId: runtimeStateWorkspaceIdByClient.get(client) ?? null,
									sequenceNumber: versioned.sequenceNumber,
								}),
							);
						}
						const update = buildRuntimeStateEntityUpdate(versioned.snapshot, message);
						if (!update) return { outcome: "deduplicated" };
						const snapshot = applyRuntimeStateEntityUpdate(versioned.snapshot, update);
						serializedPayload = JSON.stringify({
							type: "state_delta_v2",
							runtimeGenerationId,
							workspaceId: versioned.snapshot.currentProjectId,
							previousSequenceNumber: versioned.sequenceNumber,
							sequenceNumber: versioned.sequenceNumber + 1,
							update,
						});
						versioned.snapshot = snapshot;
						versioned.sequenceNumber += 1;
					}
				} else if (messageReconciledForAwaitingBaseline) {
					serializedPayload = JSON.stringify(message);
				}
			}
			const submittedApplicationPayloadBytes = Buffer.byteLength(serializedPayload, "utf8");
			sendAttempted = true;
			client.send(serializedPayload, { compress: submittedApplicationPayloadBytes >= 1024 });
			recordNetworkMessage(stateMessageFeature(serializedPayload), submittedApplicationPayloadBytes);
			return { outcome: "accepted", submittedApplicationPayloadBytes };
		} catch {
			// 转换失败未触及 socket；关闭回调仍负责断连清理。
			return { outcome: sendAttempted ? "threw" : "message_preparation_threw" };
		}
	};

	const sendRuntimeStateMessage = (client: WebSocket, payload: RuntimeStateStreamMessage) => {
		sendSerializedRuntimeStateMessage(client, JSON.stringify(payload));
	};

	// 项目广播共用内容指纹；每个连接的首帧建立自己的基线，握手期间错过的变化只定向补给它。
	// 异步构建以开始序号排除迟到结果，构建失败保留原指纹，下一次来源更新照常重试。
	let lastBroadcastProjectsPayloadFingerprint: string | null = null;
	let lastCompletedProjectsMessage: RuntimeStateStreamProjectsMessage | null = null;
	// 代际判定：广播是 async（先 await 构建、再比对 / 发送 / 打标），flush、tRPC mutation、首帧后补发会并发触发，
	// 先开始的构建可能后完成。它反映的是更早的状态：若照常发送，会把旧 projects 推给全部在场客户端（含刚补发过
	// 最新内容的新连接），并把上面的指纹倒退成旧内容，安静系统里没有下一次广播来纠正。故每次广播入口取一个单调
	// 递增的开始序号，构建完成时若已有开始得更晚的广播完成过，本次结果直接丢弃。「完成」在去重比较之前记账：
	// 被去重跳过的较新广播同样说明客户端已持有较新内容。构建失败不记账，不会把后续正常完成的广播误判为旧代际。
	let projectsBroadcastStartSequenceNumber = 0;
	let highestStartSequenceNumberOfCompletedProjectsBroadcast = 0;

	const queueProjectsBroadcast = createCoalescedBroadcast<null, string | null>(
		2,
		async (_, preferredCurrentProjectId) => {
			if (runtimeStateClients.size === 0) {
				if (peerStateStreamClients.size > 0)
					await broadcastLocalProjectsToPeerStateStreamClients().catch(() => undefined);
				broadcastCostRecorder?.recordBroadcastSkippedWithoutClients("projects_updated");
				return;
			}
			const operation = broadcastCostRecorder?.beginOperation("projects_updated");
			let outcome: Parameters<RuntimeStateBroadcastCostOperation["finish"]>[0] = "failed";
			projectsBroadcastStartSequenceNumber += 1;
			const startSequenceNumberOfThisProjectsBroadcast = projectsBroadcastStartSequenceNumber;
			try {
				const payload = await buildProjectsPayloadForStream(operation, preferredCurrentProjectId, true);
				const message = {
					type: "projects_updated",
					currentProjectId: payload.currentProjectId,
					projects: payload.projects,
					initiatives: payload.initiatives,
				} satisfies RuntimeStateStreamProjectsMessage;
				const serializedPayload = operation ? operation.serializePayload(message) : JSON.stringify(message);
				if (startSequenceNumberOfThisProjectsBroadcast < highestStartSequenceNumberOfCompletedProjectsBroadcast) {
					outcome = "superseded";
					return;
				}
				highestStartSequenceNumberOfCompletedProjectsBroadcast = startSequenceNumberOfThisProjectsBroadcast;
				lastCompletedProjectsMessage = message;
				const matchesPreviousPayload = () => serializedPayload === lastBroadcastProjectsPayloadFingerprint;
				if (
					operation
						? operation.measureSynchronousStage("projects_fingerprint_compare", matchesPreviousPayload)
						: matchesPreviousPayload()
				) {
					outcome = "deduplicated";
					return;
				}
				const sendToClients = () => {
					for (const client of runtimeStateClients) {
						if (runtimeStateClientsStillAwaitingInitialSnapshotMessage.has(client)) {
							runtimeStateClientsSkippedByProjectsBroadcastWhileAwaitingInitialSnapshot.add(client);
							operation?.recordInitialSnapshotAwaitingClientSkip();
							continue;
						}
						const sendOutcome = sendSerializedRuntimeStateMessage(client, serializedPayload);
						operation?.recordWebSocketSendOutcome(sendOutcome);
					}
				};
				if (operation) operation.measureSynchronousStage("websocket_send_loop", sendToClients);
				else sendToClients();
				lastBroadcastProjectsPayloadFingerprint = serializedPayload;
				outcome = "completed";
			} catch {
				// Ignore transient project summary failures; next update will resync.
			} finally {
				operation?.finish(outcome);
			}
		},
		// 会话输出等后台请求没有指定目标，保留待办中最后一次显式选择。
		(previous, latest) => latest ?? previous,
	);
	const broadcastRuntimeProjectsUpdated = (preferredCurrentProjectId: string | null) =>
		queueProjectsBroadcast(null, preferredCurrentProjectId);

	// 首帧已发出或本次构建失败：继续接收项目变化，缺基线的 v2 连接只收来源版本信号。
	const releaseRuntimeStateClientFromAwaitingInitialSnapshot = (
		client: WebSocket,
		preferredCurrentProjectId: string | null,
	) => {
		if (!runtimeStateClientsStillAwaitingInitialSnapshotMessage.delete(client)) {
			return;
		}
		// 握手期间被跳过过：snapshot 里的 projects 构建得比那次广播早，安静系统里不会很快再有广播来纠正，立即补一次最新的。
		if (runtimeStateClientsSkippedByProjectsBroadcastWhileAwaitingInitialSnapshot.delete(client)) {
			const observedSequence = highestStartSequenceNumberOfCompletedProjectsBroadcast;
			void buildProjectsPayloadForStream(undefined, preferredCurrentProjectId)
				.then((payload) =>
					sendRuntimeStateMessage(
						client,
						highestStartSequenceNumberOfCompletedProjectsBroadcast !== observedSequence &&
							lastCompletedProjectsMessage
							? lastCompletedProjectsMessage
							: { type: "projects_updated", ...payload },
					),
				)
				.catch(() => {});
		}
	};

	// 即便项目没有会话活动，配对设备仍须及时看到停摆与恢复。只在告警投影变化时构建项目广播。
	let trainWarningRevision = 0;
	let refreshingTrainWarnings = false;
	const trainWarningTimer = setInterval(() => {
		if (refreshingTrainWarnings || (!runtimeStateClients.size && !peerStateStreamClients.size)) return;
		const refresh = deps.workspaceRegistry.refreshMainlineTestTrainWarnings;
		if (!refresh) return;
		refreshingTrainWarnings = true;
		void refresh()
			.then(async (revision) => {
				if (revision === trainWarningRevision) return;
				await broadcastRuntimeProjectsUpdated(null);
				trainWarningRevision = revision;
			})
			.catch(() => undefined)
			.finally(() => {
				refreshingTrainWarnings = false;
			});
	}, 30_000);
	trainWarningTimer.unref();

	const flushTaskSessionSummaries = (workspaceId: string) => {
		const pending = pendingTaskSessionSummariesByWorkspaceId.get(workspaceId);
		if (!pending || pending.size === 0) {
			return;
		}
		pendingTaskSessionSummariesByWorkspaceId.delete(workspaceId);
		const summaries = Array.from(pending.values()).map(projectTaskSessionSummaryForBrowser);
		const runtimeClients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (runtimeClients && runtimeClients.size > 0) {
			const payload: RuntimeStateStreamTaskSessionsMessage = {
				type: "task_sessions_updated",
				workspaceId,
				summaries,
			};
			const serializedPayload = JSON.stringify(payload);
			for (const client of runtimeClients) {
				sendSerializedRuntimeStateMessage(client, serializedPayload);
			}
		}
		broadcastLocalTaskSessionSummariesToPeerStateStreamClients(workspaceId, summaries);
		scheduleProjectsBroadcastCoalescedAfterTaskSessionSummaryFlush();
	};

	// flush 触发的 projects 广播：窗口内只排一次，窗口结束时按最新状态构建。传 null 让 currentProjectId 落到服务端
	// 稳定的 active workspace——浏览器自己的当前项目仍有效时本来就忽略这个字段（resolveProjectIdAfterProjectsUpdate），
	// 按各自 workspaceId 传只会让它随轮到 flush 的工作区来回切、使去重永不命中。
	let projectsBroadcastCoalescingTimerAfterTaskSessionSummaryFlush: NodeJS.Timeout | null = null;
	const scheduleProjectsBroadcastCoalescedAfterTaskSessionSummaryFlush = () => {
		if (projectsBroadcastCoalescingTimerAfterTaskSessionSummaryFlush !== null) {
			return;
		}
		const timer = setTimeout(() => {
			projectsBroadcastCoalescingTimerAfterTaskSessionSummaryFlush = null;
			void broadcastRuntimeProjectsUpdated(null);
		}, PROJECTS_BROADCAST_COALESCING_WINDOW_AFTER_TASK_SESSION_SUMMARY_FLUSH_MS);
		timer.unref();
		projectsBroadcastCoalescingTimerAfterTaskSessionSummaryFlush = timer;
	};

	const queueTaskSessionSummaryBroadcast = (workspaceId: string, summary: RuntimeTaskSessionSummary) => {
		const previousSummary = latestNotificationSummaries.get(`${workspaceId}:${summary.taskId}`);
		const crossProjectSessionStatusFingerprint = (value: RuntimeTaskSessionSummary) =>
			JSON.stringify([
				resolveSessionFacets(value),
				value.startedAt,
				value.pid,
				isParkedAwaitingDispatchedBackgroundWork(value),
				value.parkedMainAgentTurnCompletion,
				value.codexNativeTurnVerificationPending,
				value.automaticAgentFailureContinuation?.phase,
			]);
		const sessionStatusChanged =
			previousSummary !== undefined &&
			crossProjectSessionStatusFingerprint(previousSummary) !== crossProjectSessionStatusFingerprint(summary);

		const sessionKey = `${workspaceId}:${summary.taskId}`;
		const previousEdgeWasObserved = acceptedEdgeBySession.has(sessionKey);
		const accepted = summary.agentConversationPromptSubmissionAcceptance;
		const acceptedEdge =
			accepted?.status === "accepted" ? `${accepted.runtimeSessionIncarnationId}:${accepted.eventId}` : null;
		const previousEdge = acceptedEdgeBySession.get(sessionKey);
		if (!previousEdgeWasObserved || !acceptedEdge) acceptedEdgeBySession.set(sessionKey, acceptedEdge);
		const transitionKey = `${sessionKey}:${acceptedEdge}`;
		// 交接 hold 解除会再次发布同一接受事件；解除前不能消耗这个边沿。
		if (
			previousEdgeWasObserved &&
			!accepted?.acceptedByHistoricalReconciliation &&
			acceptedEdge &&
			!summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover &&
			acceptedEdge !== previousEdge &&
			!acceptedTransitionsInFlight.has(transitionKey) &&
			(acceptedTransitionAttemptCount.get(transitionKey) ?? 0) < 3
		) {
			acceptedTransitionsInFlight.add(transitionKey);
			acceptedTransitionAttemptCount.set(
				transitionKey,
				(acceptedTransitionAttemptCount.get(transitionKey) ?? 0) + 1,
			);
			void taskCardActionSerializer
				.runTaskCardActionCommandSeriallyForTaskCards(
					workspaceId,
					[summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId],
					() =>
						moveTaskCardIntoInProgressAfterAcceptedMainConversationInput({
							workspaceId,
							summary,
							getCurrentSummary: () => latestNotificationSummaries.get(sessionKey) ?? null,
						}),
				)
				.then(async (result) => {
					if (
						latestNotificationSummaries.get(sessionKey)?.agentConversationPromptSubmissionAcceptance?.eventId ===
						accepted?.eventId
					)
						acceptedEdgeBySession.set(sessionKey, acceptedEdge);
					acceptedTransitionAttemptCount.delete(transitionKey);
					if (result.saved && result.workspacePath) {
						await broadcastRuntimeWorkspaceStateUpdated(workspaceId, result.workspacePath);
						await broadcastRuntimeProjectsUpdated(null);
					}
				})
				.catch((error: unknown) => {
					const failureReason = error instanceof Error ? error.message : String(error);
					logAgentSessionRetentionWarning(
						`accepted-input-board-transition-failed workspaceId=${workspaceId} taskId=${summary.taskId} reason=${failureReason}`,
					);
					const attemptCount = acceptedTransitionAttemptCount.get(transitionKey) ?? 0;
					if (attemptCount >= 3) {
						// 重试用尽后此前静默放弃：卡片停在原列，原因只在一行滚走的 stderr 里。留一条终态记录。
						logAgentSessionRetentionWarning(
							`accepted-input-board-transition-abandoned workspaceId=${workspaceId} taskId=${summary.taskId} attempts=${attemptCount}`,
						);
						try {
							recordTaskIncidentEventDrafts([
								{
									occurredAt: Date.now(),
									workspaceId,
									taskId: summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId,
									conversationSessionId: summary.taskId,
									runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId ?? null,
									agentId: summary.agentId,
									source: "explicit",
									kind: "board_card_automatic_move_abandoned",
									severity: "warning",
									code: "accepted_input_move_into_in_progress",
									message: `输入已被 agent 接受，但把卡片移到 In Progress 连续失败 ${attemptCount} 次后放弃：${failureReason}`,
									details: { attemptCount, failureReason },
								},
							]);
						} catch {
							// 档案是观察面，不影响挪列流程。
						}
					}
					if (attemptCount < 3) {
						const retry = setTimeout(() => {
							acceptedTransitionRetryTimers.delete(retry);
							const latest = latestNotificationSummaries.get(sessionKey);
							if (latest && latest.agentConversationPromptSubmissionAcceptance?.eventId === accepted?.eventId)
								queueTaskSessionSummaryBroadcast(workspaceId, latest);
						}, 1_000);
						retry.unref();
						acceptedTransitionRetryTimers.add(retry);
					}
				})
				.finally(() => acceptedTransitionsInFlight.delete(transitionKey));
		}

		latestNotificationSummaries.set(`${workspaceId}:${summary.taskId}`, summary);
		if (sessionStatusChanged) void broadcastRuntimeProjectsUpdated(null);
		// 「停止生成响应后固定宽限期」回收的归一化边沿检测。刻意挂在这里而不是各 transport 内部：
		// 终端 / Cline SDK / ACP 三条 summary 流全部经此排队，是唯一的跨 transport 汇聚点；且这一句
		// 位于下方「0 客户端提前返回」之前，故计时与「有没有人在看」彻底解耦——关标签页 / 切项目 /
		// 折叠侧栏都不影响期限。观察器内部只在状态边沿动账本，不会被高频 summary 刷成 IO 风暴。
		agentSessionResponseGenerationStopObserver.observeTaskSessionSummary(workspaceId, summary);
		// 排队 prompt 出队的停止边沿（触发源 (a)）。与上一句同理必须在「0 客户端提前返回」之前——
		// 否则关掉浏览器标签页，队列就再也不会在 agent 停下时排空。观察器内部只在边沿上动 IO。
		try {
			queuedTaskPromptDeliveryDispatchObserver?.observeTaskSessionSummary(workspaceId, summary);
		} catch {
			// 出队是附加动作：它的任何异常都不能掀翻 summary 广播链路。
		}
		// 告警 / 失败边沿落档。同理挂在「0 客户端提前返回」之前，且异常不得掀翻广播链路。
		try {
			taskIncidentSummaryEdgeObserver.observeTaskSessionSummary(workspaceId, summary);
		} catch {
			// 档案是观察面：它的异常只影响取证，不影响广播。
		}
		for (const observer of taskSessionSummaryObservers) {
			try {
				observer(workspaceId, summary);
			} catch {
				// 附加观察器不得影响 summary 广播链路。
			}
		}
		const pending =
			pendingTaskSessionSummariesByWorkspaceId.get(workspaceId) ?? new Map<string, RuntimeTaskSessionSummary>();
		pending.set(summary.taskId, summary);
		pendingTaskSessionSummariesByWorkspaceId.set(workspaceId, pending);
		if (taskSessionBroadcastTimersByWorkspaceId.has(workspaceId)) {
			return;
		}
		const timer = setTimeout(() => {
			taskSessionBroadcastTimersByWorkspaceId.delete(workspaceId);
			flushTaskSessionSummaries(workspaceId);
		}, TASK_SESSION_STREAM_BATCH_MS);
		timer.unref();
		taskSessionBroadcastTimersByWorkspaceId.set(workspaceId, timer);
	};

	// Cline SDK 会话与 ACP 会话的推流逻辑完全一致（都是「summary 批量广播 + 等人回合边沿通知 +
	// 聊天消息转发」），只是来源不同，故共用这一段而不是各写一份。
	const trackConversationTaskSessionService = (
		workspaceId: string,
		workspacePath: string,
		service: ConversationTaskSessionSubscriptionSource,
		sourceKind: ConversationTaskSessionSourceKind,
	): void => {
		const subscriptionKey = buildConversationSubscriptionKey(workspaceId, sourceKind);
		if (conversationSummaryUnsubscribeBySubscriptionKey.has(subscriptionKey)) {
			return;
		}
		conversationSessionSourcesBySubscriptionKey.set(subscriptionKey, service);
		const previousSummariesByTaskId = new Map<string, RuntimeTaskSessionSummary>();
		conversationPreviousSummariesBySubscriptionKey.set(subscriptionKey, previousSummariesByTaskId);
		for (const summary of service.listSummaries()) {
			if (isHomeAgentSessionId(summary.taskId)) continue;
			previousSummariesByTaskId.set(summary.taskId, summary);
			// 这些是服务里已有的会话（含从盘上恢复的）：只建告警边沿基线，与终端管理器的水合循环同理。
			taskIncidentSummaryEdgeObserver.seedBaseline(workspaceId, summary);
			queueTaskSessionSummaryBroadcast(workspaceId, summary);
		}
		const unsubscribe = service.onSummary((summary) => {
			if (isHomeAgentSessionId(summary.taskId)) return;
			const previousSummary = previousSummariesByTaskId.get(summary.taskId);
			previousSummariesByTaskId.set(summary.taskId, summary);
			queueTaskSessionSummaryBroadcast(workspaceId, summary);
			const didCheckpointChange =
				previousSummary?.latestTurnCheckpoint?.commit !== summary.latestTurnCheckpoint?.commit ||
				previousSummary?.previousTurnCheckpoint?.commit !== summary.previousTurnCheckpoint?.commit;
			if (didCheckpointChange) {
				void broadcastRuntimeWorkspaceStateUpdated(workspaceId, workspacePath);
			}
			// 通知触发：从 legacy reviewReason 白名单切到 userTurnKind 轴的「广·阻塞即提醒」判据
			// （决策 B，单一真相源 isNotifiableUserTurn）。边沿 = 上一帧非「可通知等人回合」→ 本帧是，
			// 故停在等人回合期间不重复 ping；exit/completion/null-reason 的等人回合现也纳入（broad）。
			// 触发瞬间把当前 facet 的 userTurnKind 内联进 ready 事件 payload（③(b)）：前端通知标题据此
			// 措辞，不回读延迟批处理的 summary 流，杜绝上次「标题读 stale userTurnKind」竞态。
			const currentFacets = resolveSessionFacets(summary);
			if (
				previousSummary &&
				!isTaskConversationSessionWithoutTaskLifecycleAuthority(summary) &&
				!isNotifiableUserTurn(resolveSessionFacets(previousSummary)) &&
				isNotifiableUserTurn(currentFacets)
			) {
				broadcastTaskReadyForReview(workspaceId, summary.taskId, currentFacets.userTurnKind, {
					summary,
					finalMessage: latestNotificationAssistantMessages.get(`${workspaceId}:${summary.taskId}`),
				});
			}
		});
		conversationSummaryUnsubscribeBySubscriptionKey.set(subscriptionKey, unsubscribe);
		const unsubscribeMessage = service.onMessage((taskId, message) => {
			if (message.role === "assistant")
				latestNotificationAssistantMessages.set(`${workspaceId}:${taskId}`, message.content);
			broadcastTaskChatMessage(workspaceId, taskId, message);
		});
		conversationMessageUnsubscribeBySubscriptionKey.set(subscriptionKey, unsubscribeMessage);
	};

	const broadcastTaskChatMessage = (workspaceId: string, taskId: string, message: RuntimeTaskChatMessage) => {
		const runtimeClients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!runtimeClients || runtimeClients.size === 0) {
			return;
		}
		const payload: RuntimeStateStreamTaskChatMessage = {
			type: "task_chat_message",
			workspaceId,
			taskId,
			message,
		};
		const serializedPayload = JSON.stringify(payload);
		for (const client of runtimeClients) {
			sendSerializedRuntimeStateMessage(client, serializedPayload);
		}
	};

	const broadcastTaskChatCleared = (workspaceId: string, taskId: string) => {
		const runtimeClients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!runtimeClients || runtimeClients.size === 0) {
			return;
		}
		const payload: RuntimeStateStreamTaskChatClearedMessage = {
			type: "task_chat_cleared",
			projection: conversationSessionSourcesBySubscriptionKey
				.get(buildConversationSubscriptionKey(workspaceId, "acp"))
				?.getChatProjection?.(taskId),
			workspaceId,
			taskId,
		};
		const serializedPayload = JSON.stringify(payload);
		for (const client of runtimeClients) {
			sendSerializedRuntimeStateMessage(client, serializedPayload);
		}
	};

	const disposeTaskSessionSummaryBroadcast = (workspaceId: string) => {
		const timer = taskSessionBroadcastTimersByWorkspaceId.get(workspaceId);
		if (timer) {
			clearTimeout(timer);
		}
		taskSessionBroadcastTimersByWorkspaceId.delete(workspaceId);
		pendingTaskSessionSummariesByWorkspaceId.delete(workspaceId);
	};

	const cleanupRuntimeStateClient = (client: WebSocket) => {
		disconnectWorkspaceMetadataSubscriptionOfClient(client);
		latestWorkspaceMetadataProbeScopeDeclaredByClient.delete(client);
		const workspaceId = runtimeStateWorkspaceIdByClient.get(client);
		if (workspaceId) {
			const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
			if (clients) {
				clients.delete(client);
				if (clients.size === 0) {
					runtimeStateClientsByWorkspaceId.delete(workspaceId);
				}
			}
		}
		runtimeStateWorkspaceIdByClient.delete(client);
		peerKanbanInstanceWorkspaceIdBeingEstablishedByClient.delete(client);
		clearClientAwaitingPeerBaseline(client);
		for (const [awaitedWorkspaceId, waiting] of peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId) {
			if (!waiting.delete(client) || waiting.size > 0) continue;
			peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.delete(awaitedWorkspaceId);
		}
		runtimeStateClients.delete(client);
		runtimeStateClientsStillAwaitingInitialSnapshotMessage.delete(client);
		runtimeStateClientsSkippedByProjectsBroadcastWhileAwaitingInitialSnapshot.delete(client);
		syncWatchedPeerWorkspaceIdsToSource();
		ensurePeerKanbanInstanceStatePollingMatchesConnectedClients();
	};

	const disposeWorkspace = (workspaceId: string) => {
		for (const observer of workspaceSessionObservers) observer.forget(workspaceId);
		for (const key of latestNotificationSummaries.keys())
			if (key.startsWith(`${workspaceId}:`)) latestNotificationSummaries.delete(key);
		for (const key of latestNotificationAssistantMessages.keys())
			if (key.startsWith(`${workspaceId}:`)) latestNotificationAssistantMessages.delete(key);
		const unsubscribeSummary = terminalSummaryUnsubscribeByWorkspaceId.get(workspaceId);
		if (unsubscribeSummary) {
			try {
				unsubscribeSummary();
			} catch {
				// Ignore listener cleanup errors during project removal.
			}
		}
		terminalSummaryUnsubscribeByWorkspaceId.delete(workspaceId);
		terminalManagersByWorkspaceId.get(workspaceId)?.setCodexReviewMisclassificationPersistenceHandler(null);
		terminalManagersByWorkspaceId.delete(workspaceId);
		nativeActivityObserver.forgetWorkspace(workspaceId);
		for (const key of acceptedEdgeBySession.keys())
			if (key.startsWith(`${workspaceId}:`)) {
				acceptedEdgeBySession.delete(key);
				pendingAttemptBySession.delete(key);
			}
		for (const key of capturedAntigravityHandoverIdentityKeyBySession.keys())
			if (key.startsWith(`${workspaceId}:`)) capturedAntigravityHandoverIdentityKeyBySession.delete(key);
		for (const key of inFlightAntigravityHandoverIdentityKeyBySession.keys())
			if (key.startsWith(`${workspaceId}:`)) inFlightAntigravityHandoverIdentityKeyBySession.delete(key);
		for (const subscriptionKey of listConversationSubscriptionKeys(workspaceId)) {
			for (const unsubscribeMap of [
				conversationSummaryUnsubscribeBySubscriptionKey,
				conversationMessageUnsubscribeBySubscriptionKey,
			]) {
				const unsubscribe = unsubscribeMap.get(subscriptionKey);
				if (unsubscribe) {
					try {
						unsubscribe();
					} catch {
						// Ignore listener cleanup errors during project removal.
					}
				}
				unsubscribeMap.delete(subscriptionKey);
			}
			conversationPreviousSummariesBySubscriptionKey.delete(subscriptionKey);
			conversationSessionSourcesBySubscriptionKey.delete(subscriptionKey);
		}
		disposeTaskSessionSummaryBroadcast(workspaceId);
		agentSessionResponseGenerationStopObserver.forgetWorkspace(workspaceId);
		queuedTaskPromptDeliveryDispatchObserver?.forgetWorkspace(workspaceId);
		persistedAgentTranscriptConversationProgressObserver.forgetWorkspace(workspaceId);
		workspaceMetadataMonitor.disposeWorkspace(workspaceId);
	};

	const workspaceBuildStartedSequenceById = new Map<string, number>();
	const workspaceBuildCompletedSequenceById = new Map<string, number>();
	const queueWorkspaceBroadcast = createCoalescedBroadcast<string, string>(2, async (workspaceId, workspacePath) => {
		// isDone 刷新：board 变更（含 move-to-done）后重建该 workspace 的通知 feed 并全局广播，使铃铛面板
		// 即时隐藏已完成卡片。放在下方 per-workspace 0-客户端 guard 之前——即便没人正看该 workspace，
		// 跨 repo 铃铛仍需拿到它的 isDone 变化（内部按全局客户端数自守卫）。
		void broadcastNotificationLogUpdated(workspaceId);
		const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!clients || clients.size === 0) {
			if (!isPeerKanbanInstanceWorkspaceId(workspaceId) && peerStateStreamClients.size > 0) {
				await broadcastLocalWorkspaceStateToPeerStateStreamClients(workspaceId, workspacePath).catch(
					() => undefined,
				);
			}
			broadcastCostRecorder?.recordBroadcastSkippedWithoutClients("workspace_state_updated");
			return;
		}
		const operation = broadcastCostRecorder?.beginOperation("workspace_state_updated");
		let outcome: Parameters<RuntimeStateBroadcastCostOperation["finish"]>[0] = "failed";
		try {
			const sequence = (workspaceBuildStartedSequenceById.get(workspaceId) ?? 0) + 1;
			workspaceBuildStartedSequenceById.set(workspaceId, sequence);
			const workspaceState = await buildWorkspacePayloadForStream(operation, workspaceId, workspacePath);
			if (sequence < (workspaceBuildCompletedSequenceById.get(workspaceId) ?? 0)) {
				outcome = "superseded";
				return;
			}
			workspaceBuildCompletedSequenceById.set(workspaceId, sequence);
			const payload: RuntimeStateStreamWorkspaceStateMessage = {
				type: "workspace_state_updated",
				workspaceId,
				workspaceState,
			};
			const serializedPayload = operation ? operation.serializePayload(payload) : JSON.stringify(payload);
			const sendToClients = () => {
				for (const client of clients) {
					const sendOutcome = sendSerializedRuntimeStateMessage(client, serializedPayload);
					operation?.recordWebSocketSendOutcome(sendOutcome);
				}
			};
			if (operation) operation.measureSynchronousStage("websocket_send_loop", sendToClients);
			else sendToClients();
			if (!isPeerKanbanInstanceWorkspaceId(workspaceId) && peerStateStreamClients.size > 0) {
				void broadcastLocalWorkspaceStateToPeerStateStreamClients(workspaceId, workspacePath, workspaceState).catch(
					() => undefined,
				);
			}
			await workspaceMetadataMonitor.updateWorkspaceState({
				workspaceId,
				workspacePath,
				board: workspaceState.board,
			});
			outcome = "completed";
		} catch {
			// Ignore transient state read failures; next update will resync.
		} finally {
			operation?.finish(outcome);
		}
	});
	const broadcastRuntimeWorkspaceStateUpdated = (workspaceId: string, workspacePath: string) => {
		// 首帧补读依赖实际变更次数，在排队前登记。
		workspaceChangeSerialById.set(workspaceId, (workspaceChangeSerialById.get(workspaceId) ?? 0) + 1);
		return queueWorkspaceBroadcast(workspaceId, workspacePath);
	};

	const lastNotificationFingerprintByClient = new WeakMap<WebSocket, Map<string, string>>();
	let localUnreadHandoffMutationSequence = 0;
	const extractUnreadHandoffTaskIdsFromNotificationFeed = (feed: readonly RuntimeNotificationFeedEntry[]): string[] =>
		[
			...new Set(feed.filter((entry) => !entry.isDone && entry.visitedAt === null).map((entry) => entry.taskId)),
		].sort();
	const readAllLocalUnreadHandoffTaskIdsByWorkspaceId = async (): Promise<Record<string, string[]>> => {
		const unreadTaskIdsByWorkspaceId: Record<string, string[]> = {};
		const registeredWorkspaceIds = new Set<string>(
			(await listWorkspaceIndexEntries().catch(() => []))
				.map((entry) => entry.workspaceId)
				.filter((workspaceId) => !isPeerKanbanInstanceWorkspaceId(workspaceId)),
		);
		if (registeredWorkspaceIds.size === 0) {
			return unreadTaskIdsByWorkspaceId;
		}
		// 幂等触发尚未导入过的旧版 notifications.json（已导入的 workspace 在 archive 内命中缓存，近乎零开销）。
		await Promise.all(
			[...registeredWorkspaceIds].map((workspaceId) => readNotificationLog(workspaceId, 1).catch(() => [])),
		);
		try {
			const rows = await getNotificationLifecycleArchive().unreadPanelTasks();
			const grouped = new Map<string, Set<string>>();
			for (const row of rows) {
				if (!registeredWorkspaceIds.has(row.workspaceId)) continue;
				const set = grouped.get(row.workspaceId) ?? new Set<string>();
				set.add(row.taskId);
				grouped.set(row.workspaceId, set);
			}
			// 仅对存在未读项的项目核对一次最新看板完成态，过滤 0 客户端期间后台移入 Done 的任务并同步 archive。
			await Promise.all(
				[...grouped.entries()].map(async ([workspaceId, taskIds]) => {
					const doneTaskIds = new Set<string>();
					const panelStateSyncEntries: Array<{ taskId: string; isDone: boolean }> = [];
					try {
						const board = await loadWorkspaceBoardById(workspaceId);
						for (const column of board.columns) {
							const isDone = column.id === "trash";
							for (const card of column.cards) {
								if (isDone) doneTaskIds.add(card.id);
								if (taskIds.has(card.id)) panelStateSyncEntries.push({ taskId: card.id, isDone });
							}
						}
						if (panelStateSyncEntries.length > 0) {
							await getNotificationLifecycleArchive()
								.syncTaskPanelStates(workspaceId, panelStateSyncEntries)
								.catch(() => undefined);
						}
					} catch {
						// 读盘失败时保留原未读集合，不中断首帧同步。
					}
					const activeUnread = [...taskIds].filter((taskId) => !doneTaskIds.has(taskId)).sort();
					if (activeUnread.length > 0) {
						unreadTaskIdsByWorkspaceId[workspaceId] = activeUnread;
					}
				}),
			);
			return unreadTaskIdsByWorkspaceId;
		} catch {
			// 归档不可用时回退到聚合通知 feed。
			const aggregatedFeed = await buildAggregatedNotificationFeed();
			const feedEntriesByWorkspaceId = new Map<string, RuntimeNotificationFeedEntry[]>();
			for (const entry of aggregatedFeed) {
				if (!registeredWorkspaceIds.has(entry.workspaceId)) continue;
				const list = feedEntriesByWorkspaceId.get(entry.workspaceId) ?? [];
				list.push(entry);
				feedEntriesByWorkspaceId.set(entry.workspaceId, list);
			}
			for (const [workspaceId, workspaceFeed] of feedEntriesByWorkspaceId) {
				const unreadTaskIds = extractUnreadHandoffTaskIdsFromNotificationFeed(workspaceFeed);
				if (unreadTaskIds.length > 0) {
					unreadTaskIdsByWorkspaceId[workspaceId] = unreadTaskIds;
				}
			}
			return unreadTaskIdsByWorkspaceId;
		}
	};
	const readLocalUnreadHandoffTaskIdsForWorkspace = async (
		workspaceId: string,
		fallbackFeed: readonly RuntimeNotificationFeedEntry[],
	): Promise<string[]> => {
		try {
			const rows = await getNotificationLifecycleArchive().unreadPanelTasks(workspaceId);
			return [...new Set(rows.map((row) => row.taskId))].sort();
		} catch {
			return extractUnreadHandoffTaskIdsFromNotificationFeed(fallbackFeed);
		}
	};
	const broadcastLocalUnreadHandoffTasksToPeerStateStreamClients = (
		workspaceId: string,
		unreadTaskIds: string[],
	): void => {
		if (isPeerKanbanInstanceWorkspaceId(workspaceId) || peerStateStreamClients.size === 0) return;
		const fingerprint = JSON.stringify(unreadTaskIds);
		for (const clientState of [...peerStateStreamClients]) {
			if (clientState.ws.readyState !== WebSocket.OPEN || !clientState.initialUnreadHandoffSnapshotSent) {
				continue;
			}
			if (clientState.lastSentUnreadHandoffTaskIdsFingerprintByWorkspaceId.get(workspaceId) === fingerprint) {
				continue;
			}
			if (
				sendPeerStateStreamMessage(clientState, {
					type: "peer_unread_handoff_tasks_updated",
					workspaceId,
					unreadTaskIds,
				})
			) {
				clientState.lastSentUnreadHandoffTaskIdsFingerprintByWorkspaceId.set(workspaceId, fingerprint);
			}
		}
	};
	// 重建某 workspace 的派生通知 feed 并全局广播（铃铛跨 repo 聚合，故发给所有连接客户端而非仅本 workspace）。
	// 0 客户端且无来访对端状态流时跳过广播——持久化早已在 appendNotificationLogEntry 完成；
	// 有来访对端状态流时即便本机无浏览器打开，也必须推送未读交棒任务 ID 给对端。
	const queueNotificationBroadcast = createCoalescedBroadcast<string, void>(1, async (workspaceId) => {
		if (runtimeStateClients.size === 0 && peerStateStreamClients.size === 0) {
			return;
		}
		try {
			const entries = await readNotificationLog(workspaceId, 50);
			const feed = await buildNotificationFeedEntries(workspaceId, entries);
			if (runtimeStateClients.size > 0) {
				const payload: RuntimeStateStreamNotificationLogUpdatedMessage = {
					type: "notification_log_updated",
					workspaceId,
					entries: feed,
				};
				const serializedPayload = JSON.stringify(payload);
				for (const client of runtimeStateClients) {
					const fingerprints = lastNotificationFingerprintByClient.get(client) ?? new Map<string, string>();
					if (fingerprints.get(workspaceId) === serializedPayload) continue;
					if (sendSerializedRuntimeStateMessage(client, serializedPayload).outcome === "accepted") {
						fingerprints.set(workspaceId, serializedPayload);
						lastNotificationFingerprintByClient.set(client, fingerprints);
					}
				}
			}
			if (!isPeerKanbanInstanceWorkspaceId(workspaceId) && peerStateStreamClients.size > 0) {
				localUnreadHandoffMutationSequence += 1;
				const unreadTaskIds = await readLocalUnreadHandoffTaskIdsForWorkspace(workspaceId, feed);
				broadcastLocalUnreadHandoffTasksToPeerStateStreamClients(workspaceId, unreadTaskIds);
			}
		} catch {
			// 通知 feed 重建失败不影响主流程；下次变更会重发。
		}
	});
	const broadcastNotificationLogUpdated = (workspaceId: string) => queueNotificationBroadcast(workspaceId);

	// Exploratory findings 集合变更推送：持久化早已在 mutation 的串行写队列完成（durable-write-before-ack），这里只把完整集合
	// （全量替换，恒小）发给本 workspace 在场客户端；0 客户端时跳过——客户端重连后靠
	// getFindings 查询对齐，不补发。
	const broadcastExploratoryFindingsUpdated = (
		workspaceId: string,
		findings: RuntimeExploratoryFindingEntry[],
	): void => {
		const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!clients || clients.size === 0) {
			return;
		}
		const payload: RuntimeStateStreamExploratoryFindingsUpdatedMessage = {
			type: "exploratory_findings_updated",
			workspaceId,
			findings,
		};
		const serializedPayload = JSON.stringify(payload);
		for (const client of clients) {
			sendSerializedRuntimeStateMessage(client, serializedPayload);
		}
	};
	// exploration thread graph 变更推送（B.2）：单个 exploration 的整张图全量替换。与 findings 同款
	// 纪律——落盘成功后才发、0 客户端时跳过、断连窗口不补发（客户端重连后靠 getExplorationThreadGraph
	// 重查对齐）。图恒小（一次探索场次的 turn 行数），全量替换比增量补丁简单且不会错位。
	const broadcastExplorationThreadGraphUpdated = (
		workspaceId: string,
		explorationId: string,
		view: RuntimeExplorationThreadGraphProjectionView,
	): void => {
		const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!clients || clients.size === 0) {
			return;
		}
		const payload: RuntimeStateStreamExplorationThreadGraphUpdatedMessage = {
			type: "exploration_thread_graph_updated",
			workspaceId,
			explorationId,
			view,
		};
		const serializedPayload = JSON.stringify(payload);
		for (const client of clients) {
			sendSerializedRuntimeStateMessage(client, serializedPayload);
		}
	};

	// 每个 workspace 最近一次排队投影与资源快照缓存：新浏览器或新订阅的对端状态流连上时补发。
	const latestQueuedTaskPromptDeliveriesByWorkspaceId = new Map<
		string,
		RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId
	>();
	const latestSerializedQueuedTaskPromptDeliveriesMessageByWorkspaceId = new Map<string, string>();
	const broadcastQueuedTaskPromptDeliveriesUpdated = (
		workspaceId: string,
		projectedEntriesByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
	): void => {
		latestQueuedTaskPromptDeliveriesByWorkspaceId.set(workspaceId, projectedEntriesByTaskId);
		const payload: RuntimeStateStreamQueuedTaskPromptDeliveriesUpdatedMessage = {
			type: "queued_task_prompt_deliveries_updated",
			workspaceId,
			projectedEntriesByTaskId,
		};
		const serializedPayload = JSON.stringify(payload);
		latestSerializedQueuedTaskPromptDeliveriesMessageByWorkspaceId.set(workspaceId, serializedPayload);
		const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (clients && clients.size > 0) {
			for (const client of clients) {
				sendSerializedRuntimeStateMessage(client, serializedPayload);
			}
		}
		if (!isPeerKanbanInstanceWorkspaceId(workspaceId) && peerStateStreamClients.size > 0) {
			broadcastLocalQueuedTaskPromptDeliveriesToPeerStateStreamClients(workspaceId, projectedEntriesByTaskId);
		}
	};

	const taskSessionSummaryObservers = new Set<(workspaceId: string, summary: RuntimeTaskSessionSummary) => void>();
	const registerTaskSessionSummaryObserver = (
		listener: (workspaceId: string, summary: RuntimeTaskSessionSummary) => void,
	): (() => void) => {
		taskSessionSummaryObservers.add(listener);
		return () => {
			taskSessionSummaryObservers.delete(listener);
		};
	};

	const latestTaskResourceUsageSnapshotsByWorkspaceId = new Map<string, RuntimeLiveTaskResourceUsageSnapshot[]>();
	const latestSerializedTaskResourceUsageSnapshotsMessageByWorkspaceId = new Map<string, string>();
	let latestSerializedSystemLoadAndRuntimeStatusMessage: string | null = null;
	let latestSerializedSubscriptionQuotaForecastMessage: string | null = null;
	const broadcastSystemLoadAndRuntimeStatusUpdated = (snapshot: RuntimeSystemLoadAndRuntimeStatusSnapshot): void => {
		const payload = { type: "system_load_and_runtime_status_updated", snapshot } satisfies RuntimeStateStreamMessage;
		latestSerializedSystemLoadAndRuntimeStatusMessage = JSON.stringify(payload);
		for (const client of runtimeStateClients) {
			if (!runtimeStateClientsStillAwaitingInitialSnapshotMessage.has(client))
				sendSerializedRuntimeStateMessage(client, latestSerializedSystemLoadAndRuntimeStatusMessage);
		}
	};
	const broadcastSubscriptionQuotaForecastUpdated = (revision: number): void => {
		const payload = { type: "subscription_quota_forecast_updated", revision } satisfies RuntimeStateStreamMessage;
		latestSerializedSubscriptionQuotaForecastMessage = JSON.stringify(payload);
		for (const client of runtimeStateClients) {
			if (!runtimeStateClientsStillAwaitingInitialSnapshotMessage.has(client))
				sendSerializedRuntimeStateMessage(client, latestSerializedSubscriptionQuotaForecastMessage);
		}
	};
	let latestSerializedClaudeAccountUsageMonitorMessage: string | null = null;
	const broadcastClaudeAccountUsageMonitorUpdated = (): void => {
		const payload = { type: "claude_account_usage_monitor_updated" } satisfies RuntimeStateStreamMessage;
		latestSerializedClaudeAccountUsageMonitorMessage = JSON.stringify(payload);
		for (const client of runtimeStateClients) {
			if (!runtimeStateClientsStillAwaitingInitialSnapshotMessage.has(client))
				sendSerializedRuntimeStateMessage(client, latestSerializedClaudeAccountUsageMonitorMessage);
		}
	};
	const broadcastTaskResourceUsageSnapshotsUpdated = (
		workspaceId: string,
		snapshots: RuntimeLiveTaskResourceUsageSnapshot[],
	): void => {
		latestTaskResourceUsageSnapshotsByWorkspaceId.set(workspaceId, snapshots);
		const serializedPayload = JSON.stringify({
			type: "task_resource_usage_snapshots_updated",
			workspaceId,
			snapshots,
		} satisfies RuntimeStateStreamTaskResourceUsageSnapshotsUpdatedMessage);
		latestSerializedTaskResourceUsageSnapshotsMessageByWorkspaceId.set(workspaceId, serializedPayload);
		for (const client of runtimeStateClientsByWorkspaceId.get(workspaceId) ?? []) {
			sendSerializedRuntimeStateMessage(client, serializedPayload);
		}
		if (!isPeerKanbanInstanceWorkspaceId(workspaceId) && peerStateStreamClients.size > 0) {
			broadcastLocalTaskResourceUsageSnapshotsToPeerStateStreamClients(workspaceId, snapshots);
		}
	};

	const buildAggregatedNotificationFeed = async (): Promise<RuntimeNotificationFeedEntry[]> => {
		try {
			const logsByWorkspaceId = await readAllNotificationLogs();
			const feeds = await Promise.all(
				Object.entries(logsByWorkspaceId).map(([logWorkspaceId, entries]) =>
					buildNotificationFeedEntries(logWorkspaceId, entries),
				),
			);
			return feeds.flat();
		} catch {
			return [];
		}
	};

	// 就绪通知投给**所有**在场客户端，不只是该 workspace 的连接：一个浏览器标签页可以经跨项目切换面板
	// 只开一个页面管全部项目（docs/context-cross-project-recently-active-task-switcher.md），只投给目标项目的
	// 连接会让「没开着目标项目的那个标签页」永远收不到 OS 通知 / 提示音 / 播报。多标签页之间不会重复弹：
	// 前端以 claimDelivery 领取（每个 candidate 只有一个客户端领得到），并按「有没有可见标签页正开着该项目」让位。
	const sendTaskReadyForReviewToAllRuntimeStateClients = (payload: RuntimeStateStreamTaskReadyForReviewMessage) => {
		for (const client of runtimeStateClients) sendRuntimeStateMessage(client, payload);
	};
	const notificationAssessment = createNotificationAssessmentService({
		publishUnarchived: async (notification) => {
			const payload: RuntimeStateStreamTaskReadyForReviewMessage = {
				type: "task_ready_for_review",
				workspaceId: notification.workspaceId,
				taskId: notification.taskId,
				triggeredAt: Date.now(),
				userTurnKind: notification.userTurnKind,
				summaryText: `通知留档不完整，请查看任务。${notification.finalMessage ?? ""}`,
				archiveIncomplete: true,
			};
			sendTaskReadyForReviewToAllRuntimeStateClients(payload);
		},
		getSummary: async (workspaceId, taskId) => {
			const live = latestNotificationSummaries.get(`${workspaceId}:${taskId}`);
			if (live) return live;
			try {
				const persisted = await loadPersistedWorkspaceStateById(workspaceId);
				return (
					persisted.sessions[taskId] ??
					(persisted.board.columns.some((column) => column.cards.some((card) => card.id === taskId))
						? undefined
						: null)
				);
			} catch {
				return undefined;
			}
		},
		publish: async (candidate) => {
			await broadcastNotificationLogUpdated(candidate.workspaceId);
			const payload: RuntimeStateStreamTaskReadyForReviewMessage = {
				type: "task_ready_for_review",
				workspaceId: candidate.workspaceId,
				taskId: candidate.taskId,
				triggeredAt: Date.now(),
				candidateId: candidate.candidateId,
				summaryText: candidate.summaryText,
				summaryLanguage: candidate.summaryLanguage,
				taskTitleSnapshot: candidate.taskTitleSnapshot,
				notificationSpeechAnnouncementScript: candidate.notificationSpeechAnnouncementScript ?? undefined,
				userTurnKind: candidate.userTurnKind as RuntimeTaskSessionUserTurnKind,
				...(isNotificationSpeechSuppressedBecauseAgentEventWasDeliveredLate(candidate.evidence)
					? { notificationSpeechSuppressedBecauseAgentEventWasDeliveredLate: true }
					: {}),
			};
			sendTaskReadyForReviewToAllRuntimeStateClients(payload);
		},
	});
	const broadcastTaskReadyForReview = (
		workspaceId: string,
		taskId: string,
		userTurnKind: RuntimeTaskSessionUserTurnKind,
		evidence?: Pick<
			NotificationAssessmentInput,
			"candidateId" | "summary" | "finalMessage" | "agentEventDeliveredLateToRuntimeByMilliseconds"
		>,
		options?: { requireDurableRegistration: boolean },
	) => {
		if (evidence?.summary)
			latestNotificationSummaries.set(`${workspaceId}:${evidence.summary.taskId}`, evidence.summary);
		return notificationAssessment.enqueue(
			{ workspaceId, taskId, userTurnKind, ...evidence },
			{ waitForAssessmentCompletion: false, requireDurableRegistration: options?.requireDurableRegistration },
		);
	};

	// ── 跨实例统一看板：远端项目的看板与各实例的项目目录靠轮询保持更新 ───────────────────────────
	// 只在有浏览器连接时轮询；没有已配对实例时目录读取立刻返回空，开销可以忽略。
	// 远端看板：只为「此刻有连接正在看」的远端项目读取，内容没变就不下发。
	// 所属实例暂时读不到时保留浏览器上已有的看板，由项目目录的可达性标出离线与上次读取时间。
	// 目录刷新与各项目的看板读取互不等待：一台对端挂起只影响它自己的项目（见 peer-kanban-instance-runtime-state-source）。
	const PEER_KANBAN_INSTANCE_WORKSPACE_STATE_POLL_INTERVAL_MS = 2_500;
	const PEER_KANBAN_INSTANCE_PROJECT_CATALOG_REFRESH_EVERY_NTH_POLL = 4;
	let peerKanbanInstanceStatePollTimer: NodeJS.Timeout | null = null;
	let peerKanbanInstanceStatePollCount = 0;
	const peerKanbanInstanceWorkspaceIdsWithStateReadInFlight = new Set<string>();
	const lastPolledPeerKanbanInstanceWorkspaceStateFingerprintByWorkspaceId = new Map<string, string>();
	const lastStreamBroadcastPeerWorkspaceRevisionByWorkspaceId = new Map<string, number>();
	// 记录各远端项目最近一次经由状态流/轮询收到且属于当前配置代次的看板快照，供首帧组装与基线升级窗口做同步对齐。
	const latestBroadcastPeerWorkspaceStateByWorkspaceId = new Map<
		string,
		{ workspaceState: RuntimeWorkspaceStateResponse; configGeneration: number }
	>();
	// 追踪远端项目在首帧组装窗口内通过状态流收到的整板或会话摘要推送序号，避免新客户端漏掉首帧组装期间的更新。
	const peerWorkspaceChangeSerialById = new Map<string, number>();
	// 在所属实例读不到时打开远端项目的连接：首帧没有看板，所以不进该项目的增量广播名单
	//（增量需要基线）。所属实例恢复后先给它们发一份带看板的完整快照，再登记进广播名单。
	const peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId = new Map<string, Set<WebSocket>>();
	// 与上一映射同步维护：记录每个等待基线客户端对应的远端项目与首帧不可用原因，作为发帧对齐单一真相。
	const peerKanbanInstanceAwaitingBaselineByClient = new WeakMap<
		WebSocket,
		{ workspaceId: string; reason: RuntimeProjectUnavailableReason; allowSyntheticPlaceholder: boolean }
	>();
	// 首帧建立期间正在读取的远端项目：提前计入 watched peer workspaces 与活跃状态流需求。
	const peerKanbanInstanceWorkspaceIdBeingEstablishedByClient = new Map<WebSocket, string>();
	let peerKanbanInstanceStreamIdleDeactivationTimer: ReturnType<typeof setTimeout> | null = null;

	const registerClientAwaitingPeerBaseline = (
		client: WebSocket,
		workspaceId: string,
		reason: RuntimeProjectUnavailableReason,
		allowSyntheticPlaceholder = false,
	): void => {
		const existing = peerKanbanInstanceAwaitingBaselineByClient.get(client);
		if (existing && existing.workspaceId !== workspaceId) {
			const previousWaiting = peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.get(
				existing.workspaceId,
			);
			previousWaiting?.delete(client);
			if (previousWaiting?.size === 0) {
				peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.delete(existing.workspaceId);
			}
		}
		peerKanbanInstanceAwaitingBaselineByClient.set(client, { workspaceId, reason, allowSyntheticPlaceholder });
		const waiting =
			peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.get(workspaceId) ?? new Set<WebSocket>();
		waiting.add(client);
		peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.set(workspaceId, waiting);
	};

	const clearClientAwaitingPeerBaseline = (client: WebSocket): void => {
		const existing = peerKanbanInstanceAwaitingBaselineByClient.get(client);
		if (!existing) return;
		peerKanbanInstanceAwaitingBaselineByClient.delete(client);
		const waiting = peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.get(existing.workspaceId);
		if (!waiting) return;
		waiting.delete(client);
		if (waiting.size === 0) {
			peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.delete(existing.workspaceId);
		}
	};
	const peerKanbanInstanceReachabilityObservers = new Set<(changedPeerIds: readonly string[]) => void>();
	peerKanbanInstanceRuntimeStateSource?.setPeerReachabilityChangedListener?.((changedPeerIds) => {
		if (changedPeerIds.length === 0) return;
		for (const observer of peerKanbanInstanceReachabilityObservers) {
			try {
				observer(changedPeerIds);
			} catch {
				// 单个观察者异常不影响对端状态流处理。
			}
		}
	});
	peerKanbanInstanceRuntimeStateSource?.setProjectCatalogsChangedListener(() => {
		const reachablePeerWorkspaceIds = new Set(
			(peerKanbanInstanceRuntimeStateSource.listPeerProjectSummaries() ?? [])
				.filter((project) => project.owningPeerKanbanInstance?.reachabilityStatus === "reachable")
				.map((project) => project.id),
		);
		for (const cachedWorkspaceId of [...latestTaskResourceUsageSnapshotsByWorkspaceId.keys()]) {
			if (isPeerKanbanInstanceWorkspaceId(cachedWorkspaceId) && !reachablePeerWorkspaceIds.has(cachedWorkspaceId)) {
				latestTaskResourceUsageSnapshotsByWorkspaceId.delete(cachedWorkspaceId);
				latestSerializedTaskResourceUsageSnapshotsMessageByWorkspaceId.delete(cachedWorkspaceId);
				// 对端离线或重启清缓存时同步向正在观看该项目的本机浏览器下发空资源快照，避免残留重启前的过期 CPU/内存数字。
				const watchingClients = runtimeStateClientsByWorkspaceId.get(cachedWorkspaceId);
				if (watchingClients && watchingClients.size > 0) {
					const clearedPayload = JSON.stringify({
						type: "task_resource_usage_snapshots_updated",
						workspaceId: cachedWorkspaceId,
						snapshots: [],
					} satisfies RuntimeStateStreamTaskResourceUsageSnapshotsUpdatedMessage);
					for (const client of watchingClients) {
						sendSerializedRuntimeStateMessage(client, clearedPayload);
					}
				}
			}
		}
		for (const cachedWorkspaceId of [...latestQueuedTaskPromptDeliveriesByWorkspaceId.keys()]) {
			if (isPeerKanbanInstanceWorkspaceId(cachedWorkspaceId) && !reachablePeerWorkspaceIds.has(cachedWorkspaceId)) {
				latestQueuedTaskPromptDeliveriesByWorkspaceId.delete(cachedWorkspaceId);
				latestSerializedQueuedTaskPromptDeliveriesMessageByWorkspaceId.delete(cachedWorkspaceId);
			}
		}
		void broadcastRuntimeProjectsUpdated(null).catch(() => undefined);
	});
	const isPeerWorkspaceCurrentlyAccessDenied = (
		qualifiedWorkspaceId: string,
		projectsInPayload?: readonly RuntimeProjectSummary[],
	): boolean => {
		const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
		const peerId = parsed?.persistentKanbanInstanceId ?? null;
		const checkList = (list: readonly RuntimeProjectSummary[]) =>
			list.some(
				(project) =>
					(project.id === qualifiedWorkspaceId ||
						(peerId !== null && project.owningPeerKanbanInstance?.persistentKanbanInstanceId === peerId)) &&
					(project.owningPeerKanbanInstance?.reachabilityStatus === "access_denied" ||
						(project.availability.status === "unavailable" &&
							project.availability.reason === "owning_peer_kanban_instance_access_denied")),
			);
		if (projectsInPayload && checkList(projectsInPayload)) return true;
		return checkList(peerKanbanInstanceRuntimeStateSource?.listPeerProjectSummaries() ?? []);
	};

	const resolveLatestPeerWorkspaceState = (
		qualifiedWorkspaceId: string,
		candidate: RuntimeWorkspaceStateResponse,
	): RuntimeWorkspaceStateResponse => {
		let best = candidate;
		const parsed = parsePeerKanbanInstanceQualifiedWorkspaceId(qualifiedWorkspaceId);
		const currentConfigGeneration = parsed
			? getPeerKanbanInstanceConfigurationGeneration(parsed.persistentKanbanInstanceId)
			: 0;
		const cachedBroadcast = latestBroadcastPeerWorkspaceStateByWorkspaceId.get(qualifiedWorkspaceId);
		if (
			cachedBroadcast &&
			cachedBroadcast.configGeneration === currentConfigGeneration &&
			cachedBroadcast.workspaceState.revision >= best.revision &&
			cachedBroadcast.workspaceState !== best
		) {
			best = cachedBroadcast.workspaceState;
		}
		const synced = peerKanbanInstanceRuntimeStateSource?.getSyncedWorkspaceState?.(qualifiedWorkspaceId) ?? null;
		if (synced && synced.revision >= best.revision && synced !== best) {
			best = synced;
		}
		return best;
	};

	const broadcastPeerWorkspaceStateToWatchingClients = async (
		workspaceId: string,
		workspaceState: RuntimeWorkspaceStateResponse,
		origin: "peer_stream" | "http_poll",
		options?: { expectedPeerConfigGeneration?: number },
	): Promise<void> => {
		const parsedTarget = parsePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
		const currentConfigGeneration = parsedTarget
			? getPeerKanbanInstanceConfigurationGeneration(parsedTarget.persistentKanbanInstanceId)
			: 0;
		if (
			options?.expectedPeerConfigGeneration !== undefined &&
			options.expectedPeerConfigGeneration !== currentConfigGeneration
		) {
			return;
		}
		if (origin === "peer_stream") {
			lastStreamBroadcastPeerWorkspaceRevisionByWorkspaceId.set(workspaceId, workspaceState.revision);
		} else {
			const lastStreamRevision = lastStreamBroadcastPeerWorkspaceRevisionByWorkspaceId.get(workspaceId);
			if (lastStreamRevision !== undefined && workspaceState.revision < lastStreamRevision) {
				return;
			}
		}
		latestBroadcastPeerWorkspaceStateByWorkspaceId.set(workspaceId, {
			workspaceState,
			configGeneration: currentConfigGeneration,
		});
		peerWorkspaceChangeSerialById.set(workspaceId, (peerWorkspaceChangeSerialById.get(workspaceId) ?? 0) + 1);
		await sendBaselineSnapshotToPeerKanbanInstanceWorkspaceClientsAwaitingIt(workspaceId, workspaceState, {
			expectedPeerConfigGeneration: options?.expectedPeerConfigGeneration ?? currentConfigGeneration,
		});
		const serializedPayload = JSON.stringify({
			type: "workspace_state_updated",
			workspaceId,
			workspaceState,
		} satisfies RuntimeStateStreamWorkspaceStateMessage);
		if (lastPolledPeerKanbanInstanceWorkspaceStateFingerprintByWorkspaceId.get(workspaceId) === serializedPayload)
			return;
		lastPolledPeerKanbanInstanceWorkspaceStateFingerprintByWorkspaceId.set(workspaceId, serializedPayload);
		for (const client of runtimeStateClientsByWorkspaceId.get(workspaceId) ?? [])
			sendSerializedRuntimeStateMessage(client, serializedPayload);
	};
	peerKanbanInstanceRuntimeStateSource?.setWorkspaceStateUpdatedListener?.((workspaceId, workspaceState) => {
		void broadcastPeerWorkspaceStateToWatchingClients(workspaceId, workspaceState, "peer_stream").catch(
			() => undefined,
		);
	});
	peerKanbanInstanceRuntimeStateSource?.setTaskSessionSummariesUpdatedListener?.((workspaceId, summaries) => {
		if (summaries.length === 0) return;
		peerWorkspaceChangeSerialById.set(workspaceId, (peerWorkspaceChangeSerialById.get(workspaceId) ?? 0) + 1);
		const clients = runtimeStateClientsByWorkspaceId.get(workspaceId);
		if (!clients || clients.size === 0) return;
		// 增量推送 task_sessions_updated 会改变浏览器当前 sessions，必须失效整板去重指纹，
		// 否则后续快照回到先前整板指纹时会被误判相同而丢弃。
		lastPolledPeerKanbanInstanceWorkspaceStateFingerprintByWorkspaceId.delete(workspaceId);
		const serializedPayload = JSON.stringify({
			type: "task_sessions_updated",
			workspaceId,
			summaries,
		} satisfies RuntimeStateStreamTaskSessionsMessage);
		for (const client of clients) sendSerializedRuntimeStateMessage(client, serializedPayload);
	});
	peerKanbanInstanceRuntimeStateSource?.setTaskResourceUsageSnapshotsUpdatedListener?.((workspaceId, snapshots) => {
		broadcastTaskResourceUsageSnapshotsUpdated(workspaceId, snapshots);
	});
	peerKanbanInstanceRuntimeStateSource?.setQueuedTaskPromptDeliveriesUpdatedListener?.(
		(workspaceId, projectedEntriesByTaskId) => {
			broadcastQueuedTaskPromptDeliveriesUpdated(workspaceId, projectedEntriesByTaskId);
		},
	);
	peerKanbanInstanceRuntimeStateSource?.setPeerUnreadHandoffTasksUpdatedListener?.(
		(peerUnreadHandoffTaskIdsByWorkspaceId) => {
			if (runtimeStateClients.size === 0) return;
			const serializedPayload = JSON.stringify({
				type: "peer_unread_handoff_tasks_updated",
				peerUnreadHandoffTaskIdsByWorkspaceId,
			} satisfies RuntimeStateStreamPeerUnreadHandoffTasksUpdatedMessage);
			for (const client of runtimeStateClients) {
				if (!runtimeStateClientsStillAwaitingInitialSnapshotMessage.has(client)) {
					sendSerializedRuntimeStateMessage(client, serializedPayload);
				}
			}
		},
	);
	const collectWatchedPeerWorkspaceIds = (): Set<string> => {
		const watched = new Set<string>();
		for (const workspaceId of runtimeStateClientsByWorkspaceId.keys()) {
			if (isPeerKanbanInstanceWorkspaceId(workspaceId)) watched.add(workspaceId);
		}
		for (const workspaceId of peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.keys()) {
			if (isPeerKanbanInstanceWorkspaceId(workspaceId)) watched.add(workspaceId);
		}
		for (const workspaceId of peerKanbanInstanceWorkspaceIdBeingEstablishedByClient.values()) {
			if (isPeerKanbanInstanceWorkspaceId(workspaceId)) watched.add(workspaceId);
		}
		return watched;
	};
	const syncWatchedPeerWorkspaceIdsToSource = (): void => {
		peerKanbanInstanceRuntimeStateSource?.setWatchedPeerWorkspaceIds?.(collectWatchedPeerWorkspaceIds());
	};
	const sendBaselineSnapshotToPeerKanbanInstanceWorkspaceClientsAwaitingIt = async (
		workspaceId: string,
		workspaceState: RuntimeWorkspaceStateResponse,
		options?: { expectedPeerConfigGeneration?: number },
	): Promise<void> => {
		const waiting = peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.get(workspaceId);
		if (!waiting || waiting.size === 0) return;
		peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.delete(workspaceId);
		const parsedTarget = parsePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
		const [projectsPayload, notificationLog] = await Promise.all([
			buildProjectsPayloadForStream(undefined, workspaceId),
			buildAggregatedNotificationFeed(),
		]);
		const isConfigStale =
			parsedTarget !== null &&
			options?.expectedPeerConfigGeneration !== undefined &&
			getPeerKanbanInstanceConfigurationGeneration(parsedTarget.persistentKanbanInstanceId) !==
				options.expectedPeerConfigGeneration;
		const isAccessDenied = isPeerWorkspaceCurrentlyAccessDenied(workspaceId, projectsPayload.projects);
		// 防御撤权与配置变更竞态：若组装期间配置已变更或目录已标明访问被拒，绝不能把旧看板发给等待基线的客户端。
		if (isConfigStale || isAccessDenied) {
			for (const client of waiting) {
				if (client.readyState !== WebSocket.OPEN || !runtimeStateClients.has(client)) continue;
				const currentAwaiting = peerKanbanInstanceAwaitingBaselineByClient.get(client);
				if (currentAwaiting && currentAwaiting.workspaceId === workspaceId) {
					registerClientAwaitingPeerBaseline(
						client,
						workspaceId,
						isAccessDenied ? "owning_peer_kanban_instance_access_denied" : currentAwaiting.reason,
						currentAwaiting.allowSyntheticPlaceholder,
					);
				}
			}
			syncWatchedPeerWorkspaceIdsToSource();
			return;
		}
		// 同步对齐组装窗口内到达的更新 revision 或会话摘要，避免客户端在升级后永久停在旧版本。
		const effectiveWorkspaceState = resolveLatestPeerWorkspaceState(workspaceId, workspaceState);
		for (const client of waiting) {
			if (client.readyState !== WebSocket.OPEN || !runtimeStateClients.has(client)) continue;
			if (peerKanbanInstanceAwaitingBaselineByClient.get(client)?.workspaceId === workspaceId) {
				peerKanbanInstanceAwaitingBaselineByClient.delete(client);
			}
			sendRuntimeStateMessage(client, {
				type: "snapshot",
				currentProjectId: projectsPayload.currentProjectId,
				projects: projectsPayload.projects,
				initiatives: projectsPayload.initiatives,
				workspaceState: effectiveWorkspaceState,
				workspaceMetadata: null,
				notificationLog,
				peerUnreadHandoffTaskIdsByWorkspaceId:
					peerKanbanInstanceRuntimeStateSource?.getPeerUnreadHandoffTaskIdsByWorkspaceId?.() ?? {},
			} satisfies RuntimeStateStreamSnapshotMessage);
			const latestSerializedResourceUsageMessage =
				latestSerializedTaskResourceUsageSnapshotsMessageByWorkspaceId.get(workspaceId);
			if (latestSerializedResourceUsageMessage !== undefined) {
				sendSerializedRuntimeStateMessage(client, latestSerializedResourceUsageMessage);
			}
			const latestSerializedQueuedPromptMessage =
				latestSerializedQueuedTaskPromptDeliveriesMessageByWorkspaceId.get(workspaceId);
			if (latestSerializedQueuedPromptMessage !== undefined) {
				sendSerializedRuntimeStateMessage(client, latestSerializedQueuedPromptMessage);
			}
			reconcileRuntimeStateClientWorkspaceBroadcastSubscription(client, workspaceId);
		}
		syncWatchedPeerWorkspaceIdsToSource();
	};
	const pollPeerKanbanInstanceStateOnce = (): void => {
		const source = peerKanbanInstanceRuntimeStateSource;
		if (!source) return;
		peerKanbanInstanceStatePollCount += 1;
		if (peerKanbanInstanceStatePollCount % PEER_KANBAN_INSTANCE_PROJECT_CATALOG_REFRESH_EVERY_NTH_POLL === 1) {
			// 不等：目录变化由 source 的回调广播，各对端各自读完各自生效（已连上状态流的对端内部自动跳过 HTTP）。
			void source.refreshProjectCatalogs().catch(() => false);
		}
		const watchedPeerWorkspaceIds = new Set(
			[...runtimeStateClientsByWorkspaceId.keys()].filter((workspaceId) =>
				isPeerKanbanInstanceWorkspaceId(workspaceId),
			),
		);
		for (const workspaceId of lastPolledPeerKanbanInstanceWorkspaceStateFingerprintByWorkspaceId.keys()) {
			if (!watchedPeerWorkspaceIds.has(workspaceId))
				lastPolledPeerKanbanInstanceWorkspaceStateFingerprintByWorkspaceId.delete(workspaceId);
		}
		for (const workspaceId of lastStreamBroadcastPeerWorkspaceRevisionByWorkspaceId.keys()) {
			if (!watchedPeerWorkspaceIds.has(workspaceId))
				lastStreamBroadcastPeerWorkspaceRevisionByWorkspaceId.delete(workspaceId);
		}
		for (const workspaceId of latestBroadcastPeerWorkspaceStateByWorkspaceId.keys()) {
			if (!watchedPeerWorkspaceIds.has(workspaceId)) {
				latestBroadcastPeerWorkspaceStateByWorkspaceId.delete(workspaceId);
			}
		}
		const allCandidateWorkspaceIds = new Set([
			...watchedPeerWorkspaceIds,
			...peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.keys(),
		]);
		for (const workspaceId of allCandidateWorkspaceIds) {
			// 已由对端状态流实时同步且没有等待首帧基线的客户端：跳过本轮 HTTP 轮询。
			const hasClientsAwaitingBaseline =
				(peerKanbanInstanceWorkspaceClientsAwaitingBaselineByWorkspaceId.get(workspaceId)?.size ?? 0) > 0;
			if (!hasClientsAwaitingBaseline && source.isWorkspaceSyncedByPeerStateStream?.(workspaceId)) {
				continue;
			}
			// 按项目单飞：上一次读取还没回来就跳过这一轮，慢结果也就不会覆盖更新的结果。
			if (peerKanbanInstanceWorkspaceIdsWithStateReadInFlight.has(workspaceId)) continue;
			peerKanbanInstanceWorkspaceIdsWithStateReadInFlight.add(workspaceId);
			void (async () => {
				let workspaceState: RuntimeWorkspaceStateResponse;
				try {
					workspaceState = await source.readWorkspaceState(workspaceId);
				} catch {
					return;
				}
				await broadcastPeerWorkspaceStateToWatchingClients(workspaceId, workspaceState, "http_poll");
			})()
				.catch(() => undefined)
				.finally(() => peerKanbanInstanceWorkspaceIdsWithStateReadInFlight.delete(workspaceId));
		}
	};
	const ensurePeerKanbanInstanceStatePollingMatchesConnectedClients = (): void => {
		if (!peerKanbanInstanceRuntimeStateSource) return;
		const hasActiveBrowserDemand =
			runtimeStateClients.size > 0 || peerKanbanInstanceWorkspaceIdBeingEstablishedByClient.size > 0;
		if (hasActiveBrowserDemand) {
			if (peerKanbanInstanceStreamIdleDeactivationTimer) {
				clearTimeout(peerKanbanInstanceStreamIdleDeactivationTimer);
				peerKanbanInstanceStreamIdleDeactivationTimer = null;
			}
			peerKanbanInstanceRuntimeStateSource.setActiveStreamConsumption?.(true);
		} else {
			if (peerKanbanInstanceStatePollTimer) clearInterval(peerKanbanInstanceStatePollTimer);
			peerKanbanInstanceStatePollTimer = null;
			if (!peerKanbanInstanceStreamIdleDeactivationTimer) {
				peerKanbanInstanceStreamIdleDeactivationTimer = setTimeout(() => {
					peerKanbanInstanceStreamIdleDeactivationTimer = null;
					if (runtimeStateClients.size === 0 && peerKanbanInstanceWorkspaceIdBeingEstablishedByClient.size === 0) {
						peerKanbanInstanceRuntimeStateSource.setActiveStreamConsumption?.(false);
					}
				}, peerStateStreamIdleDeactivationGraceMs);
				peerKanbanInstanceStreamIdleDeactivationTimer.unref();
			}
			return;
		}
		if (runtimeStateClients.size === 0) {
			return;
		}
		if (peerKanbanInstanceStatePollTimer) return;
		peerKanbanInstanceStatePollTimer = setInterval(() => {
			if (runtimeStateClients.size === 0) {
				ensurePeerKanbanInstanceStatePollingMatchesConnectedClients();
				return;
			}
			pollPeerKanbanInstanceStateOnce();
		}, PEER_KANBAN_INSTANCE_WORKSPACE_STATE_POLL_INTERVAL_MS);
		peerKanbanInstanceStatePollTimer.unref();
		// 第一个连接到来时立刻读一次目录，不让其他实例的项目晚一个轮询周期才出现在项目列表里。
		pollPeerKanbanInstanceStateOnce();
	};

	const reconcileRuntimeStateClientWorkspaceBroadcastSubscription = (
		client: WebSocket,
		workspaceId: string | null,
	) => {
		const previousWorkspaceId = runtimeStateWorkspaceIdByClient.get(client);
		if (previousWorkspaceId && previousWorkspaceId !== workspaceId) {
			const previousWorkspaceClients = runtimeStateClientsByWorkspaceId.get(previousWorkspaceId);
			previousWorkspaceClients?.delete(client);
			if (previousWorkspaceClients?.size === 0) runtimeStateClientsByWorkspaceId.delete(previousWorkspaceId);
		}
		if (workspaceId === null) {
			runtimeStateWorkspaceIdByClient.delete(client);
			syncWatchedPeerWorkspaceIdsToSource();
			return;
		}
		const workspaceClients = runtimeStateClientsByWorkspaceId.get(workspaceId) ?? new Set<WebSocket>();
		workspaceClients.add(client);
		runtimeStateClientsByWorkspaceId.set(workspaceId, workspaceClients);
		runtimeStateWorkspaceIdByClient.set(client, workspaceId);
		syncWatchedPeerWorkspaceIdsToSource();
	};
	const recoveryReadsInFlightByClient = new Set<WebSocket>();
	runtimeStateWebSocketServer.on("connection", async (client: WebSocket, context: unknown) => {
		let initialSnapshotEstablishmentInFlight = false;
		client.on("error", () => client.terminate());
		client.on("close", () => {
			taskVisualizationArtifactService?.forgetBrowserClient(client);
			cleanupRuntimeStateClient(client);
			versionedStateByClient.delete(client);
			diagnosticsSubscribers.delete(client);
			recoveryReadsInFlightByClient.delete(client);
		});
		// 浏览器 → 服务端只有一种消息：改 git 元数据探测范围。解析不了的一律忽略（不断连）。
		client.on("message", (rawMessage, isBinary) => {
			recordNetworkMessage("state.request", rawMessage, true);
			if (isBinary) {
				return;
			}
			let parsedMessage: unknown;
			try {
				parsedMessage = JSON.parse(String(rawMessage));
			} catch {
				return;
			}
			const clientMessage = runtimeStateStreamClientMessageSchema.safeParse(parsedMessage);
			if (!clientMessage.success) {
				return;
			}
			if (clientMessage.data.type === "declare_pty_host_diagnostics_subscription") {
				if (clientMessage.data.subscribed) diagnosticsSubscribers.add(client);
				else diagnosticsSubscribers.delete(client);
				return;
			}
			if (clientMessage.data.type === "recheck_peer_project_availability") {
				const awaitingBaseline = peerKanbanInstanceAwaitingBaselineByClient.get(client) ?? null;
				const targetWorkspaceId =
					clientMessage.data.workspaceId ??
					runtimeStateWorkspaceIdByClient.get(client) ??
					awaitingBaseline?.workspaceId ??
					null;
				void peerKanbanInstanceRuntimeStateSource
					?.forceRecheckPeer?.(isPeerKanbanInstanceWorkspaceId(targetWorkspaceId) ? targetWorkspaceId : null)
					.then(() => {
						if (runtimeStateClients.size > 0) pollPeerKanbanInstanceStateOnce();
					})
					.catch(() => false);
				return;
			}
			if (
				clientMessage.data.type === "request_state_snapshot_v2" ||
				clientMessage.data.type === "confirm_state_version_v2"
			) {
				const versioned = versionedStateByClient.get(client);
				if (!versioned || recoveryReadsInFlightByClient.has(client)) return;
				if (!versioned.snapshot) {
					void establishRuntimeStateClientInitialSnapshot();
					return;
				}
				const request = clientMessage.data;
				const awaitingBaseline = peerKanbanInstanceAwaitingBaselineByClient.get(client) ?? null;
				const workspaceId =
					runtimeStateWorkspaceIdByClient.get(client) ??
					awaitingBaseline?.workspaceId ??
					versioned.snapshot.currentProjectId ??
					null;
				const observedProjectsSequence = highestStartSequenceNumberOfCompletedProjectsBroadcast;
				const forceSnapshot =
					request.type === "request_state_snapshot_v2" ||
					request.runtimeGenerationId !== runtimeGenerationId ||
					request.sequenceNumber !== versioned.sequenceNumber;
				recoveryReadsInFlightByClient.add(client);
				void (async () => {
					// 若客户端仍在等待远端基线且状态流已缓存到最新看板，直接走基线补发。
					if (awaitingBaseline && versioned.snapshot?.workspaceState === null) {
						const syncedPeerState =
							peerKanbanInstanceRuntimeStateSource?.getSyncedWorkspaceState?.(awaitingBaseline.workspaceId) ??
							null;
						if (syncedPeerState) {
							await sendBaselineSnapshotToPeerKanbanInstanceWorkspaceClientsAwaitingIt(
								awaitingBaseline.workspaceId,
								syncedPeerState,
							);
							if (versioned.snapshot?.workspaceState !== null) return;
						}
					}
					const projects = await buildProjectsPayloadForStream(undefined, workspaceId);
					if (!versionedStateByClient.has(client)) return;
					// 若客户端曾使用临时占位远端项目，而权威目录现已确认该项目不存在，重新解析有效回退基线，
					// 避免向浏览器发送「currentProjectId 不在 projects 且 workspaceState 为 null」的非法快照。
					if (
						versioned.snapshot?.workspaceState === null &&
						isPeerKanbanInstanceWorkspaceId(workspaceId) &&
						!projects.projects.some((project) => project.id === workspaceId) &&
						!(peerKanbanInstanceRuntimeStateSource?.isPeerProjectDirectoryPending?.(workspaceId) ?? false)
					) {
						clearClientAwaitingPeerBaseline(client);
						const fallbackWorkspace = await deps.workspaceRegistry.resolveWorkspaceForStream(null);
						if (!versionedStateByClient.has(client)) return;
						const [fallbackProjects, fallbackWorkspaceState, fallbackNotificationLog] = await Promise.all([
							buildProjectsPayloadForStream(undefined, fallbackWorkspace.projectId),
							fallbackWorkspace.status === "available"
								? buildWorkspacePayloadForStream(
										undefined,
										fallbackWorkspace.projectId,
										fallbackWorkspace.workspacePath,
									)
								: Promise.resolve(null),
							buildAggregatedNotificationFeed(),
						]);
						if (!versionedStateByClient.has(client)) return;
						sendRuntimeStateMessage(client, {
							type: "snapshot",
							currentProjectId: fallbackProjects.currentProjectId,
							projects: fallbackProjects.projects,
							initiatives: fallbackProjects.initiatives,
							workspaceState: fallbackWorkspaceState,
							workspaceMetadata: null,
							notificationLog: fallbackNotificationLog,
							peerUnreadHandoffTaskIdsByWorkspaceId:
								peerKanbanInstanceRuntimeStateSource?.getPeerUnreadHandoffTaskIdsByWorkspaceId?.() ?? {},
						} satisfies RuntimeStateStreamSnapshotMessage);
						reconcileRuntimeStateClientWorkspaceBroadcastSubscription(
							client,
							fallbackWorkspace.status === "available" ? fallbackWorkspace.projectId : null,
						);
						return;
					}
					sendRuntimeStateMessage(
						client,
						highestStartSequenceNumberOfCompletedProjectsBroadcast !== observedProjectsSequence &&
							lastCompletedProjectsMessage
							? lastCompletedProjectsMessage
							: { type: "projects_updated", ...projects },
					);
					if (workspaceId && versioned.snapshot?.workspaceState) {
						let state: RuntimeWorkspaceStateResponse | null;
						try {
							state = await buildWorkspacePayloadForStream(
								undefined,
								workspaceId,
								versioned.snapshot.workspaceState.repoPath,
							);
						} catch (error) {
							// 所属实例此刻读不到：保留浏览器上已有的看板，离线由项目目录的可达性标出，不弹一条裸错误。
							if (
								!isPeerKanbanInstanceWorkspaceId(workspaceId) ||
								!(error instanceof PeerKanbanInstanceWorkspaceStateUnavailableError)
							)
								throw error;
							state = null;
						}
						if (!versionedStateByClient.has(client)) return;
						if (state)
							sendRuntimeStateMessage(client, {
								type: "workspace_state_updated",
								workspaceId,
								workspaceState: state,
							});
					}
					if (!versioned.snapshot) return;
					if (forceSnapshot) sendRuntimeStateMessage(client, versioned.snapshot);
					else
						sendRuntimeStateMessage(client, {
							type: "state_version_v2",
							runtimeGenerationId,
							workspaceId: versioned.snapshot.currentProjectId,
							sequenceNumber: versioned.sequenceNumber,
						});
				})()
					.catch((error: unknown) =>
						sendRuntimeStateMessage(client, {
							type: "error",
							message: error instanceof Error ? error.message : String(error),
						}),
					)
					.finally(() => recoveryReadsInFlightByClient.delete(client));
				return;
			}
			if (clientMessage.data.type !== "declare_workspace_metadata_probe_scope") {
				const workspaceId = runtimeStateWorkspaceIdByClient.get(client);
				if (!workspaceId || !taskVisualizationArtifactService) return;
				const handling =
					clientMessage.data.type === "declare_task_visualization_browser_context"
						? taskVisualizationArtifactService.observeBrowserContext(
								client,
								workspaceId,
								clientMessage.data,
								(message) => sendSerializedRuntimeStateMessage(client, JSON.stringify(message)),
							)
						: taskVisualizationArtifactService.acknowledgePreview(client, workspaceId, clientMessage.data);
				void handling.catch((error: unknown) =>
					taskVisualizationArtifactService?.reportBrowserRoutingFailure(error),
				);
				return;
			}
			const { workspaceMetadataProbeScope } = clientMessage.data;
			latestWorkspaceMetadataProbeScopeDeclaredByClient.set(client, workspaceMetadataProbeScope);
			// 还在握手（没注册进按 workspace 的广播名单）：先记下，注册后再补探，否则补探的推送到不了这个连接。
			const subscription = runtimeStateWorkspaceIdByClient.has(client)
				? workspaceMetadataSubscriptionByClient.get(client)
				: undefined;
			if (subscription) {
				workspaceMetadataMonitor.updateSubscriberProbeScope({
					workspaceId: subscription.workspaceId,
					subscriberId: subscription.subscriberId,
					probeScope: workspaceMetadataProbeScope,
				});
				const snapshot = versionedStateByClient.get(client)?.snapshot;
				if (snapshot?.workspaceState)
					sendRuntimeStateMessage(client, {
						type: "workspace_metadata_updated",
						workspaceId: subscription.workspaceId,
						workspaceMetadata: workspaceMetadataMonitor.readCachedWorkspaceMetadataSnapshot({
							workspaceId: subscription.workspaceId,
							board: snapshot.workspaceState.board,
							probeScope: workspaceMetadataProbeScope,
						}),
					});
			}
		});
		async function establishRuntimeStateClientInitialSnapshot(): Promise<void> {
			if (initialSnapshotEstablishmentInFlight) return;
			initialSnapshotEstablishmentInFlight = true;
			try {
				const requestedWorkspaceId =
					typeof context === "object" &&
					context !== null &&
					"requestedWorkspaceId" in context &&
					typeof (context as { requestedWorkspaceId?: unknown }).requestedWorkspaceId === "string"
						? (context as { requestedWorkspaceId: string }).requestedWorkspaceId || null
						: null;
				const initialWorkspaceMetadataProbeScope =
					typeof context === "object" && context !== null && "initialWorkspaceMetadataProbeScope" in context
						? ((
								context as {
									initialWorkspaceMetadataProbeScope?: RuntimeWorkspaceMetadataProbeScopeDeclaredByStreamClient | null;
								}
							).initialWorkspaceMetadataProbeScope ?? null)
						: null;
				const forceRecheckPeerAvailability =
					typeof context === "object" &&
					context !== null &&
					"forceRecheckPeerAvailability" in context &&
					(context as { forceRecheckPeerAvailability?: unknown }).forceRecheckPeerAvailability === true;
				if (initialWorkspaceMetadataProbeScope && !latestWorkspaceMetadataProbeScopeDeclaredByClient.has(client)) {
					latestWorkspaceMetadataProbeScopeDeclaredByClient.set(client, initialWorkspaceMetadataProbeScope);
				}
				// 远端项目不经本机登记簿解析：登记簿不认识它的 ID，会悄悄回落成另一个本机项目并把它设为当前项目。
				// 这里先读一次所属实例的看板：读得到就是可用，读不到或超过首帧有界等待上限则先按不可用发一致首帧，
				// 并保留后台读取——返回后立即推送基线快照自动升级。
				let peerWorkspaceStateReadForInitialSnapshot: RuntimeStateStreamSnapshotMessage["workspaceState"] = null;
				let boundedWaitTimedOut = false;
				let backgroundResolvedStateAfterBoundedWait: RuntimeWorkspaceStateResponse | null = null;
				let boundedWaitDeliveredBaselineDirectly = false;
				let initialPeerConfigGenerationAtReadStart: number | null = null;
				let isInitialPeerReadStillAuthorizedForSnapshot: (() => boolean) | null = null;
				let workspace: ResolvedWorkspaceStreamTarget;
				if (isPeerKanbanInstanceWorkspaceId(requestedWorkspaceId)) {
					const parsedPeerTarget = parsePeerKanbanInstanceQualifiedWorkspaceId(requestedWorkspaceId);
					const peerConfigGenerationAtInitialReadStart = parsedPeerTarget
						? getPeerKanbanInstanceConfigurationGeneration(parsedPeerTarget.persistentKanbanInstanceId)
						: null;
					initialPeerConfigGenerationAtReadStart = peerConfigGenerationAtInitialReadStart;
					const isInitialPeerReadStillAuthorized = (): boolean => {
						if (!parsedPeerTarget || peerConfigGenerationAtInitialReadStart === null) return true;
						const peerId = parsedPeerTarget.persistentKanbanInstanceId;
						if (getPeerKanbanInstanceConfigurationGeneration(peerId) !== peerConfigGenerationAtInitialReadStart) {
							return false;
						}
						return !isPeerWorkspaceCurrentlyAccessDenied(requestedWorkspaceId);
					};
					isInitialPeerReadStillAuthorizedForSnapshot = isInitialPeerReadStillAuthorized;
					peerKanbanInstanceWorkspaceIdBeingEstablishedByClient.set(client, requestedWorkspaceId);
					ensurePeerKanbanInstanceStatePollingMatchesConnectedClients();
					syncWatchedPeerWorkspaceIdsToSource();
					// 单一首帧总预算：从连接进入起算，统一覆盖 forceRecheckPeer、冷启动目录刷新与看板读取整条前置链路，
					// 防止慢目录/多备用端点探测把首帧阻塞超过浏览器 20 秒恢复窗口。
					const initialReadDeadlineEpochMs = Date.now() + initialPeerWorkspaceSnapshotWaitMs;
					let boundedWaitTimer: ReturnType<typeof setTimeout> | null = null;
					try {
						const peerInitialReadPromise = (async (): Promise<RuntimeWorkspaceStateResponse> => {
							if (forceRecheckPeerAvailability) {
								await peerKanbanInstanceRuntimeStateSource
									?.forceRecheckPeer?.(requestedWorkspaceId)
									.catch(() => false);
							}
							const catalogRefresh = peerKanbanInstanceRuntimeStateSource
								?.refreshProjectCatalogs(
									parsedPeerTarget
										? { onlyPersistentKanbanInstanceId: parsedPeerTarget.persistentKanbanInstanceId }
										: undefined,
								)
								.catch(() => false);
							// 目录里还没有这个项目（runtime 刚起、第一轮目录还没读完）时才等目录：首帧的项目列表要包含它。
							// 仅等待目标对端目录，避免其他无关离线对端阻塞 10 秒。
							if (
								!peerKanbanInstanceRuntimeStateSource
									?.listPeerProjectSummaries()
									.some((project) => project.id === requestedWorkspaceId)
							) {
								await catalogRefresh;
							}
							const source = requirePeerKanbanInstanceRuntimeStateSource();
							const remainingWaitMs = Math.max(100, initialReadDeadlineEpochMs - Date.now());
							const streamWaitTimeoutMs = Math.min(8_000, Math.max(100, Math.floor(remainingWaitMs * 0.8)));
							return source.readWorkspaceStatePreferringPeerStateStream
								? await source.readWorkspaceStatePreferringPeerStateStream(requestedWorkspaceId, {
										streamWaitTimeoutMs,
									})
								: await source.readWorkspaceState(requestedWorkspaceId);
						})();
						const raceResult = await Promise.race<
							{ kind: "resolved"; state: RuntimeWorkspaceStateResponse } | { kind: "timed_out" }
						>([
							peerInitialReadPromise.then((state) => ({ kind: "resolved" as const, state })),
							new Promise<{ kind: "timed_out" }>((resolve) => {
								boundedWaitTimer = setTimeout(
									() => resolve({ kind: "timed_out" }),
									initialPeerWorkspaceSnapshotWaitMs,
								);
								boundedWaitTimer.unref();
							}),
						]);
						if (boundedWaitTimer) {
							clearTimeout(boundedWaitTimer);
							boundedWaitTimer = null;
						}
						if (raceResult.kind === "resolved") {
							peerWorkspaceStateReadForInitialSnapshot = raceResult.state;
							workspace = {
								status: "available",
								projectId: requestedWorkspaceId,
								workspacePath: raceResult.state.repoPath,
							};
						} else {
							boundedWaitTimedOut = true;
							workspace = {
								status: "unavailable",
								projectId: requestedWorkspaceId,
								workspacePath: "",
								reason: "owning_peer_kanban_instance_unreachable",
							};
							void peerInitialReadPromise
								.then((lateState) => {
									// 仅当读取发起时的对端配置代次未变且未被撤权时，才允许向等待客户端推送迟到的看板。
									if (!isInitialPeerReadStillAuthorized()) {
										return undefined;
									}
									backgroundResolvedStateAfterBoundedWait = lateState;
									if (!boundedWaitDeliveredBaselineDirectly) {
										return broadcastPeerWorkspaceStateToWatchingClients(
											requestedWorkspaceId,
											lateState,
											"http_poll",
											peerConfigGenerationAtInitialReadStart !== null
												? { expectedPeerConfigGeneration: peerConfigGenerationAtInitialReadStart }
												: undefined,
										);
									}
									return undefined;
								})
								.catch(() => undefined);
						}
					} catch (error) {
						if (boundedWaitTimer) {
							clearTimeout(boundedWaitTimer);
							boundedWaitTimer = null;
						}
						workspace = {
							status: "unavailable",
							projectId: requestedWorkspaceId,
							workspacePath: "",
							reason:
								error instanceof PeerKanbanInstanceWorkspaceStateUnavailableError
									? error.unavailableReason
									: "owning_peer_kanban_instance_reported_error",
						};
					}
				} else {
					workspace = await deps.workspaceRegistry.resolveWorkspaceForStream(requestedWorkspaceId);
				}
				if (client.readyState !== WebSocket.OPEN) {
					cleanupRuntimeStateClient(client);
					return;
				}

				// 首帧不等 git：先用缓存或空元数据发送 snapshot，再注册广播，最后登记监视器并启动探测。
				// 新连接尚未进入 workspace 广播名单时，既有连接的后台探测不会抢在它的 snapshot 前送增量。
				runtimeStateClients.add(client);
				ensurePeerKanbanInstanceStatePollingMatchesConnectedClients();
				// 不变式：snapshot 永远是该连接收到的第一条带 currentProjectId 的状态。组 snapshot 要几百毫秒（负载高时上秒），
				// 期间别的项目有 agent 在跑就会每 150ms 广播一次 projects_updated；它若先到，浏览器会把 currentProjectId 换成
				// 本连接的项目、board 却还是上一个项目的，切项目途中点任务就会在旧 board 里找卡、误报任务不在看板。
				// 故首帧前 projects_updated 跳过本连接，首帧发出后补发（releaseRuntimeStateClientFromAwaitingInitialSnapshot）。
				// 其余全局广播（通知 / MCP auth / Cline 会话上下文）不改 currentProjectId，照常即时送达。
				runtimeStateClientsStillAwaitingInitialSnapshotMessage.add(client);
				let monitorWorkspaceId: string | null = null;
				const operation = broadcastCostRecorder?.beginOperation("initial_snapshot");
				let snapshotOutcome: Parameters<RuntimeStateBroadcastCostOperation["finish"]>[0] = "failed";

				try {
					let projectsPayload: {
						currentProjectId: string | null;
						projects: RuntimeStateStreamProjectsMessage["projects"];
						initiatives?: RuntimeStateStreamProjectsMessage["initiatives"];
					};
					let workspaceChangeSerialAtSnapshotStart = workspaceChangeSerialById.get(workspace.projectId ?? "") ?? 0;
					let workspaceState: RuntimeStateStreamSnapshotMessage["workspaceState"];
					let workspaceMetadata: RuntimeStateStreamSnapshotMessage["workspaceMetadata"] = null;
					let synthesizePlaceholderForPendingPeerDirectory = false;
					if (workspace.status === "available") {
						monitorWorkspaceId = workspace.projectId;
						[projectsPayload, workspaceState] = await Promise.all([
							buildProjectsPayloadForStream(operation, workspace.projectId),
							peerWorkspaceStateReadForInitialSnapshot ??
								buildWorkspacePayloadForStream(operation, workspace.projectId, workspace.workspacePath),
						]);
					} else {
						projectsPayload = await buildProjectsPayloadForStream(operation, workspace.projectId);
						workspaceState = null;
						workspaceMetadata = null;
						if (workspace.status === "unavailable" && isPeerKanbanInstanceWorkspaceId(workspace.projectId)) {
							const projectInCatalog = projectsPayload.projects.some(
								(project) => project.id === workspace.projectId,
							);
							const isPeerDirectoryPending =
								boundedWaitTimedOut ||
								(peerKanbanInstanceRuntimeStateSource?.isPeerProjectDirectoryPending?.(workspace.projectId) ??
									false);
							if (!projectInCatalog && !isPeerDirectoryPending) {
								// 请求的远端项目在权威目录中确认不存在（或对端已取消配对）：回退到本机项目解析，
								// 避免发出 currentProjectId 不在 projects 且 workspaceState 为 null 的不可接收快照。
								workspace = await deps.workspaceRegistry.resolveWorkspaceForStream(null);
								workspaceChangeSerialAtSnapshotStart =
									workspaceChangeSerialById.get(workspace.projectId ?? "") ?? 0;
								if (workspace.status === "available") {
									monitorWorkspaceId = workspace.projectId;
									[projectsPayload, workspaceState] = await Promise.all([
										buildProjectsPayloadForStream(operation, workspace.projectId),
										buildWorkspacePayloadForStream(operation, workspace.projectId, workspace.workspacePath),
									]);
								} else {
									projectsPayload = await buildProjectsPayloadForStream(operation, workspace.projectId);
								}
							} else {
								synthesizePlaceholderForPendingPeerDirectory = !projectInCatalog && isPeerDirectoryPending;
								projectsPayload = {
									...projectsPayload,
									projects: reconcilePeerProjectsForClientAwaitingBaseline(
										projectsPayload.projects,
										{
											workspaceId: workspace.projectId,
											reason: workspace.reason,
										},
										{ synthesizeIfMissing: synthesizePlaceholderForPendingPeerDirectory },
									),
								};
							}
						}
					}
					// 聚合全部 workspace 的通知 feed，随首帧快照下发（铃铛跨 repo）。独立于当前连接的 workspace scope。
					const notificationLog = operation
						? await operation.measureAsynchronousStage("notification_feed_build", buildAggregatedNotificationFeed)
						: await buildAggregatedNotificationFeed();
					if (client.readyState !== WebSocket.OPEN) {
						snapshotOutcome = "client_closed";
						cleanupRuntimeStateClient(client);
						return;
					}
					// 通知读取也可能让出事件循环：发首帧前最后一次同步核验授权与配置代次，
					// 若组装期间发生撤权或端点切换，立刻降级为 unavailable 空板首帧，绝不泄漏旧看板。
					const peerChangeSerialAtSnapshotCompose = isPeerKanbanInstanceWorkspaceId(workspace.projectId)
						? (peerWorkspaceChangeSerialById.get(workspace.projectId) ?? 0)
						: 0;
					if (
						workspace.status === "available" &&
						workspaceState &&
						isPeerKanbanInstanceWorkspaceId(workspace.projectId)
					) {
						const accessDeniedDuringCompose = isPeerWorkspaceCurrentlyAccessDenied(
							workspace.projectId,
							projectsPayload.projects,
						);
						const configChangedDuringCompose =
							isInitialPeerReadStillAuthorizedForSnapshot !== null &&
							!isInitialPeerReadStillAuthorizedForSnapshot();
						if (accessDeniedDuringCompose || configChangedDuringCompose) {
							const downgradeReason: RuntimeProjectUnavailableReason = accessDeniedDuringCompose
								? "owning_peer_kanban_instance_access_denied"
								: "owning_peer_kanban_instance_unreachable";
							workspace = {
								status: "unavailable",
								projectId: workspace.projectId,
								workspacePath: "",
								reason: downgradeReason,
							};
							workspaceState = null;
							monitorWorkspaceId = null;
							synthesizePlaceholderForPendingPeerDirectory = !projectsPayload.projects.some(
								(project) => project.id === workspace.projectId,
							);
							projectsPayload = {
								...projectsPayload,
								projects: reconcilePeerProjectsForClientAwaitingBaseline(
									projectsPayload.projects,
									{
										workspaceId: workspace.projectId,
										reason: downgradeReason,
									},
									{ synthesizeIfMissing: synthesizePlaceholderForPendingPeerDirectory },
								),
							};
						} else {
							workspaceState = resolveLatestPeerWorkspaceState(workspace.projectId, workspaceState);
						}
					}
					// 通知读取也可能让出事件循环：直到发帧前才读缓存，避免漏掉这段等待期间的 git 更新。
					// 远端项目的 git 元数据在所属机器上，本机监视器没有也不该去探（它会在本机路径上跑 git）。
					if (
						workspace.status === "available" &&
						workspaceState &&
						!isPeerKanbanInstanceWorkspaceId(workspace.projectId)
					) {
						workspaceMetadata = workspaceMetadataMonitor.readCachedWorkspaceMetadataSnapshot({
							workspaceId: workspace.projectId,
							board: workspaceState.board,
							probeScope:
								latestWorkspaceMetadataProbeScopeDeclaredByClient.get(client) ??
								ALL_TRACKED_TASK_WORKTREES_OF_WORKSPACE_METADATA_PROBE_SCOPE,
						});
					}
					const snapshotMessage = {
						type: "snapshot",
						currentProjectId: projectsPayload.currentProjectId,
						projects: projectsPayload.projects,
						initiatives: projectsPayload.initiatives,
						workspaceState,
						workspaceMetadata,
						notificationLog,
						peerUnreadHandoffTaskIdsByWorkspaceId:
							peerKanbanInstanceRuntimeStateSource?.getPeerUnreadHandoffTaskIdsByWorkspaceId?.() ?? {},
					} satisfies RuntimeStateStreamSnapshotMessage;
					const serializedSnapshot = operation
						? operation.serializePayload(snapshotMessage)
						: JSON.stringify(snapshotMessage);
					maximumBufferedBytesByClient.set(
						client,
						Math.max(4 * 1024 * 1024, Buffer.byteLength(serializedSnapshot) * 2),
					);
					const sendSnapshot = () => {
						const sendOutcome = sendSerializedRuntimeStateMessage(client, serializedSnapshot);
						operation?.recordWebSocketSendOutcome(sendOutcome);
					};
					if (operation) operation.measureSynchronousStage("websocket_send_loop", sendSnapshot);
					else sendSnapshot();
					snapshotOutcome = "completed";
					operation?.finish(snapshotOutcome);
					const awaitingPeerBaselineForInitialSnapshot =
						!monitorWorkspaceId &&
						workspace.status === "unavailable" &&
						isPeerKanbanInstanceWorkspaceId(workspace.projectId)
							? { workspaceId: workspace.projectId, reason: workspace.reason }
							: null;
					if (awaitingPeerBaselineForInitialSnapshot) {
						// 必须在 releaseRuntimeStateClientFromAwaitingInitialSnapshot 之前登记，
						// 确保紧随其后的 projects_updated 补发维持该远端项目的 unavailable 一致性。
						registerClientAwaitingPeerBaseline(
							client,
							awaitingPeerBaselineForInitialSnapshot.workspaceId,
							awaitingPeerBaselineForInitialSnapshot.reason,
							synthesizePlaceholderForPendingPeerDirectory,
						);
					}
					releaseRuntimeStateClientFromAwaitingInitialSnapshot(client, workspace.projectId);
					if (latestSerializedSystemLoadAndRuntimeStatusMessage !== null)
						sendSerializedRuntimeStateMessage(client, latestSerializedSystemLoadAndRuntimeStatusMessage);
					if (latestSerializedSubscriptionQuotaForecastMessage !== null)
						sendSerializedRuntimeStateMessage(client, latestSerializedSubscriptionQuotaForecastMessage);
					if (latestSerializedClaudeAccountUsageMonitorMessage !== null)
						sendSerializedRuntimeStateMessage(client, latestSerializedClaudeAccountUsageMonitorMessage);

					if (client.readyState !== WebSocket.OPEN) {
						cleanupRuntimeStateClient(client);
						return;
					}
					reconcileRuntimeStateClientWorkspaceBroadcastSubscription(client, monitorWorkspaceId);
					if (awaitingPeerBaselineForInitialSnapshot) {
						syncWatchedPeerWorkspaceIdsToSource();
						ensurePeerKanbanInstanceStatePollingMatchesConnectedClients();
						if (boundedWaitTimedOut && backgroundResolvedStateAfterBoundedWait !== null) {
							boundedWaitDeliveredBaselineDirectly = true;
							void broadcastPeerWorkspaceStateToWatchingClients(
								awaitingPeerBaselineForInitialSnapshot.workspaceId,
								backgroundResolvedStateAfterBoundedWait,
								"http_poll",
								initialPeerConfigGenerationAtReadStart !== null
									? { expectedPeerConfigGeneration: initialPeerConfigGenerationAtReadStart }
									: undefined,
							).catch(() => undefined);
						}
					}
					if (monitorWorkspaceId) {
						if (isPeerKanbanInstanceWorkspaceId(monitorWorkspaceId)) {
							ensurePeerKanbanInstanceStatePollingMatchesConnectedClients();
							if (
								(peerWorkspaceChangeSerialById.get(monitorWorkspaceId) ?? 0) !==
								peerChangeSerialAtSnapshotCompose
							) {
								const fresherPeerState =
									peerKanbanInstanceRuntimeStateSource?.getSyncedWorkspaceState?.(monitorWorkspaceId) ?? null;
								if (fresherPeerState) {
									sendRuntimeStateMessage(client, {
										type: "workspace_state_updated",
										workspaceId: monitorWorkspaceId,
										workspaceState: fresherPeerState,
									} satisfies RuntimeStateStreamWorkspaceStateMessage);
								}
							}
						} else if (workspace.status === "available" && workspaceState) {
							workspaceMetadataSubscriberSequenceNumber += 1;
							const subscriberId = `runtime-state-stream-client-${workspaceMetadataSubscriberSequenceNumber}`;
							workspaceMetadataSubscriptionByClient.set(client, {
								workspaceId: monitorWorkspaceId,
								subscriberId,
							});
							// 登记前再读最新范围：握手途中改变的焦点也能进入首轮，不必先探旧范围。
							void workspaceMetadataMonitor
								.connectWorkspace({
									workspaceId: monitorWorkspaceId,
									workspacePath: workspace.workspacePath,
									board: workspaceState.board,
									subscriberId,
									probeScope:
										latestWorkspaceMetadataProbeScopeDeclaredByClient.get(client) ??
										ALL_TRACKED_TASK_WORKTREES_OF_WORKSPACE_METADATA_PROBE_SCOPE,
								})
								.catch((error: unknown) => {
									// 监视器已摘掉失败订阅；只处理仍属于本连接的订阅，不留下未捕获 rejection。
									if (workspaceMetadataSubscriptionByClient.get(client)?.subscriberId !== subscriberId) return;
									disconnectWorkspaceMetadataSubscriptionOfClient(client);
									sendRuntimeStateMessage(client, {
										type: "error",
										message: error instanceof Error ? error.message : String(error),
									} satisfies RuntimeStateStreamErrorMessage);
								});
						}
						if (
							(workspaceChangeSerialById.get(monitorWorkspaceId) ?? 0) !==
								workspaceChangeSerialAtSnapshotStart &&
							workspace.status === "available"
						) {
							const freshWorkspaceState = await buildWorkspacePayloadForStream(
								undefined,
								monitorWorkspaceId,
								workspace.workspacePath,
							);
							sendRuntimeStateMessage(client, {
								type: "workspace_state_updated",
								workspaceId: monitorWorkspaceId,
								workspaceState: freshWorkspaceState,
							});
						}
						const conversationSummaries = [
							...(terminalManagersByWorkspaceId.get(monitorWorkspaceId)?.listSummaries() ?? []),
							...collectTrackedConversationSummaries(monitorWorkspaceId),
						];
						if (conversationSummaries.length > 0) {
							sendRuntimeStateMessage(client, {
								type: "task_sessions_updated",
								workspaceId: monitorWorkspaceId,
								summaries: conversationSummaries.map(projectTaskSessionSummaryForBrowser),
							} satisfies RuntimeStateStreamTaskSessionsMessage);
						}
						const latestSerializedTaskResourceUsageSnapshotsMessage =
							latestSerializedTaskResourceUsageSnapshotsMessageByWorkspaceId.get(monitorWorkspaceId);
						if (latestSerializedTaskResourceUsageSnapshotsMessage !== undefined) {
							sendSerializedRuntimeStateMessage(client, latestSerializedTaskResourceUsageSnapshotsMessage);
						}
						const latestSerializedQueuedTaskPromptDeliveriesMessage =
							latestSerializedQueuedTaskPromptDeliveriesMessageByWorkspaceId.get(monitorWorkspaceId);
						if (latestSerializedQueuedTaskPromptDeliveriesMessage !== undefined) {
							sendSerializedRuntimeStateMessage(client, latestSerializedQueuedTaskPromptDeliveriesMessage);
						}
					}
					// 通知重放是 best-effort：先完成订阅登记，档案慢或故障均不阻塞核心推流。
					// 重放期间断连由 close handler 释放订阅；这里不再注册或重复释放 monitor。
					// 重放覆盖**全部**项目而不只是本次连接的项目：就绪通知本就投给所有客户端，而单标签页切项目会
					// 重连 WS，切换那一两秒里别的项目完成的任务只能靠这里补上。已被领取的不重放。
					try {
						const replayWorkspaceIds = new Set<string>(
							(await listWorkspaceIndexEntries()).map((entry) => entry.workspaceId),
						);
						if (workspace.projectId) replayWorkspaceIds.add(workspace.projectId);
						const replayCandidates = (
							await Promise.all(
								[...replayWorkspaceIds].map((replayWorkspaceId) =>
									getNotificationLifecycleArchive().recentReady(replayWorkspaceId, Date.now() - 60_000),
								),
							)
						).flat();
						for (const candidate of replayCandidates) {
							if (candidate.deliveryClaimedBy) continue;
							sendRuntimeStateMessage(client, {
								type: "task_ready_for_review",
								workspaceId: candidate.workspaceId,
								taskId: candidate.taskId,
								candidateId: candidate.candidateId,
								triggeredAt: candidate.notificationPanelVisibilityChangedAt,
								userTurnKind: candidate.userTurnKind as RuntimeTaskSessionUserTurnKind,
								summaryText: candidate.summaryText,
								summaryLanguage: candidate.summaryLanguage,
								taskTitleSnapshot: candidate.taskTitleSnapshot,
								notificationSpeechAnnouncementScript:
									candidate.notificationSpeechAnnouncementScript ?? undefined,
							});
						}
					} catch {
						logAgentSessionRetentionWarning("notification-replay-failed: 通知档案重放失败，核心状态推流继续。");
					}
				} catch (error) {
					disconnectWorkspaceMetadataSubscriptionOfClient(client);
					if (versionedStateByClient.has(client))
						reconcileRuntimeStateClientWorkspaceBroadcastSubscription(client, monitorWorkspaceId);
					releaseRuntimeStateClientFromAwaitingInitialSnapshot(client, workspace.projectId);
					const message = error instanceof Error ? error.message : String(error);
					sendRuntimeStateMessage(client, {
						type: "error",
						message,
					} satisfies RuntimeStateStreamErrorMessage);
				} finally {
					operation?.finish(snapshotOutcome);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				sendRuntimeStateMessage(client, {
					type: "error",
					message,
				} satisfies RuntimeStateStreamErrorMessage);
				client.close();
			} finally {
				initialSnapshotEstablishmentInFlight = false;
				if (peerKanbanInstanceWorkspaceIdBeingEstablishedByClient.delete(client)) {
					syncWatchedPeerWorkspaceIdsToSource();
					ensurePeerKanbanInstanceStatePollingMatchesConnectedClients();
				}
			}
		}
		// 首帧与补快照分别单飞，首帧后的通知重放不能阻塞已有基线的恢复请求。
		await establishRuntimeStateClientInitialSnapshot();
	});

	return {
		registerAgentConversationInputAcceptedListener: (listener) => {
			acceptedInputListener = listener;
			return () => {
				if (acceptedInputListener === listener) acceptedInputListener = null;
			};
		},
		attachTaskVisualizationArtifactService: (service) => {
			taskVisualizationArtifactService = service;
		},
		broadcastTaskVisualizationArtifactsUpdated: (workspaceId, taskId) => {
			const payload = JSON.stringify({ type: "task_visualization_artifacts_updated", workspaceId, taskId });
			for (const client of runtimeStateClientsByWorkspaceId.get(workspaceId) ?? [])
				sendSerializedRuntimeStateMessage(client, payload);
		},
		trackTerminalManager: (workspaceId: string, manager: TerminalSessionManager) => {
			if (terminalSummaryUnsubscribeByWorkspaceId.has(workspaceId)) {
				return;
			}
			terminalManagersByWorkspaceId.set(workspaceId, manager);
			// 写板后才撤销内存误判。整个窗口内不能让普通自动移列按旧交棒再把卡推回 Review。
			const deferredNativeChecks = new Set<string>();
			manager.setCodexReviewMisclassificationPersistenceHandler((before, observation, applyCorrection) => {
				const taskId = before.taskConversationSessionMetadata?.workspaceTaskId ?? before.taskId;
				// 扫描器不等忙卡。命令落定后重新取证，不能拿排队前的观察直接纠偏。
				const pending = taskCardActionSerializer.pendingForTask?.(workspaceId, taskId);
				if (pending) {
					const id = before.taskId;
					if (!deferredNativeChecks.has(id)) {
						deferredNativeChecks.add(id);
						void pending
							.then(async () => {
								deferredNativeChecks.delete(id);
								if (terminalManagersByWorkspaceId.get(workspaceId) !== manager) return;
								await manager.inspectCodexNativeTurnBeforeReviewSessionReclamation(id);
							})
							.catch(() => logAgentSessionRetentionWarning(`codex-review-recheck-deferred taskId=${id}`));
					}
					return Promise.resolve(null);
				}
				return taskCardActionSerializer.runTaskCardActionCommandSeriallyForTaskCards(
					workspaceId,
					[taskId],
					async () => {
						const getCurrentSummary = () =>
							terminalManagersByWorkspaceId.get(workspaceId) === manager
								? manager.getSummary(observation.conversationSessionId)
								: null;
						const result = await moveTaskCardIntoInProgressAfterCodexNativeReviewMisclassification({
							workspaceId,
							summaryBeforeRead: before,
							observation,
							getCurrentSummary,
						});
						const corrected = result.sessionCorrectionAllowed && getCurrentSummary() ? applyCorrection() : null;
						if (result.saved) {
							await broadcastRuntimeWorkspaceStateUpdated(workspaceId, result.workspacePath);
							await broadcastRuntimeProjectsUpdated(null);
						}
						return corrected;
					},
				);
			});
			const unsubscribe = manager.onSummary((summary) => {
				if (isHomeAgentSessionId(summary.taskId)) return;
				void nativeActivityObserver.observeTaskSessionSummary(workspaceId, summary, () =>
					manager.getSummary(summary.taskId),
				);
				const pending = summary.agentConversationPromptSubmissionAcceptance;
				const pendingKey = `${workspaceId}:${summary.taskId}`;
				const attemptKey = pending
					? `${pending.runtimeSessionIncarnationId}:${pending.attemptedAtMs}:${summary.agentNativeConversationSessionIdentity?.nativeSessionId ?? ""}`
					: null;
				if (pending?.status === "pending" && attemptKey && pendingAttemptBySession.get(pendingKey) !== attemptKey) {
					pendingAttemptBySession.set(pendingKey, attemptKey);
					nativeActivityObserver.wakeForPotentialUserPromptSubmission(workspaceId, summary, () =>
						manager.getSummary(summary.taskId),
					);
				}
				const antigravityIdentity = summary.agentNativeConversationSessionIdentity;
				if (
					summary.agentId === "antigravity" &&
					summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover &&
					summary.runtimeSessionIncarnationId &&
					antigravityIdentity?.sourceAgentId === "antigravity" &&
					antigravityIdentity.nativeSessionId
				) {
					const captureKey = JSON.stringify([
						summary.runtimeSessionIncarnationId,
						antigravityIdentity.nativeSessionId,
						antigravityIdentity.transcriptPath,
					]);
					if (
						capturedAntigravityHandoverIdentityKeyBySession.get(pendingKey) !== captureKey &&
						inFlightAntigravityHandoverIdentityKeyBySession.get(pendingKey) !== captureKey
					) {
						inFlightAntigravityHandoverIdentityKeyBySession.set(pendingKey, captureKey);
						const capturedSummary = summary;
						const capturedIdentity = antigravityIdentity;
						void (async () => {
							try {
								const workspace = await loadWorkspaceContextById(workspaceId);
								if (!workspace) return;
								const persisted = await captureTaskMainSessionHandoverReportNativeIdentity({
									workspacePath: workspace.repoPath,
									summary: capturedSummary,
									identity: capturedIdentity,
									hookRuntimeSessionIncarnationId: capturedSummary.runtimeSessionIncarnationId ?? undefined,
								});
								// 仅在真正持久化了 reportAcceptanceProbe 后记入完成缓存；若 binding 尚未落盘，下次 summary 自动重试。
								if (persisted) {
									capturedAntigravityHandoverIdentityKeyBySession.set(pendingKey, captureKey);
								}
							} catch (error) {
								logAgentSessionRetentionWarning(
									`antigravity-handover-native-identity-capture-failed workspaceId=${workspaceId} taskId=${capturedSummary.taskId} reason=${error instanceof Error ? error.message : String(error)}`,
								);
							} finally {
								if (inFlightAntigravityHandoverIdentityKeyBySession.get(pendingKey) === captureKey) {
									inFlightAntigravityHandoverIdentityKeyBySession.delete(pendingKey);
								}
							}
						})();
					}
				}
				queueTaskSessionSummaryBroadcast(workspaceId, summary);
				// 转录探测只挂在终端通道：能按工作目录直接寻址转录的目前只有 claude（PTY），Cline/ACP 的
				// 「对话上次推进」由它们自己的结构化事件直接给出，不需要读盘反推。观察器内部自带
				// 「支持性判定 + 在途去重 + 冷却（换活体时绕过）+ 全局并发上限」四道闸门，故这里直调即可；
				// 闸门账本按 workspace + task 计账（观察器是被所有 project 共享的单例，taskId 只是 board-local
				// 短 id），故 workspaceId 必须一路传进去。
				persistedAgentTranscriptConversationProgressObserver.observeTaskSessionSummary(
					workspaceId,
					summary,
					manager,
				);
			});
			// 水合会话的一次性回填。**必须有**：hydrateFromRecord 只往 entries 里塞条目、不发 summary，
			// 所以进程重启后那些「已被回收 / 停在等人审查、不会再产出任何东西」的任务永远等不到上面那条
			// onSummary，「对话上次推进」也就永远是空的——而它们恰恰是最需要显示这个量的一批（正在跑的
			// 任务你本来就看得见）。这里在管理器刚被 track 时扫一遍已水合的 summary 补上。
			// 时序前提：workspace-registry 的 notifyTerminalManagerReady 在 hydrateFromRecord **之后**才调，
			// 故此刻 listSummaries() 已经是完整的历史会话集合。
			// 这个循环的条数 = 该 project 下的全部历史任务（数百条量级），但它**不是**同等数量的瞬时读盘：
			// 观察器的闸门④把整个进程的在途探测压到常数，这里只是把条目一次性喂进它的队列。
			for (const observer of workspaceSessionObservers) observer.scan(workspaceId);
			for (const hydratedSummary of manager.listSummaries()) {
				// 只读历史没有活跃条目可接受补证，不能为它建立文件监听或重试。
				if (isHomeAgentSessionId(hydratedSummary.taskId)) continue;
				// 水合的 summary 只建告警边沿基线：盘上残留的 warningMessage 等不是「此刻发生」的事件。
				taskIncidentSummaryEdgeObserver.seedBaseline(workspaceId, hydratedSummary);
				acceptedEdgeBySession.set(
					`${workspaceId}:${hydratedSummary.taskId}`,
					hydratedSummary.agentConversationPromptSubmissionAcceptance?.status === "accepted"
						? `${hydratedSummary.runtimeSessionIncarnationId}:${hydratedSummary.agentConversationPromptSubmissionAcceptance.eventId}`
						: null,
				);
				void nativeActivityObserver.observeTaskSessionSummary(workspaceId, hydratedSummary, () =>
					manager.getSummary(hydratedSummary.taskId),
				);
				persistedAgentTranscriptConversationProgressObserver.observeTaskSessionSummary(
					workspaceId,
					hydratedSummary,
					manager,
				);
			}
			// Claude 中断不发 hook：按键后的读取请求走与 summary 广播相同的观察入口（判据仍是转录中断标记）。
			const unsubscribeInterruptionProbe = manager.onClaudeCodeUserInterruptionProbeRequested?.((summary) => {
				if (isHomeAgentSessionId(summary.taskId)) return;
				void nativeActivityObserver.observeTaskSessionSummary(workspaceId, summary, () =>
					manager.getSummary(summary.taskId),
				);
			});
			terminalSummaryUnsubscribeByWorkspaceId.set(workspaceId, () => {
				unsubscribe();
				unsubscribeInterruptionProbe?.();
			});
		},
		trackAcpTaskSessionService: (workspaceId, workspacePath, service) => {
			trackConversationTaskSessionService(workspaceId, workspacePath, service, "acp");
		},
		broadcastTaskChatMessage,
		broadcastDailyWorkProgressStatisticsUpdated: (revision, changedParts) => {
			for (const client of runtimeStateClients)
				sendRuntimeStateMessage(client, {
					type: "daily_work_progress_statistics_updated",
					revision,
					...(changedParts ? { changedParts } : {}),
				});
		},
		broadcastTaskLookupConversationUpdated: (conversationId, revision) => {
			for (const client of runtimeStateClients)
				sendRuntimeStateMessage(client, { type: "task_lookup_conversation_updated", conversationId, revision });
		},
		broadcastTaskChatCleared,
		listTrackedConversationTaskSessionSummaries: collectTrackedConversationSummaries,
		listTrackedConversationSessionsInterruptedByRuntimeExit,
		handleUpgrade: (request, socket, head, context) => {
			if (context.setCookieHeader) {
				runtimeStateUpgradeSetCookieHeaderByRequest.set(request, context.setCookieHeader);
			}
			runtimeStateWebSocketServer.handleUpgrade(request, socket, head, (ws) => {
				markNetworkUpgrade(request.socket, "state", "ui");
				if (new URL(request.url ?? "/", "http://localhost").searchParams.get("stateProtocolVersion") === "2")
					versionedStateByClient.set(ws, {
						snapshot: null,
						sequenceNumber: 0,
						sourceFingerprintByMessageTypeWhileMissingSnapshot: new Map(),
					});
				runtimeStateWebSocketServer.emit("connection", ws, context);
			});
		},
		handlePeerInstanceStateStreamUpgrade: (request, socket, head, context) => {
			peerStateStreamWebSocketServer.handleUpgrade(request, socket, head, (ws) => {
				const peer = context.principal.accessorPersistentKanbanInstanceId ?? "";
				markNetworkUpgrade(request.socket, "state", "peer-ingress", peer);
				const clientState: PeerStateStreamClientState = {
					peer,
					ws,
					subscribedWorkspaceIds: new Set<string>(),
					workspaceBaselineByWorkspaceId: new Map(),
					workspaceSnapshotInFlightByWorkspaceId: new Set<string>(),
					readOwningInstanceAdvertisedAccess: context.readOwningInstanceAdvertisedAccess,
					lastSentProjectsSerializedPayload: null,
					lastSentProjectsBroadcastSequence: 0,
					initialUnreadHandoffSnapshotSent: false,
					lastSentUnreadHandoffTaskIdsFingerprintByWorkspaceId: new Map<string, string>(),
					pingTimer: null,
					missedPongCount: 0,
				};
				peerStateStreamClients.add(clientState);
				ws.on("error", () => {
					cleanupPeerStateStreamClient(clientState);
					ws.terminate();
				});
				ws.on("close", () => {
					cleanupPeerStateStreamClient(clientState);
				});
				ws.on("pong", () => {
					clientState.missedPongCount = 0;
				});
				clientState.pingTimer = setInterval(() => {
					if (ws.readyState !== WebSocket.OPEN) return;
					clientState.missedPongCount += 1;
					if (clientState.missedPongCount > PEER_STATE_STREAM_MAX_MISSED_PONGS) {
						ws.terminate();
						return;
					}
					try {
						ws.ping();
					} catch {
						ws.terminate();
					}
				}, PEER_STATE_STREAM_PING_INTERVAL_MS);
				clientState.pingTimer.unref();

				ws.on("message", (rawMessage, isBinary) => {
					recordNetworkMessage("peer.request", rawMessage, true, peer);
					if (isBinary) return;
					clientState.missedPongCount = 0;
					let parsedJson: unknown;
					try {
						parsedJson = JSON.parse(String(rawMessage));
					} catch {
						return;
					}
					const parsed = peerKanbanInstanceStateStreamClientMessageSchema.safeParse(parsedJson);
					if (!parsed.success) return;
					if (parsed.data.type === "subscribe_workspaces") {
						const nextSet = new Set(parsed.data.workspaceIds);
						for (const existingId of [...clientState.subscribedWorkspaceIds]) {
							if (!nextSet.has(existingId)) {
								clientState.subscribedWorkspaceIds.delete(existingId);
								clientState.workspaceBaselineByWorkspaceId.delete(existingId);
							}
						}
						for (const workspaceId of nextSet) {
							const alreadySubscribed = clientState.subscribedWorkspaceIds.has(workspaceId);
							clientState.subscribedWorkspaceIds.add(workspaceId);
							if (!alreadySubscribed || !clientState.workspaceBaselineByWorkspaceId.has(workspaceId)) {
								void sendPeerWorkspaceSnapshotToClient(clientState, workspaceId).catch(() => undefined);
							}
						}
						return;
					}
					if (parsed.data.type === "request_workspace_snapshot") {
						clientState.subscribedWorkspaceIds.add(parsed.data.workspaceId);
						void sendPeerWorkspaceSnapshotToClient(clientState, parsed.data.workspaceId).catch(() => undefined);
					}
				});

				void (async () => {
					const advertisedAccess = await context.readOwningInstanceAdvertisedAccess();
					if (!advertisedAccess || ws.readyState !== WebSocket.OPEN) {
						if (ws.readyState === WebSocket.OPEN) ws.close(1008, "grant_revoked");
						return;
					}
					sendPeerStateStreamMessage(clientState, {
						type: "peer_stream_hello",
						runtimeGenerationId,
						owningInstanceAdvertisedAccess: advertisedAccess,
					});
					const localProjectsPayload =
						await deps.workspaceRegistry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(null);
					if (ws.readyState !== WebSocket.OPEN) return;
					const projectsMessage: PeerKanbanInstanceStateStreamServerMessage = {
						type: "peer_projects_updated",
						projects: sanitizeResponseDataForPeerKanbanInstance(localProjectsPayload.projects),
						owningInstanceAdvertisedAccess: advertisedAccess,
					};
					if (sendPeerStateStreamMessage(clientState, projectsMessage)) {
						clientState.lastSentProjectsSerializedPayload = JSON.stringify(projectsMessage);
					}
					const mutationSeqBeforeInitialUnreadRead = localUnreadHandoffMutationSequence;
					const unreadTaskIdsByWorkspaceId = await readAllLocalUnreadHandoffTaskIdsByWorkspaceId();
					if (ws.readyState !== WebSocket.OPEN) return;
					if (
						sendPeerStateStreamMessage(clientState, {
							type: "peer_unread_handoff_tasks_snapshot",
							unreadTaskIdsByWorkspaceId,
						})
					) {
						for (const [workspaceId, unreadTaskIds] of Object.entries(unreadTaskIdsByWorkspaceId)) {
							clientState.lastSentUnreadHandoffTaskIdsFingerprintByWorkspaceId.set(
								workspaceId,
								JSON.stringify(unreadTaskIds),
							);
						}
						clientState.initialUnreadHandoffSnapshotSent = true;
						// 若异步读取首帧期间本机通知发生变更，立即补读一次并将发生差异的项目增量补发给该连接。
						if (localUnreadHandoffMutationSequence !== mutationSeqBeforeInitialUnreadRead) {
							const fresherUnreadByWorkspaceId = await readAllLocalUnreadHandoffTaskIdsByWorkspaceId();
							if (ws.readyState !== WebSocket.OPEN) return;
							const allWorkspaceIds = new Set([
								...Object.keys(unreadTaskIdsByWorkspaceId),
								...Object.keys(fresherUnreadByWorkspaceId),
							]);
							for (const workspaceId of allWorkspaceIds) {
								const nextTaskIds = fresherUnreadByWorkspaceId[workspaceId] ?? [];
								const nextFingerprint = JSON.stringify(nextTaskIds);
								if (
									clientState.lastSentUnreadHandoffTaskIdsFingerprintByWorkspaceId.get(workspaceId) !==
									nextFingerprint
								) {
									if (
										sendPeerStateStreamMessage(clientState, {
											type: "peer_unread_handoff_tasks_updated",
											workspaceId,
											unreadTaskIds: nextTaskIds,
										})
									) {
										clientState.lastSentUnreadHandoffTaskIdsFingerprintByWorkspaceId.set(
											workspaceId,
											nextFingerprint,
										);
									}
								}
							}
						}
					}
				})().catch(() => {
					if (ws.readyState === WebSocket.OPEN) ws.close(1011, "peer_stream_init_failed");
				});
			});
		},
		disposeWorkspace,
		notifyPeerAccessSettingsChanged: () => {
			void broadcastLocalProjectsToPeerStateStreamClients().catch(() => undefined);
		},
		broadcastRuntimeWorkspaceStateUpdated,
		broadcastRuntimeProjectsUpdated,
		broadcastTaskReadyForReview,
		broadcastNotificationLogUpdated,
		broadcastExploratoryFindingsUpdated,
		broadcastExplorationThreadGraphUpdated,
		registerQueuedTaskPromptDeliveryDispatchObserver: (observer) => {
			queuedTaskPromptDeliveryDispatchObserver = observer;
			return () => {
				if (queuedTaskPromptDeliveryDispatchObserver === observer) {
					queuedTaskPromptDeliveryDispatchObserver = null;
				}
			};
		},
		broadcastQueuedTaskPromptDeliveriesUpdated,
		broadcastTaskResourceUsageSnapshotsUpdated,
		readDeploymentPeerTasks: async (instanceId, workspaceId) => {
			const source = peerKanbanInstanceRuntimeStateSource;
			if (!source) return null;
			// 由已授权的项目目录解析限定 ID，绝不把 Git 中的字符串当作本机工作区路径。
			const lookup = () =>
				source.listPeerProjectSummaries().find((project) => {
					const id = parsePeerKanbanInstanceQualifiedWorkspaceId(project.id);
					return (
						id?.persistentKanbanInstanceId === instanceId &&
						id.workspaceId === workspaceId &&
						project.availability.status === "available" &&
						project.owningPeerKanbanInstance?.reachabilityStatus === "reachable"
					);
				});
			const project = lookup();
			const peer = project?.owningPeerKanbanInstance;
			if (!project || !peer?.grantId) return null;
			const generation = getPeerKanbanInstanceConfigurationGeneration(instanceId);
			const stillAuthorized = () =>
				getPeerKanbanInstanceConfigurationGeneration(instanceId) === generation &&
				lookup()?.owningPeerKanbanInstance?.grantId === peer.grantId &&
				!source.isPeerKnownUnavailable?.(instanceId);
			const { board } = await source.readWorkspaceState(project.id);
			return {
				device: peer.displayName,
				stillAuthorized,
				titles: new Map(
					board.columns.flatMap((column) => column.cards.map((card) => [card.id, card.title] as const)),
				),
			};
		},
		isPeerKanbanInstanceKnownUnavailable: (persistentKanbanInstanceId) =>
			peerKanbanInstanceRuntimeStateSource?.isPeerKnownUnavailable?.(persistentKanbanInstanceId) ?? false,
		getPeerKanbanInstanceConnectionGeneration: (persistentKanbanInstanceId) =>
			peerKanbanInstanceRuntimeStateSource?.getPeerConnectionGeneration?.(persistentKanbanInstanceId) ?? 0,
		registerPeerKanbanInstanceReachabilityObserver: (observer) => {
			peerKanbanInstanceReachabilityObservers.add(observer);
			return () => peerKanbanInstanceReachabilityObservers.delete(observer);
		},
		broadcastSystemLoadAndRuntimeStatusUpdated,
		broadcastSubscriptionQuotaForecastUpdated,
		broadcastClaudeAccountUsageMonitorUpdated,
		registerTaskSessionSummaryObserver,
		taskCardActionSerializer,
		registerWorkspaceSessionLifecycleObserver: (observer) => {
			workspaceSessionObservers.add(observer);
			return () => workspaceSessionObservers.delete(observer);
		},
		closeBrowserConnectionsBecauseRuntimeIsRestarting: () => {
			for (const client of runtimeStateClients) {
				try {
					client.close(
						WEBSOCKET_CLOSE_CODE_SERVICE_RESTART,
						WEBSOCKET_CLOSE_REASON_KANBAN_RUNTIME_HANDOVER_RESTART,
					);
				} catch {
					// 连接已在断开中。
				}
			}
		},
		close: async () => {
			clearInterval(trainWarningTimer);
			if (peerKanbanInstanceStatePollTimer) clearInterval(peerKanbanInstanceStatePollTimer);
			peerKanbanInstanceStatePollTimer = null;
			if (peerKanbanInstanceStreamIdleDeactivationTimer) clearTimeout(peerKanbanInstanceStreamIdleDeactivationTimer);
			peerKanbanInstanceStreamIdleDeactivationTimer = null;
			peerKanbanInstanceWorkspaceIdBeingEstablishedByClient.clear();
			peerKanbanInstanceRuntimeStateSource?.setActiveStreamConsumption?.(false);
			if (peerKanbanInstanceRuntimeStateSource) {
				registerPairedPeerConfigurationChangedNotifier(null);
				registerPeerKanbanInstanceForceRecheckHandler(null);
			}
			peerKanbanInstanceRuntimeStateSource?.close?.();
			for (const peerClient of [...peerStateStreamClients]) {
				cleanupPeerStateStreamClient(peerClient);
				try {
					peerClient.ws.terminate();
				} catch {
					// 忽略关停过程中的断连异常。
				}
			}
			peerStateStreamClients.clear();
			unsubscribePtyHostDiagnostics();
			if (diagnosticsBroadcastTimer) clearTimeout(diagnosticsBroadcastTimer);
			diagnosticsSubscribers.clear();
			versionedStateByClient.clear();
			broadcastCostRecorder?.close();
			unsubscribePromptLibraryChanges();
			notificationAssessment.close();
			for (const timer of taskSessionBroadcastTimersByWorkspaceId.values()) {
				clearTimeout(timer);
			}
			taskSessionBroadcastTimersByWorkspaceId.clear();
			pendingTaskSessionSummariesByWorkspaceId.clear();
			if (projectsBroadcastCoalescingTimerAfterTaskSessionSummaryFlush !== null) {
				clearTimeout(projectsBroadcastCoalescingTimerAfterTaskSessionSummaryFlush);
				projectsBroadcastCoalescingTimerAfterTaskSessionSummaryFlush = null;
			}
			for (const unsubscribe of terminalSummaryUnsubscribeByWorkspaceId.values()) {
				try {
					unsubscribe();
				} catch {
					// Ignore listener cleanup errors during shutdown.
				}
			}
			terminalSummaryUnsubscribeByWorkspaceId.clear();
			// 关停后在途探测的回调不得再写 summary（会写进一个正在被拆掉的管理器）。
			persistedAgentTranscriptConversationProgressObserver.dispose();
			nativeActivityObserver.dispose();
			for (const manager of terminalManagersByWorkspaceId.values())
				manager.setCodexReviewMisclassificationPersistenceHandler(null);
			terminalManagersByWorkspaceId.clear();
			acceptedEdgeBySession.clear();
			pendingAttemptBySession.clear();
			capturedAntigravityHandoverIdentityKeyBySession.clear();
			inFlightAntigravityHandoverIdentityKeyBySession.clear();
			for (const timer of acceptedTransitionRetryTimers) clearTimeout(timer);
			acceptedTransitionRetryTimers.clear();
			acceptedTransitionAttemptCount.clear();
			acceptedTransitionsInFlight.clear();
			for (const unsubscribe of conversationSummaryUnsubscribeBySubscriptionKey.values()) {
				try {
					unsubscribe();
				} catch {
					// Ignore listener cleanup errors during shutdown.
				}
			}
			conversationSummaryUnsubscribeBySubscriptionKey.clear();
			conversationPreviousSummariesBySubscriptionKey.clear();
			conversationSessionSourcesBySubscriptionKey.clear();
			for (const unsubscribe of conversationMessageUnsubscribeBySubscriptionKey.values()) {
				try {
					unsubscribe();
				} catch {
					// Ignore listener cleanup errors during shutdown.
				}
			}
			conversationMessageUnsubscribeBySubscriptionKey.clear();
			workspaceMetadataMonitor.close();
			for (const client of runtimeStateClients) {
				try {
					client.terminate();
				} catch {
					// Ignore websocket termination errors during shutdown.
				}
			}
			runtimeStateClients.clear();
			runtimeStateClientsByWorkspaceId.clear();
			runtimeStateWorkspaceIdByClient.clear();
			await new Promise<void>((resolveCloseWebSockets) => {
				runtimeStateWebSocketServer.close(() => {
					peerStateStreamWebSocketServer.close(() => {
						resolveCloseWebSockets();
					});
				});
			});
		},
	};
}
