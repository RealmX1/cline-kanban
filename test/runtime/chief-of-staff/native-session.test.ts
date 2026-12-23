import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	interpretLocalInput,
	type NativeNotice,
	pickRecords,
	readReportTurn,
	trialDriver,
	type withPreviewCodex,
} from "../../../src/chief-of-staff/native";
import { startSession } from "../../../src/chief-of-staff/native-session";

let root: string;
let close: (() => Promise<void>) | undefined;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "test-native-"));
	await mkdir(join(root, "workspace"));
});
afterEach(async () => {
	await close?.();
	close = undefined;
	await rm(root, { recursive: true, force: true });
});
type Turn = { threadId: string; turnId: string; text: string; effort: unknown };
const signal = () => new AbortController().signal;
const catalog = [
	JSON.stringify(["原话", "W1", "样张目录用量字段"]),
	JSON.stringify(["卡片", "C1", "底色浓度35%"]),
].join("\n");
const answer = JSON.stringify({ answer: "合成样张已校对。", ids: ["C1"], quotes: [{ id: "C1", text: "样张" }] });
function holdOnce(name: string) {
	let arrive!: () => void;
	let release!: () => void;
	const entered = new Promise<void>((resolve) => {
		arrive = resolve;
	});
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	let first = true;
	return {
		entered,
		release,
		before: async (method: string) => {
			if (first && method === name) {
				first = false;
				arrive();
				await held;
			}
		},
	};
}
async function setup(before?: (method: string) => Promise<void>) {
	const broken = vi.fn();
	let notice!: NativeNotice;
	let lose!: () => void;
	let connections = 0;
	const threads: Record<string, unknown>[] = [];
	const turns: Turn[] = [];
	const released: string[] = [];
	const subscribed: string[] = [];
	const interrupted: Record<string, unknown>[] = [];
	const options = { wrongMode: false, wrongReply: false, early: false };
	const complete = ({ threadId, turnId }: Turn, text: string, status = "completed") => {
		notice("item/completed", { threadId, turnId, item: { type: "agentMessage", text } });
		notice("turn/completed", { threadId, turn: { id: turnId, status } });
	};
	const connect: typeof withPreviewCodex = async (_home, cwd, operation, onNotification, _signal, onClosed) => {
		connections++;
		notice = onNotification;
		lose = () => onClosed?.();
		return operation({
			request: async (method, params) => {
				if (before) await before(method);
				if (method === "thread/start" || method === "thread/resume") {
					threads.push(params);
					const id = String(params.threadId ?? randomUUID());
					subscribed.push(id);
					return {
						thread: {
							id,
							cwd,
							ephemeral: options.wrongMode ? false : !!params.ephemeral,
						},
						model: params.model,
						approvalPolicy: params.approvalPolicy,
						sandbox: { type: "readOnly" },
					};
				}
				if (method === "turn/start") {
					const threadId = String(params.threadId);
					const turnId = randomUUID();
					const text = String((params.input as { text: string }[])[0]?.text);
					const turn = { threadId, turnId, text, effort: params.effort };
					turns.push(turn);
					if (options.early) complete(turn, answer);
					return { threadId: options.wrongReply ? randomUUID() : threadId, turn: { id: turnId } };
				}
				if (method === "thread/unsubscribe") {
					released.push(String(params.threadId));
					return {};
				}
				if (method === "turn/interrupt") {
					interrupted.push(params);
					return {};
				}
				if (method === "thread/turns/list")
					return {
						data: [
							{
								id: "report",
								status: "completed",
								items: [{ id: "input", type: "userMessage", content: [{ type: "text", text: "核对完成" }] }],
							},
						],
						nextCursor: null,
					};
				throw Error("不支持的请求");
			},
		});
	};
	close = await startSession(root, broken, connect);
	return {
		connect,
		threads,
		turns,
		complete,
		lose,
		broken,
		released,
		subscribed,
		interrupted,
		options,
		connections: () => connections,
	};
}
it("不同临时线程共用一条连接。目录在问题前，取消路由不影响查证，也不接收别的回合的答复", async () => {
	const f = await setup();
	const route = new AbortController();
	const choice = trialDriver(root).choose?.("话题资料", route.signal);
	const response = pickRecords(root, catalog, "排版进展？", signal());
	await vi.waitFor(() => expect(f.turns).toHaveLength(2));
	const query = f.turns.find((t) => t.text.includes("样张目录"));
	const topic = f.turns.find((t) => t.text === "话题资料");
	if (!query || !topic) throw Error("缺少合成回合");
	expect(query.threadId).not.toBe(topic.threadId);
	expect(query.text.indexOf("样张目录")).toBeLessThan(query.text.indexOf("排版进展"));
	expect(query.effort).toBe("low");
	expect(f.threads).toHaveLength(2);
	for (const thread of f.threads) {
		expect(thread).toMatchObject({ ephemeral: true, approvalPolicy: "on-request", sandbox: "read-only" });
		expect(thread.developerInstructions).not.toContain("不能修改文件、图片、代码或卡片");
	}
	route.abort();
	await expect(choice).resolves.toBeUndefined();
	expect(f.interrupted).toEqual([{ threadId: topic.threadId, turnId: topic.turnId }]);
	f.complete({ ...query, threadId: topic.threadId }, "旧线程");
	f.complete({ ...query, turnId: topic.turnId }, "旧回合");
	f.complete(query, answer);
	await expect(response).resolves.toBe(answer);
	expect(f.released.sort()).toEqual([query.threadId, topic.threadId].sort());
	expect(f.connections()).toBe(1);
	expect(f.broken).not.toHaveBeenCalled();
});
it("不合规的线程、串线的回执和受限回复均不可用。下一次仍能在原连接上查证和回读", async () => {
	const f = await setup();
	f.options.wrongMode = true;
	await expect(pickRecords(root, catalog, "排版", signal())).rejects.toThrow("原生线程");
	expect(f.turns).toEqual([]);
	expect(f.released).toHaveLength(1);
	f.options.wrongMode = false;
	f.options.wrongReply = true;
	await expect(pickRecords(root, catalog, "排版", signal())).rejects.toThrow("原生回合");
	f.options.wrongReply = false;
	const filtered = pickRecords(root, catalog, "排版", signal());
	await vi.waitFor(() => expect(f.turns).toHaveLength(2));
	f.complete(f.turns[1], "usage limit exceeded");
	await expect(filtered).rejects.toThrow("回复不可显示");
	f.options.early = true;
	await expect(pickRecords(root, catalog, "排版", signal())).resolves.toBe(answer);
	const threadId = randomUUID();
	await expect(readReportTurn(root, threadId, "核对完成", signal())).resolves.toBe("report");
	expect(f.threads.at(-1)).toMatchObject({ threadId });
	expect(f.threads.at(-1)?.ephemeral).toBeUndefined();
	expect(f.connections()).toBe(1);
	expect(f.broken).not.toHaveBeenCalled();
});
it("断管结束在途判读，同一宿主不能重复启动，也不能自动重放。正常关闭无掉线通知", async () => {
	const f = await setup();
	await expect(startSession(root, f.broken, f.connect)).rejects.toThrow("已经启动");
	const intent = interpretLocalInput(root, "只检查日期", null, signal(), []);
	await vi.waitFor(() => expect(f.turns).toHaveLength(1));
	f.lose();
	f.lose();
	await expect(intent).rejects.toThrow("连接已结束");
	await expect(pickRecords(root, catalog, "排版", signal())).rejects.toThrow("未连接");
	expect(f.broken).toHaveBeenCalledTimes(1);
	await close?.();
	close = await startSession(root, f.broken, f.connect);
	await close();
	expect(f.connections()).toBe(2);
	expect(f.broken).toHaveBeenCalledTimes(1);
});

it("常规对话续接指定线程，插入的查证单独开临时线程且各自释放订阅", async () => {
	const f = await setup();
	f.options.early = true;
	const driver = trialDriver(root);
	const opening = { longTerm: "", shortTerm: "", asOf: "", gaps: [], decisions: [] };
	const request = { text: "合成对话", opening, signal: signal(), onStart: async () => {} };
	await driver.run(request);
	const threadId = f.turns[0].threadId;
	await pickRecords(root, catalog, "排版", signal());
	await driver.run({ ...request, threadId });
	expect(f.turns[1].threadId).not.toBe(threadId);
	expect(f.turns[2].threadId).toBe(threadId);
	expect(f.threads[1].developerInstructions).not.toContain("不能修改文件、图片、代码或卡片");
	for (const i of [0, 2]) {
		expect(f.threads[i].developerInstructions).toContain("不能修改文件、图片、代码或卡片");
		expect(f.threads[i].developerInstructions).toContain("不要请用户上传材料");
		expect(f.threads[i].developerInstructions).toContain("只能由看板派给执行卡");
	}
	expect(f.threads.map((t) => t.ephemeral)).toEqual([undefined, true, undefined]);
	expect(f.released).toEqual(f.turns.map((t) => t.threadId));
	expect(f.connections()).toBe(1);
});

it("开线程尚未返回时先取消等待，迟到的订阅精确释放，不给该线程提交回合", async () => {
	const gate = holdOnce("thread/start");
	const f = await setup(gate.before);
	const route = new AbortController();
	const choice = trialDriver(root).choose?.("旧问题", route.signal);
	await gate.entered;
	route.abort();
	await expect(choice).resolves.toBeUndefined();
	f.options.early = true;
	await expect(pickRecords(root, catalog, "页码", signal())).resolves.toBe(answer);
	expect(f.released).toHaveLength(1);
	gate.release();
	await vi.waitFor(() => expect(f.released).toHaveLength(2));
	expect(f.released).toEqual(f.subscribed);
	expect(f.turns.map((t) => t.threadId)).toEqual([f.subscribed[0]]);
	expect(f.broken).not.toHaveBeenCalled();
});
it("临时回合等待受理时可取消，迟到的受理结果只中断同一线程与回合", async () => {
	const gate = holdOnce("turn/start");
	const f = await setup(gate.before);
	const controller = new AbortController();
	const result = pickRecords(root, catalog, "封面", controller.signal);
	await gate.entered;
	controller.abort();
	await expect(result).rejects.toThrow();
	expect(f.interrupted).toHaveLength(0);
	gate.release();
	await vi.waitFor(() => expect(f.released).toHaveLength(1));
	const { threadId, turnId } = f.turns[0];
	expect(f.interrupted).toEqual([{ threadId, turnId }]);
	expect(f.released).toEqual([threadId]);
	expect(f.broken).not.toHaveBeenCalled();
});
it("持久回合提交后取消仍要等回执，先写入准确回合号再结束", async () => {
	const gate = holdOnce("turn/start");
	const f = await setup(gate.before);
	const controller = new AbortController();
	const onStart = vi.fn(async () => {});
	const running = trialDriver(root).run({
		text: "检查印刷样张",
		opening: { longTerm: "", shortTerm: "", asOf: "", gaps: [], decisions: [] },
		signal: controller.signal,
		onStart,
	});
	await gate.entered;
	controller.abort();
	expect(onStart).not.toHaveBeenCalled();
	gate.release();
	await vi.waitFor(() => expect(onStart).toHaveBeenCalledOnce());
	const { threadId, turnId } = f.turns[0];
	expect(onStart).toHaveBeenCalledWith(threadId, turnId);
	expect(f.interrupted).toEqual([{ threadId, turnId }]);
	f.complete(f.turns[0], "取消", "interrupted");
	await expect(running).resolves.toBeNull();
	expect(f.released).toEqual([threadId]);
});
it("回读中途取消可立即返回，再读同一线程须等旧订阅释放", async () => {
	const gate = holdOnce("thread/turns/list");
	const f = await setup(gate.before);
	const controller = new AbortController();
	const id = randomUUID();
	const reading = readReportTurn(root, id, "核对完成", controller.signal);
	await gate.entered;
	controller.abort();
	await expect(reading).rejects.toThrow();
	const retry = readReportTurn(root, id, "核对完成", signal());
	f.options.early = true;
	await expect(pickRecords(root, catalog, "页码", signal())).resolves.toBe(answer);
	expect(f.subscribed.filter((t) => t === id)).toHaveLength(1);
	gate.release();
	await expect(retry).resolves.toBe("report");
	expect(f.released.filter((t) => t === id)).toHaveLength(2);
	expect(f.broken).not.toHaveBeenCalled();
});

it("模型调用拒绝同条跨字段暴露的状况、重复编号、绝对路径和受限问题", async () => {
	for (const denied of [
		JSON.stringify(["原话", "W1", "预估用量", "70%"]),
		JSON.stringify(["原话", "W1", "用量"]) + "\n" + JSON.stringify(["原话", "W1", "70%"]),
		JSON.stringify(["卡片", "C1", "/private/fixture/file"]),
	])
		await expect(pickRecords(root, denied, "合成问题", signal())).rejects.toThrow("目录不可转交");
	await expect(pickRecords(root, catalog, "本周额度50%", signal())).rejects.toThrow("目录不可转交");
});

it("原生回复被拦时，只允许本轮在册的编号返回父进程", async () => {
	const f = await setup();
	const result = pickRecords(root, catalog, "样张", signal());
	await vi.waitFor(() => expect(f.turns).toHaveLength(1));
	f.complete(
		f.turns[0],
		JSON.stringify({
			answer: "用量为70%",
			ids: ["W1", "C1", "W99", "/private/fixture"],
			quotes: [{ id: "W1", text: "不允许传回的引文" }],
		}),
	);
	expect(JSON.parse(await result)).toEqual({ ids: ["W1", "C1"] });
});
