import {
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
	formatTaskIncarnationKeyInUnifiedBoard,
	isCrossProjectTaskSwitcherEntryRunning,
	resolveRunningTaskEntryQuietState,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { isParkedAwaitingDispatchedBackgroundWork, resolveSessionFacets } from "@runtime-session-activity";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { TaskCardCornerStatusIndicators } from "@/components/task-card-corner-status-indicators";
import { useSharedCoarseClockTimestampMs } from "@/hooks/use-shared-coarse-clock";
import type {
	RuntimeCrossProjectTaskSwitcherEntry,
	RuntimeTaskConversationSessionActivityObservation,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import type { BoardColumnId } from "@/types";

// 按投影快照共用一次索引；每张标准卡都要核对所属后台等待，不能在每个角标里扫描整个看板。
const entriesBySnapshot = new WeakMap<
	readonly CrossProjectTaskSwitcherEntryInProject[],
	Map<string, RuntimeCrossProjectTaskSwitcherEntry>
>();
function indexEntries(entries: readonly CrossProjectTaskSwitcherEntryInProject[]) {
	const cached = entriesBySnapshot.get(entries);
	if (cached) return cached;
	const index = new Map<string, RuntimeCrossProjectTaskSwitcherEntry>();
	for (const { workspaceId, entry } of entries) {
		index.set(formatTaskIncarnationKeyInUnifiedBoard(workspaceId, entry.taskId, entry.createdAt), entry);
	}
	entriesBySnapshot.set(entries, index);
	return index;
}

/** 只让角标消费通知上下文，避免通知变化使整张卡片重新执行。 */
export function TaskCardCornerStatusIndicatorsFromRuntimeState({
	taskId,
	createdAt,
	isPinned,
	pinReason,
	workspaceId,
	columnId,
	sessionSummary,
	taskConversationSessionActivityObservations,
}: {
	taskId: string;
	createdAt: number;
	isPinned: boolean;
	pinReason?: string | null;
	workspaceId: string | null;
	columnId: BoardColumnId | null;
	sessionSummary: RuntimeTaskSessionSummary | undefined;
	taskConversationSessionActivityObservations?: RuntimeTaskConversationSessionActivityObservation[];
}) {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const nowMs = useSharedCoarseClockTimestampMs();
	const resolvedWorkspaceId = workspaceId ?? host?.currentProjectId;
	const entryKey = resolvedWorkspaceId ? buildCrossProjectTaskSwitcherEntryKey(resolvedWorkspaceId, taskId) : null;
	const viewingSystemModel = host?.viewingSystemModel;
	const hasUnreadHandoffNotification = Boolean(
		entryKey &&
			(viewingSystemModel
				? viewingSystemModel.unreadHandoffEntryKeys.has(entryKey)
				: host?.notificationLogByWorkspaceId[resolvedWorkspaceId ?? ""]?.some(
						(entry) => entry.taskId === taskId && entry.visitedAt === null,
					) || host?.peerUnreadHandoffTaskIdsByWorkspaceId?.[resolvedWorkspaceId ?? ""]?.includes(taskId)),
	);
	// 与跨项目行共用静默阈值和后台等待豁免，优先用本卡主会话与全会话推进证据。
	const projectedEntry =
		resolvedWorkspaceId && viewingSystemModel?.entriesInProjects
			? indexEntries(viewingSystemModel.entriesInProjects).get(
					formatTaskIncarnationKeyInUnifiedBoard(resolvedWorkspaceId, taskId, createdAt),
				)
			: undefined;
	const entry =
		sessionSummary && columnId
			? {
					...resolveSessionFacets(sessionSummary),
					taskId,
					columnId,
					createdAt,
					agentProcessStartedAt: sessionSummary.startedAt,
					agentResponseGenerationTurnStarted: sessionSummary.agentResponseGenerationTurnStarted,
					lastEffectiveAgentConversationActivityObservation:
						sessionSummary.lastEffectiveAgentConversationActivityObservation,
					lastConversationProgressObservation: sessionSummary.lastConversationProgressObservation,
					automaticAgentFailureContinuation: sessionSummary.automaticAgentFailureContinuation,
					activeBackgroundWork: sessionSummary.activeBackgroundWork,
					ownedBackgroundWorkWaitingStatus: projectedEntry?.ownedBackgroundWorkWaitingStatus,
					isParkedAwaitingDispatchedBackgroundWork: isParkedAwaitingDispatchedBackgroundWork(sessionSummary),
					taskConversationSessionActivityObservations,
				}
			: projectedEntry;
	const isAgentRunning = Boolean(
		columnId && columnId !== "trash" && entry && isCrossProjectTaskSwitcherEntryRunning(entry, nowMs),
	);
	return (
		<TaskCardCornerStatusIndicators
			workspaceId={resolvedWorkspaceId ?? null}
			taskId={taskId}
			createdAt={createdAt}
			isPinned={isPinned}
			pinReason={pinReason}
			isAgentRunning={isAgentRunning}
			isAgentQuiet={isAgentRunning && entry && resolveRunningTaskEntryQuietState(entry, nowMs).isQuiet}
			hasUnreadHandoffNotification={hasUnreadHandoffNotification}
		/>
	);
}
