// 任务聊天的发送、取消和历史读取共用同一组运行时接口。
import type { RuntimeTaskChatSendRequest } from "@runtime-contract";
import { useCallback, useRef } from "react";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	ManagedTaskPromptDeliveryOrigin,
	RuntimeTaskChatMessage,
	RuntimeTaskImage,
	RuntimeTaskSessionMode,
	RuntimeTaskSessionSummary,
} from "@/runtime/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

export interface AgentConversationChatActionResult {
	ok: boolean;
	message?: string;
	chatMessage?: RuntimeTaskChatMessage | null;
}

export interface SendAgentConversationChatMessageOptions {
	expectedRecovery?: RuntimeTaskChatSendRequest["expectedRecovery"];
	deliveryOrigin?: ManagedTaskPromptDeliveryOrigin;
	manualGitAction?: "commit" | "pr";
	mode?: RuntimeTaskSessionMode;
	images?: RuntimeTaskImage[];
}

interface UseAgentConversationChatRuntimeActionsInput {
	currentProjectId: string | null;
	onSessionSummary?: (summary: RuntimeTaskSessionSummary) => void;
}

interface UseAgentConversationChatRuntimeActionsResult {
	sendTaskChatMessage: (
		taskId: string,
		text: string,
		options?: SendAgentConversationChatMessageOptions,
	) => Promise<AgentConversationChatActionResult>;
	loadTaskChatMessages: (taskId: string) => Promise<RuntimeTaskChatMessage[] | null>;
	abortTaskChatTurn: (taskId: string) => Promise<AgentConversationChatActionResult>;
	cancelTaskChatTurn: (taskId: string) => Promise<AgentConversationChatActionResult>;
	resolveTaskAgentUserDecision: (
		taskId: string,
		decisionId: string,
		optionId: string | null,
		answers?: Record<string, string[]>,
	) => Promise<AgentConversationChatActionResult>;
}

function toErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

// 同一条消息「发出后没拿到结论」再发一次时，必须沿用上一次的投递请求标识：所属 runtime 按它去重。
// 换一个新标识，网络中断、跨实例转发超时之后用户点重发，会让 agent 收到两条一样的消息。
// 只有拿到明确结论（受理成功，或被明确拒绝）才换新标识；内容一变就是另一条消息。
function describeTaskChatMessageForRetryIdentity(
	text: string,
	options: SendAgentConversationChatMessageOptions | undefined,
): string {
	return JSON.stringify({
		text,
		mode: options?.mode ?? null,
		expectedRecovery: options?.expectedRecovery,
		deliveryOrigin: options?.deliveryOrigin ?? null,
		manualGitAction: options?.manualGitAction ?? null,
		// 图片正文可能很大，只取能区分不同图片的摘要。
		images: (options?.images ?? []).map((image) => [
			image.mimeType,
			image.data.length,
			image.data.slice(0, 64),
			image.data.slice(-64),
		]),
	});
}

export function useAgentConversationChatRuntimeActions({
	currentProjectId,
	onSessionSummary,
}: UseAgentConversationChatRuntimeActionsInput): UseAgentConversationChatRuntimeActionsResult {
	// 键：项目 + 任务；值：上一次结果未确认的那条消息与它用过的投递请求标识。
	const unconfirmedDeliveryByTaskRef = useRef(new Map<string, { message: string; deliveryRequestId: string }>());
	const sendTaskChatMessage = useCallback(
		async (
			taskId: string,
			text: string,
			options?: SendAgentConversationChatMessageOptions,
		): Promise<AgentConversationChatActionResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			const retryKey = `${currentProjectId}\u0000${taskId}`;
			const message = describeTaskChatMessageForRetryIdentity(text, options);
			const previousUnconfirmed = unconfirmedDeliveryByTaskRef.current.get(retryKey);
			const deliveryRequestId =
				previousUnconfirmed?.message === message
					? previousUnconfirmed.deliveryRequestId
					: createRandomUuidV4WithInsecureContextFallback();
			try {
				// 先登记再发：请求发出后页面才收到异常时，重发能找回这个标识。
				unconfirmedDeliveryByTaskRef.current.set(retryKey, { message, deliveryRequestId });
				const payload = await getRuntimeTrpcClient(currentProjectId).runtime.sendTaskChatMessage.mutate({
					taskId,
					targetTaskConversationSessionId: taskId,
					text,
					deliveryRequestId,
					...(options?.expectedRecovery ? { expectedRecovery: options.expectedRecovery } : {}),
					...(options?.deliveryOrigin ? { deliveryOrigin: options.deliveryOrigin } : {}),
					...(options?.manualGitAction ? { manualGitAction: options.manualGitAction } : {}),
					...(options?.images && options.images.length > 0 ? { images: options.images } : {}),
					...(options?.mode ? { mode: options.mode } : {}),
				});
				// 拿到了明确结论：下一次发送用新标识。
				unconfirmedDeliveryByTaskRef.current.delete(retryKey);
				if (!payload.ok) {
					return { ok: false, message: payload.error ?? "Task chat message failed." };
				}
				if (payload.summary) {
					onSessionSummary?.(payload.summary);
				}
				return {
					ok: true,
					chatMessage: payload.message ?? null,
				};
			} catch (error) {
				return { ok: false, message: toErrorMessage(error) };
			}
		},
		[currentProjectId, onSessionSummary],
	);

	const loadTaskChatMessages = useCallback(
		async (taskId: string): Promise<RuntimeTaskChatMessage[] | null> => {
			if (!currentProjectId) {
				return null;
			}
			const payload = await getRuntimeTrpcClient(currentProjectId)
				.runtime.getTaskChatMessages.query({ taskId })
				.catch(() => null);
			if (payload && !payload.ok && payload.error) throw new Error(payload.error);
			return payload?.ok ? payload.messages : null;
		},
		[currentProjectId],
	);

	const abortTaskChatTurn = useCallback(
		async (taskId: string): Promise<AgentConversationChatActionResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			try {
				const payload = await getRuntimeTrpcClient(currentProjectId).runtime.abortTaskChatTurn.mutate({ taskId });
				if (!payload.ok) {
					return { ok: false, message: payload.error ?? "Could not abort chat turn." };
				}
				if (payload.summary) {
					onSessionSummary?.(payload.summary);
				}
				return { ok: true };
			} catch (error) {
				return { ok: false, message: toErrorMessage(error) };
			}
		},
		[currentProjectId, onSessionSummary],
	);

	// ACP agent 在等用户拍板（工具授权 / 计划批准）时把决策回传给它。
	const resolveTaskAgentUserDecision = useCallback(
		async (
			taskId: string,
			decisionId: string,
			optionId: string | null,
			answers?: Record<string, string[]>,
		): Promise<AgentConversationChatActionResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			try {
				const payload = await getRuntimeTrpcClient(currentProjectId).runtime.resolveTaskAgentUserDecision.mutate({
					taskId,
					decisionId,
					outcome: optionId || answers ? "selected" : "cancelled",
					...(answers ? { answers } : {}),
					...(optionId ? { optionId } : {}),
				});
				if (!payload.ok) {
					return { ok: false, message: payload.error ?? "Could not send that decision to the agent." };
				}
				return { ok: true };
			} catch (error) {
				return { ok: false, message: toErrorMessage(error) };
			}
		},
		[currentProjectId],
	);

	const cancelTaskChatTurn = useCallback(
		async (taskId: string): Promise<AgentConversationChatActionResult> => {
			if (!currentProjectId) {
				return { ok: false, message: "No project selected." };
			}
			try {
				const payload = await getRuntimeTrpcClient(currentProjectId).runtime.cancelTaskChatTurn.mutate({ taskId });
				if (!payload.ok) {
					return { ok: false, message: payload.error ?? "Could not cancel chat turn." };
				}
				if (payload.summary) {
					onSessionSummary?.(payload.summary);
				}
				return { ok: true };
			} catch (error) {
				return { ok: false, message: toErrorMessage(error) };
			}
		},
		[currentProjectId, onSessionSummary],
	);

	return {
		resolveTaskAgentUserDecision,
		sendTaskChatMessage,
		loadTaskChatMessages,
		abortTaskChatTurn,
		cancelTaskChatTurn,
	};
}
