import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalControl } from "../../../src/chair/local";
import { previewStorage } from "../../../src/chief-of-staff/board-port";
import {
	formatDecisionReference,
	loadDecisionLedger,
	proposeDecision,
	reviseDecision,
	withdrawDecision,
} from "../../../src/user-intent-records/decision-ledger";
import { createKanbanHostAccess } from "../../../src/user-intent-records/kanban-host-access";
import { createRecordsStorage, recordsPaths } from "../../../src/user-intent-records/records-storage";
import {
	answerDecisionChange,
	declareTaskDecisionDependencies,
	declareTaskUtteranceQuoteDependencies,
} from "../../../src/user-intent-records/task-decision-dependencies";
import { loadUtteranceIndex, sha256Hex } from "../../../src/user-intent-records/utterance-index";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "local-replay-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
async function example() {
	const storage = createRecordsStorage(join(root, "intent"));
	const { board } = await previewStorage(root);
	const sourceId = randomUUID();
	const text = "改用下拉选择。";
	await board.record({
		text,
		inputId: sourceId,
		browserSessionId: "demo",
		composed: false,
		inputStatus: "received",
		recordedAt: Date.now(),
	});
	const { utterances } = await loadUtteranceIndex(storage);
	const load = () => loadDecisionLedger(storage, utterances);
	const { decisionId } = (await load()).decisions[0];
	const expected = formatDecisionReference({ decisionId, version: 1 });
	const origin = utterances.find((u) => u.text === text);
	if (!origin) throw new Error("原话未写入");
	const change = { operationId: randomUUID(), sourceId: origin.utteranceId, expected };
	const quote = { source: "utterance_index" as const, utteranceId: origin.utteranceId, quoteText: text };
	const proposal = { content: text, quotes: [quote], strength: "stated_on_its_own" as const, recordedBy: null };
	const revise = () =>
		reviseDecision(storage, utterances, { ...proposal, decisionId, change, reason: "user_changed_decision" });
	return { storage, utterances, load, expected, decisionId, revise, proposal, quote };
}

it("两条线同时对同版本修订和撤回，重放已受理者不增版", async () => {
	const { storage, utterances, load, decisionId, expected, revise } = await example();
	const other = utterances.find((u) => u.agent !== "browser");
	if (!other) throw new Error("缺少另一条引文");
	const change = { operationId: randomUUID(), sourceId: other.utteranceId, expected };
	const withdraw = () =>
		withdrawDecision(storage, utterances, {
			decisionId,
			change,
			utteranceId: other.utteranceId,
			quoteText: other.text,
			recordedBy: null,
		});
	const results = await Promise.allSettled([revise(), withdraw()]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	const before = await load();
	if (results[0].status === "fulfilled") await revise();
	else await withdraw();
	expect(await load()).toEqual(before);
});
it("等交付锁的候选重读所有参与卡，独立卡不受影响，原话和同号异代不能冒充登记", async () => {
	const { storage, utterances, load, expected, revise, proposal, quote } = await example();
	const other = formatDecisionReference(await proposeDecision(storage, utterances, proposal));
	let generation = 1;
	const control = new LocalControl(storage, {
		instanceId: "sample",
		grantId: randomUUID(),
		listener: randomUUID(),
		withGrant: (fn) => fn(),
		host: createKanbanHostAccess({
			sendProgramMessage: async () => {
				throw new Error("本例不发消息");
			},
			describeNativeAcceptance: () => null,
			queryTaskCreatorCategory: async () => null,
		}),
		verifyTask: async (_id, t) => t.taskCreatedAt === generation,
		ownerAvailable: async () => true,
		verifyReporter: async () => null,
		reject: () => false,
	});
	const ids = [randomUUID(), randomUUID(), randomUUID()];
	for (const [n, id] of ids.entries()) {
		const task = { taskId: `sample-${n}`, taskCreatedAt: 1, workspaceId: "demo" };
		const ref = n ? other : expected;
		if (n === 2) await declareTaskUtteranceQuoteDependencies(storage, utterances, task, [quote], () => null);
		else await declareTaskDecisionDependencies(storage, load, task, [ref]);
		await control.bind(id, task, ref);
	}
	const artifact = (v: string, delegations: string[]) => ({
		sha: v.repeat(40),
		manifest: sha256Hex(v),
		verification: "fixture",
		delegations,
	});
	const first = await control.prepare(artifact("d", ids.slice(0, 2)));
	const only = await control.prepare(artifact("a", [ids[0]]));
	const beforeAdapted = await control.prepare(artifact("b", [ids[0]]));
	const separate = await control.prepare(artifact("e", [ids[1]]));
	await expect(control.prepare(artifact("f", [ids[2]]))).rejects.toThrow(/标记|依据/);
	const sink = vi.fn();
	let blocked: Promise<void> | undefined;
	await storage.withFileLock(recordsPaths.taskDecisionDependencies(storage.rootDirectory), async () => {
		blocked = control.execute(first, "publish", randomUUID(), sink);
		await revise();
	});
	await expect(blocked).rejects.toThrow("@2");
	expect(sink).not.toHaveBeenCalled();
	const decisionId = expected.split("@")[0];
	await answerDecisionChange(storage, load, {
		task: { workspaceId: "demo", taskId: "sample-0", taskCreatedAt: 1 },
		decisionId,
		answering: { kind: "version", reference: `${decisionId}@2` },
		answer: "not_affected",
		explanation: `单独核验候选 ${only}，该文件未使用该字段`,
	});
	await expect(control.rebind(first, "verification")).rejects.toThrow("说明");
	const rebound = await control.rebind(only, "verification");
	await expect(control.execute(only, "commit", randomUUID(), sink)).rejects.toThrow("过期");
	await control.execute(rebound, "commit", randomUUID(), () => undefined);
	const task = { workspaceId: "demo", taskId: "sample-0", taskCreatedAt: 1 };
	for (const [version, answer] of [
		[3, "adapted"],
		[4, "not_affected"],
	] as const) {
		await reviseDecision(storage, utterances, { ...proposal, decisionId, reason: "user_corrected_meaning" });
		await answerDecisionChange(storage, load, {
			task,
			decisionId,
			answer,
			answering: { kind: "version", reference: `${decisionId}@${version}` },
			explanation: `对照 ${beforeAdapted} 的本次修改`,
		});
	}
	await expect(control.rebind(beforeAdapted, "new-proof")).rejects.toThrow("说明");
	const key = randomUUID();
	await control.execute(separate, "publish", key, sink);
	await expect(control.execute(separate, "publish", key, sink)).rejects.toThrow("执行号");
	generation = 2;
	await expect(control.execute(separate, "deploy", randomUUID(), sink)).rejects.toThrow("代次");
	expect(sink).toHaveBeenCalledTimes(1);
});

it("首次来源不能重复签发，换操作号仍会核对，旧版 CLI 可以纠正同一引文的理解", async () => {
	const { storage, utterances, proposal, quote } = await example();
	const origin = { operationId: randomUUID(), sourceId: quote.utteranceId };
	const first = await proposeDecision(storage, utterances, { ...proposal, origin });
	await expect(
		proposeDecision(storage, utterances, { ...proposal, origin: { ...origin, operationId: randomUUID() } }),
	).rejects.toThrow("不一致");
	expect(await proposeDecision(storage, utterances, { ...proposal, origin })).toEqual(first);
	const corrected = await reviseDecision(storage, utterances, {
		...proposal,
		observed: formatDecisionReference(first),
		decisionId: first.decisionId,
		reason: "user_corrected_meaning",
	});
	expect(corrected.version).toBe(2);
	await expect(
		reviseDecision(storage, utterances, {
			...proposal,
			observed: formatDecisionReference(first),
			decisionId: first.decisionId,
			reason: "user_corrected_meaning",
		}),
	).rejects.toThrow("预期");
});

it("拼成的改口可用作引文和触发重核，不升级为整条键入", async () => {
	const { storage, expected, decisionId } = await example();
	const { board } = await previewStorage(root);
	const inputId = randomUUID();
	const text = "把下拉改成平铺。";
	const control = new LocalControl(storage, {
		instanceId: "preview",
		grantId: randomUUID(),
		listener: randomUUID(),
		host: {
			...createKanbanHostAccess({
				sendProgramMessage: async () => {
					throw new Error("不发信");
				},
				describeNativeAcceptance: () => null,
				queryTaskCreatorCategory: async () => null,
			}),
			listWorkspaces: async () => [],
			deviceLabel: async () => "sample",
		},
		withGrant: (fn) => fn(),
		verifyTask: async () => false,
		ownerAvailable: async () => true,
		verifyReporter: async () => null,
		reject: () => false,
	});
	await control.reserve(inputId, text, expected, Date.now());
	await board.record({
		inputId,
		text,
		browserSessionId: "preview",
		inputStatus: "received",
		composed: true,
		recordedAt: Date.now(),
	});
	expect(await control.apply(inputId, text, { kind: "revise", quote: text }, "preview")).toBe(`${decisionId}@2`);
	const ledger = await loadDecisionLedger(storage, (await loadUtteranceIndex(storage)).utterances);
	expect(ledger.decisions.find((d) => d.decisionId === decisionId)?.versions[1]?.status).toBe("未核对");
});
