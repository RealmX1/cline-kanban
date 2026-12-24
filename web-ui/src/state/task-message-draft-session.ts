// 任务消息草稿的浏览器侧会话：与任何面板无关，Focus View 输入栏、ACP 输入框和以后的其他界面都读写这一份。
//
// 每次改动先同步写进 localStorage，再去抖同步到正在连接的运行时，所以打字不等网络，刷新和断网都不丢。
// 同一浏览器的多个标签页共用同一份本地记录：每次写入前先并入存储里别的标签页的改动，所以存储里的每一版都建立在
// 上一版之上。跨设备靠版本号比较后写入，冲突时走三方合并。
// 发送与送达核验在 task-message-draft-delivery.ts，本文件只保存「哪些消息已点发送、还没确认」。

import {
	TASK_MESSAGE_DRAFT_MAX_OUTGOING_MESSAGES,
	TASK_MESSAGE_DRAFT_NOTE_MAX_LENGTH,
	TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH,
	TASK_MESSAGE_DRAFT_TITLE_MAX_LENGTH,
	type TaskMessageDraftContent,
	type TaskMessageDraftDocument,
	type TaskMessageDraftKey,
	type TaskMessageDraftLastDispatch,
	type TaskMessageDraftOutgoingMessage,
	taskMessageDraftContentSchema,
	taskMessageDraftKeySchema,
} from "@runtime-contract";
import { z } from "zod";
import {
	readTrpcErrorHttpStatus,
	type TaskMessageDraftDocumentApi,
	taskMessageDraftDocumentApi,
} from "@/runtime/task-message-draft-query";
import {
	EMPTY_TASK_MESSAGE_DRAFT_CONTENT,
	isSameTaskMessageDraftContent,
	isTaskMessageDraftContentEmpty,
	mergeTaskMessageDraftContent,
} from "@/state/task-message-draft-document-merge";
import { createRandomUuidV4WithInsecureContextFallback as createUuid } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";
import { editVoice, joinVoice, type VoiceSource } from "@/voice/source";

const STORAGE_KEY_PREFIX = "kanban.task-message-draft.v1.";
const SAVE_DEBOUNCE_MS = 400;
const MAXIMUM_RETRY_DELAY_MS = 30_000;
const VISIBLE_PAGE_REFRESH_INTERVAL_MS = 20_000;
const MAXIMUM_UNACKNOWLEDGED_SAVE_IDS = 50;
const DISPATCH_PREVIEW_MAX_LENGTH = 120;

const localTaskMessageDraftSchema = z.object({
	key: taskMessageDraftKeySchema,
	content: taskMessageDraftContentSchema,
	// 最近一次与运行时对齐的版本；null = 运行时还没有这份草稿。
	base: z.object({ version: z.number().int().positive(), content: taskMessageDraftContentSchema }).nullable(),
	// 已发出、没拿到答复的保存。运行时那一版若带其中一个标识，就是自己写的，不算冲突。
	unacknowledgedSaveIds: z.array(z.string()),
	conflictingText: z.string().nullable(),
	conflictingVoice: taskMessageDraftContentSchema.shape.voiceInput,
	notice: z.object({ tone: z.enum(["danger", "info"]), message: z.string() }).nullable(),
	storageRevisionId: z.string(),
});
type LocalTaskMessageDraft = z.infer<typeof localTaskMessageDraftSchema>;

export interface TaskMessageDraftView {
	voiceInput?: VoiceSource;
	text: string;
	outgoingMessages: readonly TaskMessageDraftOutgoingMessage[];
	conflictingText: string | null;
	notice: LocalTaskMessageDraft["notice"];
	// synced：已存到运行时；pending：正在存；offline：连不上，恢复后自动补存；rejected：运行时不收，只在本机。
	syncStatus: "synced" | "pending" | "offline" | "rejected";
	// false = 浏览器存储写不进去（通常是满了），此刻只剩内存和运行时那一份。
	isStoredInBrowser: boolean;
}

export interface TaskMessageDraftIndexEntry {
	key: TaskMessageDraftKey;
	taskTitle: string;
	text: string;
	outgoingMessages: readonly TaskMessageDraftOutgoingMessage[];
	lastDispatch: TaskMessageDraftLastDispatch | null;
}

export type TaskMessageDraftIndicator = "none" | "unsent_text" | "awaiting_delivery" | "needs_attention";

const EMPTY_VIEW: TaskMessageDraftView = Object.freeze({
	text: "",
	outgoingMessages: Object.freeze([]) as readonly TaskMessageDraftOutgoingMessage[],
	conflictingText: null,
	notice: null,
	syncStatus: "synced",
	isStoredInBrowser: true,
});

export function serializeTaskMessageDraftKey(key: TaskMessageDraftKey): string {
	return JSON.stringify([key.workspaceId, key.taskId, key.taskCreatedAtEpochMs, key.conversationSessionId]);
}

function serializeTaskIdentity(workspaceId: string, taskId: string, taskCreatedAtEpochMs: number): string {
	return JSON.stringify([workspaceId, taskId, taskCreatedAtEpochMs]);
}

export function buildTaskMessageDispatchPreview(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, DISPATCH_PREVIEW_MAX_LENGTH);
}

/** 不会再自动推进、要用户来处理的消息。 */
export function isTaskMessageAwaitingUserDecision({ phase }: TaskMessageDraftOutgoingMessage): boolean {
	return phase === "outcome_unknown" || phase === "not_delivered";
}

/** 没送达的文字放回输入框之后的正文：期间又写了新内容时接在前面，两段都保留。放不下返回 null，绝不截断。 */
export function joinReturnedTaskMessageText(returnedText: string, currentText: string): string | null {
	const joinedText = currentText.trim().length === 0 ? returnedText : `${returnedText}\n\n${currentText}`;
	return joinedText.length > TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH ? null : joinedText;
}

function contentToPush(draft: LocalTaskMessageDraft): TaskMessageDraftContent {
	// 冲突未决时不推正文：运行时继续保留另一处那份，本机这份留在浏览器，两份都不丢。
	return draft.conflictingText === null
		? draft.content
		: { ...draft.content, text: draft.conflictingText, voiceInput: draft.conflictingVoice };
}

function isDirty(draft: LocalTaskMessageDraft): boolean {
	return !isSameTaskMessageDraftContent(
		contentToPush(draft),
		draft.base?.content ?? { ...EMPTY_TASK_MESSAGE_DRAFT_CONTENT, taskTitle: draft.content.taskTitle },
	);
}

function contentOfDocument(document: TaskMessageDraftDocument): TaskMessageDraftContent {
	return {
		taskTitle: document.taskTitle,
		text: document.text,
		voiceInput: document.voiceInput,
		outgoingMessages: document.outgoingMessages,
		lastDispatch: document.lastDispatch,
	};
}

function isDisposable(draft: LocalTaskMessageDraft): boolean {
	return (
		isTaskMessageDraftContentEmpty(draft.content) &&
		draft.conflictingText === null &&
		draft.notice === null &&
		!isDirty(draft)
	);
}

// 超出契约上限的内容运行时不收、刷新后本机也读不回来，所以在写入前收进上限。正文的上限由各入口处理并告诉用户。
function withinContractLimits(content: TaskMessageDraftContent): TaskMessageDraftContent {
	return {
		...content,
		taskTitle: content.taskTitle.slice(0, TASK_MESSAGE_DRAFT_TITLE_MAX_LENGTH),
		outgoingMessages: content.outgoingMessages.map((message) => ({
			...message,
			note: message.note?.slice(0, TASK_MESSAGE_DRAFT_NOTE_MAX_LENGTH) ?? null,
		})),
	};
}

export class TaskMessageDraftSession {
	private readonly drafts = new Map<string, LocalTaskMessageDraft>();
	// 键入证据只属于本页亲自编辑的这份对象。保存回执复用正文，重载、跨标签页替换和合并会换对象。
	private readonly keyboardDrafts = new WeakSet<TaskMessageDraftContent>();
	private readonly views = new Map<string, TaskMessageDraftView>();
	private readonly indicators = new Map<string, TaskMessageDraftIndicator>();
	private index: readonly TaskMessageDraftIndexEntry[] = [];
	private readonly listenersByKey = new Map<string, Set<() => void>>();
	private readonly indexListeners = new Set<() => void>();
	private readonly draftsNotStoredInBrowser = new Set<string>();
	// 本页最近一次读到或写入的存储修订号。存储里的与它不同，才说明别的标签页写过；不能拿内存那份的修订号比，
	// 存储写满时本页的修订号没能落盘，会把自己的旧副本误认成别人的改动。
	private readonly seenStorageRevisionIds = new Map<string, string | null>();
	private readonly savesRejectedByRuntime = new Set<string>();
	private readonly savesInFlight = new Set<string>();
	private readonly saveTimers = new Map<string, number>();
	private started = false;
	private isOffline = false;
	private retryDelayMs = 1_000;
	private knownRevision: string | undefined;
	private refreshInFlight: Promise<void> | null = null;

	constructor(private readonly api: TaskMessageDraftDocumentApi = taskMessageDraftDocumentApi) {}

	/** 页面级启动一次：读回本机副本，并开始与运行时对齐。重复调用无副作用。 */
	start = (): void => {
		if (this.started) return;
		this.started = true;
		this.loadStoredDrafts();
		this.removeDisposableStoredDrafts();
		window.addEventListener("storage", this.handleStorageEvent);
		window.addEventListener("online", this.reconnect);
		window.addEventListener("focus", this.reconnect);
		document.addEventListener("visibilitychange", () => {
			if (!document.hidden) this.reconnect();
		});
		window.setInterval(() => {
			if (!document.hidden) void this.refresh();
		}, VISIBLE_PAGE_REFRESH_INTERVAL_MS);
		this.reconnect();
	};

	/** 连接恢复、页面回到前台时立即补存并重新对齐。 */
	reconnect = (): void => {
		this.retryDelayMs = 1_000;
		this.loadStoredDrafts();
		void this.refresh();
		for (const [serializedKey, draft] of this.drafts) {
			if (isDirty(draft)) this.scheduleSave(serializedKey, 0);
		}
	};

	subscribe = (key: TaskMessageDraftKey, listener: () => void): (() => void) => {
		const serializedKey = serializeTaskMessageDraftKey(key);
		const listeners = this.listenersByKey.get(serializedKey) ?? new Set();
		listeners.add(listener);
		this.listenersByKey.set(serializedKey, listeners);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) this.listenersByKey.delete(serializedKey);
		};
	};

	getView = (key: TaskMessageDraftKey | null): TaskMessageDraftView =>
		(key && this.views.get(serializeTaskMessageDraftKey(key))) ?? EMPTY_VIEW;

	subscribeIndex = (listener: () => void): (() => void) => {
		this.indexListeners.add(listener);
		return () => this.indexListeners.delete(listener);
	};

	getIndex = (): readonly TaskMessageDraftIndexEntry[] => this.index;

	getTaskIndicator = (workspaceId: string, taskId: string, taskCreatedAtEpochMs: number): TaskMessageDraftIndicator =>
		this.indicators.get(serializeTaskIdentity(workspaceId, taskId, taskCreatedAtEpochMs)) ?? "none";

	setText = (key: TaskMessageDraftKey, taskTitle: string, text: string, original?: string, typed = false): void => {
		this.edit(
			key,
			(content) => ({
				...content,
				taskTitle,
				voiceInput: editVoice(
					content.voiceInput,
					content.text,
					text,
					original,
					typed,
					TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH,
					this.keyboardDrafts.has(content),
				),
				text: text.slice(0, TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH),
			}),
			{
				keyboardInput: typed && !original,
				notice:
					text.length > TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH
						? { tone: "danger", message: "最多写 50 万字，超出的部分没有放进来。" }
						: null,
			},
		);
	};

	dismissNotice = (key: TaskMessageDraftKey): void => {
		this.edit(key, (content) => content, { notice: null });
	};

	resolveConflict = (key: TaskMessageDraftKey, choice: "keep_this" | "use_other" | "keep_both"): void => {
		const draft = this.drafts.get(serializeTaskMessageDraftKey(key));
		const otherText = draft?.conflictingText;
		if (otherText === null || otherText === undefined) return;
		const joinedText = `${draft?.content.text.trimEnd()}\n\n${otherText}`;
		const combined =
			choice === "keep_both" ? joinVoice(draft?.content.voiceInput, draft?.conflictingVoice) : undefined;
		if (choice === "keep_both" && (joinedText.length > TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH || combined === null)) {
			this.edit(key, (content) => content, {
				notice: { tone: "danger", message: "两份接起来超过 50 万字，放不下。请先删短，或只选其中一份。" },
			});
			return;
		}
		this.edit(
			key,
			(content) => ({
				...content,
				voiceInput:
					choice === "keep_this"
						? content.voiceInput
						: choice === "use_other"
							? draft?.conflictingVoice
							: (combined ?? undefined),
				text: choice === "keep_this" ? content.text : choice === "use_other" ? otherText : joinedText,
			}),
			{ conflictingText: null, notice: null },
		);
	};

	/** 把正文移入「已点发送、待确认」；没有可发内容、冲突未决或待确认的太多时返回 null。 */
	beginDelivery = (
		key: TaskMessageDraftKey,
		strategy: TaskMessageDraftOutgoingMessage["strategy"],
		deliveryRequestId: string,
	): TaskMessageDraftOutgoingMessage | null => {
		const serializedKey = serializeTaskMessageDraftKey(key);
		const textSeenByUser = this.drafts.get(serializedKey)?.content.text;
		const draft = this.syncFromStorage(serializedKey);
		// 别的标签页刚改过或刚发出：先让用户看到最新内容，不替他发没见过的文字，也不把同一段发两遍。
		if (!draft || draft.content.text !== textSeenByUser) return null;
		if (draft.conflictingText !== null || draft.content.text.trim().length === 0) return null;
		if (draft.content.outgoingMessages.length >= TASK_MESSAGE_DRAFT_MAX_OUTGOING_MESSAGES) {
			this.edit(key, (content) => content, {
				notice: { tone: "danger", message: "还有太多消息没确认送达，先处理它们再发新的。" },
			});
			return null;
		}
		const outgoingMessage: TaskMessageDraftOutgoingMessage = {
			deliveryRequestId,
			text: draft.content.text.trim(),
			...(draft.content.voiceInput ? { voiceInput: draft.content.voiceInput } : {}),
			strategy,
			// 严格递增：同一毫秒连点两次，也分得出先后。
			submittedAtEpochMs: Math.max(
				Date.now(),
				...draft.content.outgoingMessages.map((message) => message.submittedAtEpochMs + 1),
			),
			phase: "submitting",
			note: null,
		};
		this.edit(
			key,
			(content) => ({
				...content,
				text: "",
				voiceInput: undefined,
				outgoingMessages: [...content.outgoingMessages, outgoingMessage],
			}),
			{ notice: null, saveDelayMs: 0 },
		);
		return outgoingMessage;
	};

	getOutgoingMessage = (
		key: TaskMessageDraftKey,
		deliveryRequestId: string,
	): TaskMessageDraftOutgoingMessage | undefined =>
		this.drafts
			.get(serializeTaskMessageDraftKey(key))
			?.content.outgoingMessages.find((message) => message.deliveryRequestId === deliveryRequestId);

	listOutgoingMessages = (): { key: TaskMessageDraftKey; message: TaskMessageDraftOutgoingMessage }[] =>
		[...this.drafts.values()].flatMap((draft) =>
			draft.content.outgoingMessages.map((message) => ({ key: draft.key, message })),
		);

	updateOutgoingMessage = (
		key: TaskMessageDraftKey,
		deliveryRequestId: string,
		patch: Partial<TaskMessageDraftOutgoingMessage>,
	): void => {
		const current = this.getOutgoingMessage(key, deliveryRequestId);
		if (!current || Object.entries(patch).every(([name, value]) => current[name as keyof typeof current] === value))
			return;
		this.edit(
			key,
			(content) => ({
				...content,
				outgoingMessages: content.outgoingMessages.map((message) =>
					message.deliveryRequestId === deliveryRequestId ? { ...message, ...patch } : message,
				),
			}),
			{ saveDelayMs: 0 },
		);
	};

	/** 已确认送达（或用户确认送达）：到这一步才真正丢弃这段文字。 */
	completeDelivery = (key: TaskMessageDraftKey, deliveryRequestId: string): void => {
		const message = this.getOutgoingMessage(key, deliveryRequestId);
		if (!message) return;
		this.edit(
			key,
			(content) => ({
				...content,
				outgoingMessages: content.outgoingMessages.filter(
					(candidate) => candidate.deliveryRequestId !== deliveryRequestId,
				),
				lastDispatch: {
					kind: "message_delivered",
					dispatchedAtEpochMs: Date.now(),
					textPreview: buildTaskMessageDispatchPreview(message.text),
				},
			}),
			{ saveDelayMs: 0 },
		);
	};

	/** 确定没有送达：文字放回输入框。放不下就标成「没有送达」留在列表里。reason 为 null 表示用户自己要放回。 */
	returnToEditor = (key: TaskMessageDraftKey, deliveryRequestId: string, reason: string | null): void => {
		const serializedKey = serializeTaskMessageDraftKey(key);
		const message = this.getOutgoingMessage(key, deliveryRequestId);
		if (!message) return;
		const current = this.drafts.get(serializedKey)?.content;
		const currentText = current?.text ?? "";
		const joinedText = joinReturnedTaskMessageText(message.text, currentText);
		const voiceInput = currentText.trim() ? joinVoice(message.voiceInput, current?.voiceInput) : message.voiceInput;
		if (joinedText === null || voiceInput === null) {
			if (reason !== null)
				this.updateOutgoingMessage(key, deliveryRequestId, {
					phase: "not_delivered",
					note: `${reason} 输入框里放不下这段文字，先留在这里；清出输入框后可以放回。`,
				});
			return;
		}
		this.edit(
			key,
			(content) => ({
				...content,
				text: joinedText,
				voiceInput,
				outgoingMessages: content.outgoingMessages.filter(
					(candidate) => candidate.deliveryRequestId !== deliveryRequestId,
				),
			}),
			{ notice: reason === null ? null : { tone: "danger", message: reason }, saveDelayMs: 0 },
		);
	};

	/** 记下「刚发出」的新任务卡，供找回入口使用。 */
	recordTaskCreated = (key: TaskMessageDraftKey, taskTitle: string): void => {
		this.edit(
			key,
			(content) => ({
				...content,
				taskTitle,
				lastDispatch: { kind: "task_created", dispatchedAtEpochMs: Date.now(), textPreview: "" },
			}),
			{ saveDelayMs: 0 },
		);
	};

	private edit(
		key: TaskMessageDraftKey,
		change: (content: TaskMessageDraftContent) => TaskMessageDraftContent,
		options: {
			notice?: LocalTaskMessageDraft["notice"];
			conflictingText?: null;
			saveDelayMs?: number;
			keyboardInput?: boolean;
		} = {},
	): void {
		const serializedKey = serializeTaskMessageDraftKey(key);
		const seenByUser = this.drafts.get(serializedKey) ?? {
			key,
			content: EMPTY_TASK_MESSAGE_DRAFT_CONTENT,
			base: null,
			unacknowledgedSaveIds: [],
			conflictingText: null,
			notice: null,
			storageRevisionId: "",
		};
		const current = this.syncFromStorage(serializedKey) ?? seenByUser;
		const changedContent = change(seenByUser.content);
		const next: LocalTaskMessageDraft = { ...current, content: changedContent };
		if (options.conflictingText !== undefined) {
			next.conflictingText = options.conflictingText;
			next.conflictingVoice = undefined;
		}
		if (current !== seenByUser) {
			// 用户是在旧的那一版上改的：两边的改动都要留下。
			const merged = mergeTaskMessageDraftContent(seenByUser.content, changedContent, current.content);
			next.content = merged.content;
			// 解决旧冲突时另一页又改了正文，是一个新的冲突，不能跟着旧的一起清掉。
			next.conflictingText = merged.conflictingText ?? next.conflictingText;
			if (merged.conflictingText !== null) next.conflictingVoice = current.content.voiceInput;
		}
		next.content = withinContractLimits(next.content);
		// 只改送达状态的异步回执不改变文字归属，显式程序填入同文则清掉证据。
		const keyboardInput =
			options.keyboardInput ?? (options.conflictingText === undefined && next.content.text === current.content.text);
		if (
			current === seenByUser &&
			keyboardInput &&
			!next.content.voiceInput &&
			next.content.text.trim() &&
			(!current.content.text.trim() || this.keyboardDrafts.has(current.content))
		)
			this.keyboardDrafts.add(next.content);
		if (options.notice !== undefined) next.notice = options.notice;
		this.commit(serializedKey, next);
		if (isDirty(next)) this.scheduleSave(serializedKey, options.saveDelayMs ?? SAVE_DEBOUNCE_MS);
	}

	// ── 本机副本 ─────────────────────────────────────────────────────────────

	private readStoredDraft(serializedKey: string): LocalTaskMessageDraft | null {
		try {
			const raw = localStorage.getItem(STORAGE_KEY_PREFIX + serializedKey);
			if (raw === null) return null;
			const parsed = localTaskMessageDraftSchema.safeParse(JSON.parse(raw));
			return parsed.success ? parsed.data : null;
		} catch {
			return null;
		}
	}

	/**
	 * 并入别的标签页写过、本页还没看到的内容，返回最新那份。改动、保存、对齐运行时之前都先走这里，
	 * 否则会拿内存里的旧副本盖掉另一页刚写的字。
	 */
	private syncFromStorage(serializedKey: string): LocalTaskMessageDraft | undefined {
		const inMemory = this.drafts.get(serializedKey);
		const stored = this.readStoredDraft(serializedKey);
		const storedRevisionId = stored?.storageRevisionId ?? null;
		if (storedRevisionId === (this.seenStorageRevisionIds.get(serializedKey) ?? null)) return inMemory;
		this.seenStorageRevisionIds.set(serializedKey, storedRevisionId);
		// 只有空草稿会被清出存储，内存里这份要么同样是空的，要么更新。
		if (stored === null) return inMemory;
		let latest = stored;
		if (inMemory && this.draftsNotStoredInBrowser.has(serializedKey)) {
			// 本页这份没能落盘，存储里的新内容不是建立在它之上的：两边合并。
			const merged = mergeTaskMessageDraftContent(
				inMemory.base?.content ?? EMPTY_TASK_MESSAGE_DRAFT_CONTENT,
				inMemory.content,
				stored.content,
			);
			latest = {
				...inMemory,
				content: merged.content,
				base: (stored.base?.version ?? 0) > (inMemory.base?.version ?? 0) ? stored.base : inMemory.base,
				unacknowledgedSaveIds: [...stored.unacknowledgedSaveIds, ...inMemory.unacknowledgedSaveIds],
				conflictingText: merged.conflictingText ?? inMemory.conflictingText ?? stored.conflictingText,
				conflictingVoice:
					merged.conflictingText !== null
						? stored.content.voiceInput
						: inMemory.conflictingText !== null
							? inMemory.conflictingVoice
							: stored.conflictingVoice,
			};
		}
		this.drafts.set(serializedKey, latest);
		this.publish(serializedKey);
		return latest;
	}

	private commit(serializedKey: string, draft: LocalTaskMessageDraft): void {
		const next = { ...draft, storageRevisionId: createUuid() };
		try {
			const storageKey = STORAGE_KEY_PREFIX + serializedKey;
			// 已清空的草稿也照写一版，不在这里删除：删除会和另一页刚写下的字抢先后。留到下次打开页面时再清。
			if (!isDisposable(next) || localStorage.getItem(storageKey) !== null) {
				localStorage.setItem(storageKey, JSON.stringify(next));
				this.seenStorageRevisionIds.set(serializedKey, next.storageRevisionId);
			}
			this.draftsNotStoredInBrowser.delete(serializedKey);
		} catch {
			this.draftsNotStoredInBrowser.add(serializedKey);
		}
		this.drafts.set(serializedKey, next);
		this.publish(serializedKey);
	}

	private loadStoredDrafts(): void {
		let storageKeys: string[];
		try {
			storageKeys = Object.keys(localStorage).filter((storageKey) => storageKey.startsWith(STORAGE_KEY_PREFIX));
		} catch {
			return;
		}
		for (const storageKey of storageKeys) this.syncFromStorage(storageKey.slice(STORAGE_KEY_PREFIX.length));
	}

	private removeDisposableStoredDrafts(): void {
		for (const [serializedKey, draft] of this.drafts) {
			if (!isDisposable(draft)) continue;
			try {
				localStorage.removeItem(STORAGE_KEY_PREFIX + serializedKey);
				this.seenStorageRevisionIds.set(serializedKey, null);
			} catch {
				return;
			}
		}
	}

	private handleStorageEvent = (event: StorageEvent): void => {
		if (!event.key?.startsWith(STORAGE_KEY_PREFIX)) return;
		// 事件可能晚于本页之后的写入才到，所以只当作提醒，以存储里此刻的内容为准。
		this.syncFromStorage(event.key.slice(STORAGE_KEY_PREFIX.length));
		if (event.newValue !== null) return;
		// 空草稿被清出存储：若本页错过了它变空的那一步，从运行时取回当前版本。
		this.knownRevision = undefined;
		void this.refresh();
	};

	// ── 与运行时对齐 ─────────────────────────────────────────────────────────

	refresh = (): Promise<void> => {
		this.refreshInFlight ??= this.pullDocuments().finally(() => {
			this.refreshInFlight = null;
		});
		return this.refreshInFlight;
	};

	private async pullDocuments(): Promise<void> {
		let response: Awaited<ReturnType<TaskMessageDraftDocumentApi["list"]>>;
		try {
			response = await this.api.list(this.knownRevision);
		} catch {
			this.setOffline(true);
			return;
		}
		this.setOffline(false);
		this.knownRevision = response.revision;
		for (const document of response.documents ?? []) this.absorbDocument(document);
	}

	private absorbDocument(document: TaskMessageDraftDocument): void {
		const serializedKey = serializeTaskMessageDraftKey(document);
		// 保存在途时不吸收列表里的版本：那次保存的答复会带来更准的当前版本。
		if (this.savesInFlight.has(serializedKey)) {
			this.knownRevision = undefined;
			return;
		}
		const current = this.syncFromStorage(serializedKey);
		if (current?.base && document.version <= current.base.version) return;
		this.rebaseOnto(serializedKey, document);
	}

	private rebaseOnto(serializedKey: string, document: TaskMessageDraftDocument): void {
		const key: TaskMessageDraftKey = {
			workspaceId: document.workspaceId,
			taskId: document.taskId,
			taskCreatedAtEpochMs: document.taskCreatedAtEpochMs,
			conversationSessionId: document.conversationSessionId,
		};
		const remoteContent = contentOfDocument(document);
		const base = { version: document.version, content: remoteContent };
		const current = this.syncFromStorage(serializedKey);
		if (!current) {
			this.commit(serializedKey, {
				key,
				content: remoteContent,
				base,
				unacknowledgedSaveIds: [],
				conflictingText: null,
				notice: null,
				storageRevisionId: "",
			});
			return;
		}
		if (current.unacknowledgedSaveIds.includes(document.lastSaveId)) {
			this.commit(serializedKey, {
				...current,
				base,
				unacknowledgedSaveIds: current.unacknowledgedSaveIds.filter((saveId) => saveId !== document.lastSaveId),
			});
		} else {
			const merged = mergeTaskMessageDraftContent(
				current.base?.content ?? EMPTY_TASK_MESSAGE_DRAFT_CONTENT,
				current.content,
				remoteContent,
			);
			this.commit(serializedKey, {
				...current,
				content: merged.content,
				base,
				unacknowledgedSaveIds: [],
				conflictingVoice:
					merged.conflictingText !== null || current.conflictingText === remoteContent.text
						? remoteContent.voiceInput
						: undefined,
				conflictingText:
					merged.conflictingText ??
					// 冲突还没解决、另一处也没再改：继续保留那份供用户选择。
					(current.conflictingText !== null && current.conflictingText === remoteContent.text
						? current.conflictingText
						: null),
			});
		}
		const rebased = this.drafts.get(serializedKey);
		if (rebased && isDirty(rebased)) this.scheduleSave(serializedKey, 0);
	}

	private scheduleSave(serializedKey: string, delayMs: number): void {
		window.clearTimeout(this.saveTimers.get(serializedKey));
		this.saveTimers.set(
			serializedKey,
			window.setTimeout(() => {
				this.saveTimers.delete(serializedKey);
				void this.save(serializedKey);
			}, delayMs),
		);
	}

	private async save(serializedKey: string): Promise<void> {
		if (this.savesInFlight.has(serializedKey)) return;
		const draft = this.syncFromStorage(serializedKey);
		if (!draft || !isDirty(draft)) return;
		this.savesInFlight.add(serializedKey);
		this.savesRejectedByRuntime.delete(serializedKey);
		const saveId = createUuid();
		// 先记下保存标识再发请求：页面在答复前关闭，下次也认得出那一版是自己写的。
		this.commit(serializedKey, {
			...draft,
			unacknowledgedSaveIds: [...draft.unacknowledgedSaveIds, saveId].slice(-MAXIMUM_UNACKNOWLEDGED_SAVE_IDS),
		});
		let followUpDelayMs: number | null = null;
		try {
			const response = await this.api.save({
				key: draft.key,
				content: contentToPush(draft),
				expectedVersion: draft.base?.version ?? 0,
				saveId,
			});
			this.savesInFlight.delete(serializedKey);
			this.setOffline(false);
			this.retryDelayMs = 1_000;
			const latest = this.syncFromStorage(serializedKey);
			if (response.status === "saved") {
				if (latest)
					this.commit(serializedKey, {
						...latest,
						// 另一标签页可能已经存到了更新的版本，基准只进不退。
						base:
							latest.base && latest.base.version > response.document.version
								? latest.base
								: { version: response.document.version, content: contentOfDocument(response.document) },
						unacknowledgedSaveIds: latest.unacknowledgedSaveIds.filter((candidate) => candidate !== saveId),
					});
			} else if (latest && latest.base?.version !== draft.base?.version) {
				// 等答复期间另一标签页已经换了基准：这份冲突答复说的是更早的情况，照它对齐会退回旧版。按新基准重存即可。
			} else if (response.currentDocument) {
				this.rebaseOnto(serializedKey, response.currentDocument);
			} else if (latest) {
				// 运行时已没有这份文档（清空后过了保留期）：按新建重存。
				this.commit(serializedKey, { ...latest, base: null, unacknowledgedSaveIds: [] });
			}
			followUpDelayMs = 0;
		} catch (error) {
			this.savesInFlight.delete(serializedKey);
			const httpStatus = readTrpcErrorHttpStatus(error);
			if (httpStatus === 400 || httpStatus === 413) {
				// 运行时明确不收这份内容：原样重试没有用，等下次改动或重新连上再试，并如实告诉用户。
				this.savesRejectedByRuntime.add(serializedKey);
			} else {
				this.setOffline(true);
				followUpDelayMs = this.retryDelayMs;
				this.retryDelayMs = Math.min(MAXIMUM_RETRY_DELAY_MS, this.retryDelayMs * 2);
			}
		}
		const remaining = this.drafts.get(serializedKey);
		if (followUpDelayMs !== null && remaining && isDirty(remaining) && !this.saveTimers.has(serializedKey))
			this.scheduleSave(serializedKey, followUpDelayMs);
		this.publish(serializedKey);
	}

	private setOffline(isOffline: boolean): void {
		if (this.isOffline === isOffline) return;
		this.isOffline = isOffline;
		for (const serializedKey of this.drafts.keys()) this.publish(serializedKey);
	}

	// ── 发布 ────────────────────────────────────────────────────────────────

	private publish(serializedKey: string): void {
		const draft = this.drafts.get(serializedKey);
		if (!draft) return;
		this.views.set(serializedKey, {
			text: draft.content.text,
			voiceInput: draft.content.voiceInput,
			outgoingMessages: draft.content.outgoingMessages,
			conflictingText: draft.conflictingText,
			notice: draft.notice,
			syncStatus: !isDirty(draft)
				? "synced"
				: this.savesRejectedByRuntime.has(serializedKey)
					? "rejected"
					: this.isOffline
						? "offline"
						: "pending",
			isStoredInBrowser: !this.draftsNotStoredInBrowser.has(serializedKey),
		});
		for (const listener of this.listenersByKey.get(serializedKey) ?? []) listener();
		this.publishIndex();
	}

	private publishIndex(): void {
		this.index = [...this.drafts.values()].map(({ key, content, conflictingText }) => ({
			key,
			taskTitle: content.taskTitle,
			// 输入框清空了、另一处那份还没选：仍算有没发的文字，否则找不回来。
			text: content.text.trim().length > 0 ? content.text : (conflictingText ?? content.text),
			outgoingMessages: content.outgoingMessages,
			lastDispatch: content.lastDispatch,
		}));
		this.indicators.clear();
		for (const { key, text, outgoingMessages } of this.index) {
			const taskIdentity = serializeTaskIdentity(key.workspaceId, key.taskId, key.taskCreatedAtEpochMs);
			const current = this.indicators.get(taskIdentity);
			if (current === "needs_attention") continue;
			if (outgoingMessages.some(isTaskMessageAwaitingUserDecision))
				this.indicators.set(taskIdentity, "needs_attention");
			else if (text.trim().length > 0) this.indicators.set(taskIdentity, "unsent_text");
			else if (outgoingMessages.length > 0 && current === undefined)
				this.indicators.set(taskIdentity, "awaiting_delivery");
		}
		for (const listener of this.indexListeners) listener();
	}
}

export const taskMessageDraftSession = new TaskMessageDraftSession();
