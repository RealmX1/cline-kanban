import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { safeLookupReply, trialStorage } from "../../../src/chief-of-staff/board-port";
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
const task = { instanceId: local, workspaceId: "sample", taskId: "proofread", taskCreatedAt: 1 };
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
			recordedAt: Date.UTC(2025, 9, day),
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
it("先取代再撤回仍能按旧关键词找出三个时间点，引用原话日期，不把登记日期当原话日期", async () => {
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
		const answer = await lookup(ask);
		expect(answer).toContain(`${decisionId}@1（已被 ${decisionId}@2 取代）`);
		expect(answer).toContain("整条决定已撤回");
		for (const u of all) expect(answer).toContain(`${u.utteredAt?.slice(0, 10)}T00:00:00Z 「${u.text}」`);
		expect(answer).not.toContain("2026-07-01T00:00:00Z");
	}
	await retractUtterance(storage, cancel.utteranceId, "作废引文");
	const withdrawn = await lookup(request(decisionId));
	expect(withdrawn).toContain("撤回原话无法核实");
	expect(withdrawn).not.toContain(cancel.text);
});
it("本次提问不算历史证据，同文的更早原话仍保留，查询不补写索引", async () => {
	const { storage, lookup, record } = await fixture();
	const ask = request("我说过不印封底吗？", "封底");
	await record(ask.text, 6, ask.inputId);
	const empty = await lookup(ask);
	expect(empty).toContain("未找到匹配");
	expect(empty).toContain("其他机器");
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
	expect(answer).toContain("不能展示");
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
	const answer = await lookup(request("看纸张原话", "优先", "自动片段", "铜版纸"));
	expect(answer).toContain("时间未知 「保留铜版纸」");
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
	const input = { ...request("这张卡怎么样了？"), task };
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
	expect(await querySource(sources, input)).toContain("样书校对");
	expect(other).not.toHaveBeenCalled();
	for (const bad of [
		{ ...card, instanceId: "foreign" },
		{ ...card, workspaceId: "other" },
		{ ...card, taskCreatedAt: 2 },
		{ ...card, selected: false, taskCreatedAt: 2 },
		{ ...card, selected: false },
	]) {
		here.mockResolvedValueOnce({ ...records, cards: [bad] });
		expect(await querySource(sources, input)).toContain("不符");
	}
	here.mockResolvedValueOnce({ ...records, cards: [card, card] });
	expect(await querySource(sources, input)).toContain("不符");
	here.mockResolvedValueOnce({ ...records, scope: " " });
	expect(await querySource(sources, input)).not.toContain("样书校对");
	expect(await querySource(sources, { ...input, text: "查 D-abcd@1" })).toContain("指定编号");
	expect(records.gaps.size).toBe(0);
	expect(await querySource(sources, input)).not.toContain("指定编号");
	expect(
		await querySource(sources, { ...input, instanceId: "foreign", task: { ...task, instanceId: "foreign" } }),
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
	const ask = { ...request("这张卡的校对范围怎么定的？", "校对范围"), task, reference: `${old.decisionId}@1` };
	expect(await lookup(ask)).toContain("2025-10-04T00:00:00Z 「这次校对只看标题。」");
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
	});
	expect(answer).toContain(card.title);
	expect(answer).toContain(text);
	expect(answer).toContain("2025-10-02");
});
it("无关键词时按问题回顾近期规则或原话，明确的无引号问题仍查对应原句", async () => {
	const { record, lookup, storage } = await fixture();
	const item = await record("保留扉页。", 2);
	await proposeDecision(storage, [item], basis(item));
	for (let i = 3; i <= 9; i++) await record(`尾注的页码为第${i}页。`, i);
	const recent = await lookup(request("之前说过什么？"));
	expect(recent).toContain("最近收录的原话");
	expect(recent).toContain("第9页");
	expect(recent).not.toContain("第3页");
	const decisions = await lookup(request("我以前定过哪些规则？"));
	expect(decisions).toContain("最近登记的决定");
	expect(decisions).toContain(item.text);
	expect(await lookup(request("我之前说过保留扉页吗？"))).toContain(item.text);
	expect(await lookup(request("我提过封面配色吗？"))).toContain("未找到匹配");
});
it("长原话全文检查后才取有日期的命中原文节选，不让不在节选里的受限材料漏过", async () => {
	const { storage, lookup, record } = await fixture();
	const u = await record(`${"样式说明。".repeat(160)}插页只保留黑白图。${"参考标准。".repeat(180)}`, 1);
	await proposeDecision(storage, [u], basis(u));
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
	const result = await lookup(request("之前怎么定的？", "插页"));
	expect(result).toContain("决定及其依据");
	expect(result).toContain("2025-10-01T00:00:00Z （原文节选）");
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
	const answer = await lookup(request(decisionId, "图例"));
	expect(answer).toContain("2025-10-03T00:00:00Z 「图例用蓝色。」");
	expect(answer).not.toContain("/private");
});
it("首条不符必须明确，进度词未匹配标题仍提供试用卡状态。只有用户写出编号时才提示指定编号缺失", async () => {
	const { lookup } = await fixture();
	vi.spyOn(workspace, "readRegisteredWorkspaceBoardAndSessionsReadOnly").mockResolvedValue(cardSnapshot(1));
	const warning = "首条消息与确认的要求不符，已暂停向执行卡发消息。请核对原会话。";
	const options = {
		task,
		reference: "D-test@1",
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
	expect(await lookup({ ...request("查 D-test@1"), ...options })).toContain("指定编号");
});
it("提取的规则、原话和撤回等类别词按记录字段查找，带引号仍逐字查", async () => {
	const { storage, record, lookup } = await fixture();
	const original = await record("保留扉页。", 1);
	const revised = await record("只印内页。", 2);
	const cancelled = await record("取消这一项。", 3);
	const all = [original, revised, cancelled];
	const { decisionId } = await proposeDecision(storage, all, basis(original));
	await reviseDecision(storage, all, { ...basis(revised), decisionId, reason: "user_changed_decision" });
	await withdrawDecision(storage, all, {
		decisionId,
		utteranceId: cancelled.utteranceId,
		quoteText: cancelled.text,
		recordedBy: null,
	});
	expect(await lookup(request("我以前定过哪些规则？", "以前", "规则", "决定"))).toContain(revised.text);
	expect(await lookup(request("之前说过什么？", "原话", "说过"))).toContain(original.text);
	expect(await lookup(request("哪些决定被撤回了？", "决定", "已撤回"))).toContain(cancelled.text);
	expect(await lookup(request("有哪些被取代的旧版？", "旧版", "被取代"))).toContain(original.text);
	expect(await lookup(request("查「规则」的原话", "规则", "原话"))).not.toContain(original.text);
	expect(await lookup(request("哪些决定提到扉页", "决定", "扉页"))).toContain(original.text);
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
	const answer = await lookup(request(`查 ${decisionId}`, "蓝色外封"));
	expect(answer).toContain("内容受限");
	expect(answer).not.toContain("蓝色外封");
});
