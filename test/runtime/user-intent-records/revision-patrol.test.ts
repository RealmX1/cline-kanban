import { appendFile, mkdtemp, rm } from "node:fs/promises";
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
import {
	appendRecordLines,
	createRecordsStorage,
	type RecordsStorage,
	recordsPaths,
} from "../../../src/user-intent-records/records-storage";
import {
	isRevisionNotificationStillPending,
	patrolDecisionRevisions,
} from "../../../src/user-intent-records/revision-patrol";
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
	/** 对话被搬到另一份转录里接着进行时，接续的那份的内容。 */
	continuedTranscript?: string | null;
	mainSessionStartedAt?: number;
	/** 这张卡的一个侧会话的转录最近改动的时间；不填表示没有侧会话。 */
	sideSessionTranscriptModifiedAtMs?: number;
	/** 转录文件在，但内容读不出来。 */
	transcriptContentUnreadable?: boolean;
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

const CONTINUED_TRANSCRIPT_PATH = "/fixture/card-continued.jsonl";
const SIDE_TRANSCRIPT_PATH = "/fixture/card-side.jsonl";
const SIDE_TRANSCRIPT = toJsonl([
	userRecord("eeeeeeee-0000-4000-8000-0000000000bb", "2026-11-21T00:02:00.000Z", "侧会话里的一句话。"),
]);
function transcriptOf(state: FakeState, session: HostSession): string | null {
	return session.transcriptPath === CONTINUED_TRANSCRIPT_PATH ? (state.continuedTranscript ?? null) : state.transcript;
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
	const sideSession: HostSession = {
		...session,
		kanbanSessionId: "t0001-side",
		nativeSessionId: "77777777-7777-4777-8777-777777777777",
		transcriptPath: SIDE_TRANSCRIPT_PATH,
	};
	return {
		deviceLabel: async () => "device-a",
		listWorkspaces: async () => [{ workspaceId: "ws", repoPath: "/fixture/repo" }],
		listTaskCards: async () => [state.card],
		listSessions: async () =>
			state.sideSessionTranscriptModifiedAtMs === undefined ? [session] : [session, sideSession],
		liveSessionStartedAt: async (_, sessionId) =>
			sessionId === CARD.mainSessionId ? (state.mainSessionStartedAt ?? null) : null,
		statTranscript: async (asked) => {
			if (asked.transcriptPath === SIDE_TRANSCRIPT_PATH)
				return { sizeBytes: SIDE_TRANSCRIPT.length, modifiedAtMs: state.sideSessionTranscriptModifiedAtMs ?? 0 };
			const text = transcriptOf(state, asked);
			return text === null ? null : { sizeBytes: text.length, modifiedAtMs: state.transcriptModifiedAtMs };
		},
		readTranscript: async (asked) => {
			if (asked.transcriptPath === SIDE_TRANSCRIPT_PATH)
				return {
					status: "read",
					jsonlText: SIDE_TRANSCRIPT,
					sizeBytes: SIDE_TRANSCRIPT.length,
					modifiedAtMs: state.sideSessionTranscriptModifiedAtMs ?? 0,
				};
			if (state.transcriptContentUnreadable) return { status: "unreadable", reason: "转录太大" };
			const text = transcriptOf(state, asked);
			return text === null
				? { status: "unreadable", reason: "转录文件不在了" }
				: { status: "read", jsonlText: text, sizeBytes: text.length, modifiedAtMs: state.transcriptModifiedAtMs };
		},
		followContinuation: async (asked) =>
			state.continuedTranscript && asked.transcriptPath !== CONTINUED_TRANSCRIPT_PATH
				? { nativeSessionId: "88888888-8888-4888-8888-888888888888", transcriptPath: CONTINUED_TRANSCRIPT_PATH }
				: null,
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

it("重启后按任务、当前依赖和原文重核排队中的改口通知", async () => {
	await dispatchThenRevise();
	const state = newState();
	await patrol(state);
	const { idempotencyKey, text } = state.sent[0];
	expect(await isRevisionNotificationStillPending(storage, CARD, idempotencyKey, text)).toBe(true);
	expect(
		await isRevisionNotificationStillPending(
			storage,
			{ ...CARD, taskCreatedAt: CARD.taskCreatedAt + 1 },
			idempotencyKey,
			text,
		),
	).toBe(false);
	expect(await isRevisionNotificationStillPending(storage, CARD, idempotencyKey, "旧通知")).toBe(false);
	deliverNotificationIntoTranscript(state, "2026-11-21T00:06:00.000Z");
	await patrol(state);
	expect(await isRevisionNotificationStillPending(storage, CARD, idempotencyKey, text)).toBe(false);
	await appendFile(recordsPaths.revisionNotifications(storage.rootDirectory), "{\n");
	await expect(isRevisionNotificationStillPending(storage, CARD, idempotencyKey, text)).rejects.toThrow(
		"回读记录暂不可核实",
	);
});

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

it("对方会话不在：没写进去的不反复重发；它的会话有了新动静才重发，最多再发两次", async () => {
	await dispatchThenRevise();
	const failed: HostMessageDeliveryReport = {
		outcome: "definitely_failed",
		detail: "delivery_failed（no_active_terminal_session）",
	};
	const state = newState({ deliveryReport: failed });
	// 会话一直不在：巡检多少轮都只有第一次那一发，次数不会被白白用完。
	for (let round = 0; round < 4; round += 1) {
		clock = new Date(clock.getTime() + 60_000);
		await patrol(state);
	}
	expect(state.sent).toHaveLength(1);
	const waiting = await patrol(state);
	expect(waiting.changes[0]?.notification).toMatchObject({ state: "not_delivered", sendAttempts: 1 });
	expect(waiting.openPendingItems).toHaveLength(1);
	expect(waiting.openPendingItems[0]?.occurrenceCount).toBeGreaterThan(1);
	// 它的会话又有了动静（转录在上次发送之后改过）：这时才重发。每次重发都要有新的动静，一共最多三次。
	for (let round = 0; round < 4; round += 1) {
		clock = new Date(clock.getTime() + 60_000);
		state.transcriptModifiedAtMs = clock.getTime() - 1_000;
		await patrol(state);
		await patrol(state);
	}
	expect(state.sent.map((entry) => entry.idempotencyKey.replace(/^.*-(\d)$/u, "$1"))).toEqual(["1", "2", "3"]);
	const report = await patrol(state);
	expect(report.changes[0]?.notification).toMatchObject({ state: "not_delivered", sendAttempts: 3 });
	expect(report.changes[0]?.notification?.detail).toContain("不再重发");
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

it("通知的字样只出现在 agent 的话里不算读到；发出之后对方转录读不到时写未知，不重发", async () => {
	await dispatchThenRevise();
	const state = newState();
	await patrol(state);
	const message = state.sent[0]?.text ?? "";
	state.transcript = toJsonl([
		userRecord("eeeeeeee-0000-4000-8000-000000000001", "2026-11-20T09:00:00.000Z", "开始做导出。"),
		assistantRecord("a-1", "2026-11-21T00:01:00.000Z", message),
	]);
	state.transcriptModifiedAtMs = Date.parse("2026-11-21T00:01:00.000Z");
	const report = await patrol(state);
	expect(report.changes[0]?.notification).toMatchObject({ state: "sent_awaiting_readback" });
	// 对方转录读不到时写未知，不当成没送到去重发。
	state.transcript = null;
	state.deliveryReport = { outcome: "possibly_delivered", detail: "回执不明" };
	const unknown = await patrol(state);
	expect(unknown.changes[0]?.notification).toMatchObject({ state: "unknown" });
	expect(state.sent).toHaveLength(1);
	expect(unknown.openPendingItems[0]).toMatchObject({ confidence: "拿不准" });
});

it("发送当场失败：立刻记成没送到并落成待处理条目，不显示成「已发出」", async () => {
	await dispatchThenRevise();
	const refused: HostMessageDeliveryReport = { outcome: "definitely_failed", detail: "看板没有接下这条消息" };
	const state = newState({ sendResult: refused, deliveryReport: null });
	const first = await patrol(state);
	expect(first.changes[0]?.notification).toMatchObject({ state: "not_delivered", sendAttempts: 1 });
	expect(first.changes[0]?.notification?.detail).toContain("发送失败");
	expect(first.openPendingItems).toHaveLength(1);
	// 之后对方会话没有新动静：不重发。
	clock = new Date(clock.getTime() + 60_000);
	const second = await patrol(state);
	expect(state.sent).toHaveLength(1);
	expect(second.changes[0]?.notification).toMatchObject({ state: "not_delivered", sendAttempts: 1 });
});

it("对方的会话记录还读不到（刚启动、还没有转录）：第一次通知照样发", async () => {
	await dispatchThenRevise();
	const state = newState({ transcript: null });
	const report = await patrol(state);
	expect(state.sent).toHaveLength(1);
	expect(report.changes[0]?.notification).toMatchObject({ sendAttempts: 1 });
});

it("几个巡检同时跑：同一次改口只有一条通知，同一次发送只算一次", async () => {
	await dispatchThenRevise();
	const state = newState();
	await Promise.all([patrol(state), patrol(state), patrol(state)]);
	// 各自都可能调了发送，但用的是同一个幂等键，看板只会投一次。
	expect(new Set(state.sent.map((entry) => entry.idempotencyKey)).size).toBe(1);
	const report = await patrol(state);
	expect(report.changes).toHaveLength(1);
	expect(report.changes[0]?.notification).toMatchObject({ sendAttempts: 1 });
	expect(state.sent.every((entry) => entry.text === state.sent[0]?.text)).toBe(true);
});

it("通知写进了接续的那份转录、落盘时间比通知创建略早一点：都算读到", async () => {
	await dispatchThenRevise();
	const state = newState();
	await patrol(state);
	const message = state.sent[0]?.text ?? "";
	// 对话已经搬到另一份转录里，通知进的是接续的那份。
	state.continuedTranscript = toJsonl([
		userRecord("eeeeeeee-0000-4000-8000-0000000000aa", "2026-11-21T00:00:30.000Z", message),
	]);
	// 文件系统的修改时间只精确到秒，可能显得比通知的创建时间早。
	state.transcriptModifiedAtMs = clock.getTime() - 900;
	const report = await patrol(state);
	expect(report.changes[0]?.notification).toMatchObject({ state: "read_in_recipient_session" });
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

it("发送说不准受理了没有：当场查看板的投递记录，查得到就不算失败，免得换个键重发一遍", async () => {
	await dispatchThenRevise();
	// 消息其实已经进了看板的队列，只是发送命令没拿到回话。
	const uncertain: HostMessageDeliveryReport = { outcome: "unknown", detail: "看板没有回话" };
	const state = newState({ sendResult: uncertain, deliveryReport: ACCEPTED });
	const first = await patrol(state);
	expect(first.changes[0]?.notification).toMatchObject({ state: "sent_awaiting_readback", sendAttempts: 1 });
	// 之后几轮都只等，不重发。
	for (let round = 0; round < 3; round += 1) {
		clock = new Date(clock.getTime() + 60_000);
		state.transcriptModifiedAtMs = clock.getTime();
		await patrol(state);
	}
	expect(state.sent).toHaveLength(1);
});

it("发送说不准、看板里也确实没有这次发送的记录：当场记成没送到", async () => {
	await dispatchThenRevise();
	const state = newState({ sendResult: { outcome: "unknown", detail: "看板没有回话" }, deliveryReport: null });
	const first = await patrol(state);
	expect(first.changes[0]?.notification).toMatchObject({ state: "not_delivered", sendAttempts: 1 });
	expect(first.openPendingItems).toHaveLength(1);
});

it("主会话一直不在、只有侧会话有动静：不算「对方现在在了」，不重发", async () => {
	await dispatchThenRevise();
	const failed: HostMessageDeliveryReport = {
		outcome: "definitely_failed",
		detail: "delivery_failed（no_active_terminal_session）",
	};
	const state = newState({ deliveryReport: failed, sideSessionTranscriptModifiedAtMs: clock.getTime() });
	for (let round = 0; round < 4; round += 1) {
		clock = new Date(clock.getTime() + 60_000);
		state.sideSessionTranscriptModifiedAtMs = clock.getTime();
		await patrol(state);
	}
	expect(state.sent).toHaveLength(1);
	// 看板记着主会话的进程在了（刚重新启动、还没写过转录）：这时重发。
	state.mainSessionStartedAt = clock.getTime();
	clock = new Date(clock.getTime() + 60_000);
	await patrol(state);
	expect(state.sent).toHaveLength(2);
});

it("看板说送达了、对方的转录在却读不出内容：写未知，不说成「读不到这条通知」", async () => {
	await dispatchThenRevise();
	const state = newState();
	await patrol(state);
	state.deliveryReport = { outcome: "reported_delivered", detail: "delivered" };
	state.transcriptContentUnreadable = true;
	state.transcriptModifiedAtMs = clock.getTime() + 1_000;
	clock = new Date(clock.getTime() + 60_000);
	const report = await patrol(state);
	expect(report.changes[0]?.notification).toMatchObject({ state: "unknown" });
	expect(state.sent).toHaveLength(1);
});

it.each(["depended_decision_state_unknown", "check_timeout"])(
	"依据核验未完成 %s 的待处理条目在最近一天不再发生后自动关闭",
	async (blockReason) => {
		await dispatchThenRevise();
		const state = newState();
		await appendRecordLines(recordsPaths.gateVerdicts(directory), [
			{
				v: 1,
				recordType: "gate_verdict",
				at: clock.toISOString(),
				taskId: "t0001",
				commandKind: "commit",
				mode: "block",
				outcome: "blocked",
				blockReason,
				pendingReferences: [],
				elapsedMs: 3,
				error: "依据登记的记录里有读不懂的行",
			},
		]);
		const reported = await patrol(state);
		expect(reported.openPendingItems.map((item) => item.mergeKey)).toContain("gate-unknown-state-blocks");
		clock = new Date(clock.getTime() + 50 * 60 * 60_000);
		const later = await patrol(state);
		expect(later.openPendingItems.map((item) => item.mergeKey)).not.toContain("gate-unknown-state-blocks");
	},
);

it("主会话转录缺失时，侧会话可读不能证明没到。明确失败后，主会话重启就能重发一次", async () => {
	await dispatchThenRevise();
	const state = newState({
		transcript: null,
		sideSessionTranscriptModifiedAtMs: clock.getTime(),
		mainSessionStartedAt: clock.getTime() - 1,
	});
	await patrol(state);
	state.deliveryReport = { outcome: "reported_delivered", detail: "delivered" };
	expect((await patrol(state)).changes[0]?.notification?.state).toBe("unknown");
	state.deliveryReport = { outcome: "definitely_failed", detail: "failed" };
	expect((await patrol(state)).changes[0]?.notification?.state).toBe("not_delivered");
	expect(state.sent).toHaveLength(1);
	clock = new Date(clock.getTime() + 60_000);
	state.mainSessionStartedAt = clock.getTime() - 1;
	await patrol(state);
	await patrol(state);
	expect(state.sent).toHaveLength(2);
});

it("主会话一直在线但发送被拒，同一次启动不会消耗重发机会", async () => {
	await dispatchThenRevise();
	const state = newState({
		mainSessionStartedAt: clock.getTime() - 1,
		sendResult: { outcome: "definitely_failed", detail: "发送失败" },
		deliveryReport: null,
	});
	for (let round = 0; round < 4; round += 1) await patrol(state);
	expect(state.sent).toHaveLength(1);
});
