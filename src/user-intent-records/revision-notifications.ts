// 改口通知：一条决定出了新版本或被撤回后，告诉依赖旧版本的卡。只追加。
// 「通知到」以对方会话里读得到为准：正文带一个唯一标记，巡检到对方转录的用户消息里找这个标记。
// 发送命令返回成功不算；通知到没到也不影响拦截。
import { createHash } from "node:crypto";
import { z } from "zod";
import {
	AGENT_FACING_KANBAN_COMMAND_PREFIX,
	appendRecordLines,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
} from "./records-storage";
import {
	DECISION_CHANGE_ANSWER_GUIDANCE,
	type DependentTask,
	type PendingDecisionChange,
} from "./task-decision-dependencies";

const taskSchema = z.object({ workspaceId: z.string(), taskId: z.string(), taskCreatedAt: z.number() });

const createdRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("notification_created"),
	notificationId: z.string().min(1),
	task: taskSchema,
	decisionId: z.string(),
	dependedReference: z.string(),
	/** 通知的是哪个现状：新版本的引用，或「已撤回」。 */
	changedTo: z.string(),
	createdAt: z.string(),
});

/** 看板对一次发送的说法。只有确定失败才可以重发；还在排队或可能已送达的再发会重复。 */
export const KANBAN_DELIVERY_OUTCOMES = [
	"still_queued",
	"reported_delivered",
	"possibly_delivered",
	"definitely_failed",
	"unknown",
] as const;
export type KanbanDeliveryOutcome = (typeof KANBAN_DELIVERY_OUTCOMES)[number];

const sendAttemptRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("notification_send_attempted"),
	notificationId: z.string(),
	idempotencyKey: z.string(),
	attemptedAt: z.string(),
	/** 发送命令当场的结果：受理了，还是直接被拒（附原因）。 */
	accepted: z.boolean(),
	detail: z.string().nullable(),
});

export const NOTIFICATION_STATES = [
	"not_sent_recipient_absent",
	"sent_awaiting_readback",
	"read_in_recipient_session",
	"not_delivered",
	"unknown",
] as const;
export type NotificationState = (typeof NOTIFICATION_STATES)[number];

const observedRecordSchema = z.object({
	v: z.literal(1),
	recordType: z.literal("notification_observed"),
	notificationId: z.string(),
	observedAt: z.string(),
	state: z.enum(NOTIFICATION_STATES),
	/** 读到时是对方会话里的哪条消息；其余情况写原因。 */
	detail: z.string(),
});

export const notificationRecordSchema = z.discriminatedUnion("recordType", [
	createdRecordSchema,
	sendAttemptRecordSchema,
	observedRecordSchema,
]);
export type RevisionNotificationRecord = z.infer<typeof notificationRecordSchema>;

export interface RevisionNotification {
	notificationId: string;
	task: DependentTask;
	decisionId: string;
	dependedReference: string;
	changedTo: string;
	createdAt: string;
	sendAttempts: { idempotencyKey: string; attemptedAt: string; accepted: boolean; detail: string | null }[];
	state: NotificationState;
	stateDetail: string;
	stateObservedAt: string | null;
}

export function projectRevisionNotifications(records: readonly Record<string, unknown>[]): RevisionNotification[] {
	const byId = new Map<string, RevisionNotification>();
	for (const raw of records) {
		const parsed = notificationRecordSchema.safeParse(raw);
		if (!parsed.success) continue;
		const record = parsed.data;
		if (record.recordType === "notification_created") {
			// 两个巡检同时发现同一次变更，会各写一条编号相同的创建记录；后一条不能把已有的发送记录清掉。
			if (byId.has(record.notificationId)) continue;
			byId.set(record.notificationId, {
				notificationId: record.notificationId,
				task: record.task,
				decisionId: record.decisionId,
				dependedReference: record.dependedReference,
				changedTo: record.changedTo,
				createdAt: record.createdAt,
				sendAttempts: [],
				state: "not_sent_recipient_absent",
				stateDetail: "还没发出",
				stateObservedAt: null,
			});
			continue;
		}
		const notification = byId.get(record.notificationId);
		if (!notification) continue;
		if (record.recordType === "notification_send_attempted") {
			// 同一个幂等键是同一次发送（看板按键去重）：并发的巡检各记一笔时只算一次，免得把重发次数提前用完。
			const sameSend = notification.sendAttempts.find((attempt) => attempt.idempotencyKey === record.idempotencyKey);
			if (sameSend) {
				// 两笔说法不一时信「发出去了」的那笔。
				if (record.accepted && !sameSend.accepted) {
					sameSend.accepted = true;
					sameSend.detail = record.detail;
				}
			} else {
				notification.sendAttempts.push({
					idempotencyKey: record.idempotencyKey,
					attemptedAt: record.attemptedAt,
					accepted: record.accepted,
					detail: record.detail,
				});
			}
			// 已经在对方会话里读到的不再被后来的发送记录改回去。
			if (notification.state !== "read_in_recipient_session") {
				const lastAttempt = notification.sendAttempts.at(-1);
				if (lastAttempt?.accepted === false) {
					// 看板当场就说没发成：这不是「已发出」，要立刻让人看见。
					notification.state = "not_delivered";
					notification.stateDetail = `发送失败：${lastAttempt.detail}`;
				} else {
					notification.state = "sent_awaiting_readback";
					notification.stateDetail = "已发出，等在对方会话里读到";
				}
				notification.stateObservedAt = record.attemptedAt;
			}
			continue;
		}
		if (notification.state === "read_in_recipient_session") continue;
		notification.state = record.state;
		notification.stateDetail = record.detail;
		notification.stateObservedAt = record.observedAt;
	}
	return [...byId.values()];
}

export async function loadRevisionNotifications(storage: RecordsStorage): Promise<RevisionNotification[]> {
	return projectRevisionNotifications(
		(await readRecordLines(recordsPaths.revisionNotifications(storage.rootDirectory))).records,
	);
}

export async function appendRevisionNotificationRecords(
	storage: RecordsStorage,
	records: readonly RevisionNotificationRecord[],
): Promise<void> {
	await appendRecordLines(recordsPaths.revisionNotifications(storage.rootDirectory), records);
}

export function notificationKeyOf(
	change: Pick<PendingDecisionChange, "task" | "dependedReference" | "change">,
): string {
	const changedTo = change.change.kind === "superseded" ? change.change.currentReference : "withdrawn";
	return `${change.task.taskId}@${change.task.taskCreatedAt}:${change.dependedReference}->${changedTo}`;
}

/** 给还没有通知的待答复变更各建一条通知。同一张卡、同一次变更只建一条。 */
export function buildMissingNotifications(
	pending: readonly PendingDecisionChange[],
	existing: readonly RevisionNotification[],
	now: Date,
): Extract<RevisionNotificationRecord, { recordType: "notification_created" }>[] {
	const existingKeys = new Set(
		existing.map(
			(notification) =>
				`${notification.task.taskId}@${notification.task.taskCreatedAt}:${notification.dependedReference}->${notification.changedTo}`,
		),
	);
	const created: Extract<RevisionNotificationRecord, { recordType: "notification_created" }>[] = [];
	for (const change of pending) {
		const key = notificationKeyOf(change);
		if (existingKeys.has(key)) continue;
		existingKeys.add(key);
		created.push({
			v: 1,
			recordType: "notification_created",
			// 编号由「哪张卡、哪次变更」算出来：两个巡检同时建，建出来的是同一条，不会给同一次改口发两条通知。
			notificationId: `N-${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 10)}`,
			task: change.task,
			decisionId: change.decisionId,
			dependedReference: change.dependedReference,
			changedTo: change.change.kind === "superseded" ? change.change.currentReference : "withdrawn",
			createdAt: now.toISOString(),
		});
	}
	return created;
}

/** 正文里的唯一标记。回读时只在对方的用户消息里找它。 */
export function notificationMarkerOf(notificationId: string): string {
	return `【改口通知 ${notificationId}】`;
}

const MAXIMUM_CONTENT_CHARACTERS_IN_NOTIFICATION = 400;

export function formatRevisionNotificationMessage(
	notification: Pick<RevisionNotification, "notificationId" | "decisionId" | "dependedReference" | "changedTo">,
	currentContent: string | null,
): string {
	const lines = [notificationMarkerOf(notification.notificationId), "这是程序发的通知，不是用户亲手输入。", ""];
	if (notification.changedTo === "withdrawn") {
		lines.push(`你这张卡依据的决定 ${notification.dependedReference} 已被用户撤回。`);
	} else {
		const content = currentContent ?? "";
		lines.push(
			`你这张卡依据的决定 ${notification.dependedReference} 已被 ${notification.changedTo} 取代。新的内容：`,
		);
		lines.push(
			content.length > MAXIMUM_CONTENT_CHARACTERS_IN_NOTIFICATION
				? `${content.slice(0, MAXIMUM_CONTENT_CHARACTERS_IN_NOTIFICATION)}…`
				: content,
		);
	}
	lines.push(
		"",
		"在你答复之前，这张卡的提交、推送、远端交回和本机部署会被拦下。",
		DECISION_CHANGE_ANSWER_GUIDANCE,
		`看全文和出处：${AGENT_FACING_KANBAN_COMMAND_PREFIX} user-intent decision show ${notification.decisionId}`,
		`答复：${AGENT_FACING_KANBAN_COMMAND_PREFIX} user-intent answer --decision ${notification.decisionId} --answering ${notification.changedTo} --answer <not_affected|adapted> --explanation "<一句话>"`,
	);
	return lines.join("\n");
}

/** 同一条通知最多发三次：第一次，加上确认没到之后的两次重发。 */
export const MAXIMUM_NOTIFICATION_SEND_ATTEMPTS = 3;

export interface NotificationPatrolObservation {
	/** 在对方转录的用户消息中查找标记。按文件修改时间筛选转录，无法回读时为 "unknown"。 */
	markerInRecipientSession: { found: true; messageLocator: string } | { found: false } | "unknown";
	/** 看板对最近一次发送的说法；还没发过时为 null。 */
	lastDeliveryOutcome: KanbanDeliveryOutcome | null;
	/** 看板对最近一次发送拿到的原生接受证据（通道和原生事件编号）；没有时为 null。 */
	nativeAcceptance: string | null;
	/**
	 * 对方此刻能不能收程序消息；查不到时为 "unknown"。
	 * 没启动过的卡不能；上次发送当场失败之后，要看到对方会话又有了动静才算「现在在了」。
	 */
	recipientCanReceiveNow: boolean | "unknown";
}

export interface NotificationPatrolDecision {
	state: NotificationState;
	detail: string;
	action: "none" | "send";
}

/**
 * 巡检对一条通知的判断。重发只在「上次确实没到、对方现在在」时发生：
 * 还在看板队列里等对方空闲的、看板说可能已送达的，都只等不发，免得同一条通知塞进去好几次。
 */
export function decideNotificationPatrolStep(
	notification: Pick<RevisionNotification, "sendAttempts">,
	observation: NotificationPatrolObservation,
): NotificationPatrolDecision {
	const marker = observation.markerInRecipientSession;
	if (marker !== "unknown" && marker.found)
		return { state: "read_in_recipient_session", detail: marker.messageLocator, action: "none" };
	// 看板有对方 agent 原生的接受证据时同样算读到：走原生收件箱的消息不是用户消息，转录里按用户消息找不到。
	if (observation.nativeAcceptance)
		return {
			state: "read_in_recipient_session",
			detail: `看板的原生接受证据：${observation.nativeAcceptance}`,
			action: "none",
		};
	const attempts = notification.sendAttempts.length;
	// 一次都没发过的先发：对方的会话记录读不读得到，只影响之后能不能确认它读到了，不该拦住第一次发送
	// （刚启动还没有转录的卡、别的 agent 的卡都读不到记录）。
	const lastAttempt = notification.sendAttempts.at(-1);
	if (attempts === 0) {
		if (observation.recipientCanReceiveNow === true)
			return { state: "sent_awaiting_readback", detail: "第一次发送", action: "send" };
		return {
			state: "not_sent_recipient_absent",
			detail:
				observation.recipientCanReceiveNow === "unknown"
					? "不知道对方会话在不在，先不发"
					: "对方会话不在（没启动、被停下或已回收），没有发",
			action: "none",
		};
	}
	// 上次发送当场就失败了（看板没接下这条消息）：这次查不到它的投递记录也是「确实没到」。
	const outcome =
		lastAttempt?.accepted === false && (observation.lastDeliveryOutcome ?? "unknown") === "unknown"
			? "definitely_failed"
			: (observation.lastDeliveryOutcome ?? "unknown");
	// 明确没写进去的消息无需靠转录证明失败。其余情况读不到转录就不能推断没送到。
	if (marker === "unknown" && outcome !== "definitely_failed")
		return { state: "unknown", detail: "已发出，但读不到对方的会话记录，不知道到没到；不重发", action: "none" };
	if (outcome === "still_queued")
		return { state: "sent_awaiting_readback", detail: "在看板队列里等对方空闲", action: "none" };
	if (outcome === "possibly_delivered" || outcome === "unknown")
		return {
			state: "sent_awaiting_readback",
			detail: "看板说不准到没到，对方会话里还没读到；不重发",
			action: "none",
		};
	if (outcome === "reported_delivered")
		return { state: "not_delivered", detail: "看板说已送达，但对方会话里读不到这条通知", action: "none" };
	if (attempts >= MAXIMUM_NOTIFICATION_SEND_ATTEMPTS)
		return { state: "not_delivered", detail: `发了 ${attempts} 次都没到，不再重发`, action: "none" };
	if (observation.recipientCanReceiveNow === true)
		return { state: "sent_awaiting_readback", detail: `上次确实没到，第 ${attempts + 1} 次发送`, action: "send" };
	return {
		state: "not_delivered",
		detail: `上次没到${lastAttempt?.accepted === false ? `（${lastAttempt.detail}）` : ""}，对方会话还没有新的动静，等它在了再发`,
		action: "none",
	};
}
