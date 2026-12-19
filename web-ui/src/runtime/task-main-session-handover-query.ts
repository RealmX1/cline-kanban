import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	TaskMainSessionHandoverInterruptRequest,
	TaskMainSessionHandoverRecoverWithNewAgentSessionRequest,
	TaskMainSessionHandoverRecoverWithNewCodexSessionRequest,
	TaskMainSessionHandoverRequest,
} from "@/runtime/types";

function independentRequest(timeoutMs: number, signal?: AbortSignal) {
	const timeout = AbortSignal.timeout(timeoutMs);
	return {
		context: { sendAsIndependentHttpRequest: true },
		signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
	};
}

export async function getTaskMainSessionHandoverStatus(workspaceId: string, taskId: string, signal?: AbortSignal) {
	return await getRuntimeTrpcClient(workspaceId).runtime.getTaskMainSessionHandoverStatus.query(
		{ taskId },
		independentRequest(25_000, signal),
	);
}

export async function interruptTaskMainSessionHandover(
	workspaceId: string,
	input: TaskMainSessionHandoverInterruptRequest,
) {
	return await getRuntimeTrpcClient(workspaceId).runtime.interruptTaskMainSessionHandover.mutate(
		input,
		independentRequest(30_000),
	);
}

export async function recoverTaskMainSessionHandoverWithNewCodexSession(
	workspaceId: string,
	input: TaskMainSessionHandoverRecoverWithNewCodexSessionRequest,
) {
	return await getRuntimeTrpcClient(workspaceId).runtime.recoverTaskMainSessionHandoverWithNewCodexSession.mutate(
		input,
	);
}

export async function recoverTaskMainSessionHandoverWithNewAgentSession(
	workspaceId: string,
	input: TaskMainSessionHandoverRecoverWithNewAgentSessionRequest,
) {
	return await getRuntimeTrpcClient(workspaceId).runtime.recoverTaskMainSessionHandoverWithNewAgentSession.mutate(
		input,
	);
}

export async function prepareTaskMainSessionHandover(workspaceId: string, taskId: string) {
	return await getRuntimeTrpcClient(workspaceId).runtime.prepareTaskMainSessionHandover.query(
		{ taskId },
		independentRequest(25_000),
	);
}

export async function requestTaskMainSessionHandover(workspaceId: string, input: TaskMainSessionHandoverRequest) {
	return await getRuntimeTrpcClient(workspaceId).runtime.requestTaskMainSessionHandover.mutate(
		input,
		independentRequest(30_000),
	);
}

export async function cancelTaskMainSessionHandover(
	workspaceId: string,
	taskId: string,
	finish?: { finishInitialPromptWait: true; expectedHandoverId: string },
) {
	return await getRuntimeTrpcClient(workspaceId).runtime.cancelTaskMainSessionHandover.mutate({ taskId, ...finish });
}

export async function retryTaskMainSessionHandover(workspaceId: string, taskId: string, expectedHandoverId?: string) {
	return await getRuntimeTrpcClient(workspaceId).runtime.retryTaskMainSessionHandover.mutate({
		taskId,
		expectedHandoverId,
	});
}
