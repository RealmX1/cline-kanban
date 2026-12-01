import { resolveMainTaskConversationSessionSummary } from "@runtime-session-activity";
import { type ReactElement, type ReactNode, type RefObject, useEffect, useMemo, useRef } from "react";

import { ColumnContextPanel } from "@/components/detail-panels/column-context-panel";
import {
	type SameRepositoryMergedBoardSiblingTaskCardsContextValue,
	SameRepositoryMergedBoardSiblingTaskCardsProvider,
} from "@/components/same-repository-merged-board-sibling-task-cards";
import type { RuntimeAgentId, RuntimeTaskSessionSummary } from "@/runtime/types";
import { findCardSelection } from "@/state/board-state";
import {
	formatSameRepositorySiblingMergedTaskCardId,
	type SameRepositoryMergedBoard,
	type SameRepositorySiblingTaskCard,
} from "@/state/same-repository-merged-board";
import type { CardSelection } from "@/types";
import type { OwningKanbanInstanceDevice } from "@/utils/same-repository-projects-across-kanban-instances";

// Focus View 里从同源项目合成看板打开组里另一台设备的卡（9256f 第二轮）：切项目在途期间，过渡外壳的左栏继续显示
// 发起那一刻的合成任务列表，焦点挪到正在打开的那张卡上。列表冻结且只读：卡片动作、拖拽、排序与设备筛选都不给。
//
// 此刻 App 的当前项目已经是目标项目，所以旧主成员（发起时的当前项目）的卡也按「其他项目的卡」渲染：换成复合 ID、
// 显式带上它自己的 workspace 与设备。否则卡体会按当前项目（目标项目）去解析设备标识、虚线外框、贴纸与评论，同号
// 任务的内容会串过来。单击任一张卡都改为打开那一张。

export interface FrozenSameRepositoryMergedFocusViewTaskList {
	primaryWorkspaceId: string;
	primaryDevice: OwningKanbanInstanceDevice;
	groupWorkspaceIds: ReadonlySet<string>;
	selection: CardSelection;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	workspacePath: string | null;
	siblingTaskCardsByMergedId: ReadonlyMap<string, SameRepositorySiblingTaskCard>;
}

// 记下 Focus View 最近一次显示的合成任务列表。返回 ref：只在过渡外壳渲染时读取，记录本身不触发重渲染。
// 只记原料（引用），转换成只读列表推迟到真正显示的时候。
export function useFrozenSameRepositoryMergedFocusViewTaskList(input: {
	mergedBoard: SameRepositoryMergedBoard | null;
	selectedCardRenderedInFocusView: CardSelection | null;
	taskSessions: Record<string, RuntimeTaskSessionSummary>;
	workspacePath: string | null;
}): RefObject<FrozenSameRepositoryMergedFocusViewTaskList | null> {
	const { mergedBoard, selectedCardRenderedInFocusView, taskSessions, workspacePath } = input;
	const frozenRef = useRef<FrozenSameRepositoryMergedFocusViewTaskList | null>(null);
	useEffect(() => {
		if (!mergedBoard || !selectedCardRenderedInFocusView) return;
		const primaryDevice = mergedBoard.devices.find((device) => device.isPrimary)?.device;
		if (!primaryDevice) return;
		frozenRef.current = {
			primaryWorkspaceId: mergedBoard.primaryWorkspaceId,
			primaryDevice,
			groupWorkspaceIds: new Set(mergedBoard.devices.map((device) => device.workspaceId)),
			selection: { ...selectedCardRenderedInFocusView, allColumns: mergedBoard.board.columns },
			taskSessions,
			workspacePath,
			siblingTaskCardsByMergedId: mergedBoard.siblingTaskCardsByMergedId,
		};
	}, [mergedBoard, selectedCardRenderedInFocusView, taskSessions, workspacePath]);
	return frozenRef;
}

// 冻结列表只在「从它的主成员的 Focus View 发起」的跨项目打开里使用；之后从别处打开同组的卡（例如离开 Focus View、
// 去过别的项目之后再经搜索打开）照常显示加载态，不翻出很久以前的列表。
export function isFrozenSameRepositoryMergedFocusViewTaskListUsableForCrossProjectOpen(
	frozen: FrozenSameRepositoryMergedFocusViewTaskList | null,
	pendingOpen: { repoId: string; originFocusedTaskInProject: { repoId: string } | null },
): frozen is FrozenSameRepositoryMergedFocusViewTaskList {
	return (
		frozen?.groupWorkspaceIds.has(pendingOpen.repoId) === true &&
		pendingOpen.originFocusedTaskInProject?.repoId === frozen.primaryWorkspaceId
	);
}

function buildReadOnlyFrozenTaskList(frozen: FrozenSameRepositoryMergedFocusViewTaskList): {
	allColumns: CardSelection["allColumns"];
	siblingTaskCardsByMergedId: Map<string, SameRepositorySiblingTaskCard>;
} {
	const siblingTaskCardsByMergedId = new Map<string, SameRepositorySiblingTaskCard>();
	const allColumns = frozen.selection.allColumns.map((column) => ({
		...column,
		cards: column.cards.map((card) => {
			const sibling = frozen.siblingTaskCardsByMergedId.get(card.id);
			if (sibling) {
				siblingTaskCardsByMergedId.set(card.id, { ...sibling, isReadOnly: true });
				return card;
			}
			const mergedTaskCardId = formatSameRepositorySiblingMergedTaskCardId(frozen.primaryWorkspaceId, card.id);
			siblingTaskCardsByMergedId.set(mergedTaskCardId, {
				mergedTaskCardId,
				workspaceId: frozen.primaryWorkspaceId,
				taskCard: card,
				boardColumnId: column.id,
				sessionSummary: resolveMainTaskConversationSessionSummary(card, frozen.taskSessions) ?? undefined,
				taskSessions: frozen.taskSessions,
				workspacePath: frozen.workspacePath,
				device: frozen.primaryDevice,
				isReadOnly: true,
			});
			return { ...card, id: mergedTaskCardId };
		}),
	}));
	return { allColumns, siblingTaskCardsByMergedId };
}

export function SameRepositoryMergedFocusViewTaskListDuringCrossDeviceOpen({
	frozen,
	targetWorkspaceId,
	targetTaskId,
	sidebarVisibilityButton,
	onOpenTaskInProject,
	defaultAgentId,
}: {
	frozen: FrozenSameRepositoryMergedFocusViewTaskList;
	targetWorkspaceId: string;
	targetTaskId: string;
	sidebarVisibilityButton: ReactNode;
	onOpenTaskInProject: (workspaceId: string, taskId: string, expectedTaskIncarnationCreatedAtEpochMs?: number) => void;
	defaultAgentId: RuntimeAgentId | null;
}): ReactElement {
	const readOnlyTaskList = useMemo(() => buildReadOnlyFrozenTaskList(frozen), [frozen]);
	const readOnlyBoard = { columns: readOnlyTaskList.allColumns };
	const originTaskCardId = frozen.selection.card.id;
	const selection =
		findCardSelection(readOnlyBoard, formatSameRepositorySiblingMergedTaskCardId(targetWorkspaceId, targetTaskId)) ??
		findCardSelection(
			readOnlyBoard,
			frozen.siblingTaskCardsByMergedId.has(originTaskCardId)
				? originTaskCardId
				: formatSameRepositorySiblingMergedTaskCardId(frozen.primaryWorkspaceId, originTaskCardId),
		);
	const openSiblingTaskCard = (sibling: SameRepositorySiblingTaskCard) =>
		onOpenTaskInProject(sibling.workspaceId, sibling.taskCard.id, sibling.taskCard.createdAt);
	const readOnlySiblingTaskCardsContextValue: SameRepositoryMergedBoardSiblingTaskCardsContextValue = {
		siblingTaskCardsByMergedId: readOnlyTaskList.siblingTaskCardsByMergedId,
		nonDraggableMergedTaskCardIds: new Set(readOnlyTaskList.siblingTaskCardsByMergedId.keys()),
		buildTaskCardActionHandlerBundleForOtherProjectTaskCard: () => ({}),
		onActivateSiblingTaskCard: openSiblingTaskCard,
		onSiblingTaskCardActionSettled: () => {},
		defaultAgentId,
		viewControls: null,
	};
	if (!selection) return <div className="min-h-0 min-w-0 flex-1" />;
	return (
		<SameRepositoryMergedBoardSiblingTaskCardsProvider value={readOnlySiblingTaskCardsContextValue}>
			<ColumnContextPanel
				sidebarVisibilityButton={sidebarVisibilityButton}
				selection={selection}
				taskSessions={frozen.taskSessions}
				workspacePath={frozen.workspacePath}
				defaultAgentId={defaultAgentId}
				panelWidth="100%"
				onTaskDragEnd={() => {}}
				onCardSelect={(taskId) => {
					const sibling = readOnlyTaskList.siblingTaskCardsByMergedId.get(taskId);
					if (sibling) openSiblingTaskCard(sibling);
				}}
			/>
		</SameRepositoryMergedBoardSiblingTaskCardsProvider>
	);
}
