import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { previewStorage, safeForPreview } from "../../../src/chief-of-staff/board-port";
import { ConversationService, conversationSchema, submission } from "../../../src/chief-of-staff/conversation";
import { openPreviewThread, previewModel } from "../../../src/chief-of-staff/native";
import {
	type BrowserRecord,
	browserRecordSchema,
	collectBrowserRecord,
} from "../../../src/user-intent-records/browser-records";
import {
	answerCurrentDecision,
	loadDecisionLedger,
	proposeDecision,
} from "../../../src/user-intent-records/decision-ledger";
import {
	createRecordsStorage,
	ensureRecordsRoot,
	readRecordLines,
	recordsPaths,
} from "../../../src/user-intent-records/records-storage";
import { loadUtteranceIndex, verifyQuoteAgainstUtterance } from "../../../src/user-intent-records/utterance-index";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "chief-preview-test-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it("新实例通过台账生成开场，按输入号去重，刷新不投递或重复收录", async () => {
	const { board, state, save } = await previewStorage(root);
	const threadId = randomUUID();
	const driver = {
		run: vi.fn(async ({ onStart }: { onStart: (thread: string, turn: string) => Promise<void> }) => {
			await onStart(threadId, "t1");
			return "合成答复";
		}),
	};
	const service = new ConversationService(board, driver, state, save);
	const initial = await service.snapshot();
	expect(initial.opening.decisions).toHaveLength(1);
	expect(initial.opening.decisions[0]?.reference).toMatch(/^D-.+@1$/u);
	const input = submission.parse({ inputId: randomUUID(), text: "模拟输入", inputEvidence: "typed" });
	await service.submit(input, "b");
	await service.submit(input, "b");
	await expect(service.submit({ ...input, text: "更改" }, "b")).rejects.toThrow("不同");
	await vi.waitFor(async () => expect((await service.snapshot(input.inputId)).inputStatus).toBe("completed"));
	const restored = await previewStorage(root);
	const next = new ConversationService(restored.board, driver, restored.state, restored.save);
	await next.recover();
	await next.submit(input, "b");
	expect(driver.run).toHaveBeenCalledOnce();
	expect(restored.state.threadId).toBe(threadId);
	expect((await next.snapshot()).messages[0]).not.toHaveProperty("browserSessionId");
	expect((await next.snapshot()).opening.decisions).toEqual(initial.opening.decisions);
	expect(await board.search(input.text)).toHaveLength(1);
	expect(await board.search("合成答复")).toEqual([]);
});

it("重启核对未完成的输入，不自动重开原生回合", async () => {
	const { board, state, save } = await previewStorage(root);
	const m = {
		text: "中断",
		inputId: randomUUID(),
		browserSessionId: "b",
		recordedAt: Date.now(),
		composed: false,
		inputStatus: "running" as const,
		turnId: "t",
	};
	const driver = { run: vi.fn() };
	const service = new ConversationService(board, driver, { ...state, messages: [m] }, save);
	await service.recover();
	expect((await service.snapshot(m.inputId)).inputStatus).toBe("unknown");
	expect(driver.run).not.toHaveBeenCalled();
	expect(await board.search(m.text)).toHaveLength(1);
});

it("只有当前回合能停止，拒绝并发另启，下一轮不受迟到停止影响", async () => {
	const { board, state, save } = await previewStorage(root);
	const service = new ConversationService(
		board,
		{
			async run(req) {
				await req.onStart(randomUUID(), "active");
				if (!req.signal.aborted)
					await new Promise<void>((ok) => req.signal.addEventListener("abort", () => ok(), { once: true }));
				return null;
			},
		},
		state,
		save,
	);
	const input = submission.parse({ inputId: randomUUID(), text: "试停" });
	await service.submit(input, "b");
	await expect(service.submit({ ...input, inputId: randomUUID() }, "visitor", "bbbbbbbbbbbb")).rejects.toThrow("进行");
	await vi.waitFor(async () => expect((await service.snapshot(input.inputId)).turnId).toBe("active"));
	expect(() => service.stop(input.inputId)).toThrow();
	expect(() => service.stop(input.inputId, "older")).toThrow();
	service.stop(input.inputId, "active");
	await vi.waitFor(async () => expect((await service.snapshot(input.inputId)).inputStatus).toBe("interrupted"));
	expect(() => service.stop(input.inputId, "active")).toThrow();
});

it("原话只收本人操作，选项绑定所见问题与修订，同号异文拒绝", async () => {
	const storage = createRecordsStorage(root);
	await ensureRecordsRoot(storage);
	const record: BrowserRecord = {
		v: 2,
		instanceId: "one",
		recordId: "sample",
		browserSessionId: "owner",
		channel: "cockpit",
		recordedAt: Date.now(),
		kind: "answer",
		entries: [
			{
				text: "备注",
				composed: false,
				question: {
					decisionQuestionId: "a",
					questionId: "group",
					itemId: "item",
					occurrenceId: "event",
					revision: "v1",
					text: "何时",
					options: ["明天", "今天"],
					selected: ["明天"],
				},
			},
		],
	};
	const proof = { actor: "verified_browser" as const, sessionId: "owner", rejectText: () => false };
	for (const actor of ["agent", "program"] as const)
		await expect(collectBrowserRecord(storage, record, { ...proof, actor })).rejects.toThrow("证据");
	await expect(collectBrowserRecord(storage, record, { ...proof, sessionId: "different" })).rejects.toThrow("证据");
	expect(
		(
			await Promise.all([collectBrowserRecord(storage, record, proof), collectBrowserRecord(storage, record, proof)])
		).sort(),
	).toEqual([false, true]);
	await expect(collectBrowserRecord(storage, { ...record, recordedAt: 1 }, proof)).rejects.toThrow("变化");
	await collectBrowserRecord(
		storage,
		{ ...record, kind: "comment", recordId: "second", entries: [{ text: "引文", composed: true }] },
		proof,
	);
	const { utterances } = await loadUtteranceIndex(storage);
	expect(utterances).toHaveLength(2);
	expect(utterances[0]?.question?.selected).toEqual(["明天"]);
	expect(verifyQuoteAgainstUtterance(utterances[1] ?? null, "引文")).toMatchObject({
		verified: true,
		grade: "pasted_or_composed",
	});
});

it("输入不接受自报身份、空正文或额度状况，两个定位目标不可混用", () => {
	const input = { inputId: randomUUID(), text: "示例" };
	expect(submission.safeParse({ ...input, actor: "verified_browser" }).success).toBe(false);
	expect(submission.safeParse({ ...input, text: "  " }).success).toBe(false);
	expect(safeForPreview("额度不多了")).toBe(false);
	expect(
		conversationSchema.safeParse({
			v: 1,
			cursor: 0,
			messages: [
				{
					...input,
					inputStatus: "received",
					browserSessionId: "b",
					recordedAt: 1,
					composed: false,
					itemRef: { itemId: "i", occurrenceId: "o", revision: "1" },
					conflictRef: { conflictId: "c", revision: "2" },
				},
			],
		}).success,
	).toBe(false);
});

it("按明确原生身份接续，不能误认同一线程为分身或接受错误 cwd", async () => {
	const threadId = randomUUID();
	const port = {
		request: vi.fn(async () => ({
			thread: { id: threadId, cwd: root },
			model: previewModel,
			approvalPolicy: "on-request",
			sandbox: { type: "readOnly" },
		})),
	};
	await expect(openPreviewThread(port, root, { method: "thread/resume", threadId })).resolves.toBe(threadId);
	await expect(openPreviewThread(port, root, { method: "thread/fork", threadId })).rejects.toThrow();
	await expect(openPreviewThread(port, root, { method: "thread/resume", threadId: randomUUID() })).rejects.toThrow();
	await expect(openPreviewThread(port, tmpdir())).rejects.toThrow();
});

it("首次持久化未完成时同号请求共享受理结果，异文或来源变化拒绝", async () => {
	const { board, state, save } = await previewStorage(root);
	let release = () => {};
	const block = new Promise<void>((resolve) => {
		release = resolve;
	});
	const driver = { run: vi.fn(async () => "模拟回复") };
	const service = new ConversationService(board, driver, state, async (next) => {
		await block;
		await save(next);
	});
	const input = submission.parse({ inputId: randomUUID(), text: "内容" });
	expect((await service.snapshot(input.inputId)).inputStatus).toBe("not_found");
	const one = service.submit(input, "b");
	const two = service.submit(input, "b");
	release();
	await Promise.all([one, two]);
	await expect(service.submit({ ...input, inputEvidence: "pasted" }, "b")).rejects.toThrow();
	await vi.waitFor(() => expect(driver.run).toHaveBeenCalledOnce());
	await service.close();
	const restored = await previewStorage(root);
	expect(restored.state.messages).toHaveLength(1);
	expect(restored.state.messages[0]?.reply).toBe("模拟回复");
});

it("结束落盘失败明确停止写入，收录失败不提交并能补收", async () => {
	const { board, state, save } = await previewStorage(root);
	const driver = { run: vi.fn(async () => "答复") };
	const broken = new ConversationService(
		{
			...board,
			record: async () => {
				throw new Error("storage");
			},
		},
		driver,
		state,
		save,
	);
	const input = submission.parse({ inputId: randomUUID(), text: "尚需补收" });
	await broken.submit(input, "b", "bbbbbbbbbbbb");
	await broken.close();
	expect((await broken.snapshot(input.inputId)).inputStatus).toBe("not_recorded");
	expect((await broken.snapshot()).messages.at(-1)?.reply).toBeUndefined();
	expect(driver.run).not.toHaveBeenCalled();
	const restored = await previewStorage(root);
	const failed = new ConversationService(restored.board, driver, restored.state, async (next) => {
		if (next.messages.at(-1)?.inputStatus === "completed") throw new Error("storage");
		await save(next);
	});
	await failed.recover();
	expect(await board.search("尚需补收")).toHaveLength(1);
	await failed.submit({ ...input, inputId: randomUUID() }, "b");
	await vi.waitFor(async () => expect((await failed.snapshot()).gaps.join("")).toContain("未能保存"));
	expect((await failed.snapshot()).writable).toBe(false);
	await failed.close();
});

it("多行和跨字段额度均不进入体验，纯文本答案与亲选选项分开", async () => {
	const storage = createRecordsStorage(root);
	const base: BrowserRecord = {
		v: 2,
		instanceId: "a",
		recordId: "r",
		browserSessionId: "s",
		recordedAt: 1,
		channel: "cockpit",
		kind: "answer",
		entries: [],
	};
	const q = {
		decisionQuestionId: "q",
		itemId: "item",
		occurrenceId: "o",
		questionId: "group",
		revision: "rev",
		text: "时间",
		options: [],
		selected: [],
	};
	const proof = {
		actor: "verified_browser" as const,
		sessionId: "s",
		rejectText: (value: string) => !safeForPreview(value),
	};
	expect(safeForPreview("周限\n20%")).toBe(false);
	await expect(
		collectBrowserRecord(
			storage,
			{ ...base, entries: [{ text: "不多了", composed: false, question: { ...q, text: "周限怎么样" } }] },
			proof,
		),
	).rejects.toThrow();
	await collectBrowserRecord(storage, { ...base, entries: [{ text: "明天", composed: true, question: q }] }, proof);
	await collectBrowserRecord(
		storage,
		{
			...base,
			recordId: "s",
			entries: [{ text: "附言", composed: true, question: { ...q, options: ["今天"], selected: ["今天"] } }],
		},
		proof,
	);
	const { utterances } = await loadUtteranceIndex(storage);
	expect(utterances[0]?.kind).toBe("typed");
	expect(verifyQuoteAgainstUtterance(utterances[0] ?? null, "明天")).toMatchObject({ grade: "pasted_or_composed" });
	expect(verifyQuoteAgainstUtterance(utterances[1] ?? null, "今天")).toMatchObject({ grade: "typed" });
	expect(verifyQuoteAgainstUtterance(utterances[1] ?? null, "附言")).toMatchObject({ grade: "pasted_or_composed" });
});

it("收录遇到坏记录仍能恢复界面，开场分别标明未收录和超时", async () => {
	const { board, state, save } = await previewStorage(root);
	const service = new ConversationService(
		{
			...board,
			record: async () => {
				throw new Error("invalid record");
			},
		},
		{ run: vi.fn() },
		{
			...state,
			messages: (["not_recorded", "timed_out"] as const).map((inputStatus) => ({
				inputId: randomUUID(),
				recordedAt: 1,
				text: "样例",
				composed: true,
				browserSessionId: "t",
				inputStatus,
			})),
		},
		save,
	);
	await service.recover();
	const { opening } = await service.snapshot();
	expect(opening.shortTerm).toContain("1 条原话未能保存");
	expect(opening.shortTerm).toContain("1 条结果未知");
});

it("普通跨句输入不按问答拼接，记录可重放", async () => {
	const { board } = await previewStorage(root);
	const text = "额度信息不给干活的 agent。重启后恢复连接。";
	await board.record({
		inputId: randomUUID(),
		recordedAt: 1,
		text,
		composed: true,
		browserSessionId: "t",
		inputStatus: "received",
	});
	expect(await board.search(text)).toHaveLength(1);
});

it("启动通知落盘瞬态失败后仍保留原生身份，查询不会重开", async () => {
	const { state, board, save } = await previewStorage(root);
	const thread = randomUUID();
	const service = new ConversationService(
		board,
		{
			async run(req) {
				await req.onStart(thread, "lost");
				return "不应作为已收到显示";
			},
		},
		state,
		async (next) => {
			if (next.messages.at(-1)?.inputStatus === "running") throw new Error("transient");
			await save(next);
		},
	);
	const input = submission.parse({ inputId: randomUUID(), text: "一次输入" });
	await service.submit(input, "t");
	await vi.waitFor(async () => expect((await service.snapshot(input.inputId)).inputStatus).toBe("unknown"));
	const loaded = await previewStorage(root);
	expect(loaded.state.threadId).toBe(thread);
	expect(loaded.state.messages.at(-1)?.turnId).toBe("lost");
});

const cleanHistory = { edits: 3, pasted: false, dropped: false, programmatic: false };
it.each([
	["纯键入", "typed", cleanHistory, true],
	["输入法组字", "ime", cleanHistory, true],
	["听写", "unknown", cleanHistory, true],
	["粘贴后继续修改", "typed", { ...cleanHistory, pasted: true }, false],
	["拖入", "typed", { ...cleanHistory, dropped: true }, false],
	["程序填入", "typed", { ...cleanHistory, programmatic: true }, false],
	["只有来源提示", "typed", undefined, false],
	["来源提示与撰写记录冲突", "pasted", cleanHistory, false],
] as const)("%s 经保存、重开与原话核验后决定分量正确", async (_name, inputEvidence, draftHistory, wholeTyped) => {
	const { board, state, save } = await previewStorage(root);
	const service = new ConversationService(board, { run: async () => "已收到" }, state, save);
	const text = "每周一发送测试周报。";
	const input = submission.parse({ inputId: randomUUID(), text, inputEvidence, draftHistory });
	await service.submit(input, "owner");
	await service.close();
	const restored = await previewStorage(root);
	const entry = restored.state.messages[0];
	expect(entry?.draftHistory).toEqual(draftHistory);
	expect(entry?.composed).toBe(!wholeTyped);
	const resumed = new ConversationService(restored.board, { run: vi.fn() }, restored.state, restored.save);
	await resumed.submit(input, "owner");
	await expect(resumed.submit({ ...input, draftHistory: { ...cleanHistory, edits: 5 } }, "owner")).rejects.toThrow(
		"不同",
	);
	const storage = createRecordsStorage(join(root, "intent"));
	const { utterances } = await loadUtteranceIndex(storage);
	const originals = utterances.filter((u) => u.text === text);
	expect(originals).toHaveLength(1);
	const utterance = originals[0];
	expect(verifyQuoteAgainstUtterance(utterance, text)).toMatchObject({
		verified: true,
		grade: wholeTyped ? "typed" : "pasted_or_composed",
	});
	async function status(content: string, strength: "stated_on_its_own" | "batch_approval") {
		const ref = await proposeDecision(storage, utterances, {
			content,
			strength,
			quotes: [{ source: "utterance_index", utteranceId: utterance.utteranceId, quoteText: content }],
			recordedBy: null,
		});
		const ledger = await loadDecisionLedger(storage, utterances);
		return answerCurrentDecision(ledger, ref.decisionId)?.current.status;
	}
	expect(await status(text, "stated_on_its_own")).toBe(wholeTyped ? "有效" : "未核对");
	expect(await status("测试周报", "stated_on_its_own")).toBe("未核对");
	expect(await status(text, "batch_approval")).toBe("未核对");
});

it("撰写证据不接受缺项和空记录", () => {
	const plain = { inputId: randomUUID(), text: "草稿", inputEvidence: "typed" };
	for (const draftHistory of [{}, { ...cleanHistory, edits: 0 }, { ...cleanHistory, pasted: undefined }]) {
		expect(submission.safeParse({ ...plain, draftHistory }).success).toBe(false);
	}
});

it("只在连接前能按输入号单独停止，终态确认不启动模型", async () => {
	const { board, state, save } = await previewStorage(root);
	let release = () => {};
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	const driver = { run: vi.fn() };
	const service = new ConversationService({ ...board, record: async () => wait }, driver, state, save);
	const input = submission.parse({ inputId: randomUUID(), text: "暂停" });
	await service.submit(input, "b");
	expect(() => service.stop(input.inputId, "不存在的回合")).toThrow();
	const stopped = service.stop(input.inputId);
	release();
	expect((await stopped)?.inputStatus).toBe("interrupted_before_start");
	expect(driver.run).not.toHaveBeenCalled();
});

it("新提交严格校验证据，存档只取已知字段，等价证据重放不依赖键顺序", async () => {
	const { board, state, save } = await previewStorage(root);
	const input = {
		inputId: randomUUID(),
		text: "次序测试",
		inputEvidence: "typed" as const,
		draftHistory: { ...cleanHistory, future: true },
	};
	expect(submission.safeParse(input).success).toBe(false);
	const restored = conversationSchema.parse({
		...state,
		messages: [{ ...input, recordedAt: 1, browserSessionId: "b", composed: false, inputStatus: "completed" }],
	});
	expect(restored.messages[0]?.draftHistory).toEqual(cleanHistory);
	const driver = { run: vi.fn() };
	const service = new ConversationService(board, driver, restored, save);
	await service.submit(
		{ ...input, draftHistory: { pasted: false, dropped: false, programmatic: false, edits: 3 } },
		"b",
	);
	expect(driver.run).not.toHaveBeenCalled();
});

it.each([
	["纯语音", false, cleanHistory],
	["远端语音", false, cleanHistory],
	["先键入再语音", false, { ...cleanHistory, edits: 5 }],
	["语音后手动校对", false, { ...cleanHistory, edits: 7 }],
	["混入粘贴", true, { ...cleanHistory, pasted: true }],
	["未知批量文字", true, cleanHistory],
] as const)("%s 受理后只把定稿交给会话和本人索引", async (_name, mixed, draftHistory) => {
	const { board, save } = await previewStorage(root);
	const old = conversationSchema.parse({ v: 6, messages: [], cursor: 0 });
	const driver = { run: vi.fn(async () => "合成回复") };
	const service = new ConversationService(board, driver, old, save);
	const original = "合成识别片段";
	const input = submission.parse({
		inputId: randomUUID(),
		text: "核对样本卡的进展",
		inputEvidence: "typed",
		draftHistory,
		voiceInput: { original, composed: _name === "未知批量文字" },
	});
	const origin = _name === "远端语音" ? "bbbbbbbbbbbb" : undefined;
	await service.submit(input, "browser", origin);
	await vi.waitFor(async () => expect((await service.snapshot(input.inputId)).inputStatus).toBe("completed"));
	expect(JSON.stringify(driver.run.mock.calls)).not.toContain(original);
	expect(JSON.stringify(await service.snapshot())).not.toContain(original);
	await service.close();
	const restored = await previewStorage(root);
	expect(restored.state.v).toBe(origin ? 8 : 7);
	if (origin) expect(conversationSchema.safeParse({ ...restored.state, v: 7 }).success).toBe(false);
	expect(restored.state.voiceOriginals?.[input.inputId]).toBe(original);
	expect(restored.state.messages[0]).toMatchObject({ composed: true });
	expect(conversationSchema.safeParse({ ...restored.state, v: 6 }).success).toBe(false);
	const next = new ConversationService(restored.board, driver, restored.state, restored.save);
	await next.submit(input, "browser", origin);
	for (const voiceInput of [
		undefined,
		{ original, composed: !input.voiceInput?.composed },
		{ original: "另一段", composed: false },
	]) {
		await expect(next.submit({ ...input, voiceInput }, "browser", origin)).rejects.toThrow("不同");
	}
	const read = await loadUtteranceIndex(createRecordsStorage(join(root, "intent")));
	const [entry] = read.utterances.filter((m) => m.text === input.text);
	const { records } = await readRecordLines(recordsPaths.browserSubmissions(join(root, "intent")));
	const saved = records.map((r) => browserRecordSchema.parse(r)).find((r) => r.recordId === input.inputId);
	expect(saved?.v).toBe(6);
	expect(saved?.openedFromInstanceId).toBe(origin);
	expect(browserRecordSchema.safeParse({ ...saved, v: 5 }).success).toBe(false);
	expect(entry?.inputMethod).toBe("voice");
	expect(entry?.spans.some((s) => s.kind === "pasted_or_composed")).toBe(mixed);
	expect(JSON.stringify(read.utterances)).not.toContain(original);
	await next.close();
});
it("普通键入按原有字段写第三版记录", async () => {
	const { board } = await previewStorage(root);
	const inputId = randomUUID();
	await board.record({
		inputId,
		browserSessionId: "person",
		text: "合成键入消息",
		inputEvidence: "typed",
		composed: false,
		draftHistory: cleanHistory,
		recordedAt: 123,
		inputStatus: "received",
	});
	const { records } = await readRecordLines(recordsPaths.browserSubmissions(join(root, "intent")));
	const saved = records.map((r) => browserRecordSchema.parse(r)).find((r) => r.recordId === inputId);
	expect(saved).toEqual({
		v: 3,
		instanceId: expect.any(String),
		recordId: inputId,
		browserSessionId: "person",
		recordedAt: 123,
		channel: "conversation",
		kind: "message",
		entries: [{ text: "合成键入消息", composed: false }],
	});
});
