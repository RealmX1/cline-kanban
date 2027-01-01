import {
	resolveLastAgentConversationPromptCacheReferenceObservation,
	resolveLastAgentConversationUserHandoffObservation,
} from "@runtime-agent-conversation-activity-observation";
import {
	type CrossProjectTaskSwitcherEntryInProject,
	type CrossProjectTaskSwitcherPromptCacheWarmthEstimate,
	isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { isTaskCardMainSessionNeverSuccessfullyLaunched } from "@runtime-session-activity";
import type { ViewingSystemSectionId } from "@runtime-viewing-system-task-section-grouping";
import { type ReactElement, type ReactNode, useCallback, useRef } from "react";

import { BacklogTaskCreationTime } from "@/components/backlog-task-creation-time";
import {
	type CrossProjectTaskSwitcherFullTaskCardInListExpansionState,
	CrossProjectTaskSwitcherFullTaskCardInListExpansionToggleButton,
} from "@/components/detail-panels/cross-project-recently-active-task-switcher-full-task-card-in-list-expansion-toggle-button";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { CrossProjectTaskSwitcherRowPromptCacheWarmthPill } from "@/components/detail-panels/cross-project-recently-active-task-switcher-task-row-prompt-cache-warmth-pill";
import { CrossProjectTaskSwitcherAgentStartupProgressStatusNotice } from "@/components/detail-panels/cross-project-task-switcher-agent-startup-progress-status-notice";
import { CrossProjectTaskSwitcherRowAgentAndTitle } from "@/components/detail-panels/cross-project-task-switcher-row-agent-and-title";
import { CrossProjectTaskSwitcherRowSummaryMetadata } from "@/components/detail-panels/cross-project-task-switcher-row-summary-metadata";
import { hasTaskInterruptionNotice, TaskInterruptionNotice } from "@/components/detail-panels/task-interruption-notice";
import { TaskCardPeerInstanceOwnershipTransferNotice } from "@/components/peer-task-claim/task-card-peer-instance-ownership-transfer-notice";
import { TaskCardActionToolbar } from "@/components/task-card-action-toolbar";
import { TaskCardBody, type TaskCardBodyCrossProjectTaskSwitcherRowElements } from "@/components/task-card-body";
import { TaskCardBodyVisualDensityProvider } from "@/components/task-card-body-visual-density-context";
import { buildTaskCardBusinessProps, type TaskCardActionHandlerBundle } from "@/components/task-card-business-props";
import { selectPreferredTaskConversationSessionActivityObservations } from "@/components/task-conversation-session-activity-description";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { useCallbackRefHandingOffInListExpansionToggleKeyboardFocusWhenElementIsRemoved } from "@/hooks/use-cross-project-task-switcher-row-in-list-expansion-toggle-keyboard-focus-handoff";
import type { TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher } from "@/hooks/use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher";
import { useTaskCardSnapshotOfOtherProjectForCrossProjectTaskSwitcherRowExpansion } from "@/hooks/use-task-card-snapshot-of-other-project-for-cross-project-task-switcher-row-expansion";
import type { RuntimeAgentId, RuntimeTaskSessionSummary } from "@/runtime/types";
import { findCardSelection } from "@/state/board-state";
import { useTaskCardActionCommandKindInFlight } from "@/stores/task-card-action-commands-in-flight-store";
import type { BoardData } from "@/types";
import {
	parseRemoteProjectId,
	presentTaskCardWithPeerTaskReleaseKnownFromCrossProjectEntry,
} from "@/utils/peer-task-claim-card-presentation";

// hover 展开与固定展开的行共用的卡框几何：零内边距、无边框，描边用 ring（box-shadow，不占布局）。这样卡体的
// px-2 py-1.5 正好落在精简行 pl-2 py-1.5 的位置上，三态之间标题首行不动。颜色由行按形态给。
export const CROSS_PROJECT_TASK_SWITCHER_FULL_TASK_CARD_FRAME_GEOMETRY_CLASS_NAME = "rounded-md p-0";

/**
 * 当前项目的卡在浏览器里已有完整数据（带 overlay 的 board、推流的 session summary）与 Focus View 同一套动作；
 * 展开行直接用它们，与 This project 里那张卡逐字一致。
 */
export interface CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion {
	currentProjectDisplayedBoard: BoardData;
	currentProjectTaskSessions: Record<string, RuntimeTaskSessionSummary>;
	currentProjectTaskCardActionHandlers: TaskCardActionHandlerBundle;
	currentProjectWorkspacePath: string | null;
}

/**
 * 完整卡片所在的那一行：精简行上有、卡体本身没有的信息（并进卡体，见 TaskCardBodyCrossProjectTaskSwitcherRowElements），
 * 以及这一行的激活与展开开关。
 */
export interface CrossProjectTaskSwitcherFullTaskCardRowContext {
	// 未显式传入项目名时，共享摘要从现有项目上下文补齐。
	projectName: string | null;
	sectionId?: ViewingSystemSectionId;
	promptCacheWarmthEstimate?: CrossProjectTaskSwitcherPromptCacheWarmthEstimate;
	nowMs: number;
	inListExpansionState: CrossProjectTaskSwitcherFullTaskCardInListExpansionState;
	onToggleInListExpansion: () => void;
	// hover 展开且指针还在这一行上：卡体第一帧就以 hover 态呈现（见 TaskCardBodyCrossProjectTaskSwitcherRowElements）。
	isPresentedAsHoveredFromFirstFrame: boolean;
	// 与点这一行的精简行同一个函数：卡体任何非按钮位置的单击都调它，不走卡体自己的列级单击语义；缺省表示被动聚焦副本。
	onActivateRow?: () => void;
	focusedTaskSourcePositionReturnAction?: ReactNode;
}

function buildTaskCardBodyCrossProjectTaskSwitcherRowElements(
	rowContext: CrossProjectTaskSwitcherFullTaskCardRowContext,
	entryInProject: CrossProjectTaskSwitcherEntryInProject,
	currentProjectId: string | null,
): TaskCardBodyCrossProjectTaskSwitcherRowElements {
	return {
		projectName: rowContext.projectName,
		isKeptExpandedInList: rowContext.inListExpansionState === "kept_expanded_in_list",
		isPassiveRowWithoutActivation: rowContext.onActivateRow === undefined,
		interruptionNotice:
			rowContext.sectionId !== "peer_moved_out" && hasTaskInterruptionNotice(entryInProject.entry)
				? entryInProject
				: undefined,
		statusNotices: <CrossProjectTaskSwitcherAgentStartupProgressStatusNotice entryInProject={entryInProject} />,
		summaryMetadata: (
			<CrossProjectTaskSwitcherRowSummaryMetadata
				entryInProject={entryInProject}
				currentProjectId={currentProjectId}
				projectName={rowContext.projectName}
				nowMs={rowContext.nowMs}
				sectionId={rowContext.sectionId}
				promptCacheWarmthEstimate={rowContext.promptCacheWarmthEstimate}
			/>
		),
		promptCacheWarmthPill: rowContext.promptCacheWarmthEstimate ? (
			<CrossProjectTaskSwitcherRowPromptCacheWarmthPill
				promptCacheWarmthEstimate={rowContext.promptCacheWarmthEstimate}
				nowMs={rowContext.nowMs}
			/>
		) : null,
		inListExpansionToggle: (
			<>
				{rowContext.focusedTaskSourcePositionReturnAction}
				<CrossProjectTaskSwitcherFullTaskCardInListExpansionToggleButton
					expansionState={rowContext.inListExpansionState}
					onToggleInListExpansion={rowContext.onToggleInListExpansion}
				/>
			</>
		),
		isPresentedAsHoveredFromFirstFrame: rowContext.isPresentedAsHoveredFromFirstFrame,
		longRunningProgressDigest: entryInProject.entry.longRunningProgressDigest ?? null,
	};
}

/**
 * 卡体还拿不到（其他项目的快照在读 / 读失败 / 卡已不在 board 上）时的兜底：先画与精简行同一个首行，提示放在下面，
 * 标题不整行消失；展开开关仍在右上角同一坐标；点它与点精简行同一结果。首行同时是「打开任务」的键盘入口
 * （Enter / Space），与卡体标题一致。快照到了换成卡体时，键盘焦点若在这里的开关或首行上就交给卡体对应入口。
 */
function ExpandedTaskCardUnavailableFallback({
	entryInProject,
	currentProjectId,
	rowContext,
	children,
}: {
	entryInProject: CrossProjectTaskSwitcherEntryInProject;
	currentProjectId: string | null;
	rowContext: CrossProjectTaskSwitcherFullTaskCardRowContext;
	children: ReactNode;
}): ReactElement {
	const fallbackElementRefHandingOffToggleKeyboardFocus =
		useCallbackRefHandingOffInListExpansionToggleKeyboardFocusWhenElementIsRemoved(true);
	const fallbackElementRef = useRef<HTMLDivElement | null>(null);
	const attachFallbackElement = useCallback(
		(element: HTMLDivElement | null) => {
			fallbackElementRef.current = element;
			fallbackElementRefHandingOffToggleKeyboardFocus(element);
		},
		[fallbackElementRefHandingOffToggleKeyboardFocus],
	);
	const hasRowActivation = rowContext.onActivateRow !== undefined;
	return (
		<div
			ref={attachFallbackElement}
			data-cross-project-task-switcher-full-task-card-unavailable-fallback=""
			className={cn(
				"group/fallback relative rounded-md px-2 py-1.5 hover:bg-surface-3",
				hasRowActivation ? "cursor-pointer" : "cursor-default",
			)}
			onClick={
				hasRowActivation
					? (event) => {
							if ((event.target as HTMLElement | null)?.closest("button")) {
								return;
							}
							rowContext.onActivateRow?.();
						}
					: undefined
			}
		>
			<div className="min-w-0 [@media(hover:none),(pointer:coarse)]:pr-11">
				<CrossProjectTaskSwitcherRowSummaryMetadata
					entryInProject={entryInProject}
					currentProjectId={currentProjectId}
					projectName={rowContext.projectName}
					nowMs={rowContext.nowMs}
					sectionId={rowContext.sectionId}
					promptCacheWarmthEstimate={rowContext.promptCacheWarmthEstimate}
				/>
				{/* 块级包一层不改首行几何；单击仍由外层统一处理（这一层不是 <button>，closest("button") 不拦）。 */}
				<div
					role={hasRowActivation ? "button" : undefined}
					tabIndex={hasRowActivation ? 0 : undefined}
					data-cross-project-task-switcher-full-task-card-unavailable-fallback-open-task-keyboard-entry={
						hasRowActivation ? "" : undefined
					}
					className={cn(
						hasRowActivation &&
							"rounded-sm focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent",
					)}
					onKeyDown={
						hasRowActivation
							? (event) => {
									if (event.key === "Enter" || event.key === " ") {
										event.preventDefault();
										rowContext.onActivateRow?.();
									}
								}
							: undefined
					}
				>
					<CrossProjectTaskSwitcherRowAgentAndTitle entry={entryInProject.entry} />
				</div>
			</div>
			<div data-task-card-status-notices="" className="mt-1 flex flex-wrap gap-1 empty:hidden">
				<CrossProjectTaskSwitcherAgentStartupProgressStatusNotice entryInProject={entryInProject} />
				{rowContext.sectionId !== "peer_moved_out" ? (
					<TaskInterruptionNotice entryInProject={entryInProject} />
				) : null}
				{/* 「已迁出」条目读不到卡（来源设备离线、读失败）时，仍按条目里的迁出状态给出「已迁到 X」与跳往接续卡。 */}
				{isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entryInProject.entry) ? (
					<TaskCardPeerInstanceOwnershipTransferNotice
						card={{
							id: entryInProject.entry.taskId,
							createdAt: entryInProject.entry.createdAt,
							taskPeerInstanceOwnershipTransfer: entryInProject.entry.taskPeerInstanceOwnershipTransfer,
						}}
						workspaceId={entryInProject.workspaceId}
						readOnly
					/>
				) : null}
			</div>
			{entryInProject.entry.columnId === "backlog" ? (
				<BacklogTaskCreationTime createdAt={entryInProject.entry.createdAt} />
			) : null}
			<div className="mt-1 flex items-center gap-1.5 text-xs text-text-tertiary">{children}</div>
			<TaskCardActionToolbar
				sourceCardAnchorElementRef={fallbackElementRef}
				isSourceCardInteractionActive={rowContext.isPresentedAsHoveredFromFirstFrame}
				isCompactTaskRow
				actionToolbarRightInsetPx={4}
			>
				{rowContext.focusedTaskSourcePositionReturnAction}
				<CrossProjectTaskSwitcherFullTaskCardInListExpansionToggleButton
					expansionState={rowContext.inListExpansionState}
					onToggleInListExpansion={rowContext.onToggleInListExpansion}
				/>
			</TaskCardActionToolbar>
		</div>
	);
}

function CurrentProjectExpandedTaskCard({
	entryInProject,
	currentProjectTaskCards,
	defaultAgentId,
	rowContext,
}: {
	entryInProject: CrossProjectTaskSwitcherEntryInProject;
	currentProjectTaskCards: CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion;
	defaultAgentId: RuntimeAgentId | null;
	rowContext: CrossProjectTaskSwitcherFullTaskCardRowContext;
}): ReactElement {
	const { workspaceId, entry } = entryInProject;
	const selection = findCardSelection(currentProjectTaskCards.currentProjectDisplayedBoard, entry.taskId);
	if (!selection || entry.createdAt !== selection.card.createdAt) {
		return (
			<ExpandedTaskCardUnavailableFallback
				entryInProject={entryInProject}
				currentProjectId={workspaceId}
				rowContext={rowContext}
			>
				This task is no longer on the board.
			</ExpandedTaskCardUnavailableFallback>
		);
	}
	return (
		<TaskCardBody
			taskCardWorkspaceIdForCrossProjectGitMetadataPolling={workspaceId}
			{...buildTaskCardBusinessProps({
				card: presentTaskCardWithPeerTaskReleaseKnownFromCrossProjectEntry(selection.card, entry),
				columnId: selection.column.id,
				taskSessions: currentProjectTaskCards.currentProjectTaskSessions,
				handlers: currentProjectTaskCards.currentProjectTaskCardActionHandlers,
				onActivateCard: rowContext.onActivateRow,
				workspacePath: currentProjectTaskCards.currentProjectWorkspacePath,
				defaultAgentId,
			})}
			// 覆盖 buildTaskCardBusinessProps 的列级单击（backlog = 卡体自己的编辑框）：与点精简行同一结果。
			onClick={rowContext.onActivateRow}
			renderRole="expanded_card_copy_in_cross_project_task_switcher_row"
			crossProjectTaskSwitcherRowElementsMergedIntoCardCopy={buildTaskCardBodyCrossProjectTaskSwitcherRowElements(
				rowContext,
				entryInProject,
				workspaceId,
			)}
		/>
	);
}

function transferPhase(transfer: CrossProjectTaskSwitcherEntryInProject["entry"]["taskPeerInstanceOwnershipTransfer"]) {
	return transfer && "phase" in transfer ? transfer.phase : undefined;
}

function OtherProjectExpandedTaskCard({
	entryInProject,
	currentProjectId,
	otherProjectWorkspacePath,
	defaultAgentId,
	buildTaskCardActionHandlerBundleForOtherProjectTaskCard,
	rowContext,
}: {
	entryInProject: CrossProjectTaskSwitcherEntryInProject;
	currentProjectId: string | null;
	otherProjectWorkspacePath: string | null;
	defaultAgentId: RuntimeAgentId | null;
	buildTaskCardActionHandlerBundleForOtherProjectTaskCard: TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher["buildTaskCardActionHandlerBundleForOtherProjectTaskCard"];
	rowContext: CrossProjectTaskSwitcherFullTaskCardRowContext;
}): ReactElement {
	const { workspaceId, entry } = entryInProject;
	const entryRefreshKey = JSON.stringify(entry);
	const loadState = useTaskCardSnapshotOfOtherProjectForCrossProjectTaskSwitcherRowExpansion({
		workspaceId,
		taskId: entry.taskId,
		createdAt: entry.createdAt,
		// 变化只触发补读，不打断同一代任务的在途请求。
		entryRefreshKey,
	});
	const taskCardActionCommandKindInFlight = useTaskCardActionCommandKindInFlight(workspaceId, entry.taskId);
	switch (loadState.otherProjectTaskCardSnapshotLoadStatus) {
		case "loading":
			return (
				<ExpandedTaskCardUnavailableFallback
					entryInProject={entryInProject}
					currentProjectId={currentProjectId}
					rowContext={rowContext}
				>
					<Spinner size={12} />
					Loading task…
				</ExpandedTaskCardUnavailableFallback>
			);
		case "task_card_not_found":
			return (
				<ExpandedTaskCardUnavailableFallback
					entryInProject={entryInProject}
					currentProjectId={currentProjectId}
					rowContext={rowContext}
				>
					This task is no longer on its board.
				</ExpandedTaskCardUnavailableFallback>
			);
		case "failed":
			return (
				<ExpandedTaskCardUnavailableFallback
					entryInProject={entryInProject}
					currentProjectId={currentProjectId}
					rowContext={rowContext}
				>
					{`Could not load the task: ${loadState.failureMessage}`}
				</ExpandedTaskCardUnavailableFallback>
			);
		case "loaded": {
			const { taskCardSnapshot } = loadState;
			const isCurrentForEntryRefreshKey = loadState.loadedForEntryRefreshKey === entryRefreshKey;
			const taskCard = presentTaskCardWithPeerTaskReleaseKnownFromCrossProjectEntry(
				taskCardSnapshot.taskCard,
				entryInProject.entry,
			);
			// 目录中未加载项目的用量可能已按转录纠偏，原始磁盘快照不能覆盖它。
			const liveSummary = taskCardSnapshot.taskSessionSummaryLiveInRuntimeProcessMemory;
			const snapshotMainSessionSummary =
				liveSummary ?? taskCardSnapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile ?? undefined;
			// 进行中的活动更新不妨碍显示卡片，但过期快照不能恢复已失效的操作。
			if (
				!isCurrentForEntryRefreshKey &&
				((snapshotMainSessionSummary?.nativePlanDecisionId ?? undefined) !== entry.nativePlanDecisionId ||
					taskCardSnapshot.boardColumnIdContainingTaskCard !== entry.columnId ||
					Boolean(taskCardSnapshot.taskCard.taskShelvingState?.isShelved) !==
						Boolean(entry.taskShelvingState?.isShelved) ||
					taskCard.taskPeerInstanceOwnershipTransfer?.role !== entry.taskPeerInstanceOwnershipTransfer?.role ||
					transferPhase(taskCard.taskPeerInstanceOwnershipTransfer) !==
						transferPhase(entry.taskPeerInstanceOwnershipTransfer) ||
					(entry.columnId === "backlog" &&
						entry.backlogTaskHasLaunchHistory === true &&
						isTaskCardMainSessionNeverSuccessfullyLaunched(taskCard, snapshotMainSessionSummary)))
			) {
				return (
					<ExpandedTaskCardUnavailableFallback
						entryInProject={entryInProject}
						currentProjectId={currentProjectId}
						rowContext={rowContext}
					>
						{loadState.refreshFailure ? (
							`Could not load the task: ${loadState.refreshFailure}`
						) : (
							<>
								<Spinner size={12} />
								Loading task…
							</>
						)}
					</ExpandedTaskCardUnavailableFallback>
				);
			}
			const resolvedSessionActivityObservations = selectPreferredTaskConversationSessionActivityObservations(
				taskCardSnapshot.taskConversationSessionActivityObservations,
				entryInProject.entry.taskConversationSessionActivityObservations,
				{ preferSnapshotOnTie: isCurrentForEntryRefreshKey },
			);
			const usesSnapshotObservations =
				taskCardSnapshot.taskConversationSessionActivityObservations !== undefined &&
				resolvedSessionActivityObservations !== undefined &&
				resolvedSessionActivityObservations.length ===
					taskCardSnapshot.taskConversationSessionActivityObservations.length &&
				resolvedSessionActivityObservations.every(
					(item, index) => item === taskCardSnapshot.taskConversationSessionActivityObservations?.[index],
				);
			const entryInProjectForCard: CrossProjectTaskSwitcherEntryInProject = usesSnapshotObservations
				? {
						...entryInProject,
						entry: {
							...entryInProject.entry,
							taskConversationSessionActivityObservations: resolvedSessionActivityObservations,
							...(liveSummary && isCurrentForEntryRefreshKey
								? {
										contextUsage: liveSummary.contextUsage,
										lastAgentConversationPromptCacheReferenceObservation:
											resolveLastAgentConversationPromptCacheReferenceObservation(liveSummary),
									}
								: {}),
							// 与快照的会话列表保持同源，避免旧目录条目顶层的原主交棒时间错挂到快照中的新主会话。
							lastAgentConversationUserHandoffObservation: snapshotMainSessionSummary
								? resolveLastAgentConversationUserHandoffObservation(snapshotMainSessionSummary)
								: null,
						},
					}
				: entryInProject;
			return (
				<TaskCardBody
					{...buildTaskCardBusinessProps({
						card: taskCard,
						taskConversationSessionActivityObservations: resolvedSessionActivityObservations,
						columnId: taskCardSnapshot.boardColumnIdContainingTaskCard,
						sessionSummary: snapshotMainSessionSummary,
						handlers: buildTaskCardActionHandlerBundleForOtherProjectTaskCard({
							workspaceId,
							taskCard,
							boardColumnIdContainingTaskCard: taskCardSnapshot.boardColumnIdContainingTaskCard,
							taskCardActionCommandKindInFlight,
						}),
						onActivateCard: rowContext.onActivateRow,
						workspacePath: otherProjectWorkspacePath,
						defaultAgentId,
					})}
					// 覆盖 buildTaskCardBusinessProps 的列级单击（backlog = 卡体自己的编辑框）：与点精简行同一结果。
					onClick={rowContext.onActivateRow}
					renderRole="expanded_card_copy_in_cross_project_task_switcher_row"
					taskCardOwnedByOtherProjectWorkspaceId={workspaceId}
					crossProjectTaskSwitcherRowElementsMergedIntoCardCopy={buildTaskCardBodyCrossProjectTaskSwitcherRowElements(
						rowContext,
						entryInProjectForCard,
						currentProjectId,
					)}
				/>
			);
		}
	}
}

/**
 * All projects 面板里一行的完整卡片（hover 时悬浮、用户固定展开时替换精简行）：与 This project
 * 同一个紧凑 `TaskCardBody`、同一套 stage 门控（buildTaskCardBusinessProps）与同一组服务端卡片动作。
 * 当前项目读浏览器里的 board；其他项目按需读服务端。
 *
 * 自己提供紧凑密度：面板也挂在过渡外壳里（那里没有 Focus View 左栏的密度 provider），完整卡片必须恒为紧凑行，
 * 首行几何才与精简行对得上。
 */
export function CrossProjectRecentlyActiveTaskSwitcherTaskRowExpandedTaskCard({
	entryInProject,
	currentProjectId,
	currentProjectTaskCards,
	otherProjectWorkspacePath,
	defaultAgentId,
	buildTaskCardActionHandlerBundleForOtherProjectTaskCard,
	rowContext,
}: {
	entryInProject: CrossProjectTaskSwitcherEntryInProject;
	currentProjectId: string | null;
	// 没有（跨项目打开在途的过渡外壳里）时当前项目的行也按其他项目处理：读服务端、不带 overlay。
	currentProjectTaskCards: CurrentProjectTaskCardsForCrossProjectTaskSwitcherRowExpansion | null;
	otherProjectWorkspacePath: string | null;
	defaultAgentId: RuntimeAgentId | null;
	buildTaskCardActionHandlerBundleForOtherProjectTaskCard: TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher["buildTaskCardActionHandlerBundleForOtherProjectTaskCard"];
	rowContext: CrossProjectTaskSwitcherFullTaskCardRowContext;
}): ReactElement {
	// 远端项目卡片未指定 Agent 且尚未启动会话时，只取所属设备通告的默认 Agent（未知则为 null），
	// 绝不把本机默认 Agent 套在远端项目行上；本机项目仍沿用传入的 defaultAgentId。
	const viewingSystemHost = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const projectForEntry = viewingSystemHost?.projects.find((project) => project.id === entryInProject.workspaceId);
	const isRemoteProjectEntry =
		Boolean(parseRemoteProjectId(entryInProject.workspaceId)) || Boolean(projectForEntry?.owningPeerKanbanInstance);
	const resolvedDefaultAgentId: RuntimeAgentId | null = isRemoteProjectEntry
		? (projectForEntry?.owningPeerKanbanInstance?.defaultAgentId ?? null)
		: defaultAgentId;
	return (
		<TaskCardBodyVisualDensityProvider value="compact_row_in_focus_view_left_column">
			<div className="min-w-0" data-testid="cross-project-task-switcher-full-task-card">
				{entryInProject.workspaceId === currentProjectId && currentProjectTaskCards ? (
					<CurrentProjectExpandedTaskCard
						entryInProject={entryInProject}
						currentProjectTaskCards={currentProjectTaskCards}
						defaultAgentId={resolvedDefaultAgentId}
						rowContext={rowContext}
					/>
				) : (
					<OtherProjectExpandedTaskCard
						entryInProject={entryInProject}
						currentProjectId={currentProjectId}
						otherProjectWorkspacePath={otherProjectWorkspacePath}
						defaultAgentId={resolvedDefaultAgentId}
						buildTaskCardActionHandlerBundleForOtherProjectTaskCard={
							buildTaskCardActionHandlerBundleForOtherProjectTaskCard
						}
						rowContext={rowContext}
					/>
				)}
			</div>
		</TaskCardBodyVisualDensityProvider>
	);
}
