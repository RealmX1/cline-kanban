import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	type CreatorMessage,
	deliverNotifications,
	type NotificationChannels,
} from "../../../src/dispatched-work-monitoring/notifications";
import type { MonitoringObservation, ObservedDelivery } from "../../../src/dispatched-work-monitoring/observation";
import type { PendingItem } from "../../../src/dispatched-work-monitoring/pending-item";
import { reconcileFindingsIntoPendingItems } from "../../../src/dispatched-work-monitoring/reconcile-findings";
import { createTempDir } from "../../utilities/temp-dir";
import {
	buildDelivery,
	buildFinding,
	buildObservation,
	buildSession,
	buildTask,
	MINUTE,
	NOW,
	ORCHESTRATOR,
	WORKSPACE,
} from "./monitoring-test-fixtures";

let tmp: ReturnType<typeof createTempDir>;
beforeEach(() => {
	tmp = createTempDir();
});
afterEach(() => tmp.cleanup());

const side = { ...ORCHESTRATOR, conversationSessionId: "side", conversationSessionRole: "side" } as const;
const child = buildTask({ creator: side });
const parent = buildTask({
	taskId: side.taskId,
	taskCreatedAt: side.taskCreatedAt,
	creator: { kind: "user" },
	stoppedSessionIds: [],
	session: buildSession({ conversationSessionId: side.taskId }),
});

function item(id: string): PendingItem {
	const result = reconcileFindingsIntoPendingItems({
		items: [],
		observedAt: NOW,
		findings: [buildFinding({ earliestSignAt: NOW })],
		evaluatedRules: [
			{
				ruleId: "demo_rule",
				originIncidentCode: "demo-incident",
				requiredScopes: ["tasks"],
				succeeded: true,
				absenceClosePolicy: { kind: "consecutive_ticks", ticks: 2 },
			},
		],
		instanceId: "test",
		absentTickCountByItemId: new Map(),
		gaps: [],
		createItemId: () => id,
	});
	const finding = result.items[0];
	if (!finding) throw new Error("测试条目未生成");
	return finding;
}

function scenario() {
	const enqueue = vi.fn(async (_message: CreatorMessage) => {});
	const alert = vi.fn(async (_text: string) => {});
	const file = join(tmp.path, "notifications.json");
	const tick = (
		minutes: number,
		items: readonly PendingItem[] = [item("a")],
		observation: Partial<MonitoringObservation> = {},
		options: Partial<NotificationChannels> = {},
	) =>
		deliverNotifications(
			tmp.path,
			buildObservation({
				observedAt: NOW + minutes * MINUTE,
				tasks: [child, parent],
				...observation,
			}),
			items,
			{ enqueue, alert, ...options },
		);
	const receipt = (overrides: Partial<ObservedDelivery> = {}, index = 0) => {
		const message = enqueue.mock.calls[index]?.[0];
		if (!message) throw new Error("未尝试投递");
		return buildDelivery({
			source: message.source,
			targetTaskId: message.taskId,
			targetConversationSessionId: message.attemptId,
			idempotencyKey: message.idempotencyKey,
			contentDigest: message.promptSha256,
			status: "delivery_failed",
			failureReason: "terminal_input_box_contended_but_unstashable",
			createdAt: NOW,
			statusUpdatedAt: NOW,
			...overrides,
		});
	};
	return { tick, enqueue, alert, file, receipt };
}

it("失去所有权不写入状态，预写后让位由接任者恢复两个出口", async () => {
	const { tick, enqueue, alert, file } = scenario();
	await tick(0, undefined, {}, { owns: async () => false });
	expect(existsSync(file)).toBe(false);
	await tick(0, undefined, {}, { owns: async () => !existsSync(file) });
	expect(enqueue).not.toHaveBeenCalled();
	expect(alert).not.toHaveBeenCalled();
	const intent = JSON.parse(readFileSync(file, "utf8")).batches[0];
	await tick(1);
	expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ idempotencyKey: intent.key, text: intent.text }));
	expect(JSON.parse(readFileSync(file, "utf8")).batches[0].attempt).toBe(1);
	await tick(10);
	expect(alert).toHaveBeenCalledOnce();
});

it("最后一次重试预写后让位，接任者完成原尝试，之后没有第四次", async () => {
	const { tick, enqueue, file, receipt } = scenario();
	await tick(0);
	await tick(30, undefined, { deliveries: [receipt()] });
	const attempt = () => JSON.parse(readFileSync(file, "utf8")).batches[0];
	await tick(
		60,
		undefined,
		{ deliveries: [receipt({ statusUpdatedAt: NOW + 30 * MINUTE }, 1)] },
		{
			owns: async () => attempt().attempt < 3,
		},
	);
	const intent = attempt();
	expect(intent.attempt).toBe(3);
	expect(enqueue).toHaveBeenCalledTimes(2);
	await tick(61);
	expect(enqueue.mock.calls[2]?.[0]).toMatchObject({ idempotencyKey: intent.key, text: intent.text });
	await tick(91, undefined, { deliveries: [receipt({ statusUpdatedAt: NOW + 61 * MINUTE }, 2)] });
	expect(enqueue).toHaveBeenCalledTimes(3);
});

it("没有入账证据且部分条目已关闭或变更时，原键原文恢复仍有待查项的摘要", async () => {
	const { tick, enqueue } = scenario();
	enqueue.mockRejectedValueOnce(new Error("入队失败"));
	const b: PendingItem = {
		...item("b"),
		source: { kind: "rule", ruleId: "message_not_delivered", originIncidentCode: "delivery" },
		confidence: "unsure",
	};
	await expect(tick(0, [item("a"), b])).rejects.toThrow("出口");
	await tick(30, [
		{ ...item("a"), status: "closed" },
		{ ...b, confidence: "certain" },
	]);
	expect(enqueue).toHaveBeenCalledTimes(2);
	expect(enqueue.mock.calls[1]).toEqual(enqueue.mock.calls[0]);
	expect(enqueue.mock.calls[1]?.[0].text).toContain("按条目编号核实当前状态");
});

it("通知状态首建时，持续的存储故障即使早于启用时间仍通知一次", async () => {
	const { tick, alert } = scenario();
	const fault: PendingItem = {
		...item("storage"),
		source: { kind: "rule", ruleId: "monitor_storage", originIncidentCode: "storage" },
		facts: { file: "patrol.json" },
	};
	await tick(15, [fault, item("old")]);
	await tick(45, [fault, item("old")]);
	expect(alert).toHaveBeenCalledOnce();
	expect(alert.mock.calls[0]?.[0]).toContain("1 件待查");
	expect(alert.mock.calls[0]?.[0]).toContain("监控状态文件无法读写");
});

it("出口异常按各自窗口恢复，缺回执补调用始终沿用原键原文，受理后只等回执", async () => {
	const { tick, enqueue, alert } = scenario();
	enqueue.mockRejectedValueOnce(new Error("离线"));
	alert.mockRejectedValueOnce(new Error("无图形会话"));
	await expect(tick(0)).rejects.toThrow("出口");
	await tick(9);
	expect(alert).toHaveBeenCalledOnce();
	await tick(10);
	expect(alert).toHaveBeenCalledTimes(2);
	await tick(29);
	expect(enqueue).toHaveBeenCalledOnce();
	await tick(30);
	await tick(60);
	expect(enqueue).toHaveBeenCalledTimes(2);
	expect(enqueue.mock.calls[1]).toEqual(enqueue.mock.calls[0]);
	expect(alert).toHaveBeenCalledTimes(2);
});

it("未入账的补调用最多两次，账本一旦出现结果未知或内容冲突立即停止", async () => {
	const { tick, enqueue, receipt } = scenario();
	enqueue.mockRejectedValue(new Error("离线"));
	await expect(tick(0)).rejects.toThrow();
	await expect(tick(30)).rejects.toThrow();
	await expect(tick(60)).rejects.toThrow();
	await tick(90);
	expect(enqueue).toHaveBeenCalledTimes(3);
	expect(new Set(enqueue.mock.calls.map(([m]) => m.idempotencyKey)).size).toBe(1);

	await expect(tick(120, [item("b")])).rejects.toThrow();
	const b = enqueue.mock.calls[3]?.[0];
	await tick(150, [item("b")], {
		deliveries: [receipt({ idempotencyKey: b?.idempotencyKey, contentDigest: "other" })],
	});
	await tick(180, [item("b")]);
	expect(enqueue).toHaveBeenCalledTimes(4);
});

it("混合批次遇到未知状态或投递缺口只等待，恢复后仅删去确已关闭的行", async () => {
	const { tick, enqueue, receipt } = scenario();
	const items = [item("a"), item("b"), item("c")];
	await tick(0, items);
	const deliveries = [receipt()];
	await tick(
		1,
		items.map((i) => ({ ...i, status: "unknown" })),
		{ deliveries },
	);
	await tick(30, [item("a"), { ...item("b"), status: "unknown" }, item("c")], { deliveries });
	await tick(31, items, { deliveries, gaps: [{ workspaceId: WORKSPACE, scope: "deliveries", reason: "离线" }] });
	expect(enqueue).toHaveBeenCalledOnce();
	await tick(32, [item("a"), item("b"), { ...item("c"), status: "closed" }], { deliveries });
	expect(enqueue).toHaveBeenCalledTimes(2);
	const retry = enqueue.mock.calls[1]?.[0];
	expect(retry?.text).toContain("（a）");
	expect(retry?.text).toContain("（b）");
	expect(retry?.text).not.toContain("（c）");
	expect(retry?.idempotencyKey).not.toBe(deliveries[0]?.idempotencyKey);
});

it("按收件会话跨拍合并，即使已经收到确认也不会逐拍唤醒", async () => {
	const { tick, enqueue, receipt } = scenario();
	const items = [item("a")];
	await tick(0, items);
	const deliveries = [receipt({ status: "delivered_and_submit_confirmed", failureReason: null })];
	for (let i = 1; i <= 10; i++) {
		items.push(item(`b-${i}`));
		await tick(i, items, { deliveries });
	}
	expect(enqueue).toHaveBeenCalledOnce();
	await tick(30, items, { deliveries });
	expect(enqueue).toHaveBeenCalledTimes(2);
	expect(enqueue.mock.calls[1]?.[0].text.split("\n")).toHaveLength(11);
});

it("主会话已 Stop 仍可通知独立侧会话，侧会话 Stop 或状态不明时连重试也暂停", async () => {
	const { tick, enqueue, receipt } = scenario();
	const tasks = [
		child,
		{
			...parent,
			stoppedSessionIds: [side.taskId],
			session: buildSession({ conversationSessionId: side.taskId, explicitlyStopped: true }),
		},
	];
	await tick(0, undefined, { tasks });
	expect(enqueue).toHaveBeenCalledOnce();
	for (const stoppedSessionIds of [["side"], null]) {
		await tick(30, [item("a"), item("b")], {
			tasks: [child, { ...parent, stoppedSessionIds }],
			deliveries: [receipt()],
		});
	}
	expect(enqueue).toHaveBeenCalledOnce();
});

it("创建方交接后不再通知已退下的主会话，也不改投继任者", async () => {
	const { tick, enqueue, receipt } = scenario();
	const main = buildTask({
		creator: { ...side, conversationSessionId: side.taskId, conversationSessionRole: "main" },
	});
	await tick(0, undefined, { tasks: [main, parent] });
	expect(enqueue).toHaveBeenCalledOnce();
	await tick(30, [item("a"), item("b")], {
		tasks: [main, { ...parent, session: buildSession({ conversationSessionId: "new" }) }],
		deliveries: [receipt()],
	});
	expect(enqueue).toHaveBeenCalledOnce();
});

it("去重状态损坏时保留原件并限频告警，修复后恢复发件", async () => {
	const { tick, file, enqueue, alert } = scenario();
	const onStateFailure = vi.fn();
	writeFileSync(file, "{");
	for (const minute of [0, 1, 2]) await expect(tick(minute, undefined, {}, { onStateFailure })).rejects.toThrow();
	expect(onStateFailure).toHaveBeenLastCalledWith(true);
	expect(alert).toHaveBeenCalledOnce();
	expect(enqueue).not.toHaveBeenCalled();
	expect(readFileSync(file, "utf8")).toBe("{");
	writeFileSync(file, JSON.stringify({ since: NOW, lastAlert: null, user: [], creator: [], batches: [] }));
	await tick(11, undefined, {}, { onStateFailure });
	expect(onStateFailure).toHaveBeenLastCalledWith(false);
	expect(enqueue).toHaveBeenCalledOnce();
});
