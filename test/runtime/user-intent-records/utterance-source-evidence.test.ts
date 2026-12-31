import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	answerCurrentDecision,
	findUndistilledUtterances,
	loadDecisionLedger,
	proposeDecision,
} from "../../../src/user-intent-records/decision-ledger";
import type {
	HostDeliveryRecord,
	HostSession,
	UserIntentHostAccess,
} from "../../../src/user-intent-records/host-access";
import {
	createKanbanHostAccess,
	parseUserInputsWithSessionContextCore,
} from "../../../src/user-intent-records/kanban-host-access";
import { createRecordsStorage, type RecordsStorage } from "../../../src/user-intent-records/records-storage";
import { collectUtterances, readUtteranceCoverage } from "../../../src/user-intent-records/utterance-collector";
import {
	findUtteranceByReference,
	loadUtteranceIndex,
	searchUtterances,
	verifyQuoteAgainstUtterance,
} from "../../../src/user-intent-records/utterance-index";

const id = "11111111-2222-4333-8444-555555555555";
const at = "2026-01-10T11:00:00.000Z";
let directory: string;
let storage: RecordsStorage;
let path: string;
let host: UserIntentHostAccess;
let deliveries: HostDeliveryRecord[];
function program(text: string): HostDeliveryRecord {
	return { kanbanSessionId: "main", messageType: "programmatic_injection", sourceLabel: null, text, registeredAt: at };
}
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "utterance-source-"));
	path = join(
		directory,
		".gemini",
		"antigravity-cli",
		"brain",
		id,
		".system_generated",
		"logs",
		"transcript_full.jsonl",
	);
	await mkdir(dirname(path), { recursive: true });
	let tick = Date.parse(at);
	storage = createRecordsStorage(join(directory, "index"), () => new Date(++tick));
	deliveries = [program("自动发送的内容")];
	host = {
		...createKanbanHostAccess({
			describeNativeAcceptance: () => null,
			queryTaskCreatorCategory: async () => null,
			sendProgramMessage: async () => {
				throw new Error("不发送消息");
			},
		}),
		deviceLabel: async () => "fixture",
		listWorkspaces: async () => [{ workspaceId: "workspace", repoPath: directory }],
		listTaskCards: async () => [],
		listDeliveries: async () => ({ deliveries, unreadableReason: null }),
	};
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});
function session(agent: string): HostSession {
	return {
		agent,
		workspaceId: "workspace",
		kanbanSessionId: "main",
		task: null,
		nativeSessionId: id,
		transcriptPath: path,
	};
}
function lines(records: unknown[]) {
	return `${records.map((row) => JSON.stringify(row)).join("\n")}\n`;
}
async function collect(agent: string, records: unknown[]) {
	host.listSessions = async () => [session(agent)];
	await writeFile(path, lines(records));
	return collectUtterances({ storage, host, timeBudgetMs: null });
}
function explicit(text: string, step = 0) {
	return {
		type: "USER_INPUT",
		step_index: step,
		source: "USER_EXPLICIT",
		status: "DONE",
		created_at: at,
		content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
	};
}
it("Antigravity 用共享解析的正文，验来源、状态、投递登记，步号复用时保留两条", async () => {
	const report = await collect("antigravity", [
		explicit("保留原来的颜色"),
		{ ...explicit("系统注入", 1), source: "SYSTEM_SDK" },
		{ ...explicit("来源丢失", 2), source: undefined },
		{ ...explicit("未完成", 3), status: "RUNNING" },
		explicit("自动发送的内容", 4),
		explicit("改用绿色"),
	]);
	expect(report.notRead).toEqual([]);
	const { utterances } = await loadUtteranceIndex(storage);
	expect(utterances.map((u) => u.text)).toEqual(["保留原来的颜色", "改用绿色"]);
	expect(new Set(utterances.map((u) => u.utteranceId)).size).toBe(2);
	expect(
		(await readUtteranceCoverage(storage)).sessions[`antigravity:${id}`]?.excludedCounts.origin_unknown,
	).toBeGreaterThan(0);
	expect(
		await host.readTranscript({ ...session("antigravity"), nativeSessionId: "00000000-2222-4333-8444-555555555555" }),
	).toMatchObject({ status: "unreadable" });
});
it("Antigravity 的问题与已答步骤对应才认选择", async () => {
	const ask = {
		type: "PLANNER_RESPONSE",
		step_index: 1,
		source: "MODEL",
		status: "DONE",
		created_at: at,
		tool_calls: [
			{ name: "ask_question", args: { questions: [{ question: "默认颜色？", options: ["蓝色", "绿色"] }] } },
		],
	};
	const answer = {
		type: "GENERIC",
		step_index: 2,
		source: "MODEL",
		status: "DONE",
		created_at: at,
		content: "A1: 绿色",
	};
	expect(await collect("antigravity", [ask, answer])).toMatchObject({ utterancesAdded: 1 });
	expect((await loadUtteranceIndex(storage)).utterances).toMatchObject([{ kind: "option_answer", text: "绿色" }]);
	const parsed = parseUserInputsWithSessionContextCore(
		"antigravity",
		lines([ask, { ...answer, step_index: 4 }]),
		path,
	);
	expect(parsed?.inputs[0]).toMatchObject({ sourceUnknown: true });
});
const approval = "Implement the plan.";
function approvalRecords() {
	return [
		{ type: "session_meta", payload: { id } },
		{ type: "turn_context", payload: { collaboration_mode: { mode: "plan" } } },
		{ type: "event_msg", timestamp: at, payload: { type: "user_message", message: "自动发送的内容" } },
		{ type: "event_msg", payload: { type: "task_complete" } },
		{
			type: "event_msg",
			payload: { type: "thread_settings_applied", thread_settings: { collaboration_mode: { mode: "default" } } },
		},
		{ type: "event_msg", payload: { type: "task_started" } },
		{ type: "turn_context", payload: { collaboration_mode: { mode: "default" } } },
		{
			type: "response_item",
			timestamp: at,
			payload: {
				type: "message",
				role: "user",
				id: "msg_choice",
				content: [{ type: "input_text", text: approval }],
			},
		},
	];
}
it("执行计划只证明按钮选择，不能当手打整句直接确认决定", async () => {
	path = join(directory, `rollout-${id}.jsonl`);
	expect(await collect("codex", approvalRecords())).toMatchObject({ utterancesAdded: 1 });
	const { utterances } = await loadUtteranceIndex(storage);
	expect(utterances).toMatchObject([{ kind: "option_answer", selection: "plan_approval", messageId: "msg_choice" }]);
	expect(verifyQuoteAgainstUtterance(utterances[0] ?? null, approval)).toMatchObject({
		verified: true,
		grade: "plan_approval",
	});
	const ref = await proposeDecision(storage, utterances, {
		content: approval,
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: utterances[0]?.utteranceId ?? "", quoteText: approval }],
		recordedBy: null,
	});
	expect(answerCurrentDecision(await loadDecisionLedger(storage, utterances), ref.decisionId)?.current.status).toBe(
		"未核对",
	);
});
it("只有固定字样或对上程序投递都不能证明本人同意", async () => {
	path = join(directory, `rollout-${id}.jsonl`);
	const records = approvalRecords();
	expect(await collect("codex", [records[0], records.at(-1)])).toMatchObject({ utterancesAdded: 0 });
	deliveries.push(program(approval));
	expect(await collect("codex", records)).toMatchObject({ utterancesAdded: 0 });
});
function draft(n: number) {
	return {
		uuid: `draft-${n}`,
		type: "user",
		sessionId: id,
		isSidechain: false,
		promptSource: "typed",
		promptId: `p-${n}`,
		origin: { kind: "human" },
		parentUuid: "parent",
		turnPosition: { promptIndex: 2, turnIndex: 1 },
		timestamp: `2026-01-10T11:00:0${n}.000Z`,
		message: { role: "user", content: `测试稿件${n}` },
	};
}
it("同位置连续撤回重发，保留旧号和逐稿关系，默认只展示末稿", async () => {
	await collect("claude", [draft(1)]);
	expect(await collect("claude", [draft(1), draft(2), draft(3)])).toMatchObject({
		utterancesAdded: 2,
		utterancesReclassified: 1,
		utterancesRetracted: 0,
	});
	const { utterances } = await loadUtteranceIndex(storage);
	expect(searchUtterances(utterances, {})).toMatchObject([{ messageId: "draft-3" }]);
	expect(searchUtterances(utterances, { includeSuperseded: true })).toHaveLength(3);
	expect(findUtteranceByReference(utterances, "draft-1")?.supersededBy).toBe(`claude:${id}#draft-2`);
	expect(findUtteranceByReference(utterances, "draft-2")?.supersededBy).toBe(`claude:${id}#draft-3`);
	expect((await findUndistilledUtterances(storage, utterances, 5)).total).toBe(1);
});
it("回退到其他位置、已完成一轮、程序投递都不能替换旧稿", async () => {
	deliveries.push(program("测试稿件4"));
	await collect("claude", [
		draft(1),
		{ type: "system", subtype: "turn_duration" },
		draft(2),
		{ ...draft(3), parentUuid: "other" },
		draft(4),
	]);
	expect(searchUtterances((await loadUtteranceIndex(storage)).utterances, {})).toHaveLength(3);
});

it("Antigravity 写入中的末行不影响完整输入，显式系统注入不计来源未知", async () => {
	host.listSessions = async () => [session("antigravity")];
	await writeFile(path, `${lines([explicit("输入完成"), { ...explicit("自动注入", 1), source: "SYSTEM_SDK" }])}{`);
	expect(await collectUtterances({ host, storage, timeBudgetMs: null })).toMatchObject({
		utterancesAdded: 1,
		utterancesRetracted: 0,
		notRead: [{ agent: "antigravity" }],
	});
	await collect("antigravity", [explicit("输入完成"), { ...explicit("自动注入", 1), source: "SYSTEM_SDK" }]);
	expect(
		(await readUtteranceCoverage(storage)).sessions[`antigravity:${id}`]?.excludedCounts.origin_unknown,
	).toBeUndefined();
});
it("Antigravity 手动读取软链时使用核验过的规范路径", async () => {
	await writeFile(path, lines([explicit("手动收录")]));
	const alias = join(directory, "alias");
	await symlink(path, alias);
	const result = await host.readTranscript({ ...session("antigravity"), nativeSessionId: "", transcriptPath: alias });
	expect(result.status).toBe("read");
	if (result.status === "read") expect(result.sourcePath).toBe(await realpath(path));
});
it("Codex 双写以及系统注入不会把一次按钮选择判为两次用户输入", async () => {
	const records = approvalRecords();
	const jsonl = lines([
		...records.slice(0, -1),
		{
			type: "response_item",
			timestamp: at,
			payload: {
				type: "message",
				role: "user",
				content: [{ type: "input_text", text: "<environment_context>fixture</environment_context>" }],
			},
		},
		records.at(-1),
		{ type: "event_msg", timestamp: at, payload: { type: "user_message", message: approval } },
	]);
	const parsed = parseUserInputsWithSessionContextCore("codex", jsonl, path);
	expect(parsed?.inputs.filter((item) => item.kind === "prompt" && item.text === approval)).toMatchObject([
		{ messageId: "msg_choice", planApproval: true },
	]);
});
it("首个输入位置有完整重发证据，重发稿含粘贴块也能追溯", async () => {
	const old = { ...draft(1), parentUuid: null };
	const fresh = {
		...draft(2),
		parentUuid: null,
		message: { role: "user", content: '重发\n\n<pasted_content id="a123">\n附注\n</pasted_content id="a123">\n' },
	};
	await collect("claude", [old, fresh]);
	const { utterances } = await loadUtteranceIndex(storage);
	expect(findUtteranceByReference(utterances, "draft-1")?.supersededBy).toBe(`claude:${id}#draft-2`);
});
it("按钮不能借用上一条输入之前的切换记录，只有模型设置变化时继续查", () => {
	const records = approvalRecords();
	function verdict(extra: unknown) {
		const jsonl = lines([...records.slice(0, -3), extra, ...records.slice(-3)]);
		return parseUserInputsWithSessionContextCore("codex", jsonl, path)?.inputs.at(-1);
	}
	expect(
		verdict({ type: "event_msg", timestamp: at, payload: { type: "user_message", message: "独立输入" } }),
	).toMatchObject({ planApproval: false });
	expect(
		verdict({
			type: "event_msg",
			payload: { type: "thread_settings_applied", thread_settings: { model: "fixture" } },
		}),
	).toMatchObject({ planApproval: true });
});
it("核验旧稿中的粘贴块同时保留粘贴等级和替换关系", async () => {
	const old = {
		...draft(1),
		message: { role: "user", content: '先看\n\n<pasted_content id="a123">\n附注\n</pasted_content id="a123">\n' },
	};
	await collect("claude", [old, draft(2)]);
	const { utterances } = await loadUtteranceIndex(storage);
	const source = utterances[0];
	if (!source) throw new Error("缺少旧稿");
	const ref = await proposeDecision(storage, utterances, {
		content: "附注",
		strength: "stated_on_its_own",
		quotes: [{ source: "utterance_index", utteranceId: source.utteranceId, quoteText: "附注" }],
		recordedBy: null,
	});
	expect(
		answerCurrentDecision(await loadDecisionLedger(storage, utterances), ref.decisionId)?.current.quotes[0],
	).toMatchObject({ grade: "pasted_or_composed", supersededBy: `claude:${id}#draft-2` });
});

it.each(["完整开场", "只登记题面", "无启动登记", "旧复核无登记"])(
	"计划模式按同代题面和建卡人核对，只允许引用题面（%s）",
	async (registration) => {
		const initialPrompt = "每次同步先显示变更清单，选中的项目才允许同步到共享目录。";
		const guidance = "# Kanban Task Workspace\n\n任意版本的工作区说明。\n\n# Task\n";
		const suffix =
			registration === "旧复核无登记"
				? "\n\n## 启动前复核修订\n来源：开启复核 11111111-2222-4333-8444-555555555555，采集时间 2026-01-01T00:00:00.000Z。\n授权发布。"
				: "";
		const full = guidance + initialPrompt + suffix;
		const task = { taskId: "main", taskCreatedAt: Date.parse(at) };
		host.listTaskCards = async () => [
			{
				...task,
				workspaceId: "workspace",
				initialPrompt,
				columnId: "in_progress",
				isShelved: false,
				executionOnOtherDevice: false,
				mainSessionId: "main",
			},
		];
		host.listSessions = async () => [{ ...session("antigravity"), task }];
		let checked = 0;
		host.queryTaskCreatorCategory = async () => {
			checked++;
			return "human_user";
		};
		deliveries = [program("其他登记")];
		if (registration !== "无启动登记" && !suffix)
			deliveries.push({
				...program(registration === "完整开场" ? full : initialPrompt),
				messageType: "session_startup",
			});
		// 另一会话只有相同题面的登记，不能据此把这次独立启动当成旧副本。
		deliveries.push({ ...program(initialPrompt), kanbanSessionId: "other", messageType: "session_startup" });
		await writeFile(
			path,
			lines([explicit(`/plan ${full}`), explicit("【所属执行后台事件：测试结果】\n结果：完成。", 1)]),
		);
		const request = { storage, host, timeBudgetMs: null };
		expect(await collectUtterances(request)).toMatchObject({ utterancesAdded: 1, notRead: [] });
		expect(checked).toBe(1);
		const { utterances } = await loadUtteranceIndex(storage);
		expect(utterances).toMatchObject([
			{
				channel: "kanban_task_creation",
				kind: "typed",
				spans: [
					{ kind: "program_delivered", start: 0, end: `/plan ${guidance}`.length },
					...(suffix
						? [
								{
									kind: "program_delivered",
									start: `/plan ${guidance}${initialPrompt}`.length,
									end: `/plan ${full}`.length,
								},
							]
						: []),
				],
			},
		]);
		const row = utterances[0] ?? null;
		expect(verifyQuoteAgainstUtterance(row, initialPrompt)).toMatchObject({
			verified: true,
			grade: "typed",
			isWholeUtterance: true,
		});
		expect(verifyQuoteAgainstUtterance(row, "工作区说明")).toMatchObject({
			verified: false,
			failure: "quote_overlaps_program_delivered_content",
		});
		expect(searchUtterances(utterances, { keywords: ["工作区说明"] })).toEqual([]);
		expect(searchUtterances(utterances, { keywords: ["授权发布"] })).toEqual([]);
		expect(searchUtterances(utterances, { keywords: ["同步"] })).toHaveLength(1);
		expect(await collectUtterances(request)).toMatchObject({
			utterancesAdded: 0,
			utterancesReclassified: 0,
			utterancesRetracted: 0,
		});
	},
);
