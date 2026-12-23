import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type LocalAuthority, LocalControl } from "../../../src/chair/local";
import { trialAction } from "../../../src/chair/trial-contract";
import { trialStorage } from "../../../src/chief-of-staff/board-port";
import { loadDecisionLedger } from "../../../src/user-intent-records/decision-ledger";
import { createKanbanHostAccess } from "../../../src/user-intent-records/kanban-host-access";
import { createRecordsStorage, writeJsonFileAtomic } from "../../../src/user-intent-records/records-storage";
import { declareTaskDecisionDependencies } from "../../../src/user-intent-records/task-decision-dependencies";
import { loadUtteranceIndex } from "../../../src/user-intent-records/utterance-index";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "trial-choice-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const instanceId = "synthetic";
const proposal = "将展签按展厅编号排序。";
async function setup() {
	const storage = createRecordsStorage(join(root, "intent"));
	const { board } = await trialStorage(root, instanceId, storage.rootDirectory, false);
	const delegationId = randomUUID();
	const task = { workspaceId: "gallery", taskId: "labels", taskCreatedAt: 1 };
	const revisionAttempted = vi.fn(async () => true);
	const authority: LocalAuthority = {
		instanceId,
		grantId: randomUUID(),
		listener: randomUUID(),
		withGrant: (action) => action(),
		ownerAvailable: async () => true,
		verifyTask: async (id, target) => id === delegationId && target.taskCreatedAt === task.taskCreatedAt,
		verifyReporter: async () => null,
		reject: () => false,
		initialReceived: async () => false,
		revisionAttempted,
		host: createKanbanHostAccess({
			sendProgramMessage: async () => {
				throw new Error("不投递");
			},
			describeNativeAcceptance: () => null,
			queryTaskCreatorCategory: async () => null,
		}),
	};
	const restart = () => new LocalControl(storage, authority, 2000, root);
	const control = restart();
	const read = async () => loadDecisionLedger(storage, (await loadUtteranceIndex(storage)).utterances);
	async function message(text: string, expected: string | null) {
		const inputId = randomUUID();
		const recordedAt = Date.now();
		await board.record({
			inputId,
			text,
			browserSessionId: "desktop",
			composed: !!expected,
			inputStatus: "received",
			recordedAt,
		});
		await control.reserve(inputId, text, expected, recordedAt);
		return inputId;
	}
	const initial = "展签依作品名排列。";
	const id = await message(initial, null);
	const expected = await control.apply(id, initial, { kind: "issue", quote: initial }, instanceId);
	if (!expected) throw new Error("缺少初始决定");
	await declareTaskDecisionDependencies(storage, read, task, [expected]);
	await control.bind(delegationId, task, expected);
	const ask = async (text: string) => {
		const input = await message(text, expected);
		await control.apply(input, text, { kind: "clarify" }, instanceId);
		const selection = randomUUID();
		const choose = (accept: boolean, key: string = selection) =>
			control.confirmChange(input, text, expected, proposal, key, "phone", accept);
		return { input, selection, choose };
	};
	return { ask, read, control, storage, delegationId, authority, restart, revisionAttempted };
}

it("确认请求不能自报答案、会话或新要求，也不能借用重核入口", () => {
	const request = {
		action: "confirmChange",
		inputId: randomUUID(),
		revision: randomUUID(),
		selectionId: randomUUID(),
	};
	expect(trialAction.parse(request)).toEqual(request);
	expect(trialAction.safeParse({ ...request, action: "keepChange" }).success).toBe(true);
	for (const extra of [
		{ proposal },
		{ session: "other" },
		{ ticket: "preview" },
		{ selectionId: undefined },
		{ action: "reconsider" },
	])
		expect(trialAction.safeParse({ ...request, ...extra }).success).toBe(false);
});

it("亲选句子单独收录，不把拼成的原消息改写成键入。并发确认只增一版", async () => {
	const { ask, read, storage, control } = await setup();
	const first = await ask("标题还要另想。");
	const next = await ask("排序也换一下？");
	const results = await Promise.allSettled([next.choose(true), next.choose(true)]);
	expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
	const decision = (await read()).decisions[0];
	expect(decision.currentVersion).toBe(2);
	expect(decision.versions[1]).toMatchObject({
		content: proposal,
		strength: "chosen_by_user",
		status: "有效",
		quotes: [{ grade: "pasted_or_composed", quoteText: "排序也换一下？" }, { selectedOptions: [proposal] }],
	});
	expect((await control.read()).inputs.find((i) => i.id === first.input)?.result).toBe("clarify");
	await expect(first.choose(false)).rejects.toThrow("决定已变");
	const answers = (await loadUtteranceIndex(storage)).utterances.filter((u) => u.kind === "option_answer");
	expect(answers).toHaveLength(1);
	expect(answers[0].question).toMatchObject({
		text: "把这张卡的要求改成下面这句吗？",
		options: [proposal, "保持原要求"],
		selected: [proposal],
	});
});

it("维持只消掉所选的一条，选择号不得跨条使用。授权和任务代次失效均不收答案", async () => {
	const { ask, read, storage, control, authority } = await setup();
	const first = await ask("顺序似乎不妥。");
	const next = await ask("颜色也再看看。");
	await first.choose(false);
	await expect(next.choose(true, first.selection)).rejects.toThrow();
	await expect(first.choose(true)).rejects.toThrow();
	authority.verifyTask = async () => false;
	await expect(next.choose(true)).rejects.toThrow();
	authority.withGrant = async () => {
		throw new Error("已停写");
	};
	await expect(next.choose(false)).rejects.toThrow("已停写");
	expect((await control.read()).inputs.slice(-2).map((item) => item.result)).toEqual(["resolved", "clarify"]);
	expect((await read()).decisions[0].currentVersion).toBe(1);
	const answers = (await loadUtteranceIndex(storage)).utterances.filter((u) => u.kind === "option_answer");
	expect(answers.map((u) => u.question?.selected)).toEqual([["保持原要求"]]);
});

it("决定修订已落盘而委托回执尚未落盘时，重签按原输入和亲选证据补记，不重发通知", async () => {
	const { ask, read, control, restart, authority, delegationId, revisionAttempted } = await setup();
	const { input, selection, choose } = await ask("改个顺序吧。");
	const interrupted = await control.read();
	await choose(true);
	const item = interrupted.inputs.find((i) => i.id === input);
	if (!item) throw new Error("待核实输入缺失");
	item.selectionId = selection;
	await writeJsonFileAtomic(join(root, "local-delegations.json"), interrupted);
	const restored = restart();
	await restored.reconcileInputs(new Set([input]));
	expect((await restored.read()).inputs.find((i) => i.id === input)).toMatchObject({
		result: "revised",
		selectionId: selection,
		awaitingInitialFor: delegationId,
	});
	authority.initialReceived = async () => true;
	await restored.onInitialReceipt();
	await restored.onInitialReceipt();
	expect(revisionAttempted).toHaveBeenCalledTimes(1);
	expect((await read()).decisions[0].currentVersion).toBe(2);
	expect((await restored.read()).inputs.find((i) => i.id === input)?.awaitingInitialFor).toBeUndefined();
});
