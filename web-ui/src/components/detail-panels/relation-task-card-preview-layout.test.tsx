import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CrossProjectRecentlyActiveTaskSwitcherHostContextProvider } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { RelationTaskCardPreviewLayout } from "@/components/detail-panels/relation-task-card-preview-layout";
import { RelationNeighborWorkUnitReference } from "@/components/detail-panels/work-unit-relation-neighborhood-panel-neighbor-reference-and-badges";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { buildRelationTaskCardPreviewTargetFromDisplayEntry } from "@/hooks/relation-task-card-preview-target";
import { useRelationTaskCardPreview } from "@/hooks/use-relation-task-card-preview";
import { useTaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher } from "@/hooks/use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher";
import {
	buildWorkUnitRelationNeighborPresentation,
	type WorkUnitRelationNeighborPresentation,
} from "@/hooks/work-unit-relation-neighborhood-panel-presentation-model";
import { buildKanbanBoardCardDisplayEntryForTest } from "@/hooks/work-unit-relation-neighborhood-summary-response-test-fixtures";
import type { RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries } from "@/runtime/types";
import type { BoardCard } from "@/types";

const { readSnapshot, openTask } = vi.hoisted(() => ({ readSnapshot: vi.fn(), openTask: vi.fn() }));
vi.mock("@/runtime/directly-related-task-preview-query", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	fetchQualifiedTaskCardSnapshotForRelatedPreview: readSnapshot,
}));
vi.mock("@/runtime/cross-project-task-worktree-git-metadata-query", () => ({
	fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries: async () => ({ tasks: [] }),
}));

const entries = ["first", "second"].map((taskId) =>
	buildKanbanBoardCardDisplayEntryForTest({ workspaceId: "other", taskId, currentTitle: `任务 ${taskId}` }),
);
function neighbor(index: number): WorkUnitRelationNeighborPresentation {
	return buildWorkUnitRelationNeighborPresentation({
		neighborWorkUnit: entries[index]!.workUnit,
		neighborDisplayEntry: entries[index]!,
		currentKanbanProjectWorkspaceId: "current",
		knownKanbanProjectByWorkspaceId: new Map([
			["other", { kanbanProjectName: "另一个项目", isKanbanProjectAvailable: true }],
		]),
	});
}
function snapshot(taskId: string, createdAt = 1_000) {
	return {
		taskCardLookupOutcome: "task_card_found_on_workspace_board",
		taskCardSnapshot: {
			taskCard: {
				id: taskId,
				title: `完整任务 ${taskId}`,
				prompt: `完整描述 ${taskId}`,
				startInPlanMode: false,
				baseRef: "main",
				createdAt,
				updatedAt: createdAt,
			},
			boardColumnIdContainingTaskCard: "review",
			taskSessionSummaryLiveInRuntimeProcessMemory: null,
			taskSessionSummaryPersistedInWorkspaceSessionsFile: null,
		} satisfies RuntimeTaskCardSnapshotWithBoardColumnAndTaskSessionSummaries,
	};
}
function Harness() {
	const controller = useRelationTaskCardPreview();
	const [editedTaskCard, setEditedTaskCard] = useState<BoardCard | null>(null);
	const taskCardActions = useTaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher({
		onRequestEditBacklogTaskCardInOtherProject: (_workspaceId, taskCard) => setEditedTaskCard(taskCard),
	});
	return (
		<TooltipProvider>
			<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider
				value={{
					projects: [
						{
							id: "other",
							name: "另一个项目",
							path: "/repos/other",
							availability: { status: "available" },
							taskCounts: { backlog: 0, in_progress: 0, review: 2, validation: 0, trash: 0 },
							inProgressTaskDetails: [],
							crossProjectTaskSwitcherEntries: [],
						},
					],
					currentProjectId: "current",
					otherProjectTaskCardActionHandlers: taskCardActions,
					notificationLogByWorkspaceId: {},
					isBoardScopeAllProjectsSelected: false,
					focusedTaskInProject: null,
					onOpenTaskInProject: openTask,
					onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
					onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
					onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
				}}
			>
				<RelationTaskCardPreviewLayout controller={controller}>
					{[0, 1].map((index) => (
						<RelationNeighborWorkUnitReference
							key={index}
							neighbor={neighbor(index)}
							openNeighborKanbanBoardCardInItsProject={openTask}
						/>
					))}
					<button
						type="button"
						onClick={(event) =>
							controller.pinPreview(
								buildRelationTaskCardPreviewTargetFromDisplayEntry(
									undefined,
									"pending-task-creation",
									"待创建任务",
								),
								event.currentTarget,
							)
						}
					>
						预览虚拟根
					</button>
				</RelationTaskCardPreviewLayout>
				<Dialog
					open={editedTaskCard !== null}
					onOpenChange={(open) => {
						if (!open) setEditedTaskCard(null);
					}}
				>
					<DialogHeader title="编辑关联任务" />
					<DialogBody>
						<textarea aria-label="关联任务描述" defaultValue={editedTaskCard?.prompt} />
					</DialogBody>
				</Dialog>
			</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
		</TooltipProvider>
	);
}
let root: Root;
let container: HTMLDivElement;
function button(label: string) {
	const element = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
		(item) => item.getAttribute("aria-label") === label || item.textContent === label,
	);
	if (!element) throw new Error(`找不到按钮：${label}`);
	return element;
}
const first = () => button("预览 task first [other]");
const second = () => button("预览 task second [other]");
const click = (element: HTMLElement) => act(async () => element.click());
const fullCard = () => container.querySelector('[data-task-card-render-role="task_card_copy_in_related_task_preview"]');
beforeEach(() => {
	(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	vi.useFakeTimers();
	readSnapshot.mockReset().mockImplementation(async (task: { taskId: string }) => snapshot(task.taskId));
	openTask.mockReset();
	container = document.body.appendChild(document.createElement("div"));
	root = createRoot(container);
	act(() => root.render(<Harness />));
});
afterEach(async () => {
	await act(async () => root.unmount());
	container.remove();
	vi.useRealTimers();
});

it("闲置摘要不读卡片，悬停 200ms 才挂载真实完整卡，继续在预览内操作会固定", async () => {
	expect(readSnapshot).not.toHaveBeenCalled();
	await act(async () => first().dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
	await act(async () => vi.advanceTimersByTime(199));
	expect(readSnapshot).not.toHaveBeenCalled();
	await act(async () => vi.advanceTimersByTime(1));
	expect(readSnapshot).toHaveBeenCalledTimes(1);
	expect(readSnapshot.mock.calls[0]?.[0]).toEqual(entries[0]!.workUnit);
	expect(fullCard()?.textContent).toContain("完整任务 first");
	expect(fullCard()?.hasAttribute("data-task-id")).toBe(false);
	expect(fullCard()?.querySelector("[data-related-tasks-preview-trigger]")).toBeNull();
	await act(async () => fullCard()!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
	expect(container.querySelector("[data-preview-pinned=true]")).not.toBeNull();
});

it("焦点立即预览，点击固定后忽略其他悬停和焦点，点击其他任务可切换，关闭后焦点返回", async () => {
	await act(async () => first().focus());
	expect(fullCard()?.textContent).toContain("完整任务 first");
	await click(first());
	await act(async () => second().focus());
	await act(async () => second().dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
	await act(async () => vi.advanceTimersByTime(250));
	expect(fullCard()?.textContent).toContain("完整任务 first");
	await click(second());
	expect(fullCard()?.textContent).toContain("完整任务 second");
	await click(button("关闭任务卡片预览"));
	expect(fullCard()).toBeNull();
	expect(document.activeElement).toBe(second());
	expect(openTask).not.toHaveBeenCalled();
});

it("悬停卡片后以指针打开模态框，移出卡片仍保留原按钮并在 Escape 后回焦", async () => {
	const backlogTaskSnapshot = snapshot("second");
	readSnapshot.mockResolvedValueOnce({
		...backlogTaskSnapshot,
		taskCardSnapshot: { ...backlogTaskSnapshot.taskCardSnapshot, boardColumnIdContainingTaskCard: "backlog" },
	});
	await click(second());
	await act(async () => second().focus());
	await act(async () =>
		fullCard()!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body })),
	);
	const originatingEditTaskButton = fullCard()!.querySelector<HTMLButtonElement>('[aria-label="Edit task title"]')!;
	await act(async () => {
		originatingEditTaskButton
			.querySelector("svg")!
			.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
		originatingEditTaskButton.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
		originatingEditTaskButton.click();
	});
	const taskEditorDialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
	expect(taskEditorDialog).not.toBeNull();
	// 模态遮罩覆盖卡片会触发 mouseleave，Tooltip 的显隐不能重建发起操作的按钮。
	await act(async () =>
		fullCard()!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: taskEditorDialog })),
	);
	await act(async () =>
		document.activeElement!.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
		),
	);
	await act(async () => vi.advanceTimersByTime(50));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	expect(fullCard()!.querySelector('[aria-label="Edit task title"]')).toBe(originatingEditTaskButton);
	expect(document.activeElement).toBe(originatingEditTaskButton);
	expect(openTask).not.toHaveBeenCalled();
});

it.each(["textarea", "button"] as const)("悬停预览不拦截工作台外 %s 的 Escape 或抢走焦点", async (tag) => {
	const input = document.body.appendChild(document.createElement(tag));
	try {
		input.focus();
		await act(async () => first().dispatchEvent(new MouseEvent("pointerover", { bubbles: true })));
		await act(async () => vi.advanceTimersByTime(250));
		expect(fullCard()).not.toBeNull();
		const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		await act(async () => input.dispatchEvent(event));
		expect(event.defaultPrevented).toBe(false);
		expect(document.activeElement).toBe(input);
		expect(fullCard()).toBeNull();
	} finally {
		input.remove();
	}
});

it("同一填写窗的输入框按 Escape 先关闭已固定的预览", async () => {
	container.setAttribute("data-non-modal-floating-form-window", "");
	const editor = container.appendChild(document.createElement("textarea"));
	await click(first());
	expect(fullCard()).not.toBeNull();
	editor.focus();
	const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
	await act(async () => editor.dispatchEvent(event));
	expect(event.defaultPrevented).toBe(true);
	expect(fullCard()).toBeNull();
});

it("快速切换时忽略旧任务迟到的快照", async () => {
	let resolveFirst: (value: ReturnType<typeof snapshot>) => void = () => {};
	readSnapshot.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				resolveFirst = resolve;
			}),
	);
	await click(first());
	await click(second());
	expect(fullCard()?.textContent).toContain("完整任务 second");
	await act(async () => resolveFirst(snapshot("first")));
	expect(fullCard()?.textContent).toContain("完整任务 second");
	expect(fullCard()?.textContent).not.toContain("完整任务 first");
});

it("读取失败可重试且仍绑定同一世任务", async () => {
	readSnapshot.mockRejectedValueOnce(new Error("隔离网络故障"));
	await click(first());
	expect(container.textContent).toContain("隔离网络故障");
	expect(fullCard()).toBeNull();
	await click(button("重试加载卡片"));
	expect(fullCard()?.textContent).toContain("完整任务 first");
	expect(readSnapshot.mock.calls.map((call) => call[0])).toEqual([entries[0]!.workUnit, entries[0]!.workUnit]);
});

it("相同 ID 的新一世不能挂载可操作卡片", async () => {
	readSnapshot.mockResolvedValueOnce(snapshot("first", 2_000));
	await click(first());
	expect(fullCard()).toBeNull();
	expect(container.textContent).toContain("原任务已删除并重建");
});

it("虚拟根显示创建说明且不读取卡片；打开任务使用创建时间", async () => {
	await click(button("预览虚拟根"));
	expect(container.textContent).toContain("任务尚未创建");
	expect(readSnapshot).not.toHaveBeenCalled();
	await click(first());
	await click(button("打开任务"));
	expect(openTask).toHaveBeenCalledWith("other", "first", 1_000);
	expect(fullCard()).toBeNull();
});

it("右侧窄栏左侧空间充足时启用向左悬浮预览卡，列表不挤压且点击外部可收起", async () => {
	const floatingContainer = document.body.appendChild(document.createElement("div"));
	const floatingRoot = createRoot(floatingContainer);
	const originalInnerWidth = window.innerWidth;
	const originalInnerHeight = window.innerHeight;
	Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
	Object.defineProperty(window, "innerHeight", { configurable: true, value: 800 });

	function FloatingHarness() {
		const controller = useRelationTaskCardPreview();
		return (
			<TooltipProvider>
				<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider
					value={{
						projects: [
							{
								id: "other",
								name: "另一个项目",
								path: "/repos/other",
								availability: { status: "available" },
								taskCounts: { backlog: 0, in_progress: 0, review: 2, validation: 0, trash: 0 },
								inProgressTaskDetails: [],
								crossProjectTaskSwitcherEntries: [],
							},
						],
						currentProjectId: "current",
						notificationLogByWorkspaceId: {},
						isBoardScopeAllProjectsSelected: false,
						focusedTaskInProject: null,
						onOpenTaskInProject: openTask,
						onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
						onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
						onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
					}}
				>
					<RelationTaskCardPreviewLayout
						controller={controller}
						narrowLayoutMode="floating_left_when_space_available"
					>
						<RelationNeighborWorkUnitReference
							neighbor={neighbor(0)}
							openNeighborKanbanBoardCardInItsProject={openTask}
						/>
					</RelationTaskCardPreviewLayout>
				</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
			</TooltipProvider>
		);
	}

	try {
		act(() => floatingRoot.render(<FloatingHarness />));
		const layoutRoot = floatingContainer.querySelector<HTMLElement>(".\\@container\\/relations-preview")!;
		vi.spyOn(layoutRoot, "getBoundingClientRect").mockReturnValue({
			left: 880,
			right: 1260,
			top: 100,
			bottom: 500,
			width: 380,
			height: 400,
			x: 880,
			y: 100,
			toJSON: () => ({}),
		});
		const trigger = floatingContainer.querySelector<HTMLButtonElement>(
			'button[aria-label="预览 task first [other]"]',
		)!;
		await act(async () => trigger.click());
		const floatingPreview = document.body.querySelector<HTMLElement>('[data-floating-left-preview="true"]');
		expect(floatingPreview).not.toBeNull();
		expect(floatingPreview?.style.position).toBe("fixed");
		expect(floatingPreview?.textContent).toContain("完整任务 first");
		// 点击外部工作区收起悬浮预览，且不把焦点抢回触发按钮。
		const outsideButton = document.body.appendChild(document.createElement("button"));
		outsideButton.textContent = "外部按钮";
		outsideButton.focus();
		await act(async () =>
			outsideButton.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true })),
		);
		expect(document.body.querySelector('[data-floating-left-preview="true"]')).toBeNull();
		expect(document.activeElement).toBe(outsideButton);
		outsideButton.remove();

		// 宿主被移出视口右侧（如隐藏右侧栏）时不得渲染向左悬浮预览卡。
		vi.spyOn(layoutRoot, "getBoundingClientRect").mockReturnValue({
			left: 1280,
			right: 1660,
			top: 100,
			bottom: 500,
			width: 380,
			height: 400,
			x: 1280,
			y: 100,
			toJSON: () => ({}),
		});
		await act(async () => trigger.click());
		expect(document.body.querySelector('[data-floating-left-preview="true"]')).toBeNull();
	} finally {
		await act(async () => floatingRoot.unmount());
		floatingContainer.remove();
		Object.defineProperty(window, "innerWidth", { configurable: true, value: originalInnerWidth });
		Object.defineProperty(window, "innerHeight", { configurable: true, value: originalInnerHeight });
	}
});

it("隐藏实例停用预览后不拦截当前可见预览的 Escape 快捷键", async () => {
	const testContainer = document.body.appendChild(document.createElement("div"));
	const testRoot = createRoot(testContainer);
	function DualPreviewHarness({ hiddenFirst }: { hiddenFirst: boolean }) {
		const firstController = useRelationTaskCardPreview(!hiddenFirst);
		const secondController = useRelationTaskCardPreview(true);
		return (
			<TooltipProvider>
				<CrossProjectRecentlyActiveTaskSwitcherHostContextProvider
					value={{
						projects: [
							{
								id: "other",
								name: "另一个项目",
								path: "/repos/other",
								availability: { status: "available" },
								taskCounts: { backlog: 0, in_progress: 0, review: 2, validation: 0, trash: 0 },
								inProgressTaskDetails: [],
								crossProjectTaskSwitcherEntries: [],
							},
						],
						currentProjectId: "current",
						notificationLogByWorkspaceId: {},
						isBoardScopeAllProjectsSelected: false,
						focusedTaskInProject: null,
						onOpenTaskInProject: openTask,
						onRequestPinCurrentProjectTaskToTaskPinboard: vi.fn(),
						onUnpinCurrentProjectTaskFromTaskPinboard: vi.fn(),
						onEditCurrentProjectTaskPinboardPinReason: vi.fn(),
					}}
				>
					<div hidden={hiddenFirst}>
						<RelationTaskCardPreviewLayout controller={firstController}>
							<button
								type="button"
								data-pin-first=""
								onClick={(event) =>
									firstController.pinPreview(
										buildRelationTaskCardPreviewTargetFromDisplayEntry(entries[0], "first", "任务 first"),
										event.currentTarget,
									)
								}
							>
								固定第一个
							</button>
						</RelationTaskCardPreviewLayout>
					</div>
					<RelationTaskCardPreviewLayout controller={secondController}>
						<button
							type="button"
							data-pin-second=""
							onClick={(event) =>
								secondController.pinPreview(
									buildRelationTaskCardPreviewTargetFromDisplayEntry(entries[1], "second", "任务 second"),
									event.currentTarget,
								)
							}
						>
							固定第二个
						</button>
					</RelationTaskCardPreviewLayout>
				</CrossProjectRecentlyActiveTaskSwitcherHostContextProvider>
			</TooltipProvider>
		);
	}
	try {
		act(() => testRoot.render(<DualPreviewHarness hiddenFirst={false} />));
		await act(async () => testContainer.querySelector<HTMLButtonElement>("[data-pin-first]")!.click());
		expect(
			testContainer.querySelectorAll('[data-task-card-render-role="task_card_copy_in_related_task_preview"]'),
		).toHaveLength(1);
		act(() => testRoot.render(<DualPreviewHarness hiddenFirst={true} />));
		await act(async () => testContainer.querySelector<HTMLButtonElement>("[data-pin-second]")!.click());
		expect(
			testContainer.querySelectorAll('[data-task-card-render-role="task_card_copy_in_related_task_preview"]'),
		).toHaveLength(1);
		// 仅按一次 Escape 即可直接关闭可见的第二个预览，不会被隐藏的第一个实例抢先拦截。
		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
		});
		expect(
			testContainer.querySelectorAll('[data-task-card-render-role="task_card_copy_in_related_task_preview"]'),
		).toHaveLength(0);
	} finally {
		await act(async () => testRoot.unmount());
		testContainer.remove();
	}
});
