import type { TaskClosureOperationProgress } from "@runtime-task-closure-contract";
import { useEffect, useState } from "react";
import type { NonModalFloatingFormSubmissionProgress } from "@/components/floating-form-submission-progress";
import { readTaskCardWithBoardColumnInWorkspace } from "@/runtime/task-card-action-query";

export interface ClosureProgressTarget {
	workspaceId: string;
	taskId: string;
	expectedTaskIncarnationCreatedAtEpochMs: number;
	closureRequestId: string;
}

const labels: Record<TaskClosureOperationProgress["phase"], string> = {
	preserving: "正在保全成果并验证归档…",
	preservation_waiting_for_recovery: "成果保全失败，等待恢复",
	archive_verified: "归档已验证，正在结案…",
	closed_cleanup_pending: "已结案，等待清理工作树",
	completed: "结案与清理已完成",
	cancelled: "结案已取消",
};

// 浮窗可能已离开当前项目。只观察绑定的卡片投影，不从同号任务或未移入 Done 的操作日志推断已结案。
export function useTaskClosureSubmissionProgress(
	progress: NonModalFloatingFormSubmissionProgress | null,
	target?: ClosureProgressTarget | null,
) {
	const { workspaceId, taskId, expectedTaskIncarnationCreatedAtEpochMs: createdAt, closureRequestId } = target ?? {};
	const submissionId = progress?.status === "running" ? progress.submissionId : null;
	const [observed, setObserved] = useState<{ key: string; label: string } | null>(null);
	const key = JSON.stringify([workspaceId, taskId, createdAt, closureRequestId, submissionId]);
	useEffect(() => {
		setObserved(null);
		if (!submissionId || !workspaceId || !taskId || createdAt === undefined || !closureRequestId) return;
		const controller = new AbortController();
		const { signal } = controller;
		let timer: ReturnType<typeof setTimeout>;
		const refresh = async () => {
			let finished = false;
			try {
				const found = await readTaskCardWithBoardColumnInWorkspace(workspaceId, taskId, createdAt, signal);
				if (signal.aborted || found.taskCardLookupOutcome !== "task_card_found_on_workspace_board") return;
				const { taskCard, boardColumnIdContainingTaskCard } = found.taskCardSnapshot;
				if (taskCard.createdAt !== createdAt || taskCard.id !== taskId) return;
				const operation = taskCard.taskClosureOperationProgress;
				if (operation?.closureRequestId === closureRequestId) {
					const closed = operation.phase === "closed_cleanup_pending" || operation.phase === "completed";
					if (closed && boardColumnIdContainingTaskCard !== "trash") return;
					setObserved({ key, label: labels[operation.phase] });
					finished = operation.phase === "completed" || operation.phase === "cancelled";
				}
			} catch {
				// 进度读取失败不影响原提交，且不会发起新的结案请求。
			} finally {
				if (!signal.aborted && !finished) timer = setTimeout(refresh, 5000);
			}
		};
		timer = setTimeout(refresh, 2000);
		return () => {
			controller.abort();
			clearTimeout(timer);
		};
	}, [submissionId, key, workspaceId, taskId, createdAt, closureRequestId]);
	if (!progress || observed?.key !== key) return progress;
	return {
		...progress,
		currentStageLabel: observed.label,
		stages: progress.stages?.map((stage) =>
			stage.status === "active" ? { ...stage, label: observed.label } : stage,
		),
	};
}
