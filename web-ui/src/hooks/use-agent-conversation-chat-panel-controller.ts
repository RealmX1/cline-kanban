// 为共享结构化聊天面板构建视图状态。
// Keep panel-specific UI state here so the panel component can stay mostly
// declarative and shared across detail and sidebar surfaces.

import { isNativeChatTransport } from "@runtime-agent-session-transport-selection";
import { looksLikePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { resolveSessionFacets } from "@runtime-session-activity";
import { useCallback, useEffect, useState } from "react";
import type { AgentConversationChatActionResult } from "@/hooks/use-agent-conversation-chat-runtime-actions";
import {
	type AgentConversationChatMessage,
	useAgentConversationChatSession,
} from "@/hooks/use-agent-conversation-chat-session";
import {
	type TaskMessageDraftController,
	type TaskMessageDraftTarget,
	useTaskMessageDraft,
} from "@/hooks/use-task-message-draft";
import type { RuntimeTaskImage, RuntimeTaskSessionMode, RuntimeTaskSessionSummary } from "@/runtime/types";
import { taskMessageDraftDelivery } from "@/state/task-message-draft-delivery";
import { serializeTaskMessageDraftKey } from "@/state/task-message-draft-session";
import { useTaskWorkspaceSnapshotValue } from "@/stores/workspace-metadata-store";

interface UseAgentConversationChatPanelControllerInput {
	refreshKey?: number | string;
	taskId: string;
	// 给出时，文字存进按卡绑定的共享草稿并经共享发送模块送达；缺省（没有任务卡的宿主）只存在本组件里。
	messageDraftTarget?: TaskMessageDraftTarget | null;
	summary: RuntimeTaskSessionSummary | null;
	taskColumnId?: string;
	onSendMessage?: (
		taskId: string,
		text: string,
		options?: { mode?: RuntimeTaskSessionMode; images?: RuntimeTaskImage[] },
	) => Promise<AgentConversationChatActionResult>;
	onCancelTurn?: (taskId: string) => Promise<{ ok: boolean; message?: string }>;
	onLoadMessages?: (taskId: string) => Promise<AgentConversationChatMessage[] | null>;
	incomingMessages?: AgentConversationChatMessage[] | null;
	incomingMessage?: AgentConversationChatMessage | null;
	onCommit?: () => void;
	onOpenPr?: () => void;
	onMoveToTrash?: () => void;
	onMoveToValidation?: () => void;
	showMoveToTrash?: boolean;
	showMoveToValidation?: boolean;
}

interface UseAgentConversationChatPanelControllerResult {
	draft: string;
	setDraft: (draft: string) => void;
	messageDraft: TaskMessageDraftController;
	canEdit: boolean;
	handleSendDraftAfterAgentTurn: (() => void) | undefined;
	messages: AgentConversationChatMessage[];
	error: string | null;
	isSending: boolean;
	isSnapshotVerified: boolean;
	retrySnapshot?: () => void;
	isCanceling: boolean;
	canSend: boolean;
	canCancel: boolean;
	showReviewActions: boolean;
	showAgentProgressIndicator: boolean;
	showActionFooter: boolean;
	handleSendText: (text: string, mode?: RuntimeTaskSessionMode, images?: RuntimeTaskImage[]) => Promise<boolean>;
	handleSendDraft: (mode?: RuntimeTaskSessionMode, images?: RuntimeTaskImage[], resume?: boolean) => Promise<boolean>;
	handleCancelTurn: () => void;
}

export function useAgentConversationChatPanelController({
	refreshKey,
	taskId,
	messageDraftTarget = null,
	summary,
	taskColumnId = "in_progress",
	onSendMessage,
	onCancelTurn,
	onLoadMessages,
	incomingMessages = null,
	incomingMessage = null,
	onCommit,
	onOpenPr,
	onMoveToTrash,
	onMoveToValidation,
	showMoveToTrash = false,
	showMoveToValidation = false,
}: UseAgentConversationChatPanelControllerInput): UseAgentConversationChatPanelControllerResult {
	const messageDraft = useTaskMessageDraft(messageDraftTarget);
	const isDraftShared = messageDraftTarget !== null;
	const localChat = isNativeChatTransport(summary?.agentId, summary?.sessionTransport);
	const localDraft =
		messageDraftTarget && !looksLikePeerKanbanInstanceQualifiedWorkspaceId(messageDraftTarget.workspaceId);
	// 文字始终跟着它所属的会话：宿主换 taskId 时不会把上一张卡的内容带过来。
	const [unsharedDraftByTaskId, setUnsharedDraftByTaskId] = useState<Readonly<Record<string, string>>>({});
	const draft = isDraftShared ? messageDraft.text : (unsharedDraftByTaskId[taskId] ?? "");
	const setSharedDraft = messageDraft.setText;
	const setDraft = useCallback(
		(text: string) => {
			if (isDraftShared) setSharedDraft(text);
			else setUnsharedDraftByTaskId((current) => ({ ...current, [taskId]: text }));
		},
		[isDraftShared, setSharedDraft, taskId],
	);
	const reviewWorkspaceSnapshot = useTaskWorkspaceSnapshotValue(taskId);
	const {
		messages,
		isSending,
		isSendInFlight,
		isSnapshotVerified,
		retrySnapshot,
		isCanceling,
		error,
		sendMessage,
		showAcceptedMessage,
		cancelTurn,
	} = useAgentConversationChatSession({
		refreshKey,
		generation: localChat ? (summary?.runtimeSessionIncarnationId ?? "cold") : undefined,
		taskId,
		onSendMessage,
		onCancelTurn,
		onLoadMessages,
		incomingMessages,
		incomingMessage,
	});
	const canSend = Boolean(onSendMessage) && !isSending && !isCanceling;
	const canEdit = Boolean(onSendMessage) && !isSendInFlight;
	const serializedDraftKey = messageDraftTarget ? serializeTaskMessageDraftKey(messageDraftTarget) : null;
	useEffect(() => {
		if (serializedDraftKey === null) return;
		return taskMessageDraftDelivery.subscribeAccepted(({ key, chatMessage }) => {
			if (serializeTaskMessageDraftKey(key) === serializedDraftKey) showAcceptedMessage(chatMessage);
		});
	}, [serializedDraftKey, showAcceptedMessage]);
	// 旧 `state==="running"` → facet 真相源 turnOwner==="agent"（running 是 agent 回合唯一来源，严格等价）。
	const isAgentTurn = summary ? resolveSessionFacets(summary).turnOwner === "agent" : false;
	const canCancel = Boolean(onCancelTurn) && isAgentTurn && !isCanceling;
	const showReviewActions =
		taskColumnId === "review" &&
		(reviewWorkspaceSnapshot?.changedFiles ?? 0) > 0 &&
		Boolean(onCommit) &&
		Boolean(onOpenPr);
	const showAgentProgressIndicator = isAgentTurn;
	const showActionFooter =
		(showMoveToTrash && Boolean(onMoveToTrash)) || (showMoveToValidation && Boolean(onMoveToValidation));

	const handleSendText = useCallback(
		async (text: string, mode?: RuntimeTaskSessionMode, images?: RuntimeTaskImage[]): Promise<boolean> => {
			return sendMessage(
				text,
				mode || images?.length
					? {
							...(mode ? { mode } : {}),
							...(images?.length ? { images } : {}),
						}
					: undefined,
			);
		},
		[sendMessage],
	);

	const handleSendDraft = useCallback(
		async (mode?: RuntimeTaskSessionMode, images?: RuntimeTaskImage[], resume = false): Promise<boolean> => {
			if (resume) {
				const nativeSessionId = summary?.agentNativeConversationSessionIdentity?.nativeSessionId;
				if (!summary?.runtimeSessionIncarnationId || !summary.sessionTransport || !nativeSessionId || !localChat)
					return false;
				// 避开普通共享草稿的后台重试，保留同一次请求的标识，仅在明确受理后清除。
				const sent = await sendMessage(draft, {
					mode,
					images,
					expectedRecovery: {
						nativeSessionId,
						runtimeSessionIncarnationId: summary.runtimeSessionIncarnationId,
						sessionTransport: summary.sessionTransport,
					},
					...(messageDraft.voiceInput
						? {
								deliveryOrigin: {
									messageType: "human_message",
									sourceLabel: "语音",
									voiceInput: messageDraft.voiceInput,
								},
							}
						: {}),
				});
				if (sent) setDraft("");
				return sent;
			}
			// 带图片的消息不进共享草稿（草稿不存附件），沿用面板自己的直接发送。
			if (isDraftShared && !images?.length)
				return messageDraft.send(isAgentTurn && localChat ? "after_agent_turn" : "immediate");
			const sent =
				localDraft && messageDraft.voiceInput && images?.length
					? await sendMessage(draft, {
							mode,
							images,
							deliveryOrigin: {
								messageType: "human_message",
								sourceLabel: "语音",
								voiceInput: messageDraft.voiceInput,
							},
						})
					: await handleSendText(draft, mode, images);
			if (sent) {
				setDraft("");
			}
			return sent;
		},
		[
			summary,
			draft,
			isAgentTurn,
			localChat,
			handleSendText,
			isDraftShared,
			localDraft,
			messageDraft,
			setDraft,
			sendMessage,
		],
	);

	const handleCancelTurn = useCallback(() => {
		void cancelTurn();
	}, [cancelTurn]);

	return {
		draft,
		setDraft,
		messageDraft,
		canEdit,
		// 排队投递不对其他实例开放。
		handleSendDraftAfterAgentTurn: localDraft ? () => void messageDraft.send("after_agent_turn") : undefined,
		messages,
		isSnapshotVerified,
		retrySnapshot,
		error,
		isSending,
		isCanceling,
		canSend,
		canCancel,
		showReviewActions,
		showAgentProgressIndicator,
		showActionFooter,
		handleSendText,
		handleSendDraft,
		handleCancelTurn,
	};
}
