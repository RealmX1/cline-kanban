import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
	BacklogTaskCardBatchStartSelectionContextValue,
	BacklogTaskCardBatchStartSelectionGroup,
} from "@/components/backlog-task-card-batch-start-selection";
import type { SameRepositoryMergedBoardSiblingTaskCardsContextValue } from "@/components/same-repository-merged-board-sibling-task-cards";
import type { SameRepositoryMergedBoard, SameRepositorySiblingTaskCard } from "@/state/same-repository-merged-board";
import { isTaskCardDisplayedOutsideItsStage } from "@/state/task-board-display-groups";
import type { BoardCard, BoardData } from "@/types";
import { isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer } from "@/utils/peer-task-claim-card-presentation";

// 多选发起的选择状态（见 components/backlog-task-card-batch-start-selection.tsx）。由 App 唯一持有，主看板与
// Focus View 共用。可选的卡 = 当前显示的 Backlog 里能启动的卡（合成看板时含其他设备上可操作的卡；当前打开的是只读的
// 远端项目时，它的卡不可选）。
//
// 每个选择记下选中那一刻卡的代次（createdAt）：原卡被删、同号的新卡进了 Backlog 时，新卡不继承选择，确认时也不会被
// 发起。卡离开可选集合（被启动、移走、搁置、所在设备被筛掉或变只读、被另一台设备上的认领接续卡取代）即从选择里移除，
// 之后回来也不会自动恢复勾选。

type SelectableBacklogTaskCard =
	| { kind: "current_project"; taskCard: BoardCard }
	| { kind: "same_repository_sibling"; sibling: SameRepositorySiblingTaskCard };

const SINGLE_DEVICE_GROUP_KEY = "current_project";

function taskCardOfSelectable(selectable: SelectableBacklogTaskCard): BoardCard {
	return selectable.kind === "same_repository_sibling" ? selectable.sibling.taskCard : selectable.taskCard;
}

function isStartableBacklogTaskCard(taskCard: BoardCard): boolean {
	return (
		!isTaskCardDisplayedOutsideItsStage(taskCard) &&
		!isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(taskCard)
	);
}

export function useBacklogTaskCardBatchStartSelectionState(input: {
	isEnabled: boolean;
	// 换项目或换范围即清空选择。
	selectionScopeKey: string;
	currentProjectBoard: BoardData;
	sameRepositoryMergedBoard: SameRepositoryMergedBoard | null;
	sameRepositorySiblingTaskCards: SameRepositoryMergedBoardSiblingTaskCardsContextValue | null;
	// 当前打开的项目此刻只能看不能操作（只读的远端项目、所属设备离线或协议不一致）。
	isCurrentProjectReadOnly: boolean;
	startCurrentProjectBacklogTasks: (taskIds: string[]) => void;
}): {
	contextValue: BacklogTaskCardBatchStartSelectionContextValue | null;
	pendingConfirmationGroups: readonly BacklogTaskCardBatchStartSelectionGroup[] | null;
	confirmStartSelectedTaskCards: () => void;
	cancelStartSelectedTaskCards: () => void;
} {
	const {
		isEnabled,
		selectionScopeKey,
		currentProjectBoard,
		sameRepositoryMergedBoard,
		sameRepositorySiblingTaskCards,
		isCurrentProjectReadOnly,
		startCurrentProjectBacklogTasks,
	} = input;
	// 选择键 → 选中时卡的代次（createdAt）。
	const [selectedIncarnationByKey, setSelectedIncarnationByKey] = useState<ReadonlyMap<string, number>>(
		() => new Map(),
	);
	const [pendingConfirmation, setPendingConfirmation] = useState<ReadonlyMap<string, number> | null>(null);

	useEffect(() => {
		setSelectedIncarnationByKey(new Map());
		setPendingConfirmation(null);
	}, [selectionScopeKey]);

	const selectableByKey = useMemo(() => {
		const map = new Map<string, SelectableBacklogTaskCard>();
		if (!isEnabled) return map;
		const board = sameRepositoryMergedBoard?.board ?? currentProjectBoard;
		for (const taskCard of board.columns.find((column) => column.id === "backlog")?.cards ?? []) {
			// 已有接续卡的来源卡只在「已迁出」组里显示，不可选。
			if (sameRepositoryMergedBoard?.cardIdsDisplayedAsMovedOutToPeerInstance.has(taskCard.id)) continue;
			const sibling = sameRepositoryMergedBoard?.siblingTaskCardsByMergedId.get(taskCard.id);
			if (sibling) {
				if (!sibling.isReadOnly && isStartableBacklogTaskCard(sibling.taskCard)) {
					map.set(taskCard.id, { kind: "same_repository_sibling", sibling });
				}
				continue;
			}
			if (!isCurrentProjectReadOnly && isStartableBacklogTaskCard(taskCard)) {
				map.set(taskCard.id, { kind: "current_project", taskCard });
			}
		}
		return map;
	}, [currentProjectBoard, isCurrentProjectReadOnly, isEnabled, sameRepositoryMergedBoard]);

	const selectableTaskCardKeys = useMemo(() => new Set(selectableByKey.keys()), [selectableByKey]);
	// 仍可选、且代次与选中时一致的键。
	const isStillSelectable = useCallback(
		(key: string, incarnation: number) => {
			const selectable = selectableByKey.get(key);
			return selectable !== undefined && taskCardOfSelectable(selectable).createdAt === incarnation;
		},
		[selectableByKey],
	);
	const effectiveSelectedKeys = useMemo(() => {
		const effective = new Set<string>();
		for (const [key, incarnation] of selectedIncarnationByKey) {
			if (isStillSelectable(key, incarnation)) effective.add(key);
		}
		return effective;
	}, [isStillSelectable, selectedIncarnationByKey]);
	// 不再可选的选择直接移除（不只是暂时不显示）：卡回来时不会带着旧勾选复活。
	useEffect(() => {
		setSelectedIncarnationByKey((current) => {
			const kept = [...current].filter(([key, incarnation]) => isStillSelectable(key, incarnation));
			return kept.length === current.size ? current : new Map(kept);
		});
	}, [isStillSelectable]);

	// 按设备分组，设备顺序与合成看板一致（本机在前）；普通看板只有一组、不标设备。
	const groupKeys = useCallback(
		(keys: Iterable<readonly [string, number]>): BacklogTaskCardBatchStartSelectionGroup[] => {
			const groups = new Map<
				string,
				{ device: BacklogTaskCardBatchStartSelectionGroup["device"]; taskCards: BoardCard[] }
			>();
			const primaryDevice = sameRepositoryMergedBoard?.devices.find((device) => device.isPrimary);
			for (const [key, incarnation] of keys) {
				const selectable = selectableByKey.get(key);
				if (!selectable || taskCardOfSelectable(selectable).createdAt !== incarnation) continue;
				const deviceKey =
					selectable.kind === "same_repository_sibling"
						? selectable.sibling.workspaceId
						: (primaryDevice?.workspaceId ?? SINGLE_DEVICE_GROUP_KEY);
				const device =
					selectable.kind === "same_repository_sibling"
						? selectable.sibling.device
						: (primaryDevice?.device ?? null);
				const taskCard =
					selectable.kind === "same_repository_sibling" ? selectable.sibling.taskCard : selectable.taskCard;
				const group = groups.get(deviceKey) ?? { device, taskCards: [] };
				group.taskCards.push(taskCard);
				groups.set(deviceKey, group);
			}
			const deviceOrder = sameRepositoryMergedBoard?.devices.map((device) => device.workspaceId) ?? [];
			return [...groups.entries()]
				.sort(([left], [right]) => deviceOrder.indexOf(left) - deviceOrder.indexOf(right))
				.map(([deviceKey, group]) => ({ deviceKey, device: group.device, taskCards: group.taskCards }));
		},
		[sameRepositoryMergedBoard, selectableByKey],
	);

	const selectedTaskCardGroups = useMemo(
		() => groupKeys([...selectedIncarnationByKey].filter(([key]) => effectiveSelectedKeys.has(key))),
		[effectiveSelectedKeys, groupKeys, selectedIncarnationByKey],
	);

	// 切换选择读最新的可选集合（引用不变，卡片的复选框不必随可选集合变化重渲染）。
	const selectableByKeyRef = useRef(selectableByKey);
	selectableByKeyRef.current = selectableByKey;
	const toggleTaskCardSelection = useCallback((taskCardKey: string) => {
		const selectable = selectableByKeyRef.current.get(taskCardKey);
		setSelectedIncarnationByKey((current) => {
			const next = new Map(current);
			if (next.has(taskCardKey)) next.delete(taskCardKey);
			else if (selectable) next.set(taskCardKey, taskCardOfSelectable(selectable).createdAt);
			return next;
		});
	}, []);
	const clearSelection = useCallback(() => setSelectedIncarnationByKey(new Map()), []);
	const requestStartSelectedTaskCards = useCallback(() => {
		const selected = [...selectedIncarnationByKey].filter(([key]) => effectiveSelectedKeys.has(key));
		if (selected.length > 0) setPendingConfirmation(new Map(selected));
	}, [effectiveSelectedKeys, selectedIncarnationByKey]);

	// 确认框显示时仍按当下的可选集合复核：等确认期间被别处启动、移走、变只读或被同号新卡取代的卡不再列出。
	const pendingConfirmationGroups = useMemo(
		() => (pendingConfirmation ? groupKeys(pendingConfirmation) : null),
		[groupKeys, pendingConfirmation],
	);
	useEffect(() => {
		if (pendingConfirmationGroups !== null && pendingConfirmationGroups.length === 0) setPendingConfirmation(null);
	}, [pendingConfirmationGroups]);

	const cancelStartSelectedTaskCards = useCallback(() => setPendingConfirmation(null), []);
	const confirmStartSelectedTaskCards = useCallback(() => {
		const keys = [...(pendingConfirmation ?? [])];
		setPendingConfirmation(null);
		const currentProjectTaskIds: string[] = [];
		for (const [key, incarnation] of keys) {
			const selectable = selectableByKey.get(key);
			if (!selectable || taskCardOfSelectable(selectable).createdAt !== incarnation) continue;
			if (selectable.kind === "current_project") {
				currentProjectTaskIds.push(selectable.taskCard.id);
				continue;
			}
			// 其他设备上的卡：交给那台设备执行（与卡上的 Start 按钮同一条按卡命令）。
			const { sibling } = selectable;
			sameRepositorySiblingTaskCards
				?.buildTaskCardActionHandlerBundleForOtherProjectTaskCard({
					workspaceId: sibling.workspaceId,
					taskCard: sibling.taskCard,
					boardColumnIdContainingTaskCard: sibling.boardColumnId,
					taskCardActionCommandKindInFlight: null,
				})
				.onStartTask?.(sibling.taskCard.id);
		}
		if (currentProjectTaskIds.length > 0) startCurrentProjectBacklogTasks(currentProjectTaskIds);
		setSelectedIncarnationByKey((current) => {
			const next = new Map(current);
			for (const [key] of keys) next.delete(key);
			return next;
		});
	}, [pendingConfirmation, sameRepositorySiblingTaskCards, selectableByKey, startCurrentProjectBacklogTasks]);

	const contextValue = useMemo(
		(): BacklogTaskCardBatchStartSelectionContextValue | null =>
			isEnabled
				? {
						selectableTaskCardKeys,
						selectedTaskCardKeys: effectiveSelectedKeys,
						toggleTaskCardSelection,
						clearSelection,
						selectedTaskCardGroups,
						requestStartSelectedTaskCards,
					}
				: null,
		[
			clearSelection,
			effectiveSelectedKeys,
			isEnabled,
			requestStartSelectedTaskCards,
			selectableTaskCardKeys,
			selectedTaskCardGroups,
			toggleTaskCardSelection,
		],
	);

	return { contextValue, pendingConfirmationGroups, confirmStartSelectedTaskCards, cancelStartSelectedTaskCards };
}
