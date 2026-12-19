import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	answerCurrentDecision,
	answerDecisionReferenceStanding,
	confirmDecisionVersion,
	type DecisionLedger,
	findUndistilledUtterances,
	loadDecisionLedger,
	proposeDecision,
	rebuildDecisionLedgerFile,
	reviseDecision,
	textMentionsDecisionReference,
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
	declareTaskUtteranceQuoteDependencies,
	describeUtteranceQuoteDependency,
	findPendingDecisionChanges,
	hasTaskIdDeclaredAnyDependency,
	loadTaskDecisionDependencies,
	prepareTaskUtteranceQuoteDependencies,
	projectTaskDecisionDependencies,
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

it("重新登记依据不能代替答复：旧版本没答复时拒绝，重放时也不被后来的登记盖掉", async () => {
	const first = await proposeDecision(storage, UTTERANCES, {
		content: WHOLE.text,
		strength: "stated_on_its_own",
		quotes: [quote(WHOLE, WHOLE.text)],
		recordedBy: null,
	});
	await declareTaskDecisionDependencies(storage, await ledger(), TASK, [`${first.decisionId}@1`]);
	// 同一个版本再登记一次是空操作，不多写记录。
	await declareTaskDecisionDependencies(storage, async () => await ledger(), TASK, [`${first.decisionId}@1`]);
	const dependenciesPath = recordsPaths.taskDecisionDependencies(directory);
	expect((await readRecordLines(dependenciesPath)).records).toHaveLength(1);

	await reviseDecision(storage, UTTERANCES, {
		decisionId: first.decisionId,
		content: REVISED.text,
		strength: "stated_on_its_own",
		quotes: [quote(REVISED, REVISED.text)],
		reason: "user_changed_decision",
		recordedBy: null,
	});
	// 被拦的卡（或补登记的编排方）重新登记新版本：拒绝，待答复的变更还在。
	await expect(
		declareTaskDecisionDependencies(storage, async () => await ledger(), TASK, [`${first.decisionId}@2`]),
	).rejects.toMatchObject({ code: "dependency_change_not_answered" });
	// 就算有这样一条登记记录落了盘（旧版本的程序写的、或手改的），重放时也不改这张卡依据的版本。
	await appendRecordLines(dependenciesPath, [
		{
			v: 1,
			recordType: "dependency_declared",
			task: TASK,
			decisionId: first.decisionId,
			version: 2,
			declaredAt: "2026-11-21T00:00:00.000Z",
		},
	]);
	const loaded = await loadTaskDecisionDependencies(storage);
	expect(loaded.dependencies).toEqual([{ task: TASK, decisionId: first.decisionId, version: 1 }]);
	expect(findPendingDecisionChanges(await ledger(), loaded.dependencies)).toHaveLength(1);
	// 答复之后依据换到新版本；这时再登记新版本是空操作。
	await answerDecisionChange(storage, ledger, {
		task: TASK,
		decisionId: first.decisionId,
		answering: { kind: "version", reference: `${first.decisionId}@2` },
		answer: "adapted",
		explanation: "改成了分页。",
	});
	await declareTaskDecisionDependencies(storage, async () => await ledger(), TASK, [`${first.decisionId}@2`]);
	expect((await loadTaskDecisionDependencies(storage)).dependencies).toEqual([
		{ task: TASK, decisionId: first.decisionId, version: 2 },
	]);
});

it("没有对应决定的要求登记成原话引文：要核验，不参与拦截，隐藏的不显示", async () => {
	const reject = () => null;
	await expect(
		declareTaskUtteranceQuoteDependencies(
			storage,
			UTTERANCES,
			TASK,
			[{ utteranceId: LONG.utteranceId, quoteText: "而是每个项目各有出口" }],
			reject,
		),
	).rejects.toMatchObject({ code: "quote_not_verified" });
	const shown = await declareTaskUtteranceQuoteDependencies(
		storage,
		UTTERANCES,
		TASK,
		[
			// 只给消息号也行，落盘的是完整编号。
			{ utteranceId: LONG.messageId, quoteText: "而是每个项目各有入口" },
			{ utteranceId: WHOLE.utteranceId, quoteText: WHOLE.text, hidden: true },
		],
		reject,
	);
	expect(shown[0]).toContain("而是每个项目各有入口");
	expect(shown[1]).toContain("引文未显示");
	expect(shown[1]).not.toContain(WHOLE.text);
	const loaded = await loadTaskDecisionDependencies(storage);
	expect(loaded.dependencies).toEqual([]);
	expect(loaded.quoteDependencies.map((dependency) => dependency.utteranceId)).toEqual([
		LONG.utteranceId,
		WHOLE.utteranceId,
	]);
	expect(
		loaded.quoteDependencies.map((entry) => describeUtteranceQuoteDependency(entry, UTTERANCES))[1],
	).not.toContain(WHOLE.text);
	// 原话不会变：只登记了原话的卡没有待答复的变更。
	expect(findPendingDecisionChanges(await ledger(), loaded.dependencies)).toEqual([]);
});

it("确认必须引用用户的整条话，而且是键入的：否定截成肯定、粘贴来的「可以」都不算", async () => {
	const NEGATION = utterance("6", "不可以，这条不对。");
	const PASTED_ACK = utterance("7", "可以", { spans: [{ start: 0, end: 2, kind: "pasted_or_composed" }] });
	const utterances = [...UTTERANCES, NEGATION, PASTED_ACK];
	const proposed = await proposeDecision(storage, utterances, {
		content: "每个项目各有入口，不设统一入口",
		strength: "stated_on_its_own",
		quotes: [quote(LONG, "而是每个项目各有入口")],
		recordedBy: null,
	});
	const asked = { messageId: "assistant-1", text: `${proposed.decisionId}@1：每个项目各有入口。可以吗？` };
	await expect(
		confirmDecisionVersion(storage, utterances, {
			reference: proposed,
			utteranceId: NEGATION.utteranceId,
			quoteText: "可以",
			repliedToAssistantMessage: asked,
			recordedBy: null,
		}),
	).rejects.toMatchObject({ code: "confirmation_must_quote_whole_utterance" });
	await expect(
		confirmDecisionVersion(storage, utterances, {
			reference: proposed,
			utteranceId: PASTED_ACK.utteranceId,
			quoteText: PASTED_ACK.text,
			repliedToAssistantMessage: asked,
			recordedBy: null,
		}),
	).rejects.toMatchObject({ code: "confirmation_must_be_typed" });
	expect(answerCurrentDecision(await ledger(utterances), proposed.decisionId)?.current.status).toBe("未核对");
	// 就算有一条截出来的确认记录落了盘，重放时也不让决定变成有效。
	await appendRecordLines(recordsPaths.decisionChanges(directory), [
		{
			v: 1,
			recordType: "decision_confirmation",
			decisionId: proposed.decisionId,
			version: 1,
			quote: quote(NEGATION, "可以"),
			repliedTo: { kind: "assistant_message", messageId: "assistant-1" },
			recordedBy: null,
			recordedAt: "2026-11-21T00:00:00.000Z",
		},
	]);
	expect(answerCurrentDecision(await ledger(utterances), proposed.decisionId)?.current.status).toBe("未核对");
});

it("引用的版本号不能被更长的版本号冒充：问的是 @10，不能拿来确认 @1", async () => {
	expect(textMentionsDecisionReference("D-7k2m@10 可以吗？", "D-7k2m@1")).toBe(false);
	expect(textMentionsDecisionReference("D-7k2m@10 和 D-7k2m@1 都可以吗？", "D-7k2m@1")).toBe(true);
	expect(textMentionsDecisionReference("按 D-7k2m@1。", "D-7k2m@1")).toBe(true);
	const proposed = await proposeDecision(storage, UTTERANCES, {
		content: "每个项目各有入口，不设统一入口",
		strength: "stated_on_its_own",
		quotes: [quote(LONG, "而是每个项目各有入口")],
		recordedBy: null,
	});
	await expect(
		confirmDecisionVersion(storage, UTTERANCES, {
			reference: proposed,
			utteranceId: ACK.utteranceId,
			quoteText: ACK.text,
			repliedToAssistantMessage: { messageId: "assistant-1", text: `${proposed.decisionId}@10 可以吗？` },
			recordedBy: null,
		}),
	).rejects.toMatchObject({ code: "confirmation_not_about_this_reference" });
});

it("只给消息号登记的确认，落盘的是完整的原话编号：同一句话确认两条决定仍然认得出", async () => {
	const propose = async () =>
		await proposeDecision(storage, UTTERANCES, {
			content: "每个项目各有入口，不设统一入口",
			strength: "stated_on_its_own",
			quotes: [quote(LONG, "而是每个项目各有入口")],
			recordedBy: null,
		});
	const first = await propose();
	const second = await propose();
	const asked = { messageId: "assistant-1", text: `${first.decisionId}@1 和 ${second.decisionId}@1 可以吗？` };
	await confirmDecisionVersion(storage, UTTERANCES, {
		reference: first,
		utteranceId: ACK.utteranceId,
		quoteText: ACK.text,
		repliedToAssistantMessage: asked,
		recordedBy: null,
	});
	await confirmDecisionVersion(storage, UTTERANCES, {
		reference: second,
		// 这一次只给了消息号。
		utteranceId: ACK.messageId,
		quoteText: ACK.text,
		repliedToAssistantMessage: asked,
		recordedBy: null,
	});
	const current = await ledger();
	for (const reference of [first, second])
		expect(answerCurrentDecision(current, reference.decisionId)?.current.status).toBe("未核对");
});

it("还没提炼的最新原话：每个会话以被决定引用过的最晚那句为界，之后说的都带上", async () => {
	const OTHER_SESSION = "22222222-2222-4222-8222-222222222222";
	const earlier = utterance("11", "先看一下导出。", { utteredAt: "2026-11-20T09:00:00.000Z" });
	const quoted = utterance("12", "导出一律用流式。", { utteredAt: "2026-11-20T10:00:00.000Z" });
	const later = utterance("13", "等等，导出还是分页吧。", { utteredAt: "2026-11-20T11:00:00.000Z" });
	const otherSession = utterance("14", "顺便把日志也加上。", {
		utteredAt: "2026-11-20T08:00:00.000Z",
		nativeSessionId: OTHER_SESSION,
		utteranceId: `claude:${OTHER_SESSION}#aaaaaaaa-aaaa-4aaa-8aaa-000000000014`,
	});
	const utterances = [earlier, quoted, later, otherSession];
	// 还没有任何决定：全都没提炼，按时间新的在前，只给最新的几条。
	expect(await findUndistilledUtterances(storage, utterances, 2)).toMatchObject({
		total: 4,
		latest: [{ utteranceId: later.utteranceId }, { utteranceId: quoted.utteranceId }],
	});
	await proposeDecision(storage, utterances, {
		content: quoted.text,
		strength: "stated_on_its_own",
		quotes: [quote(quoted, quoted.text)],
		recordedBy: null,
	});
	// 引用过 10 点那句之后：同一会话里更早的算提炼过了，之后的那句改口还没提炼；别的会话没人看过，仍然带上。
	const undistilled = await findUndistilledUtterances(storage, utterances, 5);
	expect(undistilled.latest.map((entry) => entry.utteranceId)).toEqual([later.utteranceId, otherSession.utteranceId]);
});

it("用户在顺带提到额度状况的那句话里撤回或确认：照常登记，引文自动按隐藏记，不显示", async () => {
	const WITHDRAW_WITH_STATUS = utterance("21", "额度不多了。导出这条不要了。");
	const ACK_WITH_STATUS = utterance("22", "可以，额度快用完了也照这个办。");
	const utterances = [...UTTERANCES, WITHDRAW_WITH_STATUS, ACK_WITH_STATUS];
	const propose = async () =>
		await proposeDecision(storage, utterances, {
			content: "每个项目各有入口，不设统一入口",
			strength: "stated_on_its_own",
			quotes: [quote(LONG, "而是每个项目各有入口")],
			recordedBy: null,
		});
	const confirmed = await propose();
	await confirmDecisionVersion(storage, utterances, {
		reference: confirmed,
		utteranceId: ACK_WITH_STATUS.utteranceId,
		quoteText: ACK_WITH_STATUS.text,
		repliedToAssistantMessage: { messageId: "assistant-1", text: `${confirmed.decisionId}@1 可以吗？` },
		recordedBy: null,
	});
	const confirmedView = answerCurrentDecision(await ledger(utterances), confirmed.decisionId)?.current;
	expect(confirmedView?.status).toBe("有效");
	expect(JSON.stringify(confirmedView?.confirmations)).not.toContain("额度");

	const withdrawn = await propose();
	await withdrawDecision(storage, utterances, {
		decisionId: withdrawn.decisionId,
		utteranceId: WITHDRAW_WITH_STATUS.utteranceId,
		quoteText: "导出这条不要了。",
		recordedBy: null,
	});
	const after = await ledger(utterances);
	expect(answerDecisionReferenceStanding(after, `${withdrawn.decisionId}@1`).answer).toBe("已撤回");
	const withdrawal = after.decisions.find((decision) => decision.decisionId === withdrawn.decisionId)?.withdrawal;
	expect(withdrawal?.quote).toMatchObject({ hidden: true, verified: true });
	expect(withdrawal?.quote.sourceQuote).not.toContain("导出这条不要了");
	// 旧索引里还有仅由看板数字扫描器识别的引文。
	const old = utterance("23", "周限 30%，撤回。");
	const legacyDecision = await propose();
	await withdrawDecision(storage, [...utterances, old], {
		decisionId: legacyDecision.decisionId,
		utteranceId: old.utteranceId,
		quoteText: old.text,
		rejectFreeText: (text) => (text.includes("30%") ? "含额度数字" : null),
		recordedBy: null,
	});
	const replayed = await ledger([...utterances, old]);
	expect(
		replayed.decisions.find((entry) => entry.decisionId === legacyDecision.decisionId)?.withdrawal?.quote,
	).toMatchObject({ hidden: true, verified: true, quoteText: "" });
	// 提议和修订时不替人隐藏：登记的人还得另想内容的措辞，所以拒绝并提示。
	await expect(
		proposeDecision(storage, utterances, {
			content: "导出不做了",
			strength: "stated_on_its_own",
			quotes: [quote(WITHDRAW_WITH_STATUS, "导出这条不要了。")],
			recordedBy: null,
		}),
	).rejects.toMatchObject({ code: "content_rejected" });
});

it("还没提炼的原话：一次作答拆出的几道题时间相同，引用了一道不等于看过另一道；时间按数值比", async () => {
	const at = "2026-11-20T10:00:00.000Z";
	const firstAnswer = utterance("31", "流式", { utteredAt: at, kind: "option_answer" });
	const secondAnswer = utterance("32", "每页一千条", { utteredAt: at, kind: "option_answer" });
	// 同一秒，一条带毫秒、一条不带：按字符串比会把更早的整秒排到后面。
	const earlierWholeSecond = utterance("33", "先看一下。", { utteredAt: "2026-11-20T09:59:59Z" });
	const utterances = [firstAnswer, secondAnswer, earlierWholeSecond];
	await proposeDecision(storage, utterances, {
		content: "导出用流式",
		strength: "agent_summary",
		quotes: [quote(firstAnswer, firstAnswer.text)],
		recordedBy: null,
	});
	const undistilled = await findUndistilledUtterances(storage, utterances, 5);
	expect(undistilled.latest.map((entry) => entry.utteranceId)).toEqual([secondAnswer.utteranceId]);
});

it("同时登记决定和原话：原话那一半先只核验，决定那一半没过就什么都不写；补登记成隐藏的从此不显示", async () => {
	const reject = () => null;
	const prepared = prepareTaskUtteranceQuoteDependencies(
		storage,
		UTTERANCES,
		TASK,
		[{ utteranceId: LONG.utteranceId, quoteText: "而是每个项目各有入口" }],
		reject,
	);
	expect(prepared.shown[0]).toContain("而是每个项目各有入口");
	// 决定那一半失败（引用不存在）：没人调用 write，记录里什么都没有。
	await expect(
		declareTaskDecisionDependencies(storage, async () => await ledger(), TASK, ["D-zzzz@1"]),
	).rejects.toMatchObject({ code: "dependency_reference_not_current" });
	expect((await loadTaskDecisionDependencies(storage)).quoteDependencies).toEqual([]);
	// 没有要登记的决定时什么都不写，也不留「登记过」的标记。
	await declareTaskDecisionDependencies(storage, async () => await ledger(), TASK, []);
	expect(await hasTaskIdDeclaredAnyDependency(directory, TASK.taskId)).toBe(false);
	await prepared.write();
	expect((await loadTaskDecisionDependencies(storage)).quoteDependencies).toHaveLength(1);
	// 同一段引文后来补登记成隐藏的：隐藏只进不退。
	await declareTaskUtteranceQuoteDependencies(
		storage,
		UTTERANCES,
		TASK,
		[{ utteranceId: LONG.utteranceId, quoteText: "而是每个项目各有入口", hidden: true }],
		reject,
	);
	const loaded = await loadTaskDecisionDependencies(storage);
	expect(loaded.quoteDependencies).toHaveLength(1);
	expect(describeUtteranceQuoteDependency(loaded.quoteDependencies[0] as never, UTTERANCES)).not.toContain(
		"而是每个项目各有入口",
	);
});

it("依据记录里没被采信的记录：只让那一对「卡 + 决定」说不准，之后有被采信的记录就不算", () => {
	const declared = (version: number) => ({
		v: 1,
		recordType: "dependency_declared",
		task: TASK,
		decisionId: "D-aaaa",
		version,
		declaredAt: "2026-11-20T00:00:00.000Z",
	});
	const answered = (fromVersion: number, toVersion: number | null) => ({
		v: 1,
		recordType: "dependency_change_answered",
		task: TASK,
		decisionId: "D-aaaa",
		fromVersion,
		toVersion,
		answer: "adapted",
		explanation: "改了。",
		answeredAt: "2026-11-21T00:00:00.000Z",
	});
	// 答复的起点对不上卡现在依据的版本：这条不采信，这一对说不准。
	const mismatched = projectTaskDecisionDependencies([declared(1), answered(2, 3)]);
	const unresolved = [{ taskId: TASK.taskId, taskCreatedAt: TASK.taskCreatedAt, decisionId: "D-aaaa" }];
	expect(mismatched.unsettledTaskDecisionPairs).toEqual(unresolved);
	// 重复登记、另一个同号卡的登记都不能清除这张卡的异常。
	const reused = { ...declared(1), task: { ...TASK, taskCreatedAt: TASK.taskCreatedAt + 1 } };
	for (const records of [
		[declared(1), answered(2, 3), declared(1), reused],
		[declared(1), declared(2)],
		[answered(1, null)],
		[declared(1), answered(2, 1)],
		[declared(2), answered(2, 1)],
	])
		expect(projectTaskDecisionDependencies(records).unsettledTaskDecisionPairs).toEqual(unresolved);
	expect(projectTaskDecisionDependencies([declared(1), answered(1, null), answered(1, null)])).toMatchObject({
		skippedRecordCount: 0,
		unsettledTaskDecisionPairs: [],
	});
	// 之后有一条被采信的答复：恢复正常。
	expect(projectTaskDecisionDependencies([declared(1), answered(2, 3), answered(1, 2)])).toMatchObject({
		dependencies: [{ decisionId: "D-aaaa", version: 2 }],
		unsettledTaskDecisionPairs: [],
	});
	// 同一个答复记了两遍：不算。
	expect(projectTaskDecisionDependencies([declared(1), answered(1, 2), answered(1, 2)])).toMatchObject({
		skippedRecordCount: 0,
		unsettledTaskDecisionPairs: [],
	});
	// 看不出是哪张卡的坏记录单独计数。
	expect(projectTaskDecisionDependencies([{ v: 1, recordType: "dependency_declared" }])).toMatchObject({
		unattributableRecordCount: 1,
	});
});
