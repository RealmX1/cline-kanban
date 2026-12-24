import {
	TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH,
	type TaskMessageDraftDocument,
	type TaskMessageDraftKey,
	type TaskMessageDraftSaveRequest,
	type TaskMessageDraftSaveResponse,
	taskMessageDraftSaveRequestSchema,
} from "@runtime-contract";
import { TRPCClientError } from "@trpc/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	TaskMessageCancelOutcome,
	TaskMessageDeliveryRequest,
	TaskMessageDeliveryStatus,
	TaskMessageDeliveryTransport,
	TaskMessageSendOutcome,
} from "@/runtime/task-message-delivery-transport";
import type { TaskMessageDraftDocumentApi } from "@/runtime/task-message-draft-query";
import { AUTOMATIC_RESEND_WINDOW_MS, TaskMessageDraftDelivery } from "@/state/task-message-draft-delivery";
import { serializeTaskMessageDraftKey, TaskMessageDraftSession } from "@/state/task-message-draft-session";

const keyA: TaskMessageDraftKey = {
	workspaceId: "ws",
	taskId: "a",
	taskCreatedAtEpochMs: 1,
	conversationSessionId: "a",
};
const keyB: TaskMessageDraftKey = { ...keyA, taskId: "b", conversationSessionId: "b" };

/** 运行时那一侧：与真实存储同样按版本比较后写入，可模拟断网与「写成功但答复丢了」。 */
class FakeDraftRuntime implements TaskMessageDraftDocumentApi {
	readonly documents = new Map<string, TaskMessageDraftDocument>();
	network: "online" | "offline" | "response_lost" = "online";
	rejectsEverySave = false;
	private revision = 0;

	list = async (knownRevision: string | undefined) => {
		if (this.network !== "online") throw new Error("network");
		const revision = String(this.revision);
		return { revision, documents: knownRevision === revision ? null : [...this.documents.values()] };
	};

	save = async (request: TaskMessageDraftSaveRequest): Promise<TaskMessageDraftSaveResponse> => {
		if (this.network === "offline") throw new Error("network");
		if (!taskMessageDraftSaveRequestSchema.safeParse(request).success || this.rejectsEverySave)
			throw new TRPCClientError("bad request", { result: { error: { data: { httpStatus: 400 } } } as never });
		const serializedKey = serializeTaskMessageDraftKey(request.key);
		const currentDocument = this.documents.get(serializedKey) ?? null;
		if ((currentDocument?.version ?? 0) !== request.expectedVersion) return { status: "conflict", currentDocument };
		const document = {
			...request.key,
			...request.content,
			version: request.expectedVersion + 1,
			updatedAtEpochMs: Date.now(),
			lastSaveId: request.saveId,
		};
		this.documents.set(serializedKey, document);
		this.revision++;
		if (this.network === "response_lost") throw new Error("network");
		return { status: "saved", document };
	};

	textOf(key: TaskMessageDraftKey): string | undefined {
		return this.documents.get(serializeTaskMessageDraftKey(key))?.text;
	}
}

/** 所属实例那一侧：按投递标识去重，记下真正写进会话的次数。 */
class FakeDeliveryTarget implements TaskMessageDeliveryTransport {
	readonly written: string[] = [];
	private readonly statusById = new Map<string, TaskMessageDeliveryStatus>();
	network: "online" | "offline" | "response_lost" = "online";
	statusOfNewDelivery: TaskMessageDeliveryStatus = { status: "in_progress", description: "等待确认" };

	private accept = async (request: TaskMessageDeliveryRequest): Promise<TaskMessageSendOutcome> => {
		if (this.network === "offline") return { status: "no_answer" };
		if (!this.statusById.has(request.deliveryRequestId)) {
			this.written.push(request.text);
			this.statusById.set(request.deliveryRequestId, this.statusOfNewDelivery);
		}
		return this.network === "response_lost" ? { status: "no_answer" } : { status: "accepted", chatMessage: null };
	};
	sendImmediately = vi.fn(this.accept);
	enqueueAfterAgentTurn = vi.fn(this.accept);
	readStatus = vi.fn(
		async (request: TaskMessageDeliveryRequest): Promise<TaskMessageDeliveryStatus> =>
			this.network === "offline"
				? { status: "unavailable" }
				: (this.statusById.get(request.deliveryRequestId) ?? { status: "never_registered" }),
	);
	cancel = vi.fn(async (): Promise<TaskMessageCancelOutcome> => "cancelled");
	observePushedStatuses = () => () => {};

	settleAll(status: TaskMessageDeliveryStatus): void {
		for (const id of this.statusById.keys()) this.statusById.set(id, status);
	}
}

let runtime: FakeDraftRuntime;
let target: FakeDeliveryTarget;

/** 一次页面加载：同一浏览器共用 localStorage，内存状态全新。 */
function openPage(api: TaskMessageDraftDocumentApi = runtime) {
	const session = new TaskMessageDraftSession(api);
	const delivery = new TaskMessageDraftDelivery(session, target);
	session.start();
	delivery.start();
	return { session, delivery };
}
const settle = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);

// 会话按页面生命周期启动、不提供卸载；测试结束时把它挂在 window / document 上的监听一并摘掉。
let detachPageListeners: () => void;

beforeEach(() => {
	vi.useFakeTimers();
	localStorage.clear();
	runtime = new FakeDraftRuntime();
	target = new FakeDeliveryTarget();
	const targets = [window, document].map((eventTarget) => ({
		eventTarget,
		added: vi.spyOn(eventTarget, "addEventListener"),
	}));
	detachPageListeners = () => {
		for (const { eventTarget, added } of targets) {
			for (const [type, listener] of added.mock.calls)
				eventTarget.removeEventListener(type, listener as EventListener);
			added.mockRestore();
		}
	};
});
afterEach(() => {
	detachPageListeners();
	vi.clearAllTimers();
	vi.useRealTimers();
});

/** 真实浏览器会把一个标签页的写入通知其他标签页；同一 window 里的几个会话要手动补上这一步。 */
function broadcastStorageWritesBetweenPages() {
	const setItem = Storage.prototype.setItem;
	const removeItem = Storage.prototype.removeItem;
	const notify = (key: string, newValue: string | null) =>
		window.setTimeout(() => window.dispatchEvent(new StorageEvent("storage", { key, newValue })), 1);
	const setSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
		setItem.call(this, key, value);
		notify(key, value);
	});
	const removeSpy = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(function (this: Storage, key) {
		removeItem.call(this, key);
		notify(key, null);
	});
	return () => {
		setSpy.mockRestore();
		removeSpy.mockRestore();
	};
}

describe("草稿的保存与同步", () => {
	it("断网时继续写，刷新后还在，恢复后内容完整补存", async () => {
		const first = openPage();
		await settle();
		runtime.network = "offline";
		first.session.setText(keyA, "任务 A", "断网前写的");
		await settle();
		first.session.setText(keyA, "任务 A", "断网前写的，断网后接着写的");
		await settle();
		expect(first.session.getView(keyA)).toMatchObject({ syncStatus: "offline", isStoredInBrowser: true });

		const reloaded = openPage();
		await settle();
		expect(reloaded.session.getView(keyA).text).toBe("断网前写的，断网后接着写的");
		expect(runtime.textOf(keyA)).toBeUndefined();

		runtime.network = "online";
		reloaded.session.reconnect();
		await settle();
		expect(runtime.textOf(keyA)).toBe("断网前写的，断网后接着写的");
		expect(reloaded.session.getView(keyA).syncStatus).toBe("synced");
	});

	it("草稿只属于写它的那张卡，也只标记那张卡", async () => {
		const { session } = openPage();
		session.setText(keyA, "任务 A", "只给 A");
		await settle();
		expect(session.getView(keyB).text).toBe("");
		expect(session.getTaskIndicator("ws", "a", 1)).toBe("unsent_text");
		expect(session.getTaskIndicator("ws", "b", 1)).toBe("none");
		// 同一短 ID 重建的卡。
		expect(session.getTaskIndicator("ws", "a", 2)).toBe("none");
	});

	it("换一台设备能接着写；写成功但答复丢失时，不会把自己的上一版当成冲突", async () => {
		const first = openPage();
		first.session.setText(keyA, "任务 A", "第一句");
		await settle();
		runtime.network = "response_lost";
		first.session.setText(keyA, "任务 A", "第一句，第二句");
		await settle(500);
		first.session.setText(keyA, "任务 A", "第一句，第二句，第三句");
		runtime.network = "online";
		await settle(5_000);
		expect(first.session.getView(keyA)).toMatchObject({ conflictingText: null, syncStatus: "synced" });
		expect(runtime.textOf(keyA)).toBe("第一句，第二句，第三句");

		localStorage.clear();
		const otherDevice = openPage();
		await settle();
		expect(otherDevice.session.getView(keyA).text).toBe("第一句，第二句，第三句");
	});

	it("两台设备都改过时两份都保留，用户选择之后才写入", async () => {
		const here = openPage();
		here.session.setText(keyA, "任务 A", "共同的开头");
		await settle();
		// 另一台设备：自己的浏览器存储，这里用直接写运行时代替。
		await runtime.save({
			key: keyA,
			content: { taskTitle: "任务 A", text: "共同的开头，手机上写的", outgoingMessages: [], lastDispatch: null },
			expectedVersion: 1,
			saveId: "phone",
		});
		here.session.setText(keyA, "任务 A", "共同的开头，电脑上写的");
		await settle();
		expect(here.session.getView(keyA)).toMatchObject({
			text: "共同的开头，电脑上写的",
			conflictingText: "共同的开头，手机上写的",
		});
		expect(runtime.textOf(keyA)).toBe("共同的开头，手机上写的");
		expect(here.delivery.send(keyA, "immediate")).toBe(false);

		here.session.setText(keyA, "任务 A", "共同的开头，电脑上写的。继续");
		await settle();
		expect(here.session.getView(keyA).conflictingText).toBe("共同的开头，手机上写的");

		here.session.resolveConflict(keyA, "keep_both");
		await settle();
		expect(runtime.textOf(keyA)).toBe("共同的开头，电脑上写的。继续\n\n共同的开头，手机上写的");
		expect(here.session.getView(keyA)).toMatchObject({ conflictingText: null, syncStatus: "synced" });
	});

	it("同一浏览器的两个标签页看到同一份草稿，错过通知的那页再写也不盖掉对方", async () => {
		const stopBroadcast = broadcastStorageWritesBetweenPages();
		const first = openPage();
		const second = openPage();
		await settle();
		first.session.setText(keyA, "任务 A", "第一页写的");
		await settle();
		expect(second.session.getView(keyA).text).toBe("第一页写的");
		stopBroadcast();

		// 后台标签页被冻结时收不到通知：第一页又写了，第二页在旧内容上接着写。
		first.session.setText(keyA, "任务 A", "第一页写的，又补了一句");
		second.session.setText(keyA, "任务 A", "第一页写的，第二页接的");
		expect(second.session.getView(keyA)).toMatchObject({
			text: "第一页写的，第二页接的",
			conflictingText: "第一页写的，又补了一句",
		});
	});

	it("浏览器存储写不进去时如实标明，仍会同步到运行时", async () => {
		const { session } = openPage();
		await settle();
		const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new DOMException("full", "QuotaExceededError");
		});
		session.setText(keyA, "任务 A", "很长的内容");
		expect(session.getView(keyA).isStoredInBrowser).toBe(false);
		await settle();
		expect(runtime.textOf(keyA)).toBe("很长的内容");
		setItem.mockRestore();
	});

	it("存过一版之后浏览器存储才写满：继续写不会把自己的旧副本当成冲突，待确认的消息也不丢", async () => {
		const { session, delivery } = openPage();
		session.setText(keyA, "任务 A", "存得进去的一版");
		await settle();
		const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new DOMException("full", "QuotaExceededError");
		});
		session.setText(keyA, "任务 A", "存得进去的一版，再长就存不下");
		session.setText(keyA, "任务 A", "存得进去的一版，再长就存不下了");
		expect(session.getView(keyA)).toMatchObject({
			text: "存得进去的一版，再长就存不下了",
			conflictingText: null,
			isStoredInBrowser: false,
		});
		delivery.send(keyA, "immediate");
		await settle(600);
		session.setText(keyA, "任务 A", "下一条");
		expect(session.getView(keyA)).toMatchObject({
			text: "下一条",
			conflictingText: null,
			outgoingMessages: [{ text: "存得进去的一版，再长就存不下了" }],
		});
		setItem.mockRestore();
	});

	it("另一页刚写的字，不会被本页的后台保存或运行时对齐盖掉", async () => {
		const first = openPage();
		const second = openPage();
		second.session.setText(keyA, "任务 A", "开头");
		// 第二页的保存还没发出，第一页（没收到通知）就接着写了更多。
		first.session.reconnect();
		first.session.setText(keyA, "任务 A", "开头，第一页接着写了很多");
		await settle(5_000);
		expect(JSON.stringify({ ...localStorage })).toContain("第一页接着写了很多");
		expect(runtime.textOf(keyA)).toBe("开头，第一页接着写了很多");
		second.session.reconnect();
		await settle(2_000);
		for (const { session } of [first, second])
			expect(session.getView(keyA)).toMatchObject({ text: "开头，第一页接着写了很多", conflictingText: null });
	});

	it("一页把草稿发完清空，另一页接着写的新草稿留得住", async () => {
		const first = openPage();
		const second = openPage();
		target.statusOfNewDelivery = { status: "delivered" };
		first.session.setText(keyA, "任务 A", "先发这条");
		await settle();
		first.delivery.send(keyA, "immediate");
		await settle(5_000);
		expect(first.session.getView(keyA).outgoingMessages).toEqual([]);
		second.session.reconnect();
		second.session.setText(keyA, "任务 A", "第二页的新草稿");
		// 第一页此时才处理迟到的通知，再走一轮保存与对齐。
		first.session.reconnect();
		await settle(2_000);
		expect(openPage().session.getView(keyA).text).toBe("第二页的新草稿");
		expect(runtime.textOf(keyA)).toBe("第二页的新草稿");
	});

	it("迟到的冲突答复不会把另一页已存好的新内容退回旧版", async () => {
		const second = openPage();
		second.session.setText(keyA, "任务 A", "第一版");
		await settle();
		// 第一页的保存按旧版本号发出，到达和答复都拖得很久。
		let arrive = () => {};
		let answer = () => {};
		const arrival = new Promise<void>((resolve) => {
			arrive = resolve;
		});
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const first = openPage({
			list: runtime.list,
			save: async (request) => {
				await arrival;
				const response = await runtime.save(request);
				await answered;
				return response;
			},
		});
		await settle();
		first.session.setText(keyA, "任务 A", "第一页改的");
		await settle();
		second.session.reconnect();
		second.session.setText(keyA, "任务 A", "第二版");
		await settle();
		expect(runtime.textOf(keyA)).toBe("第二版");
		arrive();
		await settle(10);
		second.session.setText(keyA, "任务 A", "第二版，又写了很多");
		await settle();
		expect(runtime.textOf(keyA)).toBe("第二版，又写了很多");
		answer();
		await settle(10);
		for (const { session } of [first, openPage()])
			expect(session.getView(keyA)).toMatchObject({ text: "第二版，又写了很多", conflictingText: null });
		await settle(5_000);
		expect(runtime.textOf(keyA)).toBe("第二版，又写了很多");
	});

	it("解决冲突的同时另一页又改了正文：新改的那份继续留给用户选", async () => {
		const phone = openPage();
		phone.session.setText(keyA, "任务 A", "共同的开头");
		await settle();
		runtime.network = "offline";
		phone.session.setText(keyA, "任务 A", "这边的改法");
		await settle();
		runtime.network = "online";
		const serializedKey = serializeTaskMessageDraftKey(keyA);
		const document = runtime.documents.get(serializedKey);
		if (!document) throw new Error("草稿没有存进运行时");
		await runtime.save({
			key: keyA,
			content: { taskTitle: "任务 A", text: "那边的改法", outgoingMessages: [], lastDispatch: null },
			expectedVersion: document.version,
			saveId: "other-device",
		});
		phone.session.reconnect();
		await settle();
		expect(phone.session.getView(keyA).conflictingText).toBe("那边的改法");

		// 没有转发 storage 事件，等于第一页还没看到这次改动。
		openPage().session.setText(keyA, "任务 A", "另一页刚写的");
		phone.session.resolveConflict(keyA, "use_other");
		const view = phone.session.getView(keyA);
		expect([view.text, view.conflictingText]).toEqual(["那边的改法", "另一页刚写的"]);
	});

	it("标题过长照样存得进去；运行时明确不收时如实说明，不当成断网反复重试", async () => {
		const { session } = openPage();
		session.setText(keyA, "长".repeat(1_000), "正文");
		await settle();
		expect(session.getView(keyA).syncStatus).toBe("synced");
		expect(openPage().session.getView(keyA).text).toBe("正文");

		runtime.rejectsEverySave = true;
		const save = vi.spyOn(runtime, "save");
		session.setText(keyA, "任务 A", "不被接受的内容");
		await settle(60_000);
		expect(session.getView(keyA)).toMatchObject({ text: "不被接受的内容", syncStatus: "rejected" });
		expect(save).toHaveBeenCalledOnce();
		runtime.rejectsEverySave = false;
		session.setText(keyA, "任务 A", "改过之后");
		await settle();
		expect(session.getView(keyA).syncStatus).toBe("synced");
	});

	it("两份接起来放不下时不截断，继续保留两份", async () => {
		const here = openPage();
		const half = "甲".repeat(TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH - 10);
		here.session.setText(keyA, "任务 A", "开头");
		await settle();
		await runtime.save({
			key: keyA,
			content: { taskTitle: "任务 A", text: half, outgoingMessages: [], lastDispatch: null },
			expectedVersion: 1,
			saveId: "phone",
		});
		here.session.setText(keyA, "任务 A", "开头，这边又写了一段不短的内容");
		await settle();
		here.session.resolveConflict(keyA, "keep_both");
		expect(here.session.getView(keyA)).toMatchObject({
			text: "开头，这边又写了一段不短的内容",
			conflictingText: half,
			notice: { tone: "danger" },
		});
		// 输入框清空、另一处那份还没选：找回入口仍然找得到。
		here.session.setText(keyA, "任务 A", "");
		expect(here.session.getTaskIndicator("ws", "a", 1)).toBe("unsent_text");
	});
});

describe("发送与送达", () => {
	it("确认送达之前文字一直保留，确认后才清除并记入刚发出", async () => {
		const { session, delivery } = openPage();
		session.setText(keyA, "任务 A", "请检查日志");
		expect(delivery.send(keyA, "immediate")).toBe(true);
		await settle(3_000);
		expect(session.getView(keyA)).toMatchObject({
			text: "",
			outgoingMessages: [{ text: "请检查日志", phase: "accepted" }],
		});
		target.settleAll({ status: "delivered" });
		await settle(10_000);
		expect(session.getView(keyA).outgoingMessages).toEqual([]);
		expect(session.getIndex()).toMatchObject([
			{ lastDispatch: { kind: "message_delivered", textPreview: "请检查日志" } },
		]);
	});

	it("请求已到达但答复丢失，断线重试、刷新后继续核验，都只送达一次", async () => {
		const first = openPage();
		target.network = "response_lost";
		first.session.setText(keyA, "任务 A", "只能送一次");
		first.delivery.send(keyA, "immediate");
		await settle(5_000);
		target.network = "offline";
		await settle(20_000);
		openPage();
		await settle(5_000);
		target.network = "online";
		window.dispatchEvent(new Event("online"));
		target.settleAll({ status: "delivered" });
		await settle(20_000);
		expect(target.written).toEqual(["只能送一次"]);
		expect(first.session.getView(keyA)).toMatchObject({ text: "", outgoingMessages: [] });
	});

	it("请求根本没到达：核对后所属实例没有这一条，恢复后自动补发一次", async () => {
		const { session, delivery } = openPage();
		target.network = "offline";
		session.setText(keyA, "任务 A", "断网时点的发送");
		delivery.send(keyA, "immediate");
		await settle(30_000);
		expect(session.getView(keyA).outgoingMessages).toMatchObject([{ phase: "submitting" }]);
		target.network = "online";
		target.statusOfNewDelivery = { status: "delivered" };
		window.dispatchEvent(new Event("online"));
		await settle(5_000);
		expect(target.written).toEqual(["断网时点的发送"]);
		expect(session.getView(keyA)).toMatchObject({ text: "", outgoingMessages: [] });
	});

	it("确定没送到时文字回到输入框并说明原因，期间新写的内容也保留", async () => {
		const { session, delivery } = openPage();
		session.setText(keyA, "任务 A", "第一条");
		delivery.send(keyA, "immediate");
		await settle(600);
		session.setText(keyA, "任务 A", "正在写的第二条");
		target.settleAll({ status: "not_delivered", reason: "会话没有在运行" });
		await settle(5_000);
		expect(session.getView(keyA)).toMatchObject({
			text: "第一条\n\n正在写的第二条",
			outgoingMessages: [],
			notice: { tone: "danger", message: "没有送达：会话没有在运行" },
		});
	});

	it("两个标签页同时核验同一条消息，没送到时只放回一份", async () => {
		const stopBroadcast = broadcastStorageWritesBetweenPages();
		const first = openPage();
		const second = openPage();
		first.session.setText(keyA, "任务 A", "只该有一份");
		first.delivery.send(keyA, "immediate");
		await settle(600);
		target.settleAll({ status: "not_delivered", reason: "会话结束" });
		await settle(20_000);
		expect(target.written).toEqual(["只该有一份"]);
		for (const { session } of [first, second])
			expect(session.getView(keyA)).toMatchObject({ text: "只该有一份", outgoingMessages: [] });
		expect(runtime.textOf(keyA)).toBe("只该有一份");
		stopBroadcast();
	});

	it("可能已送达时停下等用户决定，不自动重发；用户要求重发才换新标识", async () => {
		const { session, delivery } = openPage();
		target.statusOfNewDelivery = { status: "possibly_delivered", reason: "没有证据" };
		session.setText(keyA, "任务 A", "结果未知");
		delivery.send(keyA, "immediate");
		await settle(120_000);
		const [message] = session.getView(keyA).outgoingMessages;
		expect(message).toMatchObject({ phase: "outcome_unknown", note: "没有证据" });
		expect(target.written).toHaveLength(1);
		expect(session.getTaskIndicator("ws", "a", 1)).toBe("needs_attention");

		target.statusOfNewDelivery = { status: "delivered" };
		delivery.resendAsNewDelivery(keyA, message?.deliveryRequestId ?? "");
		await settle(5_000);
		expect(target.written).toHaveLength(2);
		expect(session.getView(keyA).outgoingMessages).toEqual([]);
	});

	it("断线超过自动补发时限后不再替用户发出，核实没发过就放回输入框", async () => {
		const { session, delivery } = openPage();
		target.network = "offline";
		session.setText(keyA, "任务 A", "很久以前点的发送");
		delivery.send(keyA, "immediate");
		await settle(AUTOMATIC_RESEND_WINDOW_MS + 60_000);
		target.network = "online";
		window.dispatchEvent(new Event("online"));
		await settle(20_000);
		expect(target.written).toEqual([]);
		expect(session.getView(keyA)).toMatchObject({ text: "很久以前点的发送", outgoingMessages: [] });
	});

	it("连续点两次发送按顺序逐条送达，后一条不会取代前一条", async () => {
		const { session, delivery } = openPage();
		session.setText(keyA, "任务 A", "第一条");
		delivery.send(keyA, "immediate");
		await settle(10);
		session.setText(keyA, "任务 A", "第二条");
		delivery.send(keyA, "immediate");
		await settle(5_000);
		expect(target.written).toEqual(["第一条"]);
		target.settleAll({ status: "delivered" });
		await settle(10_000);
		expect(target.written).toEqual(["第一条", "第二条"]);
	});

	it("本轮结束后发走队列，撤回后文字回到输入框", async () => {
		const { session, delivery } = openPage();
		session.setText(keyA, "任务 A", "等这轮完了再看");
		delivery.send(keyA, "after_agent_turn");
		await settle(600);
		expect(target.enqueueAfterAgentTurn).toHaveBeenCalledOnce();
		expect(target.sendImmediately).not.toHaveBeenCalled();
		const id = session.getView(keyA).outgoingMessages[0]?.deliveryRequestId ?? "";
		target.cancel.mockResolvedValueOnce("unconfirmed");
		expect(await delivery.cancel(keyA, id)).toBe("unconfirmed");
		expect(session.getView(keyA)).toMatchObject({ text: "", outgoingMessages: [{ text: "等这轮完了再看" }] });
		expect(await delivery.cancel(keyA, id)).toBe("cancelled");
		expect(session.getView(keyA)).toMatchObject({ text: "等这轮完了再看", outgoingMessages: [] });
	});

	it("答复丢失但其实已送达，重试前先核对，不会因为这时会话不可用而误报没送达", async () => {
		const { session, delivery } = openPage();
		target.network = "response_lost";
		target.statusOfNewDelivery = { status: "delivered" };
		session.setText(keyA, "任务 A", "已经送到了");
		delivery.send(keyA, "immediate");
		await settle(500);
		target.network = "online";
		target.sendImmediately.mockResolvedValue({ status: "refused", reason: "任务已结案" });
		await settle(5_000);
		expect(target.sendImmediately).toHaveBeenCalledOnce();
		expect(session.getView(keyA)).toMatchObject({ text: "", outgoingMessages: [], notice: null });
	});

	it("/clear 没有投递记录：没拿到答复就交给用户判断，刷新后也不自动再执行", async () => {
		const first = openPage();
		target.sendImmediately.mockResolvedValue({ status: "no_answer" });
		first.session.setText(keyA, "任务 A", "/clear");
		first.delivery.send(keyA, "immediate");
		// 另一页看到「正在发送」时，等发出它的那一页先得出结论。
		const second = openPage();
		await settle(200_000);
		expect(target.sendImmediately).toHaveBeenCalledOnce();
		second.session.reconnect();
		expect(second.session.getView(keyA).outgoingMessages).toMatchObject([
			{ text: "/clear", phase: "outcome_unknown" },
		]);
	});

	it("写满 50 万字的消息没送达，输入框空着就原样放回", async () => {
		const { session, delivery } = openPage();
		const longest = "甲".repeat(TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH);
		session.setText(keyA, "任务 A", longest);
		target.sendImmediately.mockResolvedValue({ status: "refused", reason: "会话没有启动" });
		delivery.send(keyA, "immediate");
		await settle();
		expect(session.getView(keyA).text.length).toBe(TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH);
		expect(session.getView(keyA).outgoingMessages).toEqual([]);
	});

	it("登记前就被拒、输入框又放不下：标明没有送达，留着由用户放回", async () => {
		const { session, delivery } = openPage();
		const long = "甲".repeat(TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH - 10);
		session.setText(keyA, "任务 A", long);
		target.sendImmediately.mockImplementation(async () => {
			session.setText(keyA, "任务 A", "期间又写了一段不短的内容");
			return { status: "refused", reason: "任务已结案" };
		});
		delivery.send(keyA, "immediate");
		await settle(120_000);
		const [message] = session.getView(keyA).outgoingMessages;
		expect(message).toMatchObject({ text: long, phase: "not_delivered" });
		expect(message?.note).toContain("任务已结案");
		expect(session.getTaskIndicator("ws", "a", 1)).toBe("needs_attention");
		const id = message?.deliveryRequestId ?? "";
		delivery.putBackIntoEditor(keyA, id);
		expect(session.getView(keyA).outgoingMessages).toHaveLength(1);
		session.setText(keyA, "任务 A", "");
		delivery.putBackIntoEditor(keyA, id);
		expect(session.getView(keyA)).toMatchObject({ text: long, outgoingMessages: [] });
	});

	it("撤回请求断网时按没能确认处理，继续核对", async () => {
		const { session, delivery } = openPage();
		session.setText(keyA, "任务 A", "想撤回");
		delivery.send(keyA, "immediate");
		await settle(600);
		target.cancel.mockRejectedValueOnce(new Error("network"));
		const id = session.getView(keyA).outgoingMessages[0]?.deliveryRequestId ?? "";
		expect(await delivery.cancel(keyA, id)).toBe("unconfirmed");
	});

	it("没送达但输入框放不下时不截断，腾出空间后可以放回", async () => {
		const { session, delivery } = openPage();
		const long = "甲".repeat(TASK_MESSAGE_DRAFT_TEXT_MAX_LENGTH - 10);
		session.setText(keyA, "任务 A", long);
		delivery.send(keyA, "immediate");
		await settle(600);
		session.setText(keyA, "任务 A", "期间又写了一段不短的内容");
		target.settleAll({ status: "not_delivered", reason: "会话结束" });
		await settle(5_000);
		expect(session.getView(keyA)).toMatchObject({
			text: "期间又写了一段不短的内容",
			outgoingMessages: [{ text: long, phase: "not_delivered" }],
		});
		session.setText(keyA, "任务 A", "");
		delivery.putBackIntoEditor(keyA, session.getView(keyA).outgoingMessages[0]?.deliveryRequestId ?? "");
		expect(session.getView(keyA)).toMatchObject({ text: long, outgoingMessages: [] });
	});

	it("同一毫秒连发两条仍分先后", async () => {
		const { session, delivery } = openPage();
		session.setText(keyA, "任务 A", "第一条");
		delivery.send(keyA, "immediate");
		session.setText(keyA, "任务 A", "第二条");
		delivery.send(keyA, "immediate");
		await settle(2_000);
		expect(target.written).toEqual(["第一条"]);
	});
});

describe("先键入再录音的本页证据", () => {
	it("键入标记不写本机副本和运行时，旧端忽略扩展字段时也仅保存一次", async () => {
		const save = vi.fn((request: TaskMessageDraftSaveRequest) =>
			runtime.save(taskMessageDraftSaveRequestSchema.parse(request)),
		);
		const { session } = openPage({ list: runtime.list, save });
		session.setText(keyA, "任务 A", "先", undefined, true);
		session.setText(keyA, "任务 A", "先写", undefined, true);
		await settle(3000);
		expect(save).toHaveBeenCalledTimes(1);
		expect(save.mock.calls[0]?.[0].content).not.toHaveProperty("keyboardOnly");
		expect(JSON.stringify(localStorage)).not.toContain("keyboardOnly");
		expect(session.getView(keyA).syncStatus).toBe("synced");
		session.setText(keyA, "任务 A", "先写再说", "再说");
		expect(session.getView(keyA).voiceInput).toEqual({ original: "再说", composed: false });
	});
	it("重载后同文草稿缺少当页证据，继续键入不改变保守判定", async () => {
		const first = openPage();
		first.session.setText(keyA, "任务 A", "先写", undefined, true);
		await settle();
		const second = openPage();
		second.session.setText(keyA, "任务 A", "先写字", undefined, true);
		second.session.setText(keyA, "任务 A", "先写字再说", "再说");
		expect(second.session.getView(keyA).voiceInput?.composed).toBe(true);
	});
	it("粘贴和程序填入打断键入证据，清空后可重新开始", () => {
		const { session } = openPage();
		session.setText(keyA, "任务 A", "手写", undefined, true);
		session.setText(keyA, "任务 A", "手写粘贴");
		session.setText(keyA, "任务 A", "手写粘贴补字", undefined, true);
		session.setText(keyA, "任务 A", "手写粘贴补字语音", "语音");
		expect(session.getView(keyA).voiceInput?.composed).toBe(true);
		session.setText(keyA, "任务 A", "");
		session.setText(keyA, "任务 A", "键入", undefined, true);
		session.setText(keyA, "任务 A", "键入语音", "语音");
		expect(session.getView(keyA).voiceInput?.composed).toBe(false);
	});
});
