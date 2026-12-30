import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useTaskClosureSubmissionProgress } from "./use-task-closure-submission-progress";

const readCard = vi.hoisted(() => vi.fn());
vi.mock("@/runtime/task-card-action-query", () => ({ readTaskCardWithBoardColumnInWorkspace: readCard }));

it("只展示绑定结案的真实进度，跨代、未移列及卸载后不误报", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	const container = document.createElement("div");
	const root = createRoot(container);
	const progress = { submissionId: "submit", status: "running" as const, currentStageLabel: "提交中", startedAtMs: 1 };
	function Stage({ createdAt }: { createdAt: number }) {
		const result = useTaskClosureSubmissionProgress(progress, {
			workspaceId: "local",
			taskId: "task",
			expectedTaskIncarnationCreatedAtEpochMs: createdAt,
			closureRequestId: "current",
		});
		return result?.currentStageLabel;
	}
	const sample = (phase: string, closureRequestId = "current", column = "review") => ({
		taskCardLookupOutcome: "task_card_found_on_workspace_board",
		taskCardSnapshot: {
			boardColumnIdContainingTaskCard: column,
			taskCard: { id: "task", createdAt: 1, taskClosureOperationProgress: { phase, closureRequestId } },
		},
	});
	readCard
		.mockResolvedValueOnce(sample("completed", "old", "trash"))
		.mockResolvedValueOnce(sample("preserving"))
		.mockRejectedValueOnce(new Error("断线"))
		.mockResolvedValueOnce(sample("preservation_waiting_for_recovery"))
		.mockResolvedValueOnce(sample("archive_verified"))
		.mockResolvedValueOnce({ taskCardLookupOutcome: "task_card_not_found_on_workspace_board" })
		.mockResolvedValueOnce(sample("closed_cleanup_pending"))
		.mockResolvedValueOnce(sample("closed_cleanup_pending", "current", "trash"))
		.mockResolvedValueOnce(sample("closed_cleanup_pending"));
	try {
		await act(async () => root.render(<Stage createdAt={1} />));
		for (const expected of [
			"提交中",
			"正在保全成果",
			"正在保全成果",
			"保全失败",
			"归档已验证",
			"归档已验证",
			"归档已验证",
			"已结案",
		]) {
			await act(async () => {
				await vi.advanceTimersToNextTimerAsync();
			});
			expect(container.textContent).toContain(expected);
		}
		await act(async () => root.render(<Stage createdAt={2} />));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5000);
		});
		expect(container.textContent).toBe("提交中");
		await act(async () => root.render(<Stage createdAt={3} />));
		await act(async () => root.render(<Stage createdAt={1} />));
		await act(async () => {
			await vi.advanceTimersByTimeAsync(5000);
		});
		expect(container.textContent).not.toContain("已结案");
	} finally {
		act(() => root.unmount());
		vi.useRealTimers();
		vi.unstubAllGlobals();
	}
});
