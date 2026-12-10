import { TRPCError } from "@trpc/server";

// 仅用于表达真正的任务身份冲突（同 ID 任务已换世 / 原任务已被永久删除或不在看板），
// 与启动准备期卡片编辑、仓库变化、复核失效等可重试的普通 TRPCError(CONFLICT) 区分开来。
export class TaskIncarnationIdentityConflictError extends TRPCError {
	constructor(message: string, options?: { cause?: unknown }) {
		super({
			code: "CONFLICT",
			message,
			cause: options?.cause,
		});
		this.name = "TaskIncarnationIdentityConflictError";
	}
}
