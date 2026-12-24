// 任务消息草稿的 React 绑定。面板只传「写给哪张卡的哪个会话」，存取、同步与发送都在 state 层。
import type { TaskMessageDraftKey, TaskMessageDraftOutgoingMessage } from "@runtime-contract";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import type { TaskMessageCancelOutcome } from "@/runtime/task-message-delivery-transport";
import { taskMessageDraftDelivery } from "@/state/task-message-draft-delivery";
import {
	type TaskMessageDraftIndexEntry,
	type TaskMessageDraftIndicator,
	type TaskMessageDraftView,
	taskMessageDraftSession,
} from "@/state/task-message-draft-session";

/** 写给哪张卡的哪个会话。taskTitle 只用于找回入口显示名称，不参与归属判断。 */
export interface TaskMessageDraftTarget extends TaskMessageDraftKey {
	taskTitle: string;
}

export interface TaskMessageDraftController extends TaskMessageDraftView {
	setText: (text: string, original?: string, typed?: boolean) => void;
	send: (strategy: TaskMessageDraftOutgoingMessage["strategy"]) => boolean;
	cancelDelivery: (deliveryRequestId: string) => Promise<TaskMessageCancelOutcome>;
	confirmDelivered: (deliveryRequestId: string) => void;
	putBackIntoEditor: (deliveryRequestId: string) => void;
	resendAsNewDelivery: (deliveryRequestId: string) => void;
	resolveConflict: (choice: "keep_this" | "use_other" | "keep_both") => void;
	dismissNotice: () => void;
}

/** target 为 null 时返回不可写的空草稿，供没有任务卡的宿主使用。 */
export function useTaskMessageDraft(target: TaskMessageDraftTarget | null): TaskMessageDraftController {
	const workspaceId = target?.workspaceId;
	const taskId = target?.taskId;
	const taskCreatedAtEpochMs = target?.taskCreatedAtEpochMs;
	const conversationSessionId = target?.conversationSessionId;
	const taskTitle = target?.taskTitle ?? "";
	const key = useMemo<TaskMessageDraftKey | null>(
		() =>
			workspaceId === undefined ||
			taskId === undefined ||
			taskCreatedAtEpochMs === undefined ||
			conversationSessionId === undefined
				? null
				: { workspaceId, taskId, taskCreatedAtEpochMs, conversationSessionId },
		[workspaceId, taskId, taskCreatedAtEpochMs, conversationSessionId],
	);
	const view = useSyncExternalStore(
		useCallback((listener) => (key ? taskMessageDraftSession.subscribe(key, listener) : () => {}), [key]),
		() => taskMessageDraftSession.getView(key),
	);
	return useMemo(
		() => ({
			...view,
			setText: (text, original, typed) => {
				if (key) taskMessageDraftSession.setText(key, taskTitle, text, original, typed);
			},
			send: (strategy) => key !== null && taskMessageDraftDelivery.send(key, strategy),
			cancelDelivery: async (deliveryRequestId) =>
				key === null ? "unconfirmed" : await taskMessageDraftDelivery.cancel(key, deliveryRequestId),
			confirmDelivered: (deliveryRequestId) => {
				if (key) taskMessageDraftDelivery.confirmDelivered(key, deliveryRequestId);
			},
			putBackIntoEditor: (deliveryRequestId) => {
				if (key) taskMessageDraftDelivery.putBackIntoEditor(key, deliveryRequestId);
			},
			resendAsNewDelivery: (deliveryRequestId) => {
				if (key) taskMessageDraftDelivery.resendAsNewDelivery(key, deliveryRequestId);
			},
			resolveConflict: (choice) => {
				if (key) taskMessageDraftSession.resolveConflict(key, choice);
			},
			dismissNotice: () => {
				if (key) taskMessageDraftSession.dismissNotice(key);
			},
		}),
		[key, taskTitle, view],
	);
}

/** 一条待确认消息此刻的进展说明（不落盘，只供显示）。 */
export function useTaskMessageDeliveryProgress(deliveryRequestId: string): string | null {
	return useSyncExternalStore(taskMessageDraftDelivery.subscribeProgress, () =>
		taskMessageDraftDelivery.getProgressDescription(deliveryRequestId),
	);
}

/** 卡片上的草稿标记。返回枚举值，正文逐字变化时不会让卡片重渲染。 */
export function useTaskMessageDraftIndicator(
	workspaceId: string | null | undefined,
	taskId: string,
	taskCreatedAtEpochMs: number,
): TaskMessageDraftIndicator {
	return useSyncExternalStore(taskMessageDraftSession.subscribeIndex, () =>
		workspaceId ? taskMessageDraftSession.getTaskIndicator(workspaceId, taskId, taskCreatedAtEpochMs) : "none",
	);
}

export function useTaskMessageDraftIndex(): readonly TaskMessageDraftIndexEntry[] {
	return useSyncExternalStore(taskMessageDraftSession.subscribeIndex, taskMessageDraftSession.getIndex);
}
