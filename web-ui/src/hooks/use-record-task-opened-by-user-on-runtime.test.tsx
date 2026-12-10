import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRecordTaskOpenedByUserOnRuntime } from "@/hooks/use-record-task-opened-by-user-on-runtime";

const record = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/cross-project-recently-active-task-switcher-query", () => ({
	recordTaskOpenedByUserOnRuntime: record,
}));

function Harness({ openedTaskId }: { openedTaskId: string | null }) {
	useRecordTaskOpenedByUserOnRuntime({ workspaceId: "ws", openedTaskId, isCurrentProjectBoardSettled: true });
	return null;
}

describe("useRecordTaskOpenedByUserOnRuntime", () => {
	let root: Root;
	let container: HTMLDivElement;
	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
		record.mockReset().mockResolvedValue({ recorded: true });
	});
	afterEach(() => {
		act(() => root.unmount());
		container.remove();
	});

	it("关闭任务后再次打开同一任务会重新记录 revisit", () => {
		act(() => root.render(<Harness openedTaskId="task-a" />));
		expect(record).toHaveBeenCalledTimes(1);
		act(() => root.render(<Harness openedTaskId={null} />));
		act(() => root.render(<Harness openedTaskId="task-a" />));
		expect(record).toHaveBeenCalledTimes(2);
		expect(record).toHaveBeenLastCalledWith("ws", "task-a");
	});
});
