import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { browserRecordSchema, collectBrowserRecord } from "../../../src/user-intent-records/browser-records";
import type { ReadCockpitEvidence } from "../../../src/user-intent-records/host-access";
import { collectCockpitRecord } from "../../../src/user-intent-records/kanban-host-access";
import {
	createRecordsStorage,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
} from "../../../src/user-intent-records/records-storage";
import { loadUtteranceIndex, verifyQuoteAgainstUtterance } from "../../../src/user-intent-records/utterance-index";

let storage: RecordsStorage;
beforeEach(async () => {
	storage = createRecordsStorage(await mkdtemp(join(tmpdir(), "intent-cockpit-")));
});
afterEach(async () => {
	await rm(storage.rootDirectory, { recursive: true, force: true });
});

const target = { requestId: "request", itemId: "item", occurrenceId: "occurrence", channel: "conversation" as const };
function example(): NonNullable<ReturnType<ReadCockpitEvidence>> {
	return {
		question: "原始问题",
		receipt: { ...target, recordId: "record", kind: "answer", revision: "r1", recordedAt: 123, result: "recorded" },
		actor: { kind: "browser", instanceId: "local", sessionId: "browser-session" },
		action: {
			...target,
			kind: "answer",
			expectedRevision: "r1",
			questionId: "group",
			orderedQuestionAnswers: [
				{ decisionQuestionId: "day", selectedOptionIds: ["next"], freeformText: "记得确认" },
				{ decisionQuestionId: "note", selectedOptionIds: [], freeformText: "第二问的文字" },
			],
		},
		answers: [
			{
				question: "哪天？",
				options: [
					{ optionId: "today", label: "今天" },
					{ optionId: "next", label: "明天" },
				],
				labels: ["明天"],
				text: "记得确认",
			},
			{ question: "有什么补充？", options: [], labels: [], text: "第二问的文字" },
		],
	};
}
it("只按记录号取已提交的本人证据，整组去重，逐题保存原选项及所见版本", async () => {
	const evidence = example();
	const read = vi.fn(() => evidence);
	const collect = () => collectCockpitRecord(storage, "record", read);
	expect((await Promise.all([collect(), collect()])).sort()).toEqual(["collected", "duplicate"]);
	expect(read).toHaveBeenCalledWith("record");
	const { records } = await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory));
	expect(records).toHaveLength(1);
	expect(records[0]).toMatchObject({
		instanceId: "local",
		recordId: "record",
		recordedAt: 123,
		channel: "conversation",
		entries: [
			{
				question: {
					itemId: "item",
					occurrenceId: "occurrence",
					revision: "r1",
					questionId: "group",
					decisionQuestionId: "day",
					options: ["今天", "明天"],
					selected: ["明天"],
				},
			},
			{ question: { decisionQuestionId: "note", selected: [] } },
		],
	});
	const { utterances } = await loadUtteranceIndex(storage);
	expect(utterances).toHaveLength(2);
	expect(verifyQuoteAgainstUtterance(utterances[0] ?? null, "明天")).toMatchObject({ verified: true, grade: "typed" });
	expect(verifyQuoteAgainstUtterance(utterances[1] ?? null, "第二问的文字")).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
	});
});
it("未找到、取消和缺所属实例都不写入原话", async () => {
	expect(await collectCockpitRecord(storage, "record", () => null)).toBe("unavailable");
	const evidence = example();
	const collect = () => collectCockpitRecord(storage, "record", () => evidence);
	evidence.receipt.missingInstanceId = true;
	expect(await collect()).toBe("invalid");
	evidence.actor.instanceId = null;
	expect(await collect()).toBe("missing_instance");
	delete evidence.receipt.missingInstanceId;
	evidence.actor.instanceId = null;
	expect(await collect()).toBe("missing_instance");
	evidence.actor.instanceId = "local";
	evidence.answers = [];
	for (const kind of ["cancelUnreceived", "resume", "hold", "reschedule", "acceptAsIs"] as const) {
		evidence.action = { ...target, expectedRevision: "r1", kind };
		evidence.receipt.kind = kind;
		evidence.receipt.result = kind === "cancelUnreceived" ? "cancelled" : "recorded";
		expect(await collect()).toBe("ignored");
	}
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(0);
});
it("缺所属实例也要先识别损坏的答卷与图上评论", async () => {
	const e = example();
	e.actor.instanceId = null;
	const collect = () => collectCockpitRecord(storage, "record", () => e);
	e.answers = e.answers.slice(0, 1);
	expect(await collect()).toBe("invalid");
	e.receipt.kind = "comment";
	e.answers = [];
	e.action = { ...target, kind: "comment", text: "核对位置", expectedRevision: "r1", point: { x: 1, y: 0 } };
	expect(await collect()).toBe("invalid");
	e.action.partId = "image";
	expect(await collect()).toBe("missing_instance");
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(0);
});
it("缺所属实例不掩盖子问重复、空答或空白评论目标", async () => {
	const evidence = example();
	const { action } = evidence;
	if (action.kind !== "answer") throw new Error("测试样例缺少答卷");
	evidence.actor.instanceId = null;
	const collect = () => collectCockpitRecord(storage, "record", () => evidence);
	const second = action.orderedQuestionAnswers[1];
	for (const id of ["day", " "]) {
		second.decisionQuestionId = id;
		expect(await collect()).toBe("invalid");
	}
	second.decisionQuestionId = "note";
	action.questionId = " ";
	expect(await collect()).toBe("invalid");
	action.questionId = "group";
	second.freeformText = null;
	evidence.answers[1].text = null;
	expect(await collect()).toBe("invalid");
	evidence.receipt.kind = "comment";
	evidence.answers = [];
	const comment = { ...target, kind: "comment" as const, text: "核对", expectedRevision: "r1" };
	for (const patch of [{ text: " " }, { parentId: " " }, { questionId: " " }, { partId: " " }]) {
		evidence.action = { ...comment, ...patch };
		expect(await collect()).toBe("invalid");
	}
	evidence.action = { ...comment, partId: "image" };
	Object.assign(evidence.action, { point: null });
	expect(await collect()).toBe("invalid");
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(0);
});
it("处理动作也须先核对公共标识、版本及记录时间", async () => {
	const evidence = example();
	evidence.actor.instanceId = null;
	evidence.receipt.kind = "acceptAsIs";
	evidence.action = { ...target, kind: "acceptAsIs", expectedRevision: "r1" };
	evidence.answers = [];
	const collect = () => collectCockpitRecord(storage, evidence.receipt.recordId, () => evidence);
	expect(await collect()).toBe("ignored");
	for (const at of [-1, 0.5, 8640000000000001]) {
		evidence.receipt.recordedAt = at;
		expect(await collect()).toBe("invalid");
	}
	evidence.receipt.recordedAt = 123;
	evidence.receipt.revision = " ";
	evidence.action.expectedRevision = " ";
	expect(await collect()).toBe("invalid");
	evidence.receipt.revision = "r1";
	evidence.action.expectedRevision = "r1";
	evidence.receipt.occurrenceId = " ";
	evidence.action.occurrenceId = " ";
	expect(await collect()).toBe("invalid");
});
it("图上评论校验版本、部件和归一化坐标，只有文字成为引文", async () => {
	const evidence = example();
	evidence.receipt.kind = "comment";
	evidence.answers = [];
	const collect = () => collectCockpitRecord(storage, "record", () => evidence);
	const comment = { ...target, kind: "comment" as const, expectedRevision: "r1", text: "加大这里的字号" };
	const point = { x: 0, y: 1 };
	evidence.action = { ...comment, point };
	expect(await collect()).toBe("invalid");
	evidence.action = { ...comment, point, partId: " " };
	expect(await collect()).toBe("invalid");
	evidence.receipt.revision = " ";
	evidence.action = { ...comment, point, partId: "image", expectedRevision: " " };
	expect(await collect()).toBe("invalid");
	evidence.receipt.revision = "r1";
	evidence.action = { ...comment, point, partId: "image", expectedRevision: "r2" };
	expect(await collect()).toBe("invalid");
	for (const x of [-1, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
		evidence.action = { ...comment, partId: "image", point: { x, y: 0.5 } };
		expect(await collect()).toBe("invalid");
		evidence.action = { ...comment, partId: "image", point: { x: 0.5, y: x } };
		expect(await collect()).toBe("invalid");
	}
	evidence.action = { ...comment, partId: "image", point };
	expect(await collect()).toBe("collected");
	expect(await collect()).toBe("duplicate");
	const { records } = await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory));
	expect(records).toMatchObject([
		{
			instanceId: "local",
			recordId: "record",
			commentTarget: { revision: "r1", partId: "image" },
			entries: [{ text: comment.text, composed: true }],
		},
	]);
	expect((await loadUtteranceIndex(storage)).utterances.map((u) => u.text)).toEqual([comment.text]);
});
it.each([false, true])("核对发送后的语音评论只按定稿取证，拼接状态 %s", async (composed) => {
	const evidence = example();
	const original = "更换标前";
	const text = composed ? "复制的描述。更换标签" : "更换标签";
	evidence.action = { ...target, kind: "comment", expectedRevision: "r1", text, voiceInput: { original, composed } };
	evidence.receipt.kind = "comment";
	evidence.answers = [];
	expect(await collectCockpitRecord(storage, "record", () => evidence)).toBe("collected");
	const { records } = await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory));
	const saved = browserRecordSchema.parse(records[0]);
	expect(saved.v).toBe(5);
	for (const v of [2, 3, 4]) expect(browserRecordSchema.safeParse({ ...saved, v }).success).toBe(false);
	const [utterance] = (await loadUtteranceIndex(storage)).utterances;
	expect(utterance).toMatchObject({ inputMethod: "voice", text });
	expect(verifyQuoteAgainstUtterance(utterance ?? null, original).verified).toBe(false);
	expect(verifyQuoteAgainstUtterance(utterance ?? null, text)).toMatchObject({
		verified: true,
		grade: composed ? "pasted_or_composed" : "typed",
	});
	expect((await readRecordLines(recordsPaths.decisionChanges(storage.rootDirectory))).records).toHaveLength(0);
});
it("只收评论原文，不把评论解释成选择、确认或新决定", async () => {
	const evidence = example();
	evidence.action = {
		...target,
		kind: "comment",
		expectedRevision: "r1",
		text: "稍后再聊",
		partId: "part",
		parentId: "parent",
	};
	evidence.receipt.kind = "comment";
	evidence.answers = [];
	await collectCockpitRecord(storage, "record", () => evidence);
	const { utterances } = await loadUtteranceIndex(storage);
	expect(utterances).toHaveLength(1);
	expect(utterances[0]).toMatchObject({ text: "稍后再聊", kind: "typed", question: null });
	expect(verifyQuoteAgainstUtterance(utterances[0] ?? null, "稍后再聊")).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
	});
	const { records } = await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory));
	expect(records[0]).toMatchObject({
		commentTarget: {
			itemId: "item",
			occurrenceId: "occurrence",
			revision: "r1",
			partId: "part",
			parentId: "parent",
			question: "原始问题",
		},
	});
	expect((await readRecordLines(recordsPaths.decisionChanges(storage.rootDirectory))).records).toHaveLength(0);
});
it("记录、修订、子问或选项不一致时不部分入账", async () => {
	const collect = (e: ReturnType<typeof example>) => collectCockpitRecord(storage, "record", () => e);
	const wrong = example();
	wrong.receipt.revision = "r2";
	await expect(collect(wrong)).resolves.toBe("invalid");
	const other = example();
	other.receipt.recordId = "other";
	await expect(collect(other)).resolves.toBe("invalid");
	const incomplete = example();
	incomplete.answers = incomplete.answers.slice(0, 1);
	await expect(collect(incomplete)).resolves.toBe("invalid");
	const altered = example();
	altered.answers[0].labels = ["今天"];
	await expect(collect(altered)).resolves.toBe("invalid");
	const sensitive = example();
	sensitive.answers[0].options[0].label = "周限还剩多少";
	await expect(collect(sensitive)).resolves.toBe("filtered");
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(0);
});

it.each(["recorded", "superseded"])("第一次读取为 %s，终端另答不改变已提交的原话", async (result) => {
	const e = example();
	e.receipt.result = result;
	const collect = () => collectCockpitRecord(storage, "record", () => e);
	expect(await collect()).toBe("collected");
	e.receipt.result = "superseded";
	expect(await collect()).toBe("duplicate");
	e.answers[0].question = "已换题";
	expect(await collect()).toBe("conflict");
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(2);
});

it("保留多选次序，拒绝重复选项号、空选项和无法定位的空题面", async () => {
	const e = example();
	const collect = () => collectCockpitRecord(storage, "record", () => e);
	if (e.action.kind !== "answer") throw new Error("测试数据无效");
	const q = e.answers[0];
	q.question = " ";
	expect(await collect()).toBe("invalid");
	q.question = "哪天";
	q.options = [
		{ optionId: "next", label: "今天" },
		{ optionId: "next", label: "明天" },
	];
	expect(await collect()).toBe("invalid");
	q.options = [
		{ optionId: "today", label: " " },
		{ optionId: "next", label: "明天" },
	];
	expect(await collect()).toBe("invalid");
	q.options = [
		{ optionId: "today", label: "今天" },
		{ optionId: "next", label: "明天" },
	];
	q.labels = ["明天", "今天"];
	e.action.orderedQuestionAnswers[0].selectedOptionIds = ["next", "today"];
	expect(await collect()).toBe("collected");
	expect((await loadUtteranceIndex(storage)).utterances[0].question?.selected).toEqual(["明天", "今天"]);
});
it("核对身份与归属后才区分处理动作。未知读取错误保留给宿主重试", async () => {
	const e = example();
	e.action = { ...target, kind: "hold", expectedRevision: "r1" };
	e.actor.instanceId = null;
	expect(await collectCockpitRecord(storage, "record", () => e)).toBe("invalid");
	e.receipt.kind = "hold";
	expect(await collectCockpitRecord(storage, "other", () => e)).toBe("invalid");
	await expect(
		collectCockpitRecord(storage, "record", () => {
			throw new Error("读取暂不可用");
		}),
	).rejects.toThrow("读取暂不可用");
});
it("过滤跨行问题、长选项后的附言和评论比例，整条不落盘", async () => {
	const e = example();
	const collect = () => collectCockpitRecord(storage, "record", () => e);
	if (e.action.kind !== "answer") throw new Error("测试数据无效");
	e.answers[0].question = "周限\n是多少";
	e.answers[0].options = [
		{ optionId: "other", label: "很长的选项".repeat(40) },
		{ optionId: "next", label: "明天" },
	];
	e.answers[0].text = "20%";
	e.action.orderedQuestionAnswers[0].freeformText = "20%";
	expect(await collect()).toBe("filtered");
	e.action = { ...target, kind: "comment", expectedRevision: "r1", text: "配额 20%" };
	e.receipt.kind = "comment";
	expect(await collect()).toBe("invalid");
	e.answers = [];
	expect(await collect()).toBe("filtered");
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(0);
});

it("同名选项按 ID 记录，重放时保留本人选择", async () => {
	const e = example();
	e.answers[0].options = [
		{ optionId: "today", label: "明天" },
		{ optionId: "next", label: "明天" },
	];
	expect(await collectCockpitRecord(storage, "record", () => e)).toBe("collected");
	const { records } = await readRecordLines(recordsPaths.browserSubmissions(storage.rootDirectory));
	expect(records[0]).toMatchObject({
		answerPrompt: "原始问题",
		entries: [{ question: { optionIds: ["today", "next"], selectedOptionIds: ["next"] } }, {}],
	});
});

it("旧版评论重读只按已有证据比对，既不补造上下文也不重复入账", async () => {
	await collectBrowserRecord(
		storage,
		{
			v: 2,
			instanceId: "local",
			recordId: "record",
			browserSessionId: "browser-session",
			recordedAt: 123,
			channel: "conversation",
			kind: "comment",
			entries: [{ text: "此前评论", composed: true }],
		},
		{ actor: "verified_browser", sessionId: "browser-session", rejectText: () => false },
	);
	const e = example();
	e.answers = [];
	e.action = { ...target, kind: "comment", text: "此前评论", expectedRevision: "r1" };
	e.receipt.kind = "comment";
	expect(await collectCockpitRecord(storage, "record", () => e)).toBe("duplicate");
	e.action.text = "修改";
	expect(await collectCockpitRecord(storage, "record", () => e)).toBe("conflict");
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
});

it.each(["用量 20%", "80% weekly limit", `限额${"示例".repeat(100)}40％`])(
	"合并总题与子题检查比例，拒绝 %s",
	async (title) => {
		const e = example();
		e.question = title;
		expect(await collectCockpitRecord(storage, "record", () => e)).toBe("filtered");
		expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(0);
	},
);
