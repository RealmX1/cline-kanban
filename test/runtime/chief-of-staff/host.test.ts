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
import { classify } from "../../../src/chief-of-staff/requirement";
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
async function send(host: TrialHost, text: string, options: Partial<Parameters<typeof host.connection.send>[0]> = {}) {
	const message = submission.parse({ inputId: randomUUID(), text, draftHistory: typed, ...options });
	await host.connection.send(message, "person", async () => true);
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
