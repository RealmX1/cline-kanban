import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isolatedCards, previewStorage } from "../../../src/chief-of-staff/board-port";
import { type ConversationDriver, ConversationService, submission } from "../../../src/chief-of-staff/conversation";
import { Hosting, RoleAuthority } from "../../../src/chief-of-staff/hosting";
import { previewModel } from "../../../src/chief-of-staff/native";
import { checkHistoryItem } from "../../../src/chief-of-staff/thread-transfer";
import type { Choice, Reservation } from "../../../src/chief-of-staff/topics";
import { runtimeBoardDataSchema } from "../../../src/core/api-contract";
import { createRecordsStorage, recordsPaths } from "../../../src/user-intent-records/records-storage";
import { loadTaskDecisionDependencies } from "../../../src/user-intent-records/task-decision-dependencies";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "dialog-test-"));
});
afterEach(async () => {
	vi.restoreAllMocks();
	await rm(root, { recursive: true, force: true });
});
const brief = {
	title: "合成表格",
	goal: "导出",
	observations: "合成样本",
	decisions: "两列",
	pending: "无",
	rejected: "无",
	acceptance: "按列读取",
};
function control() {
	const admin = Symbol();
	return new Hosting(
		join(root, "control"),
		[new RoleAuthority(join(root, "targets", "0"), "本地看板", admin)],
		"本机",
		admin,
		join(root, "keys"),
	);
}
function fixture() {
	const copy = vi.fn(async () => ({ nativeHash: "a", targetHash: "b", segment: "snapshot-example" }));
	return {
		copy,
		verify: async <T>(_r: Reservation, op: () => T) => op(),
		destination: () => join(root, "destination"),
		cwd: () => join(root, "worktree"),
	};
}
async function setup() {
	const host = control();
	const { change } = host.status();
	let choice: Choice = { route: "new", id: "", label: "导出", correctPrevious: false };
	const main = randomUUID();
	const threads: string[] = [];
	const run: ConversationDriver["run"] = async ({ threadId, forkFrom, onStart }) => {
		if (forkFrom) expect(forkFrom).toBe(main);
		const thread = threadId ?? randomUUID();
		threads.push(thread);
		await onStart(thread, randomUUID());
		return "方案";
	};
	const driver = { run, choose: async () => choice, seed: async () => main };
	const native = fixture();
	const cards = isolatedCards(root, host, native, previewModel);
	async function restore(fail = false) {
		const { board, state, save } = await previewStorage(root);
		return new ConversationService(
			board,
			driver,
			state,
			async (next) => {
				if (fail && next.messages.some((m) => m.handoff?.phase === "registering")) throw new Error("模拟断点");
				await save(next);
			},
			cards,
		);
	}
	let service = await restore();
	const send = async (text: string, decision?: Partial<Choice>, replyTo?: string) => {
		choice = { route: "new", id: "", label: text, correctPrevious: false, ...decision };
		const inputId = randomUUID();
		await service.submit(submission.parse({ text, inputId, replyTo }), "browser");
		await vi.waitFor(async () => expect((await service.snapshot()).writable).toBe(true));
		return inputId;
	};
	return {
		host,
		change,
		main,
		threads,
		native,
		service,
		send,
		restore,
		reset: async (fail = false) => {
			service = await restore(fail);
			return service;
		},
	};
}
function boardDb() {
	return new Database(join(root, "targets", "0", "backlog.sqlite"), { fileMustExist: true });
}
function readCards() {
	const db = boardDb();
	try {
		const json = String(db.prepare("SELECT board FROM snapshot").pluck().get());
		const board = runtimeBoardDataSchema.parse(JSON.parse(json));
		return board.columns.find((c) => c.id === "backlog")?.cards ?? [];
	} finally {
		db.close();
	}
}

it("两条分身按确切身份续聊，未知候选回主聊，纠正后排除旧依据", async () => {
	const { service, send, main, threads, change } = await setup();
	const a = await send("导出");
	const b = await send("配色");
	await send("加一列", { route: "continue", id: a });
	await send("刚才指配色", { route: "continue", id: b, correctPrevious: true });
	await send("还是原来的", { route: "continue", id: randomUUID() });
	await send("保留两列", {}, a);
	expect(threads[0]).not.toBe(threads[1]);
	expect(threads).toEqual([threads[0], threads[1], threads[0], threads[1], main, threads[0]]);
	await service.transfer({ topicId: a, cursor: service.cursor, brief, revision: 0, change, draft: "未发的草稿" });
	const cards = readCards();
	expect(cards).toHaveLength(1);
	expect(cards[0].taskAgentSessionInitialization?.sourceSessionId).toBe(threads[0]);
	expect(cards[0].prompt).not.toContain("加一列");
	expect(cards[0].prompt).toContain("归属已更正");
	expect(cards[0].prompt).not.toContain("未发的草稿");
	expect(cards[0].startInPlanMode).toBe(true);
	expect(cards[0].taskAgentPermissionMode).toBe("ask_for_every_tool_use");
	expect(await readFile(join(root, "task-message-drafts.json"), "utf8")).toContain("未发的草稿");
	expect(
		(await loadTaskDecisionDependencies(createRecordsStorage(join(root, "intent")))).quoteDependencies,
	).toHaveLength(2);
	expect(JSON.stringify(await service.snapshot())).not.toContain(threads[0]);
	await expect(send("追问", {}, a)).rejects.toThrow("已关闭");
	await send("再问", { route: "continue", id: a });
	expect(threads.at(-1)).toBe(main);
});

it("建卡后登记断点沿同一代恢复，重签保留分身和卡号，权限变更则冻结", async () => {
	const t = await setup();
	const id = await t.send("导出");
	const interrupted = await t.reset(true);
	const request = { topicId: id, cursor: interrupted.cursor, revision: 0, brief, change: t.change };
	await expect(interrupted.transfer(request)).rejects.toThrow("登记未确认");
	const original = readCards()[0];
	const service = await t.reset();
	await expect(service.transfer(request)).rejects.toThrow("变化");
	await service.transfer({ topicId: id, revision: 1, cursor: service.cursor, change: t.change });
	expect(t.native.copy).toHaveBeenCalledOnce();
	expect(readCards()).toHaveLength(1);
	await service.transfer({ ...request, revision: 1, cursor: service.cursor, brief: { ...brief, decisions: "三列" } });
	const revised = readCards()[0];
	expect(revised.id).toBe(original.id);
	expect(revised.createdAt).toBe(original.createdAt);
	expect(revised.taskAgentSessionInitialization).toEqual(original.taskAgentSessionInitialization);
	expect(revised.prompt).toContain("三列");
	expect((await previewStorage(root)).state.messages[0].handoff?.history).toHaveLength(2);
	const db = boardDb();
	try {
		db.exec("UPDATE snapshot SET board=json_set(board,'$.columns[0].cards[0].startInPlanMode',json('false'))");
	} finally {
		db.close();
	}
	await expect(
		service.transfer({ topicId: id, revision: 2, cursor: service.cursor, change: t.change }),
	).rejects.toThrow("变化");
	expect(t.threads).toHaveLength(1);
});

it("写者未知时冻结原讨论，切换后旧任无法落卡", async () => {
	const t = await setup();
	const id = await t.send("导出");
	t.native.copy.mockRejectedValueOnce(new Error("写锁冲突"));
	await expect(
		t.service.transfer({ topicId: id, cursor: t.service.cursor, revision: 0, brief, change: t.change }),
	).rejects.toThrow("原生写锁");
	expect((await t.service.snapshot()).messages[0].handoff?.phase).toBe("reserved");
	await expect(t.send("继续", {}, id)).rejects.toThrow("已关闭");
	const next = t.host.switchHost(t.change, "候补机");
	for (const change of [t.change, next.change]) {
		await expect(t.service.transfer({ topicId: id, cursor: t.service.cursor, revision: 1, change })).rejects.toThrow(
			"主持权",
		);
	}
	expect(() => readCards()).toThrow();
});
it("历史审查包括摘要、字符串数组和跨片段文字，其他工具项不带出", () => {
	expect(() => checkHistoryItem({ type: "reasoning", summary: ["额度不多了"] })).toThrow();
	expect(() => checkHistoryItem({ type: "reasoning", content: ["额度", "不多了"] })).toThrow();
	expect(() => checkHistoryItem({ type: "agentMessage", content: [], text: "额度不多了" })).toThrow();
	expect(() => checkHistoryItem({ type: "commandExecution" })).toThrow();
	expect(() => checkHistoryItem({ type: "userMessage", content: [{ type: "text", text: "模拟表格" }] })).not.toThrow();
});
it("前置校验失败不冻结讨论，核对首轮不重放草稿，修改不重复登记", async () => {
	const t = await setup();
	const id = await t.send("导出");
	const request = { topicId: id, revision: 0, cursor: t.service.cursor, change: t.change };
	await expect(t.service.transfer({ ...request, brief: { ...brief, title: "两  列" } })).rejects.toThrow("卡片名称");
	expect((await t.service.snapshot()).messages[0].handoff).toBeUndefined();
	expect(t.native.copy).not.toHaveBeenCalled();
	await t.service.transfer({ ...request, brief, draft: "尚未发送" });
	const saved = await readFile(join(root, "task-message-drafts.json"), "utf8");
	const check = { ...request, revision: 1, cursor: t.service.cursor };
	await t.service.transfer(check);
	expect(t.service.cursor).toBe(check.cursor);
	await t.service.transfer({ ...check, brief: { ...brief, goal: "新目标" } });
	expect(await readFile(join(root, "task-message-drafts.json"), "utf8")).toBe(saved);
	expect((await t.service.snapshot()).messages[0].handoff?.conflict).toBe(false);
});
it("依据和草稿的本地异步写未落盘时，目标端不得提前确认吊销", async () => {
	const host = control();
	const { change } = host.status();
	let finish = () => {};
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const save = host.registrar("本机", change)("本地看板", () => pending);
	const next = host.switchHost(change, "候补机");
	expect(next.targets[0].ready).toBe(false);
	finish();
	await save;
	expect(host.retry(next.change).targets[0].ready).toBe(true);
	await expect(async () => host.registrar("本机", change)("本地看板", async () => true)).rejects.toThrow("主持权");
});
it("按正文拼接跨块文字，拒绝非文字附件", () => {
	expect(() =>
		checkHistoryItem({
			type: "userMessage",
			content: [
				{ type: "text", text: "额" },
				{ type: "text", text: "度不多了" },
			],
		}),
	).toThrow("不可转交");
	expect(() => checkHistoryItem({ type: "userMessage", content: [{ type: "localImage", path: "example" }] })).toThrow(
		"不可转交",
	);
});
it("原生启动结果未明时，即便收到停止请求也不能声称尚未启动", async () => {
	const { state, board, save } = await previewStorage(root);
	let signalReached = () => {};
	const reached = new Promise<void>((resolve) => {
		signalReached = resolve;
	});
	const service = new ConversationService(
		board,
		{
			run: async ({ signal }) => {
				signalReached();
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				throw new Error("连接中断");
			},
		},
		state,
		save,
	);
	const id = randomUUID();
	await service.submit(submission.parse({ inputId: id, text: "模拟" }), "browser");
	await reached;
	expect((await service.stop(id))?.inputStatus).toBe("unknown");
});
it("首轮设置核对还要回读依据，缺失时拒绝且不擅自补登", async () => {
	const t = await setup();
	const id = await t.send("导出");
	await t.service.transfer({ topicId: id, revision: 0, cursor: t.service.cursor, change: t.change, brief });
	const file = recordsPaths.taskDecisionDependencies(join(root, "intent"));
	await rm(file);
	const cursor = t.service.cursor;
	await expect(t.service.transfer({ topicId: id, revision: 1, cursor, change: t.change })).rejects.toThrow(
		"登记记录不完整",
	);
	expect(t.service.cursor).toBe(cursor);
	await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
});
