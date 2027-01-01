import {
	doesPeerKanbanInstanceAccessPermissionLevelSatisfy,
	type PeerKanbanInstanceAccessPermissionLevel,
} from "./peer-kanban-instance-access-contract";

// 对端入口允许来访实例调用的 tRPC procedure 清单。**默认拒绝**：不在表里的 procedure 对来访实例一律不可用，
// 聚合方也不会转发它——所以新增 procedure 时忘了登记只会让它在远端项目上不可用，不会漏权限。
//
// 三种作用域：
// - workspace：带着限定项目 ID 的请求由聚合方转发到所属实例（浏览器与 CLI 的常规路径）。
// - instance：只由聚合方自己发起（握手、目录扇出），不接受浏览器带限定 ID 转发。
// - peer_runtime_direct：项目级，但只由来访实例的 runtime 作业直接调用（跨实例认领），聚合方永不转发。
//   这样来访实例上的本地客户端（浏览器、CLI）无法绕过本机的持久认领作业直接调所属实例的认领写接口。
//
// 永远不进这张表的类别（实例级管理，继续走既有管理渠道）：全局配置写入、部署、runtime 重启/停止、项目登记与删除、
// 整列永久删卡（单卡按 ID + 代次核对的永久删除经 operate 档开放）、runCommand / shell 终端 / openFile、hook ingest、
// grant 与对端管理、整板 saveState、git 同步 / 切分支 / 丢弃改动、把任务转移到别的项目、本机 Claude Code 账号用量监测（claudeAccountUsageMonitor.*）。
//
// act_as_user（视同本人）在 agent 自己的交互里替所属用户出手：直接键入任务终端、答复 agent 的提问与工具权限请求。
// agent 看不到这些操作的来源，分不出是不是用户本人（所属实例仍把它们记进来访记录）。给免确认 agent 发消息
//（operate）本身也能间接执行命令，所以 operate 与 act_as_user 的差别是「agent 能否看到操作来自别的设备」，
// 不是硬安全边界。

export type PeerKanbanInstanceIngressProcedureScope = "workspace" | "instance" | "peer_runtime_direct";

export interface PeerKanbanInstanceIngressProcedureClassification {
	minimumPermissionLevel: PeerKanbanInstanceAccessPermissionLevel;
	scope: PeerKanbanInstanceIngressProcedureScope;
}

const read = (scope: PeerKanbanInstanceIngressProcedureScope = "workspace") =>
	({ minimumPermissionLevel: "read", scope }) as const;
const operate = () => ({ minimumPermissionLevel: "operate", scope: "workspace" }) as const;
const actAsUser = () => ({ minimumPermissionLevel: "act_as_user", scope: "workspace" }) as const;
const peerRuntimeDirect = (minimumPermissionLevel: PeerKanbanInstanceAccessPermissionLevel) =>
	({ minimumPermissionLevel, scope: "peer_runtime_direct" }) as const;

export const PEER_KANBAN_INSTANCE_INGRESS_HANDSHAKE_PROCEDURE_PATH = "peerInstanceAccess.handshakeWithOwningInstance";

// 由已配对的转发服务在核实浏览器会话后生成。旧版的通用行动者转述本身不证明通过此检查。
export const PEER_HANDOVER_BROWSER_HEADER = "x-kanban-peer-handover-verified-browser";
export const PEER_COCKPIT_BROWSER_HEADER = "x-kanban-peer-cockpit-verified-browser";
export const PEER_PUBLIC_MAIN_BROWSER_HEADER = "x-kanban-peer-public-main-verified-browser";

// 协议号与本实例不一致的来访实例仍可调用的 procedure：握手（用来发现不兼容）与项目目录（界面据此列出并标注）。
export const PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_PATHS_SERVED_REGARDLESS_OF_PROTOCOL_VERSION: ReadonlySet<string> =
	new Set([PEER_KANBAN_INSTANCE_INGRESS_HANDSHAKE_PROCEDURE_PATH, "projects.list"]);

export const PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_CLASSIFICATIONS: Readonly<
	Record<string, PeerKanbanInstanceIngressProcedureClassification>
> = {
	// 驾驶舱含本人原话，读写都须最高权限和专用浏览器证明。
	"cockpit.serve": { minimumPermissionLevel: "act_as_user", scope: "instance" },
	// ── 实例级只读：握手与目录扇出 ──────────────────────────────────────────────
	[PEER_KANBAN_INSTANCE_INGRESS_HANDSHAKE_PROCEDURE_PATH]: read("instance"),
	"projects.list": read("instance"),
	"projects.serveCreation": peerRuntimeDirect("act_as_user"),
	"projects.getAllProjectsTaskGroupQuerySnapshot": read("instance"),
	"projects.getAllProjectsTaskSearchIndex": read("instance"),
	"projects.listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon": read("instance"),
	"projects.readTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries": read("instance"),
	"dailyWorkProgressStatistics.getTokenUsageSummary": read("instance"),
	"dailyWorkProgressStatistics.getTaskEstimatedCostBatch": read("instance"),
	// 详情同样走实例级只读入口，由聚合方估价扇出器统一承接（有界超时、离线短路、老版冷却与归属校验），不走通用 workspace 转发器绕行。
	"dailyWorkProgressStatistics.getTaskEstimatedCostDetail": read("instance"),

	// ── 项目级只读：看板、卡片、diff ────────────────────────────────────────────
	"workspace.getState": read(),
	"taskVisualizationArtifacts.list": read(),
	"taskVisualizationArtifacts.listRevisions": read(),
	"taskVisualizationArtifacts.preparePreview": read(),
	"workspace.getTaskContext": read(),
	"workspace.getTaskWorkspaceGitStatuses": read(),
	"workspace.getGitSummary": read(),
	"workspace.getChanges": read(),
	"workspace.getChangesConditional": read(),
	"workspace.getWorkspaceChanges": read(),
	"workspace.getGitLog": read(),
	"workspace.getGitRefs": read(),
	"workspace.getGitRepositoryInfo": read(),
	"workspace.getCommitDiff": read(),
	"workspace.getCommitChangedFileMetadata": read(),
	"workspace.getCommitFileDiffPatch": read(),
	"workspace.getTaskRetainedCommittedLineChangeHistory": read(),
	"taskCardAction.readTaskCardWithBoardColumn": read(),
	"taskCardAction.readTaskClosureHistory": read(),
	"taskCardAction.readBacklogTaskStartReadinessReport": read(),

	// ── 项目级只读：会话、历史、队列 ────────────────────────────────────────────
	// runtime.getConfig 有意不在表里：界面的设置读写都针对本机。若把读转给所属实例而写留在本机，
	// 所属实例的界面偏好会被写进本机配置。
	"runtime.getAvailableAgentSessions": read(),
	"runtime.getTerminalAgentModelSelectionOptions": read(),
	"runtime.getTaskChatMessages": read(),
	"runtime.inspectNativeChat": read(),
	"runtime.searchWorkspaceEvidence": read(),
	"runtime.getTaskConversationHistoryPage": read(),
	"runtime.getTaskConversationHistoryMessageBodies": read(),
	"runtime.listTaskConversationSessions": read(),
	"runtime.getTaskConversationSession": read(),
	"runtime.lookupTaskConversationSessionCreation": read(),
	"runtime.previewTaskConversationSession": read(),
	"runtime.getTaskPromptDeliveryQueue": read(),
	"runtime.getTaskIncidentHistory": read(),
	"runtime.getTaskInterruptionDetails": read(),
	"runtime.getTaskMainSessionPlan": read(),
	"runtime.listTaskDirectory": actAsUser(),
	"runtime.prepareTaskMainSessionHandover": read(),
	"runtime.getTaskMainSessionHandoverStatus": read(),
	"runtime.getTaskRvfHistory": read(),
	"runtime.getTaskLongRunningProgressSnapshot": read(),
	"runtime.listAgentRaisedPendingUserDecisions": read(),
	"runtime.listAgentRaisedUserDecisionHistoryForTask": read(),
	"runtime.isTaskParkedAwaitingDispatchedBackgroundWork": read(),
	"taskEditorCreation.getStatus": read(),
	"taskEditorCreation.listForTask": read(),
	"conversationTree.getConversationSessionTurnProjection": read(),
	// 10d58：任务创始来源。不含 grant ID 等本机专属信息；来访方据此在自己的界面里显示另一台设备上这张卡的来历。
	"workUnit.getTaskCreationOrigin": read(),
	"workUnit.getTaskCreatorCategories": read(),
	// 直接关联任务预览分页（含其他实例工作单元）：只读查询，由转发层把指向本机实例的跨端条目重定位为本机表达。
	"workUnit.getDirectlyRelatedTaskPreviewPage": read(),
	// 查自己发过的消息、建过的卡的结果：只读，且只查得到本 grant 名下的记录。
	// 放在只读档是为了对账：写请求发出后被降档或回执丢失时，来访方仍能确认它到底有没有生效。
	"runtime.getPeerInstanceOriginatedTaskMessageStatus": read(),
	"workspace.getPeerInstanceOriginatedBacklogTaskCreationStatus": read(),

	// ── 任务操作：发消息 ────────────────────────────────────────────────────────
	"runtime.deliverPeerInstanceOriginatedTaskMessage": operate(),

	// ── 任务操作：建卡（另受所属实例「接收新任务」开关约束）──────────────────────────
	"workspace.createBacklogTaskCardForPeerInstance": operate(),

	// ── 任务操作：编辑卡片与状态操作（判据与副作用全部在所属实例执行，含进 Done 的结案门禁）──────
	"taskCardAction.updateTaskCardFieldValues": operate(),
	"runtime.markTaskNotificationsVisited": operate(),
	"taskCardAction.appendTaskComment": operate(),
	"taskCardAction.applyTaskStickerEntryMutation": operate(),
	"taskCardAction.setTaskPinboardPinStateOfTaskCard": operate(),
	"taskCardAction.setTaskCardShelvingStateWithoutSessionSideEffects": operate(),
	"taskCardAction.assessBacklogTaskStartReadiness": operate(),
	"taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress": operate(),
	"taskCardAction.moveTaskCardIntoReviewByHandingTurnToUser": operate(),
	"taskCardAction.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects": operate(),
	"taskCardAction.moveTaskCardIntoDoneStoppingSessionsAndDeletingWorktree": operate(),
	"taskCardAction.restoreTaskCardFromDoneIntoReviewResumingAgentSession": operate(),
	"taskCardAction.resumeTaskCardMainAgentSessionWithoutResendingPrompt": operate(),
	// 单卡永久删除：所属实例路由层对来访请求强制限定「按任务 ID 选中 + 必带创建代次核对」，拒绝整列清空。
	"taskCardAction.permanentlyDeleteTaskCardsWithFullResourceCleanup": operate(),
	// 结案前只读 PDV 预检：与进 Done 同属 operate 档（读时会在所属实例侧做幂等对账以与结案门禁口径一致）；
	// 所有 PDV 写操作、勾选与脚本执行均不开放。
	"deployment.getPostDeployVerificationWorkspaceOverview": operate(),
	"deployment.getPostDeployVerificationDeploymentGroup": operate(),
	"deployment.getPostDeployVerificationState": operate(),

	// ── 任务操作：会话生命周期、回合控制、答复 agent 的待答问题 ─────────────────────────
	"runtime.startTaskSession": operate(),
	"runtime.stopTaskSession": operate(),
	"runtime.transitionTaskToReview": operate(),
	"runtime.createTaskConversationSession": operate(),
	"runtime.resumeTaskConversationSession": operate(),
	"runtime.renameTaskConversationSession": operate(),
	"runtime.abortTaskChatTurn": operate(),
	"runtime.cancelTaskChatTurn": operate(),
	"runtime.exitCodexTaskConversationSessionPlanMode": operate(),
	"runtime.requestTaskMainSessionHandover": operate(),
	"runtime.interruptTaskMainSessionHandover": actAsUser(),
	"runtime.cancelTaskMainSessionHandover": operate(),
	"runtime.retryTaskMainSessionHandover": operate(),
	// prompt 库与未保存的编辑草稿是所属用户的工作内容，不属于「只读查看看板」：读它们与改卡片同档。
	"runtime.getWorkspacePromptLibrary": operate(),
	"runtime.getWorkspaceTaskEditDrafts": operate(),
	"runtime.mutateWorkspaceTaskEditDrafts": operate(),
	"workspace.ensureWorktree": operate(),
	// 界面输入框发出的消息：所属实例在正文前加来源行（见路由器里对来访请求的改写）。带幂等键的程序化消息
	// 必须走上面的专用入口，这个入口对来访请求会拒绝它们。
	"runtime.sendTaskChatMessage": operate(),
	"runtime.cancelTaskChatDelivery": operate(),

	// ── 视同本人：直接向 agent 的 PTY 写字节，或替用户答复 agent 的待答问题 ─────────────────
	"workspace.listPublicMainConfirmations": actAsUser(),
	"workspace.decidePublicMainConfirmation": actAsUser(),
	"runtime.sendTaskSessionInput": actAsUser(),
	"runtime.refreshTaskTerminal": actAsUser(),
	// 答复 agent 的待答问题（提问、工具权限请求）等于替所属用户做决定：答复不带来源，agent 当作用户本人的决定；
	// 批准一次工具调用就是在所属机器上放行一条命令，与直接操作终端同级，所以不放在 operate 档。
	"runtime.answerAgentRaisedPendingUserDecision": actAsUser(),
	"runtime.saveAgentRaisedPendingUserDecisionAnswerDraft": actAsUser(),
	"runtime.dismissAgentRaisedPendingUserDecision": actAsUser(),
	"runtime.reconcileAgentRaisedPendingUserDecisionAnswerDelivery": actAsUser(),
	"runtime.confirmAgentRaisedPendingUserDecisionAnswerHandled": actAsUser(),
	"runtime.setNativeChatMode": actAsUser(),
	"runtime.resolveTaskAgentUserDecision": actAsUser(),

	// ── 跨实例认领（所属实例侧迁出）：只由来访实例的 runtime 认领作业直接调用，聚合方不转发 ──────────
	// 写接口另受所属实例「允许认领」开关约束（只管新请求，判断在查过已有记录之后）。读材料只给发起认领的 grant。
	"taskPeerRelease.preview": peerRuntimeDirect("read"),
	"taskPeerRelease.getStatus": peerRuntimeDirect("read"),
	"taskPeerRelease.request": peerRuntimeDirect("operate"),
	"taskPeerRelease.readMaterialBlob": peerRuntimeDirect("operate"),
	"taskPeerRelease.commit": peerRuntimeDirect("operate"),
	"taskPeerRelease.acknowledge": peerRuntimeDirect("operate"),
	"taskPeerRelease.cancel": peerRuntimeDirect("operate"),
	"taskPeerRelease.reconcileOfflineCapsuleTakeover": peerRuntimeDirect("operate"),
	"taskPeerRelease.syncClaimedTaskTerminalState": peerRuntimeDirect("operate"),

	// ── 跨设备订阅配额汇总（f5026）：仅允许对端运行时经 peer_runtime_direct 拉取，聚合方永不转发 ────
	"subscriptionQuotaPeer.readLocalObservations": peerRuntimeDirect("read"),
	"taskTopicsPeer.readLocal": peerRuntimeDirect("read"),
	"taskTopicsPeer.readSnapshot": peerRuntimeDirect("read"),
	"taskTopicsPeer.correct": peerRuntimeDirect("operate"),
	"deviceActivityPeer.readLocal": peerRuntimeDirect("read"),
	"support.deploymentEvidence": peerRuntimeDirect("read"),
	"deviceUsagePeer.readLocal": peerRuntimeDirect("read"),
	"deviceUsagePeer.checkClaudeActivity": peerRuntimeDirect("read"),

	// ── 安全隔离文件交换（9bb1e）：只读元数据查询与来访幂等对账走 read 档，大文件二进制流走专用 HTTP 通道 ────
	"fileExchange.list": read(),
	"fileExchange.listTaskOutbox": read(),
	"fileExchange.inspect": read(),
	"fileExchange.getInboundTransferStatus": read(),
	"fileExchange.getWorkspaceInboxSettings": read(),
};

export function resolvePeerKanbanInstanceIngressProcedureClassification(
	procedurePath: string,
): PeerKanbanInstanceIngressProcedureClassification | null {
	return Object.hasOwn(PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_CLASSIFICATIONS, procedurePath)
		? (PEER_KANBAN_INSTANCE_INGRESS_PROCEDURE_CLASSIFICATIONS[procedurePath] ?? null)
		: null;
}

export type PeerKanbanInstanceIngressProcedureAccessDecision =
	| { allowed: true; classification: PeerKanbanInstanceIngressProcedureClassification }
	| {
			allowed: false;
			reason: "procedure_not_available_to_peer_instances" | "granted_permission_level_insufficient";
			requiredPermissionLevel: PeerKanbanInstanceAccessPermissionLevel | null;
	  };

export function decidePeerKanbanInstanceIngressProcedureAccess(
	grantedPermissionLevel: PeerKanbanInstanceAccessPermissionLevel,
	procedurePath: string,
): PeerKanbanInstanceIngressProcedureAccessDecision {
	const classification = resolvePeerKanbanInstanceIngressProcedureClassification(procedurePath);
	if (!classification) {
		return { allowed: false, reason: "procedure_not_available_to_peer_instances", requiredPermissionLevel: null };
	}
	if (
		!doesPeerKanbanInstanceAccessPermissionLevelSatisfy(grantedPermissionLevel, classification.minimumPermissionLevel)
	) {
		return {
			allowed: false,
			reason: "granted_permission_level_insufficient",
			requiredPermissionLevel: classification.minimumPermissionLevel,
		};
	}
	return { allowed: true, classification };
}

// 聚合方：带限定项目 ID 的请求里，这个 procedure 能否转发到所属实例。instance 与 peer_runtime_direct 都不转发。
export function isPeerKanbanInstanceProcedureForwardedByQualifiedWorkspaceId(procedurePath: string): boolean {
	return resolvePeerKanbanInstanceIngressProcedureClassification(procedurePath)?.scope === "workspace";
}
