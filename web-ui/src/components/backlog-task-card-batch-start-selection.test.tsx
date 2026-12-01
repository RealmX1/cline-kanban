import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	BacklogTaskCardBatchStartSelectionBar,
	type BacklogTaskCardBatchStartSelectionContextValue,
	BacklogTaskCardBatchStartSelectionProvider,
} from "@/components/backlog-task-card-batch-start-selection";
import { TaskCardBody } from "@/components/task-card-body";
import { TooltipProvider } from "@/components/ui/tooltip";
import { clearCompactTaskRowExpansionSessionForTests } from "@/stores/compact-task-row-expansion-session";
import type { BoardCard, BoardColumnId } from "@/types";

vi.mock("@/stores/workspace-metadata-store", () => ({
	useTaskWorkspaceSnapshotValue: () => undefined,
	useTaskWorkspaceInfoValue: () => null,
}));

function card(id: string): BoardCard {
	return { id, title: `任务 ${id}`, prompt: id, startInPlanMode: false, baseRef: "main", createdAt: 1, updatedAt: 1 };
}

describe("多选发起：卡上的勾选与操作条", () => {
	let container: HTMLDivElement;
	let root: Root;
	const toggleTaskCardSelection = vi.fn();
	const requestStartSelectedTaskCards = vi.fn();
	const clearSelection = vi.fn();

	function selection(selectedKeys: string[]): BacklogTaskCardBatchStartSelectionContextValue {
		return {
			selectableTaskCardKeys: new Set(["a0001"]),
			selectedTaskCardKeys: new Set(selectedKeys),
			toggleTaskCardSelection,
			clearSelection,
			selectedTaskCardGroups:
				selectedKeys.length > 0 ? [{ deviceKey: "x", device: null, taskCards: [card("a0001")] }] : [],
			requestStartSelectedTaskCards,
		};
	}

	async function render(input: {
		columnId: BoardColumnId;
		selectedKeys?: string[];
		onClick?: (card: BoardCard) => void;
	}) {
		await act(async () =>
			root.render(
				<TooltipProvider>
					<BacklogTaskCardBatchStartSelectionProvider value={selection(input.selectedKeys ?? [])}>
						<TaskCardBody card={card("a0001")} columnId={input.columnId} onClick={input.onClick} />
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
		clearCompactTaskRowExpansionSessionForTests();
		act(() => root.unmount());
		container.remove();
		vi.unstubAllGlobals();
	});

	it("Backlog 的卡有勾选框；Shift 点卡是勾选、不打开编辑器，普通单击照常打开", async () => {
		const onClick = vi.fn();
		await render({ columnId: "backlog", onClick });
		const checkbox = container.querySelector<HTMLInputElement>("[data-backlog-task-card-batch-start-selection]");
		expect(checkbox).not.toBeNull();
		await act(async () => checkbox?.click());
		expect(toggleTaskCardSelection).toHaveBeenCalledWith("a0001");
		expect(onClick).not.toHaveBeenCalled();

		const surface = container.querySelector<HTMLElement>('[data-task-id="a0001"]');
		await act(async () =>
			surface?.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true, detail: 1 })),
		);
		expect(toggleTaskCardSelection).toHaveBeenCalledTimes(2);
		expect(onClick).not.toHaveBeenCalled();

		await act(async () => surface?.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
		expect(onClick).toHaveBeenCalledTimes(1);
		expect(toggleTaskCardSelection).toHaveBeenCalledTimes(2);
	});

	it("其他列的卡没有勾选框；没有选中时不显示操作条，有选中时显示张数并可启动", async () => {
		await render({ columnId: "review" });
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
});
