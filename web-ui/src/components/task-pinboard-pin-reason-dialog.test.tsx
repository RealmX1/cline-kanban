import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	TaskPinboardPinReasonDialog,
	type TaskPinboardPinReasonDialogRequest,
} from "@/components/task-pinboard-pin-reason-dialog";

const request: TaskPinboardPinReasonDialogRequest = {
	workspaceId: "ws",
	taskId: "task-a",
	taskTitle: "Task A",
	taskIncarnationCreatedAtEpochMs: 1,
	isEditingExistingPin: false,
	initialPinReason: "",
	initialRevisitWithinMs: 259_200_000,
};

describe("TaskPinboardPinReasonDialog revisit", () => {
	let root: Root;
	let container: HTMLDivElement;
	const onConfirm = vi.fn();
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
		onConfirm.mockReset();
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("新置顶默认三天，可改为一天并随确认提交", async () => {
		act(() =>
			root.render(<TaskPinboardPinReasonDialog request={request} onCancel={vi.fn()} onConfirm={onConfirm} />),
		);
		const select = document.querySelector<HTMLSelectElement>("select");
		expect(select?.value).toBe("259200000");
		act(() => {
			if (select) {
				select.value = "86400000";
				select.dispatchEvent(new Event("change", { bubbles: true }));
			}
		});
		await act(async () => {
			[...document.querySelectorAll("button")].find((button) => button.textContent === "Pin")?.click();
			await Promise.resolve();
		});
		expect(onConfirm).toHaveBeenCalledWith("task-a", "", 86_400_000);
	});

	it("已有永久关注保持无提醒", () => {
		act(() =>
			root.render(
				<TaskPinboardPinReasonDialog
					request={{ ...request, isEditingExistingPin: true, initialRevisitWithinMs: null }}
					onCancel={vi.fn()}
					onConfirm={onConfirm}
				/>,
			),
		);
		expect(document.querySelector<HTMLSelectElement>("select")?.value).toBe("never");
	});
});
