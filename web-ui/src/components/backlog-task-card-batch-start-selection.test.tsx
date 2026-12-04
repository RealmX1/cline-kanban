import { buildCrossProjectTaskSwitcherEntryKey } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	BacklogTaskCardBatchStartConfirmDialog,
	BacklogTaskCardBatchStartSelectionBar,
	type BacklogTaskCardBatchStartSelectionContextValue,
	BacklogTaskCardBatchStartSelectionProvider,
} from "@/components/backlog-task-card-batch-start-selection";
import { TaskCardBody, type TaskCardBodyRenderRole } from "@/components/task-card-body";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { BoardCard, BoardColumnId } from "@/types";

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => undefined,
	useTaskWorkspaceInfoValue: () => null,
}));

function taskCardOf(id: string, projectName: string | null = null) {
	return { key: `${projectName ?? WORKSPACE_ID}:${id}`, id, title: `任务 ${id}`, projectName };
}

function card(id: string): BoardCard {
	return { id, title: `任务 ${id}`, prompt: id, startInPlanMode: false, baseRef: "main", createdAt: 1, updatedAt: 1 };
}

// 选择键 = (workspaceId, taskId)：统一任务视图里展开成整卡的 Backlog 行与它的精简行共用同一选择。
const WORKSPACE_ID = "workspace-a";
const ENTRY_KEY = buildCrossProjectTaskSwitcherEntryKey(WORKSPACE_ID, "a0001");

describe("多选发起：展开行卡体上的勾选与操作条", () => {
	let container: HTMLDivElement;
	let root: Root;
	const toggleTaskCardSelection = vi.fn();
	const requestStartSelectedTaskCards = vi.fn();
	const clearSelection = vi.fn();

	function selection(selectedKeys: string[]): BacklogTaskCardBatchStartSelectionContextValue {
		return {
			selectableTaskCardKeys: new Set([ENTRY_KEY]),
			selectedTaskCardKeys: new Set(selectedKeys),
			toggleTaskCardSelection,
			clearSelection,
			selectedTaskCardGroups:
				selectedKeys.length > 0 ? [{ deviceKey: "local", device: null, taskCards: [taskCardOf("a0001")] }] : [],
			requestStartSelectedTaskCards,
		};
	}

	async function render(input: {
		columnId: BoardColumnId;
		selectedKeys?: string[];
		onClick?: (card: BoardCard) => void;
		renderRole?: TaskCardBodyRenderRole;
	}) {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<BacklogTaskCardBatchStartSelectionProvider value={selection(input.selectedKeys ?? [])}>
						<TaskCardBody
							card={card("a0001")}
							columnId={input.columnId}
							onClick={input.onClick}
							renderRole={input.renderRole ?? "expanded_card_copy_in_cross_project_task_switcher_row"}
							taskCardWorkspaceIdForCrossProjectGitMetadataPolling={WORKSPACE_ID}
						/>
						<BacklogTaskCardBatchStartSelectionBar />
					</BacklogTaskCardBatchStartSelectionProvider>
				</TooltipProvider>,
			),
		);
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		toggleTaskCardSelection.mockReset();
		requestStartSelectedTaskCards.mockReset();
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("Backlog 行的展开卡有勾选框；Shift 点卡是勾选、不打开任务，普通单击照常打开", async () => {
		const onClick = vi.fn();
		await render({ columnId: "backlog", onClick });
		const checkbox = container.querySelector<HTMLInputElement>("[data-backlog-task-card-batch-start-selection]");
		expect(checkbox).not.toBeNull();
		await act(async () => checkbox?.click());
		expect(toggleTaskCardSelection).toHaveBeenCalledWith(ENTRY_KEY);
		expect(onClick).not.toHaveBeenCalled();

		const surface = container.querySelector<HTMLElement>(".kb-board-card-shell");
		await act(async () =>
			surface?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true, detail: 1 })),
		);
		expect(toggleTaskCardSelection).toHaveBeenCalledTimes(2);
		expect(onClick).not.toHaveBeenCalled();

		await act(async () => surface?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
		expect(onClick).toHaveBeenCalledTimes(1);
		expect(toggleTaskCardSelection).toHaveBeenCalledTimes(2);
	});

	it("其他列的卡与其他渲染角色没有勾选框；没有选中时不显示操作条，有选中时显示张数并可启动", async () => {
		await render({ columnId: "review" });
		expect(container.querySelector("[data-backlog-task-card-batch-start-selection]")).toBeNull();
		await render({ columnId: "backlog", renderRole: "task_card_copy_in_post_deploy_verification_panel_entry" });
		expect(container.querySelector("[data-backlog-task-card-batch-start-selection]")).toBeNull();
		expect(container.querySelector('[data-testid="backlog-task-card-batch-start-selection-bar"]')).toBeNull();

		await render({ columnId: "backlog", selectedKeys: ["a0001"] });
		const bar = container.querySelector<HTMLElement>('[data-testid="backlog-task-card-batch-start-selection-bar"]');
		expect(bar?.textContent).toContain("已选 1 张");
		const startButton = [...(bar?.querySelectorAll("button") ?? [])].find((button) =>
			button.textContent?.includes("启动所选"),
		);
		await act(async () => startButton?.click());
		expect(requestStartSelectedTaskCards).toHaveBeenCalledTimes(1);
	});

	it("选中的卡涉及其他设备时操作条按设备列出张数；确认框按设备分组、跨项目时每张卡写项目名", async () => {
		const groups = [
			{
				deviceKey: "local",
				device: { kind: "local" } as const,
				taskCards: [taskCardOf("a0001", "Alpha"), taskCardOf("b0001", "Beta")],
			},
			{
				deviceKey: "m2m2m2m2m2m2",
				device: {
					kind: "peer",
					persistentKanbanInstanceId: "m2m2m2m2m2m2",
					displayName: "M2",
					reachabilityStatus: "reachable",
					lastSuccessfulReadAtEpochMs: 1,
				} as const,
				taskCards: [taskCardOf("c0001", "Alpha")],
			},
		];
		await act(async () =>
			root.render(
				<TooltipProvider>
					<BacklogTaskCardBatchStartSelectionProvider
						value={{ ...selection([ENTRY_KEY]), selectedTaskCardGroups: groups }}
					>
						<BacklogTaskCardBatchStartSelectionBar />
					</BacklogTaskCardBatchStartSelectionProvider>
					<BacklogTaskCardBatchStartConfirmDialog groups={groups} onCancel={vi.fn()} onConfirm={vi.fn()} />
				</TooltipProvider>,
			),
		);
		const bar = container.querySelector<HTMLElement>('[data-testid="backlog-task-card-batch-start-selection-bar"]');
		expect(bar?.textContent).toContain("已选 3 张");
		expect(bar?.textContent).toContain("M2");
		const deviceSections = [...document.querySelectorAll<HTMLElement>('section[aria-label^="在这台设备上启动"]')];
		expect(deviceSections.map((section) => section.getAttribute("aria-label"))).toEqual([
			"在这台设备上启动 2 个",
			"在这台设备上启动 1 个",
		]);
		expect([...deviceSections[0]!.querySelectorAll("li")].map((item) => item.textContent)).toEqual([
			"Alpha任务 a0001",
			"Beta任务 b0001",
		]);
	});
});
