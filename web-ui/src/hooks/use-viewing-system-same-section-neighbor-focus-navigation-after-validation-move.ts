import {
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import type { ViewingSystemSection } from "@runtime-viewing-system-task-section-grouping";
import { useCallback, useRef } from "react";
import {
	doesViewingSystemRowOpenBacklogTaskEditor,
	findViewingSystemFocusedTaskSourceSectionId,
	openViewingSystemRowAsFocusedTask,
	type ViewingSystemRowTaskOpener,
} from "@/state/viewing-system-visible-section-rows";

interface SameSectionNeighborFocusNavigationInputs {
	currentProjectId: string | null;
	selectedTaskId: string | null;
	isCrossProjectTaskOpenPending: boolean;
	sections: readonly ViewingSystemSection[];
	onOpenTaskInProject: ViewingSystemRowTaskOpener;
}

/**
 * 把 Focus View 里的焦点任务移进 Validation 后，焦点接到它在统一任务视图里**同一分区**的邻项（下一项，没有就上一项）：
 * Stage 分组里是同一阶段（Review）的邻项，Action 分组里是同一分区（例如 Cache warm）的邻项——两种范围、两种分组
 * 同一条规则。操作前固定邻项，移动成功后才导航；返回 null 表示不接管（移动的不是焦点任务、跨项目打开在途、
 * 或焦点任务不在视图的任何主分区里），此时焦点留在原任务上。
 */
export function useViewingSystemSameSectionNeighborFocusNavigationAfterValidationMove(
	inputs: SameSectionNeighborFocusNavigationInputs,
) {
	const latestInputsRef = useRef(inputs);
	const focusNavigationRevisionRef = useRef(0);
	const previous = latestInputsRef.current;
	if (
		previous.currentProjectId !== inputs.currentProjectId ||
		previous.selectedTaskId !== inputs.selectedTaskId ||
		previous.isCrossProjectTaskOpenPending !== inputs.isCrossProjectTaskOpenPending
	) {
		focusNavigationRevisionRef.current += 1;
	}
	latestInputsRef.current = inputs;

	return useCallback((movedTaskId: string): (() => void) | null => {
		const source = latestInputsRef.current;
		if (source.isCrossProjectTaskOpenPending || source.selectedTaskId !== movedTaskId || !source.currentProjectId) {
			return null;
		}
		const movedEntryKey = buildCrossProjectTaskSwitcherEntryKey(source.currentProjectId, movedTaskId);
		const sourceSectionId = findViewingSystemFocusedTaskSourceSectionId(
			source.sections.filter((section) => section.membership === "main_exclusive"),
			movedEntryKey,
		);
		const sourceSection = source.sections.find((section) => section.id === sourceSectionId);
		if (!sourceSection) return null;
		const entries = sourceSection.entries;
		// 普通 Backlog 行打开的是编辑器而不是 Focus View，不作为接续目标（与行点击同一判据）。
		const isFocusViewNavigationTarget = (entryInProject: CrossProjectTaskSwitcherEntryInProject) =>
			!doesViewingSystemRowOpenBacklogTaskEditor(entryInProject, sourceSection.id);
		const sourceIndex = entries.findIndex(
			({ workspaceId, entry }) => buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId) === movedEntryKey,
		);
		const target =
			entries.slice(sourceIndex + 1).find(isFocusViewNavigationTarget) ??
			entries.slice(0, sourceIndex).reverse().find(isFocusViewNavigationTarget);
		const capturedFocusNavigationRevision = focusNavigationRevisionRef.current;
		return () => {
			// 返回空操作也表示已处理：同分区只有这一项时，焦点留在原任务上，不回退到别的导航跳进其他分区。
			if (!target || capturedFocusNavigationRevision !== focusNavigationRevisionRef.current) return;
			const latest = latestInputsRef.current;
			const targetStillInSameSection = latest.sections
				.find((section) => section.id === sourceSection.id)
				?.entries.some(
					// 同一代次：原邻项被删、同号新卡进了这个分区时不跳过去。
					({ workspaceId, entry }) =>
						workspaceId === target.workspaceId &&
						entry.taskId === target.entry.taskId &&
						entry.createdAt === target.entry.createdAt,
				);
			if (!targetStillInSameSection) return;
			// 与行点击同一种打开：正在启动的邻项进启动详情。
			openViewingSystemRowAsFocusedTask(latest.onOpenTaskInProject, target, sourceSection.id);
		};
	}, []);
}
