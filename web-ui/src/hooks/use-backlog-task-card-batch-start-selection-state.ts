import {
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
	isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance,
	isCrossProjectTaskSwitcherEntryPreparingAgentStartup,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import type { ViewingSystemSection } from "@runtime-viewing-system-task-section-grouping";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
	BacklogTaskCardBatchStartSelectionContextValue,
	BacklogTaskCardBatchStartSelectionGroup,
} from "@/components/backlog-task-card-batch-start-selection";
import { describeSameRepositoryMemberProjectAccess } from "@/hooks/use-viewing-system-entry-source";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer } from "@/utils/peer-task-claim-card-presentation";
import { resolveOwningKanbanInstanceDeviceOfProject } from "@/utils/same-repository-projects-across-kanban-instances";

// 多选发起的选择状态（见 components/backlog-task-card-batch-start-selection.tsx）。由 App 唯一持有，统一任务视图的
// 所有呈现面共用。可选的卡 = 视图里可启动的 Backlog 条目：范围内可以跨项目、跨设备；所属项目只读（只读的远端项目、
// 所属设备离线或协议不一致）、已迁出、迁移中、搁置的不可选。选择键 = (workspaceId, taskId) 复合键。
//
// 每个选择记下选中那一刻卡的代次（createdAt）：原卡被删、同号的新卡进了 Backlog 时，新卡不继承选择，确认时也不会被
// 发起。卡离开可选集合（被启动、移走、搁置、所在设备被筛掉或变只读、被另一台设备上的认领接续卡取代）即从选择里移除，
// 之后回来也不会自动恢复勾选。

export interface CurrentProjectBacklogTaskCardToStart {
	taskId: string;
	expectedTaskIncarnationCreatedAtEpochMs: number;
}

interface SelectableBacklogTaskEntry {
	entryInProject: CrossProjectTaskSwitcherEntryInProject;
	project: RuntimeProjectSummary;
}

function isStartableBacklogTaskEntry({ workspaceId, entry }: CrossProjectTaskSwitcherEntryInProject): boolean {
	return (
		entry.columnId === "backlog" &&
		!entry.taskShelvingState?.isShelved &&
		!isCrossProjectTaskSwitcherEntryMovedOutToPeerInstance(entry) &&
		!isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(entry) &&
		// 已经在启动的卡（建卡时勾了启动、还在保存或等依赖）不能再被发起一次。
		!isCrossProjectTaskSwitcherEntryPreparingAgentStartup(entry, workspaceId)
	);
}

// 多选确认框按设备分组：同一台设备上不同项目的卡归一组，卡上再写项目名。
function resolveBatchStartDeviceKey(project: RuntimeProjectSummary): string {
	return project.owningPeerKanbanInstance?.persistentKanbanInstanceId ?? "local";
}

export function useBacklogTaskCardBatchStartSelectionState(input: {
	isEnabled: boolean;
	// 换范围即清空选择（范围身份：成员可用性变化不算换范围）。
	selectionScopeKey: string;
	sections: readonly ViewingSystemSection[];
	projects: readonly RuntimeProjectSummary[];
	currentProjectId: string | null;
	// 当前项目的卡按选中时的代次交给启动入口（入口跳过整板里已不是这一代的卡）。
	startCurrentProjectBacklogTasks: (taskCards: readonly CurrentProjectBacklogTaskCardToStart[]) => void;
	// 其他项目（含其他设备）的卡：交给那个项目执行（与卡上的 Start 按钮同一条按卡命令）。
	startOtherProjectBacklogTask: (
		workspaceId: string,
		taskId: string,
		expectedTaskIncarnationCreatedAtEpochMs: number,
	) => void;
}): {
	contextValue: BacklogTaskCardBatchStartSelectionContextValue | null;
	pendingConfirmationGroups: readonly BacklogTaskCardBatchStartSelectionGroup[] | null;
	confirmStartSelectedTaskCards: () => void;
	cancelStartSelectedTaskCards: () => void;
} {
	const {
		isEnabled,
		selectionScopeKey,
		sections,
		projects,
		currentProjectId,
		startCurrentProjectBacklogTasks,
		startOtherProjectBacklogTask,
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

	const projectById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);
	const selectableByKey = useMemo(() => {
		const map = new Map<string, SelectableBacklogTaskEntry>();
		if (!isEnabled) return map;
		for (const section of sections) {
			// 已迁出分区里的卡（含由接续卡推断、说不出去向而保持原样的来源卡）不可选。Pinned 是副本分区，但它的卡
			// 不一定也在主分区里显示（Action 分组的 Recent 默认不列 Backlog、时间窗外的置顶卡只在 Pinned），也收进来。
			if (section.id === "peer_moved_out") continue;
			for (const entryInProject of section.entries) {
				if (!isStartableBacklogTaskEntry(entryInProject)) continue;
				const project = projectById.get(entryInProject.workspaceId);
				if (!project || describeSameRepositoryMemberProjectAccess(project).isReadOnly) continue;
				map.set(buildCrossProjectTaskSwitcherEntryKey(entryInProject.workspaceId, entryInProject.entry.taskId), {
					entryInProject,
					project,
				});
			}
		}
		return map;
	}, [isEnabled, projectById, sections]);

	const selectableTaskCardKeys = useMemo(() => new Set(selectableByKey.keys()), [selectableByKey]);
	// 仍可选、且代次与选中时一致的键。
	const isStillSelectable = useCallback(
		(key: string, incarnation: number) => selectableByKey.get(key)?.entryInProject.entry.createdAt === incarnation,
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

	// 按设备分组（本机在前，其余按设备名）；涉及其他设备时各组标出设备，跨多个项目时每张卡写项目名。
	const groupKeys = useCallback(
		(keys: Iterable<readonly [string, number]>): BacklogTaskCardBatchStartSelectionGroup[] => {
			const groups = new Map<
				string,
				{ project: RuntimeProjectSummary; tasks: { key: string; id: string; title: string; projectName: string }[] }
			>();
			const projectIds = new Set<string>();
			for (const [key, incarnation] of keys) {
				const selectable = selectableByKey.get(key);
				if (!selectable || selectable.entryInProject.entry.createdAt !== incarnation) continue;
				const deviceKey = resolveBatchStartDeviceKey(selectable.project);
				const group = groups.get(deviceKey) ?? { project: selectable.project, tasks: [] };
				group.tasks.push({
					key,
					id: selectable.entryInProject.entry.taskId,
					title: selectable.entryInProject.entry.title,
					projectName: selectable.project.name,
				});
				groups.set(deviceKey, group);
				projectIds.add(selectable.project.id);
			}
			const orderedGroups = [...groups.entries()].sort(
				([, left], [, right]) =>
					Number(left.project.owningPeerKanbanInstance !== undefined) -
						Number(right.project.owningPeerKanbanInstance !== undefined) ||
					(left.project.owningPeerKanbanInstance?.displayName ?? "").localeCompare(
						right.project.owningPeerKanbanInstance?.displayName ?? "",
					),
			);
			const labelsDevices = orderedGroups.some(([, group]) => group.project.owningPeerKanbanInstance !== undefined);
			const labelsProjects = projectIds.size > 1;
			return orderedGroups.map(([deviceKey, group]) => ({
				deviceKey,
				device: labelsDevices ? resolveOwningKanbanInstanceDeviceOfProject(group.project) : null,
				taskCards: group.tasks.map((task) => ({ ...task, projectName: labelsProjects ? task.projectName : null })),
			}));
		},
		[selectableByKey],
	);

	const selectedTaskCardGroups = useMemo(
		() => groupKeys([...selectedIncarnationByKey].filter(([key]) => effectiveSelectedKeys.has(key))),
		[effectiveSelectedKeys, groupKeys, selectedIncarnationByKey],
	);

	// 切换选择读最新的可选集合（引用不变，行的复选框不必随可选集合变化重渲染）。
	const selectableByKeyRef = useRef(selectableByKey);
	selectableByKeyRef.current = selectableByKey;
	const toggleTaskCardSelection = useCallback((taskCardKey: string) => {
		const selectable = selectableByKeyRef.current.get(taskCardKey);
		setSelectedIncarnationByKey((current) => {
			const next = new Map(current);
			if (next.has(taskCardKey)) next.delete(taskCardKey);
			else if (selectable) next.set(taskCardKey, selectable.entryInProject.entry.createdAt);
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
		const currentProjectTaskCards: { taskId: string; expectedTaskIncarnationCreatedAtEpochMs: number }[] = [];
		for (const [key, incarnation] of keys) {
			const selectable = selectableByKey.get(key);
			if (!selectable || selectable.entryInProject.entry.createdAt !== incarnation) continue;
			const { workspaceId, entry } = selectable.entryInProject;
			if (workspaceId === currentProjectId) {
				// 带上选中时的代次：列表广播可能比当前项目整板慢，整板里已是同号新卡时启动入口要跳过它。
				currentProjectTaskCards.push({
					taskId: entry.taskId,
					expectedTaskIncarnationCreatedAtEpochMs: incarnation,
				});
				continue;
			}
			startOtherProjectBacklogTask(workspaceId, entry.taskId, entry.createdAt);
		}
		if (currentProjectTaskCards.length > 0) startCurrentProjectBacklogTasks(currentProjectTaskCards);
		setSelectedIncarnationByKey((current) => {
			const next = new Map(current);
			for (const [key] of keys) next.delete(key);
			return next;
		});
	}, [
		currentProjectId,
		pendingConfirmation,
		selectableByKey,
		startCurrentProjectBacklogTasks,
		startOtherProjectBacklogTask,
	]);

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
