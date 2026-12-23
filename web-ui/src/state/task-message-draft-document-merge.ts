// 任务消息草稿的三方合并。纯函数：以双方共同的上一版为基准，只有一边改过就采用那一边；
// 正文两边都改过时不替用户选，保留本机这份并把另一份单独交出来。
import type {
	TaskMessageDraftContent,
	TaskMessageDraftLastDispatch,
	TaskMessageDraftOutgoingMessage,
} from "@runtime-contract";

export const EMPTY_TASK_MESSAGE_DRAFT_CONTENT: TaskMessageDraftContent = {
	taskTitle: "",
	text: "",
	outgoingMessages: [],
	lastDispatch: null,
};

export interface MergedTaskMessageDraftContent {
	content: TaskMessageDraftContent;
	// 另一处改出来的正文；null = 没有需要用户选择的冲突。
	conflictingText: string | null;
}

const OUTGOING_PHASE_ORDER: Record<TaskMessageDraftOutgoingMessage["phase"], number> = {
	submitting: 0,
	accepted: 1,
	outcome_unknown: 2,
	not_delivered: 3,
};

function isBlank(text: string): boolean {
	return text.trim().length === 0;
}

function mergeText(base: string, local: string, remote: string): { text: string; conflictingText: string | null } {
	if (local === remote || remote === base) return { text: local, conflictingText: null };
	if (local === base) return { text: remote, conflictingText: null };
	// 有一边是空的：采用有内容的那份，不会丢字，也不必打断用户。
	if (isBlank(local)) return { text: remote, conflictingText: null };
	if (isBlank(remote)) return { text: local, conflictingText: null };
	return { text: local, conflictingText: remote };
}

function mergeOutgoingMessages(
	base: readonly TaskMessageDraftOutgoingMessage[],
	local: readonly TaskMessageDraftOutgoingMessage[],
	remote: readonly TaskMessageDraftOutgoingMessage[],
): TaskMessageDraftOutgoingMessage[] {
	const baseIds = new Set(base.map((message) => message.deliveryRequestId));
	const remoteById = new Map(remote.map((message) => [message.deliveryRequestId, message]));
	const localIds = new Set(local.map((message) => message.deliveryRequestId));
	const merged: TaskMessageDraftOutgoingMessage[] = [];
	for (const localMessage of local) {
		const remoteMessage = remoteById.get(localMessage.deliveryRequestId);
		if (remoteMessage) {
			merged.push(
				OUTGOING_PHASE_ORDER[remoteMessage.phase] > OUTGOING_PHASE_ORDER[localMessage.phase]
					? remoteMessage
					: localMessage,
			);
		} else if (!baseIds.has(localMessage.deliveryRequestId)) {
			merged.push(localMessage);
		}
	}
	for (const remoteMessage of remote) {
		if (!localIds.has(remoteMessage.deliveryRequestId) && !baseIds.has(remoteMessage.deliveryRequestId)) {
			merged.push(remoteMessage);
		}
	}
	return merged.sort((first, second) => first.submittedAtEpochMs - second.submittedAtEpochMs);
}

function pickLatestDispatch(
	first: TaskMessageDraftLastDispatch | null,
	second: TaskMessageDraftLastDispatch | null,
): TaskMessageDraftLastDispatch | null {
	if (!first || !second) return first ?? second;
	return second.dispatchedAtEpochMs > first.dispatchedAtEpochMs ? second : first;
}

function sameVoice(first: TaskMessageDraftContent, second: TaskMessageDraftContent) {
	return (
		first.voiceInput?.original === second.voiceInput?.original &&
		first.voiceInput?.composed === second.voiceInput?.composed
	);
}

export function mergeTaskMessageDraftContent(
	base: TaskMessageDraftContent,
	local: TaskMessageDraftContent,
	remote: TaskMessageDraftContent,
): MergedTaskMessageDraftContent {
	const { text, conflictingText } = mergeText(base.text, local.text, remote.text);
	let voiceInput = text === local.text ? local.voiceInput : remote.voiceInput;
	if (local.text === remote.text && !sameVoice(local, remote)) {
		// 两端碰巧写出相同文字时不能凭本机优先抹掉另一端的拼接标记。
		const source = local.voiceInput ?? remote.voiceInput;
		if (source) voiceInput = { original: source.original, composed: true };
	}
	return {
		content: {
			taskTitle: local.taskTitle || remote.taskTitle,
			voiceInput,
			text,
			outgoingMessages: mergeOutgoingMessages(
				base.outgoingMessages,
				local.outgoingMessages,
				remote.outgoingMessages,
			),
			lastDispatch: pickLatestDispatch(local.lastDispatch, remote.lastDispatch),
		},
		conflictingText,
	};
}

export function isSameTaskMessageDraftContent(
	first: TaskMessageDraftContent,
	second: TaskMessageDraftContent,
): boolean {
	return (
		first === second ||
		(first.text === second.text &&
			sameVoice(first, second) &&
			first.taskTitle === second.taskTitle &&
			JSON.stringify([first.outgoingMessages, first.lastDispatch]) ===
				JSON.stringify([second.outgoingMessages, second.lastDispatch]))
	);
}

export function isTaskMessageDraftContentEmpty(content: TaskMessageDraftContent): boolean {
	return content.text === "" && content.outgoingMessages.length === 0;
}
