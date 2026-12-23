import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	closePendingItem,
	loadPendingItems,
	type PendingItemObservation,
	reconcilePendingItems,
} from "../../../src/user-intent-records/pending-items";
import { createRecordsStorage, type RecordsStorage } from "../../../src/user-intent-records/records-storage";
import {
	appendRevisionNotificationRecords,
	buildMissingNotifications,
	decideNotificationPatrolStep,
	formatRevisionNotificationMessage,
	loadRevisionNotifications,
	type NotificationPatrolObservation,
	notificationMarkerOf,
} from "../../../src/user-intent-records/revision-notifications";
import type { PendingDecisionChange } from "../../../src/user-intent-records/task-decision-dependencies";

let directory = "";
let storage: RecordsStorage;
let clock = new Date("2026-11-21T00:00:00.000Z");
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "user-intent-notify-"));
	clock = new Date("2026-11-21T00:00:00.000Z");
	storage = createRecordsStorage(directory, () => clock);
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

const TASK = { workspaceId: "ws", taskId: "t0001", taskCreatedAt: 1_700_000_000_000 };
const CHANGE: PendingDecisionChange = {
	task: TASK,
	decisionId: "D-ab2c",
	dependedReference: "D-ab2c@1",
	change: { kind: "superseded", currentReference: "D-ab2c@2", currentContent: "导出改成分页。" },
};

function attempts(count: number) {
	return {
		sendAttempts: Array.from({ length: count }, (_, index) => ({
			idempotencyKey: `key-${index}`,
			attemptedAt: "2026-11-21T00:00:00.000Z",
			accepted: true,
			detail: null,
		})),
	};
}
function observe(overrides: Partial<NotificationPatrolObservation>): NotificationPatrolObservation {
	return {
		markerInRecipientSession: { found: false },
		lastDeliveryOutcome: null,
		nativeAcceptance: null,
		recipientCanReceiveNow: true,
		...overrides,
	};
}

it("同一张卡的同一次变更只建一条通知；正文带唯一标记、那一个问题和答复命令", async () => {
	const created = buildMissingNotifications([CHANGE, CHANGE], [], clock);
	expect(created).toHaveLength(1);
	await appendRevisionNotificationRecords(storage, created);
	const [notification] = await loadRevisionNotifications(storage);
	expect(notification).toMatchObject({ state: "not_sent_recipient_absent", changedTo: "D-ab2c@2" });
	expect(buildMissingNotifications([CHANGE], await loadRevisionNotifications(storage), clock)).toEqual([]);
	// 决定又出了一版：是另一次变更，另建一条。
	const again: PendingDecisionChange = {
		...CHANGE,
		change: { kind: "superseded", currentReference: "D-ab2c@3", currentContent: "导出改成游标。" },
	};
	expect(buildMissingNotifications([again], await loadRevisionNotifications(storage), clock)).toHaveLength(1);
	if (!notification) throw new Error("通知没有建出来");
	const message = formatRevisionNotificationMessage(notification, "导出改成分页。");
	expect(message.startsWith(notificationMarkerOf(notification.notificationId))).toBe(true);
	expect(message).toContain("这是程序发的通知，不是用户亲手输入。");
	expect(message).toContain("D-ab2c@1 已被 D-ab2c@2 取代");
	expect(message).toContain("--answering D-ab2c@2");
	expect(message).toContain("已有代码不用改就答 not_affected");
	expect(message).toContain("要改代码才答 adapted，先答复，再提交修正");
	expect(message).toContain("没有新提交就不能推送、交回和部署");
});

it("发送命令返回成功不算通知到：只有在对方会话里读到标记才算", () => {
	expect(decideNotificationPatrolStep(attempts(0), observe({}))).toMatchObject({ action: "send" });
	expect(
		decideNotificationPatrolStep(attempts(1), observe({ lastDeliveryOutcome: "reported_delivered" })),
	).toMatchObject({ state: "not_delivered", action: "none" });
	expect(
		decideNotificationPatrolStep(
			attempts(1),
			observe({
				markerInRecipientSession: { found: true, messageLocator: "claude:s#m" },
				lastDeliveryOutcome: "definitely_failed",
			}),
		),
	).toEqual({ state: "read_in_recipient_session", detail: "claude:s#m", action: "none" });
});

it("看板有对方 agent 原生的接受证据时算读到，哪怕转录里按用户消息找不到、甚至转录读不到", () => {
	const accepted = { lastDeliveryOutcome: "reported_delivered", nativeAcceptance: "claude_inbox#evt-1" } as const;
	expect(decideNotificationPatrolStep(attempts(1), observe(accepted))).toEqual({
		state: "read_in_recipient_session",
		detail: "看板的原生接受证据：claude_inbox#evt-1",
		action: "none",
	});
	expect(
		decideNotificationPatrolStep(attempts(1), observe({ ...accepted, markerInRecipientSession: "unknown" })).state,
	).toBe("read_in_recipient_session");
	// 没有原生证据时照旧：看板说送达不算数。
	expect(decideNotificationPatrolStep(attempts(1), observe({ lastDeliveryOutcome: "reported_delivered" })).state).toBe(
		"not_delivered",
	);
});

it("重发只在上次确实没到、对方现在在的时候；最多再发两次", () => {
	const failed = observe({ lastDeliveryOutcome: "definitely_failed" });
	expect(decideNotificationPatrolStep(attempts(1), failed).action).toBe("send");
	expect(decideNotificationPatrolStep(attempts(2), failed).action).toBe("send");
	expect(decideNotificationPatrolStep(attempts(3), failed)).toMatchObject({ state: "not_delivered", action: "none" });
	expect(decideNotificationPatrolStep(attempts(1), { ...failed, recipientCanReceiveNow: false })).toMatchObject({
		state: "not_delivered",
		action: "none",
	});
	// 还在排队、或看板说不准的，只等不发。
	for (const outcome of ["still_queued", "possibly_delivered", "unknown"] as const)
		expect(decideNotificationPatrolStep(attempts(1), observe({ lastDeliveryOutcome: outcome }))).toMatchObject({
			state: "sent_awaiting_readback",
			action: "none",
		});
});

it("对方会话不在时不发；读不到对方转录的写未知，不算通知到也不反复发", () => {
	expect(decideNotificationPatrolStep(attempts(0), observe({ recipientCanReceiveNow: false }))).toMatchObject({
		state: "not_sent_recipient_absent",
		action: "none",
	});
	expect(decideNotificationPatrolStep(attempts(0), observe({ recipientCanReceiveNow: "unknown" })).action).toBe(
		"none",
	);
	expect(
		decideNotificationPatrolStep(
			attempts(1),
			observe({ markerInRecipientSession: "unknown", lastDeliveryOutcome: "reported_delivered" }),
		),
	).toMatchObject({ state: "unknown", action: "none" });
});

it("通知读到之后，后来的记录不会把它改回没读到", async () => {
	const created = buildMissingNotifications([CHANGE], [], clock);
	const notificationId = created[0]?.notificationId ?? "";
	await appendRevisionNotificationRecords(storage, [
		...created,
		{
			v: 1,
			recordType: "notification_send_attempted",
			notificationId,
			idempotencyKey: "k1",
			attemptedAt: clock.toISOString(),
			accepted: true,
			detail: null,
		},
		{
			v: 1,
			recordType: "notification_observed",
			notificationId,
			observedAt: clock.toISOString(),
			state: "read_in_recipient_session",
			detail: "claude:s#m",
		},
		{
			v: 1,
			recordType: "notification_observed",
			notificationId,
			observedAt: clock.toISOString(),
			state: "unknown",
			detail: "后来读不到了",
		},
	]);
	expect((await loadRevisionNotifications(storage))[0]).toMatchObject({
		state: "read_in_recipient_session",
		stateDetail: "claude:s#m",
		sendAttempts: [{ idempotencyKey: "k1" }],
	});
});

function observation(mergeKey: string, overrides: Partial<PendingItemObservation> = {}): PendingItemObservation {
	return {
		mergeKey,
		summary: "改口通知没有在对方会话里读到。",
		category: "告知",
		subject: { device: "device-a", workspaceId: "ws", taskId: "t0001", sessionId: null },
		source: "原话与决定巡检：通知回读",
		evidence: "kanban user-intent patrol --json",
		confidence: "确定",
		observedAt: clock.toISOString(),
		earliestSignAt: clock.toISOString(),
		mitigation: "未处置",
		nextStep: "等对方会话在了重发。",
		state: "未处理",
		waitingOn: null,
		decisionRequest: null,
		...overrides,
	};
}

it("待处理条目：同一件事累计次数不新开条目；这次没再看到的按问题消失关闭；关闭后再发生用新编号", async () => {
	const first = await reconcilePendingItems(
		storage,
		[observation("notification-undelivered:N-1")],
		["notification-undelivered:"],
	);
	expect(first).toHaveLength(1);
	const itemId = first[0]?.itemId ?? "";
	expect(itemId).toMatch(/^P-[0-9a-z]{4}$/u);
	clock = new Date("2026-11-21T01:00:00.000Z");
	const second = await reconcilePendingItems(
		storage,
		[
			observation("notification-undelivered:N-1"),
			observation("gate-mode:record_only", { summary: "拦截开关不在「拦」。" }),
		],
		["notification-undelivered:", "gate-mode:"],
	);
	expect(second.find((item) => item.itemId === itemId)).toMatchObject({
		occurrenceCount: 2,
		firstObservedAt: "2026-11-21T00:00:00.000Z",
		lastObservedAt: "2026-11-21T01:00:00.000Z",
		earliestSignAt: "2026-11-21T00:00:00.000Z",
	});
	clock = new Date("2026-11-21T02:00:00.000Z");
	const third = await reconcilePendingItems(
		storage,
		[observation("gate-mode:record_only")],
		["notification-undelivered:"],
	);
	expect(third.find((item) => item.itemId === itemId)).toMatchObject({
		state: "已关闭",
		closure: { basis: "问题消失了" },
	});
	const reopened = await reconcilePendingItems(storage, [observation("notification-undelivered:N-1")], []);
	const reopenedItem = reopened.find((item) => item.mergeKey === "notification-undelivered:N-1" && !item.closure);
	expect(reopenedItem?.itemId).not.toBe(itemId);
	expect(reopenedItem?.occurrenceCount).toBe(1);
	await closePendingItem(storage, {
		itemId: reopenedItem?.itemId ?? "",
		basis: "判断为误报",
		note: "对方其实读到了。",
	});
	expect((await loadPendingItems(storage)).filter((item) => !item.closure).map((item) => item.mergeKey)).toEqual([
		"gate-mode:record_only",
	]);
});
