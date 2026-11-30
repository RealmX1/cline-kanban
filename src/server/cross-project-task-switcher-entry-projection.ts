import { collectTaskConversationSessionActivityObservations } from "../core/agent-conversation-activity-observation";
import type {
	RuntimeBoardCard,
	RuntimeBoardColumnId,
	RuntimeBoardData,
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeOwnedBackgroundWorkWaitingStatus,
	TaskCommandExecutionRecord,
	TaskEditorCreationSubmissionStatus,
} from "../core/api-contract";
import { resolveTaskDescriptionLastUpdatedAt } from "../core/backlog-task-description-last-updated-ordering";
import {
	isCrossProjectTaskSwitcherEntryPreparingAgentStartup,
	isTaskCardWithinCrossProjectTaskSwitcherActivityScope,
} from "../core/cross-project-recently-active-task-switcher-section-assignment";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import {
	buildTaskActivityDetailFromBoardCardAndTaskSessionFacts,
	resolveCurrentMainConversationTaskSessionFactsWithVerifiedCardOwnership,
	type TaskSessionFactsForCrossProjectTaskViews,
} from "./in-progress-task-detail-projection";

// 跨项目「最近活跃任务」切换面板的条目投影（docs/context-cross-project-recently-active-task-switcher.md）。
//
// 取景（哪些卡进 projects_updated 广播）的判据在 core 的 isTaskCardWithinCrossProjectTaskSwitcherActivityScope——
// 前端合并「显示更早」快照时用同一判据剔除已失效条目，故不在这里另写一份。
// 全 review 列有几百张卡，不设时间窗的话每 150ms 一次的广播会背着它们全量跑。时间窗外的卡由「显示更早」按需查询。
//
// 纯函数：无 I/O，now 由调用方注入。

function buildCrossProjectTaskSwitcherEntryFromBoardCard(
	card: RuntimeBoardCard,
	columnId: RuntimeBoardColumnId,
	sessionFacts: TaskSessionFactsForCrossProjectTaskViews | undefined,
	lastOpenedByUserAt: number | null,
): RuntimeCrossProjectTaskSwitcherEntry {
	return {
		...buildTaskActivityDetailFromBoardCardAndTaskSessionFacts(card, sessionFacts),
		columnId,
		taskShelvingState: card.taskShelvingState,
		userTurnKind: sessionFacts?.userTurnKind ?? null,
		isParkedAwaitingDispatchedBackgroundWork: sessionFacts?.isParkedAwaitingDispatchedBackgroundWork ?? false,
		codexNativeTurnVerificationPending: sessionFacts?.codexNativeTurnVerificationPending ?? undefined,
		taskDescriptionLastUpdatedAt: resolveTaskDescriptionLastUpdatedAt(card),
		lastOpenedByUserAt,
		pinnedToTaskPinboardAt: card.pinnedToTaskPinboardAt ?? null,
		taskPinboardPinReason: card.taskPinboardPinReason ?? null,
		lastMainAgentConversationModelRequestDispatchObservation:
			sessionFacts?.lastMainAgentConversationModelRequestDispatchObservation ?? null,
		agentProcessStartedAt: sessionFacts?.agentProcessStartedAt ?? null,
		agentSessionHasNoEstablishedAcpConnection: sessionFacts?.agentSessionHasNoEstablishedAcpConnection ?? false,
		baseRef: card.baseRef,
		...(card.worktreeMode ? { worktreeMode: card.worktreeMode } : {}),
		...(card.taskPeerInstanceOwnershipTransfer
			? { taskPeerInstanceOwnershipTransfer: card.taskPeerInstanceOwnershipTransfer }
			: {}),
	};
}

type OwnedBackgroundWorkWaitingProjectionExecution = Pick<
	TaskCommandExecutionRecord,
	| "taskId"
	| "taskIncarnationCreatedAtEpochMs"
	| "originatingConversationSessionId"
	| "originatingNativeSessionId"
	| "originatingRuntimeSessionIncarnationId"
	| "requiresOriginatingSessionBinding"
	| "parkOwned"
	| "revokedAtEpochMs"
	| "launchState"
	| "businessDisposition"
>;

function resolveOwnedBackgroundWorkWaitingStatus(
	card: RuntimeBoardCard,
	mainSessionId: string,
	facts: TaskSessionFactsForCrossProjectTaskViews | undefined,
	executionsById: ReadonlyMap<string, OwnedBackgroundWorkWaitingProjectionExecution> | undefined,
): RuntimeOwnedBackgroundWorkWaitingStatus | undefined {
	if (facts?.turnOwner !== "agent" || !facts.isParkedAwaitingDispatchedBackgroundWork) return undefined;
	const ownedExecutions = (facts.stoppedMainTurnOwnedCommandExecutionIds ?? [])
		.map((executionId) => executionsById?.get(executionId))
		.filter(
			(record): record is OwnedBackgroundWorkWaitingProjectionExecution =>
				record != null &&
				record.taskId === card.id &&
				record.taskIncarnationCreatedAtEpochMs === card.createdAt &&
				record.originatingConversationSessionId === mainSessionId &&
				record.originatingNativeSessionId === facts.nativeSessionId &&
				(!record.requiresOriginatingSessionBinding ||
					record.originatingRuntimeSessionIncarnationId ===
						facts.ownedBackgroundWaitRuntimeSessionIncarnationId) &&
				record.parkOwned &&
				record.revokedAtEpochMs === null,
		);
	if (ownedExecutions.some((record) => record.businessDisposition === "machine_evidence_pending"))
		return "waiting_for_machine_evidence";
	if (ownedExecutions.some((record) => record.launchState === "running" || record.launchState === "launching"))
		return "background_execution_running";
	if (ownedExecutions.some((record) => record.launchState === "unknown" || record.launchState === "registered"))
		return "waiting_for_machine_evidence";
	if (ownedExecutions.length > 0) return "waiting_for_result_continuation";
	return undefined;
}

export function collectCrossProjectTaskSwitcherEntriesFromBoard(input: {
	board: RuntimeBoardData;
	sessionFactsByTaskId: ReadonlyMap<string, TaskSessionFactsForCrossProjectTaskViews>;
	lastOpenedByUserAtByTaskId: ReadonlyMap<string, number>;
	nowMs: number;
	activityHorizonMs: number;
	executionsById?: ReadonlyMap<string, OwnedBackgroundWorkWaitingProjectionExecution>;
	taskEditorCreationAgentStartupProgressByTaskId?: ReadonlyMap<string, TaskEditorCreationSubmissionStatus>;
	// 已迁到另一台实例的墓碑卡（只读，迁移后的卡在对方实例上）是否产出条目。界面的广播与「显示更早」要带上：
	// Recent 选了「已迁出」筛选时才显示，其余分组一律不收（section-assignment）。CLI 的全项目分组查询不带，
	// 输出与以前一致。
	includesCardsMovedOutToPeerInstance?: boolean;
}): RuntimeCrossProjectTaskSwitcherEntry[] {
	const activityHorizonStartAt = input.nowMs - input.activityHorizonMs;
	const entries: RuntimeCrossProjectTaskSwitcherEntry[] = [];
	// 同一广播按 owner 只分组一次；避免每张卡都重新扫描全部 session。
	const sessionActivityFactsByOwningCardId = new Map<
		string,
		Array<TaskSessionFactsForCrossProjectTaskViews & { taskId: string }>
	>();
	for (const [taskId, facts] of input.sessionFactsByTaskId) {
		const owningCardId = facts.taskConversationSessionMetadata?.workspaceTaskId ?? taskId;
		const group = sessionActivityFactsByOwningCardId.get(owningCardId) ?? [];
		group.push({ taskId, ...facts });
		sessionActivityFactsByOwningCardId.set(owningCardId, group);
	}
	for (const column of input.board.columns) {
		for (const card of column.cards) {
			if (!input.includesCardsMovedOutToPeerInstance && isTaskCardMovedOutToPeerInstance(card)) continue;
			const mainSessionId = resolveMainTaskConversationSessionId(card);
			const mainSessionFacts = resolveCurrentMainConversationTaskSessionFactsWithVerifiedCardOwnership(
				card,
				input.sessionFactsByTaskId,
			);
			const entry = buildCrossProjectTaskSwitcherEntryFromBoardCard(
				card,
				column.id,
				mainSessionFacts,
				input.lastOpenedByUserAtByTaskId.get(card.id) ?? null,
			);
			const sessionActivityFacts = sessionActivityFactsByOwningCardId.get(card.id) ?? [];
			const startupProgress = input.taskEditorCreationAgentStartupProgressByTaskId?.get(card.id);
			if (
				startupProgress &&
				!card.mostRecentlyLaunchedAgentSessionAgentId &&
				isCrossProjectTaskSwitcherEntryPreparingAgentStartup({
					...entry,
					taskEditorCreationAgentStartupProgress: startupProgress,
				})
			)
				entry.taskEditorCreationAgentStartupProgress = startupProgress;
			const ownedBackgroundWorkWaitingStatus =
				column.id === "trash"
					? undefined
					: resolveOwnedBackgroundWorkWaitingStatus(card, mainSessionId, mainSessionFacts, input.executionsById);
			if (ownedBackgroundWorkWaitingStatus)
				entry.ownedBackgroundWorkWaitingStatus = ownedBackgroundWorkWaitingStatus;
			entry.taskConversationSessionActivityObservations = collectTaskConversationSessionActivityObservations(
				card,
				mainSessionFacts && !sessionActivityFacts.some((facts) => facts.taskId === mainSessionId)
					? [...sessionActivityFacts, { taskId: mainSessionId, ...mainSessionFacts }]
					: sessionActivityFacts,
			);
			if (isTaskCardWithinCrossProjectTaskSwitcherActivityScope(entry, activityHorizonStartAt)) {
				entries.push(entry);
			}
		}
	}
	return entries;
}
