import type { TaskClosureOperationProgress, TaskClosureRecord } from "@runtime-task-closure-contract";
import type {
	IndependentTaskCreationProvenance,
	RuntimeAgentId,
	RuntimeAgentSessionTransport,
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeExternalWorkflowRunBinding,
	RuntimeTaskAgentPermissionMode,
	RuntimeTaskAgentSessionInitialization,
	RuntimeTaskAutoReviewMode,
	RuntimeTaskClineSettings,
	RuntimeTaskCommentEntry,
	RuntimeTaskCommitCoverageInCurrentDeployment,
	RuntimeTaskCommitIntegrationTrackingStatus,
	RuntimeTaskConversationMode,
	RuntimeTaskImage,
	RuntimeTaskPeerInstanceOwnershipTransfer,
	RuntimeTaskRetainedCommittedLineChangeSummary,
	RuntimeTaskStickerEntry,
	RuntimeTaskTerminalAgentModelOverrideSettings,
	RuntimeTaskWorkspaceGitStatusBaseRefComparisonTargetKind,
	RuntimeTaskWorkspaceGitStatusObservationSource,
	RuntimeTaskWorktreeMode,
	TaskMainSessionHandoverRecord,
} from "@/runtime/types";

export type BoardColumnId = RuntimeBoardColumnId;

export type TaskAutoReviewMode = RuntimeTaskAutoReviewMode;
export type TaskImage = RuntimeTaskImage;
export type TaskCommentEntry = RuntimeTaskCommentEntry;

/**
 * 从任务编辑对话框发起的「创建 / 保存」类动作的入参。
 *
 * `promptOverride` 让对话框把「此刻真正在编辑框里的那段文本」直接交给处理方，而不是让
 * 处理方去读自己的 state。`TaskEditorDialog` 已把逐字输入下沉为组件本地 state（否则每次
 * 按键都会重渲 `App` 根节点连同整棵卡片树），只在失焦 / 关闭 / 提交 / 长时间停顿时才上抛，
 * 因此提交那一瞬间父层 state 必然落后一拍——React 的 setState 不同步生效，先调
 * `onPromptChange` 再提交也救不回来。由调用方显式传值是唯一没有竞态的交接方式。
 *
 * 省略时由处理方回落到自己的 state，保留给测试与非对话框调用方。
 *
 * `taskNameOverride` 同理：建卡对话框里的名字输入框也是对话框本地 state（它连同候选名一起只在建卡
 * 这一刻才有意义，没必要常驻在 App 根节点）。**留空与省略是同一件事**——都表示「用描述自动推导标题」，
 * 处理方据此还会去异步取一个 AI 名字回填。
 */
/**
 * 在另一台已配对设备的项目里建卡时，编辑器交给所属实例的字段。所属实例自己分配任务号、解析有效设置。
 * `fieldsNotTransferableToOwningInstance` 列出用户填了、但所属实例收不下的设置（图片、本机会话等），
 * 调用方据此拒绝提交并说明，而不是悄悄丢掉。
 */
export interface NewTaskFieldsForOwningPeerKanbanInstanceCreation {
	title: string;
	taskDescription: string;
	backlogTaskStartReadinessConditionsText: string;
	prompt: string;
	baseRef: string;
	startInPlanMode: boolean;
	taskAgentPermissionMode: RuntimeTaskAgentPermissionMode;
	autoReviewEnabled: boolean;
	autoReviewMode: RuntimeTaskAutoReviewMode;
	agentId?: RuntimeAgentId;
	modelId?: string;
	worktreeMode: RuntimeTaskWorktreeMode;
	fieldsNotTransferableToOwningInstance: string[];
}

// handleCreateTask 在只收集字段、不分配本机任务号时返回的占位值：任务号由所属实例分配。
export const TASK_ID_TO_BE_ASSIGNED_BY_OWNING_PEER_KANBAN_INSTANCE = "task-id-to-be-assigned-by-owning-peer-instance";

export interface TaskEditorSubmitOptions {
	editDefaultAgentId?: RuntimeAgentId | null;
	// 给了就只收集字段交给回调，不分配本机任务号、不改本页看板、不复位表单。
	onNewTaskFieldsPreparedForOwningPeerKanbanInstanceCreation?: (
		fields: NewTaskFieldsForOwningPeerKanbanInstanceCreation,
	) => void;
	// 所属设备在握手/状态流中回报的默认 Agent；当用户跟随所属设备默认且额外选了该 Agent 的模型覆盖时，
	// 显式钉住这个 Agent ID 一起发出，避免对端默认漂移导致模型不匹配。
	peerOwningInstanceDefaultAgentId?: RuntimeAgentId | null;
	delegateNewTaskCardPersistenceToRuntimeCreationSubmission?: boolean;
	onTaskPersistenceRequested?: (persistence: Promise<boolean>) => void;
	targetWorkspaceIdOverride?: string;
	baseRefOverride?: string;
	preserveFormUntilCreationConfirmed?: boolean;
	onNewTaskCardPreparedForRuntimeCreationSubmission?: (card: BoardCard) => void;
	keepDialogOpen?: boolean;
	promptOverride?: string;
	taskNameOverride?: string;
	taskDescriptionOverride?: string;
	backlogTaskStartReadinessConditionsTextOverride?: string;
}

export const DEFAULT_TASK_AUTO_REVIEW_MODE: TaskAutoReviewMode = "commit";

export function resolveTaskAutoReviewMode(mode: TaskAutoReviewMode | null | undefined): TaskAutoReviewMode {
	if (mode === "pr") {
		return mode;
	}
	return DEFAULT_TASK_AUTO_REVIEW_MODE;
}

export function getTaskAutoReviewActionLabel(mode: TaskAutoReviewMode | null | undefined): string {
	const resolvedMode = resolveTaskAutoReviewMode(mode);
	if (resolvedMode === "pr") {
		return "PR";
	}
	return "commit";
}

export function getTaskAutoReviewCancelButtonLabel(mode: TaskAutoReviewMode | null | undefined): string {
	const resolvedMode = resolveTaskAutoReviewMode(mode);
	if (resolvedMode === "pr") {
		return "Cancel Auto-PR";
	}
	return "Cancel Auto-commit";
}

export interface BoardCard {
	backlogTaskCreationRepositoryBaseline?: RuntimeBoardCard["backlogTaskCreationRepositoryBaseline"];
	backlogTaskStartReadinessReview?: RuntimeBoardCard["backlogTaskStartReadinessReview"];
	backlogTaskStartReadinessExecutionRevision?: RuntimeBoardCard["backlogTaskStartReadinessExecutionRevision"];
	externalWorkflowRunBinding?: RuntimeExternalWorkflowRunBinding;
	taskDescription?: string;
	taskDeliveryObjectivePhases?: RuntimeBoardCard["taskDeliveryObjectivePhases"];
	backlogTaskStartReadinessConditionsText?: string;
	taskNameVersion?: number;
	codexReasoningEffortOverride?: string;
	codexReasoningEffortFollowsNativeConfiguration?: true;
	codexConfigurationPermissionSelectionSource?: "profile" | "task_local";
	id: string;
	mainTaskConversationSessionId?: string;
	taskMainSessionHandover?: TaskMainSessionHandoverRecord;
	independentTaskCreationProvenance?: IndependentTaskCreationProvenance;
	title: string;
	prompt: string;
	startInPlanMode: boolean;
	taskAgentPermissionMode?: RuntimeTaskAgentPermissionMode;
	autoReviewEnabled?: boolean;
	autoReviewMode?: TaskAutoReviewMode;
	images?: TaskImage[];
	taskCommentEntries?: TaskCommentEntry[];
	taskStickerEntries?: RuntimeTaskStickerEntry[];
	taskStickerDeletedEntryIds?: string[];
	// Task Pinboard（置顶板）：**字段存在即已置顶**，值同时就是置顶板内的排序键（倒序）。
	// 同样受 normalizeCard 白名单约束——见下方 ompAgentSessionTransport 那段注释。
	pinnedToTaskPinboardAt?: number;
	taskPinboardPinRevisitWithinMs?: RuntimeBoardCard["taskPinboardPinRevisitWithinMs"];
	taskInitiativeId?: string;
	taskClosureSummary?: TaskClosureRecord;
	taskClosureOperationProgress?: TaskClosureOperationProgress;
	taskShelvingState?: { isShelved: boolean; lastChangedAt: number };
	// 跨实例认领的执行归属转移状态（runtime 拥有，整板保存改不动）。同样受 normalizeCard 白名单约束。
	taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
	// 置顶时填的一句原因，可留空（留空时不写字段）。
	taskPinboardPinReason?: string;
	agentId?: RuntimeAgentId;
	// 建卡那一刻固化的「这张卡下次启动该走哪条通道」（见 runtimeBoardCardSchema.ompAgentSessionTransport）。
	// 浏览器侧必须声明它：详情视图在**没有活会话**时只能靠它预判该渲染 xterm 还是会话面板，
	// 而 normalizeCard 是白名单式拷贝——字段不在类型里就既读不到、也会在水合时被丢掉并回写抹平。
	ompAgentSessionTransport?: RuntimeAgentSessionTransport;
	// 这张卡的会话模式声明（探索/操作，蓝图 §A.1）：建卡/编辑对话框里声明；缺省 = operational。
	// 与 ompAgentSessionTransport 同因必须声明在前端类型里——normalizeCard 是白名单式拷贝，
	// 字段不在类型里就会在水合时被丢掉、下一次 saveState 把盘上已声明的值抹平。
	// 活会话的模式读 summary.taskConversationMode 投影，卡片改模式只影响下一次启动（v1 不热切换）。
	taskConversationMode?: RuntimeTaskConversationMode;
	// runtime 观测值，不是用户意图：本卡片最近一次**真正启动成功**的会话用的是哪个 agent，
	// 只由服务端在会话启动成功后写入（见 api-contract.ts 的 runtimeBoardCardSchema）。
	// 前端既不生成也不编辑它，唯一职责是原样保留——归一化层一旦丢掉它，下一次 saveState
	// 就会用剥干净的 board 覆盖盘上这条硬中断恢复的主 durable 真相源。
	mostRecentlyLaunchedAgentSessionAgentId?: RuntimeAgentId;
	clineSettings?: RuntimeTaskClineSettings;
	terminalAgentModelOverrideSettings?: RuntimeTaskTerminalAgentModelOverrideSettings;
	taskAgentSessionInitialization?: RuntimeTaskAgentSessionInitialization;
	baseRef: string;
	parentSessionId?: string;
	worktreeMode?: RuntimeTaskWorktreeMode;
	prepFilePath?: string;
	createdAt: number;
	updatedAt: number;
	// Description（prompt 文本 + 附图）最后一次内容真正变化的时间；Backlog 按它倒序排、卡片上显示。
	// 与 updatedAt 分开（后者任何修改都推进）。同样受 normalizeCard 白名单铁律约束：漏声明就会在水合时
	// 被剥掉，下一次 saveState 把盘上的值抹平。老卡片缺失时经 resolveTaskDescriptionLastUpdatedAt 回落。
	taskDescriptionLastUpdatedAt?: number;
}

export interface BoardColumn {
	id: BoardColumnId;
	title: string;
	cards: BoardCard[];
}

export interface BoardData {
	columns: BoardColumn[];
}

export interface ReviewTaskWorkspaceSnapshot {
	taskId: string;
	path: string;
	branch: string | null;
	isDetached: boolean;
	headCommit: string | null;
	// 任务从 base 分叉时的提交（fork-point）；未探测 / 计算失败 / inplace 无分叉为 null。
	// 会随 base-branch-sync 吸收 base 而前移，故不是「任务最初创建自哪个 commit」。
	baseCommit: string | null;
	// 与有效对比基准（effective baseRef）的双向分歧。ahead = 任务开工后落在当前 worktree 上的提交数。
	commitsAheadOfBaseRef: number | null;
	// behind = 有效 base 分支独有、任务尚未吸收的提交数；base 推进时增长，吸收后归零。
	commitsBehindBaseRef: number | null;
	// 实际用于计算 ahead/behind/已集成提交的有效对比基准（原 baseRef 合入默认分支后会自动升格为默认分支）。
	effectiveBaseRef?: string;
	// 卡片上声明的原始 baseRef。
	declaredBaseRef?: string;
	baseRefComparisonTargetKind?: RuntimeTaskWorkspaceGitStatusBaseRefComparisonTargetKind;
	// 有效对比基准是否就是仓库默认分支；false 时卡片需显式展示非默认分支名。
	isEffectiveBaseRefRepositoryDefaultBranch?: boolean;
	// 新 runtime metadata 始终携带；optional 仅用于兼容旧 stream / 测试快照。
	taskCommitsIntegratedIntoBaseRef?: number | null;
	taskCommitIntegrationTrackingStatus?: RuntimeTaskCommitIntegrationTrackingStatus;
	taskCommitCoverageInCurrentDeployment?: RuntimeTaskCommitCoverageInCurrentDeployment;
	workspaceGitStatusObservationSource?: RuntimeTaskWorkspaceGitStatusObservationSource;
	workspaceGitStatusObservedAt?: number | null;
	taskRetainedCommittedLineChangeSummary?: RuntimeTaskRetainedCommittedLineChangeSummary;
	changedFiles: number | null;
	additions: number | null;
	deletions: number | null;
}

export interface CardSelection {
	card: BoardCard;
	column: BoardColumn;
	allColumns: BoardColumn[];
}
