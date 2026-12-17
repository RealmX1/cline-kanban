// 任务消息草稿的浏览器侧传输。草稿始终存在浏览器正在连接的这台实例上，所以用不带工作区的 client。
import type { TaskMessageDraftSaveRequest, TaskMessageDraftSaveResponse } from "@runtime-contract";
import type { RuntimeAppRouterOutputs } from "@runtime-trpc";
import { TRPCClientError } from "@trpc/client";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

const TASK_MESSAGE_DRAFT_REQUEST_TIMEOUT_MS = 15_000;

/** 请求到达运行时并被明确答复为错误时的 HTTP 状态；没拿到答复（断网、超时）时是 undefined。 */
export function readTrpcErrorHttpStatus(error: unknown): number | undefined {
	return error instanceof TRPCClientError
		? (error.data as { httpStatus?: number } | null | undefined)?.httpStatus
		: undefined;
}

export interface TaskMessageDraftDocumentApi {
	list: (knownRevision: string | undefined) => Promise<RuntimeAppRouterOutputs["taskMessageDraft"]["list"]>;
	save: (request: TaskMessageDraftSaveRequest) => Promise<TaskMessageDraftSaveResponse>;
}

export const taskMessageDraftDocumentApi: TaskMessageDraftDocumentApi = {
	list: (knownRevision) =>
		getRuntimeTrpcClient(null).taskMessageDraft.list.query(
			{ knownRevision },
			{ signal: AbortSignal.timeout(TASK_MESSAGE_DRAFT_REQUEST_TIMEOUT_MS) },
		),
	save: (request) =>
		getRuntimeTrpcClient(null).taskMessageDraft.save.mutate(request, {
			signal: AbortSignal.timeout(TASK_MESSAGE_DRAFT_REQUEST_TIMEOUT_MS),
		}),
};
