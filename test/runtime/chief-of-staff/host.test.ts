import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LocalControl } from "../../../src/chair/local";
import { trialStorage } from "../../../src/chief-of-staff/board-port";
import { ConversationService, submission } from "../../../src/chief-of-staff/conversation";
import { type HostOptions, launchHost, type TrialHost } from "../../../src/chief-of-staff/host";
import * as lookupModule from "../../../src/chief-of-staff/lookup";
import { classify, splitQuestion } from "../../../src/chief-of-staff/requirement";
import { loadDecisionLedger } from "../../../src/user-intent-records/decision-ledger";
import { createKanbanHostAccess } from "../../../src/user-intent-records/kanban-host-access";
import { createRecordsStorage } from "../../../src/user-intent-records/records-storage";
import { declareTaskDecisionDependencies } from "../../../src/user-intent-records/task-decision-dependencies";
import { loadUtteranceIndex } from "../../../src/user-intent-records/utterance-index";

let root: string;
const hosts: TrialHost[] = [];
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "chief-test-"));
});
afterEach(async () => {
	await Promise.all(hosts.splice(0).map((host) => host.close()));
	await rm(root, { recursive: true, force: true });
});
const instanceId = "local";
const typed = { edits: 1, pasted: false, dropped: false, programmatic: false };
const task = { workspaceId: "project", taskId: "card", taskCreatedAt: 1 };
async function trial() {
	const storage = createRecordsStorage(join(root, "intent"));
	const read = async () => loadDecisionLedger(storage, (await loadUtteranceIndex(storage)).utterances);
	const control = new LocalControl(
		storage,
		{
			instanceId,
			grantId: randomUUID(),
			listener: randomUUID(),
			withGrant: (fn) => fn(),
			ownerAvailable: async () => true,
			host: {
				...createKanbanHostAccess({
					sendProgramMessage: async () => {
						throw new Error("无工作卡");
					},
					describeNativeAcceptance: () => null,
					queryTaskCreatorCategory: async () => null,
				}),
				listWorkspaces: async () => [],
				deviceLabel: async () => instanceId,
			},
			verifyTask: async () => true,
			verifyReporter: async () => null,
			reject: () => false,
		},
		2000,
		root,
	);
	const followUp = vi.fn<HostOptions["followUp"]>(async () => undefined);
	const onDisconnect = vi.fn();
	const delegationId = randomUUID();
	let binding: ReturnType<HostOptions["binding"]> = null;
	const cancelled: string[] = [];
	const options: HostOptions = {
		root,
		instanceId,
		intentRoot: storage.rootDirectory,
		readOnly: false,
		childEntry: fileURLToPath(new URL("./model-worker.fixture.ts", import.meta.url)),
		binding: () => binding,
		deliveryNotes: () => cancelled,
		cancelled: () => cancelled,
		followUp,
		onDisconnect,
	};
	const launch = async (opts: Partial<HostOptions> = {}) => {
		const host = await launchHost({ ...options, ...opts });
		hosts.push(host);
		return host;
	};
	const activate = async (host: TrialHost) => {
		const basis = await host.basis();
		if (!basis) throw new Error("缺少本人依据");
		const ref = await host.issue(control, basis);
		expect(await host.issue(control, basis)).toBe(ref);
		await declareTaskDecisionDependencies(storage, read, task, [ref]);
		await control.bind(delegationId, task, ref);
		binding = { control, delegationId, discussionId: basis.discussionId };
		return { ref, basis };
	};
	return { control, storage, read, followUp, launch, activate, onDisconnect, cancelled, delegationId };
}
async function send(
	host: TrialHost,
	text: string,
	options: Partial<Parameters<typeof host.connection.send>[0]> = {},
	origin?: string,
) {
	const message = submission.parse({ inputId: randomUUID(), text, draftHistory: typed, ...options });
	await host.connection.send(message, "person", async () => true, origin);
	await vi.waitFor(
		async () => {
			const snapshot = await host.connection.snapshot(message.inputId);
			expect(snapshot.inputStatus).toBe("completed");
			expect(snapshot.writable).toBe(true);
		},
		{ timeout: 6000 },
	);
	return message.inputId;
}
it("试用卡归属不符时先拒绝启动，无权用本机派送其他实例的改口通知", async () => {
	const { launch, control } = await trial();
	const foreign = { ...task, instanceId: "other" };
	await expect(launch({ task: foreign })).rejects.toThrow("所属实例");
	await expect(control.patrol(randomUUID(), { task: foreign, notificationId: "test" })).rejects.toThrow("所属实例");
	expect(await readdir(root)).toEqual([]);
});
it("只读启动不会拉起模型、创建业务库或补写历史", async () => {
	const { launch } = await trial();
	const host = await launch({ readOnly: true, childEntry: "missing" });
	expect((await host.connection.snapshot()).writable).toBe(false);
	await expect(
		host.connection.send(submission.parse({ inputId: randomUUID(), text: "不能发送" }), "person", async () => true),
	).rejects.toThrow("暂停写入");
	await host.close();
	expect(await readdir(root)).toEqual([]);
});
it("只读重启保留未完成的旧记录，不创建原话目录", async () => {
	const { launch } = await trial();
	const path = join(root, "conversation.json");
	const text = JSON.stringify({
		v: 2,
		cursor: 1,
		messages: [
			{
				inputId: randomUUID(),
				browserSessionId: "browser",
				recordedAt: 1,
				text: "继续核对",
				composed: false,
				inputStatus: "received",
			},
		],
	});
	await writeFile(path, text);
	const host = await launch({ readOnly: true, childEntry: "missing" });
	expect((await host.connection.snapshot()).messages[0].inputStatus).toBe("received");
	expect(await host.basis()).toBeNull();
	await host.close();
	expect(await readFile(path, "utf8")).toBe(text);
	expect(await readdir(root)).toEqual(["conversation.json"]);
});
it("两步签发只收本人完整键入。回报只进原讨论，不触发改口、跟进或原话收录", async () => {
	const { launch, storage, activate, followUp, read } = await trial();
	const host = await launch();
	await send(host, "复制来的一段", { draftHistory: { ...typed, pasted: true } });
	expect(await host.basis()).toBeNull();
	const first = await send(host, "仅校对目录。", { fresh: true });
	const { ref, basis } = await activate(host);
	expect(basis.discussionId).toBe(first);
	expect((await read()).decisions).toHaveLength(1);
	expect(await host.basis(ref)).toEqual({ ...basis, reference: ref });
	const id = randomUUID();
	expect(await host.report("main", id, "错投")).toBeNull();
	const result = await host.report(first, id, "转告执行卡：不应触发");
	expect(result).toBeTruthy();
	expect(await host.report(first, id, "转告执行卡：不应触发")).toBe(result);
	expect(await host.report(first, id, "同号异文")).toBeNull();
	expect(followUp).not.toHaveBeenCalled();
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(2);
	const snapshot = await host.connection.snapshot();
	expect(snapshot.messages).toHaveLength(3);
	expect(snapshot.messages[2]).toMatchObject({ turnId: result, program: true, topic: { id: first } });
	expect(snapshot.messages[2]).not.toHaveProperty("programToken");
	expect(await readdir(storage.rootDirectory)).not.toContain("local-delegations.json");
	await expect(
		host.connection.send(
			submission.parse({ inputId: id, text: snapshot.messages[2].text }),
			"person",
			async () => true,
		),
	).rejects.toThrow("不同");
});
it("模型仅在本人要求继续、确有已取消消息且决定仍有效时按新输入号发新操作", async () => {
	const { launch, activate, followUp, cancelled } = await trial();
	const host = await launch();
	await send(host, "只校对封面。");
	const { ref } = await activate(host);
	await send(host, "请继续这张卡");
	expect(followUp).not.toHaveBeenCalled();
	cancelled.push("上次消息未送达");
	await send(host, "不要重派");
	await send(host, "请继续这张卡", { draftHistory: { ...typed, pasted: true } });
	expect(followUp).not.toHaveBeenCalled();
	const id = await send(host, "继续");
	expect(followUp).toHaveBeenCalledWith(id, expect.stringContaining("只校对封面。"), ref, true);
	const next = await send(host, "请转告：列出未完成项。");
	expect(followUp).toHaveBeenCalledWith(next, "列出未完成项。", ref, false);
	expect(followUp).toHaveBeenCalledTimes(2);
});
it("另一张卡追加依赖后，不能按单卡授权修改共享决定", async () => {
	const { launch, activate, read, storage, control } = await trial();
	const host = await launch();
	await send(host, "先检查目录。");
	const { ref } = await activate(host);
	await declareTaskDecisionDependencies(storage, read, { ...task, taskId: "other" }, [ref]);
	const id = await send(host, "改为检查封面。");
	expect((await read()).decisions[0].currentVersion).toBe(1);
	expect((await control.read()).inputs.find((i) => i.id === id)?.result).toBe("clarify");
});
it("只在原讨论修改该卡的专属决定，待答期间仍按最新版判断后续输入", async () => {
	const { launch, activate, read, control, delegationId } = await trial();
	const host = await launch();
	const first = await send(host, "先核对目录。", { fresh: true });
	const { ref } = await activate(host);
	await send(host, "改为只检查附录。");
	expect(await control.activeReference(delegationId)).toBe(ref);
	await send(host, "改为检查封面。", { replyTo: first });
	const updated = await control.activeReference(delegationId);
	expect(updated).toBe(ref.replace(/@1$/u, "@2"));
	expect((await read()).decisions[0].versions[1]).toMatchObject({ status: "有效", content: "改为检查封面。" });
	await send(host, "改为检查目录和封面。", { replyTo: first });
	expect(await control.activeReference(delegationId)).toBe(ref.replace(/@1$/u, "@3"));
});
it("原生接受后断管，重开只查原线程和完整标记，不重复提交程序输入", async () => {
	const { launch, activate, storage, onDisconnect } = await trial();
	const host = await launch();
	await send(host, "只校对封面。");
	await activate(host);
	const id = randomUUID(),
		text = "落盘前中断";
	expect(await host.report("main", id, text)).toBeNull();
	expect(onDisconnect).toHaveBeenCalledOnce();
	await host.close();
	const receipt = await readFile(join(root, "model", "receipt"), "utf8");
	const restored = await launch();
	expect(await restored.report("main", id, text)).toBe(JSON.parse(receipt).turnId);
	expect(await readFile(join(root, "model", "receipt"), "utf8")).toBe(receipt);
	expect((await restored.connection.snapshot()).messages).toHaveLength(2);
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
});

it("重签核对持久输入，丢弃未受理预留，明确改口能在主聊澄清唯一遗留，不重发旧输入", async () => {
	const { launch, activate, control, followUp, read } = await trial();
	const first = await launch();
	await send(first, "只检查页码。");
	const { ref } = await activate(first);
	await first.close();
	const orphan = randomUUID(),
		old = randomUUID(),
		now = Date.now();
	await control.reserve(orphan, "尚未受理", ref, now);
	await control.reserve(old, "请转告：历史消息", ref, now);
	const file = join(root, "conversation.json");
	const history = JSON.parse(await readFile(file, "utf8"));
	history.messages.push({
		inputId: old,
		browserSessionId: "person",
		recordedAt: now,
		text: "请转告：历史消息",
		draftHistory: typed,
		composed: false,
		inputStatus: "received",
	});
	await writeFile(file, JSON.stringify(history));
	const next = await launch();
	await next.recover?.(control);
	const { inputs } = await control.read();
	expect(inputs.some((i) => i.id === orphan)).toBe(false);
	expect(inputs.find((i) => i.id === old)?.result).toBe("clarify");
	expect(followUp).not.toHaveBeenCalled();
	const answer = await send(next, "改为只检查目录。");
	expect((await control.read()).inputs.find((i) => i.id === old)).toMatchObject({
		result: "resolved",
		resolvedBy: answer,
	});
	expect((await read()).decisions[0].currentVersion).toBe(2);
	expect(followUp).not.toHaveBeenCalled();
});
it("只有本人明确维持要求才能消掉待核实，多条时不凭一句模糊答复猜选", async () => {
	const { launch, activate, control, read } = await trial();
	const host = await launch();
	await send(host, "只检查页码。");
	await activate(host);
	const count = async () => (await control.read()).inputs.filter((i) => i.result === "clarify").length;
	await send(host, "不变");
	expect((await host.connection.snapshot()).messages.at(-1)?.reply).not.toContain("未核实");
	await send(host, "说不清");
	await send(host, "不变", { draftHistory: { ...typed, pasted: true } });
	expect(await count()).toBe(1);
	await send(host, "不变");
	expect(await count()).toBe(0);
	await send(host, "暂时说不清");
	await send(host, "还是说不清");
	await send(host, "不变");
	expect(await count()).toBe(2);
	await send(host, "所有要求不变。");
	expect(await count()).toBe(0);
	expect((await read()).decisions[0].currentVersion).toBe(1);
});
it("同一讨论的多条待核实分别按回复目标澄清，已处理的旧引用不代选剩下的一条", async () => {
	const { launch, activate, control, read } = await trial();
	const host = await launch();
	const topic = await send(host, "只检查页码。", { fresh: true });
	await activate(host);
	const first = await send(host, "第一处说不清", { replyTo: topic });
	const second = await send(host, "第二处说不清", { replyTo: topic });
	const third = await send(host, "第三处说不清", { replyTo: topic });
	const pending = async () => (await control.read()).inputs.filter((i) => i.result === "clarify").map((i) => i.id);
	expect(await pending()).toEqual([first, second, third]);
	const keep = await send(host, "不变", { replyTo: second });
	expect(await pending()).toEqual([first, third]);
	const revision = await send(host, "改为只检查目录。", { replyTo: first });
	expect(await pending()).toEqual([third]);
	const { inputs } = await control.read();
	expect(inputs.find((i) => i.id === first)?.resolvedBy).toBe(revision);
	expect(inputs.find((i) => i.id === second)?.resolvedBy).toBe(keep);
	await send(host, "不变", { replyTo: second });
	expect(await pending()).toEqual([third]);
	await send(host, "改为检查封面。", { replyTo: first });
	expect(await pending()).toEqual([third]);
	await send(host, "所有要求都不变。", { replyTo: topic });
	expect(await pending()).toEqual([]);
	expect((await read()).decisions[0].currentVersion).toBe(3);
});
it("未答的改口只在明确继续时用新操作号补投，直接转告被拒或结果未知都说明原由", async () => {
	const { launch, activate, control, followUp, cancelled } = await trial();
	const host = await launch();
	await send(host, "只检查页码。");
	const { ref } = await activate(host);
	await send(host, "改为核对封面。");
	const newest = ref.replace(/@1$/u, "@2");
	cancelled.push("要求变更通知");
	await host.recover?.(control);
	expect(followUp).not.toHaveBeenCalled();
	followUp.mockRejectedValueOnce(new Error("执行卡尚未核对最新要求"));
	const forward = await send(host, "请转告：核对日期。");
	expect(followUp).toHaveBeenCalledWith(forward, "核对日期。", newest, false);
	expect((await host.connection.snapshot()).messages.at(-1)?.reply).toContain("还没核对");
	followUp.mockRejectedValueOnce(new Error("同一条消息的结果还未核清，请先查看原回执。"));
	await send(host, "请继续这张卡");
	expect((await host.connection.snapshot()).messages.at(-1)?.reply).toContain("没有重复发送");
	followUp.mockResolvedValueOnce("revision");
	const id = await send(host, "请继续这张卡");
	expect(followUp).toHaveBeenLastCalledWith(id, expect.stringContaining("改为核对封面。"), newest, true);
	expect((await host.connection.snapshot()).messages.at(-1)?.reply).toContain("要求变更通知已重新排队");
	expect((await control.read()).work[0].notification).toContain("重新提交");
	followUp.mockRejectedValueOnce(new Error("非公开诊断"));
	await send(host, "请转告：检查日期。");
	const reply = (await host.connection.snapshot()).messages.at(-1)?.reply;
	expect(reply).not.toContain("非公开诊断");
	expect(reply).toContain("没有确认");
});
it("程序回报占用模型时本人先受理、先保存，下一条回报不能插队", async () => {
	const store = await trialStorage(root, instanceId, join(root, "intent"), false);
	const threadId = randomUUID(),
		first = randomUUID(),
		second = randomUUID();
	let finish = () => {};
	const waiting = new Promise<void>((done) => {
		finish = done;
	});
	const order: string[] = [];
	let started = () => {};
	const ready = new Promise<void>((done) => {
		started = done;
	});
	const service = new ConversationService(
		store.board,
		{
			async run({ onStart, text }) {
				const program = text.startsWith("程序回报");
				order.push(program ? "回报" : text);
				await onStart(threadId, program ? "report" : "human");
				if (program) {
					started();
					await waiting;
				}
				return "ok";
			},
		},
		{ ...store.state, threadId },
		store.save,
	);
	const report = service.receiveReport(
		"main",
		first,
		"执行卡进展",
		() => true,
		async () => "report",
	);
	try {
		await ready;
		expect((await service.snapshot()).writable).toBe(true);
		const message = submission.parse({ inputId: randomUUID(), text: "请改成正序", draftHistory: typed });
		await service.submit(message, "person");
		expect((await service.snapshot(message.inputId)).inputStatus).toBe("received");
		expect(
			await service.receiveReport(
				"main",
				second,
				"又一条进展",
				() => true,
				async () => "other",
			),
		).toBeNull();
		expect(order).toEqual(["回报"]);
		finish();
		expect(await report).toBeNull();
		await vi.waitFor(async () => expect((await service.snapshot(message.inputId)).inputStatus).toBe("completed"));
		expect(order).toEqual(["回报", message.text]);
		expect((await service.snapshot()).messages.map((m) => m.inputId)).toEqual([first, message.inputId]);
		expect(
			await service.receiveReport(
				"main",
				first,
				"执行卡进展",
				() => true,
				async () => "report",
			),
		).toBe("report");
		expect(order).toHaveLength(2);
	} finally {
		finish();
		await service.close();
	}
});
it("无显式引用时按已完成的本轮判读签发，拒绝脱离上下文的同意、问句、指代和旧题", async () => {
	const { launch } = await trial();
	let fingerprint = "first";
	const host = await launch({ card: async () => ({ title: "排版", prompt: "排版", fingerprint }) });
	await send(host, "只校对封面。");
	const first = await host.basis();
	expect(first?.text).toBe("只校对封面。");
	fingerprint = "second";
	expect(await host.basis()).toBeNull();
	for (const text of ["好的。", "可以", "改成另一个。", "如果有空，就校对。", "我以前说过校对目录吗？"]) {
		await send(host, text);
		expect(await host.basis()).toBeNull();
	}
});
it("有独立有效引用而当前没有对话时，主聊可直接接收回报，不重录或伪造本人输入", async () => {
	const { launch, activate, storage } = await trial();
	const old = await launch();
	await send(old, "仅检查配色。");
	const { ref } = await activate(old);
	await old.close();
	const next = await launch({ configuredReference: ref, root: join(root, "new-chat") });
	expect(await next.basis(ref)).toMatchObject({ text: "仅检查配色。", reference: ref, discussionId: "main" });
	await next.ensureMainThread();
	expect(await next.report("main", randomUUID(), "执行卡已收到原要求")).toBeTruthy();
	const snapshot = await next.connection.snapshot();
	expect(snapshot.messages).toHaveLength(1);
	expect(snapshot.messages[0].program).toBe(true);
	expect((await loadUtteranceIndex(storage)).utterances).toHaveLength(1);
});
it("历史问题不会写决定或清掉待澄清项。撤回后仍可查原话", async () => {
	const { launch, activate, control, read } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const unsure = await send(host, "说不清");
	const question = await send(host, "我以前说过撤回目录吗？");
	expect((await read()).decisions[0].currentVersion).toBe(1);
	expect((await control.read()).inputs.find((i) => i.id === unsure)?.result).toBe("clarify");
	expect((await host.connection.snapshot()).messages.find((m) => m.inputId === unsure)?.pendingChange).toBeUndefined();
	const answered = (await host.connection.snapshot()).messages.find((m) => m.inputId === question);
	expect(answered?.lookup).toBe(true);
	expect(answered?.reply).toContain("只核对目录。");
	expect(answered?.reply).not.toContain("我以前说过撤回目录吗？");
	await send(host, "撤回这条目录校对要求。");
	expect((await read()).decisions[0].withdrawal).toBeTruthy();
	await send(host, "我以前说的目录要求是什么？");
	expect((await host.connection.snapshot()).messages.at(-1)?.reply).toContain("整条决定已撤回");
});
it("错讨论保留对话并仅按原号重核一次，截句按整条登记，旧按钮在换版后无效", async () => {
	const { launch, activate, read, storage, followUp, control } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const first = await send(host, "改为只查封面。", { fresh: true });
	const second = await send(host, "改为只查作者。", { fresh: true });
	const off = (await host.connection.snapshot()).messages.find((m) => m.inputId === first);
	expect(off).toMatchObject({ reply: "收到", topic: { id: first } });
	const rev = off?.outsideTrial?.revision;
	if (!rev) throw Error("缺少纠正按钮");
	await expect(host.reconsider(first, randomUUID())).rejects.toThrow();
	expect((await read()).decisions[0].currentVersion).toBe(1);
	const count = (await loadUtteranceIndex(storage)).utterances.length;
	const results = await Promise.allSettled([host.reconsider(first, rev), host.reconsider(first, rev)]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect((await host.connection.snapshot()).messages.find((m) => m.inputId === first)?.outsideTrial?.result).toContain(
		"已按这句原话更新要求",
	);
	await expect(host.reconsider(second, rev)).rejects.toThrow();
	expect((await read()).decisions[0].versions[1]).toMatchObject({ content: "改为只查封面。", status: "有效" });
	expect((await control.read()).inputs.find((i) => i.id === first)?.result).toBe("revised");
	expect((await loadUtteranceIndex(storage)).utterances.length).toBe(count);
	expect(followUp).not.toHaveBeenCalled();
});
it("混合改口不发布未核对版本，明确重述后允许生效", async () => {
	const { launch, activate, control, read } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const old = await send(host, "改为只查摘要。", { draftHistory: { ...typed, pasted: true } });
	expect((await read()).decisions[0].currentVersion).toBe(1);
	expect((await control.read()).inputs.find((i) => i.id === old)?.result).toBe("clarify");
	await send(host, "改为只查目录。");
	expect((await read()).decisions[0].versions[1]).toMatchObject({ content: "改为只查目录。", status: "有效" });
	expect((await control.read()).inputs.find((i) => i.id === old)?.result).toBe("resolved");
});
it("引号里的控件文本、检查项和可执行条件都是正常要求。可疑改口回问，不能无声当成查证", () => {
	for (const text of [
		"把标题改成「每周简报」。",
		"如果列表为空就显示「暂无记录」。",
		"无论什么情况，先校对再提交。",
		"这张卡改为检查状态是否一致。",
		"报错时显示具体哪里失败以及多少条受影响。",
	]) {
		expect(classify(text, { kind: "issue", quote: text }, false)).toEqual({ kind: "issue", quote: text });
		expect(classify(text, { kind: "revise", quote: text }, true)).toEqual({ kind: "revise", quote: text });
	}
	for (const text of [
		"改成只看封面吧？",
		"这张卡改成只检查登录页？",
		"改为只看封面，其他不变。",
		"他说「撤回要求」",
	]) {
		expect(classify(text, { kind: "revise", quote: text }, true)).toEqual({ kind: "clarify" });
	}
	expect(classify("改成只看封面。", { kind: "lookup", terms: ["封面"] }, true)).toEqual({ kind: "clarify" });
	expect(classify("我以前说过撤回要求吗？", { kind: "withdraw", quote: "撤回要求" }, true).kind).toBe("lookup");
	expect(classify("我以前怎么定的？现在改为横排。", { kind: "lookup", terms: [] }, true).kind).toBe("clarify");
});
it("查证与转告不提供无效的改口按钮，错讨论闲聊重核后不锁住跟进", async () => {
	const { launch, activate, control, followUp } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	await send(host, "列出以前关于目录的原话。", { fresh: true });
	expect((await host.connection.snapshot()).messages.at(-1)).toMatchObject({ lookup: true });
	expect((await host.connection.snapshot()).messages.at(-1)?.outsideTrial).toBeUndefined();
	await send(host, "请转告：核对清单。", { fresh: true });
	expect((await host.connection.snapshot()).messages.at(-1)?.outsideTrial).toBeUndefined();
	expect(followUp).not.toHaveBeenCalled();
	const off = await send(host, "单独聊聊天。", { fresh: true });
	const other = (await host.connection.snapshot()).messages.at(-1)?.outsideTrial;
	if (!other) throw Error("没有错讨论提示");
	await host.reconsider(off, other.revision);
	expect((await control.read()).inputs.find((i) => i.id === off)?.result).toBe("unrelated");
	await send(host, "请转告：核对清单。");
	expect(followUp).toHaveBeenCalledTimes(1);
});
it("落账后通知失败只报告已记录，不让用户重新提交", async () => {
	const { launch, activate, control, read } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	vi.spyOn(control, "patrol").mockRejectedValueOnce(new Error("模拟通知失败"));
	await send(host, "改为核对标题。");
	expect((await read()).decisions[0].currentVersion).toBe(2);
	expect((await host.connection.snapshot()).messages.at(-1)?.reply).toContain("变更已记录");
});
it("初始化主聊期间不能并发开线程或受理输入，释放后不把程序占位收为原话", async () => {
	const { storage } = await trial();
	const store = await trialStorage(root, instanceId, storage.rootDirectory, false);
	let resolve!: (value: string) => void;
	const promise = new Promise<string>((done) => {
		resolve = done;
	});
	const driver = { seed: vi.fn(() => promise), run: vi.fn() };
	const service = new ConversationService(store.board, driver, store.state, store.save);
	const init = service.ensureMainThread();
	await expect(service.ensureMainThread()).rejects.toThrow();
	await expect(
		service.submit(submission.parse({ inputId: randomUUID(), text: "另一个输入。", draftHistory: typed }), "person"),
	).rejects.toThrow();
	resolve(randomUUID());
	await init;
	await service.ensureMainThread();
	expect(driver.seed).toHaveBeenCalledOnce();
	expect((await service.snapshot()).messages).toHaveLength(0);
	await service.close();
});
it("查询改成了什么不锁住工作，命令与查证同句则须澄清", () => {
	for (const q of [
		"D-abcd 改成什么了？",
		"这张卡改成什么了？",
		"什么时候换成蓝色的？",
		"查看 D-abcd 改成什么了？",
		"查一下以前改成横排的那条原话",
		"看一下之前调整为蓝色的决定",
	]) {
		expect(classify(q, { kind: "lookup", terms: ["蓝色"] }, true).kind).toBe("lookup");
	}
	expect(classify("以前是哪种排版？现在改为横排。", { kind: "lookup", terms: [] }, true).kind).toBe("clarify");
});
it("重核传输失败不消费原按钮，恢复后仍按原号处理", async () => {
	const { launch, activate, control, read } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const off = await send(host, "改为只核对标题。", { fresh: true });
	const revision = (await host.connection.snapshot()).messages.at(-1)?.outsideTrial?.revision;
	if (!revision) throw Error("没有提示");
	await expect(host.reconsider(off, revision)).rejects.toThrow();
	expect((await control.read()).inputs.find((i) => i.id === off)?.result).toBe("unrelated");
	expect((await host.connection.snapshot()).messages.at(-1)?.outsideTrial?.result).toBeUndefined();
	await host.reconsider(off, revision);
	expect((await read()).decisions[0].currentVersion).toBe(2);
});
it("没有跟进卡时，询问规则能否执行只查证，不能当成首启要求", async () => {
	const { launch, read } = await trial();
	const host = await launch();
	await send(host, "如果我改主意，排版规则还能生效吗？");
	const last = (await host.connection.snapshot()).messages.at(-1);
	expect(last?.lookup).toBe(true);
	expect(await host.basis()).toBeNull();
	expect((await read()).decisions).toHaveLength(0);
});

it("同一条中的独立改动按整条原话生效，附问可查且不签发第二份决定", async () => {
	const { launch, activate, read, control } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const text = "改为只校对页眉。还能查到上一版吗？";
	const id = await send(host, text);
	const last = (await host.connection.snapshot()).messages.at(-1);
	expect(last?.lookup).toBe(true);
	expect(last?.reply).toContain("已按这句原话更新要求");
	expect(last?.reply).toContain("本次查询");
	expect(last?.pendingChange).toBeUndefined();
	expect((await read()).decisions[0].versions[1]).toMatchObject({ content: text, status: "有效" });
	expect((await control.read()).inputs.find((i) => i.id === id)?.result).toBe("revised");
});

it("改动不明确时先答附问。只消费一次原输入的本人选择，不以模型归纳代替键入", async () => {
	const { launch, activate, read, storage } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const id = await send(host, "封面也算在内吧。校完了没有？");
	const last = (await host.connection.snapshot()).messages.at(-1);
	expect(last?.reply).toContain("本次查询");
	const choice = last?.pendingChange;
	if (!choice) throw Error("未显示候选要求");
	expect(choice.proposal).toBe("校对目录和封面。");
	await expect(host.confirmChange(id, choice.revision, randomUUID(), "session", true)).rejects.toThrow();
	await expect(host.confirmChange(id, randomUUID(), choice.selectionId, "session", true)).rejects.toThrow();
	await expect(host.confirmChange(id, choice.revision, choice.selectionId, "", true)).rejects.toThrow();
	expect((await read()).decisions[0].currentVersion).toBe(1);
	const click = () => host.confirmChange(id, choice.revision, choice.selectionId, "session", true);
	const results = await Promise.allSettled([click(), click()]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect((await read()).decisions[0].versions[1]).toMatchObject({
		content: choice.proposal,
		status: "有效",
		strength: "chosen_by_user",
	});
	expect((await loadUtteranceIndex(storage)).utterances.filter((u) => u.kind === "option_answer")).toHaveLength(1);
	expect((await host.connection.snapshot()).messages.at(-1)?.pendingChange?.result).toContain("已按你确认");
	await expect(click()).rejects.toThrow();
});
it("旧按钮不能修改后来的要求；保持原要求只解除点选这一条", async () => {
	const { launch, activate, read, control } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const pending = async (text: string) => {
		const id = await send(host, text);
		const choice = (await host.connection.snapshot()).messages.at(-1)?.pendingChange;
		if (!choice) throw Error("没有确认选项");
		return {
			id,
			click: (accept: boolean) => host.confirmChange(id, choice.revision, choice.selectionId, "session", accept),
		};
	};
	const a = await pending("封面也算。");
	const b = await pending("封面也算在校对范围内吗，拿不准。");
	await b.click(false);
	const entries = (await control.read()).inputs;
	expect(entries.find((i) => i.id === a.id)?.result).toBe("clarify");
	expect(entries.find((i) => i.id === b.id)?.result).toBe("resolved");
	await send(host, "改为只看页脚。");
	await expect(a.click(true)).rejects.toThrow();
	expect((await host.connection.snapshot()).messages.find((m) => m.inputId === a.id)?.pendingChange?.result).toContain(
		"已失效",
	);
	expect((await read()).decisions[0].currentVersion).toBe(2);
});
it("对改变后果的假设不阻止跟进，不能借提问片段把条件当成指令", () => {
	const text = "假如只检查图表，会花更少时间吗？";
	expect(classify(text, { kind: "revise", quote: text, question: "会花更少时间吗？" }, true).kind).toBe("lookup");
	const unclear = "以前是按页数排，改版后是否还适用？";
	expect(classify(unclear, { kind: "revise", quote: unclear, question: "改版后是否还适用？" }, true).kind).not.toBe(
		"revise",
	);
});
it("换讨论时保留附问查询，按原输入重新核对后才改要求", async () => {
	const { launch, activate, read } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const id = await send(host, "改为只校对页眉。还能查到上一版吗？", { fresh: true });
	const item = (await host.connection.snapshot()).messages.at(-1);
	if (!item?.outsideTrial) throw Error("没有核对入口");
	expect(item.reply).toContain("本次查询");
	expect((await read()).decisions[0].currentVersion).toBe(1);
	await host.reconsider(id, item.outsideTrial.revision);
	expect((await read()).decisions[0].currentVersion).toBe(2);
});
it("一般讨论仍可提问，附问允许客套尾句和不带问号的查进度", () => {
	expect(classify("你有什么建议吗？", { kind: "unrelated" }, false).kind).toBe("unrelated");
	expect(classify("读者在哪里归还借阅证？", { kind: "unrelated" }, false).kind).toBe("lookup");
	const text = "改为按作者排。现在做到哪了。谢谢！";
	const reading = { kind: "revise" as const, quote: text, question: "现在做到哪了。" };
	expect(splitQuestion(text, { ...reading, question: "现在做到哪了。谢谢！" })?.question).toBe("现在做到哪了。");
	expect(splitQuestion(text, reading)).toMatchObject({ statement: "改为按作者排。", question: reading.question });
	expect(classify(text, reading, true).kind).toBe("revise");
});
it("重签时暂时查不到依据仍保留候选，不能把读取失败当成已过期", async () => {
	const { launch, activate, control, delegationId } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const id = await send(host, "封面也算。");
	const pending = (await host.connection.snapshot()).messages.at(-1)?.pendingChange;
	if (!pending) throw Error("缺少候选");
	vi.spyOn(control, "activeReference").mockRejectedValueOnce(new Error("临时不可读"));
	await host.recover?.(control, delegationId, pending.revision);
	const after = (await host.connection.snapshot()).messages.at(-1)?.pendingChange;
	expect(after?.selectionId).toBe(pending.selectionId);
	expect(after?.result).toBeUndefined();
	await host.confirmChange(id, pending.revision, pending.selectionId, "phone", false);
});
it("暂停后不给过期候选重新放出可点击入口", async () => {
	const { launch, activate } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	await send(host, "封面也算。");
	await host.close();
	const paused = await launch({ readOnly: true });
	expect((await paused.connection.snapshot()).messages.at(-1)?.pendingChange?.result).toContain("当前不能确认");
});
it("含进度词的附问不会吞掉候选，在本人作答前不放行跟进", async () => {
	const { launch, activate, control, followUp, read } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const id = await send(host, "页眉或页脚也加一个吧。进度如何？");
	const last = (await host.connection.snapshot()).messages.at(-1);
	expect(last?.reply).toContain("本次查询");
	expect(last?.pendingChange?.proposal).toBe("校对目录和页眉。");
	expect((await control.read()).inputs.find((i) => i.id === id)?.result).toBe("clarify");
	await send(host, "请转告：核对清单。");
	expect(followUp).not.toHaveBeenCalled();
	expect((await read()).decisions[0].currentVersion).toBe(1);
});

it("相互独立的表头和图幅比例通过模型管道，重启逐份复核材料，不能按原文空行拆开", async () => {
	const { launch, storage } = await trial();
	const { board } = await trialStorage(root, instanceId, storage.rootDirectory, false);
	for (const text of ["目录新增用量列。", "封底宽度调成65%。"]) {
		await board.record({
			text,
			inputId: randomUUID(),
			recordedAt: Date.now(),
			inputStatus: "received",
			composed: false,
			browserSessionId: "person",
		});
	}
	const host = await launch();
	await send(host, "以前的图文规范是什么？");
	const original = (await host.connection.snapshot()).messages.at(-1);
	expect(original?.reply).toContain("当时说的是「目录新增用量列。」");
	expect(original).not.toHaveProperty("lookupMaterials");
	await send(host, "以前的合成海报是怎么定的？");
	const fallback = (await host.connection.snapshot()).messages.at(-1);
	expect(fallback?.reply).toContain("没能写出核对过的回答");
	expect(fallback?.reply).toContain("目录新增用量列");
	expect(fallback?.reply).toContain("封底宽度调成65%");
	expect(fallback?.reply).not.toMatch(/不可显示|47%|W404|private/);
	await host.close();
	const path = join(root, "conversation.json");
	const saved = JSON.parse(await readFile(path, "utf8"));
	const entry = saved.messages.at(-2);
	expect(entry.reply).not.toContain("本次查询");
	expect(entry.lookupMaterials.join("")).toContain("目录新增用量列");
	entry.lookupMaterials.push("图幅比例为65%。", "配额\n\n本次查询（图稿）\n\n还剩71%", "附件 /private/sensitive");
	await writeFile(path, JSON.stringify(saved));
	const reloaded = await launch({ readOnly: true });
	const messages = (await reloaded.connection.snapshot()).messages;
	expect(messages.at(-1)?.reply).toBe(fallback?.reply);
	const after = messages.at(-2);
	expect(after?.reply).toContain("当时说的是「目录新增用量列。」");
	expect(after?.reply).toContain("图幅比例为65%。");
	expect(after?.reply).not.toMatch(/71%|配额|private|暂不可展示/);
	expect(after).not.toHaveProperty("lookupMaterials");
});

it("预判失败只补判一次，仍能理解工作要求", async () => {
	const { launch } = await trial();
	const host = await launch();
	await send(host, "只检查试读章节。");
	expect(await readFile(join(root, "model", "read-attempts"), "utf8")).toBe("2");
	expect((await host.basis())?.text).toBe("只检查试读章节。");
});
it("显式新话题没有预判，两次失败的明显提问直接查证，不签发工作", async () => {
	const { launch, read } = await trial();
	const host = await launch();
	await send(host, "试排做完了吗？", { fresh: true });
	expect(await readFile(join(root, "model", "read-attempts"), "utf8")).toBe("2");
	const last = (await host.connection.snapshot()).messages.at(-1);
	expect(last?.lookup).toBe(true);
	expect(last?.reply).not.toContain("请稍后再试");
	expect(await host.basis()).toBeNull();
	expect((await read()).decisions).toHaveLength(0);
});
it("绑定卡判读双败只接住纯问题，不能把附带的改口当作无关", async () => {
	const { launch, activate, control, read, followUp } = await trial();
	const host = await launch();
	await send(host, "只核对目录。");
	await activate(host);
	const query = await send(host, "试排进行到哪一步了？");
	expect(await readFile(join(root, "model", "read-attempts"), "utf8")).toBe("2");
	expect((await host.connection.snapshot()).messages.at(-1)?.lookup).toBe(true);
	expect((await control.read()).inputs.filter((i) => i.id === query).map((i) => i.result)).toEqual(["unrelated"]);
	const change = await send(host, "试排改为单栏。什么时候做好？");
	expect((await control.read()).inputs.find((i) => i.id === change)?.result).toBe("clarify");
	expect((await read()).decisions[0]?.currentVersion).toBe(1);
	expect(followUp).not.toHaveBeenCalled();
});

it("只问答时工作请求、含糊改动和撤回直接回复，附问仍查原文，不进入工作或普通模型回合", async () => {
	const { launch, read, followUp } = await trial();
	const refused = new Error("拒绝预览");
	const host = await launch({
		card: async () => {
			throw refused;
		},
		questionsOnly: async (error) => error === refused,
	});
	const ask = async (text: string) => {
		const id = await send(host, text);
		return (await host.connection.snapshot()).messages.find((m) => m.inputId === id);
	};
	for (const text of [
		"目录排在扉页。",
		"这一处改一下。",
		"把纸换成白色。",
		"撤回封底的加印。",
		"转告：把书脊换成银灰色。",
	]) {
		const message = await ask(text);
		expect(message?.reply).toContain("现在只能问答，还不能派活");
		expect(message?.reply).not.toMatch(/说清|重发|收到/);
		expect(message?.turnId).toBeUndefined();
		expect(message?.pendingChange).toBeUndefined();
		expect(await host.basis()).toBeNull();
	}
	const mixed = await ask("把书脊换成银灰色，另查一下目录原文。");
	expect(mixed).toMatchObject({ lookup: true, mixedQuestion: true });
	expect(mixed?.reply).toContain("这句话没有派给任何卡");
	expect(mixed?.reply).toContain("目录排在扉页。");
	const full = await ask("有人说扉页要空着，目录原来在哪里？");
	expect(full?.lookup).toBe(true);
	expect(full?.mixedQuestion).toBeUndefined();
	expect(full?.reply).not.toContain("现在只能问答");
	const lookup = await ask("以前目录怎么排？");
	expect(lookup?.lookup).toBe(true);
	expect(lookup?.reply).toContain("目录排在扉页。");
	expect(lookup?.reply).not.toContain("现在只能问答");
	expect((await ask("说个笑话。"))?.reply).toBe("收到");
	expect((await read()).decisions).toHaveLength(0);
	expect(followUp).not.toHaveBeenCalled();
}, 30000);

it("查证可读粘贴材料，但回答不能成为签发、确认、改口或跟进的依据", async () => {
	const { launch, control, activate, storage, read, followUp } = await trial();
	const host = await launch();
	const pasted = "目录改成只留两章。";
	await send(host, pasted, { draftHistory: { ...typed, pasted: true } });
	const q = await send(host, "以前的材料写了什么？");
	const answer = (await host.connection.snapshot()).messages.at(-1);
	expect(answer?.reply).toContain(`你贴进来的一段里写着「${pasted}」（出自粘贴进来的内容，不一定是本人写的）`);
	expect(await host.basis()).toBeNull();
	await expect(
		host.issue(control, { inputId: q, discussionId: "main", text: pasted, reference: null }),
	).rejects.toThrow("依据已改变");
	expect((await read()).decisions).toHaveLength(0);
	await send(host, "只核对样书。");
	await activate(host);
	const again = await send(host, "以前的材料是哪一段？");
	const saved = (await host.connection.snapshot()).messages.at(-1);
	expect(saved?.reply).toContain("不一定是本人写的");
	expect(saved?.pendingChange).toBeUndefined();
	await expect(host.confirmChange(again, randomUUID(), randomUUID(), "person", true)).rejects.toThrow();
	expect((await control.read()).inputs.find((i) => i.id === again)?.result).toBe("unrelated");
	expect((await read()).decisions[0]?.currentVersion).toBe(1);
	expect((await loadUtteranceIndex(storage)).utterances.some((u) => u.text.includes("不一定是本人写的"))).toBe(false);
	expect(followUp).not.toHaveBeenCalled();
});

it("来访端键入收录为本人原话，但不能成为派活依据或写入当前委托", async () => {
	const { launch, activate, control, storage, followUp, read } = await trial();
	const host = await launch();
	const visitor = "bbbbbbbbbbbb";
	const message = "仅校对目录。";
	const first = await send(host, message, { inputEvidence: "typed" }, visitor);
	expect(await host.basis()).toBeNull();
	const topic = await send(host, message, { fresh: true, inputEvidence: "typed" });
	const { ref } = await activate(host);
	const reserve = vi.spyOn(control, "reserve");
	const apply = vi.spyOn(control, "apply");
	const before = await control.read();
	for (const text of ["请安排新卡校对插画。", "转告：请重新检查。", "把纸换成白色。", "这一处改一下。"]) {
		const id = await send(host, text, { replyTo: topic, inputEvidence: "typed" }, visitor);
		expect((await host.connection.snapshot()).messages.find((m) => m.inputId === id)?.reply).toContain(
			"没有改动任何卡",
		);
		expect(await host.basis()).toBeNull();
		expect(await host.basis(ref)).toBeNull();
	}
	expect(reserve).not.toHaveBeenCalled();
	expect(apply).not.toHaveBeenCalled();
	expect(followUp).not.toHaveBeenCalled();
	expect(await control.read()).toEqual(before);
	expect((await read()).decisions).toMatchObject([{ currentVersion: 1 }]);
	const remote = (await loadUtteranceIndex(storage)).utterances.filter((u) => u.openedFromInstanceId === visitor);
	expect(remote).toHaveLength(5);
	const spoken = await send(
		host,
		"把纸换成白色。",
		{ replyTo: topic, voiceInput: { original: "把纸换成白色。", composed: false } },
		visitor,
	);
	expect((await host.connection.snapshot()).messages.find((m) => m.inputId === spoken)?.reply).toContain(
		"语音消息只用于问答",
	);
	expect(reserve).not.toHaveBeenCalled();
	expect(remote.find((u) => u.text === message)).toMatchObject({ device: instanceId, agent: "browser", spans: [] });
	await host.close();
	const reloaded = await launch();
	const reconcile = vi.spyOn(control, "reconcileInputs");
	await reloaded.recover?.(control);
	expect(reconcile).toHaveBeenCalledWith(new Set([topic]));
	const input = submission.parse({ inputId: first, text: message, draftHistory: typed, inputEvidence: "typed" });
	await expect(reloaded.connection.send(input, "new-page", async () => true, visitor)).resolves.toMatchObject({
		inputStatus: "completed",
	});
	await expect(reloaded.connection.send(input, "person", async () => true)).rejects.toThrow("同一输入编号");
	expect(await reloaded.basis(ref)).toBeNull();
}, 30000);

it("全局对话中语音定稿只用于问答，即使委托已开启也不预占、签发、转告、继续或改口", async () => {
	const { launch, activate, followUp, read, control, cancelled } = await trial();
	const host = await launch();
	const voiceInput = { original: "合成听写", composed: false };
	await send(host, "只检查红色封面。", { voiceInput, inputEvidence: "typed" });
	expect(await host.basis()).toBeNull();
	const topic = await send(host, "仅校对目录。", { fresh: true });
	const { ref } = await activate(host);
	const reserve = vi.spyOn(control, "reserve");
	const apply = vi.spyOn(control, "apply");
	cancelled.push("合成待办");
	const mixed = await send(host, "把书脊换成银灰色，另查一下目录原文。", {
		replyTo: topic,
		voiceInput,
		inputEvidence: "typed",
	});
	const mixedMessage = (await host.connection.snapshot()).messages.find((m) => m.inputId === mixed);
	expect(mixedMessage).toMatchObject({ lookup: true, mixedQuestion: true, composed: true });
	expect(mixedMessage?.reply).toContain("语音消息只用于问答");
	expect(mixedMessage?.reply).toContain("目录");

	for (const [idx, text] of [
		"转告：请重新检查。",
		"继续处理这项任务。",
		"把封面改成蓝色。",
		"所有要求不变。",
	].entries()) {
		const id = await send(host, text, {
			replyTo: topic,
			inputEvidence: "typed",
			voiceInput: { ...voiceInput, composed: idx === 3 },
			draftHistory: { ...typed, edits: idx + 1, pasted: idx === 3 },
		});
		expect((await host.connection.snapshot()).messages.find((m) => m.inputId === id)?.reply).toContain(
			"未转告、派发或更改要求",
		);
		expect(await host.basis()).toBeNull();
		expect(await host.basis(ref)).toBeNull();
	}
	expect(reserve).not.toHaveBeenCalled();
	expect(apply).not.toHaveBeenCalled();
	expect(followUp).not.toHaveBeenCalled();
	expect((await read()).decisions).toHaveLength(1);
}, 30000);

it("语音和键入都保留整句查证线索，只有明确改动加未执行说明", async () => {
	const { launch, followUp } = await trial();
	const host = await launch();
	const query = vi.spyOn(lookupModule, "queryReport").mockResolvedValue({ answer: "目录示例答复。" });
	try {
		for (const [index, text] of [
			"昨天说过台账备份的事，后来定在哪儿放？",
			"我记得语音那块要比三家，现在做到哪了？",
			"我刚到家，顺便查一下备份做到哪了。",
			"把封面改成蓝色，目录写到哪了？",
		].entries()) {
			const replies = [];
			// 每组三种判读重放一遍，键入和语音逐组对照。
			for (const voice of [false, false, false, true, true, true]) {
				query.mockClear();
				const id = await send(host, text, {
					inputEvidence: "typed",
					...(voice ? { voiceInput: { original: "合成提问", composed: false } } : {}),
				});
				replies.push((await host.connection.snapshot()).messages.find((m) => m.inputId === id)?.reply);
				expect(query.mock.calls.map((args) => args[1].text)).toEqual(index === 2 ? [] : [text]);
			}
			for (let i = 0; i < 3; i++)
				expect(replies[i + 3]).toBe(
					index === 3 ? `语音消息只用于问答，未转告、派发或更改要求。\n${replies[i]}` : replies[i],
				);
		}
		expect(followUp).not.toHaveBeenCalled();
	} finally {
		query.mockRestore();
	}
}, 30000);
it("只问答状态下的语音派活请求与键入得到同一句答复", async () => {
	const { launch } = await trial();
	const host = await launch({
		card: async () => {
			throw new Error("模拟未启用");
		},
		questionsOnly: async () => true,
	});
	const text = "把纸换成白色。";
	const first = await send(host, text, { inputEvidence: "typed" });
	const second = await send(host, text, {
		inputEvidence: "typed",
		voiceInput: { original: "合成要求", composed: false },
	});
	const { messages } = await host.connection.snapshot();
	const answer = messages.find((m) => m.inputId === first)?.reply;
	expect(answer).toContain("现在只能问答");
	expect(messages.find((m) => m.inputId === second)?.reply).toBe(answer);
	for (const remoteText of [text, "转告：请重新检查。"]) {
		const id = await send(host, remoteText, { inputEvidence: "typed" }, "bbbbbbbbbbbb");
		expect((await host.connection.snapshot()).messages.find((m) => m.inputId === id)?.reply).toBe(answer);
	}
});

it("查证、无关、澄清三种判读下，语音只对明确工作指令附未执行说明", async () => {
	const { launch, followUp } = await trial();
	const host = await launch();
	const query = vi.spyOn(lookupModule, "queryReport").mockResolvedValue({ answer: "测试答复。" });
	try {
		for (const [text, warn] of [
			["把封面改成蓝色，目录写到哪了？", true],
			["转告：请重新检查，另外目录写到哪了？", true],
			["继续处理这项任务，顺便查一下目录。", true],
			["昨天说过台账备份的事，后来定在哪儿放？", false],
			["上次说把封面改成蓝色，后来改了吗？", false],
			["不用改封面，目录写到哪了？", false],
			["要不要把封面改成蓝色？", false],
			["转告：之后再发布，目录写到哪了？", true],
			["继续处理这项任务，可以吗？", false],
			["把封面改成蓝色，我只是举例，目录写到哪了？", false],
		] as const) {
			for (const kind of ["lookup", "unrelated", "clarify"]) {
				query.mockClear();
				const id = await send(host, text, {
					inputEvidence: "typed",
					voiceInput: { original: "合成语音", composed: false },
				});
				const reply = (await host.connection.snapshot()).messages.find((m) => m.inputId === id)?.reply;
				expect(reply?.includes("未转告、派发或更改要求"), kind).toBe(warn);
				expect(reply).toContain("测试答复。");
				if (kind === "lookup" || text.endsWith("？"))
					expect(query.mock.calls.map((args) => args[1].text)).toEqual([text]);
			}
		}
		expect(followUp).not.toHaveBeenCalled();
	} finally {
		query.mockRestore();
	}
}, 30000);
