import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadDecisionLedger, proposeDecision, reviseDecision } from "../../../src/user-intent-records/decision-ledger";
import type {
	HostMessageDeliveryReport,
	HostSession,
	HostTaskCard,
	UserIntentHostAccess,
} from "../../../src/user-intent-records/host-access";
import {
	normalizeDeliveryBodyLikeParsedUtterance,
	parseUserInputsWithSessionContextCore,
} from "../../../src/user-intent-records/kanban-host-access";
import { createRecordsStorage, type RecordsStorage } from "../../../src/user-intent-records/records-storage";
import { patrolDecisionRevisions } from "../../../src/user-intent-records/revision-patrol";
import { declareTaskDecisionDependencies } from "../../../src/user-intent-records/task-decision-dependencies";
import { writeGateMode } from "../../../src/user-intent-records/tool-call-gate";
import { appendUtterances, sha256Hex, type UtteranceRecord } from "../../../src/user-intent-records/utterance-index";

let directory = "";
let storage: RecordsStorage;
let clock = new Date("2026-11-21T00:00:00.000Z");
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "user-intent-patrol-"));
	clock = new Date("2026-11-21T00:00:00.000Z");
	storage = createRecordsStorage(directory, () => clock);
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

const USER_SESSION = "11111111-1111-4111-8111-111111111111";
const CARD_SESSION = "99999999-9999-4999-8999-999999999999";
function utterance(suffix: string, text: string): UtteranceRecord {
	const messageId = `aaaaaaaa-aaaa-4aaa-8aaa-${suffix.padStart(12, "0")}`;
	return {
		v: 1,
		recordType: "utterance",
		utteranceId: `claude:${USER_SESSION}#${messageId}`,
		device: "device-a",
		agent: "claude",
		nativeSessionId: USER_SESSION,
		messageId,
		dedupKey: `claude#id#${messageId}`,
		utteredAt: "2026-11-20T10:00:00.000Z",
		kind: "typed",
		channel: "terminal",
		text,
		textSha256: sha256Hex(text),
		spans: [],
		question: null,
		kanbanTask: null,
		transcript: { path: "/fixture/user.jsonl", startLine: 1 },
		redactionPolicyVersion: "test",
		classifierVersion: 1,
		collectedAt: "2026-11-20T10:00:01.000Z",
	};
}
const FIRST = utterance("1", "导出一律用流式。");
const SECOND = utterance("2", "导出改成分页。");

const CARD: HostTaskCard = {
	workspaceId: "ws",
	taskId: "t0001",
	taskCreatedAt: 1_700_000_000_000,
	columnId: "in_progress",
	isShelved: false,
	executionOnOtherDevice: false,
	mainSessionId: "t0001",
};

interface FakeState {
	card: HostTaskCard;
	transcript: string | null;
	transcriptModifiedAtMs: number;
	sent: { text: string; idempotencyKey: string }[];
	deliveryReport: HostMessageDeliveryReport | null;
	sendResult: HostMessageDeliveryReport;
}
const ACCEPTED: HostMessageDeliveryReport = {
	outcome: "still_queued",
	detail: "accepted_pending_submit_confirmation，在等对方空闲",
};
function newState(overrides: Partial<FakeState> = {}): FakeState {
	return {
		card: CARD,
		transcript: toJsonl([
			userRecord("eeeeeeee-0000-4000-8000-000000000001", "2026-11-20T09:00:00.000Z", "开始做导出。"),
		]),
		transcriptModifiedAtMs: Date.parse("2026-11-20T09:00:00.000Z"),
		sent: [],
		deliveryReport: ACCEPTED,
		sendResult: ACCEPTED,
		...overrides,
	};
}
function userRecord(uuid: string, timestamp: string, content: string) {
	return {
		type: "user",
		uuid,
		sessionId: CARD_SESSION,
		isSidechain: false,
		promptSource: "typed",
		origin: { kind: "human" },
		timestamp,
		message: { role: "user", content },
	};
}
function assistantRecord(uuid: string, timestamp: string, text: string) {
	return { type: "assistant", uuid, timestamp, message: { id: `msg_${uuid}`, content: [{ type: "text", text }] } };
}
function toJsonl(records: unknown[]): string {
	return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

function fakeHost(state: FakeState): UserIntentHostAccess {
	const session: HostSession = {
		workspaceId: "ws",
		kanbanSessionId: "t0001",
		task: { taskId: "t0001", taskCreatedAt: CARD.taskCreatedAt },
		agent: "claude",
		nativeSessionId: CARD_SESSION,
		transcriptPath: "/fixture/card.jsonl",
	};
	return {
		deviceLabel: async () => "device-a",
		listWorkspaces: async () => [{ workspaceId: "ws", repoPath: "/fixture/repo" }],
		listTaskCards: async () => [state.card],
		listSessions: async () => [session],
		statTranscript: async () =>
			state.transcript === null
				? null
				: { sizeBytes: state.transcript.length, modifiedAtMs: state.transcriptModifiedAtMs },
		readTranscript: async () =>
			state.transcript === null
				? { status: "unreadable", reason: "转录文件不在了" }
				: {
						status: "read",
						jsonlText: state.transcript,
						sizeBytes: state.transcript.length,
						modifiedAtMs: state.transcriptModifiedAtMs,
					},
		followContinuation: async () => null,
		parsingVersions: () => ({ parserVersion: "p1", redactionPolicyVersion: "test" }),
		supportsAgent: (agent) => agent === "claude",
		parseTranscript: parseUserInputsWithSessionContextCore,
		normalizeDeliveryBody: normalizeDeliveryBodyLikeParsedUtterance,
		listDeliveries: async () => ({ deliveries: [], unreadableReason: null }),
		queryTaskCreatorCategory: async () => "agent",
		rejectTextCarryingQuotaInformation: () => null,
		sendProgramMessage: async (input) => {
			state.sent.push({ text: input.text, idempotencyKey: input.idempotencyKey });
			return state.sendResult;
		},
		findAssistantTextBeforeUserMessage: () => null,
		readProgramMessageDelivery: async () => state.deliveryReport,
	};
}

/** 第一天：依 D-x@1 派卡。第二天：用户改口，出 D-x@2。 */
async function dispatchThenRevise(): Promise<string> {
	await appendUtterances(storage, [FIRST, SECOND]);
	const utterances = [FIRST, SECOND];
	const first = await proposeDecision(storage, utterances, {
		content: FIRST.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: FIRST.utteranceId, quoteText: FIRST.text }],
		recordedBy: null,
	});
	await declareTaskDecisionDependencies(
		storage,
		await loadDecisionLedger(storage, utterances),
		{ workspaceId: "ws", taskId: "t0001", taskCreatedAt: CARD.taskCreatedAt },
		[`${first.decisionId}@1`],
	);
	await reviseDecision(storage, utterances, {
		decisionId: first.decisionId,
		content: SECOND.text,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: SECOND.utteranceId, quoteText: SECOND.text }],
		reason: "user_changed_decision",
		recordedBy: null,
	});
	return first.decisionId;
}

async function patrol(state: FakeState, sendNotifications = true) {
	return await patrolDecisionRevisions({ storage, host: fakeHost(state), sendNotifications });
}
function deliverNotificationIntoTranscript(state: FakeState, at: string) {
	const message = state.sent.at(-1)?.text ?? "";
	state.transcript = `${state.transcript ?? ""}${toJsonl([userRecord("eeeeeeee-0000-4000-8000-0000000000ff", at, message)])}`;
	state.transcriptModifiedAtMs = Date.parse(at);
}

it("改口之后：依赖旧版本的在途卡收到通知；发出不算数，在它的会话里读到才算", async () => {
	const decisionId = await dispatchThenRevise();
	const state = newState();
	const first = await patrol(state);
	expect(state.sent).toHaveLength(1);
	expect(state.sent[0]?.text).toContain(`${decisionId}@1 已被 ${decisionId}@2 取代`);
	expect(state.sent[0]?.text).toContain("导出改成分页。");
	expect(state.sent[0]?.text).toContain("这一版的状态：有效");
	expect(first.changes[0]).toMatchObject({
		cardStanding: "in_flight",
		notification: { state: "sent_awaiting_readback", sendAttempts: 1 },
	});
	// 还在看板队列里等对方空闲：只等，不重复发。
	clock = new Date("2026-11-21T00:05:00.000Z");
	const second = await patrol(state);
	expect(state.sent).toHaveLength(1);
	expect(second.changes[0]?.notification).toMatchObject({ state: "sent_awaiting_readback" });
	expect(second.openPendingItems).toEqual([]);
	// 对方会话里出现了这条通知。
	deliverNotificationIntoTranscript(state, "2026-11-21T00:06:00.000Z");
	const third = await patrol(state);
	expect(third.changes[0]?.notification).toMatchObject({ state: "read_in_recipient_session" });
	expect(third.changes[0]?.notification?.detail).toBe(`claude:${CARD_SESSION}#eeeeeeee-0000-4000-8000-0000000000ff`);
	expect(state.sent).toHaveLength(1);
});

it("看板说送达了、对方会话里却读不到：记成没送到，落成待处理条目；读到之后条目关闭", async () => {
	await dispatchThenRevise();
	const state = newState();
	await patrol(state);
	state.deliveryReport = { outcome: "reported_delivered", detail: "delivered_and_submit_confirmed" };
	clock = new Date("2026-11-21T00:10:00.000Z");
	const report = await patrol(state);
	expect(report.changes[0]?.notification).toMatchObject({ state: "not_delivered" });
	expect(report.openPendingItems).toHaveLength(1);
	expect(report.openPendingItems[0]).toMatchObject({
		category: "告知",
		subject: { taskId: "t0001" },
		state: "已临时处置",
		earliestSignAt: "2026-11-21T00:00:00.000Z",
	});
	expect(state.sent).toHaveLength(1);
	deliverNotificationIntoTranscript(state, "2026-11-21T00:11:00.000Z");
	const after = await patrol(state);
	expect(after.changes[0]?.notification).toMatchObject({ state: "read_in_recipient_session" });
	expect(after.openPendingItems).toEqual([]);
});

it("看板拿到对方 agent 原生的接受证据：不用在转录里找到标记也算读到，不落待处理条目", async () => {
	await dispatchThenRevise();
	const state = newState();
	await patrol(state);
	state.deliveryReport = {
		outcome: "reported_delivered",
		detail: "delivered_and_submit_confirmed",
		nativeAcceptance: "claude_inbox#evt-1",
	};
	clock = new Date("2026-11-21T00:10:00.000Z");
	const report = await patrol(state);
	expect(report.changes[0]?.notification).toMatchObject({
		state: "read_in_recipient_session",
		detail: "看板的原生接受证据：claude_inbox#evt-1",
	});
	expect(report.openPendingItems).toEqual([]);
	expect(state.sent).toHaveLength(1);
});

it("对方会话不在：确实没写进去的才重发，最多再发两次，之后留一条看得见的待处理", async () => {
	await dispatchThenRevise();
	const failed: HostMessageDeliveryReport = {
		outcome: "definitely_failed",
		detail: "delivery_failed（no_active_terminal_session）",
	};
	const state = newState({ deliveryReport: failed });
	for (let round = 0; round < 5; round += 1) {
		clock = new Date(clock.getTime() + 60_000);
		await patrol(state);
	}
	expect(state.sent.map((entry) => entry.idempotencyKey.replace(/^.*-(\d)$/u, "$1"))).toEqual(["1", "2", "3"]);
	const report = await patrol(state);
	expect(report.changes[0]?.notification).toMatchObject({ state: "not_delivered", sendAttempts: 3 });
	expect(report.openPendingItems).toHaveLength(1);
	expect(report.openPendingItems[0]?.occurrenceCount).toBeGreaterThan(1);
	// 说不准写没写进去的失败不重发，免得同一条通知出现好几次。
	const uncertain = newState({
		deliveryReport: {
			outcome: "possibly_delivered",
			detail: "delivery_failed（submit_confirmation_budget_exhausted）",
		},
	});
	const otherDirectory = await mkdtemp(join(tmpdir(), "user-intent-patrol-b-"));
	try {
		storage = createRecordsStorage(otherDirectory, () => clock);
		await dispatchThenRevise();
		await patrol(uncertain);
		await patrol(uncertain);
		expect(uncertain.sent).toHaveLength(1);
	} finally {
		await rm(otherDirectory, { recursive: true, force: true });
	}
});

it("没启动过的卡不发；启动之后补发。已经结束的卡不通知；执行在别的设备上的卡标成本机拦不住", async () => {
	await dispatchThenRevise();
	const state = newState({ card: { ...CARD, columnId: "backlog" } });
	const waiting = await patrol(state);
	expect(state.sent).toEqual([]);
	expect(waiting.changes[0]?.notification).toMatchObject({ state: "not_sent_recipient_absent" });
	expect(waiting.openPendingItems).toHaveLength(1);
	state.card = CARD;
	await patrol(state);
	expect(state.sent).toHaveLength(1);

	state.card = { ...CARD, columnId: "trash" };
	const done = await patrol(state);
	expect(done.changes[0]).toMatchObject({ cardStanding: "done", notification: null });
	expect(done.openPendingItems).toEqual([]);

	state.card = { ...CARD, executionOnOtherDevice: true };
	const elsewhere = await patrol(state);
	expect(elsewhere.changes[0]).toMatchObject({ cardStanding: "on_other_device" });
	expect(elsewhere.openPendingItems.map((item) => item.summary)).toEqual([expect.stringContaining("本机拦不住")]);
});

it("通知的字样出现在 agent 的话里、或出现在通知创建之前，都不算读到", async () => {
	await dispatchThenRevise();
	const state = newState();
	await patrol(state);
	const message = state.sent[0]?.text ?? "";
	state.transcript = toJsonl([
		userRecord("eeeeeeee-0000-4000-8000-000000000001", "2026-11-20T09:00:00.000Z", message),
		assistantRecord("a-1", "2026-11-21T00:01:00.000Z", message),
	]);
	state.transcriptModifiedAtMs = Date.parse("2026-11-21T00:01:00.000Z");
	const report = await patrol(state);
	expect(report.changes[0]?.notification).toMatchObject({ state: "sent_awaiting_readback" });
	// 对方转录读不到时写未知，不当成没送到去重发。
	state.transcript = null;
	state.deliveryReport = { outcome: "definitely_failed", detail: "delivery_failed（no_active_terminal_session）" };
	const unknown = await patrol(state);
	expect(unknown.changes[0]?.notification).toMatchObject({ state: "unknown" });
	expect(state.sent).toHaveLength(1);
	expect(unknown.openPendingItems[0]).toMatchObject({ confidence: "拿不准" });
});

it("只看不发时什么都不写；拦截开关不在「拦」会被报出来", async () => {
	await dispatchThenRevise();
	const state = newState();
	const dry = await patrol(state, false);
	expect(state.sent).toEqual([]);
	expect(dry.changes[0]).toMatchObject({ cardStanding: "in_flight", notification: null });
	await writeGateMode(directory, "record_only", { taskId: null, reason: "排查误拦" }, clock);
	const report = await patrol(state);
	expect(report.gateMode).toBe("record_only");
	expect(report.openPendingItems.map((item) => item.mergeKey)).toContain("gate-mode:record_only");
});
