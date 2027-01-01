import {
	resolveAggregatedTaskConversationActivityObservation,
	resolveLastAgentConversationPromptCacheReferenceObservation,
} from "./agent-conversation-activity-observation";
import type { RuntimeAgentId, RuntimeCrossProjectTaskSwitcherEntry, RuntimeInProgressTaskDetail } from "./api-contract";
import {
	CODING_AGENT_PROMPT_CACHE_RETENTION_MEASURED_LOWER_BOUND_BY_AGENT_ID,
	type CodingAgentPromptCacheRetentionMeasuredLowerBound,
} from "./coding-agent-prompt-cache-retention-measured-ttl-lower-bounds";
import {
	buildPeerKanbanInstanceQualifiedWorkspaceId,
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "./peer-kanban-instance-qualified-workspace-id";
import type { RuntimeTaskPeerInstanceOwnershipTransfer } from "./peer-task-claim-contract";
import {
	hasActiveBackgroundWorkEvidence,
	isAutomaticAgentFailureContinuationWaiting,
	isSessionInterruptedMidWork,
} from "./session-activity";

// 跨项目「最近活跃任务」切换面板的区归属（领域词汇见 docs/context-cross-project-recently-active-task-switcher.md）。
//
// 从 Pinned、Running 到自动恢复与后台等待，再到 Cache warm、Recent 和 Shelved。
// Shelved 优先且独占归属；其余任务的 Pinned 允许与主分组重复，主分组互斥。
// Running 展示可信 Agent 回合与已保存且请求启动的准备状态，不读 PTY 输出新鲜度；准备态不改 session facet。
// Recent 包含所有阶段，按视图时间窗（7 / 30 天或全部）截取最近触达，再应用阶段多选与排序。
// 已迁到另一台实例的墓碑卡不进任何其他分组（含 Pinned 与 Shelved），只进独立的「已迁出」分组。
// Cache warm 继续只收 In progress / Review，避免提醒用户接续已交付验证或完成的对话。
//
// 纯函数，前后端共用（web-ui 经 @runtime-cross-project-recently-active-task-switcher-section-assignment 引用）。

// 也是 projects_updated 广播的取景时间窗（workspace-registry 用它算广播条目；前端合并快照时按同一窗口判取景范围）。
export const CROSS_PROJECT_TASK_SWITCHER_DEFAULT_REMAINING_SECTION_ACTIVITY_HORIZON_MS = 7 * 24 * 60 * 60_000;
// 「显示更早」把剩余区的时间窗放宽到这里；服务端按需查询同一窗口（不进广播，见 projects-api）。
export const CROSS_PROJECT_TASK_SWITCHER_EXTENDED_REMAINING_SECTION_ACTIVITY_HORIZON_MS = 30 * 24 * 60 * 60_000;
export type CrossProjectTaskSwitcherRemainingSectionOrderingMode =
	// ① 统一「最后被碰」：max(对话推进, 我最后打开, Description 编辑)。
	| "most_recently_touched_by_conversation_progress_or_user_open_or_description_edit"
	// ② 按对话推进（与 Spotlight「Agent activity」同源）；无记录的任务置后，按 Description 更新时间倒序。
	| "most_recent_conversation_progress_only";

export const CROSS_PROJECT_TASK_SWITCHER_REMAINING_SECTION_ORDERING_MODES: readonly CrossProjectTaskSwitcherRemainingSectionOrderingMode[] =
	[
		"most_recently_touched_by_conversation_progress_or_user_open_or_description_edit",
		"most_recent_conversation_progress_only",
	];

export interface CrossProjectTaskSwitcherEntryInProject {
	workspaceId: string;
	projectName: string;
	entry: RuntimeCrossProjectTaskSwitcherEntry;
}

export type CrossProjectTaskSwitcherPromptCacheWarmthAnchorSource =
	| "main_agent_conversation_model_request_dispatch_observation"
	// 手动 /compact 完成后、还没有新请求：对话层已被摘要替换。行上不显示倒计时，改显示「已压缩」。
	| "manual_compaction_replaced_main_conversation_without_follow_up_request"
	| "cursor_agent_output_cache_reference_estimate"
	| "main_agent_conversation_request_processing_cache_reference_estimate"
	| "last_substantive_agent_terminal_output";

export interface CrossProjectTaskSwitcherPromptCacheWarmthEstimate {
	// 计时起点来自请求专用投影；Cursor 使用单独标识的新输出近似。
	promptCacheWarmthAnchorAt: number;
	// 起点读自哪个信号；倒计时药丸的 tooltip 据此说明。
	promptCacheWarmthAnchorSource: CrossProjectTaskSwitcherPromptCacheWarmthAnchorSource;
	// 区归属与排序用的失效时刻。起点是手动压缩时它只决定「在区里留多久」，行上不显示倒计时。
	promptCacheExpectedExpiryAt: number;
	// 仅起点是手动压缩、且 harness 报了压缩后上下文大小时有值（行上显示「回复需重写约 N k」）。
	mainAgentConversationContextTokenCountAfterCompactionReportedByHarness?: number;
}

export interface CrossProjectTaskSwitcherPromptCacheWarmEntryInProject extends CrossProjectTaskSwitcherEntryInProject {
	promptCacheWarmthEstimate: CrossProjectTaskSwitcherPromptCacheWarmthEstimate;
}

export interface CrossProjectTaskSwitcherRemainingEntryInProject extends CrossProjectTaskSwitcherEntryInProject {
	remainingSectionOrderingKeyAt: number;
}

// Recent 的阶段多选。已迁出的墓碑卡不在 Recent，而在独立的「已迁出」分组（见 movedOutToPeerInstanceEntries）。
export type CrossProjectTaskSwitcherRecentTaskStageFilter =
	| "in_progress_and_review"
	| "backlog"
	| "validation"
	| "done";

export interface CrossProjectTaskSwitcherRemainingSection {
	orderingMode: CrossProjectTaskSwitcherRemainingSectionOrderingMode;
	entries: CrossProjectTaskSwitcherRemainingEntryInProject[];
}

export interface CrossProjectTaskSwitcherSections {
	pinnedEntries: CrossProjectTaskSwitcherEntryInProject[];
	shelvedEntries: CrossProjectTaskSwitcherEntryInProject[];
	runningEntries: CrossProjectTaskSwitcherEntryInProject[];
	automaticRecoveryWaitingEntries: CrossProjectTaskSwitcherEntryInProject[];
	ownedBackgroundWorkWaitingEntries: CrossProjectTaskSwitcherEntryInProject[];
	interruptedEntries: CrossProjectTaskSwitcherEntryInProject[];
	promptCacheWarmAwaitingUserEntries: CrossProjectTaskSwitcherPromptCacheWarmEntryInProject[];
	remainingSection: CrossProjectTaskSwitcherRemainingSection;
	// 已迁出的墓碑卡与「接续卡已激活」推断出的来源卡；独占、按迁出时刻倒序，不进 Pinned / Shelved / Recent。
	movedOutToPeerInstanceEntries: CrossProjectTaskSwitcherEntryInProject[];
}

export interface AssignCrossProjectTaskSwitcherSectionsInput {
	entriesInProjects: readonly CrossProjectTaskSwitcherEntryInProject[];
	nowMs: number;
	remainingSectionOrderingMode: CrossProjectTaskSwitcherRemainingSectionOrderingMode;
	// Recent 内部的时间窗：窗口外仍取景的任务（置顶、搁置等无条件进入的）只留在各自分组，不落进 Recent。
	// null 表示视图时间窗为「全部」，Recent 不再按时间截取。
	remainingSectionActivityHorizonMs: number | null;
	// 空选择表示 All；多个阶段取并集，不影响 Running / Cache warm / Pinned。
	selectedRecentTaskStageFilters?: readonly CrossProjectTaskSwitcherRecentTaskStageFilter[];
	// 本机的持久实例 ID（还没读到时为 null）：认领接续卡的来源就是本机时，用它把来源写成裸 workspaceId。
	localPersistentKanbanInstanceId?: string | null;
	// 本机给各配对设备起的显示名（按持久实例 ID）：旧来源条目补成已迁出时写明迁到哪台设备。
	displayNameByPeerKanbanInstanceId?: ReadonlyMap<string, string>;
	// 认出「已有接续卡的来源卡」用的证据条目，缺省为 entriesInProjects。视图会先按范围、项目 / 设备筛选与时间窗取景
	// 再分组，接续卡可能被筛掉；证据必须取筛选之前的全部条目，否则来源卡会以普通卡重新出现。
	peerClaimSuccessorEvidenceEntriesInProjects?: readonly CrossProjectTaskSwitcherEntryInProject[];
	// 测试注入用；缺省为实测表。
	promptCacheRetentionMeasuredLowerBoundByAgentId?: Readonly<
		Partial<Record<RuntimeAgentId, CodingAgentPromptCacheRetentionMeasuredLowerBound>>
	>;
}

// 已迁到另一台实例的墓碑卡（与 peer-task-claim-contract 的 isTaskCardMovedOutToPeerInstance 同判据；这里内联，
// 免得前端经本模块把整份 zod 契约带进来）。
export function isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(
	entry: Pick<RuntimeCrossProjectTaskSwitcherEntry, "taskPeerInstanceOwnershipTransfer">,
): boolean {
	const transfer = entry.taskPeerInstanceOwnershipTransfer;
	return transfer?.role === "releasing_to_peer_instance" && transfer.phase === "released";
}

// 跨实例认领的接续（9256f；回归样本：M2 的 d7ca0 认领到 ws-b 后，ws-b 的 All projects 一度同时显示两张）。
//
// 认领方已激活的接续卡（role = claimed_from_peer_instance、phase = active）记着来源卡在来源实例上的身份（实例、
// workspace、任务号、创建代次）。同一个统一看板里同时看得到来源卡与接续卡时，来源卡即使还没显示成已迁出——读到的是
// 那台设备离线或撤权前的旧数据，或目录缓存还没跟上——普通列表也只显示接续卡，来源卡与已迁出的墓碑卡一样只在
// 「已迁出」入口出现。
//
// 只认这条明确的认领关系，不按任务号去重：两台设备上同号、没有迁移关系的独立卡各自保留；「复制为独立新任务」
// （copied_from_peer_instance_without_release_evidence）两边本就各自独立，也都保留。接续卡还在等来源确认迁出
// （awaiting_source_release）时两张都显示：迁移可能中止，来源仍是执行归属所在，两边各自带着迁移中的说明。
export function formatTaskIncarnationKeyInUnifiedBoard(
	workspaceId: string,
	taskId: string,
	taskIncarnationCreatedAtEpochMs: number,
): string {
	return `${workspaceId}:${taskId}:${taskIncarnationCreatedAtEpochMs}`;
}

type TaskReleasingToPeerInstanceState = Extract<
	RuntimeTaskPeerInstanceOwnershipTransfer,
	{ role: "releasing_to_peer_instance" }
>;
type TaskClaimedFromPeerInstanceState = Extract<
	RuntimeTaskPeerInstanceOwnershipTransfer,
	{ role: "claimed_from_peer_instance" }
>;

export interface ActivePeerClaimSuccessorOfSupersededSourceTask {
	successorWorkspaceIdInUnifiedBoard: string;
	successorTaskId: string;
	successorTaskIncarnationCreatedAtEpochMs: number;
	successorClaim: TaskClaimedFromPeerInstanceState;
}

// 键是来源卡在统一看板里的「workspace + 任务号 + 代次」（formatTaskIncarnationKeyInUnifiedBoard）。
export function collectActivePeerClaimSuccessorsBySupersededSourceTaskIncarnationKey(
	tasks: Iterable<{
		workspaceId: string;
		taskId: string;
		createdAt: number;
		taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
	}>,
	localPersistentKanbanInstanceId: string | null,
): Map<string, ActivePeerClaimSuccessorOfSupersededSourceTask> {
	const successors = new Map<string, ActivePeerClaimSuccessorOfSupersededSourceTask>();
	for (const task of tasks) {
		const transfer = task.taskPeerInstanceOwnershipTransfer;
		if (transfer?.role !== "claimed_from_peer_instance" || transfer.phase !== "active") continue;
		const sourceInstanceId = transfer.sourcePeerInstance.persistentKanbanInstanceId;
		let sourceWorkspaceIdInUnifiedBoard: string;
		if (localPersistentKanbanInstanceId !== null && sourceInstanceId === localPersistentKanbanInstanceId) {
			sourceWorkspaceIdInUnifiedBoard = transfer.sourceTask.workspaceId;
		} else {
			try {
				sourceWorkspaceIdInUnifiedBoard = buildPeerKanbanInstanceQualifiedWorkspaceId({
					persistentKanbanInstanceId: sourceInstanceId,
					workspaceId: transfer.sourceTask.workspaceId,
				});
			} catch {
				continue;
			}
		}
		successors.set(
			formatTaskIncarnationKeyInUnifiedBoard(
				sourceWorkspaceIdInUnifiedBoard,
				transfer.sourceTask.taskId,
				transfer.sourceTask.taskIncarnationCreatedAtEpochMs,
			),
			{
				successorWorkspaceIdInUnifiedBoard: task.workspaceId,
				successorTaskId: task.taskId,
				successorTaskIncarnationCreatedAtEpochMs: task.createdAt,
				successorClaim: transfer,
			},
		);
	}
	return successors;
}

// 合成「接续卡已激活所隐含的迁出事实」时，用来填补来源快照里本就没有的 grant ID 的占位值（只用于显示，不持久化、不发出）。
export const PEER_TASK_RELEASE_IMPLIED_BY_ACTIVE_CLAIM_SUCCESSOR_GRANT_ID_PLACEHOLDER =
	"implied-by-active-claim-successor";

// 被取代的来源卡在显示上补成已迁出（只用于显示：「已迁到 X」与跳往接续卡）。依据是认领协议：接续卡只在观察到来源
// 写下 released 之后才激活，所以接续卡已激活即来源已迁出，只是这份来源数据还没跟上。
// - 来源快照里已有这次认领的迁出记录（停在 requested / frozen）：沿用它，只把阶段补成 released 并带上接续卡；
// - 没有（快照早于认领）：接续卡在本机时按「已迁到本机」合成；在另一台设备上时按本机给那台设备起的显示名合成；
// - 说不出接续卡在哪台设备（本机实例 ID 还没读到、或认不得那台设备）时返回 null：只做分组，不补显示。
export function projectPeerTaskReleaseImpliedByActiveClaimSuccessor(
	sourceTransfer: RuntimeTaskPeerInstanceOwnershipTransfer | undefined,
	successor: ActivePeerClaimSuccessorOfSupersededSourceTask,
	localPersistentKanbanInstanceId: string | null,
	displayNameByPeerKanbanInstanceId?: ReadonlyMap<string, string>,
): TaskReleasingToPeerInstanceState | null {
	const successorWorkspaceId = successor.successorWorkspaceIdInUnifiedBoard;
	const qualified = parsePeerKanbanInstanceQualifiedWorkspaceId(successorWorkspaceId);
	if (!qualified && looksLikePeerKanbanInstanceQualifiedWorkspaceId(successorWorkspaceId)) return null;
	const claimedTaskOnPeerInstance = {
		workspaceId: qualified?.workspaceId ?? successorWorkspaceId,
		taskId: successor.successorTaskId,
		taskIncarnationCreatedAtEpochMs: successor.successorTaskIncarnationCreatedAtEpochMs,
	};
	const releasedAtEpochMs = successor.successorClaim.lastChangedAtEpochMs;
	if (
		sourceTransfer?.role === "releasing_to_peer_instance" &&
		sourceTransfer.claimId === successor.successorClaim.claimId
	) {
		return {
			...sourceTransfer,
			phase: "released",
			lastChangedAtEpochMs: Math.max(sourceTransfer.lastChangedAtEpochMs, releasedAtEpochMs),
			claimedTaskOnPeerInstance: sourceTransfer.claimedTaskOnPeerInstance ?? claimedTaskOnPeerInstance,
		};
	}
	const claimingPeerInstance = qualified
		? {
				persistentKanbanInstanceId: qualified.persistentKanbanInstanceId,
				displayName: displayNameByPeerKanbanInstanceId?.get(qualified.persistentKanbanInstanceId) ?? null,
			}
		: { persistentKanbanInstanceId: localPersistentKanbanInstanceId, displayName: "本机" };
	if (claimingPeerInstance.persistentKanbanInstanceId === null || claimingPeerInstance.displayName === null)
		return null;
	return {
		role: "releasing_to_peer_instance",
		claimId: successor.successorClaim.claimId,
		claimingPeerInstance: {
			persistentKanbanInstanceId: claimingPeerInstance.persistentKanbanInstanceId,
			displayName: claimingPeerInstance.displayName,
			grantId: PEER_TASK_RELEASE_IMPLIED_BY_ACTIVE_CLAIM_SUCCESSOR_GRANT_ID_PLACEHOLDER,
		},
		phase: "released",
		busyStrategy: "wait_until_ready",
		requestedAtEpochMs: releasedAtEpochMs,
		lastChangedAtEpochMs: releasedAtEpochMs,
		claimedTaskOnPeerInstance,
	};
}

// taskId 跨项目会撞号，任何跨项目集合一律以 (workspaceId, taskId) 作键。格式与通知中心的组键一致。
export function buildCrossProjectTaskSwitcherEntryKey(workspaceId: string, taskId: string): string {
	return `${workspaceId}:${taskId}`;
}

export function isCrossProjectTaskSwitcherEntryRunning(
	entry: Pick<
		RuntimeCrossProjectTaskSwitcherEntry,
		| "turnOwner"
		| "liveness"
		| "isParkedAwaitingDispatchedBackgroundWork"
		| "automaticAgentFailureContinuation"
		| "ownedBackgroundWorkWaitingStatus"
	>,
	_nowMs: number,
): boolean {
	if (
		entry.ownedBackgroundWorkWaitingStatus ||
		entry.liveness === "retrying" ||
		isAutomaticAgentFailureContinuationWaiting(entry.automaticAgentFailureContinuation)
	)
		return false;
	if (entry.turnOwner !== "agent") {
		return false;
	}
	// 静默、转圈和重绘均不能证明回合结束。存活性由运行时负责，启动中与明确 park 仍由 agent 持有回合。
	return entry.liveness === "live" || entry.liveness === "starting" || entry.isParkedAwaitingDispatchedBackgroundWork;
}

// Running 分区内「活跃 vs 静默」分层阈值：仅基于有效对话推进时间（含同卡侧会话聚合）与本轮开始时刻，
// 不看 PTY 重绘 lastOutputAt；等待脚本/子代理/外部代理回复（parked 或 activeBackgroundWork 有证据）一律豁免静默。
export const RUNNING_ENTRY_QUIET_THRESHOLD_MS = 15 * 60_000;

export function isCrossProjectTaskSwitcherEntryWaitingOnLegalBackgroundWork(
	entry: Pick<
		RuntimeCrossProjectTaskSwitcherEntry,
		"isParkedAwaitingDispatchedBackgroundWork" | "activeBackgroundWork"
	>,
): boolean {
	return (
		entry.isParkedAwaitingDispatchedBackgroundWork === true ||
		hasActiveBackgroundWorkEvidence(entry.activeBackgroundWork)
	);
}

export interface RunningTaskEntryQuietState {
	isQuiet: boolean;
	quietForMs: number | null;
	waitingOnLegalBackgroundWork: boolean;
}

export function resolveRunningTaskEntryQuietState(
	entry: Pick<
		RuntimeCrossProjectTaskSwitcherEntry,
		| "isParkedAwaitingDispatchedBackgroundWork"
		| "activeBackgroundWork"
		| "lastConversationProgressObservation"
		| "lastEffectiveAgentConversationActivityObservation"
		| "taskConversationSessionActivityObservations"
		| "agentResponseGenerationTurnStarted"
		| "agentProcessStartedAt"
		| "taskEditorCreationAgentStartupProgress"
		| "taskShelvingState"
		| "columnId"
		| "taskId"
		| "createdAt"
		| "turnOwner"
		| "liveness"
		| "userTurnKind"
		| "agentSessionHasNoEstablishedAcpConnection"
	>,
	nowMs: number,
	quietThresholdMs = RUNNING_ENTRY_QUIET_THRESHOLD_MS,
): RunningTaskEntryQuietState {
	if (
		entry.liveness === "starting" ||
		isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry as RuntimeCrossProjectTaskSwitcherEntry)
	) {
		return { isQuiet: false, quietForMs: null, waitingOnLegalBackgroundWork: false };
	}
	if (isCrossProjectTaskSwitcherEntryWaitingOnLegalBackgroundWork(entry)) {
		return { isQuiet: false, quietForMs: null, waitingOnLegalBackgroundWork: true };
	}
	const aggregatedActivityAtMs =
		resolveAggregatedTaskConversationActivityObservation(entry)?.observation.observedAtMs ?? 0;
	const turnStartedAtMs = entry.agentResponseGenerationTurnStarted?.startedAt ?? 0;
	const processStartedAtMs = entry.agentProcessStartedAt ?? 0;
	const latestProgressAtMs = Math.max(aggregatedActivityAtMs, turnStartedAtMs, processStartedAtMs);
	if (latestProgressAtMs <= 0) {
		return { isQuiet: false, quietForMs: null, waitingOnLegalBackgroundWork: false };
	}
	const elapsedMs = Math.max(0, nowMs - latestProgressAtMs);
	const isQuiet = elapsedMs >= quietThresholdMs;
	return {
		isQuiet,
		quietForMs: isQuiet ? elapsedMs : null,
		waitingOnLegalBackgroundWork: false,
	};
}

// 全站统一的「活跃运行中」判据：顶栏徽章、首页 header、Focus View header、Running 分区与 Stage 分区头共用这一定义，
// 覆盖全部运行中任务（含准备启动与误留 Done 列的活跃 agent 回合），排除搁置、已迁出、自动恢复等待与所属后台工作等待。
export function isCrossProjectTaskSwitcherEntryCountedAsLiveRunning(
	entry: RuntimeCrossProjectTaskSwitcherEntry,
	nowMs: number,
	workspaceId?: string,
): boolean {
	if (entry.taskShelvingState?.isShelved === true || isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry)) {
		return false;
	}
	return (
		isCrossProjectTaskSwitcherEntryRunning(entry, nowMs) ||
		isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry, workspaceId)
	);
}

type InterruptionEntry = Pick<
	RuntimeCrossProjectTaskSwitcherEntry,
	| "startupBlocker"
	| "interruption"
	| "columnId"
	| "taskShelvingState"
	| "taskPeerInstanceOwnershipTransfer"
	| "turnOwner"
	| "liveness"
	| "userTurnKind"
	| "automaticAgentFailureContinuation"
	| "ownedBackgroundWorkWaitingStatus"
	| "isParkedAwaitingDispatchedBackgroundWork"
>;

function canShowInterruptionNotice(entry: InterruptionEntry): boolean {
	if (
		entry.columnId === "trash" ||
		entry.columnId === "backlog" ||
		entry.taskShelvingState?.isShelved === true ||
		isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry) ||
		entry.ownedBackgroundWorkWaitingStatus ||
		entry.liveness === "retrying" ||
		isAutomaticAgentFailureContinuationWaiting(entry.automaticAgentFailureContinuation) ||
		entry.turnOwner === "agent"
	) {
		return false;
	}
	return true;
}

// 已交棒后清理资源失败可单独提示，不能把一次正常交棒归为中断。
export function isCrossProjectTaskSwitcherEntryReclamationFailed(entry: InterruptionEntry): boolean {
	return entry.interruption?.kind === "reclamation_failed" && canShowInterruptionNotice(entry);
}

function hasInterruptionNotice(entry: InterruptionEntry): boolean {
	return canShowInterruptionNotice(entry) && isSessionInterruptedMidWork(entry);
}

// 仅借用 Interrupted 的展示位置，活着的信任弹窗仍是模态待答，不能被当作中断重启。
export function isAwaitingWorkspaceTrust(entry: InterruptionEntry): boolean {
	return (
		entry.startupBlocker === "claude_workspace_trust" &&
		entry.turnOwner === "user" &&
		entry.liveness === "live" &&
		entry.userTurnKind === "needs_input" &&
		canShowInterruptionNotice(entry)
	);
}

export function isCrossProjectTaskSwitcherEntryIdleReclaimed(entry: InterruptionEntry): boolean {
	return entry.interruption?.kind === "idle_reclaimed" && hasInterruptionNotice(entry);
}

// 旧回收误报保留中性提示。实际回合仍然不能进入 Cache warm。
export function isCrossProjectTaskSwitcherEntryInterruptedMidWork(entry: InterruptionEntry): boolean {
	return entry.interruption?.kind !== "idle_reclaimed" && hasInterruptionNotice(entry);
}

export function isCrossProjectTaskSwitcherEntryPreparingAgentStartup(
	entry: RuntimeCrossProjectTaskSwitcherEntry,
	workspaceId?: string,
): boolean {
	const progress = entry.taskEditorCreationAgentStartupProgress;
	return Boolean(
		progress?.cardPersisted &&
			progress.startRequested &&
			!progress.startCompleted &&
			progress.taskId === entry.taskId &&
			progress.taskIncarnationCreatedAtEpochMs === entry.createdAt &&
			(workspaceId === undefined || progress.workspaceId === workspaceId) &&
			[
				"saving_card",
				"saving_relations",
				"starting_agent",
				"waiting_for_dependency",
				"waiting_for_evidence",
			].includes(progress.phase) &&
			!entry.taskShelvingState?.isShelved &&
			(entry.columnId === "backlog" || entry.columnId === "in_progress") &&
			((entry.turnOwner === null && entry.liveness === "none" && entry.agentProcessStartedAt == null) ||
				(entry.agentSessionHasNoEstablishedAcpConnection === true &&
					entry.turnOwner === "user" &&
					((entry.liveness === "exited" && entry.userTurnKind === "review") ||
						(entry.liveness === "failed" && entry.userTurnKind === "error")))),
	);
}

// Cache warm 区只收「还等着人回复 agent」的列：In progress / Review。用户把任务移进 Validation（交给验证）或
// Done，就是表态「这一轮对话我不打算再接」，此时缓存还热也没有提醒的意义（2026-10-04 用户反馈）。Backlog 没有
// 会话锚点，本来就进不来。阶段资格维持既有口径；Recent 的阶段筛选同样按 board 列读取。
export function isTaskCardBoardColumnEligibleForPromptCacheWarmAwaitingUserSection(
	columnId: RuntimeCrossProjectTaskSwitcherEntry["columnId"],
): boolean {
	return columnId === "in_progress" || columnId === "review";
}

// 处在「等人回复」之外的明确状态（搁置、已迁出、自动恢复等待、所属后台工作等待、工作中途被打断）的条目不估计缓存倒计时。
// Action 分组按同一顺序先把它们分走，所以 Cache warm 分区与行上的倒计时药丸（两种分组共用）口径一致。
export function isCrossProjectTaskSwitcherEntryHeldOutsidePromptCacheWarmAwaitingUser(
	entry: InterruptionEntry,
): boolean {
	return (
		entry.taskShelvingState?.isShelved === true ||
		isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry) ||
		(entry.columnId !== "trash" &&
			(entry.liveness === "retrying" ||
				isAutomaticAgentFailureContinuationWaiting(entry.automaticAgentFailureContinuation))) ||
		Boolean(entry.ownedBackgroundWorkWaitingStatus) ||
		isAwaitingWorkspaceTrust(entry) ||
		hasInterruptionNotice(entry)
	);
}

// Running 区的排序输入。
export type RunningSectionArrivalOrderingFacts = Pick<
	RuntimeInProgressTaskDetail,
	"agentResponseGenerationTurnStarted"
> &
	Partial<Pick<RuntimeCrossProjectTaskSwitcherEntry, "agentProcessStartedAt">>;

// 「它是什么时候进入 Running 的」：本轮 agent 回合的开始时刻；旧 runtime 没有这个字段时回落到 agent 进程
// 启动时刻；两者都没有就排到末尾（+∞）。刻意不读 lastOutputAt——spinner 每次重绘都推进它，按它排会让
// 成员没变的 Running 区每秒重排（2026-10-04 实测相邻样本 30/38 次顺序变化）。
export function resolveRunningSectionArrivalOrderingKeyAt(facts: RunningSectionArrivalOrderingFacts): number {
	return (
		facts.agentResponseGenerationTurnStarted?.startedAt ?? facts.agentProcessStartedAt ?? Number.POSITIVE_INFINITY
	);
}

// 先进入的在前、后进入的在后；同一时刻按稳定键兜底，保证确定性。按调用方的条目形状产出比较器：
// 切换面板的条目跨项目，稳定键必须是 (workspaceId, taskId)。
export function createComparatorByCurrentAgentTurnStartAscendingThenStableKey<TItem>(
	resolveOrderingFacts: (item: TItem) => RunningSectionArrivalOrderingFacts,
	resolveStableKey: (item: TItem) => string,
): (left: TItem, right: TItem) => number {
	return (left, right) => {
		const leftOrderingKeyAt = resolveRunningSectionArrivalOrderingKeyAt(resolveOrderingFacts(left));
		const rightOrderingKeyAt = resolveRunningSectionArrivalOrderingKeyAt(resolveOrderingFacts(right));
		if (leftOrderingKeyAt !== rightOrderingKeyAt) {
			// 不用减法：两侧都是 +∞ 时差为 NaN。
			return leftOrderingKeyAt < rightOrderingKeyAt ? -1 : 1;
		}
		return resolveStableKey(left).localeCompare(resolveStableKey(right));
	};
}

export const compareRunningSectionEntriesByCurrentAgentTurnStartAscendingThenStableKey =
	createComparatorByCurrentAgentTurnStartAscendingThenStableKey<CrossProjectTaskSwitcherEntryInProject>(
		(entryInProject) => entryInProject.entry,
		(entryInProject) =>
			buildCrossProjectTaskSwitcherEntryKey(entryInProject.workspaceId, entryInProject.entry.taskId),
	);

// 主 agent 没在持有回合、且主对话的 prompt cache 估计仍热时返回估算；否则 null。**不看是否已读**：读过但
// 没回复的任务，缓存照样在流失。
//
// 资格按缓存所在位置分两类（见 CodingAgentPromptCacheRetentionScope）：
//   - 服务端缓存（Claude / Cursor / Antigravity Neon）：只要求 turnOwner !== "agent"。不要求「可通知的用户回合」——runtime
//     重启、会话被回收后 facet 变成 none，但服务端缓存照样热，用户此刻回复照样命中。
//   - 同进程缓存（Codex / Kimi）：要求 agent 进程还活着，且起点不早于当前进程的启动时刻——恢复出来的
//     新进程拿不到旧进程的缓存。
export function estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn(
	entry: Pick<
		RuntimeCrossProjectTaskSwitcherEntry,
		| "turnOwner"
		| "liveness"
		| "agentId"
		| "lastSubstantiveOutputAt"
		| "lastMainAgentConversationModelRequestDispatchObservation"
		| "lastAgentConversationPromptCacheReferenceObservation"
		| "agentProcessStartedAt"
	>,
	nowMs: number,
	promptCacheRetentionMeasuredLowerBoundByAgentId: Readonly<
		Partial<Record<RuntimeAgentId, CodingAgentPromptCacheRetentionMeasuredLowerBound>>
	> = CODING_AGENT_PROMPT_CACHE_RETENTION_MEASURED_LOWER_BOUND_BY_AGENT_ID,
): CrossProjectTaskSwitcherPromptCacheWarmthEstimate | null {
	if (entry.turnOwner === "agent") {
		return null;
	}
	const measuredLowerBound = entry.agentId
		? promptCacheRetentionMeasuredLowerBoundByAgentId[entry.agentId]
		: undefined;
	if (!measuredLowerBound) {
		return null;
	}
	const isPromptCacheLostWhenAgentProcessExits =
		measuredLowerBound.promptCacheRetentionScope === "same_agent_process_only_cache_lost_when_agent_process_exits";
	if (isPromptCacheLostWhenAgentProcessExits && entry.liveness !== "live") {
		return null;
	}
	const anchor = resolveMainAgentConversationPromptCacheWarmthAnchor(entry, measuredLowerBound);
	if (anchor === null) {
		return null;
	}
	if (
		isPromptCacheLostWhenAgentProcessExits &&
		(entry.agentProcessStartedAt == null || anchor.promptCacheWarmthAnchorAt < entry.agentProcessStartedAt)
	) {
		return null;
	}
	const promptCacheExpectedExpiryAt =
		anchor.promptCacheWarmthAnchorAt + measuredLowerBound.promptCacheRetentionTtlLowerBoundMs;
	if (nowMs >= promptCacheExpectedExpiryAt) {
		return null;
	}
	return { ...anchor, promptCacheExpectedExpiryAt };
}

// 缓存只读取请求专用参考。真实交棒、进程恢复和普通活动都不能补满缓存期限。
function resolveMainAgentConversationPromptCacheWarmthAnchor(
	entry: Pick<
		RuntimeCrossProjectTaskSwitcherEntry,
		| "lastSubstantiveOutputAt"
		| "lastMainAgentConversationModelRequestDispatchObservation"
		| "lastAgentConversationPromptCacheReferenceObservation"
	>,
	measuredLowerBound: CodingAgentPromptCacheRetentionMeasuredLowerBound,
): Omit<CrossProjectTaskSwitcherPromptCacheWarmthEstimate, "promptCacheExpectedExpiryAt"> | null {
	const cacheReferenceObservation = resolveLastAgentConversationPromptCacheReferenceObservation(entry);
	if (
		cacheReferenceObservation?.evidenceKind ===
		"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request"
	) {
		// 手动/空闲静默压缩完成（2026-10-05 用户拍板 B′）：任务留在 Cache warm 区，改显示「已压缩，回复需重写」。
		return {
			promptCacheWarmthAnchorAt: cacheReferenceObservation.observedAtMs,
			promptCacheWarmthAnchorSource: "manual_compaction_replaced_main_conversation_without_follow_up_request",
			...(cacheReferenceObservation.mainAgentConversationContextTokenCountAfterCompactionReportedByHarness !==
			undefined
				? {
						mainAgentConversationContextTokenCountAfterCompactionReportedByHarness:
							cacheReferenceObservation.mainAgentConversationContextTokenCountAfterCompactionReportedByHarness,
					}
				: {}),
		};
	}
	if (measuredLowerBound.promptCacheWarmthAnchorSignal === "completed_antigravity_native_planner_response") {
		const modelId = cacheReferenceObservation?.antigravityNativeResponse?.modelId;
		if (!modelId || !/^gemini-4-neon(?:-(?:low|medium|high|xhigh|max))?$/u.test(modelId)) return null;
		return {
			promptCacheWarmthAnchorAt: cacheReferenceObservation.observedAtMs,
			promptCacheWarmthAnchorSource: "main_agent_conversation_request_processing_cache_reference_estimate",
		};
	}
	if (
		measuredLowerBound.promptCacheWarmthAnchorSignal === "main_agent_conversation_model_request_dispatch_hook_events"
	) {
		const dispatchObservation = cacheReferenceObservation;
		if (
			dispatchObservation?.evidenceKind ===
			"manual_compact_command_completed_main_conversation_prompt_cache_replaced_without_follow_up_request"
		) {
			// 手动压缩完成（2026-10-05 用户拍板 B′）：任务留在 Cache warm 区，但行上不显示倒计时，改显示「已压缩，
			// 回复需重写」。实测压缩请求只按 5 分钟档读了被替换前的旧前缀，下一条回复不论早晚都要重写 86k–103k，
			// 「又热了 55 分钟」会误导，所以压缩观测采用独立的展示来源。
			// EXPERIMENT_NODE: 手动压缩后 Cache warm 取舍（A 续期 / B 退出 / B′ 留区显示「已压缩」，当前 B′）及留区时长（当前按该 agent 的 TTL 下界，可改 5 分钟档）
			return {
				promptCacheWarmthAnchorAt: dispatchObservation.observedAtMs,
				promptCacheWarmthAnchorSource: "manual_compaction_replaced_main_conversation_without_follow_up_request",
				...(dispatchObservation.mainAgentConversationContextTokenCountAfterCompactionReportedByHarness !== undefined
					? {
							mainAgentConversationContextTokenCountAfterCompactionReportedByHarness:
								dispatchObservation.mainAgentConversationContextTokenCountAfterCompactionReportedByHarness,
						}
					: {}),
			};
		}
		if (dispatchObservation) {
			return {
				promptCacheWarmthAnchorAt: dispatchObservation.observedAtMs,
				promptCacheWarmthAnchorSource:
					dispatchObservation.evidenceKind === "cursor_agent_output_cache_reference_estimate" ||
					dispatchObservation.evidenceKind ===
						"main_agent_conversation_request_processing_cache_reference_estimate"
						? dispatchObservation.evidenceKind
						: "main_agent_conversation_model_request_dispatch_observation",
			};
		}
	} else if (cacheReferenceObservation != null) {
		return {
			promptCacheWarmthAnchorAt: cacheReferenceObservation.observedAtMs,
			promptCacheWarmthAnchorSource: "cursor_agent_output_cache_reference_estimate",
		};
	}
	return null;
}

// 模式 ① 的排序键：三个「人或对话真正碰过它」的时刻取最大。刻意**不**用 card.updatedAt——
// 列自动流转移列也会推进它，打开一个列滞后的项目时会一次性把一批卡顶上来。
// 已迁出的墓碑卡另算迁出时刻：迁走是用户发起的一次处置，刚迁走的卡应当落在近期窗口里、排在前面。
export function resolveMostRecentlyTouchedAtForCrossProjectTaskSwitcherEntry(
	entry: Pick<
		RuntimeCrossProjectTaskSwitcherEntry,
		| "lastConversationProgressObservation"
		| "lastEffectiveAgentConversationActivityObservation"
		| "taskConversationSessionActivityObservations"
		| "lastOpenedByUserAt"
		| "taskDescriptionLastUpdatedAt"
		| "taskPeerInstanceOwnershipTransfer"
	>,
): number {
	return Math.max(
		resolveAggregatedTaskConversationActivityObservation(entry)?.observation.observedAtMs ?? 0,
		entry.lastOpenedByUserAt ?? 0,
		entry.taskDescriptionLastUpdatedAt,
		isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry)
			? (entry.taskPeerInstanceOwnershipTransfer?.lastChangedAtEpochMs ?? 0)
			: 0,
	);
}

// 取景判据由服务端投影与前端扩展快照合并共用。置顶和 agent 回合可越过时间窗；
// 其余所有阶段（包括 Backlog 与内部列名 trash 对应的 Done）统一按最近触达限定范围。
// 停止生成不是对话推进，不能让旧任务因会话恢复重新进入 Recent。
export function isTaskCardWithinCrossProjectTaskSwitcherActivityScope(
	entry: Pick<
		RuntimeCrossProjectTaskSwitcherEntry,
		| "startupBlocker"
		| "interruption"
		| "agentProcessStartedAt"
		| "taskShelvingState"
		| "pinnedToTaskPinboardAt"
		| "columnId"
		| "turnOwner"
		| "agentResponseGenerationStopped"
		| "lastConversationProgressObservation"
		| "lastEffectiveAgentConversationActivityObservation"
		| "taskConversationSessionActivityObservations"
		| "lastAgentConversationUserHandoffObservation"
		| "lastOpenedByUserAt"
		| "taskDescriptionLastUpdatedAt"
		| "taskEditorCreationAgentStartupProgress"
		| "taskPeerInstanceOwnershipTransfer"
	>,
	activityHorizonStartAt: number,
): boolean {
	// 已迁出卡不进 Pinned／Shelved／Running（见 assignCrossProjectTaskSwitcherSections），只按 Recent 的时间窗：
	// 迁出前留下的置顶、搁置或 agent 回合不能让它永远留在广播里（7 天窗口外界面本来就看不到它）。
	if (isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry)) {
		return resolveMostRecentlyTouchedAtForCrossProjectTaskSwitcherEntry(entry) >= activityHorizonStartAt;
	}
	if (entry.taskShelvingState?.isShelved || entry.pinnedToTaskPinboardAt !== null) {
		return true;
	}
	if (entry.turnOwner === "agent") {
		return true;
	}
	if (entry.taskEditorCreationAgentStartupProgress) return true;
	if (
		entry.startupBlocker === "claude_workspace_trust" &&
		(entry.columnId === "in_progress" || entry.columnId === "review")
	) {
		if (
			!entry.interruption ||
			(entry.interruption.observedAtMs ?? entry.agentProcessStartedAt ?? 0) >= activityHorizonStartAt
		)
			return true;
	}
	return resolveMostRecentlyTouchedAtForCrossProjectTaskSwitcherEntry(entry) >= activityHorizonStartAt;
}

// 「按时间排」的分组（Recent，以及统一视图 Stage 分组的各阶段）共用的排序键：
// - Recently touched：max(综合对话推进, 我最后打开, Description 编辑)；
// - Conversation progress：看归属该卡的全部会话综合对话推进，没有记录的为 -∞（排在末尾，再按 Description 更新时间倒序）。
export function resolveTimeOrderedSectionOrderingKeyAt(
	entry: Pick<
		RuntimeCrossProjectTaskSwitcherEntry,
		| "lastConversationProgressObservation"
		| "lastEffectiveAgentConversationActivityObservation"
		| "taskConversationSessionActivityObservations"
		| "lastOpenedByUserAt"
		| "taskDescriptionLastUpdatedAt"
		| "taskPeerInstanceOwnershipTransfer"
	>,
	orderingMode: CrossProjectTaskSwitcherRemainingSectionOrderingMode,
): number {
	return orderingMode === "most_recent_conversation_progress_only"
		? (resolveAggregatedTaskConversationActivityObservation(entry)?.observation.observedAtMs ??
				Number.NEGATIVE_INFINITY)
		: resolveMostRecentlyTouchedAtForCrossProjectTaskSwitcherEntry(entry);
}

function compareEntriesByTimeOrderedSectionOrderingKeyDescendingWithDescriptionFallbackThenStableKey(
	left: CrossProjectTaskSwitcherRemainingEntryInProject,
	right: CrossProjectTaskSwitcherRemainingEntryInProject,
): number {
	if (right.remainingSectionOrderingKeyAt !== left.remainingSectionOrderingKeyAt) {
		// 不用减法：两侧都是 -∞ 时差为 NaN。
		return right.remainingSectionOrderingKeyAt > left.remainingSectionOrderingKeyAt ? 1 : -1;
	}
	// 只有 Conversation progress 的无记录条目使用 -∞。保留它们落在有记录任务之后的语义，
	// 再按 Description 更新时间排序；最近打开和创建时间均不参与兜底。
	if (left.remainingSectionOrderingKeyAt === Number.NEGATIVE_INFINITY) {
		const descriptionLastUpdatedAtDifference =
			right.entry.taskDescriptionLastUpdatedAt - left.entry.taskDescriptionLastUpdatedAt;
		if (descriptionLastUpdatedAtDifference !== 0) {
			return descriptionLastUpdatedAtDifference;
		}
	}
	return buildCrossProjectTaskSwitcherEntryKey(left.workspaceId, left.entry.taskId).localeCompare(
		buildCrossProjectTaskSwitcherEntryKey(right.workspaceId, right.entry.taskId),
	);
}

// 按时间排的分组统一入口：附上排序键后倒序排列，同一时刻按 Description 更新时间（仅无记录者）与稳定键兜底。
export function sortEntriesByTimeOrderedSectionOrdering<TEntry extends CrossProjectTaskSwitcherEntryInProject>(
	entries: readonly TEntry[],
	orderingMode: CrossProjectTaskSwitcherRemainingSectionOrderingMode,
): (TEntry & { remainingSectionOrderingKeyAt: number })[] {
	return entries
		.map((entryInProject) => ({
			...entryInProject,
			remainingSectionOrderingKeyAt: resolveTimeOrderedSectionOrderingKeyAt(entryInProject.entry, orderingMode),
		}))
		.sort(compareEntriesByTimeOrderedSectionOrderingKeyDescendingWithDescriptionFallbackThenStableKey);
}

function assignRemainingSection(
	remainingCandidates: readonly CrossProjectTaskSwitcherEntryInProject[],
	input: AssignCrossProjectTaskSwitcherSectionsInput,
): CrossProjectTaskSwitcherRemainingSection {
	const activityHorizonStartAt =
		input.remainingSectionActivityHorizonMs === null
			? Number.NEGATIVE_INFINITY
			: input.nowMs - input.remainingSectionActivityHorizonMs;
	const selectedStageFilters = input.selectedRecentTaskStageFilters ?? [];
	const entries = remainingCandidates.filter(({ entry }) => {
		if (resolveMostRecentlyTouchedAtForCrossProjectTaskSwitcherEntry(entry) < activityHorizonStartAt) {
			return false;
		}
		return (
			selectedStageFilters.length === 0 ||
			selectedStageFilters.some((stageFilter) => {
				if (stageFilter === "in_progress_and_review") {
					return entry.columnId === "in_progress" || entry.columnId === "review";
				}
				return entry.columnId === (stageFilter === "done" ? "trash" : stageFilter);
			})
		);
	});
	return {
		orderingMode: input.remainingSectionOrderingMode,
		entries: sortEntriesByTimeOrderedSectionOrdering(entries, input.remainingSectionOrderingMode),
	};
}

// 「已迁出」分组的成员：已迁出的墓碑卡，加上统一看板里看得到已激活接续卡的来源卡（显示上补成已迁出）。
// 两种分组（Action / Stage）共用这一步，再各自处理其余条目。
export function partitionCrossProjectTaskSwitcherEntriesShownOnlyAsMovedOutToPeerInstance(
	entriesInProjects: readonly CrossProjectTaskSwitcherEntryInProject[],
	options: {
		localPersistentKanbanInstanceId?: string | null;
		displayNameByPeerKanbanInstanceId?: ReadonlyMap<string, string>;
		peerClaimSuccessorEvidenceEntriesInProjects?: readonly CrossProjectTaskSwitcherEntryInProject[];
	},
): {
	movedOutToPeerInstanceEntries: CrossProjectTaskSwitcherEntryInProject[];
	otherEntries: CrossProjectTaskSwitcherEntryInProject[];
} {
	const localPersistentKanbanInstanceId = options.localPersistentKanbanInstanceId ?? null;
	const activePeerClaimSuccessorsBySupersededSourceKey =
		collectActivePeerClaimSuccessorsBySupersededSourceTaskIncarnationKey(
			(options.peerClaimSuccessorEvidenceEntriesInProjects ?? entriesInProjects).map(({ workspaceId, entry }) => ({
				workspaceId,
				taskId: entry.taskId,
				createdAt: entry.createdAt,
				taskPeerInstanceOwnershipTransfer: entry.taskPeerInstanceOwnershipTransfer,
			})),
			localPersistentKanbanInstanceId,
		);
	const movedOutToPeerInstanceEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const otherEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	for (const entryInProject of entriesInProjects) {
		const { workspaceId, entry } = entryInProject;
		if (isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry)) {
			movedOutToPeerInstanceEntries.push(entryInProject);
			continue;
		}
		const activePeerClaimSuccessor = activePeerClaimSuccessorsBySupersededSourceKey.get(
			formatTaskIncarnationKeyInUnifiedBoard(workspaceId, entry.taskId, entry.createdAt),
		);
		if (!activePeerClaimSuccessor) {
			otherEntries.push(entryInProject);
			continue;
		}
		// 来源卡在显示上补成已迁出（「已迁到 X」、跳往接续卡），见 projectPeerTaskReleaseImplied…。
		const impliedRelease = projectPeerTaskReleaseImpliedByActiveClaimSuccessor(
			entry.taskPeerInstanceOwnershipTransfer,
			activePeerClaimSuccessor,
			localPersistentKanbanInstanceId,
			options.displayNameByPeerKanbanInstanceId,
		);
		movedOutToPeerInstanceEntries.push(
			impliedRelease
				? { ...entryInProject, entry: { ...entry, taskPeerInstanceOwnershipTransfer: impliedRelease } }
				: entryInProject,
		);
	}
	// 刚迁走的在前；同一时刻按稳定键兜底。
	movedOutToPeerInstanceEntries.sort(
		(left, right) =>
			(right.entry.taskPeerInstanceOwnershipTransfer?.lastChangedAtEpochMs ?? 0) -
				(left.entry.taskPeerInstanceOwnershipTransfer?.lastChangedAtEpochMs ?? 0) ||
			buildCrossProjectTaskSwitcherEntryKey(left.workspaceId, left.entry.taskId).localeCompare(
				buildCrossProjectTaskSwitcherEntryKey(right.workspaceId, right.entry.taskId),
			),
	);
	return { movedOutToPeerInstanceEntries, otherEntries };
}

// 置顶区（与主分组重复）：最近置顶的在前。两种分组共用。
export function compareCrossProjectTaskSwitcherPinnedEntriesByPinnedAtDescendingThenStableKey(
	left: CrossProjectTaskSwitcherEntryInProject,
	right: CrossProjectTaskSwitcherEntryInProject,
): number {
	return (
		(right.entry.pinnedToTaskPinboardAt ?? 0) - (left.entry.pinnedToTaskPinboardAt ?? 0) ||
		buildCrossProjectTaskSwitcherEntryKey(left.workspaceId, left.entry.taskId).localeCompare(
			buildCrossProjectTaskSwitcherEntryKey(right.workspaceId, right.entry.taskId),
		)
	);
}

// 搁置区：最近改变搁置状态的在前。两种分组共用。
export function compareCrossProjectTaskSwitcherShelvedEntriesByLastChangedAtDescendingThenStableKey(
	left: CrossProjectTaskSwitcherEntryInProject,
	right: CrossProjectTaskSwitcherEntryInProject,
): number {
	return (
		(right.entry.taskShelvingState?.lastChangedAt ?? 0) - (left.entry.taskShelvingState?.lastChangedAt ?? 0) ||
		buildCrossProjectTaskSwitcherEntryKey(left.workspaceId, left.entry.taskId).localeCompare(
			buildCrossProjectTaskSwitcherEntryKey(right.workspaceId, right.entry.taskId),
		)
	);
}

export function assignCrossProjectTaskSwitcherSections(
	input: AssignCrossProjectTaskSwitcherSectionsInput,
): CrossProjectTaskSwitcherSections {
	const shelvedEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const pinnedEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const runningEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const automaticRecoveryWaitingEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const ownedBackgroundWorkWaitingEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const interruptedEntries: CrossProjectTaskSwitcherEntryInProject[] = [];
	const promptCacheWarmAwaitingUserEntries: CrossProjectTaskSwitcherPromptCacheWarmEntryInProject[] = [];
	const remainingCandidates: CrossProjectTaskSwitcherEntryInProject[] = [];
	// 已迁出的墓碑卡（及已有接续卡的来源卡）优先于搁置、也不进 Pinned（同单项目看板与 Pinboard），只进「已迁出」。
	const { movedOutToPeerInstanceEntries, otherEntries } =
		partitionCrossProjectTaskSwitcherEntriesShownOnlyAsMovedOutToPeerInstance(input.entriesInProjects, input);
	for (const entryInProject of otherEntries) {
		const { entry } = entryInProject;
		if (entry.taskShelvingState?.isShelved) {
			shelvedEntries.push(entryInProject);
			continue;
		}
		if (entry.pinnedToTaskPinboardAt !== null) {
			pinnedEntries.push(entryInProject);
		}
		if (
			entry.columnId !== "trash" &&
			(entry.liveness === "retrying" ||
				isAutomaticAgentFailureContinuationWaiting(entry.automaticAgentFailureContinuation))
		) {
			automaticRecoveryWaitingEntries.push(entryInProject);
			continue;
		}
		if (entry.ownedBackgroundWorkWaitingStatus) {
			ownedBackgroundWorkWaitingEntries.push(entryInProject);
			continue;
		}
		if (
			isCrossProjectTaskSwitcherEntryRunning(entry, input.nowMs) ||
			isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry, entryInProject.workspaceId)
		) {
			runningEntries.push(entryInProject);
			continue;
		}
		if (isAwaitingWorkspaceTrust(entry) || isCrossProjectTaskSwitcherEntryInterruptedMidWork(entry)) {
			interruptedEntries.push(entryInProject);
			continue;
		}
		if (
			entry.interruption?.kind === "idle_reclaimed" ||
			!isTaskCardBoardColumnEligibleForPromptCacheWarmAwaitingUserSection(entry.columnId)
		) {
			// 非 In progress / Review 的任务不进 Cache warm，交给 Recent 的统一时间窗与阶段筛选。
			remainingCandidates.push(entryInProject);
			continue;
		}
		const promptCacheWarmthEstimate = estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn(
			entry,
			input.nowMs,
			input.promptCacheRetentionMeasuredLowerBoundByAgentId,
		);
		if (promptCacheWarmthEstimate) {
			promptCacheWarmAwaitingUserEntries.push({ ...entryInProject, promptCacheWarmthEstimate });
			continue;
		}
		remainingCandidates.push(entryInProject);
	}
	pinnedEntries.sort(compareCrossProjectTaskSwitcherPinnedEntriesByPinnedAtDescendingThenStableKey);
	// Running 内三层保序：活跃运行中（含合法后台等待）在前 → 准备启动居中 → 静默（≥15m 无有效推进）沉底；
	// 同层内仍按回合开始时刻升序与稳定键兜底，不随 spinner 输出抖动。
	runningEntries.sort((left, right) => {
		const leftStarting = isCrossProjectTaskSwitcherEntryPreparingAgentStartup(left.entry, left.workspaceId);
		const rightStarting = isCrossProjectTaskSwitcherEntryPreparingAgentStartup(right.entry, right.workspaceId);
		const leftQuiet = !leftStarting && resolveRunningTaskEntryQuietState(left.entry, input.nowMs).isQuiet;
		const rightQuiet = !rightStarting && resolveRunningTaskEntryQuietState(right.entry, input.nowMs).isQuiet;
		const leftTier = leftQuiet ? 2 : leftStarting ? 1 : 0;
		const rightTier = rightQuiet ? 2 : rightStarting ? 1 : 0;
		if (leftTier !== rightTier) return leftTier - rightTier;
		if (leftStarting && rightStarting) {
			const difference =
				(left.entry.taskEditorCreationAgentStartupProgress?.acceptedAtEpochMs ?? 0) -
				(right.entry.taskEditorCreationAgentStartupProgress?.acceptedAtEpochMs ?? 0);
			if (difference !== 0) return difference;
		}
		return compareRunningSectionEntriesByCurrentAgentTurnStartAscendingThenStableKey(left, right);
	});
	// Interrupted 内按最近触达倒序排列（刚被打断的任务在最前面），同一时刻按稳定键兜底。
	interruptedEntries.sort(
		(left, right) =>
			resolveMostRecentlyTouchedAtForCrossProjectTaskSwitcherEntry(right.entry) -
				resolveMostRecentlyTouchedAtForCrossProjectTaskSwitcherEntry(left.entry) ||
			buildCrossProjectTaskSwitcherEntryKey(left.workspaceId, left.entry.taskId).localeCompare(
				buildCrossProjectTaskSwitcherEntryKey(right.workspaceId, right.entry.taskId),
			),
	);
	// 最快失效的排最前；同一失效时刻按键兜底。
	promptCacheWarmAwaitingUserEntries.sort(
		(left, right) =>
			left.promptCacheWarmthEstimate.promptCacheExpectedExpiryAt -
				right.promptCacheWarmthEstimate.promptCacheExpectedExpiryAt ||
			buildCrossProjectTaskSwitcherEntryKey(left.workspaceId, left.entry.taskId).localeCompare(
				buildCrossProjectTaskSwitcherEntryKey(right.workspaceId, right.entry.taskId),
			),
	);
	shelvedEntries.sort(compareCrossProjectTaskSwitcherShelvedEntriesByLastChangedAtDescendingThenStableKey);
	return {
		shelvedEntries,
		pinnedEntries,
		runningEntries,
		automaticRecoveryWaitingEntries,
		ownedBackgroundWorkWaitingEntries,
		interruptedEntries,
		promptCacheWarmAwaitingUserEntries,
		remainingSection: assignRemainingSection(remainingCandidates, input),
		movedOutToPeerInstanceEntries,
	};
}
