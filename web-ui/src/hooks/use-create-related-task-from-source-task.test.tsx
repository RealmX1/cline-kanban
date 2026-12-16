import type { KanbanBoardCardWorkUnitQualifiedReference } from "@runtime-inter-work-unit-relation-ledger-event-contract";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskCreationDraftSeed } from "@/components/task-creation-draft-seed";
import { useCreateRelatedTaskFromSourceTask } from "@/hooks/use-create-related-task-from-source-task";
import type { RuntimeProjectSummary } from "@/runtime/types";

const showAppToast = vi.hoisted(() => vi.fn());
vi.mock("@/components/app-toaster", () => ({
	showAppToast,
}));

function makeProject(id: string, status: "available" | "unavailable" = "available"): RuntimeProjectSummary {
	return {
		id,
		name: id,
		path: `/repos/${id}`,
		availability:
			status === "available" ? { status: "available" } : { status: "unavailable", reason: "project_path_missing" },
		taskCounts: { backlog: 0, in_progress: 1, review: 0, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
	};
}

const sourceTask: KanbanBoardCardWorkUnitQualifiedReference = {
	workUnitType: "kanban_board_card",
	workspaceId: "project-a",
	taskId: "src01",
	taskIncarnationCreatedAtEpochMs: 12345,
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	showAppToast.mockReset();
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

function mountHook(input: Parameters<typeof useCreateRelatedTaskFromSourceTask>[0]) {
	let trigger!: (task: KanbanBoardCardWorkUnitQualifiedReference) => boolean;
	function Harness() {
		trigger = useCreateRelatedTaskFromSourceTask(input);
		return null;
	}
	act(() => root.render(<Harness />));
	return (task: KanbanBoardCardWorkUnitQualifiedReference) => trigger(task);
}

describe("useCreateRelatedTaskFromSourceTask", () => {
	it("为本机可用来源任务打开来源项目建卡窗并注入泛相关草稿种子", () => {
		const openTaskEditor = vi.fn();
		const initializeTaskCreationDraft = vi.fn<(seed: TaskCreationDraftSeed) => void>();
		const trigger = mountHook({
			projects: [makeProject("project-a")],
			isTaskEditorOpen: () => false,
			canOpenTaskEditor: true,
			openTaskEditor,
			initializeTaskCreationDraft,
		});

		expect(trigger(sourceTask)).toBe(true);

		expect(openTaskEditor).toHaveBeenCalledExactlyOnceWith("project-a");
		expect(initializeTaskCreationDraft).toHaveBeenCalledTimes(1);
		const seed = initializeTaskCreationDraft.mock.calls[0]?.[0];
		expect(seed).toMatchObject({
			workspaceId: "project-a",
			title: "",
			prompt: "",
			referenceRelationDrafts: [
				{
					counterpartWorkUnit: sourceTask,
					relationKind: "reference_is_generally_related_with",
					currentTaskIsStatementSubject: true,
				},
			],
		});
		expect(showAppToast).not.toHaveBeenCalled();
	});

	it("已有打开的编辑/创建浮窗时提示先关闭，不覆盖也不再开窗", () => {
		const openTaskEditor = vi.fn();
		const initializeTaskCreationDraft = vi.fn();
		const trigger = mountHook({
			projects: [makeProject("project-a")],
			isTaskEditorOpen: () => true,
			canOpenTaskEditor: true,
			openTaskEditor,
			initializeTaskCreationDraft,
		});

		expect(trigger(sourceTask)).toBe(false);

		expect(openTaskEditor).not.toHaveBeenCalled();
		expect(initializeTaskCreationDraft).not.toHaveBeenCalled();
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ intent: "warning", message: expect.stringContaining("先完成或关闭") }),
		);
	});

	it("拒绝跨设备来源任务、配置未就绪状态与不可用本机项目", () => {
		const openTaskEditor = vi.fn();
		const initializeTaskCreationDraft = vi.fn();
		const triggerUnavailable = mountHook({
			projects: [makeProject("project-a", "unavailable")],
			isTaskEditorOpen: false,
			canOpenTaskEditor: true,
			openTaskEditor,
			initializeTaskCreationDraft,
		});

		expect(triggerUnavailable({ ...sourceTask, workspaceId: "peer-1~project-a" })).toBe(false);
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ intent: "warning", message: expect.stringContaining("跨设备") }),
		);

		showAppToast.mockReset();
		expect(triggerUnavailable(sourceTask)).toBe(false);
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ intent: "warning", message: expect.stringContaining("不可用") }),
		);

		showAppToast.mockReset();
		const triggerConfigLoading = mountHook({
			projects: [makeProject("project-a", "available")],
			isTaskEditorOpen: false,
			canOpenTaskEditor: false,
			openTaskEditor,
			initializeTaskCreationDraft,
		});
		expect(triggerConfigLoading(sourceTask)).toBe(false);
		expect(showAppToast).toHaveBeenCalledWith(
			expect.objectContaining({ intent: "warning", message: expect.stringContaining("仍在加载") }),
		);
		expect(openTaskEditor).not.toHaveBeenCalled();
		expect(initializeTaskCreationDraft).not.toHaveBeenCalled();
	});
});
