import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type {
	HostDeliveryRecord,
	HostSession,
	HostTaskCard,
	TaskCreatorCategoryAnswer,
	UserIntentHostAccess,
} from "../../../src/user-intent-records/host-access";
import {
	normalizeDeliveryBodyLikeParsedUtterance,
	parseUserInputsWithSessionContextCore,
} from "../../../src/user-intent-records/kanban-host-access";
import {
	createRecordsStorage,
	type RecordsStorage,
	recordsPaths,
	writeJsonFileAtomic,
} from "../../../src/user-intent-records/records-storage";
import { collectUtterances, readUtteranceCoverage } from "../../../src/user-intent-records/utterance-collector";
import { loadUtteranceIndex, verifyQuoteAgainstUtterance } from "../../../src/user-intent-records/utterance-index";

let directory = "";
let storage: RecordsStorage;
let clock = new Date("2026-11-21T00:00:00.000Z");
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "user-intent-collector-"));
	clock = new Date("2026-11-21T00:00:00.000Z");
	storage = createRecordsStorage(directory, () => {
		clock = new Date(clock.getTime() + 1000);
		return clock;
	});
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

it("读索引不创建目录，也不改变已有目录的权限", async () => {
	const path = recordsPaths.utteranceDirectory(directory);
	expect((await loadUtteranceIndex(storage)).utterances).toEqual([]);
	await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
	await mkdir(path, { mode: 0o500 });
	const before = await stat(path);
	expect((await loadUtteranceIndex(storage)).utterances).toEqual([]);
	expect((await stat(path)).mode).toBe(before.mode);
});

const WORKSPACE = { workspaceId: "ws", repoPath: "/fixture/repo" };
const CARD: HostTaskCard = {
	workspaceId: "ws",
	taskId: "t0001",
	taskCreatedAt: 1_700_000_000_000,
	columnId: "in_progress",
	isShelved: false,
	executionOnOtherDevice: false,
	mainSessionId: "t0001",
};
const MAIN_SESSION_ID = "11111111-1111-4111-8111-111111111111";

function pasted(id: string, body: string): string {
	return `\n\n<pasted_content id="${id}">\n${body}\n</pasted_content id="${id}">\n`;
}
function userRecord(uuid: string, sessionId: string, timestamp: string, content: string) {
	return {
		type: "user",
		uuid,
		sessionId,
		isSidechain: false,
		promptSource: "typed",
		origin: { kind: "human" },
		timestamp,
		message: { role: "user", content },
	};
}
function queuedCommand(uuid: string, sessionId: string, timestamp: string, prompt: string) {
	return {
		type: "attachment",
		uuid,
		isSidechain: false,
		sessionId,
		timestamp,
		attachment: {
			type: "queued_command",
			prompt,
			source_uuid: `src-${uuid}`,
			commandMode: "prompt",
			origin: { kind: "human" },
			humanTurn: true,
		},
	};
}
function assistantRecord(uuid: string, timestamp: string) {
	return {
		type: "assistant",
		uuid,
		timestamp,
		message: { id: `msg_${uuid}`, content: [{ type: "text", text: "好的。" }] },
	};
}
function toJsonl(records: unknown[]): string {
	return `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
}

const STARTUP_PROMPT = "把导出功能做出来，先写方案。";
const PAGE_MESSAGE = "第一行：导出一律用流式。\n第二行：单个文件不超过两百兆。";
const PROGRAM_QUEUED_MESSAGE = "来自编排任务：请汇报当前进度，并列出阻塞项。";
const REVIEW_COMMENTS = "src/export.ts:12 | const limit = 100;\n> 这里改成可配置";

const MAIN_TRANSCRIPT = toJsonl([
	userRecord(
		"aaaaaaaa-0000-4000-8000-000000000001",
		MAIN_SESSION_ID,
		"2026-11-20T10:00:00.000Z",
		pasted("a001", STARTUP_PROMPT),
	),
	assistantRecord("a-1", "2026-11-20T10:00:05.000Z"),
	userRecord("aaaaaaaa-0000-4000-8000-000000000002", MAIN_SESSION_ID, "2026-11-20T10:01:00.000Z", "表名改用复数。"),
	assistantRecord("a-2", "2026-11-20T10:01:05.000Z"),
	queuedCommand(
		"aaaaaaaa-0000-4000-8000-000000000003",
		MAIN_SESSION_ID,
		"2026-11-20T10:01:10.000Z",
		"顺便把日志级别调低。",
	),
	queuedCommand(
		"aaaaaaaa-0000-4000-8000-000000000004",
		MAIN_SESSION_ID,
		"2026-11-20T10:01:20.000Z",
		PROGRAM_QUEUED_MESSAGE,
	),
	assistantRecord("a-3", "2026-11-20T10:01:30.000Z"),
	userRecord(
		"aaaaaaaa-0000-4000-8000-000000000005",
		MAIN_SESSION_ID,
		"2026-11-20T10:02:00.000Z",
		pasted("a002", PAGE_MESSAGE),
	),
	assistantRecord("a-4", "2026-11-20T10:02:05.000Z"),
	userRecord(
		"aaaaaaaa-0000-4000-8000-000000000006",
		MAIN_SESSION_ID,
		"2026-11-20T10:03:00.000Z",
		pasted("a003", REVIEW_COMMENTS),
	),
	assistantRecord("a-5", "2026-11-20T10:03:05.000Z"),
	userRecord(
		"aaaaaaaa-0000-4000-8000-000000000007",
		MAIN_SESSION_ID,
		"2026-11-20T10:04:00.000Z",
		`照下面这段做：${pasted("a004", "别人写的说明：分页大小取五十。")}`,
	),
]);

function deliveryRecord(overrides: Partial<HostDeliveryRecord> & { text: string }): HostDeliveryRecord {
	return {
		kanbanSessionId: "t0001",
		messageType: "human_message",
		sourceLabel: null,
		registeredAt: "2026-11-20T10:00:00.000Z",
		...overrides,
	};
}
const MAIN_DELIVERIES: HostDeliveryRecord[] = [
	deliveryRecord({ messageType: "session_startup", text: STARTUP_PROMPT, registeredAt: "2026-11-20T09:59:58.000Z" }),
	deliveryRecord({
		messageType: "programmatic_injection",
		text: PROGRAM_QUEUED_MESSAGE,
		registeredAt: "2026-11-20T10:01:19.000Z",
	}),
	deliveryRecord({ text: PAGE_MESSAGE, registeredAt: "2026-11-20T10:01:59.000Z" }),
	deliveryRecord({ text: REVIEW_COMMENTS, sourceLabel: "评审意见", registeredAt: "2026-11-20T10:02:59.000Z" }),
];

interface FakeHostState {
	initialPrompt?: string;
	fromIndependentTaskDraft?: boolean;
	sessions: HostSession[];
	transcripts: Map<string, { text: string; modifiedAtMs: number } | { unreadable: string }>;
	deliveries: HostDeliveryRecord[];
	deliveriesUnreadableReason: string | null;
	creator: TaskCreatorCategoryAnswer | null;
	parserVersion: string;
	transcriptReads: string[];
	continuations: Map<string, { nativeSessionId: string; transcriptPath: string }>;
}

function mainSession(overrides: Partial<HostSession> = {}): HostSession {
	return {
		workspaceId: "ws",
		kanbanSessionId: "t0001",
		task: { taskId: "t0001", taskCreatedAt: CARD.taskCreatedAt },
		agent: "claude",
		nativeSessionId: MAIN_SESSION_ID,
		transcriptPath: "/fixture/main.jsonl",
		...overrides,
	};
}

function fakeHost(state: FakeHostState): UserIntentHostAccess {
	return {
		deviceLabel: async () => "device-a",
		listWorkspaces: async () => [WORKSPACE],
		listTaskCards: async () => [
			{ ...CARD, initialPrompt: state.initialPrompt, fromIndependentTaskDraft: state.fromIndependentTaskDraft },
		],
		listSessions: async () => state.sessions,
		liveSessionStartedAt: async () => null,
		statTranscript: async (session) => {
			const transcript = state.transcripts.get(session.transcriptPath ?? "");
			return transcript && "text" in transcript
				? { sizeBytes: transcript.text.length, modifiedAtMs: transcript.modifiedAtMs }
				: null;
		},
		readTranscript: async (session) => {
			state.transcriptReads.push(session.transcriptPath ?? "");
			const transcript = state.transcripts.get(session.transcriptPath ?? "");
			if (!transcript) return { status: "unreadable", reason: "转录文件不在了" };
			if ("unreadable" in transcript) return { status: "unreadable", reason: transcript.unreadable };
			return {
				status: "read",
				jsonlText: transcript.text,
				sizeBytes: transcript.text.length,
				modifiedAtMs: transcript.modifiedAtMs,
			};
		},
		followContinuation: async (session) => state.continuations.get(session.transcriptPath ?? "") ?? null,
		parsingVersions: () => ({ parserVersion: state.parserVersion, redactionPolicyVersion: "test" }),
		supportsAgent: (agent) => agent === "claude" || agent === "codex",
		parseTranscript: parseUserInputsWithSessionContextCore,
		normalizeDeliveryBody: normalizeDeliveryBodyLikeParsedUtterance,
		listDeliveries: async (_workspaceId, kanbanSessionIds) => ({
			deliveries: state.deliveries.filter((delivery) => kanbanSessionIds.includes(delivery.kanbanSessionId)),
			unreadableReason: state.deliveriesUnreadableReason,
		}),
		queryTaskCreatorCategory: async () => state.creator,
		rejectTextCarryingQuotaInformation: () => null,
		sendProgramMessage: async () => {
			throw new Error("收录不发消息");
		},
		findAssistantTextBeforeUserMessage: () => null,
		readProgramMessageDelivery: async () => null,
	};
}

function newState(overrides: Partial<FakeHostState> = {}): FakeHostState {
	return {
		sessions: [mainSession()],
		transcripts: new Map([["/fixture/main.jsonl", { text: MAIN_TRANSCRIPT, modifiedAtMs: 1000 }]]),
		deliveries: MAIN_DELIVERIES,
		deliveriesUnreadableReason: null,
		creator: "human_user",
		parserVersion: "p1",
		transcriptReads: [],
		continuations: new Map(),
		...overrides,
	};
}

async function collect(state: FakeHostState, timeBudgetMs: number | null = null, elapsedMs?: () => number) {
	return await collectUtterances({ storage, host: fakeHost(state), timeBudgetMs, elapsedMs });
}
async function utterancesByText() {
	const index = await loadUtteranceIndex(storage);
	return new Map(index.utterances.map((utterance) => [utterance.text, utterance]));
}

it("一个会话里：键入的、回合中途发的、任务页发的多行消息都收；程序写的排队消息不收", async () => {
	const report = await collect(newState());
	expect(report).toMatchObject({ caughtUp: true, sessionsLookedAt: 1, utterancesAdded: 6, notRead: [] });
	const byText = await utterancesByText();
	expect([...byText.keys()].sort()).toEqual(
		[
			STARTUP_PROMPT,
			"表名改用复数。",
			"顺便把日志级别调低。",
			PAGE_MESSAGE,
			REVIEW_COMMENTS,
			"照下面这段做：别人写的说明：分页大小取五十。",
		].sort(),
	);
	// 程序代投的排队消息落下的是同一种记录，对着投递登记才分得开。
	expect(byText.has(PROGRAM_QUEUED_MESSAGE)).toBe(false);
	expect((await readUtteranceCoverage(storage)).sessions[`claude:${MAIN_SESSION_ID}`]).toMatchObject({
		status: "collected",
		utteranceCount: 6,
		excludedCounts: { matched_program_delivery: 1 },
	});

	// 任务页输入栏发的多行消息：看板用粘贴送进终端，但登记是人写的消息，按亲手输入算，整条可以当引文。
	const pageMessage = byText.get(PAGE_MESSAGE);
	expect(pageMessage).toMatchObject({ channel: "kanban_page_message", spans: [], device: "device-a" });
	expect(verifyQuoteAgainstUtterance(pageMessage ?? null, PAGE_MESSAGE)).toMatchObject({
		verified: true,
		grade: "typed",
		isWholeUtterance: true,
	});
	expect(verifyQuoteAgainstUtterance(pageMessage ?? null, "第一行：导出一律用流式")).toMatchObject({
		verified: true,
		isWholeUtterance: false,
	});
	expect(verifyQuoteAgainstUtterance(pageMessage ?? null, "第一行：导出一律用分页。")).toMatchObject({
		verified: false,
	});

	expect(byText.get("顺便把日志级别调低。")).toMatchObject({ channel: "terminal_mid_turn", spans: [] });
	expect(byText.get(STARTUP_PROMPT)).toMatchObject({ channel: "kanban_task_creation", spans: [] });
	// 评审意见是看板把代码行和评论拼成的：能引用，但不是键入档。
	expect(byText.get(REVIEW_COMMENTS)).toMatchObject({ channel: "kanban_review_comments" });
	expect(verifyQuoteAgainstUtterance(byText.get(REVIEW_COMMENTS) ?? null, "const limit = 100;")).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
	});
	// 终端里贴进来的一段：收，引文能核验，档次是粘贴。
	const withPaste = byText.get("照下面这段做：别人写的说明：分页大小取五十。");
	expect(verifyQuoteAgainstUtterance(withPaste ?? null, "分页大小取五十")).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
	});
	expect(verifyQuoteAgainstUtterance(withPaste ?? null, "照下面这段做")).toMatchObject({
		verified: true,
		grade: "typed",
	});
});

it("转录没变的会话不重读；变了才重读，只补新的", async () => {
	const state = newState();
	await collect(state);
	const again = await collect(state);
	expect(again).toMatchObject({ sessionsLookedAt: 0, utterancesAdded: 0, utterancesRetracted: 0 });
	expect(state.transcriptReads).toEqual(["/fixture/main.jsonl"]);
	state.transcripts.set("/fixture/main.jsonl", {
		text:
			MAIN_TRANSCRIPT +
			toJsonl([
				assistantRecord("a-6", "2026-11-20T10:04:05.000Z"),
				userRecord(
					"aaaaaaaa-0000-4000-8000-000000000008",
					MAIN_SESSION_ID,
					"2026-11-20T10:05:00.000Z",
					"刚说的这句也要查得到。",
				),
			]),
		modifiedAtMs: 2000,
	});
	const afterAppend = await collect(state);
	expect(afterAppend).toMatchObject({ sessionsLookedAt: 1, utterancesAdded: 1, utterancesRetracted: 0 });
	expect((await utterancesByText()).has("刚说的这句也要查得到。")).toBe(true);
});

it("时间用完就停：新近变动的先看，没看到的记成没追平，下次接着看", async () => {
	const otherSessionId = "33333333-3333-4333-8333-333333333333";
	const state = newState({
		sessions: [
			mainSession(),
			mainSession({
				kanbanSessionId: "t0001-side",
				nativeSessionId: otherSessionId,
				transcriptPath: "/fixture/older.jsonl",
			}),
		],
	});
	state.transcripts.set("/fixture/older.jsonl", {
		text: toJsonl([
			userRecord(
				"bbbbbbbb-0000-4000-8000-000000000001",
				otherSessionId,
				"2026-11-19T08:00:00.000Z",
				"旧会话里的一句话。",
			),
		]),
		modifiedAtMs: 10,
	});
	let elapsed = 0;
	const first = await collect(state, 5, () => {
		elapsed += 10;
		return elapsed - 10;
	});
	expect(first).toMatchObject({ caughtUp: false, sessionsLookedAt: 1, sessionsNotCaughtUp: 1 });
	expect(state.transcriptReads).toEqual(["/fixture/main.jsonl"]);
	const coverage = await readUtteranceCoverage(storage);
	expect(coverage.sessions[`claude:${otherSessionId}`]).toMatchObject({ status: "not_caught_up" });
	expect(coverage.lastRun).toMatchObject({ caughtUp: false, sessionsNotCaughtUp: 1 });
	const second = await collect(state);
	expect(second).toMatchObject({ caughtUp: true, sessionsLookedAt: 1, utterancesAdded: 1 });
	expect((await readUtteranceCoverage(storage)).sessions[`claude:${otherSessionId}`]).toMatchObject({
		status: "collected",
	});
});

it("没读到的会话说得出是哪个、为什么：转录不在、不支持的 agent、投递登记读不出来", async () => {
	const state = newState({
		sessions: [
			mainSession({
				nativeSessionId: "44444444-4444-4444-8444-444444444444",
				transcriptPath: "/fixture/gone.jsonl",
			}),
			mainSession({
				agent: "kimi",
				nativeSessionId: "55555555-5555-4555-8555-555555555555",
				transcriptPath: "/fixture/kimi.jsonl",
			}),
			mainSession({ nativeSessionId: "66666666-6666-4666-8666-666666666666", transcriptPath: null }),
		],
	});
	const report = await collect(state);
	expect(report.notRead.map((entry) => entry.reason)).toEqual(["转录文件不在了", "转录文件不在了"]);
	const coverage = await readUtteranceCoverage(storage);
	expect(coverage.sessions["claude:44444444-4444-4444-8444-444444444444"]).toMatchObject({
		status: "unreadable",
		reason: "转录文件不在了",
		taskId: "t0001",
	});
	expect(coverage.sessions["kimi:55555555-5555-4555-8555-555555555555"]).toMatchObject({
		status: "unsupported_agent",
	});

	const broken = newState({ deliveriesUnreadableReason: "看板的投递登记文件在，但读不出来" });
	const brokenReport = await collect(broken);
	expect(brokenReport.notRead).toContainEqual(
		expect.objectContaining({ nativeSessionId: MAIN_SESSION_ID, reason: "看板的投递登记文件在，但读不出来" }),
	);
	expect((await loadUtteranceIndex(storage)).utterances).toEqual([]);
	// 登记读得出来之后，同一份转录会被重看。
	broken.deliveriesUnreadableReason = null;
	expect(await collect(broken)).toMatchObject({ utterancesAdded: 6 });
});

it("分叉出的会话带着父会话消息的副本：同一条只收一次", async () => {
	const forkSessionId = "77777777-7777-4777-8777-777777777777";
	const state = newState({
		sessions: [
			mainSession(),
			mainSession({
				kanbanSessionId: "t0001-fork",
				nativeSessionId: forkSessionId,
				transcriptPath: "/fixture/fork.jsonl",
			}),
		],
	});
	state.transcripts.set("/fixture/fork.jsonl", {
		text: toJsonl([
			userRecord(
				"aaaaaaaa-0000-4000-8000-000000000002",
				forkSessionId,
				"2026-11-20T10:01:00.000Z",
				"表名改用复数。",
			),
			assistantRecord("f-1", "2026-11-20T10:01:05.000Z"),
			userRecord(
				"cccccccc-0000-4000-8000-000000000001",
				forkSessionId,
				"2026-11-20T11:00:00.000Z",
				"分叉之后才说的话。",
			),
		]),
		modifiedAtMs: 500,
	});
	await collect(state);
	const index = await loadUtteranceIndex(storage);
	expect(index.utterances.filter((utterance) => utterance.text === "表名改用复数。")).toHaveLength(1);
	expect(index.utterances.filter((utterance) => utterance.text === "分叉之后才说的话。")).toHaveLength(1);
	expect((await readUtteranceCoverage(storage)).sessions[`claude:${forkSessionId}`]).toMatchObject({
		utteranceCount: 1,
		duplicateOfOtherSessionCount: 1,
	});
});

it("转录未变但投递补证时重算一次，协作内容不再作为真人原话", async () => {
	const state = newState();
	const host = fakeHost(state);
	let revision = "initial";
	host.deliveryRevision = async () => revision;
	const run = () => collectUtterances({ storage, host, timeBudgetMs: null });
	await run();
	expect(await run()).toMatchObject({ sessionsLookedAt: 0 });
	state.deliveries = [
		...MAIN_DELIVERIES,
		{
			...deliveryRecord({
				messageType: "human_message",
				text: "表名改用复数。",
				registeredAt: "2026-11-20T10:00:59.000Z",
			}),
			contextOnly: true,
		},
	];
	revision = "confirmed";
	expect(await run()).toMatchObject({ sessionsLookedAt: 1, utterancesRetracted: 1 });
	expect(await run()).toMatchObject({ sessionsLookedAt: 0, utterancesRetracted: 0 });
});

it("解析器版本变了就全部重看；重看后不再算亲手输入的追加撤销，正文不改", async () => {
	const state = newState();
	await collect(state);
	state.parserVersion = "p2";
	// 重看时投递登记里多出一条：原先当成键入的那句其实是程序发的。
	state.deliveries = [
		...MAIN_DELIVERIES,
		deliveryRecord({ messageType: "task_action", text: "表名改用复数。", registeredAt: "2026-11-20T10:00:59.000Z" }),
	];
	const report = await collect(state);
	expect(report).toMatchObject({ sessionsLookedAt: 1, utterancesAdded: 0, utterancesRetracted: 1 });
	const index = await loadUtteranceIndex(storage);
	expect(index.utterances.some((utterance) => utterance.text === "表名改用复数。")).toBe(false);
	expect(index.retractedUtteranceIds.size).toBe(1);
	// 规则改回来后重新收录，撤销不再生效。
	state.parserVersion = "p3";
	state.deliveries = MAIN_DELIVERIES;
	expect(await collect(state)).toMatchObject({ utterancesAdded: 1, utterancesRetracted: 0 });
	expect((await loadUtteranceIndex(storage)).utterances.some((utterance) => utterance.text === "表名改用复数。")).toBe(
		true,
	);
});

it("建卡的是 agent：建卡时的首条消息不算用户的话", async () => {
	const byAgent = newState({ creator: "agent" });
	await collect(byAgent);
	expect((await utterancesByText()).has(STARTUP_PROMPT)).toBe(false);
	expect((await readUtteranceCoverage(storage)).sessions[`claude:${MAIN_SESSION_ID}`]?.excludedCounts).toMatchObject({
		task_created_by_agent: 1,
	});
});

const COLOR_PROMPT = "样例输出\n\u001b[32m完成\u001b[0m";
const RECORDED_PROMPT = "样例输出\n[32m完成[0m";

function startupState(creator: TaskCreatorCategoryAnswer | null, withDelivery = true) {
	const text = toJsonl([
		userRecord("opening", MAIN_SESSION_ID, "2026-11-20T10:00:00.000Z", RECORDED_PROMPT),
		assistantRecord("a-1", "2026-11-20T10:00:05.000Z"),
		userRecord("follow-up", MAIN_SESSION_ID, "2026-11-20T10:01:00.000Z", "另外检查导入。"),
	]);
	return newState({
		creator,
		initialPrompt: withDelivery ? undefined : COLOR_PROMPT,
		deliveries: withDelivery
			? [deliveryRecord({ messageType: "session_startup", text: `/plan ${COLOR_PROMPT}` })]
			: [],
		transcripts: new Map([["/fixture/main.jsonl", { text, modifiedAtMs: 1000 }]]),
	});
}

it.each(["agent", "kanban_system_on_behalf", "undeterminable", "human_user"] as const)(
	"转录吞掉 ESC 后仍按建卡来源 %s 判断，后续用户消息照收",
	async (creator) => {
		await collect(startupState(creator));
		const byText = await utterancesByText();
		expect(byText.get("另外检查导入。")?.channel).toBe("terminal");
		if (creator === "human_user")
			expect(byText.get(RECORDED_PROMPT)).toMatchObject({ channel: "kanban_task_creation", spans: [] });
		else expect(byText.has(RECORDED_PROMPT)).toBe(false);
	},
);

it("缺少启动登记时按同代卡题面核对开场，不把迁入前的旧对话算作建卡", async () => {
	const state = startupState("kanban_system_on_behalf", false);
	await collect(state);
	expect([...(await utterancesByText()).keys()]).toEqual(["另外检查导入。"]);
	state.transcripts.set("/fixture/main.jsonl", {
		text: toJsonl([userRecord("before", MAIN_SESSION_ID, "2022-01-02T10:00:00.000Z", RECORDED_PROMPT)]),
		modifiedAtMs: 2000,
	});
	await collect(state);
	expect((await utterancesByText()).get(RECORDED_PROMPT)?.channel).toBe("terminal");
});

it("分叉有自己的开场登记，仍排除缺登记的主会话题面副本", async () => {
	const state = startupState("agent", false);
	state.sessions = [mainSession({ kanbanSessionId: "side" })];
	state.deliveries = [deliveryRecord({ kanbanSessionId: "side", messageType: "session_startup", text: "另一项工作" })];
	await collect(state);
	expect([...(await utterancesByText()).keys()]).toEqual(["另外检查导入。"]);
});

it("独立任务表单的人工提交不能证明模型生成的题面由用户键入", async () => {
	const state = { ...startupState(null), fromIndependentTaskDraft: true };
	await collect({ ...state, deliveries: [] });
	state.parserVersion = "p2";
	expect(await collect(state)).toMatchObject({ utterancesRetracted: 1 });
	expect([...(await utterancesByText()).keys()]).toEqual(["另外检查导入。"]);
	expect(await collect(state)).toMatchObject({ sessionsLookedAt: 0 });
});

it("卡已删除但会话留有原代次时，按旧身份核实来源并撤销误收", async () => {
	const state = startupState("agent");
	await collect({ ...state, deliveries: [] });
	state.parserVersion = "p2";
	const host = fakeHost(state);
	host.listTaskCards = async () => [];
	host.queryTaskCreatorCategory = async (identity) => {
		expect(identity).toEqual({
			workspaceId: CARD.workspaceId,
			taskId: CARD.taskId,
			taskCreatedAt: CARD.taskCreatedAt,
		});
		return "agent";
	};
	expect(await collectUtterances({ storage, host, timeBudgetMs: null })).toMatchObject({ utterancesRetracted: 1 });
	expect([...(await utterancesByText()).keys()]).toEqual(["另外检查导入。"]);
});

it.each([true, false])("有启动登记 %s，建卡人暂不可查时保留旧版当作终端输入的人工题面", async (withDelivery) => {
	const state = startupState(null, withDelivery);
	await collect({ ...state, initialPrompt: undefined, deliveries: [] });
	state.parserVersion = "p2";
	expect(await collect(state)).toMatchObject({ utterancesRetracted: 0 });
	expect((await utterancesByText()).get(RECORDED_PROMPT)?.channel).toBe("terminal");
	state.creator = "human_user";
	expect(await collect(state)).toMatchObject({ utterancesReclassified: 1, utterancesRetracted: 0 });
	expect((await utterancesByText()).get(RECORDED_PROMPT)?.channel).toBe("kanban_task_creation");
});

it.each([5, 10])("从分类版本 %i 升级时重看未变转录，误收的程序题面只撤销一次", async (version) => {
	const state = startupState("undeterminable");
	// 在独立目录造一份旧版的收录结果。之后仅改变规则版本，转录的大小和时间戳保持原样。
	await collect({ ...state, deliveries: [], initialPrompt: undefined });
	const old = (await utterancesByText()).get(RECORDED_PROMPT);
	expect(old?.channel).toBe("terminal");
	const coverage = await readUtteranceCoverage(storage);
	for (const session of Object.values(coverage.sessions)) session.classifierVersion = version;
	await writeJsonFileAtomic(recordsPaths.utteranceCoverage(directory), coverage);
	expect(await collect(state)).toMatchObject({ sessionsLookedAt: 1, utterancesRetracted: 1, utterancesAdded: 0 });
	const index = await loadUtteranceIndex(storage);
	expect([...index.retractedUtteranceIds]).toEqual([old?.utteranceId]);
	expect(index.utterances.map((entry) => entry.text)).toEqual(["另外检查导入。"]);
	expect(await collect(state)).toMatchObject({ sessionsLookedAt: 0, utterancesRetracted: 0 });
});

it("查不到建卡人时不下结论：首条消息这次不收，也不撤销以前收的，查到之后补上", async () => {
	const state = newState({ creator: null });
	await collect(state);
	expect((await utterancesByText()).has(STARTUP_PROMPT)).toBe(false);
	expect((await readUtteranceCoverage(storage)).sessions[`claude:${MAIN_SESSION_ID}`]).toMatchObject({
		status: "collected",
		needsRecheck: true,
		reason: "建卡的是谁查不到，建卡时的首条消息这次没收",
	});
	state.creator = "human_user";
	expect(await collect(state)).toMatchObject({ sessionsLookedAt: 1, utterancesAdded: 1 });
	expect((await utterancesByText()).has(STARTUP_PROMPT)).toBe(true);
	// 之后又查不到（例如看板没在运行）时，查到过的结论还在，不会把已收的撤掉。
	state.creator = null;
	state.parserVersion = "p2";
	expect(await collect(state)).toMatchObject({ utterancesRetracted: 0 });
	expect((await utterancesByText()).has(STARTUP_PROMPT)).toBe(true);
});

it("对话被搬到另一份转录里接着进行时，接续的那份也收", async () => {
	const continuedSessionId = "88888888-8888-4888-8888-888888888888";
	const state = newState();
	state.continuations.set("/fixture/main.jsonl", {
		nativeSessionId: continuedSessionId,
		transcriptPath: "/fixture/continued.jsonl",
	});
	state.transcripts.set("/fixture/continued.jsonl", {
		text: toJsonl([
			userRecord(
				"dddddddd-0000-4000-8000-000000000001",
				continuedSessionId,
				"2026-11-20T12:00:00.000Z",
				"搬走之后说的话。",
			),
		]),
		modifiedAtMs: 3000,
	});
	const report = await collect(state);
	expect(report).toMatchObject({ sessionsLookedAt: 2, utterancesAdded: 7 });
	expect((await utterancesByText()).get("搬走之后说的话。")?.kanbanTask).toMatchObject({ taskId: "t0001" });
});

it("来源会话早就收过、之后才出现分叉会话：副本里的程序消息照样对着来源会话的登记排除", async () => {
	const forkSessionId = "77777777-7777-4777-8777-777777777777";
	const state = newState();
	// 第一轮只有主会话。
	await collect(state);
	expect((await utterancesByText()).has(PROGRAM_QUEUED_MESSAGE)).toBe(false);
	// 之后才分叉出一个侧会话：带着主会话的历史副本（含那条程序消息），主会话的转录没有再变。
	state.sessions = [
		mainSession(),
		mainSession({
			kanbanSessionId: "t0001-fork",
			nativeSessionId: forkSessionId,
			transcriptPath: "/fixture/fork.jsonl",
		}),
	];
	state.deliveries = [
		...MAIN_DELIVERIES,
		deliveryRecord({
			kanbanSessionId: "t0001-fork",
			messageType: "session_startup",
			text: "分叉之后的开场。",
			registeredAt: "2026-11-20T10:30:00.000Z",
		}),
	];
	state.transcripts.set("/fixture/fork.jsonl", {
		text: toJsonl([
			userRecord(
				"aaaaaaaa-0000-4000-8000-000000000002",
				forkSessionId,
				"2026-11-20T10:01:00.000Z",
				"表名改用复数。",
			),
			assistantRecord("f-1", "2026-11-20T10:01:05.000Z"),
			queuedCommand(
				"aaaaaaaa-0000-4000-8000-000000000004",
				forkSessionId,
				"2026-11-20T10:01:20.000Z",
				PROGRAM_QUEUED_MESSAGE,
			),
			assistantRecord("f-2", "2026-11-20T10:01:30.000Z"),
			userRecord(
				"cccccccc-0000-4000-8000-000000000001",
				forkSessionId,
				"2026-11-20T11:00:00.000Z",
				"分叉之后才说的话。",
			),
		]),
		modifiedAtMs: 500,
	});
	state.transcriptReads = [];
	await collect(state);
	// 主会话没变，不重读；但它名下的登记拿来对了。
	expect(state.transcriptReads).toEqual(["/fixture/fork.jsonl"]);
	const byText = await utterancesByText();
	expect(byText.has(PROGRAM_QUEUED_MESSAGE)).toBe(false);
	expect(byText.has("分叉之后才说的话。")).toBe(true);
	expect((await readUtteranceCoverage(storage)).sessions[`claude:${forkSessionId}`]?.excludedCounts).toMatchObject({
		carried_over_from_other_session: 1,
	});
});

it("对话搬走之后，新消息只写进接续的那份：原来那份没变，接续的那份照样接着收", async () => {
	const continuedSessionId = "88888888-8888-4888-8888-888888888888";
	const state = newState();
	state.continuations.set("/fixture/main.jsonl", {
		nativeSessionId: continuedSessionId,
		transcriptPath: "/fixture/continued.jsonl",
	});
	const firstMessage = userRecord(
		"dddddddd-0000-4000-8000-000000000001",
		continuedSessionId,
		"2026-11-20T12:00:00.000Z",
		"搬走之后说的话。",
	);
	state.transcripts.set("/fixture/continued.jsonl", { text: toJsonl([firstMessage]), modifiedAtMs: 3000 });
	await collect(state);
	// 看板登记的还是原来那个会话；之后的消息只进接续的那份。
	state.transcripts.set("/fixture/continued.jsonl", {
		text: toJsonl([
			firstMessage,
			assistantRecord("c-1", "2026-11-20T12:00:05.000Z"),
			userRecord(
				"dddddddd-0000-4000-8000-000000000002",
				continuedSessionId,
				"2026-11-20T12:10:00.000Z",
				"搬走之后又说的一句。",
			),
		]),
		modifiedAtMs: 4000,
	});
	state.transcriptReads = [];
	const report = await collect(state);
	expect(state.transcriptReads).toEqual(["/fixture/continued.jsonl"]);
	expect(report).toMatchObject({ utterancesAdded: 1 });
	expect((await utterancesByText()).has("搬走之后又说的一句。")).toBe(true);
	// 都没变时，两份都不重读。
	state.transcriptReads = [];
	await collect(state);
	expect(state.transcriptReads).toEqual([]);
});
