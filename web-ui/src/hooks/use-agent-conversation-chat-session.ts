// 管理结构化会话的消息列表、发送与取消。
// It merges loaded history with streamed updates and guards against stale task
// switches so chat surfaces can stay reactive without duplicating logic.
import type { ManagedTaskPromptDeliveryOrigin, RuntimeTaskChatSendRequest } from "@runtime-contract";
import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentConversationChatActionResult } from "@/hooks/use-agent-conversation-chat-runtime-actions";
import type { RuntimeTaskChatMessage, RuntimeTaskImage, RuntimeTaskSessionMode } from "@/runtime/types";

export type AgentConversationChatMessage = RuntimeTaskChatMessage;

interface UseAgentConversationChatSessionInput {
	generation?: string | null;
	refreshKey?: number | string;
	taskId: string;
	onSendMessage?: (
		taskId: string,
		text: string,
		options?: {
			mode?: RuntimeTaskSessionMode;
			images?: RuntimeTaskImage[];
			deliveryOrigin?: ManagedTaskPromptDeliveryOrigin;
			expectedRecovery?: RuntimeTaskChatSendRequest["expectedRecovery"];
		},
	) => Promise<AgentConversationChatActionResult>;
	onCancelTurn?: (taskId: string) => Promise<{ ok: boolean; message?: string }>;
	onLoadMessages?: (taskId: string) => Promise<AgentConversationChatMessage[] | null>;
	incomingMessages?: AgentConversationChatMessage[] | null;
	incomingMessage?: AgentConversationChatMessage | null;
}

interface UseAgentConversationChatSessionResult {
	messages: AgentConversationChatMessage[];
	// 正在发送，或消息列表还在加载。
	isSending: boolean;
	isSendInFlight: boolean;
	isSnapshotVerified: boolean;
	retrySnapshot?: () => void;
	showAcceptedMessage: (acceptedMessage: AgentConversationChatMessage | null) => void;
	isCanceling: boolean;
	error: string | null;
	sendMessage: (
		text: string,
		options?: {
			mode?: RuntimeTaskSessionMode;
			images?: RuntimeTaskImage[];
			deliveryOrigin?: ManagedTaskPromptDeliveryOrigin;
			expectedRecovery?: RuntimeTaskChatSendRequest["expectedRecovery"];
		},
	) => Promise<boolean>;
	cancelTurn: () => Promise<boolean>;
}

function areMessagesEqual(left: AgentConversationChatMessage, right: AgentConversationChatMessage): boolean {
	return (
		left.projection?.sequence === right.projection?.sequence &&
		left.content === right.content &&
		left.role === right.role &&
		left.createdAt === right.createdAt &&
		JSON.stringify(left.meta ?? null) === JSON.stringify(right.meta ?? null)
	);
}

function upsertMessage(
	currentMessages: AgentConversationChatMessage[],
	nextMessage: AgentConversationChatMessage,
): AgentConversationChatMessage[] {
	const existingIndex = currentMessages.findIndex((message) => message.id === nextMessage.id);
	if (existingIndex < 0) {
		return [...currentMessages, nextMessage];
	}
	const existingMessage = currentMessages[existingIndex];
	// 流式 chunk 常会带着同一引用重发同一条消息：引用相等时直接短路，跳过 areMessagesEqual 的字段比对与 JSON.stringify(meta)。
	if (
		existingMessage?.projection &&
		nextMessage.projection &&
		existingMessage.projection.generation === nextMessage.projection.generation &&
		existingMessage.projection.sequence > nextMessage.projection.sequence
	)
		return currentMessages;
	if (existingMessage === nextMessage || !existingMessage || areMessagesEqual(existingMessage, nextMessage)) {
		return currentMessages;
	}
	const nextMessages = [...currentMessages];
	nextMessages[existingIndex] = nextMessage;
	return nextMessages;
}

function mergeMessages(
	baseMessages: AgentConversationChatMessage[],
	additionalMessages: AgentConversationChatMessage[],
): AgentConversationChatMessage[] {
	return additionalMessages.reduce((nextMessages, message) => upsertMessage(nextMessages, message), [...baseMessages]);
}

export function useAgentConversationChatSession({
	generation,
	refreshKey,
	taskId,
	onSendMessage,
	onCancelTurn,
	onLoadMessages,
	incomingMessages = null,
	incomingMessage = null,
}: UseAgentConversationChatSessionInput): UseAgentConversationChatSessionResult {
	const [messages, setMessages] = useState<AgentConversationChatMessage[]>([]);
	const [isSending, setIsSending] = useState(false);
	const [isCanceling, setIsCanceling] = useState(false);
	const [isLoading, setIsLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// 请求返回时用户可能已切到另一张卡：结果只写给发起时的那一张。
	const [snapshotAttempt, setSnapshotAttempt] = useState(0);
	const snapshotKey = JSON.stringify([taskId, generation, refreshKey, snapshotAttempt]);
	const requiresVerification = Boolean(generation || refreshKey !== undefined);
	const [verifiedSnapshotKey, setVerifiedSnapshotKey] = useState<string | null>(null);
	const [snapshotFailure, setSnapshotFailure] = useState<{ key: string; message: string } | null>(null);
	const latestMessages = useRef(messages);
	latestMessages.current = messages;
	const clearCount = useRef(0);
	const currentMessage = useCallback(
		(m: AgentConversationChatMessage) =>
			!generation ||
			(m.projection?.generation === generation &&
				m.projection.conversationSessionId === taskId &&
				m.projection.workspaceTaskId === taskId),
		[generation, taskId],
	);
	const shownSnapshotRef = useRef(snapshotKey);
	shownSnapshotRef.current = snapshotKey;

	useEffect(() => {
		setMessages([]);
		setVerifiedSnapshotKey(null);
		setError(null);
	}, [taskId, generation]);

	useEffect(() => {
		if (!onLoadMessages) {
			setMessages([]);
			return;
		}
		setError(null);
		setVerifiedSnapshotKey(null);
		setSnapshotFailure(null);
		let cancelled = false;
		const before = clearCount.current;
		const beforeMessages = new Set(latestMessages.current);
		setIsLoading(true);
		void onLoadMessages(taskId)
			.then((loadedMessages) => {
				if (cancelled) {
					return;
				}
				if (!loadedMessages && requiresVerification) {
					setSnapshotFailure({ key: snapshotKey, message: "未能核验对话，请检查连接后重试。" });
					return;
				}
				if (before !== clearCount.current) {
					if (loadedMessages && requiresVerification) setVerifiedSnapshotKey(snapshotKey);
					return;
				}
				const snapshot = loadedMessages?.filter(currentMessage) ?? [];
				// 已失效的待答不能从断线前的缓存复活。保留请求发出后才收到的同代增量。
				setMessages((currentMessages) =>
					mergeMessages(
						snapshot,
						currentMessages.filter((m) => currentMessage(m) && (!generation || !beforeMessages.has(m))),
					),
				);
				setVerifiedSnapshotKey(snapshotKey);
			})
			.catch((loadError) => {
				if (cancelled) {
					return;
				}
				const message = loadError instanceof Error ? loadError.message : String(loadError);
				if (requiresVerification) setSnapshotFailure({ key: snapshotKey, message: message || "无法核验对话。" });
				else setError(message);
			})
			.finally(() => {
				if (!cancelled) {
					setIsLoading(false);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [onLoadMessages, taskId, currentMessage, snapshotKey, generation, requiresVerification]);

	useEffect(() => {
		if (incomingMessages === null) {
			return;
		}
		if (incomingMessages.length === 0) {
			clearCount.current++;
			setMessages([]);
			return;
		}
		const updates = incomingMessages.filter(currentMessage);
		if (updates.length) setMessages((currentMessages) => mergeMessages(currentMessages, updates));
	}, [incomingMessages, currentMessage]);

	useEffect(() => {
		if (!incomingMessage || !currentMessage(incomingMessage)) {
			return;
		}
		setMessages((currentMessages) => upsertMessage(currentMessages, incomingMessage));
	}, [incomingMessage, currentMessage]);

	const cancelTurn = useCallback(async (): Promise<boolean> => {
		if (!onCancelTurn || isCanceling) {
			return false;
		}
		setError(null);
		setIsCanceling(true);
		try {
			const result = await onCancelTurn(taskId);
			if (!result.ok) {
				setError(result.message ?? "Could not cancel turn.");
				return false;
			}
			return true;
		} catch (cancelError) {
			const message = cancelError instanceof Error ? cancelError.message : String(cancelError);
			setError(message);
			return false;
		} finally {
			setIsCanceling(false);
		}
	}, [isCanceling, onCancelTurn, taskId]);

	const sendMessage = useCallback(
		async (
			text: string,
			options?: {
				mode?: RuntimeTaskSessionMode;
				images?: RuntimeTaskImage[];
				deliveryOrigin?: ManagedTaskPromptDeliveryOrigin;
				expectedRecovery?: RuntimeTaskChatSendRequest["expectedRecovery"];
			},
		): Promise<boolean> => {
			const trimmed = text.trim();
			const hasImages = Boolean(options?.images && options.images.length > 0);
			if ((!trimmed && !hasImages) || !onSendMessage) {
				return false;
			}

			setError(null);
			setIsSending(true);

			try {
				const result = options
					? await onSendMessage(taskId, trimmed, options)
					: await onSendMessage(taskId, trimmed);
				if (!result.ok) {
					const message = result.message ?? "Could not send message.";
					setError(message);
					return false;
				}
				const sentMessage = result.chatMessage ?? null;
				if (shownSnapshotRef.current !== snapshotKey) return true;
				if (sentMessage && currentMessage(sentMessage)) {
					setMessages((currentMessages) => upsertMessage(currentMessages, sentMessage));
				} else if (onLoadMessages) {
					// 请求已被受理，刷新失败不能把本次发送误报为失败。
					const loadedMessages = await onLoadMessages(taskId).catch(() => null);
					if (shownSnapshotRef.current === snapshotKey && loadedMessages)
						setMessages((previous) =>
							generation ? mergeMessages(loadedMessages.filter(currentMessage), previous) : loadedMessages,
						);
				}
				return true;
			} catch (sendError) {
				const message = sendError instanceof Error ? sendError.message : String(sendError);
				setError(message);
				return false;
			} finally {
				setIsSending(false);
			}
		},
		[onLoadMessages, onSendMessage, taskId, currentMessage, generation, snapshotKey],
	);

	// 经共享发送模块发出的消息由这里补进列表：有回显就直接显示，没有就重新读一次。
	const showAcceptedMessage = useCallback(
		(acceptedMessage: AgentConversationChatMessage | null) => {
			if (shownSnapshotRef.current !== snapshotKey) return;
			if (acceptedMessage && currentMessage(acceptedMessage)) {
				setMessages((currentMessages) => upsertMessage(currentMessages, acceptedMessage));
				return;
			}
			void onLoadMessages?.(taskId)
				.then((loadedMessages) => {
					if (loadedMessages && shownSnapshotRef.current === snapshotKey)
						setMessages((currentMessages) =>
							mergeMessages(loadedMessages.filter(currentMessage), currentMessages),
						);
				})
				.catch(() => undefined);
		},
		[onLoadMessages, taskId, currentMessage, snapshotKey],
	);

	const isSnapshotVerified = !requiresVerification || !onLoadMessages || verifiedSnapshotKey === snapshotKey;
	const verificationError =
		!isSnapshotVerified && snapshotFailure?.key === snapshotKey ? snapshotFailure.message : null;
	return {
		messages,
		isSnapshotVerified,
		retrySnapshot: verificationError && !isLoading ? () => setSnapshotAttempt((n) => n + 1) : undefined,
		isSending: isSending || isLoading,
		isSendInFlight: isSending,
		showAcceptedMessage,
		isCanceling,
		error: verificationError ?? error,
		sendMessage,
		cancelTurn,
	};
}
