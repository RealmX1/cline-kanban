// 10d58：读取一张卡的创始来源。只在调用方挂载时读一次（详情浮层打开、手机卡头展开），不进看板推流、不轮询。
// 读不到不报错打断任何界面，只交给展示模型显示「暂不可读」。

import { useEffect, useState } from "react";
import {
	fetchTaskCreationOriginOfKanbanBoardCard,
	type TaskCreationOriginReadResult,
} from "@/runtime/task-creation-origin-query";

export function useTaskCreationOrigin(input: {
	projectId: string | null;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
}): TaskCreationOriginReadResult | null {
	const { projectId, taskId, taskIncarnationCreatedAtEpochMs } = input;
	const [readResult, setReadResult] = useState<{ key: string; result: TaskCreationOriginReadResult } | null>(null);
	const key = JSON.stringify([projectId, taskId, taskIncarnationCreatedAtEpochMs]);
	useEffect(() => {
		if (!projectId) return;
		let cancelled = false;
		void fetchTaskCreationOriginOfKanbanBoardCard({ projectId, taskId, taskIncarnationCreatedAtEpochMs }).then(
			(result) => {
				if (!cancelled) setReadResult({ key, result });
			},
		);
		return () => {
			cancelled = true;
		};
	}, [key, projectId, taskId, taskIncarnationCreatedAtEpochMs]);
	if (!projectId) {
		return { taskCreationOriginReadOutcome: "read_failed", failureMessage: "当前没有项目上下文。" };
	}
	return readResult?.key === key ? readResult.result : null;
}
