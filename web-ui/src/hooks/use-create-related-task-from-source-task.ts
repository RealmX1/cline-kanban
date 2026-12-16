import type { KanbanBoardCardWorkUnitQualifiedReference } from "@runtime-inter-work-unit-relation-ledger-event-contract";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { useCallback, useRef } from "react";
import { showAppToast } from "@/components/app-toaster";
import { buildRelatedTaskCreationDraftSeed, type TaskCreationDraftSeed } from "@/components/task-creation-draft-seed";
import type { RuntimeProjectSummary } from "@/runtime/types";

export function useCreateRelatedTaskFromSourceTask(input: {
	projects: readonly RuntimeProjectSummary[];
	isTaskEditorOpen: boolean | (() => boolean);
	canOpenTaskEditor: boolean;
	openTaskEditor: (workspaceId: string) => void;
	initializeTaskCreationDraft: (seed: TaskCreationDraftSeed) => void;
}) {
	const latest = useRef(input);
	latest.current = input;
	return useCallback((sourceTask: KanbanBoardCardWorkUnitQualifiedReference): boolean => {
		const current = latest.current;
		if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(sourceTask.workspaceId)) {
			showAppToast({ intent: "warning", message: "跨设备任务的关系请在所属设备上创建和记录。" });
			return false;
		}
		const editorOpen =
			typeof current.isTaskEditorOpen === "function" ? current.isTaskEditorOpen() : current.isTaskEditorOpen;
		if (editorOpen) {
			showAppToast({ intent: "warning", message: "请先完成或关闭当前任务创建窗口，再创建关联任务。" });
			return false;
		}
		if (!current.canOpenTaskEditor) {
			showAppToast({ intent: "warning", message: "项目配置仍在加载，请稍后再试。" });
			return false;
		}
		const project = current.projects.find((candidate) => candidate.id === sourceTask.workspaceId);
		if (!project || project.availability.status !== "available") {
			showAppToast({ intent: "warning", message: "来源项目当前不可用，请刷新后重试。" });
			return false;
		}
		const seed = buildRelatedTaskCreationDraftSeed(sourceTask);
		current.openTaskEditor(sourceTask.workspaceId);
		current.initializeTaskCreationDraft(seed);
		return true;
	}, []);
}
