// 10d58：任务创始来源的浏览器侧传输助手（`workUnit.getTaskCreationOrigin`）。
// 项目 ID 可以是本机的，也可以是另一台设备上项目的限定 ID（`<实例>~<workspaceId>`）：后者由本机 runtime 转发给所属实例，
// 应答里的「读取方」已由本机改成自己，界面据此判断「本机」。
// runtime 对账本问题不抛错（只给 recordState=unavailable）；这里再把传输失败与形状不合契约的应答也收成「暂不可读」，
// 调用方只需要处理一种结果。

import {
	type GetTaskCreationOriginResponse,
	type GetTaskCreatorCategoriesRequest,
	getTaskCreationOriginResponseSchema,
	TASK_CREATION_SOURCES,
	taskCreationSourcesResponseSchema,
} from "@runtime-task-creation-origin-contract";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

export async function fetchTaskCreationSources(
	workspaceId: string,
	tasks: GetTaskCreatorCategoriesRequest["tasks"],
	signal: AbortSignal,
) {
	const result = await getRuntimeTrpcClient(workspaceId).workUnit.getTaskCreatorCategories.query(
		{ tasks, includeSources: true },
		{ signal, context: { sendAsIndependentHttpRequest: true } },
	);
	if (Array.isArray(result)) throw new Error("对端尚不支持创建来源筛选");
	const { matches, sources } = taskCreationSourcesResponseSchema.parse(result);
	if (matches.length !== tasks.length || (sources && sources.length !== tasks.length))
		throw new Error("任务创建来源返回数量不符");
	// 旧设备没有 sources，更新的设备可能只在部分卡上使用了尚不认识的来源。
	return matches.map((match, index) => {
		const known = TASK_CREATION_SOURCES.find((source) => source === sources?.[index]);
		if (known) return known;
		if (match === null) return null;
		return match ? ("manual" as const) : ("legacy_non_manual" as const);
	});
}

export type TaskCreationOriginReadResult =
	| { taskCreationOriginReadOutcome: "read"; response: GetTaskCreationOriginResponse }
	| { taskCreationOriginReadOutcome: "read_failed"; failureMessage: string };

export async function fetchTaskCreationOriginOfKanbanBoardCard(input: {
	projectId: string;
	taskId: string;
	taskIncarnationCreatedAtEpochMs?: number;
}): Promise<TaskCreationOriginReadResult> {
	try {
		const response = await getRuntimeTrpcClient(input.projectId).workUnit.getTaskCreationOrigin.query({
			taskId: input.taskId,
			...(input.taskIncarnationCreatedAtEpochMs !== undefined
				? { taskIncarnationCreatedAtEpochMs: input.taskIncarnationCreatedAtEpochMs }
				: {}),
		});
		// 元数据只是展示：应答形状不对（版本错配、转发改写出错……）就当暂不可读，绝不让它拖垮所在的浮层。
		const parsed = getTaskCreationOriginResponseSchema.safeParse(response);
		if (!parsed.success) {
			return {
				taskCreationOriginReadOutcome: "read_failed",
				failureMessage: `创始来源应答形状不符合契约：${parsed.error.issues[0]?.message ?? "未知问题"}`,
			};
		}
		return { taskCreationOriginReadOutcome: "read", response: parsed.data };
	} catch (error) {
		return {
			taskCreationOriginReadOutcome: "read_failed",
			failureMessage: error instanceof Error ? error.message : String(error),
		};
	}
}
