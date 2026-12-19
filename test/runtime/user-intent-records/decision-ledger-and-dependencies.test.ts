import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	answerCurrentDecision,
	answerDecisionReferenceStanding,
	confirmDecisionVersion,
	type DecisionLedger,
	loadDecisionLedger,
	proposeDecision,
	rebuildDecisionLedgerFile,
	reviseDecision,
	withdrawDecision,
} from "../../../src/user-intent-records/decision-ledger";
import {
	appendRecordLines,
	createRecordsStorage,
	type RecordsStorage,
	readRecordLines,
	recordsPaths,
	withRecordsFileLock,
} from "../../../src/user-intent-records/records-storage";
import {
	answerDecisionChange,
	answerWhoDependsOnDecision,
	declareTaskDecisionDependencies,
	findPendingDecisionChanges,
	hasTaskIdDeclaredAnyDependency,
	loadTaskDecisionDependencies,
} from "../../../src/user-intent-records/task-decision-dependencies";
import { sha256Hex, type UtteranceRecord } from "../../../src/user-intent-records/utterance-index";

let directory = "";
let storage: RecordsStorage;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "user-intent-records-"));
	storage = createRecordsStorage(directory);
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

const SESSION = "11111111-1111-4111-8111-111111111111";

function utterance(messageSuffix: string, text: string, overrides: Partial<UtteranceRecord> = {}): UtteranceRecord {
	const messageId = `aaaaaaaa-aaaa-4aaa-8aaa-${messageSuffix.padStart(12, "0")}`;
	return {
		v: 1,
		recordType: "utterance",
		utteranceId: `claude:${SESSION}#${messageId}`,
		device: "device-a",
		agent: "claude",
		nativeSessionId: SESSION,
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
		transcript: { path: "/fixture/transcript.jsonl", startLine: 1 },
		redactionPolicyVersion: "test",
		classifierVersion: 1,
		collectedAt: "2026-11-20T10:00:01.000Z",
		...overrides,
	};
}

const WHOLE = utterance("1", "导出一律用流式。");
const LONG = utterance("2", "希望能有一个统一入口；不，不是这样，而是每个项目各有入口。");
const REVISED = utterance("3", "导出改成分页，每页一千条。");
const ACK = utterance("4", "可");
const WITHDRAW = utterance("5", "导出这条不要了。");
const UTTERANCES = [WHOLE, LONG, REVISED, ACK, WITHDRAW];

function quote(source: UtteranceRecord, quoteText: string) {
	return { source: "utterance_index" as const, utteranceId: source.utteranceId, quoteText };
}

async function ledger(utterances: readonly UtteranceRecord[] = UTTERANCES): Promise<DecisionLedger> {
	return await loadDecisionLedger(storage, utterances);
}

const TASK = { workspaceId: "ws", taskId: "t0001", taskCreatedAt: 1_700_000_000_000 };

it("引文必须是原话的精确片段：改一个字就拒绝，什么都不写", async () => {
	await expect(
		proposeDecision(storage, UTTERANCES, {
			content: "导出一律用流式",
			strength: "stated_on_its_own",
			quotes: [quote(WHOLE, "导出一律用流式！")],
			recordedBy: null,
		}),
	).rejects.toMatchObject({ code: "quote_not_verified" });
	expect((await readRecordLines(recordsPaths.decisionChanges(directory))).records).toEqual([]);
});

it("内容就是用户键入的整条原话才直接有效；截出来的半句只是引文已核对", async () => {
	const whole = await proposeDecision(storage, UTTERANCES, {
		content: "导出一律用流式。",
		strength: "stated_on_its_own",
		quotes: [quote(WHOLE, "导出一律用流式。")],
		recordedBy: null,
	});
	const half = await proposeDecision(storage, UTTERANCES, {
		content: "希望能有一个统一入口",
		strength: "stated_on_its_own",
		quotes: [quote(LONG, "希望能有一个统一入口")],
		recordedBy: null,
	});
	const current = await ledger();
	expect(answerCurrentDecision(current, whole.decisionId)?.current).toMatchObject({
		status: "有效",
		statusBasis: "内容就是用户键入的整条原话",
	});
	const halfView = answerCurrentDecision(current, half.decisionId)?.current;
	expect(halfView?.status).toBe("未核对");
	expect(halfView?.quotes[0]).toMatchObject({ verified: true, isWholeUtterance: false });
	expect(halfView?.quotes[0]?.sourceQuote).toBe(
		`device-a 2026-11-20T10:00:00Z ${LONG.utteranceId} 「希望能有一个统一入口」`,
	);
});

it("整批放行、顺带提及、agent 归纳只是线索：引文再真也不会变成有效", async () => {
	const clue = await proposeDecision(storage, UTTERANCES, {
		content: "导出一律用流式。",
		strength: "batch_approval",
		quotes: [quote(WHOLE, "导出一律用流式。")],
		recordedBy: null,
	});
	expect(answerCurrentDecision(await ledger(), clue.decisionId)?.current).toMatchObject({
		status: "未核对",
		strength: "batch_approval",
	});
});

it("粘贴进来的整条原话能建决定，但不能自动有效", async () => {
	const pasted = utterance("6", "贴进来的一整段。", { spans: [{ start: 0, end: 8, kind: "pasted_or_composed" }] });
	const reference = await proposeDecision(storage, [pasted], {
		content: "贴进来的一整段。",
		strength: "stated_on_its_own",
		quotes: [quote(pasted, "贴进来的一整段。")],
		recordedBy: null,
	});
	expect(answerCurrentDecision(await ledger([pasted]), reference.decisionId)?.current.status).toBe("未核对");
});

it("用户确认要回答的正是这个引用；同一句话确认了多条的不算", async () => {
	const propose = async () =>
		await proposeDecision(storage, UTTERANCES, {
			content: "每个项目各有入口，不设统一入口",
			strength: "stated_on_its_own",
			quotes: [quote(LONG, "而是每个项目各有入口")],
			recordedBy: null,
		});
	const first = await propose();
	const firstReference = `${first.decisionId}@1`;
	await expect(
		confirmDecisionVersion(storage, UTTERANCES, {
			reference: first,
			utteranceId: ACK.utteranceId,
			quoteText: "可",
			repliedToAssistantMessage: { messageId: "assistant-1", text: "另一道题：要不要加缓存？" },
			recordedBy: null,
		}),
	).rejects.toMatchObject({ code: "confirmation_not_about_this_reference" });
	await confirmDecisionVersion(storage, UTTERANCES, {
		reference: first,
		utteranceId: ACK.utteranceId,
		quoteText: "可",
		repliedToAssistantMessage: { messageId: "assistant-2", text: `${firstReference}：每个项目各有入口。可以吗？` },
		recordedBy: null,
	});
	expect(answerCurrentDecision(await ledger(), first.decisionId)?.current.status).toBe("有效");

	const second = await propose();
	await confirmDecisionVersion(storage, UTTERANCES, {
		reference: second,
		utteranceId: ACK.utteranceId,
		quoteText: "可",
		repliedToAssistantMessage: {
			messageId: "assistant-2",
			text: `${firstReference} 和 ${second.decisionId}@1 都按建议做，可以吗？`,
		},
		recordedBy: null,
	});
	const current = await ledger();
	for (const reference of [first, second]) {
		const view = answerCurrentDecision(current, reference.decisionId)?.current;
		expect(view?.status).toBe("未核对");
		expect(view?.confirmations[0]?.sharedWithOtherDecisionCount).toBe(1);
	}
});

it("选项作答：内容就是用户选的选项时有效", async () => {
	const answer = utterance("7", "流式", {
		kind: "option_answer",
		channel: "structured_question",
		question: { text: "导出用哪种做法？", header: null, options: ["流式", "分页"], selected: ["流式"], note: null },
	});
	const reference = await proposeDecision(storage, [answer], {
		content: "流式",
		strength: "chosen_by_user",
		quotes: [quote(answer, "流式")],
		recordedBy: null,
	});
	expect(answerCurrentDecision(await ledger([answer]), reference.decisionId)?.current).toMatchObject({
		status: "有效",
		statusBasis: "内容就是用户亲自选的选项",
	});
});

it("三问答、改口、撤回，以及删掉台账后重建编号和版本不变", async () => {
	const first = await proposeDecision(storage, UTTERANCES, {
		content: "导出一律用流式。",
		strength: "stated_on_its_own",
		quotes: [quote(WHOLE, "导出一律用流式。")],
		recordedBy: null,
	});
	const firstReference = `${first.decisionId}@1`;
	expect(first.decisionId).toMatch(/^D-[0-9a-z]{4}$/u);
	await declareTaskDecisionDependencies(storage, await ledger(), TASK, [firstReference]);
	expect(await hasTaskIdDeclaredAnyDependency(directory, TASK.taskId)).toBe(true);
	expect(await hasTaskIdDeclaredAnyDependency(directory, "t9999")).toBe(false);

	const second = await reviseDecision(storage, UTTERANCES, {
		decisionId: first.decisionId,
		content: "导出改成分页，每页一千条。",
		strength: "stated_on_its_own",
		quotes: [quote(REVISED, "导出改成分页，每页一千条。")],
		reason: "user_changed_decision",
		recordedBy: null,
	});
	expect(second).toEqual({ decisionId: first.decisionId, version: 2 });
	let current = await ledger();
	expect(answerDecisionReferenceStanding(current, firstReference)).toEqual({
		answer: "已被取代",
		reference: firstReference,
		currentReference: `${first.decisionId}@2`,
	});
	expect(answerDecisionReferenceStanding(current, `${first.decisionId}@2`)).toMatchObject({ answer: "仍是当前版本" });
	expect(answerDecisionReferenceStanding(current, "D-zzzz@1")).toMatchObject({ answer: "没有这条" });
	expect(answerDecisionReferenceStanding(current, first.decisionId)).toMatchObject({ answer: "没有这条" });
	expect(answerCurrentDecision(current, first.decisionId)?.current.content).toBe("导出改成分页，每页一千条。");
	const { dependencies } = await loadTaskDecisionDependencies(storage);
	expect(answerWhoDependsOnDecision(dependencies, first.decisionId)).toEqual([
		{ task: TASK, decisionId: first.decisionId, version: 1 },
	]);

	// 已被取代的引用不能再登记为依据。
	await expect(declareTaskDecisionDependencies(storage, current, TASK, [firstReference])).rejects.toMatchObject({
		code: "dependency_reference_not_current",
	});

	const before = JSON.stringify(current.decisions);
	await rm(recordsPaths.decisionLedger(directory), { force: true });
	const rebuilt = await rebuildDecisionLedgerFile(storage, UTTERANCES);
	expect(JSON.stringify(rebuilt.decisions)).toBe(before);
	expect(JSON.parse(await readFile(recordsPaths.decisionLedger(directory), "utf8")).decisions).toHaveLength(1);

	await withdrawDecision(storage, UTTERANCES, {
		decisionId: first.decisionId,
		utteranceId: WITHDRAW.utteranceId,
		quoteText: "导出这条不要了。",
		recordedBy: null,
	});
	current = await ledger();
	expect(answerDecisionReferenceStanding(current, `${first.decisionId}@2`)).toEqual({
		answer: "已撤回",
		reference: `${first.decisionId}@2`,
	});
	await expect(
		reviseDecision(storage, UTTERANCES, {
			decisionId: first.decisionId,
			content: "导出一律用流式。",
			strength: "stated_on_its_own",
			quotes: [quote(WHOLE, "导出一律用流式。")],
			reason: "user_changed_decision",
			recordedBy: null,
		}),
	).rejects.toMatchObject({ code: "decision_withdrawn" });
});

it("卡的答复必须答的是现状：答 @2 时已经出了 @3 不算；撤回不产生新版本也认得出", async () => {
	const first = await proposeDecision(storage, UTTERANCES, {
		content: "导出一律用流式。",
		strength: "stated_on_its_own",
		quotes: [quote(WHOLE, "导出一律用流式。")],
		recordedBy: null,
	});
	await declareTaskDecisionDependencies(storage, await ledger(), TASK, [`${first.decisionId}@1`]);
	const revise = async (source: UtteranceRecord) =>
		await reviseDecision(storage, UTTERANCES, {
			decisionId: first.decisionId,
			content: source.text,
			strength: "stated_on_its_own",
			quotes: [quote(source, source.text)],
			reason: "user_changed_decision",
			recordedBy: null,
		});
	await revise(REVISED);
	const pendingOf = async () =>
		findPendingDecisionChanges(await ledger(), (await loadTaskDecisionDependencies(storage)).dependencies);
	expect(await pendingOf()).toMatchObject([
		{
			dependedReference: `${first.decisionId}@1`,
			change: { kind: "superseded", currentReference: `${first.decisionId}@2` },
		},
	]);
	await revise(LONG);
	const answer = async (answering: Parameters<typeof answerDecisionChange>[2]["answering"]) =>
		await answerDecisionChange(storage, ledger, {
			task: TASK,
			decisionId: first.decisionId,
			answering,
			answer: "not_affected",
			explanation: "这张卡不碰导出。",
		});
	await expect(answer({ kind: "version", reference: `${first.decisionId}@2` })).rejects.toMatchObject({
		code: "answer_is_about_an_outdated_state",
	});
	expect(await pendingOf()).toHaveLength(1);
	expect(await answer({ kind: "version", reference: `${first.decisionId}@3` })).toEqual({
		nowDependsOn: `${first.decisionId}@3`,
	});
	expect(await pendingOf()).toEqual([]);

	await withdrawDecision(storage, UTTERANCES, {
		decisionId: first.decisionId,
		utteranceId: WITHDRAW.utteranceId,
		quoteText: "导出这条不要了。",
		recordedBy: null,
	});
	expect(await pendingOf()).toMatchObject([
		{ dependedReference: `${first.decisionId}@3`, change: { kind: "withdrawn" } },
	]);
	await expect(answer({ kind: "version", reference: `${first.decisionId}@3` })).rejects.toMatchObject({
		code: "answer_is_about_an_outdated_state",
	});
	expect(await answer({ kind: "withdrawn" })).toEqual({ nowDependsOn: null });
	expect(await pendingOf()).toEqual([]);
	// 卡号重用：同号但建卡时间不同的卡不继承旧卡的依赖。
	await expect(
		answerDecisionChange(storage, ledger, {
			task: { ...TASK, taskCreatedAt: 2 },
			decisionId: first.decisionId,
			answering: { kind: "withdrawn" },
			answer: "not_affected",
			explanation: "不相关。",
		}),
	).rejects.toMatchObject({ code: "no_pending_decision_change" });
});

it("一条原话从索引里撤掉后，靠它才有效的决定回到未核对", async () => {
	const reference = await proposeDecision(storage, UTTERANCES, {
		content: "导出一律用流式。",
		strength: "stated_on_its_own",
		quotes: [quote(WHOLE, "导出一律用流式。")],
		recordedBy: null,
	});
	expect(answerCurrentDecision(await ledger(), reference.decisionId)?.current.status).toBe("有效");
	const withoutIt = UTTERANCES.filter((candidate) => candidate !== WHOLE);
	expect(answerCurrentDecision(await ledger(withoutIt), reference.decisionId)?.current).toMatchObject({
		status: "未核对",
		statusBasis: "引文没有一条核验通过",
	});
});

it("多个写入者同时追加不坏文件；崩在半行的残行被隔开并计数", async () => {
	const path = join(directory, "concurrent.jsonl");
	await Promise.all(
		Array.from({ length: 40 }, (_, writer) => appendRecordLines(path, [{ writer, payload: "x".repeat(2000) }])),
	);
	await writeFile(path, `${await readFile(path, "utf8")}{"writer":"crashed","payl`, "utf8");
	await appendRecordLines(path, [{ writer: "after-crash" }]);
	const read = await readRecordLines(path);
	expect(read.unreadableLineCount).toBe(1);
	expect(read.records).toHaveLength(41);
	expect(read.records.at(-1)).toEqual({ writer: "after-crash" });
});

it("同时提议的决定各拿到不同的编号；锁文件的持有者不在了会被接管", async () => {
	const references = await Promise.all(
		Array.from({ length: 12 }, () =>
			proposeDecision(storage, UTTERANCES, {
				content: "导出一律用流式。",
				strength: "stated_on_its_own",
				quotes: [quote(WHOLE, "导出一律用流式。")],
				recordedBy: null,
			}),
		),
	);
	expect(new Set(references.map((reference) => reference.decisionId)).size).toBe(12);
	expect((await ledger()).skippedChangeRecordCount).toBe(0);
	const target = join(directory, "stale-lock-target.jsonl");
	await writeFile(`${target}.lock`, JSON.stringify({ pid: 2_147_483_646, acquiredAt: Date.now() }), "utf8");
	expect(await withRecordsFileLock(target, async () => "ran")).toBe("ran");
});
