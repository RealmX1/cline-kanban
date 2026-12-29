import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { safeLookupCatalog, safeLookupReply, trialStorage } from "../../../src/chief-of-staff/board-port";
import { type LookupRecords, querySource } from "../../../src/chief-of-staff/lookup";
import { runtimeBoardDataSchema, runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import * as workspace from "../../../src/state/workspace-state";
import { proposeDecision, reviseDecision, withdrawDecision } from "../../../src/user-intent-records/decision-ledger";
import { createRecordsStorage, recordsPaths } from "../../../src/user-intent-records/records-storage";
import {
	appendUtterances,
	loadUtteranceIndex,
	retractUtterance,
	sha256Hex,
	type UtteranceRecord,
} from "../../../src/user-intent-records/utterance-index";

let root: string;
const local = "studio";
const checks = { catalog: safeLookupCatalog, reply: safeLookupReply };
const task = { instanceId: local, workspaceId: "sample", taskId: "proofread", taskCreatedAt: 1 };
// 只选编号，不提供可核对的引文。测试取证与回退，不依赖模型的措辞或关键词。
const selectRecords =
	(...ids: string[]) =>
	async () =>
		JSON.stringify({ answer: "引文不完整「未核对的节选」", ids, quotes: [] });
const cardAnswer = async () => JSON.stringify({ answer: "已核对试用卡。", ids: ["C1"], quotes: [] });
const request = (text: string, ...terms: string[]) => ({ instanceId: local, inputId: randomUUID(), text, terms });
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "lookup-"));
	vi.stubEnv("HOME", root);
	vi.stubEnv("USERPROFILE", root);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(root, "ledger"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});
async function fixture() {
	const storage = createRecordsStorage(join(root, "intent"), () => new Date("2026-07-01T00:00:00Z"));
	const { board, lookup } = await trialStorage(root, local, storage.rootDirectory, false);
	const record = async (text: string, day: number, inputId: string = randomUUID()) => {
		await board.record({
			text,
			inputId,
			recordedAt: new Date(2025, 9, day, 21, 15).getTime(),
			inputStatus: "received",
			composed: false,
			browserSessionId: "person",
		});
		const utterances = (await loadUtteranceIndex(storage)).utterances;
		const u = utterances.at(-1);
		if (!u) throw Error("缺少测试原话");
		return u;
	};
	return { storage, lookup, record };
}
function basis(u: UtteranceRecord) {
	return {
		content: u.text,
		strength: "stated_on_its_own" as const,
		recordedBy: null,
		quotes: [{ source: "utterance_index" as const, utteranceId: u.utteranceId, quoteText: u.text }],
	};
}
it("先取代再撤回仍能按版本取回三个时间点，引用原话日期，不把登记日期当原话日期", async () => {
	const { storage, lookup, record } = await fixture();
	const old = await record("周报按地区汇总。", 2);
	const next = await record("周报按条线汇总。", 6);
	const cancel = await record("撤回周报汇总要求。", 8);
	const all = [old, next, cancel];
	const { decisionId } = await proposeDecision(storage, all, basis(old));
	await reviseDecision(storage, all, { ...basis(next), decisionId, reason: "user_changed_decision" });
	await withdrawDecision(storage, all, {
		decisionId,
		utteranceId: cancel.utteranceId,
		quoteText: cancel.text,
		recordedBy: null,
	});
	for (const ask of [request("我原先怎么说的？", "地区", "季度"), request("查「地区」"), request(`${decisionId}@1`)]) {
		const answer = await lookup({ ...ask, pick: selectRecords(decisionId + "@1", decisionId + "@2") });
		expect(answer).toContain(`${decisionId}@1（已被 ${decisionId}@2 取代）`);
		expect(answer).toContain("整条决定已撤回");
		for (const [day, u] of [
			[2, old],
			[6, next],
			[8, cancel],
		] as const)
			expect(answer).toContain(`2025-10-0${day} 21:15:00 「${u.text}」`);
		expect(answer.split("\n\n本次查询（")[0]).not.toContain("目前有效");
		expect(answer).not.toContain("2026-07-01T00:00:00Z");
	}
	await retractUtterance(storage, cancel.utteranceId, "作废引文");
	const withdrawn = await lookup({ ...request(decisionId), pick: selectRecords(decisionId + "@2") });
	expect(withdrawn).toContain("撤回原话无法核实");
	expect(withdrawn).not.toContain(cancel.text);
});
it("本次提问不算历史证据，同文的更早原话仍保留，查询不补写索引", async () => {
	const { storage, lookup, record } = await fixture();
	const ask = { ...request("我说过不印封底吗？", "封底"), pick: selectRecords("W1") };
	await record(ask.text, 6, ask.inputId);
	const empty = await lookup(ask);
	expect(empty).toContain("没查到");
	expect(empty).not.toContain("其他机器");
	expect(empty).toContain("驾驶舱记录尚未补齐");
	expect(empty).not.toContain(ask.text);
	await record(ask.text, 1);
	const file = recordsPaths.browserSubmissions(storage.rootDirectory);
	const before = await readFile(file, "utf8");
	const actual = await lookup(ask);
	expect(actual).toContain("2025-10-01");
	expect(actual).not.toContain("2025-10-06");
	expect(await readFile(file, "utf8")).toBe(before);
});
it("隐藏引文不能从决定内容、撤销记录或原话索引透出，坏行时不报旧版有效", async () => {
	const { storage, record, lookup } = await fixture();
	const u = await record("不公开的样书批注", 4);
	const data = basis(u);
	const { decisionId } = await proposeDecision(storage, [u], {
		...data,
		quotes: [{ ...data.quotes[0], hidden: true }],
	});
	const answer = await lookup(request(decisionId, "样书"));
	expect(answer).not.toContain(u.text);
	expect(answer).toContain("原话 1 条、决定版本 1 条");
	await appendFile(recordsPaths.decisionChanges(storage.rootDirectory), "\n{bad");
	const missing = await lookup(request(decisionId));
	expect(missing).toContain("未读全");
	expect(missing).not.toContain(decisionId);
});
it("选项、程序投递片段、未标记时间的原话分别处理", async () => {
	const { storage, record, lookup } = await fixture();
	const base = await record("蓝色", 2);
	const text = "自动片段保留铜版纸";
	const row = {
		...base,
		agent: "example",
		messageId: "prior",
		utteranceId: "example:a#prior",
		text,
		textSha256: sha256Hex(text),
		utteredAt: null,
	};
	await appendUtterances(storage, [
		{ ...row, spans: [{ kind: "program_delivered", start: 0, end: 4 }] },
		{
			...row,
			messageId: "choice",
			utteranceId: "example:a#choice",
			text: "印刷优先",
			textSha256: sha256Hex("印刷优先"),
			question: {
				text: "纸张",
				options: ["印刷优先", "rate limit exceeded"],
				selected: ["印刷优先"],
				note: null,
				header: null,
			},
		},
	]);
	const answer = await lookup({
		...request("看纸张原话", "优先", "自动片段", "铜版纸"),
		pick: selectRecords("W1", "W2", "W3"),
	});
	expect(answer).toContain("时间未知\n「保留铜版纸」");
	expect(answer).not.toMatch(/自动片段|印刷优先|rate limit/);
});
it("只读缺源仍说明查询范围，无目录写入，不能读远端项目", async () => {
	const { lookup } = await trialStorage(root, local, join(root, "missing"), true);
	const read = vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly");
	expect(await lookup({ ...request("本卡进度如何"), task: { ...task, workspaceId: "other~sample" } })).toContain(
		"快照不可读",
	);
	expect(read).not.toHaveBeenCalled();
	expect(await readdir(root)).toEqual([]);
});
it("查询必须明确实例。不把其他实例的同名项目同号卡回落到本机", async () => {
	const { lookup, record } = await fixture();
	await record("只看蓝色封面。", 4);
	const read = vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly");
	const input = { ...request("这张卡是蓝色吗？", "蓝色"), task };
	for (const invalid of [
		{ ...input, instanceId: "" },
		{ ...input, task: { ...task, instanceId: "foreign" } },
		{ ...input, instanceId: "foreign", task: { ...task, instanceId: "foreign" } },
	]) {
		const answer = await lookup(invalid);
		expect(answer).toContain("未查询");
		expect(answer).not.toContain("只看蓝色封面");
	}
	expect(read).not.toHaveBeenCalled();
});
it("按实例选择只读来源，同名项目的异机结果与重建卡不能冒充原卡", async () => {
	const input = { ...request("这张卡怎么样了？"), task, pick: cardAnswer };
	const card = { ...task, title: "样书校对", column: "待办", selected: true, updated: 3 };
	const records: LookupRecords = {
		instanceId: local,
		scope: "样例记录",
		words: [],
		decisions: [],
		cards: [card],
		gaps: new Set(),
	};
	const here = vi.fn(async () => records),
		other = vi.fn(async () => records);
	const sources = new Map([
		[local, here],
		["foreign", other],
	]);
	expect(await querySource(sources, input, checks)).toContain("样书校对");
	expect(other).not.toHaveBeenCalled();
	for (const bad of [
		{ ...card, instanceId: "foreign" },
		{ ...card, workspaceId: "other" },
		{ ...card, taskCreatedAt: 2 },
		{ ...card, selected: false, taskCreatedAt: 2 },
		{ ...card, selected: false },
	]) {
		here.mockResolvedValueOnce({ ...records, cards: [bad] });
		expect(await querySource(sources, input, checks)).toContain("不符");
	}
	here.mockResolvedValueOnce({ ...records, cards: [card, card] });
	expect(await querySource(sources, input, checks)).toContain("不符");
	here.mockResolvedValueOnce({ ...records, scope: " " });
	expect(await querySource(sources, input, checks)).not.toContain("样书校对");
	expect(await querySource(sources, { ...input, pick: selectRecords("D-abcd@1") }, checks)).toBe("没查到。");
	expect(records.gaps.size).toBe(0);
	expect(await querySource(sources, input, checks)).not.toContain("指定编号");
	expect(
		await querySource(sources, { ...input, instanceId: "foreign", task: { ...task, instanceId: "foreign" } }, checks),
	).toContain("不符");
	expect(other).toHaveBeenCalledOnce();
});
it("只读适配器按显式归属和自身覆盖说明回答，不把别的来源的缺口说成本机缺口", async () => {
	const source = vi.fn(
		async (): Promise<LookupRecords> => ({
			instanceId: "example",
			scope: "已查合成会话索引。",
			words: [],
			decisions: [],
			cards: [],
			gaps: new Set(["部分合成会话未完成收录。"]),
		}),
	);
	for (const id of [local, "", " ", " example"]) {
		await expect(trialStorage(root, local, join(root, "missing"), true, new Map([[id, source]]))).rejects.toThrow(
			"查询来源",
		);
	}
	const { lookup } = await trialStorage(root, local, join(root, "missing"), true, new Map([["example", source]]));
	const text = await lookup({ ...request("历史"), instanceId: "example" });
	expect(source).toHaveBeenCalledOnce();
	expect(text).toContain("合成会话索引");
	expect(text).toContain("部分合成会话未完成收录");
	expect(text).not.toContain("本机原话");
});
it("受限结果组合和绝对路径禁止展示，重新打开仍复查", async () => {
	for (const denied of [
		"usage limit",
		"quota_exceeded",
		"重置券\n过期",
		"周限\n12%",
		"/private/example/sample",
		"C:\\work\\src",
	])
		expect(safeLookupReply(denied)).toBe(false);
	await writeFile(
		join(root, "conversation.json"),
		JSON.stringify({
			v: 3,
			cursor: 1,
			messages: [
				{
					lookup: true,
					inputId: randomUUID(),
					text: "查询",
					recordedAt: 1,
					composed: false,
					browserSessionId: "person",
					inputStatus: "completed",
					reply: "usage limit",
				},
			],
		}),
	);
	const { state } = await trialStorage(root, local, join(root, "intent"), true);
	expect(state.messages[0]?.reply).toContain("暂不可展示");
});
function cardSnapshot(createdAt: number) {
	const card = {
		id: task.taskId,
		title: "样书校对",
		prompt: "请确认标题",
		agentId: "codex",
		worktreeMode: "inplace",
		startInPlanMode: false,
		baseRef: "main",
		createdAt,
		updatedAt: 10,
	};
	const closure = {
		closureRequestId: randomUUID(),
		taskIdentity: { workspaceId: task.workspaceId, taskId: "receipt", taskIncarnationCreatedAtEpochMs: createdAt },
		details: { outcome: "delivery_accepted" },
		recordedAtEpochMs: 10,
		actor: {},
		eventKind: "closed",
		previousClosureRequestId: null,
		isCurrentlyClosed: true,
		archiveManifest: {
			archiveDirectory: "/private/sample",
			headCommit: null,
			persistentHeadReference: null,
			verifiedAtEpochMs: null,
			availability: "no_task_worktree",
			preservedFileCount: 0,
			selectedArtifactRelativePaths: [],
		},
	};
	const board = runtimeBoardDataSchema.parse({
		columns: [
			{
				id: "in_progress",
				title: "进行中",
				cards: [card, { ...card, id: "limit", title: "配额", prompt: "快用完了" }],
			},
			{
				id: "trash",
				title: "结案",
				cards: [
					{ ...card, id: "receipt", title: "样书印刷", taskClosureSummary: closure },
					{ ...card, id: "another", title: "样书加印", taskClosureSummary: closure },
				],
			},
		],
	});
	const summary = runtimeTaskSessionSummarySchema.parse({
		taskId: task.taskId,
		agentId: "codex",
		turnOwner: "agent",
		liveness: "live",
		userTurnKind: null,
		workspacePath: root,
		pid: null,
		startedAt: 2,
		updatedAt: 10,
		lastOutputAt: null,
		reviewReason: null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		runtimeSessionIncarnationId: randomUUID(),
	});
	return { kind: "projection" as const, commitId: null, board, sessions: { [task.taskId]: summary } };
}
it("区分本卡最近核验、当前列、同代结案和不同卡记录。不能把进展、回合完成或移列说成已交付", async () => {
	const { lookup } = await fixture();
	const view = vi
		.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly")
		.mockResolvedValue(cardSnapshot(1));
	const ask = {
		...request("本卡和其他样书卡做完了吗？", "样书", "配额"),
		pick: selectRecords("C1", "C2", "C3", "C4"),
		task,
		progress: {
			received: true,
			candidate: "已核验，可交付",
			reports: ["进度正文", "执行卡已登记进展，全局 Agent 已收到"],
		},
	};
	const answer = await lookup(ask);
	expect(answer).toContain("试用卡《样书校对》 · 进行中");
	expect(answer).toContain("执行卡已登记进展，全局 Agent 已收到");
	expect(answer).toContain("已核验，可交付");
	expect(answer).toContain("交付结果 · 未知");
	expect(answer.match(/交付已接受/gu)).toHaveLength(1);
	expect(answer).not.toMatch(/进度正文|请确认标题|private|配额|快用完/);
	view.mockResolvedValue(cardSnapshot(12));
	const newer = await lookup(ask);
	expect(newer).toContain("未能核实原试用卡");
	expect(newer).not.toContain("已核验，可交付");
});
it("问这张卡时按委托的引用读回早先的有效原话，必须是原卡同代", async () => {
	const { storage, record, lookup } = await fixture();
	const u = await record("这次校对只看标题。", 4);
	const old = await proposeDecision(storage, [u], basis(u));
	const view = vi
		.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly")
		.mockResolvedValue(cardSnapshot(1));
	const ask = {
		...request("这张卡的校对范围怎么定的？", "校对范围"),
		task,
		reference: `${old.decisionId}@1`,
		pick: cardAnswer,
	};
	expect(await lookup(ask)).toContain("2025-10-04 21:15:00 「这次校对只看标题。」");
	view.mockResolvedValue(cardSnapshot(20));
	expect(await lookup(ask)).not.toContain("这次校对只看标题。");
});
it("中文斜杠、网页地址和斜杠命令可查询。绝对路径、文件地址及网址中的受限内容仍拒绝", async () => {
	const { storage, lookup, record } = await fixture();
	const text = "展开/收起都保留 /plan 和 /review，参考 https://example.org/ui/panel。";
	expect(safeLookupReply(text)).toBe(true);
	for (const address of [
		"路径/tmp/example/note",
		"/private/fixture",
		"file:///tmp/data",
		"/plan/log",
		"https://example.org/a，/tmp/test",
		"https://example.org/quota_exceeded",
	])
		expect(safeLookupReply(address)).toBe(false);
	const u = await record(text, 2);
	const decision = await proposeDecision(storage, [u], basis(u));
	const snapshot = cardSnapshot(1);
	const card = snapshot.board.columns[0]?.cards[0];
	if (!card) throw Error("缺少样例卡");
	card.title = "桌面/手机共用开/关";
	vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly").mockResolvedValue(snapshot);
	const answer = await lookup({
		...request("这张卡展开/收起和 /plan 是怎么定的？", "展开/收起"),
		task,
		reference: `${decision.decisionId}@1`,
		pick: cardAnswer,
	});
	expect(answer).toContain(card.title);
	expect(answer).toContain(text);
	expect(answer).toContain("2025-10-02");
});
it("未选择编号时，无论问题是否提到具体文字，都不按关键词或最近时间拼答案", async () => {
	const { record, lookup, storage } = await fixture();
	const item = await record("保留扉页。", 2);
	await proposeDecision(storage, [item], basis(item));
	for (let i = 3; i <= 9; i++) await record(`尾注的页码为第${i}页。`, i);
	for (const text of ["之前说过什么？", "我以前定过哪些规则？", "我之前说过保留扉页吗？", "我提过封面配色吗？"]) {
		expect(await lookup({ ...request(text, "扉页"), pick: selectRecords() })).toBe("没查到。");
	}
});
it("长原话全文检查后才取有日期的命中原文节选，不让不在节选里的受限材料漏过", async () => {
	const { storage, lookup, record } = await fixture();
	const u = await record(`${"样式说明。".repeat(160)}插页只保留黑白图。${"参考标准。".repeat(180)}`, 1);
	const { decisionId } = await proposeDecision(storage, [u], basis(u));
	const mixed = `必须隐藏本段插页。${"示意内容。".repeat(200)}rate limit exceeded`;
	await appendUtterances(storage, [
		{
			...u,
			agent: "example",
			utteranceId: "example:archive#record",
			messageId: "record",
			text: mixed,
			textSha256: sha256Hex(mixed),
		},
	]);
	const result = await lookup({
		...request("之前怎么定的？", "插页"),
		pick: async () => cite(decisionId + "@1", "插页只保留黑白图。", "当时你说「插页只保留黑白图。」"),
	});
	expect(result).toContain("决定及其依据");
	expect(result).toContain("2025-10-01 21:15:00 （原文节选）");
	expect(result).toContain("插页只保留黑白图");
	expect(result).not.toContain("必须隐藏本段");
	expect(result.length).toBeLessThan(2400);
});
it("另一段含本地路径时，已核实且安全的决定引文仍有原始日期，路径不出现在结果", async () => {
	const { lookup, storage, record } = await fixture();
	const text = "图例用蓝色。";
	const u = await record(`${text}临时底稿在 /private/fixture/blue。`, 3);
	const data = basis(u);
	const { decisionId } = await proposeDecision(storage, [u], {
		...data,
		content: text,
		quotes: [{ ...data.quotes[0], quoteText: text }],
	});
	const answer = await lookup({ ...request(decisionId, "图例"), pick: selectRecords(decisionId + "@1") });
	expect(answer).toContain("2025-10-03 21:15:00 「图例用蓝色。」");
	expect(answer).not.toContain("/private");
});
it("首条不符必须明确，只能按有效编号提供试用卡状态", async () => {
	const { lookup } = await fixture();
	vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly").mockResolvedValue(cardSnapshot(1));
	const warning = "首条消息与确认的要求不符，已暂停向执行卡发消息。请核对原会话。";
	const options = {
		task,
		reference: "D-test@1",
		pick: cardAnswer,
		progress: { reports: [warning, "进度正文"], candidate: "交付结果未知" },
	};
	for (const ask of [
		request("APP 进度如何？", "app"),
		request("目前进展怎么样了？", "规范化检索词"),
		request("这张卡什么情况？"),
	]) {
		const result = await lookup({ ...ask, ...options });
		expect(result).toContain("试用卡《样书校对》");
		expect(result).toContain(warning);
		expect(result).not.toMatch(/指定编号|进度正文|首轮接收情况未知/);
	}
	expect(await lookup({ ...request("查 D-test@1"), ...options, pick: selectRecords("D-test@1") })).toBe("没查到。");
});
it("网址邻接标点和查询参数中的绝对路径仍拦截，成对标点中的普通斜杠不受影响", () => {
	for (const answer of ["「展开」/「收起」", "（桌面）/手机", "(A)/B", "https://example.org/a?q=read&mode=list"])
		expect(safeLookupReply(answer)).toBe(true);
	for (const separator of [",", ";", ")", "]", '"', "'", "?file=", "&p=", "#"])
		expect(safeLookupReply(`https://example.org/a${separator}/tmp/fixture`)).toBe(false);
	for (const answer of ["[doc](https://example.org/a)/folder/note", "https://example.org/a?p=%2Fprivate%2Fsample"])
		expect(safeLookupReply(answer)).toBe(false);
});
it("节选外存在拆开的受限文字时，原话和整条决定都不能借安全片段展示", async () => {
	const { storage, record, lookup } = await fixture();
	const clean = await record("普通纸张。", 1);
	const text = `蓝色外封。${"示例".repeat(420)}额 度 不 多 了`;
	const hidden = {
		...clean,
		agent: "example",
		utteranceId: "example:lookup#old",
		messageId: "old",
		text,
		textSha256: sha256Hex(text),
	};
	await appendUtterances(storage, [hidden]);
	const { decisionId } = await proposeDecision(storage, [clean], {
		...basis(clean),
		content: `蓝色外封。${"说明".repeat(420)}周 余 10%`,
	});
	const answer = await lookup({
		...request(`查 ${decisionId}`, "蓝色外封"),
		pick: selectRecords("W1", decisionId + "@1"),
	});
	expect(answer).toContain("原话 1 条、决定版本 1 条");
	expect(answer).not.toContain("蓝色外封");
});

const rejectedReply = JSON.stringify({ answer: "无效的编号", ids: ["W99999"], quotes: [] });
const cite = (id: string, text: string, answer: string, also: string[] = []) =>
	JSON.stringify({ answer, ids: [id, ...also], quotes: [{ id, text }] });
const firstScreen = (answer: string) => answer.split("\n\n本次查询（")[0] ?? "";

it("按意思选取与问题不同词的现行决定，查回短句、原始日期和同属卡片，不直接展示模型输出", async () => {
	const { storage, record, lookup } = await fixture();
	const u = await record("扉页留白。重印时保持原有行距。", 1);
	const d = await proposeDecision(storage, [u], basis(u));
	const reference = `${d.decisionId}@1`;
	const other = await record("封面改用橘红色。", 6);
	await proposeDecision(storage, [other], basis(other));
	vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly").mockResolvedValue(cardSnapshot(1));
	const ask = request("再版的排版约定做好了吗？", "再版", "排版");
	const pick = vi.fn(async (_catalog: string, _question: string) =>
		cite(
			reference,
			"重印时保持原有行距。",
			"正在进行中，交付结果未知，没有核查实际部署。你说过「重印时保持原有行距。」",
			["C1"],
		),
	);
	const result = await lookup({ ...ask, pick, task });
	const [catalog, question] = pick.mock.calls[0] ?? [];
	expect(JSON.parse(question ?? "{}").本次问题).toBe(ask.text);
	expect(pick).toHaveBeenCalledOnce();
	expect(catalog).toContain(reference);
	expect(catalog).toContain(other.text);
	expect(catalog).toContain("样书校对");
	expect(catalog).not.toMatch(/请确认标题|配额|快用完|private/);
	const summary = firstScreen(result);
	expect(summary).toContain("重印时保持原有行距");
	expect(summary).toContain("2025-10-01");
	expect(summary).toContain("出处");
	expect(summary).toContain(reference);
	expect(summary).toContain("进行中");
	expect(summary).toContain("交付结果未知");
	expect(summary).toContain("没有核查实际部署");
	expect(summary.length).toBeLessThan(280);
	expect(result).toContain("\n\n本次查询（");
	expect(result).not.toMatch(/橘红色|D-nope|臆造|未登记的编号/);
});

it("先过滤整条原话和未选项，目录放入安全全文，包括原本取样空隙。错误编号仍不能按关键词作答", async () => {
	const { storage, record, lookup } = await fixture();
	const ask = request("书末的补充图怎么放？");
	await record("当轮提问不属于旧事", 2, ask.inputId);
	const hidden = await record("试制版本留在档案室。", 3);
	const data = basis(hidden);
	const { decisionId } = await proposeDecision(storage, [hidden], {
		...data,
		quotes: [{ ...data.quotes[0], hidden: true }],
	});
	const start = "通知印厂。",
		middle = "每张纸均需校色。",
		end = "附录的地图放在折页。";
	const text = start + "甲。".repeat(150) + "试样编号七。" + "乙。".repeat(450) + middle + "丙。".repeat(600) + end;
	await record(text, 4);
	const bad = "目录里不能出现本条。" + "乙。".repeat(450) + "rate limit exceeded";
	await appendUtterances(storage, [
		{
			...hidden,
			agent: "sample",
			utteranceId: "sample:test#mixed",
			messageId: "mixed",
			text: bad,
			textSha256: sha256Hex(bad),
		},
		{
			...hidden,
			agent: "sample",
			utteranceId: "sample:test#answer",
			messageId: "answer",
			text: "答题样例",
			textSha256: sha256Hex("答题样例"),
			question: {
				header: null,
				text: "当时的选项",
				options: ["答题样例", "usage limit"],
				selected: ["答题样例"],
				note: null,
			},
		},
	]);
	const pick = vi.fn(async (_catalog: string) => cite("W1", end, `看书后的地图就知道。你说过「${end}」`));
	const result = await lookup({ ...ask, pick });
	const catalog = pick.mock.calls[0]?.[0] ?? "";
	for (const piece of [start, middle, end]) expect(catalog).toContain(piece);
	expect(catalog).not.toMatch(/当轮提问|试制版本|不能出现|答题样例|当时的选项|rate limit|usage limit/);
	expect(catalog).not.toContain(decisionId);
	expect(catalog).toContain(text);
	expect(firstScreen(result)).toContain(end);
	expect(result).not.toContain("仅提供节选");
	const missing = await lookup({
		...ask,
		pick: async () => cite("W999", end, `伪造的编号「${end}」`),
	});
	expect(missing).toBe("没查到。");
	expect(missing).not.toContain(end);
	const lexical = await lookup({ ...request("「试样编号」是什么？"), pick: async () => rejectedReply });
	expect(lexical).toBe("没查到。");
});

it("未通过核验时，登记的强度只作材料，不能自动生成本人拍板的结论", async () => {
	const { storage, record, lookup } = await fixture();
	for (const [strength, expected] of [
		["batch_approval", "整批放行"],
		["passing_mention", "顺带提及"],
		["agent_summary", "Agent 归纳"],
	] as const) {
		const u = await record(`印制样张批次 ${expected.length}。`, 3);
		const { decisionId } = await proposeDecision(storage, [u], { ...basis(u), strength });
		const pick = vi.fn(async (_body: string) => selectRecords(decisionId + "@1")());
		const result = await lookup({ ...request(decisionId), pick });
		expect(pick.mock.calls[0]?.[0]).toContain(expected);
		expect(firstScreen(result)).toContain("没能写出核对过的回答");
		expect(result).toContain(u.text);
		expect(result).not.toMatch(/你定下|目前有效/);
	}
	const offline = await lookup({
		...request("纸盒尺寸定了吗？"),
		pick: async () => {
			throw Error("临时故障");
		},
	});
	expect(firstScreen(offline)).toBe("这次没能完成查证。");
	expect(offline).toContain("未指定项目");
	expect(offline).not.toContain("临时故障");
});

it("原选项和回答一起查，未选提案与本人选择分开", async () => {
	const { storage, record, lookup } = await fixture();
	const base = await record("样张送审。", 2);
	const chosen = "磨砂表面",
		other = "丝绒表面",
		question = "书衣选哪种工艺？";
	await appendUtterances(storage, [
		{
			...base,
			agent: "sample",
			utteranceId: "sample:option#choice",
			messageId: "choice",
			kind: "option_answer",
			text: chosen,
			textSha256: sha256Hex(chosen),
			question: { header: null, text: question, options: [chosen, other], selected: [chosen], note: null },
		},
	]);
	const pick = vi.fn(async (_body: string) => selectRecords("W1", "W2")());
	const rejected = await lookup({ ...request("「丝绒表面」是我选的吗？"), pick });
	const row = pick.mock.calls[0]?.[0].split("\n").find((line) => line.includes(question));
	expect(row).toContain(`"未选项","${other}"`);
	expect(row).toContain(`"本人所选及附言","${chosen}"`);
	expect(rejected).toContain(question);
	expect(rejected).toContain(chosen);
	expect(rejected).not.toContain(other);
});
it("亲选决定引当时选项，不把前一条试探性的消息标成依据", async () => {
	const { storage, record, lookup } = await fixture();
	const original = await record("排版再想想。", 1);
	const choice = "页码放在外侧。";
	const answer: UtteranceRecord = {
		...original,
		agent: "sample",
		utteranceId: "sample:option#confirmed",
		messageId: "confirmed",
		kind: "option_answer",
		text: choice,
		textSha256: sha256Hex(choice),
		question: { header: null, text: "页码位置", options: [choice, "内侧"], selected: [choice], note: null },
	};
	await appendUtterances(storage, [answer]);
	const decision = await proposeDecision(storage, [original, answer], {
		...basis(answer),
		strength: "chosen_by_user",
		quotes: [...basis(original).quotes, ...basis(answer).quotes],
	});
	const summary = await lookup({ ...request(decision.decisionId), pick: selectRecords(decision.decisionId + "@1") });
	expect(summary).toContain(choice);
	expect(summary).not.toContain(original.text);
});
it("选错引文时只列所选编号的原文，历史查询不能重复当作回答", async () => {
	const { lookup, record, storage } = await fixture();
	const inputId = randomUUID();
	await record("彩页怎么印？", 2, inputId);
	const record1 = await record("使用蓝色墨水。", 3);
	const d = await proposeDecision(storage, [record1], basis(record1));
	await record("封底放书号。", 4);
	const pick = async () => cite(d.decisionId + "@1", "封底放书号。", "你说过「封底放书号。」");
	const answer = await lookup({ ...request("「封底」原来怎么放？"), pick });
	expect(answer).not.toContain("封底放书号");
	expect(answer).toContain("墨水");
	const again = await lookup({
		...request("彩页怎么印？", "彩页"),
		queryInputIds: [inputId],
		pick: selectRecords("W1", "W2", "W3"),
	});
	expect(again).toContain("封底放书号");
	expect(again).not.toContain("彩页怎么印");
});
it("同轮只引用已核实的决定，后续按原话仍能查回带提问的改动", async () => {
	const { storage, lookup, record } = await fixture();
	const inputId = randomUUID();
	const user = await record("改为只核对扉页。现在进展如何？", 3, inputId);
	const { decisionId } = await proposeDecision(storage, [user], basis(user));
	const reference = `${decisionId}@1`;
	const now = await lookup({
		...request("现在进展如何？", "扉页"),
		inputId,
		reference,
		pick: selectRecords(reference, "W1"),
	});
	expect(now).toContain(user.text);
	expect(now).not.toContain("原话无法核实");
	expect(now).not.toContain("已收录的原话");
	const later = await lookup({ ...request("「扉页」原话呢？"), queryInputIds: [inputId], pick: selectRecords("W1") });
	expect(later).toContain("已收录的原话");
	const app = await trialStorage(root, local, storage.rootDirectory, true);
	const source = (await app.board.opening([])).decisions[0]?.source;
	expect(source).toContain("2025-10-03 21:15:00");
	expect(source).toContain(user.text);
});
it("回退不自动带出试用卡、关联决定或标题命中的其他卡", async () => {
	const { storage, lookup, record } = await fixture();
	const u = await record("样书每页只印正面。", 1);
	const d = await proposeDecision(storage, [u], basis(u));
	vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly").mockResolvedValue(cardSnapshot(1));
	const options = { task, reference: `${d.decisionId}@1` };
	const progress = await lookup({
		...request("样书印刷现在做好了吗？", "样书"),
		...options,
		pick: selectRecords("C1", "C404"),
	});
	expect(progress).not.toContain(u.text);
	expect(progress).not.toContain("样书印刷");
	expect(progress).toContain("样书校对");
	expect(progress).toContain("看不出");
	expect(progress).toContain("卡片 1 张");
	const missing = await lookup({
		...request("这张卡以前提过墨粉颜色吗？", "墨粉"),
		...options,
		pick: selectRecords("C404"),
	});
	expect(missing).toBe("没查到。");
});
it("列为备选的方案可以解释，只有本人所选能当引文核实", async () => {
	const { lookup, record, storage } = await fixture();
	const base = await record("印刷工艺待选。", 2);
	const selected = "透明薄膜包装",
		other = "防水纸袋包装";
	await appendUtterances(storage, [
		{
			...base,
			agent: "sample",
			utteranceId: "sample:packaging#option",
			messageId: "packaging",
			kind: "option_answer",
			text: selected,
			textSha256: sha256Hex(selected),
			question: { header: null, text: "如何包装？", options: [selected, other], selected: [selected], note: null },
		},
	]);
	const pick = async (catalog: string, query: string) => {
		const rows = catalog.split("\n").map((line) => JSON.parse(line) as string[]);
		const id = rows.find((row) => row.includes(selected))?.[1];
		return cite(
			id ?? "",
			selected,
			query.includes("耐雨") ? `${other}你没选这一项。你选的是「${selected}」。` : `你选过「${selected}」。`,
		);
	};
	const summary = firstScreen(await lookup({ ...request("耐雨的包装最后选上了吗？", "包装"), pick }));
	expect(summary).toContain("没选这一项");
	expect(summary).toContain(other);
	expect(summary).toContain(selected);
	expect(firstScreen(await lookup({ ...request("「透明薄膜」选过吗？"), pick }))).not.toContain(other);
});
it("本人输入和粘贴分段核对，移除程序投递片段后也不能把两截引作一句", async () => {
	const { record, storage, lookup } = await fixture();
	const base = await record("待查的输入。", 1);
	const typed = "页尾需要标注。",
		paste = "内页重做。",
		system = "送达指令。";
	const text = typed + paste + system + "目录保留。";
	await appendUtterances(storage, [
		{
			...base,
			text,
			textSha256: sha256Hex(text),
			utteranceId: "sample:editor#source",
			agent: "sample",
			messageId: "source",
			utteredAt: new Date(2025, 9, 4).toISOString(),
			spans: [
				{ kind: "pasted_or_composed", start: typed.length, end: typed.length + paste.length },
				{
					kind: "program_delivered",
					start: typed.length + paste.length,
					end: typed.length + paste.length + system.length,
				},
			],
		},
	]);
	const ask = async (q: string) =>
		lookup({ ...request("印刷细节呢？"), pick: async () => cite("W2", q, `当时你说「${q}」后来没有别的记录。`) });
	expect(await ask(typed)).not.toContain("没能写出");
	expect(firstScreen(await ask(paste))).toContain(
		`你贴进来的一段里写着「${paste}」（出自粘贴进来的内容，不一定是本人写的）`,
	);
	expect(await ask(typed + paste + "目录保留。")).toContain("没能写出核对过的回答");
});

it("同一片段在粘贴句和键入否定句中各出现一次，两处证据不能拼成一次", async () => {
	const { storage, lookup, record } = await fixture();
	const base = await record("核对印刷。", 1);
	const quote = "增加一层覆膜。";
	const text = `${quote}\n我不同意${quote}`;
	await appendUtterances(storage, [
		{
			...base,
			text,
			textSha256: sha256Hex(text),
			utteranceId: "sample:editor#mixed",
			agent: "sample",
			messageId: "mixed",
			utteredAt: new Date(2025, 9, 5).toISOString(),
			spans: [{ kind: "pasted_or_composed", start: 0, end: quote.length }],
		},
	]);
	const pick = vi.fn(async () => cite("W2", quote, `你已同意「${quote}」请照办。`));
	const result = await lookup({ ...request("纸张需覆膜吗？"), pick });
	expect(pick).toHaveBeenCalledTimes(2);
	expect(result).toContain("没能写出核对过的回答");
	expect(result).not.toContain("你已同意");
});

it("先替换路径再取目录和材料，两侧的原话都能分别引用，原始索引不改写", async () => {
	const { lookup, record, storage } = await fixture();
	const text = `纸张先确认。底稿在 ${join("/Users", "sample", "private-name", "mock.pdf")}，封面用绿色。`;
	const u = await record(text, 1);
	const d = await proposeDecision(storage, [u], basis(u));
	const reference = `${d.decisionId}@1`;
	for (const id of ["W1", reference]) {
		const pick = vi.fn(async (_body: string) => cite(id, "用绿色", "当时的要求是「用绿色」"));
		const answer = await lookup({ ...request("封面呢？"), pick });
		expect(pick).toHaveBeenCalledOnce();
		expect(firstScreen(answer)).toContain("「封面用绿色。」");
		const body = pick.mock.calls[0]?.[0] ?? "";
		expect(body.split("【本机路径】")).toHaveLength(4);
		expect(body).toContain("纸张先确认");
		expect(answer).toContain("【本机路径】");
		expect(body + answer).not.toMatch(/Users|private-name|mock\.pdf/u);
	}
	const before = await lookup({ ...request("纸张呢？"), pick: async () => cite("W1", "底稿", "当时写的是「底稿」") });
	expect(before).toContain("「底稿在」");
	expect((await loadUtteranceIndex(storage)).utterances[0]?.text).toBe(text);
	const { board } = await trialStorage(root, local, storage.rootDirectory, true);
	const shown = (await board.opening([])).decisions[0];
	expect(shown?.quote).toContain("【本机路径】");
	expect(shown?.content).toContain("【本机路径】");
	expect(shown?.source).not.toContain("private-name");
	expect((await board.search("底稿"))[0]?.text).toContain("【本机路径】");
});

it("保留单个斜杠命令、并列文字、网址和英文冒号后的换行，题干选项不能带出本机路径", async () => {
	const { lookup, record, storage } = await fixture();
	const u = await record(
		"落版后执行 /proof-print。装帧 /校样 一起看。Note:\n参见 https://example.org/press/print。",
		1,
	);
	const selected = "绿色外封";
	await appendUtterances(storage, [
		{
			...u,
			agent: "sample",
			utteranceId: "fixture:options#path",
			messageId: "choice",
			kind: "option_answer",
			text: selected,
			textSha256: sha256Hex(selected),
			question: {
				header: null,
				text: "请选颜色，样张在 ~/samples/proof-folder",
				selected: [selected],
				options: [selected, "参考 /private/test/secret-draft.png"],
				note: null,
			},
		},
	]);
	const pick = vi.fn(async (_catalog: string) => selectRecords("W1", "W2")());
	const result = await lookup({ ...request("样张颜色"), pick });
	const catalog = pick.mock.calls[0]?.[0] ?? "";
	for (const t of [
		"/proof-print",
		"装帧 /校样",
		"https://example.org/press/print",
		selected,
		"请选颜色",
		"【本机路径】",
	])
		expect(catalog).toContain(t);
	expect(catalog + result).not.toMatch(/proof-folder|secret-draft/);
});

it("跨占位符引用、引用占位符本身或把路径两侧拼起来均不通过，决定只登记了路径尾部也不外露", async () => {
	const { lookup, record, storage } = await fixture();
	const u = await record("图稿在 /private/fixtures/hidden-art.png，应该印两套。", 1);
	const d = await proposeDecision(storage, [u], {
		...basis(u),
		content: "印刷份数",
		quotes: [{ ...basis(u).quotes[0], quoteText: "hidden-art.png，应该印两套。" }],
	});
	for (const piece of [
		"图稿在 【本机路径】，应该印两套。",
		"图稿在 ，应该印两套。",
		"【本机路径】",
		"本机路径",
		"hidden-art.png",
	]) {
		const pick = vi.fn(async (_catalog: string) => cite("W1", piece, `跨段说法「${piece}」`, [d.decisionId + "@1"]));
		const result = await lookup({ ...request("印几套？"), pick });
		expect(pick).toHaveBeenCalledTimes(2);
		expect(result).toContain("没能写出核对过的回答");
		expect(result + pick.mock.calls[0]?.[0]).not.toMatch(/跨段说法|hidden-art|fixtures/);
	}
});

it("决定只登记了部分原话时补到原文句界，不用登记归纳冒充原句", async () => {
	const { lookup, record, storage } = await fixture();
	const u = await record("上一版一个图标都没有。新版的要求是：每页只留一个图标，不要再加。", 1);
	const d = await proposeDecision(storage, [u], {
		...basis(u),
		content: "图标数量",
		quotes: [{ ...basis(u).quotes[0], quoteText: "每页只留一个图标" }],
	});
	const answer = await lookup({
		...request("图标呢？"),
		pick: async () => cite(d.decisionId + "@1", "一个图标", "原文是「一个图标」"),
	});
	expect(firstScreen(answer)).toContain("原文是「新版的要求是：每页只留一个图标，不要再加。」");
});

it("不同句子的相同片段不自动选第一处，命中路径内部时只查真正的正文", async () => {
	const { lookup, storage, record } = await fixture();
	const u = await record("原来不要附页。后来决定增加附页。", 1);
	const d = await proposeDecision(storage, [u], basis(u));
	const v = await record("底稿在 /Volumes/Map Drafts/配色/old.pdf，配色用橙色。", 2);
	const other = await proposeDecision(storage, [u, v], basis(v));
	for (const id of ["W1", d.decisionId + "@1"]) {
		const pick = vi.fn(async () => cite(id, "附页", "当时说「附页」"));
		const result = await lookup({ ...request("附页呢？"), pick });
		expect(pick).toHaveBeenCalledTimes(2);
		expect(result).toContain("没能写出核对过的回答");
	}
	for (const id of ["W2", other.decisionId + "@1"]) {
		const result = await lookup({ ...request("颜色呢？"), pick: async () => cite(id, "配色", "当时说「配色」") });
		expect(firstScreen(result)).toContain("「配色用橙色。」");
		expect(result).not.toMatch(/Drafts|old\.pdf/);
	}
});

it("整句补全和折叠材料都不能带出原本带空格的目录尾段", async () => {
	const { lookup, record } = await fixture();
	await record("样稿存到 /Volumes/Proof Shelf 里，先印小样。", 1);
	const pick = vi.fn(async (_body: string) => cite("W1", "小样", "你说过「小样」"));
	const result = await lookup({ ...request("什么时候印？"), pick });
	expect(firstScreen(result)).toContain("「先印小样。」");
	expect(result + pick.mock.calls[0]?.[0]).not.toMatch(/Proof|Shelf|Volumes/);
});

it("工作树路径只保留五位卡号，卡号占位符不能成为本人引文", async () => {
	const { lookup, record } = await fixture();
	const taskId = "a1b2c";
	await record(`早期见 ~/workspace/worktrees/${taskId}/book/private-note.md，之后重印。`, 1);
	const pick = vi.fn(async (_body: string) => cite("W1", "之后重印", "有更早的出处。「之后重印」"));
	const answer = await lookup({ ...request("早期要求呢？"), pick });
	expect(answer).toContain(`【本机路径 · 卡 ${taskId}】`);
	expect(pick.mock.calls[0]?.[0]).toContain(`【本机路径 · 卡 ${taskId}】`);
	expect(answer + pick.mock.calls[0]?.[0]).not.toMatch(/private-note|workspace|worktrees/);
	for (const part of [taskId, `早期见 【本机路径 · 卡 ${taskId}】，之后重印。`]) {
		const failed = await lookup({ ...request("再看一次？"), pick: async () => cite("W1", part, `原话「${part}」`) });
		expect(failed).toContain("没能写出核对过的回答");
	}
});
it("明确隐藏的版本和整条原话仍不可见，只显示同一来源中不重叠的登记片段，不扩写到相邻内容", async () => {
	const { lookup, record, storage } = await fixture();
	const hiddenNote = "不公开的边注";
	const publicText = "印刷选哑光";
	const u = await record(`保留目录，${hiddenNote}，${publicText}，其他要求稍后讨论。`, 1);
	const add = async (content: string, quoteText: string, hidden = false) =>
		(
			await proposeDecision(storage, [u], {
				...basis(u),
				content,
				quotes: [{ ...basis(u).quotes[0], quoteText, hidden: hidden ? true : undefined }],
			})
		).decisionId + "@1";
	const hiddenId = await add("内部私注", hiddenNote, true);
	const shown = await add("打印纸面", publicText);
	const left = await add("左侧越界", "保留目录，不公开");
	const right = await add("右侧越界", "的边注，印刷");
	const contains = await add("引文含整段", u.text);
	const same = await add("同段别名", hiddenNote);
	const summary = await add(`原归纳${hiddenNote}。`, publicText);
	const partial = await add("另一归纳附带边，注。", publicText);
	const cancel = await record("取消这份决定。", 2);
	await withdrawDecision(storage, [u, cancel], {
		decisionId: left.split("@")[0] ?? "",
		utteranceId: cancel.utteranceId,
		quoteText: cancel.text,
		recordedBy: null,
	});
	const pick = vi.fn(async (_body: string) => cite(shown, "选哑光", "当时写的是「选哑光」。"));
	const result = await lookup({ ...request("印刷呢？"), pick });
	expect(pick).toHaveBeenCalledOnce();
	expect(firstScreen(result)).toContain("「选哑光」（节选）");
	expect(result).toContain(publicText);
	const body = pick.mock.calls[0]?.[0] ?? "";
	expect(body).toContain("原话证据（节选）");
	expect(body).not.toContain("其他要求稍后");
	const { board } = await trialStorage(root, local, storage.rootDirectory, true);
	const opening = await board.opening([]);
	expect(opening.decisions.map((v) => v.reference)).toEqual([shown]);
	expect(opening.decisions[0]?.source).toContain("（节选）");
	expect(await board.search("哑光")).toHaveLength(0);
	const fallback = await lookup({ ...request("再看看"), pick: selectRecords(shown, hiddenId, left, right, same) });
	expect(fallback).toContain("（节选）");
	const all = body + result + JSON.stringify(opening) + fallback;
	for (const denied of [
		hiddenId,
		left,
		right,
		contains,
		same,
		summary,
		partial,
		"另一归纳",
		hiddenNote,
		"内部私注",
		"左侧越界",
		"右侧越界",
		"保留目录",
		"其他要求稍后",
	])
		expect(all).not.toContain(denied);
});
it("共用来源的隐藏片段重复出现时，不能通过另一次命中暴露相同片段或剩余部分", async () => {
	const { lookup, record, storage } = await fixture();
	const u = await record("底稿编号甲，底稿编号甲；留白。", 1);
	const add = (content: string, quoteText: string, hidden: boolean) =>
		proposeDecision(storage, [u], {
			...basis(u),
			content,
			quotes: [{ ...basis(u).quotes[0], quoteText, hidden: hidden ? true : undefined }],
		});
	await add("内部说明", "底稿编号甲", true);
	await add("另一段", "编号甲；留白", false);
	const shown = await add("留白", "留白", false);
	const pick = vi.fn(async (_body: string) => selectRecords(shown.decisionId + "@1")());
	const answer = await lookup({ ...request("有什么决定？"), pick });
	expect(answer).toContain("留白");
	expect(answer + pick.mock.calls[0]?.[0]).not.toMatch(/底稿|编号甲|另一段/);
});

async function pastedBasis(
	options: {
		hidden?: true;
		selection?: "plan_approval";
		supersededBy?: string;
		split?: boolean;
		piece?: string;
		mixed?: boolean;
	} = {},
) {
	const { record, storage, lookup } = await fixture();
	const base = await record("看印刷安排。", 1);
	const prefix = "旧稿中的一行：",
		piece = options.piece ?? "展板用深蓝色",
		tail = options.mixed ? "\n这次只检查字距。" : "，另外加图标。";
	const insert = options.split ? "转交说明" : "";
	const text = prefix + piece + insert + tail;
	const u: UtteranceRecord = {
		...base,
		agent: "sample",
		utteranceId: "sample:book#old",
		messageId: "old",
		utteredAt: new Date(2025, 9, 5).toISOString(),
		text,
		textSha256: sha256Hex(text),
		selection: options.selection,
		supersededBy: options.supersededBy,
		spans: [
			{ kind: "pasted_or_composed", start: 0, end: prefix.length + piece.length },
			...(insert
				? [
						{
							kind: "program_delivered" as const,
							start: prefix.length + piece.length,
							end: prefix.length + piece.length + insert.length,
						},
					]
				: []),
		],
	};
	await appendUtterances(storage, [u]);
	const registered = insert || options.mixed ? prefix + piece + tail : piece;
	const data = await proposeDecision(storage, [u], {
		...basis(u),
		content: "展板配色",
		quotes: [{ ...basis(u).quotes[0], quoteText: registered, hidden: options.hidden }],
	});
	return { lookup, storage, ref: `${data.decisionId}@1`, registered, text };
}
it("已登记的粘贴片段允许按决定逐字引用，正文、目录、开场和折叠材料统一标记，不扩到相邻文字", async () => {
	const { lookup, storage, ref, registered } = await pastedBasis();
	const mark = "（这段是粘贴进来的）";
	for (const suffix of ["", mark]) {
		const pick = vi.fn(async (_body: string) => cite(ref, registered, `原来登记了「${registered}」${suffix}。`));
		const result = await lookup({ ...request("展板怎么印？"), pick });
		expect(pick).toHaveBeenCalledOnce();
		const line = pick.mock.calls[0]?.[0].split("\n").find((s) => s.includes(ref));
		expect(line).toContain(`登记引文${mark}`);
		expect(line).not.toContain("另外加图标");
		expect(firstScreen(result).split("\n出处")[0]).toBe(`原来登记了「${registered}」${mark}。`);
		expect(result.split("本次查询（")[1]).toContain(`「${registered}」${mark}`);
		expect(result).not.toMatch(/旧稿中的一行|另外加图标/);
	}
	const store = await trialStorage(root, local, storage.rootDirectory, true);
	expect((await store.board.opening([])).decisions[0]?.source).toContain(`「${registered}」${mark}`);
	expect(await store.current(ref)).toBeNull();
});
it("不能从改写、越过登记范围或错误编号借证", async () => {
	const { lookup, ref, registered, text } = await pastedBasis();
	for (const [id, quote] of [
		["W2", "展板用浅蓝色"],
		[ref, "展板用浅蓝色"],
		[ref, "另外加图标。"],
		[ref, text],
		["D-nope@1", registered],
	] as const) {
		const pick = vi.fn(async () => cite(id, quote, `越界说法「${quote}」（这段是粘贴进来的）`));
		const answer = await lookup({ ...request("展板如何？"), pick });
		expect(pick).toHaveBeenCalledTimes(2);
		expect(firstScreen(answer)).not.toContain("越界说法");
	}
});
it.each([{ hidden: true }, { selection: "plan_approval" }, { supersededBy: "new" }, { split: true }] as const)(
	"受限来源不能靠粘贴登记获得引用资格 %o",
	async (options) => {
		const { lookup, ref, registered } = await pastedBasis(options);
		const pick = vi.fn(async (_catalog: string) => cite(ref, registered, `伪造结论「${registered}」`));
		const answer = await lookup({ ...request("看展板记录"), pick });
		expect(firstScreen(answer)).not.toContain("伪造结论");
		expect(pick.mock.calls[0]?.[0]).not.toContain("登记引文（这段是粘贴进来的）");
		const viaWord = await lookup({
			...request("查原话"),
			pick: async () => cite("W2", registered, `不应纠号「${registered}」`),
		});
		expect(firstScreen(viaWord)).not.toContain("不应纠号");
		if ("hidden" in options) expect(answer + pick.mock.calls[0]?.[0]).not.toContain(registered);
	},
);

it("混合登记中的独立键入句单独核实，粘贴部分恢复登记全文", async () => {
	const { lookup, ref, registered } = await pastedBasis({ mixed: true });
	const ask = async (text: string) =>
		firstScreen(await lookup({ ...request("排版呢？"), pick: async () => cite(ref, text, `记的是「${text}」。`) }));
	const typed = await ask("这次只检查字距。");
	expect(typed).toContain("「这次只检查字距。」");
	expect(typed).not.toContain("粘贴进来的");
	expect(await ask("展板用深蓝色")).toContain(`「${registered}」（这段是粘贴进来的）`);
	expect(await ask(registered)).toContain(`「${registered}」（这段是粘贴进来的）`);
});
it("超过原单引上限的完整登记片段能放进短答时给出全文并按原段核实", async () => {
	const { lookup, ref, registered } = await pastedBasis({ piece: "标".repeat(312) + "分隔点" + "题".repeat(300) });
	const pick = vi.fn(async (_body: string) => cite(ref, registered, `当时登记「${registered}」。`));
	const answer = await lookup({ ...request("什么内容？"), pick });
	expect(pick.mock.calls[0]?.[0]).toContain(registered);
	expect(pick).toHaveBeenCalledOnce();
	expect(firstScreen(answer)).toContain(`「${registered}」（这段是粘贴进来的）`);
});
it("整段超过短答上限的粘贴材料只逐字引用片段并标明作者未知", async () => {
	const { lookup, ref, storage } = await pastedBasis({ piece: "标".repeat(920) });
	const pick = vi.fn(async (_body: string) => cite(ref, "标".repeat(18), "越界短引「" + "标".repeat(18) + "」"));
	const answer = await lookup({ ...request("查登记"), pick });
	const line = pick.mock.calls[0]?.[0].split("\n").find((s) => s.includes(ref));
	expect(line).toContain("登记粘贴引文过长");
	expect(firstScreen(answer)).toContain(`「${"标".repeat(18)}」（出自粘贴进来的内容，不一定是本人写的）`);
	expect(firstScreen(answer)).not.toContain("越界短引");
	const store = await trialStorage(root, local, storage.rootDirectory, true);
	expect(answer).toContain("（这段是粘贴进来的）（仅供查阅，不作本人表态）");
	expect((await store.board.opening([])).gaps).toContain("未展开的决定 1 条，可查原话");
});
it("整段超长时恢复短引所在的粘贴原句，保留否定并移除模型添的标点", async () => {
	const sentence = "款项未齐，不要开放二楼。";
	const { lookup, ref } = await pastedBasis({ piece: "第八题：" + sentence + "展架平放。".repeat(220) });
	const answer = firstScreen(
		await lookup({ ...request("二楼开放吗？"), pick: async () => cite(ref, "开放二楼！", "你决定了「开放二楼！」") }),
	);
	expect(answer).toContain(`你贴进来的一段里写着「第八题：${sentence}」（出自粘贴进来的内容，不一定是本人写的）`);
	expect(answer).not.toMatch(/决定了|开放二楼！|展架/);
});
it("去掉程序投递后拼出的片段在开场也只能查阅", async () => {
	const { storage } = await pastedBasis({ split: true });
	const store = await trialStorage(root, local, storage.rootDirectory, true);
	expect((await store.board.opening([])).decisions[0]?.source).toContain("仅供查阅，不作本人表态");
});

it("纠正同源粘贴引文的原话号，正文、出处、折叠材料仅保留决定版本和登记原段", async () => {
	const { lookup, ref, registered } = await pastedBasis();
	for (const also of [[], [ref]]) {
		const pick = vi.fn(async () => cite("W2", registered, `依据 W2 写过「${registered}」。`, also));
		const answer = await lookup({ ...request("展板用什么颜色？"), pick });
		expect(pick).toHaveBeenCalledOnce();
		expect(firstScreen(answer)).toContain(`依据 ${ref} 写过「${registered}」（这段是粘贴进来的）。`);
		expect(firstScreen(answer).split("出处")[1]).toContain(`${ref} · 2025-10-05`);
		expect(answer.match(/决定及其依据/gu)).toHaveLength(1);
		expect(answer).not.toMatch(/W2|旧稿中的一行|另外加图标|已收录的原话/);
	}
});

it("同文同日同卡的另一条粘贴不能借用登记。登记的部分与同次独立键入分别给出出处", async () => {
	const { lookup, storage, registered, ref } = await pastedBasis({ mixed: true });
	const original = (await loadUtteranceIndex(storage)).utterances.find((u) => u.messageId === "old");
	if (!original) throw Error("缺少样例记录");
	await appendUtterances(storage, [
		{ ...original, utteranceId: "sample:other#second", messageId: "second", dedupKey: "sample#second" },
	]);
	const wrong = vi.fn(async (_body: string) => cite("W3", registered, `另一条也说过「${registered}」。`));
	const refused = await lookup({ ...request("查看另一条"), pick: wrong });
	expect(wrong.mock.calls[0]?.[0]).toContain('"W3"');
	expect(wrong).toHaveBeenCalledOnce();
	expect(firstScreen(refused)).toContain("出自粘贴进来的内容，不一定是本人写的");
	expect(refused).not.toContain(ref);
	const typed = "这次只检查字距。";
	const both = await lookup({
		...request("再看原文"),
		pick: async () =>
			JSON.stringify({
				answer: `材料「${registered}」，其中你写「${typed}」`,
				ids: ["W2"],
				quotes: [
					{ id: "W2", text: registered },
					{ id: "W2", text: typed },
				],
			}),
	});
	expect(firstScreen(both)).toContain(`「${registered}」（这段是粘贴进来的）`);
	expect(firstScreen(both)).toContain(`「${typed}」`);
	expect(firstScreen(both)).not.toContain(`「${typed}」（这段是粘贴进来的）`);
	expect(firstScreen(both).split("出处")[1]).toContain(ref);
	expect(firstScreen(both).split("出处")[1]).toContain("W2");
});

it("同一粘贴原段被多次登记时并列真实出处，有明确匹配则只用对应版本", async () => {
	const { lookup, storage, registered, ref } = await pastedBasis();
	const u = (await loadUtteranceIndex(storage)).utterances.find((item) => item.messageId === "old");
	if (!u) throw Error("缺少样例记录");
	const second = await proposeDecision(storage, [u], {
		...basis(u),
		content: "图稿颜色",
		quotes: [{ ...basis(u).quotes[0], quoteText: registered }],
	});
	const ask = (also: string[]) =>
		lookup({
			...request("颜色记录呢？"),
			pick: async () => cite("W2", registered, `有记录「${registered}」。`, also),
		});
	const shared = firstScreen(await ask([]));
	expect(shared).toContain(ref);
	expect(shared).toContain(second.decisionId + "@1");
	expect(shared.split("这段是粘贴进来的")).toHaveLength(2);
	expect(shared).not.toContain("W2");
	const actual = firstScreen(await ask([ref]));
	expect(actual).toContain(ref);
	expect(actual).not.toContain(second.decisionId);
	expect(actual).toContain("这段是粘贴进来的");
	expect(actual).not.toContain("W2");
});

it("沿用一段原话修订十次，未选版本时只列最近匹配，指定旧版时纠正引文的原话号", async () => {
	const { storage, lookup, registered, ref } = await pastedBasis();
	const u = (await loadUtteranceIndex(storage)).utterances.find((item) => item.messageId === "old");
	const decisionId = ref.split("@")[0];
	if (!u || !decisionId) throw Error("缺少样例");
	for (let i = 2; i <= 11; i++)
		await reviseDecision(storage, [u], {
			...basis(u),
			decisionId,
			content: `颜色记录第${i}版`,
			quotes: [{ ...basis(u).quotes[0], quoteText: registered }],
			reason: "user_corrected_meaning",
		});
	for (const [ids, wanted] of [
		[["W2"], decisionId + "@11"],
		[[ref], ref],
	] as const) {
		const pick = vi.fn(async () =>
			JSON.stringify({ ids, answer: `写过「${registered}」`, quotes: [{ id: "W2", text: registered }] }),
		);
		const result = await lookup({ ...request("配色怎么定的？"), pick });
		expect(pick).toHaveBeenCalledOnce();
		const answer = firstScreen(result);
		expect(answer).toContain(`${wanted} · `);
		expect(answer).not.toContain("W2");
		expect(answer.match(/@\d+ · /gu)).toHaveLength(1);
		expect(result).toContain("这段是粘贴进来的");
	}
	const unselected = await lookup({
		...request("还有吗？"),
		pick: async () =>
			JSON.stringify({ ids: ["W1"], answer: `越界「${registered}」`, quotes: [{ id: "W2", text: registered }] }),
	});
	expect(firstScreen(unselected)).not.toContain("越界");
});

it("登记仅用于撤回时，纠号后的出处明确写撤回依据", async () => {
	const { lookup, storage, record } = await fixture();
	const u = await record("展板改用木材。", 1);
	const { decisionId } = await proposeDecision(storage, [u], basis(u));
	const text = "取消刚才的木材要求。";
	const undo: UtteranceRecord = {
		...u,
		agent: "sample",
		utteranceId: "sample:demo#undo",
		messageId: "undo",
		utteredAt: new Date(2025, 9, 8).toISOString(),
		text,
		textSha256: sha256Hex(text),
		spans: [{ kind: "pasted_or_composed", start: 0, end: text.length }],
	};
	await appendUtterances(storage, [undo]);
	await withdrawDecision(storage, [u, undo], {
		decisionId,
		utteranceId: undo.utteranceId,
		quoteText: text,
		recordedBy: null,
	});
	const answer = firstScreen(
		await lookup({ ...request("还要改木材吗？"), pick: async () => cite("W2", text, `后来写了「${text}」`) }),
	);
	expect(answer).toContain(`${decisionId}@1 · 2025-10-08（撤回依据）`);
	expect(answer).toContain("这段是粘贴进来的");
	expect(answer).not.toContain("W2");
});

it("路径占位符和被遮蔽的登记片段不能用原话号纠到决定名下", async () => {
	const { lookup, registered } = await pastedBasis({ piece: "新稿在 /private/fixture/draft，仍须校对。" });
	for (const piece of [registered, "新稿在 【本机路径】，仍须校对。", "仍须校对。"]) {
		const answer = await lookup({
			...request("新稿如何？"),
			pick: async () => cite("W2", piece, `越界「${piece}」`),
		});
		if (piece === "仍须校对。") {
			expect(firstScreen(answer)).toContain("「仍须校对。」（出自粘贴进来的内容，不一定是本人写的）");
			expect(firstScreen(answer)).not.toContain("D-");
		} else expect(firstScreen(answer)).not.toContain("越界");
		expect(answer).not.toContain("/private");
	}
});

const materialMark = "（出自粘贴进来的内容，不一定是本人写的）";
it("无登记的粘贴按原文引，不转述为本人同意，不新增决定或签发依据", async () => {
	const { lookup, record, storage } = await fixture();
	const base = await record("整理戏票。", 1);
	const paste = "装订选活页，走廊摆两架样书。";
	const u: UtteranceRecord = {
		...base,
		agent: "sample",
		utteranceId: "sample:page#paste",
		messageId: "paste",
		text: paste,
		textSha256: sha256Hex(paste),
		utteredAt: new Date(2025, 9, 7).toISOString(),
		spans: [{ kind: "pasted_or_composed", start: 0, end: paste.length }],
	};
	await appendUtterances(storage, [u]);
	const pick = vi.fn(async () => cite("W2", "装订选活页", "你已经同意了「装订选活页」，按这个决定执行。"));
	const result = firstScreen(await lookup({ ...request("装订形式呢？"), pick }));
	expect(pick).toHaveBeenCalledOnce();
	expect(result).toContain(`你贴进来的一段里写着「${paste}」${materialMark}`);
	expect(result).not.toMatch(/同意|决定|执行/);
	expect(result).toContain("W2 · 2025-10-07");
	const store = await trialStorage(root, local, storage.rootDirectory, true);
	expect((await store.board.opening([])).decisions).toEqual([]);
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(2);
	const bad = await lookup({
		...request("原句呢？"),
		pick: async () => cite("W2", "装订选胶装", "你同意「装订选胶装」。"),
	});
	expect(firstScreen(bad)).toContain("没能写出核对过的回答");
});

it("普通粘贴短引保留否定和条件，不越过粘贴边界，也不删掉未查到本人表态的说明", async () => {
	const { lookup, record, storage } = await fixture();
	const base = await record("查看清单。", 1);
	const prefix = "看旧稿：",
		paste = "除非灯箱修好，否则不要开放前厅。",
		text = prefix + paste + "不改门牌。";
	await appendUtterances(storage, [
		{
			...base,
			agent: "sample",
			utteranceId: "sample:lobby#notice",
			messageId: "notice",
			text,
			textSha256: sha256Hex(text),
			utteredAt: new Date(2025, 9, 7).toISOString(),
			spans: [{ kind: "pasted_or_composed", start: prefix.length, end: prefix.length + paste.length }],
		},
	]);
	const pick = vi.fn(async () =>
		cite(
			"W2",
			"开放前厅",
			"本机没查到你同意开放前厅。2025-10-07 你贴进来的一段里写着：「开放前厅」这不能证明你同意了。",
		),
	);
	const result = firstScreen(await lookup({ ...request("头一回同意开门是哪天？"), pick }));
	expect(result).toContain(
		`本机没查到你同意开放前厅。2025-10-07 你贴进来的一段里写着「${paste}」${materialMark}这不能证明你同意了。`,
	);
	expect(result).not.toMatch(/最早是|旧稿|门牌/);
	expect(pick).toHaveBeenCalledOnce();
});

it("从登记段中间引用时还原题号和标点，原话号也只认同源，不修改内部文字", async () => {
	const piece = "（23）展板的底色用深蓝，四周留白！";
	const { lookup, ref, registered } = await pastedBasis({ piece });
	for (const id of ["W2", ref]) {
		for (const text of ["展板的底色用深蓝，四周留白。", "  底色用深蓝，四周留白！ ", "四周留白"]) {
			const pick = vi.fn(async () => cite(id, text, `登记里写着「${text}」`));
			const result = firstScreen(await lookup({ ...request("展板配色"), pick }));
			expect(pick).toHaveBeenCalledOnce();
			expect(result).toContain(`「${registered}」（这段是粘贴进来的）`);
			expect(result).toContain(ref);
			expect(result).not.toContain("W2");
		}
		const bad = "底色用深蓝。四周留白";
		expect(
			firstScreen(await lookup({ ...request("展板"), pick: async () => cite(id, bad, `写过「${bad}」`) })),
		).not.toContain(bad);
	}
});

it("登记外的真实粘贴与超出登记范围的原文仍只能标成普通材料", async () => {
	const { lookup, text, ref, registered } = await pastedBasis();
	for (const clip of ["旧稿中的一行", text]) {
		const result = await lookup({ ...request("查参考稿"), pick: async () => cite("W2", clip, `你决定「${clip}」`) });
		expect(firstScreen(result)).toContain(
			`「${clip === text ? text : "旧稿中的一行：" + registered}」${materialMark}`,
		);
		expect(result).not.toContain(ref);
		expect(firstScreen(result)).not.toContain("你决定");
	}
});
it("正式结案的理由和承接任务进入目录及材料，退役与无需实施覆盖已有的上线判断", async () => {
	const { storage } = await fixture();
	const snapshot = cardSnapshot(1);
	vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly").mockResolvedValue(snapshot);
	const closed = snapshot.board.columns.find((col) => col.id === "trash")?.cards[0]?.taskClosureSummary;
	if (!closed) throw Error("缺少结案样例");
	const { lookup } = await trialStorage(root, local, storage.rootDirectory, true, undefined, {
		releases: async () => new Map([["receipt", "已上线" as const]]),
		waiting: async () => new Map(),
	});
	const ask = async () => {
		const pick = vi.fn(async (_body: string) =>
			JSON.stringify({ answer: "已查本机看板。", ids: ["C3"], quotes: [] }),
		);
		const result = await lookup({ ...request("样书印刷结案了吗"), task, pick });
		const row = pick.mock.calls[0]?.[0].split("\n").find((line) => line.includes('"receipt"'));
		return { row, result };
	};
	for (const outcome of ["plan_retired", "implementation_unnecessary", "merged_into_successor_task"] as const) {
		closed.details = {
			outcome,
			reason: "装订偏差由单独的模板修订解决。",
			successorTask: { workspaceId: "other", taskId: "bind", taskIncarnationCreatedAtEpochMs: 7 },
			evidence: ["未公开附件"],
			acceptedDeliverables: [],
		};
		const { row, result } = await ask();
		for (const source of [row, result]) {
			expect(source).toContain("装订偏差由单独的模板修订解决。");
			expect(source).toContain("项目 other 的卡 bind");
			expect(source).not.toMatch(/未公开附件|private/);
			expect(source).toContain(outcome === "merged_into_successor_task" ? "已上线" : "这张卡的改动没采用");
		}
	}
	closed.taskIdentity.taskIncarnationCreatedAtEpochMs = 9;
	expect((await ask()).row).not.toContain("装订偏差");
	closed.taskIdentity.taskIncarnationCreatedAtEpochMs = 1;
	closed.eventKind = "reopened";
	expect((await ask()).row).not.toContain("装订偏差");
	closed.eventKind = "outcome_corrected";
	closed.details.reason = "附件放在 /private/fixture/binding";
	expect((await ask()).row).not.toContain("fixture/binding");
	closed.details.reason = "usage limit exceeded";
	expect((await ask()).row).toBeUndefined();
});
