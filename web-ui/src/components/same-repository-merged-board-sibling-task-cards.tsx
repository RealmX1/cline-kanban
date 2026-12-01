import { createContext, type ReactElement, useContext, useEffect, useMemo, useRef } from "react";

import { BoardCard } from "@/components/board-card";
import type { SameRepositoryMergedBoardViewControlsModel } from "@/components/same-repository-merged-board-view-controls";
import { TaskCardBody, type TaskCardBusinessProps } from "@/components/task-card-body";
import { buildTaskCardBusinessProps, type TaskCardActionHandlerBundle } from "@/components/task-card-business-props";
import type { TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher } from "@/hooks/use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher";
import type { RuntimeAgentId } from "@/runtime/types";
import type { SameRepositorySiblingTaskCard } from "@/state/same-repository-merged-board";
import { useTaskCardActionCommandKindInFlight } from "@/stores/task-card-action-commands-in-flight-store";
import type { BoardCard as BoardCardModel, BoardColumnId } from "@/types";

// 同源项目合成看板里「兄弟卡」（组里其他设备上的卡）的渲染（9256f 第二轮）。
//
// 合成列里兄弟卡的 id 是复合 ID（见 state/same-repository-merged-board.ts）。两条宿主链（主看板 board-column、
// Focus View column-context-panel）与置顶板遇到这样的卡时改用这里的组件：卡体拿原卡（真实任务号），动作用按卡、按
// workspace 的那一套（与 All projects 面板里其他项目的卡同一组服务端卡片动作与确认框）；拖拽与 DOM 身份用复合 ID。
// 所属设备此刻不可操作（读不到、只读、协议不一致）时只读：不给动作、不可拖。

export interface SameRepositoryMergedBoardSiblingTaskCardsContextValue {
	siblingTaskCardsByMergedId: ReadonlyMap<string, SameRepositorySiblingTaskCard>;
	nonDraggableMergedTaskCardIds: ReadonlySet<string>;
	// 只在「已迁出」组里显示的卡（已有接续卡的来源卡），宿主做 display groups 时传入。
	cardIdsDisplayedAsMovedOutToPeerInstance?: ReadonlySet<string>;
	buildTaskCardActionHandlerBundleForOtherProjectTaskCard: TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher["buildTaskCardActionHandlerBundleForOtherProjectTaskCard"];
	// 单击非 Backlog 的兄弟卡：打开它（切到那台设备上的项目，合成看板以它为当前项目继续显示同一组卡）。
	onActivateSiblingTaskCard: (sibling: SameRepositorySiblingTaskCard) => void;
	// 兄弟卡的卡片动作结束（在途 → 无）：立即重读那台设备的看板，不等下一次轮询。
	onSiblingTaskCardActionSettled: (workspaceId: string) => void;
	defaultAgentId: RuntimeAgentId | null;
	// 排序切换与设备筛选（主看板与 Focus View 的 SameRepositoryMergedBoardViewControls 读它）。
	viewControls: SameRepositoryMergedBoardViewControlsModel | null;
}

const SameRepositoryMergedBoardSiblingTaskCardsContext =
	createContext<SameRepositoryMergedBoardSiblingTaskCardsContextValue | null>(null);

export const SameRepositoryMergedBoardSiblingTaskCardsProvider =
	SameRepositoryMergedBoardSiblingTaskCardsContext.Provider;

export function useSameRepositoryMergedBoardSiblingTaskCards(): SameRepositoryMergedBoardSiblingTaskCardsContextValue | null {
	return useContext(SameRepositoryMergedBoardSiblingTaskCardsContext);
}

// 合成列里这张卡若是兄弟卡，返回它的来源信息；主成员的卡与不在合成看板里时返回 null。
export function useSameRepositorySiblingTaskCardOf(
	card: Pick<BoardCardModel, "id">,
): SameRepositorySiblingTaskCard | null {
	return useContext(SameRepositoryMergedBoardSiblingTaskCardsContext)?.siblingTaskCardsByMergedId.get(card.id) ?? null;
}

export function useSameRepositorySiblingTaskCardBusinessProps(input: {
	sibling: SameRepositorySiblingTaskCard;
	columnId: BoardColumnId;
	selected?: boolean;
}): TaskCardBusinessProps {
	const { sibling, columnId, selected = false } = input;
	const context = useContext(SameRepositoryMergedBoardSiblingTaskCardsContext);
	// 只取 context 里稳定的回调（组合 hook 用 ref 保持引用不变）：context 值随合成看板每次重算而换，若整体作依赖，
	// 兄弟卡的业务 props 会跟着当前项目的每次推送失效。
	const buildHandlers = context?.buildTaskCardActionHandlerBundleForOtherProjectTaskCard;
	const onActivateSiblingTaskCard = context?.onActivateSiblingTaskCard;
	const onSiblingTaskCardActionSettled = context?.onSiblingTaskCardActionSettled;
	const defaultAgentId = context?.defaultAgentId ?? null;
	const taskCardActionCommandKindInFlight = useTaskCardActionCommandKindInFlight(
		sibling.workspaceId,
		sibling.taskCard.id,
	);
	const previousInFlightRef = useRef(taskCardActionCommandKindInFlight);
	useEffect(() => {
		if (previousInFlightRef.current && !taskCardActionCommandKindInFlight) {
			onSiblingTaskCardActionSettled?.(sibling.workspaceId);
		}
		previousInFlightRef.current = taskCardActionCommandKindInFlight;
	}, [onSiblingTaskCardActionSettled, sibling.workspaceId, taskCardActionCommandKindInFlight]);
	return useMemo(() => {
		const handlers: TaskCardActionHandlerBundle =
			sibling.isReadOnly || !buildHandlers
				? {}
				: withoutPermanentDeletionOnAnotherKanbanInstance(
						sibling,
						buildHandlers({
							workspaceId: sibling.workspaceId,
							taskCard: sibling.taskCard,
							boardColumnIdContainingTaskCard: sibling.boardColumnId,
							taskCardActionCommandKindInFlight,
						}),
					);
		return buildTaskCardBusinessProps({
			card: sibling.taskCard,
			columnId,
			sessionSummary: sibling.sessionSummary,
			taskSessions: sibling.taskSessions,
			selected,
			handlers,
			onActivateCard: onActivateSiblingTaskCard ? () => onActivateSiblingTaskCard(sibling) : undefined,
			workspacePath: sibling.workspacePath,
			defaultAgentId,
		});
	}, [
		buildHandlers,
		columnId,
		defaultAgentId,
		onActivateSiblingTaskCard,
		selected,
		sibling,
		taskCardActionCommandKindInFlight,
	]);
}

// 永久删除不对来访实例开放（对端必然拒绝）：其他设备上的兄弟卡不给删除入口。本机的兄弟项目照常。
function withoutPermanentDeletionOnAnotherKanbanInstance(
	sibling: SameRepositorySiblingTaskCard,
	handlers: TaskCardActionHandlerBundle,
): TaskCardActionHandlerBundle {
	if (sibling.device.kind !== "peer") return handlers;
	const { onDeleteTask: _deletionIsNotOpenToVisitingInstances, ...rest } = handlers;
	return rest;
}

// 合成列里可拖的兄弟卡（主看板与 Focus View 展开的列表）。Draggable 的 index 由宿主按合成列连续给出。
export function SameRepositorySiblingMemberBoardCard({
	sibling,
	mergedTaskCardId,
	columnId,
	index,
	selected,
	compactRowWithExpandableDetails,
}: {
	sibling: SameRepositorySiblingTaskCard;
	mergedTaskCardId: string;
	columnId: BoardColumnId;
	index: number;
	selected?: boolean;
	compactRowWithExpandableDetails?: boolean;
}): ReactElement {
	const context = useContext(SameRepositoryMergedBoardSiblingTaskCardsContext);
	const businessProps = useSameRepositorySiblingTaskCardBusinessProps({ sibling, columnId, selected });
	return (
		<BoardCard
			{...businessProps}
			index={index}
			compactRowWithExpandableDetails={compactRowWithExpandableDetails}
			draggableId={mergedTaskCardId}
			isDragDisabled={sibling.isReadOnly || (context?.nonDraggableMergedTaskCardIds.has(mergedTaskCardId) ?? false)}
			taskCardOwnedByOtherProjectWorkspaceId={sibling.workspaceId}
		/>
	);
}

// 不可拖的兄弟卡本体（Focus View 折叠分段里留存的焦点卡 peek）。
export function SameRepositorySiblingMemberTaskCardPeek({
	sibling,
	mergedTaskCardId,
	columnId,
	selected,
}: {
	sibling: SameRepositorySiblingTaskCard;
	mergedTaskCardId: string;
	columnId: BoardColumnId;
	selected?: boolean;
}): ReactElement {
	const businessProps = useSameRepositorySiblingTaskCardBusinessProps({ sibling, columnId, selected });
	return (
		<TaskCardBody
			{...businessProps}
			taskCardOwnedByOtherProjectWorkspaceId={sibling.workspaceId}
			canonicalDomIdentityTaskKey={mergedTaskCardId}
		/>
	);
}

// 置顶板里兄弟卡的分身。跳回本体卡用复合 ID（本体在合成列里的 DOM 身份）；编辑置顶原因交给那台设备上的卡。
export function SameRepositorySiblingMemberPinnedTaskCardCopy({
	sibling,
	mergedTaskCardId,
	columnId,
	columnTitle,
	selected,
	compactRowWithExpandableDetails,
	onRevealCanonicalCardInItsStage,
}: {
	sibling: SameRepositorySiblingTaskCard;
	mergedTaskCardId: string;
	columnId: BoardColumnId;
	columnTitle: string;
	selected?: boolean;
	compactRowWithExpandableDetails?: boolean;
	onRevealCanonicalCardInItsStage: (taskId: string) => void;
}): ReactElement {
	const businessProps = useSameRepositorySiblingTaskCardBusinessProps({ sibling, columnId, selected });
	const onRequestPinToTaskPinboard = businessProps.onRequestPinToTaskPinboard;
	return (
		<TaskCardBody
			{...businessProps}
			compactRowWithExpandableDetails={compactRowWithExpandableDetails}
			renderRole="pinned_card_copy_in_task_pinboard"
			stageDisplayNameForTaskPinboardCopy={columnTitle}
			onNavigateToCanonicalCardInItsStage={() => onRevealCanonicalCardInItsStage(mergedTaskCardId)}
			onEditTaskPinboardPinReason={
				onRequestPinToTaskPinboard ? () => onRequestPinToTaskPinboard(sibling.taskCard.id) : undefined
			}
			taskCardOwnedByOtherProjectWorkspaceId={sibling.workspaceId}
		/>
	);
}

// 列级批量动作（Start all、永久删除已结案）在合成看板上只作用于当前打开的这台设备上的卡。
export type PrimaryMemberColumnBatchActionUnavailableReason =
	| "column_empty"
	| "only_cards_of_other_devices"
	| "current_device_hidden_by_device_filter";

export interface PrimaryMemberColumnBatchActionScope {
	unavailableReason: PrimaryMemberColumnBatchActionUnavailableReason | null;
	// 列里同时有其他设备的卡时附在提示后面的范围说明；不在合成看板上时为空串。
	scopeNote: string;
}

export function usePrimaryMemberColumnBatchActionScope(
	cards: readonly Pick<BoardCardModel, "id">[],
): PrimaryMemberColumnBatchActionScope {
	const context = useContext(SameRepositoryMergedBoardSiblingTaskCardsContext);
	if (!context) return { unavailableReason: cards.length === 0 ? "column_empty" : null, scopeNote: "" };
	// 当前设备被设备筛选隐藏：列里看不到它的卡（正聚焦而保留的那张除外），批量动作却会作用于它的全部卡，禁用。
	if (context.viewControls?.devices.some((device) => device.isPrimary && device.isHidden)) {
		return { unavailableReason: "current_device_hidden_by_device_filter", scopeNote: "" };
	}
	const primaryMemberCardCount = cards.filter((card) => !context.siblingTaskCardsByMergedId.has(card.id)).length;
	if (primaryMemberCardCount === 0) {
		return { unavailableReason: cards.length === 0 ? "column_empty" : "only_cards_of_other_devices", scopeNote: "" };
	}
	return {
		unavailableReason: null,
		scopeNote: primaryMemberCardCount !== cards.length ? "（只作用于当前打开的这台设备上的卡）" : "",
	};
}

export function describePrimaryMemberColumnBatchActionTitle(
	scope: PrimaryMemberColumnBatchActionScope,
	titles: { available: string; empty: string },
): string {
	switch (scope.unavailableReason) {
		case null:
			return `${titles.available}${scope.scopeNote}`;
		case "column_empty":
			return titles.empty;
		case "only_cards_of_other_devices":
			return "这一列只有其他设备上的卡；这个批量动作只作用于当前打开的这台设备";
		case "current_device_hidden_by_device_filter":
			return "当前打开的这台设备已被设备筛选隐藏；这个批量动作只作用于它的卡，先在筛选里显示它";
	}
}
