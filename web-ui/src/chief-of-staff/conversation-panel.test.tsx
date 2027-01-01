import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageActive } from "@/hooks/use-page-activity";
import {
	BrowserAccessLost,
	ConversationPanel,
	type ConversationTransport,
	RejectedInput,
	RemoteUnavailable,
	type Snapshot,
	StaleReference,
} from "./conversation-panel";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let stream: TestEvents;
class TestEvents {
	static CLOSED = 2;
	readyState = 1;
	onmessage = () => {};
	onerror = () => {};
	close = vi.fn();
	constructor() {
		stream = this;
	}
}
function previewApi(snapshot: unknown) {
	return async (_input: RequestInfo | URL, init?: RequestInit) => {
		const action = typeof init?.body === "string" ? JSON.parse(init.body).action : undefined;
		return Response.json(action === "search" ? [] : snapshot);
	};
}
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("EventSource", TestEvents);
	vi.stubGlobal(
		"fetch",
		vi.fn(
			previewApi({
				messages: [],
				writable: true,
				cursor: 0,
				inputStatus: "not_found",
				opening: { decisions: [], gaps: [], asOf: "2026-01-01T00:00:00Z" },
			}),
		),
	);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(() => {
	act(() => root.unmount());
	container.remove();
	sessionStorage.clear();
	localStorage.clear();
	vi.unstubAllGlobals();
});

it("断线后的草稿先查原输入号，确认未找到时只恢复编辑", async () => {
	sessionStorage.setItem("chief-preview-pending", "input");
	sessionStorage.setItem("chief-preview-draft", "保留的文字");
	await act(async () => root.render(<ConversationPanel />));
	await act(async () => stream.onmessage());
	expect(container.querySelector("textarea")?.readOnly).toBe(true);
	const restore = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("恢复编辑"));
	expect(restore).toBeTruthy();
	act(() => restore?.click());
	expect(container.querySelector("textarea")?.value).toBe("保留的文字");
	expect(container.querySelector("textarea")?.readOnly).toBe(false);
	expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain('"send"');
});
it("过期事件连接给出重新进入的办法", async () => {
	await act(async () => root.render(<ConversationPanel />));
	act(() => {
		stream.readyState = 2;
		stream.onerror();
	});
	expect(container.textContent).toContain("刷新页面重新连接");
});

async function mountChat() {
	await act(async () => root.render(<ConversationPanel />));
	await act(async () => stream.onmessage());
	const field = container.querySelector("textarea");
	if (!field) throw new Error("对话输入框缺失");
	return field;
}
function enter(field: HTMLTextAreaElement, text: string, inputType = "insertText") {
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, text);
		field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
	});
}
async function submitted() {
	await act(async () => {
		container.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
	});
	const calls = vi
		.mocked(fetch)
		.mock.calls.flatMap(([, init]) => (typeof init?.body === "string" ? [JSON.parse(init.body)] : []));
	return calls.filter((c) => c.action === "send").at(-1)?.input;
}
const clean = { edits: 1, pasted: false, dropped: false, programmatic: false };
it.each(["insertText", "insertCompositionText", "insertFromDictation"])("%s 不记粘贴或填入", async (inputType) => {
	const field = await mountChat();
	if (inputType === "insertCompositionText")
		act(() => {
			field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		});
	enter(field, "一个测试", inputType);
	expect((await submitted()).draftHistory).toEqual(clean);
});
it("粘贴、拖放与程序填入可累计，重开和继续打字都不洗掉来源", async () => {
	let field = await mountChat();
	act(() => {
		[...container.querySelectorAll("button")].find((b) => b.textContent?.includes("上次周报"))?.click();
	});
	expect(field.value).not.toBe("");
	act(() => {
		field.dispatchEvent(
			Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { getData: () => "试贴" } }),
		);
	});
	enter(field, "试贴");
	act(() => {
		field.dispatchEvent(
			Object.assign(new Event("drop", { bubbles: true }), { dataTransfer: { getData: () => "拖入" } }),
		);
	});
	enter(field, "拖入并修改");
	act(() => root.unmount());
	root = createRoot(container);
	field = await mountChat();
	expect(field.value).toBe("拖入并修改");
	enter(field, "拖入并修改。");
	expect((await submitted()).draftHistory).toEqual({ edits: 4, pasted: true, dropped: true, programmatic: true });
});
it.each(["insertFromPaste", "insertFromDrop"])("只有原生 %s 事件也可识别，清空后新稿重新记录", async (type) => {
	const field = await mountChat();
	enter(field, "模拟片段", type);
	const saved = JSON.parse(sessionStorage.getItem("chief-preview-draft-v2") ?? "{}");
	expect(saved.history[type === "insertFromPaste" ? "pasted" : "dropped"]).toBe(true);
	enter(field, "", "deleteContentBackward");
	enter(field, "重新键入");
	expect((await submitted()).draftHistory).toEqual(clean);
});
it("旧草稿没有撰写记录，追加打字不补造证据", async () => {
	sessionStorage.setItem("chief-preview-draft", "旧文字");
	const field = await mountChat();
	enter(field, "旧文字补充");
	expect(await submitted()).not.toHaveProperty("draftHistory");
});

it.each(["", "insertFromYank", "insertReplacementText", "insertTranspose", "unexpected"])(
	"缺少可识别键入类型 %s 不会产生干净证据",
	async (type) => {
		const field = await mountChat();
		enter(field, "外部填入", type);
		const { draftHistory, inputEvidence } = await submitted();
		expect(inputEvidence).not.toBe("typed");
		if (type === "insertFromYank") expect(draftHistory.pasted).toBe(true);
		else {
			expect(inputEvidence).toBe("unknown");
			expect(draftHistory).toBeUndefined();
		}
	},
);
it.each(["insertReplacementText", "insertTranspose"])("有连续键入记录时 %s 保留来源", async (type) => {
	const field = await mountChat();
	const prefix = "只看标题".repeat(12);
	enter(field, type === "insertTranspose" ? `${prefix}期日` : `${prefix}日其`);
	enter(field, `${prefix}日期`, type);
	expect(await submitted()).toMatchObject({ inputEvidence: "typed", draftHistory: { ...clean, edits: 2 } });
});
it("自动纠错不清除粘贴、拖放、程序填入记录，和粘贴同次发生仍按粘贴处理", async () => {
	const field = await mountChat();
	act(() => [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("上次周报"))?.click());
	enter(field, "拖入", "insertFromDrop");
	act(() => {
		field.dispatchEvent(
			Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { getData: () => "时间" } }),
		);
	});
	enter(field, "拖入时间", "insertReplacementText");
	enter(field, "拖入日期", "insertReplacementText");
	expect((await submitted()).draftHistory).toEqual({ edits: 4, pasted: true, dropped: true, programmatic: true });
});
it("整段替换和无记录的旧稿纠错不补造键入证据", async () => {
	sessionStorage.setItem("chief-preview-draft", "试算旧稿");
	const field = await mountChat();
	enter(field, "试算旧稿。", "insertReplacementText");
	expect((await submitted()).inputEvidence).toBe("unknown");
	enter(field, "短语");
	enter(field, "这是系统整段换入的文字".repeat(6), "insertReplacementText");
	expect((await submitted()).inputEvidence).toBe("unknown");
});
it.each(["historyUndo", "historyRedo"])("清空重写后 %s 不凭当前撰写历史为跨稿内容作证", async (type) => {
	const field = await mountChat();
	enter(field, "最初的粘贴", "insertFromPaste");
	enter(field, "", "deleteContentBackward");
	enter(field, "写");
	enter(field, "最初的粘贴", type);
	expect(await submitted()).not.toHaveProperty("draftHistory");
});
it("撤销后重开仍提示来源不明，清空重写后可以重新提交整条键入", async () => {
	let field = await mountChat();
	enter(field, "修改前");
	enter(field, "原稿", "historyUndo");
	enter(field, "原稿。", "insertReplacementText");
	act(() => root.unmount());
	root = createRoot(container);
	field = await mountChat();
	expect(container.textContent).toContain("无法确认整条键入");
	const clear = [...container.querySelectorAll("button")].find((b) => b.textContent === "清空重写");
	act(() => clear?.click());
	expect(field.value).toBe("");
	expect(document.activeElement).toBe(field);
	expect(container.textContent).not.toContain("无法确认整条键入");
	enter(field, "这次只核对日期。");
	expect(await submitted()).toMatchObject({ inputEvidence: "typed", draftHistory: clean });
});
it("没有文本落入的粘贴和拖放不改变键入证据", async () => {
	const field = await mountChat();
	for (const kind of ["paste", "drop"])
		act(() => {
			field.dispatchEvent(new Event(kind, { bubbles: true }));
		});
	enter(field, "手打");
	expect((await submitted()).draftHistory).toEqual(clean);
});
it("同一批输入不丢掉来源，重开时还原来源提示并忽略未来附加字段", async () => {
	let field = await mountChat();
	act(() => {
		enter(field, "粘贴", "insertFromPaste");
		enter(field, "粘贴后补充");
	});
	const key = "chief-preview-draft-v2";
	const saved = JSON.parse(sessionStorage.getItem(key) ?? "{}");
	saved.history.extra = true;
	sessionStorage.setItem(key, JSON.stringify(saved));
	act(() => root.unmount());
	root = createRoot(container);
	field = await mountChat();
	expect(field.value).toBe("粘贴后补充");
	const data = await submitted();
	expect(data.inputEvidence).toBe("mixed");
	expect(data.draftHistory).toEqual({ ...clean, pasted: true, edits: 2 });
});
it.each(["chief-preview-draft", "chief-preview-draft-v2"])("重开后按输入号确认已发送，清理 %s", async (key) => {
	localStorage.setItem(key, key.endsWith("v2") ? JSON.stringify({ text: "已发", history: clean }) : "已发");
	sessionStorage.setItem("chief-preview-pending", "example");
	vi.mocked(fetch).mockResolvedValueOnce(
		new Response(
			JSON.stringify({
				messages: [{ inputId: "example", text: "已发", recordedAt: 1, reply: "ok" }],
				cursor: 0,
				opening: { decisions: [], gaps: [] },
			}),
		),
	);
	const field = await mountChat();
	expect(field.value).toBe("");
	expect(localStorage.getItem(key)).toBeNull();
	expect(sessionStorage.getItem("chief-preview-pending")).toBeNull();
});

it("组字中来源不明不算键入，失焦和清空后不残留组字标志", async () => {
	const field = await mountChat();
	act(() => {
		field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
	});
	enter(field, "来源未知", "");
	expect((await submitted()).inputEvidence).toBe("unknown");
	act(() => {
		field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
		field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
	});
	enter(field, "明确键入");
	expect((await submitted()).inputEvidence).toBe("typed");
});
it("拖入只含链接的文本仍记录拖放", async () => {
	const field = await mountChat();
	act(() => {
		field.dispatchEvent(
			Object.assign(new Event("drop", { bubbles: true }), {
				dataTransfer: { getData: (type: string) => (type === "text/uri-list" ? "https://example.invalid" : "") },
			}),
		);
	});
	enter(field, "https://example.invalid");
	expect((await submitted()).draftHistory.dropped).toBe(true);
});
it("未发生插入的文字粘贴在下一次手动编辑前失效", async () => {
	const field = await mountChat();
	vi.useFakeTimers();
	try {
		act(() => {
			field.dispatchEvent(
				Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { getData: () => "取消的粘贴" } }),
			);
			vi.advanceTimersByTime(1);
		});
	} finally {
		vi.useRealTimers();
	}
	enter(field, "手打");
	expect((await submitted()).draftHistory).toEqual(clean);
});
it("确认当前页旧草稿时不清除其他页面的不同草稿", async () => {
	sessionStorage.setItem("chief-preview-draft", "此页");
	sessionStorage.setItem("chief-preview-pending", "prior");
	localStorage.setItem("chief-preview-draft", "另页");
	vi.mocked(fetch).mockResolvedValueOnce(
		new Response(
			JSON.stringify({
				messages: [{ inputId: "prior", text: "此页", recordedAt: 1, reply: "ok" }],
				cursor: 0,
				opening: { decisions: [], gaps: [] },
			}),
		),
	);
	const field = await mountChat();
	expect(field.value).toBe("");
	expect(localStorage.getItem("chief-preview-draft")).toBe("另页");
});

it("进入已转卡的修订页不会自行提交新版，未确认目标逐台显示", async () => {
	const show = HTMLDialogElement.prototype.showModal;
	HTMLDialogElement.prototype.showModal = vi.fn();
	try {
		const snapshot = {
			messages: [
				{
					inputId: "one",
					inputStatus: "completed",
					recordedAt: 1,
					text: "合成题面",
					reply: "完成",
					topic: { id: "one", label: "讨论" },
					handoff: {
						phase: "ready",
						revision: 1,
						cardId: "example",
						brief: {
							title: "样例",
							goal: "合成题面",
							observations: "无",
							decisions: "无",
							pending: "无",
							rejected: "无",
							acceptance: "完成",
						},
					},
				},
			],
			writable: true,
			cursor: 0,
			opening: { decisions: [], gaps: [], asOf: "2026-01-01T00:00:00Z" },
			hosting: {
				host: "本机",
				targets: [
					{ board: "本地看板", ready: true },
					{ board: "备用看板", ready: false },
				],
			},
		};
		vi.mocked(fetch).mockImplementation(previewApi(snapshot));
		await mountChat();
		expect(container.textContent).toContain("备用看板未确认");
		const click = async (label: string) => {
			const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
			if (!button) throw new Error(label);
			await act(async () => button.click());
		};
		await click("未启动 · example");
		await click("修订未启动卡");
		expect(container.querySelector('input[name="goal"]')).toBeTruthy();
		expect(JSON.stringify(vi.mocked(fetch).mock.calls)).not.toContain('"transfer"');
	} finally {
		HTMLDialogElement.prototype.showModal = show;
	}
});

it("嵌入未启用时不打开预览连接，草稿与独立页隔离", async () => {
	sessionStorage.setItem("chief-preview-draft", "其他输入");
	const transport = { snapshot: async () => null, wait: vi.fn(), send: vi.fn(), stop: vi.fn() };
	await act(async () => root.render(<ConversationPanel embedded={transport} />));
	expect(container.textContent).toContain("对话尚未接入");
	expect(container.querySelector("textarea")?.value).toBe("");
	expect(fetch).not.toHaveBeenCalled();
	expect(transport.wait).not.toHaveBeenCalled();
});

it("试用状态变化时从未启动恢复连接，卸载后不再拉取", async () => {
	vi.useFakeTimers();
	try {
		let active = false;
		const snapshot = vi.fn(async () =>
			active
				? {
						cursor: 1,
						generation: "ready",
						writable: true,
						inputStatus: "not_found" as const,
						opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
						gaps: [],
						asOf: "now",
						messages: [],
					}
				: null,
		);
		const wait = vi.fn(() => new Promise<string>(() => {}));
		await act(async () =>
			root.render(<ConversationPanel embedded={{ snapshot, wait, send: vi.fn(), stop: vi.fn() }} />),
		);
		expect(container.textContent).toContain("对话尚未接入");
		const wake = () =>
			act(async () => {
				window.dispatchEvent(new Event("chief-trial-changed"));
				await vi.advanceTimersByTimeAsync(1);
			});
		active = true;
		await wake();
		expect(container.textContent).toContain("已连接");
		expect(wait).toHaveBeenCalledOnce();
		await act(async () => root.render(null));
		await wake();
		expect(snapshot).toHaveBeenCalledTimes(2);
	} finally {
		vi.useRealTimers();
	}
});

it("切换详情不换所见引用，发送回执丢失只查原号；定位回原消息", async () => {
	const reference = { itemRef: { itemId: "sample", occurrenceId: "once", revision: "one" } };
	const current = { conflictRef: { conflictId: "color", revision: "two", partId: "quote" } };
	const base = {
		cursor: 0,
		generation: "now",
		messages: [],
		opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
		gaps: [],
		asOf: "now",
		writable: true,
		inputStatus: "not_found" as const,
	};
	let inputId = "";
	const transport = {
		snapshot: vi.fn(async () =>
			inputId
				? {
						...base,
						cursor: 1,
						messages: [
							{
								...reference,
								inputId,
								text: "附件",
								recordedAt: 1,
								composed: false,
								inputStatus: "completed" as const,
							},
						],
					}
				: base,
		),
		wait: vi.fn(() => new Promise<string>(() => {})),
		send: vi.fn(async (input: { inputId: string }) => {
			inputId = input.inputId;
			throw new Error("丢失回执");
		}),
		stop: vi.fn(),
	};
	const renderReference = vi.fn(() => <span>查看附件</span>);
	const render = (subject: typeof reference | typeof current, restoreInputId?: string) =>
		act(async () =>
			root.render(
				<ConversationPanel
					embedded={transport}
					subject={subject}
					renderReference={renderReference}
					restoreInputId={restoreInputId}
				/>,
			),
		);
	await render(reference);
	const link = [...container.querySelectorAll("button")].find((b) => b.textContent === "引用当前事项");
	expect(link).toBeTruthy();
	act(() => link?.click());
	const box = container.querySelector("textarea");
	if (!box) throw new Error("缺输入框");
	enter(box, "附件");
	await render(current);
	expect(container.textContent).toContain("仍引用先前事项");
	await act(async () => {
		container.querySelector("form")?.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
	});
	expect(transport.send).toHaveBeenCalledTimes(1);
	expect(transport.send).toHaveBeenCalledWith(expect.objectContaining(reference));
	expect(transport.snapshot).toHaveBeenCalledWith(inputId);
	expect(renderReference).toHaveBeenCalledWith(expect.objectContaining({ ...reference, inputId }));
	expect(box.value).toBe("");
	expect(sessionStorage.getItem("chief-embedded-pending")).toBeNull();
	const article = container.querySelector("article");
	if (!article) throw new Error("缺引用消息");
	article.scrollIntoView = vi.fn();
	await render(current, inputId);
	expect(document.activeElement).toBe(article);
	expect(fetch).not.toHaveBeenCalled();
});

it("组字确认的回车不触发发送，结束后回车只发一次", async () => {
	const field = await mountChat();
	const key = () =>
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	act(() => {
		field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
	});
	enter(field, "合成输入", "insertCompositionText");
	const sends = () =>
		vi
			.mocked(fetch)
			.mock.calls.filter(
				([, options]) => typeof options?.body === "string" && JSON.parse(options.body).action === "send",
			);
	await act(async () => {
		key();
	});
	expect(sends()).toHaveLength(0);
	await act(async () => {
		field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
		key();
	});
	expect(sends()).toHaveLength(0);
	await new Promise((resolve) => setTimeout(resolve, 0));
	await act(async () => {
		key();
	});
	expect(sends()).toHaveLength(1);
});

it("嵌入长请求原号续等，失效才读快照，撤权清空私有视图，退出取消等待", async () => {
	const base = {
		cursor: 1,
		generation: "a",
		messages: [
			{ inputId: "sample", text: "已显示的文字", inputStatus: "completed" as const, recordedAt: 1, composed: false },
		],
		opening: { decisions: [], gaps: [], shortTerm: "", longTerm: "", asOf: "now" },
		inputStatus: "not_found" as const,
		writable: false,
		asOf: "now",
		gaps: ["存储暂停写入"],
	};
	let wake: (tag: string) => void = () => {};
	let count = 0;
	const snapshot = vi.fn(async () => {
		if (count) throw new BrowserAccessLost();
		return base;
	});
	const wait = vi.fn(async (tag: string, _signal: AbortSignal) => {
		if (!count++) {
			return tag;
		}
		return new Promise<string>((resolve) => {
			wake = resolve;
		});
	});
	vi.useFakeTimers();
	try {
		await act(async () =>
			root.render(<ConversationPanel embedded={{ snapshot, wait, send: vi.fn(), stop: vi.fn() }} />),
		);
		expect(container.textContent).toContain("存储暂停写入");
		expect(container.textContent).toContain("已显示的文字");
		expect(wait).toHaveBeenCalledTimes(2);
		expect(snapshot).toHaveBeenCalledTimes(1);
		await act(async () => {
			wake("b");
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(snapshot).toHaveBeenCalledTimes(2);
		expect(container.textContent).not.toContain("已显示的文字");
		expect(container.textContent).toContain("会话已失效");
		await act(async () => root.render(null));
		expect(wait.mock.calls[1]?.[1].aborted).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});
it("过期引用不能偷换，解除旧版后正文保留", async () => {
	const base = {
		cursor: 0,
		generation: "a",
		messages: [],
		opening: { decisions: [], gaps: [], shortTerm: "", longTerm: "", asOf: "now" },
		inputStatus: "not_found" as const,
		writable: true,
		asOf: "now",
		gaps: [],
	};
	const transport = {
		snapshot: async () => base,
		wait: () => new Promise<string>(() => {}),
		send: async () => {
			throw new StaleReference("引用已失效");
		},
		stop: vi.fn(),
	};
	await act(async () =>
		root.render(
			<ConversationPanel
				embedded={transport}
				subject={{ conflictRef: { conflictId: "format", revision: "one", partId: "quote" } }}
			/>,
		),
	);
	act(() => [...container.querySelectorAll("button")].find((el) => el.textContent === "引用当前矛盾")?.click());
	const field = container.querySelector("textarea");
	if (!field) throw new Error("没有输入框");
	enter(field, "这份草稿不能丢");
	await act(async () => {
		container.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
	});
	expect(container.textContent).toContain("引用已失效");
	expect(sessionStorage.getItem("chief-embedded-subject")).toBeNull();
	expect(field.value).toBe("这份草稿不能丢");
	expect(field.readOnly).toBe(false);
});

it("卸载时中止仍在等待的对话长请求", async () => {
	const wait = vi.fn((_tag: string, _signal: AbortSignal) => new Promise<string>(() => {}));
	const snapshot = async () => ({
		cursor: 0,
		generation: "first",
		messages: [],
		opening: { decisions: [], gaps: [], shortTerm: "", longTerm: "", asOf: "now" },
		inputStatus: "not_found" as const,
		writable: true,
		asOf: "now",
		gaps: [],
	});
	await act(async () =>
		root.render(<ConversationPanel embedded={{ snapshot, wait, send: vi.fn(), stop: vi.fn() }} />),
	);
	const signal = wait.mock.calls[0]?.[1];
	expect(signal?.aborted).toBe(false);
	await act(async () => root.render(null));
	expect(signal?.aborted).toBe(true);
});

it("返回原消息只定位一次，保留恢复号也跟随新消息，主动上滚后保持阅读位置", async () => {
	vi.useFakeTimers();
	try {
		const entry = (inputId: string) => ({
			inputId,
			text: inputId,
			itemRef: inputId === "first" ? { itemId: "item", revision: "a", occurrenceId: "one" } : undefined,
			recordedAt: 1,
			composed: false,
			inputStatus: "completed" as const,
		});
		const messages = [entry("first"), entry("second")];
		let cursor = 2;
		let wake: (generation: string) => void = () => {};
		const transport = {
			snapshot: async () => ({
				cursor,
				generation: String(cursor),
				messages: [...messages],
				opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
				gaps: [],
				asOf: "now",
				writable: true,
				inputStatus: "not_found" as const,
			}),
			wait: () =>
				new Promise<string>((resolve) => {
					wake = resolve;
				}),
			send: vi.fn(),
			stop: vi.fn(),
		};
		const render = (restoreInputId?: string) =>
			act(async () => {
				root.render(
					<ConversationPanel
						embedded={transport}
						restoreInputId={restoreInputId}
						renderReference={() => <input aria-label="简版回答" />}
					/>,
				);
			});
		const update = async (id?: string) => {
			if (id) messages.push(entry(id));
			await act(async () => {
				wake(String(++cursor));
				await vi.advanceTimersByTimeAsync(1);
			});
		};
		await render();
		const first = container.querySelector<HTMLElement>('article[data-input="first"]');
		const list = first?.closest<HTMLElement>(".overflow-y-auto");
		if (!first || !list) throw new Error("未找到消息列表");
		let height = 1200;
		let top = 0;
		Object.defineProperties(list, {
			scrollHeight: { get: () => height },
			clientHeight: { value: 300 },
			scrollTop: {
				get: () => top,
				set: (value: number) => {
					top = Math.max(0, Math.min(value, height - 300));
				},
			},
		});
		first.scrollIntoView = vi.fn(() => {
			list.scrollTop = 75;
		});
		await render("first");
		act(() => {
			list.dispatchEvent(new Event("scroll"));
		});
		expect(list.scrollTop).toBe(75);
		expect(document.activeElement).toBe(first);
		// 异步简版撑高，浏览器的滚动锚定不等于用户主动翻阅。
		height += 49;
		list.scrollTop = 123.5;
		act(() => {
			list.dispatchEvent(new Event("scroll"));
		});
		await update();
		expect(list.scrollTop).toBe(123.5);
		await update("third");
		expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
		expect(first.scrollIntoView).toHaveBeenCalledTimes(1);
		list.scrollTop = 130;
		act(() => {
			list.dispatchEvent(new Event("scroll"));
		});
		await update("fourth");
		expect(list.scrollTop).toBe(130);
		await render();
		await render("first");
		await render();
		expect(list.scrollTop).toBe(75);
		await update("fifth");
		expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
		expect(first.scrollIntoView).toHaveBeenCalledTimes(2);
		// 目标已可见，无滚动事件时仍能恢复跟随。
		first.scrollIntoView = vi.fn();
		list.scrollTop = 80;
		await render("first");
		const answer = first.querySelector("input");
		if (!answer) throw new Error("缺少简版表单");
		act(() => {
			answer.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
			answer.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
			list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaX: 30 }));
		});
		await update("sixth");
		expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
		// 如果返回后立即主动上滚，不必等下一条消息才能暂停跟随。
		await render();
		await render("first");
		act(() => {
			// 不要求滚动条拖动事先派发按键、滚轮或指针事件。
			list.scrollTop = 57;
			list.dispatchEvent(new Event("scroll"));
		});
		await update("seventh");
		expect(list.scrollTop).toBe(57);
		await render();
		list.scrollTop = list.scrollHeight - list.clientHeight;
		await render("first");
		act(() => {
			list.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 10 }));
		});
		height += 100;
		await update("eighth");
		expect(list.scrollTop).toBe(list.scrollHeight - list.clientHeight);
	} finally {
		vi.useRealTimers();
	}
});

it("抽屉隐藏时接收的新引用在重新可见和简版加载后跟到底，手动上滚后不抢位置", async () => {
	const observed = new Set<Element>();
	const listeners = new Set<() => void>();
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(readonly update: () => void) {}
			observe(node: Element) {
				observed.add(node);
				listeners.add(this.update);
				this.update();
			}
			disconnect() {
				listeners.delete(this.update);
			}
		},
	);
	const resize = () =>
		act(() => {
			for (const update of listeners) update();
		});
	const latest = {
		inputId: "new",
		text: "新引用",
		recordedAt: 1,
		inputStatus: "completed" as const,
		composed: false,
		itemRef: { itemId: "link", occurrenceId: "one", revision: "first" },
	};
	const messages = [{ ...latest, inputId: "old" }, latest];
	const snapshot = async () => ({
		cursor: messages.length,
		generation: String(messages.length),
		messages: [...messages],
		writable: true,
		opening: { shortTerm: "", longTerm: "", gaps: [], decisions: [], asOf: "now" },
		gaps: [],
		asOf: "now",
		inputStatus: "not_found" as const,
	});
	const wait = () => new Promise<string>(() => {});
	let transport = { snapshot, wait, send: vi.fn(), stop: vi.fn() };
	const render = (restoreInputId?: string) =>
		act(async () =>
			root.render(
				<ConversationPanel
					embedded={transport}
					restoreInputId={restoreInputId}
					renderReference={() => <p>查看详情</p>}
				/>,
			),
		);
	await render();
	const first = container.querySelector<HTMLElement>('article[data-input="old"]');
	const region = first?.closest<HTMLElement>(".overflow-y-auto");
	if (!first || !region) throw new Error("缺少对话列表");
	expect(observed.has(region)).toBe(true);
	expect(observed.has(region.firstElementChild!)).toBe(true);
	let height = 684;
	let top = 0;
	let viewport = 538;
	Object.defineProperties(region, {
		clientHeight: { get: () => viewport },
		scrollHeight: { get: () => height },
		scrollTop: {
			get: () => top,
			set: (value: number) => {
				top = Math.min(value, height - viewport);
			},
		},
	});
	resize();
	expect(top).toBe(146);
	height = 796;
	// 上一次滚底的事件到达前，简版已经撑高列表。
	act(() => {
		region.dispatchEvent(new Event("scroll"));
	});
	resize();
	expect(top).toBe(258);
	// 旧引用也在加载时，浏览器锚定可能先改变滚动位置再通知尺寸变化。
	height += 80;
	top += 20;
	act(() => {
		region.dispatchEvent(new Event("scroll"));
	});
	resize();
	expect(top).toBe(338);
	top = 50;
	act(() => {
		region.dispatchEvent(new Event("scroll"));
	});
	viewport = 0;
	top = 0;
	height = 0;
	resize();
	act(() => {
		region.dispatchEvent(new Event("scroll"));
	});
	viewport = 538;
	height = 796;
	resize();
	expect(top).toBe(50);
	// 抽屉隐藏期间请求定位。重开时历史消息恰好在底部，不能被迟到的简版推走。
	first.scrollIntoView = vi.fn();
	top = height = viewport = 0;
	resize();
	await render("old");
	expect(first.scrollIntoView).not.toHaveBeenCalled();
	height = viewport = 538;
	resize();
	expect(first.scrollIntoView).toHaveBeenCalledTimes(1);
	expect(document.activeElement).toBe(first);
	height = 1000;
	resize();
	expect(top).toBe(0);
	// 尺寸变化没有引发 scroll，随后第一次实际翻阅就应暂停跟随。
	top = 70;
	act(() => {
		region.dispatchEvent(new Event("scroll"));
	});
	messages.push({ ...latest, inputId: "third" });
	transport = { ...transport };
	await render("old");
	expect(top).toBe(70);
	expect(first.scrollIntoView).toHaveBeenCalledTimes(1);
	// 已定位到最后一条时仍跟随迟到的简版。
	const last = region.querySelector<HTMLElement>('article[data-input="third"]');
	if (!last) throw new Error("缺少新消息");
	last.scrollIntoView = vi.fn(() => {
		top = height - viewport;
	});
	await render("third");
	height += 100;
	resize();
	expect(top).toBe(height - viewport);
	await act(async () => root.render(null));
	expect(listeners.size).toBe(0);
});

const shortAnswer = "封底先用浅灰。标注还没有定。\n3 月 8 日「封底暂用浅灰。」";
const materials = "本次查询（3 月 10 日）\n范围 · 样张\n\n本次查询（附录）\n印刷记录";
const proposal = "样张加上色标。\n封底的右下角留空。";
async function mountLookup(
	decide?: NonNullable<ConversationTransport["decideChange"]>,
	wait: ConversationTransport["wait"] = () => new Promise<string>(() => {}),
) {
	const pendingChange: NonNullable<Snapshot["messages"][number]["pendingChange"]> = {
		revision: "current",
		expected: "prior",
		selectionId: "choice",
		proposal,
	};
	const base = {
		recordedAt: 1,
		text: "封底定了什么颜色？",
		composed: false,
		inputStatus: "completed" as const,
		lookup: true as const,
	};
	const snapshot = vi.fn(async () => ({
		cursor: pendingChange.result ? 5 : 4,
		generation: pendingChange.result ? "two" : "one",
		writable: true,
		inputStatus: "not_found" as const,
		opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
		gaps: [],
		asOf: "now",
		messages: [
			{ ...base, inputId: "old", reply: materials },
			{ ...base, inputId: "plain", lookup: undefined, reply: `原样输出\n\n${materials}` },
			{ ...base, inputId: "gap", reply: "这次未能读取样张。" },
			{
				...base,
				inputId: "latest",
				reply: `${shortAnswer}\n\n${materials}`,
				pendingChange: decide ? { ...pendingChange } : undefined,
			},
		],
	}));
	const transport = {
		snapshot,
		wait,
		send: vi.fn(),
		stop: vi.fn(),
		decideChange: vi.fn(decide),
	};
	await act(async () => root.render(<ConversationPanel embedded={transport} />));
	const latest = container.querySelector<HTMLElement>('article[data-input="latest"]');
	if (!latest) throw new Error("缺少最新回复");
	return { ...transport, latest, pendingChange };
}
it("查询先显示短答和短引文，材料从首个标题折叠，展开时停在出处开头", async () => {
	let resize = () => {};
	vi.stubGlobal(
		"ResizeObserver",
		class {
			constructor(update: () => void) {
				resize = update;
			}
			observe() {}
			disconnect() {}
		},
	);
	const { latest } = await mountLookup();
	const region = latest.closest<HTMLElement>(".overflow-y-auto");
	const details = latest.querySelector("details");
	if (!region || !details) throw new Error("缺少查询材料");
	expect(details.open).toBe(false);
	expect(details.querySelector("summary")?.textContent).toBe("查看出处和查询范围");
	expect(details.previousElementSibling?.textContent).toBe(shortAnswer);
	expect(container.querySelector('article[data-input="plain"]')?.textContent).toContain(`原样输出\n\n${materials}`);
	expect(container.querySelector('article[data-input="gap"]')?.textContent).toContain("这次未能读取样张。");
	expect(container.querySelectorAll("article details")).toHaveLength(2);
	let height = 800;
	Object.defineProperties(region, {
		clientHeight: { value: 300 },
		scrollHeight: { get: () => height },
	});
	act(() => resize());
	const top = region.scrollTop;
	expect(top).toBeGreaterThan(0);
	act(() => details.querySelector("summary")?.click());
	expect(details.open).toBe(true);
	expect(details.querySelector("p")?.textContent).toBe(materials);
	height += 900;
	act(() => resize());
	expect(region.scrollTop).toBe(top);
});
it("旧查询说明未保存单独回答，展开后可读到完整记录", async () => {
	await mountLookup();
	const old = container.querySelector<HTMLDetailsElement>('article[data-input="old"] details');
	if (!old) throw new Error("缺少旧查询记录");
	expect(old.open).toBe(false);
	expect(old.previousElementSibling?.textContent).toBe("这条旧查询没有单独的回答，展开可查看当时的查询记录。");
	act(() => old.querySelector("summary")?.click());
	expect(old.open).toBe(true);
	expect(old.querySelector("p")?.textContent).toBe(materials);
});
it.each([
	["确认改动", "confirmChange", "已采用新要求。"],
	["保持原要求", "keepChange", "已保留原要求。"],
] as const)("%s 仅提交一次，响应丢失时从原消息恢复结果，并保留同一轮的短答", async (label, action, result) => {
	const { latest, pendingChange, send, snapshot, decideChange } = await mountLookup(async () => {
		pendingChange.result = result;
		throw Error("回执丢失");
	});
	expect(latest.textContent).toContain("把这张卡的要求改成下面这句吗？");
	expect(latest.textContent).toContain(proposal);
	expect(latest.querySelector('button[aria-label="念给我听"]')).not.toBeNull();
	const buttons = [...latest.querySelectorAll<HTMLButtonElement>("[data-trial-correction] button")];
	expect(buttons.map((b) => b.textContent)).toEqual(["确认改动", "保持原要求"]);
	await act(async () => {
		buttons.find((b) => b.textContent === label)?.click();
		buttons.find((b) => b.textContent !== label)?.click();
	});
	expect(decideChange.mock.calls).toEqual([
		[{ action, inputId: "latest", revision: "current", selectionId: "choice" }],
	]);
	expect(send).not.toHaveBeenCalled();
	expect(snapshot).toHaveBeenCalledTimes(2);
	expect(latest.textContent).toContain(shortAnswer);
	expect(latest.textContent).toContain(result);
	expect(latest.textContent).not.toContain("核对结果未知");
	expect(latest.querySelector<HTMLButtonElement>("[data-trial-correction] button")).toBeNull();
});
it("其他操作使选择失效时，收到更新后从快照显示过期原因并移除按钮", async () => {
	vi.useFakeTimers();
	try {
		let wake: (generation: string) => void = () => {};
		const { latest, pendingChange, decideChange, snapshot } = await mountLookup(
			async () => {},
			() =>
				new Promise<string>((resolve) => {
					wake = resolve;
				}),
		);
		expect(latest.querySelectorAll<HTMLButtonElement>("[data-trial-correction] button:enabled")).toHaveLength(2);
		pendingChange.result = "要求已更新，这次选择已过期。";
		await act(async () => {
			wake("two");
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(snapshot).toHaveBeenCalledTimes(2);
		expect(latest.textContent).toContain(pendingChange.result);
		expect(latest.querySelector<HTMLButtonElement>("[data-trial-correction] button")).toBeNull();
		expect(decideChange).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});
it("过期后禁用两种旧选择，重签后同一条提案可按新版本提交", async () => {
	const { latest, pendingChange, ...transport } = await mountLookup(async () => {
		throw new StaleReference("这次核对已过期，请查看当前试用状态。");
	});
	await act(async () => latest.querySelector<HTMLButtonElement>("[data-trial-correction] button")?.click());
	expect(latest.textContent).toContain("这次核对已过期");
	expect(latest.querySelectorAll<HTMLButtonElement>("[data-trial-correction] button:disabled")).toHaveLength(2);
	expect(transport.decideChange).toHaveBeenCalledOnce();
	pendingChange.revision = "renewed";
	await act(async () => root.render(<ConversationPanel embedded={transport} />));
	expect(latest.querySelectorAll<HTMLButtonElement>("[data-trial-correction] button:enabled")).toHaveLength(2);
	await act(async () => latest.querySelector<HTMLButtonElement>("[data-trial-correction] button")?.click());
	expect(transport.decideChange).toHaveBeenLastCalledWith({
		action: "confirmChange",
		inputId: "latest",
		revision: "renewed",
		selectionId: "choice",
	});
});

async function mountOutsideTrial(reconsider: (inputId: string, revision: string) => Promise<void>) {
	const outsideTrial: { revision: string; result?: string } = { revision: "current" };
	const snapshot = vi.fn(async () => ({
		cursor: 1,
		generation: "one",
		writable: true,
		inputStatus: "not_found" as const,
		opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
		gaps: [],
		asOf: "now",
		messages: [
			{
				inputId: "other",
				recordedAt: 1,
				text: "改成只看日期。",
				reply: "独立讨论的回答",
				inputStatus: "completed" as const,
				composed: false,
				fresh: true,
				outsideTrial: { ...outsideTrial },
			},
		],
	}));
	const transport = {
		snapshot,
		wait: () => new Promise<string>(() => {}),
		send: vi.fn(),
		stop: vi.fn(),
		reconsider: vi.fn(reconsider),
	};
	await act(async () => root.render(<ConversationPanel embedded={transport} />));
	const button = container.querySelector<HTMLButtonElement>("article [data-trial-correction] button");
	if (!button) throw new Error("缺核对按钮");
	return { ...transport, button, outsideTrial };
}
it("新讨论保留正常回复，点击只按原输入号核对，丢回执后从快照读回结果", async () => {
	const { button, snapshot, outsideTrial, send, reconsider } = await mountOutsideTrial(async () => {
		outsideTrial.result = "请说清日期格式";
		throw Error("回执丢失");
	});
	expect(container.textContent).toContain("这句没有算作对这张卡的改口");
	expect(button.textContent).toBe("按这张卡的改口核对");
	const field = container.querySelector("textarea");
	if (!field) throw new Error("缺输入框");
	enter(field, "待发的另一件事");
	await act(async () => {
		button.click();
		button.click();
	});
	expect(reconsider.mock.calls).toEqual([["other", "current"]]);
	expect(send).not.toHaveBeenCalled();
	expect(snapshot).toHaveBeenCalledTimes(2);
	expect(container.textContent).toContain("独立讨论的回答");
	expect(container.textContent).toContain("请说清日期格式");
	expect(container.querySelector("article [data-trial-correction] button")).toBeNull();
	expect(field.value).toBe("待发的另一件事");
});
it.each([
	[new RejectedInput("全局 Agent 正忙"), "全局 Agent 正忙"],
	[new StaleReference("这次核对已过期"), "这次核对已过期"],
	[new BrowserAccessLost(), "会话已失效"],
	[new Error("私有诊断"), "核对结果未知"],
] as const)("核对失败只补读，不自动重试写入，提示 %s", async (error, message) => {
	const { button, snapshot, reconsider } = await mountOutsideTrial(async () => {
		throw error;
	});
	await act(async () => button.click());
	expect(container.textContent).toContain(message);
	expect(container.textContent).not.toContain("私有诊断");
	expect(snapshot).toHaveBeenCalledTimes(2);
	expect(reconsider).toHaveBeenCalledOnce();
});
it("断线时不允许核对", async () => {
	const { button, reconsider } = await mountOutsideTrial(async () => {});
	act(() => {
		window.dispatchEvent(new Event("offline"));
	});
	expect(button.disabled).toBe(true);
	expect(reconsider).not.toHaveBeenCalled();
});
it("标出执行卡回报，不把程序回合当作本人消息或独立讨论", async () => {
	const snapshot = async () => ({
		cursor: 1,
		generation: "one",
		writable: true,
		inputStatus: "not_found" as const,
		opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
		gaps: [],
		asOf: "now",
		messages: [
			{
				inputId: "event",
				recordedAt: 1,
				text: "核对完成",
				reply: "收到",
				inputStatus: "completed" as const,
				composed: true,
				program: true as const,
			},
		],
	});
	await act(async () =>
		root.render(
			<ConversationPanel
				embedded={{ snapshot, wait: () => new Promise<string>(() => {}), send: vi.fn(), stop: vi.fn() }}
			/>,
		),
	);
	expect(container.querySelector("article")?.textContent).toContain("执行卡回报 · 核对完成");
	expect(container.querySelector("article button")).toBeNull();
});
it("回报进行时本人可以发送，不展示停止本人回合的按钮", async () => {
	const snapshot = async () => ({
		cursor: 1,
		generation: "one",
		writable: true,
		inputStatus: "not_found" as const,
		opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
		gaps: [],
		asOf: "now",
		messages: [
			{
				inputId: "event",
				recordedAt: 1,
				text: "核对完成",
				inputStatus: "running" as const,
				composed: true,
				program: true as const,
			},
		],
	});
	await act(async () =>
		root.render(
			<ConversationPanel
				embedded={{ snapshot, wait: () => new Promise<string>(() => {}), send: vi.fn(), stop: vi.fn() }}
			/>,
		),
	);
	const field = container.querySelector("textarea");
	if (!field) throw new Error("缺少输入框");
	enter(field, "继续跟进");
	expect(container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.disabled).toBe(false);
	expect(container.textContent).not.toContain("停止");
});

it("已恢复的语音草稿不响应回车，手改后只有点发送才提交定稿", async () => {
	const original = "合成原文";
	sessionStorage.setItem(
		"chief-embedded-draft-v2",
		JSON.stringify({
			text: "语音草稿",
			history: { edits: 1, pasted: false, dropped: false, programmatic: false },
			voiceInput: { original, composed: false },
		}),
	);
	const base = {
		cursor: 0,
		generation: "now",
		messages: [],
		opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
		gaps: [],
		asOf: "now",
		writable: true,
		inputStatus: "not_found" as const,
	};
	const send = vi.fn(async () => null);
	const transport = {
		snapshot: vi.fn(async () => base),
		wait: vi.fn(() => new Promise<string>(() => {})),
		send,
		stop: vi.fn(),
	};
	await act(async () => root.render(<ConversationPanel embedded={transport} />));
	const field = container.querySelector("textarea")!;
	expect(field.value).toBe("语音草稿");
	enter(field, "手改后的文字", "insertCompositionText");
	act(() => {
		field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
	});
	expect(send).not.toHaveBeenCalled();
	await act(async () => {
		container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.click();
	});
	expect(send).toHaveBeenCalledWith(
		expect.objectContaining({ text: "手改后的文字", voiceInput: { original, composed: false } }),
	);
});

it("来访浮窗保持打开时切回看板会取消长等待，返回驾驶舱先取最新快照再续等", async () => {
	let generation = "first";
	const snapshot = vi.fn(async () => ({
		cursor: 0,
		generation,
		messages: [],
		gaps: [],
		asOf: "now",
		writable: true,
		inputStatus: "not_found" as const,
	}));
	const wait = vi.fn(
		(_after: string, signal: AbortSignal) =>
			new Promise<string>((resolve) => {
				signal.addEventListener("abort", () => resolve("discarded"), { once: true });
			}),
	);
	const embedded = { snapshot, wait, send: vi.fn(), stop: vi.fn() };
	const showCockpit = (active: boolean) =>
		act(async () =>
			root.render(
				<PageActive.Provider value={active}>
					<ConversationPanel peer={{ id: "studio", label: "画室" }} embedded={embedded} panelVisible />
				</PageActive.Provider>,
			),
		);
	await showCockpit(true);
	expect(wait).toHaveBeenCalledWith("first", expect.any(AbortSignal));
	await showCockpit(false);
	expect(wait.mock.calls[0]?.[1].aborted).toBe(true);
	expect(snapshot).toHaveBeenCalledOnce();
	expect(wait).toHaveBeenCalledOnce();
	generation = "second";
	await showCockpit(true);
	expect(snapshot).toHaveBeenCalledTimes(2);
	expect(wait).toHaveBeenCalledTimes(2);
	expect(wait).toHaveBeenLastCalledWith("second", expect.any(AbortSignal));
	expect(wait.mock.calls[1]?.[1].aborted).toBe(false);
});

it("来访端按主持设备隔离语音草稿与待核号，收起取消长等待，查无记录只由本人原号重试", async () => {
	const peer = { id: "studio", label: "画室" };
	sessionStorage.setItem("chief-embedded-draft-v2", JSON.stringify({ text: "本机输入" }));
	sessionStorage.setItem(
		"chief.studio.draft",
		JSON.stringify({
			text: "待发送",
			history: { edits: 1, pasted: false, dropped: false, programmatic: false },
			voiceInput: { original: "听写", composed: false },
		}),
	);
	sessionStorage.setItem("chief.studio.pending", "retained");
	const base = {
		cursor: 0,
		generation: "now",
		messages: [],
		gaps: [],
		asOf: "now",
		writable: true,
		inputStatus: "not_found" as const,
	};
	const snapshot = vi.fn(async () => base);
	const send = vi.fn(async () => null);
	const wait = vi.fn((_after: string, _signal: AbortSignal) => new Promise<string>(() => {}));
	const embedded = { snapshot, send, wait, stop: vi.fn() };
	const render = (panelVisible: boolean) =>
		act(async () =>
			root.render(<ConversationPanel peer={peer} embedded={embedded} panelVisible={panelVisible} foreignItem />),
		);
	await render(true);
	expect(container.textContent).toContain("现在这里只能问答，派活和改口请到 画室");
	expect(container.textContent).toContain("当前事项不在 画室，无法引用");
	expect(container.querySelector("textarea")?.value).toBe("待发送");
	expect(snapshot).toHaveBeenCalledWith("retained", expect.any(AbortSignal));
	expect(send).not.toHaveBeenCalled();
	await render(false);
	expect(wait.mock.calls[0]?.[1].aborted).toBe(true);
	await render(true);
	expect(send).not.toHaveBeenCalled();
	const retry = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("按原编号重试"));
	expect(retry).toBeDefined();
	await act(async () => retry?.click());
	expect(send).toHaveBeenCalledWith(
		expect.objectContaining({
			inputId: "retained",
			text: "待发送",
			voiceInput: { original: "听写", composed: false },
		}),
	);
	expect(sessionStorage.getItem("chief-embedded-draft-v2")).toContain("本机输入");
});

it("来访等待满额仍可发送，明确拒绝保留可编辑草稿，登录失效提示刷新", async () => {
	const peer = { id: "studio", label: "画室" };
	const base = {
		cursor: 0,
		generation: "now",
		messages: [],
		gaps: [],
		asOf: "now",
		writable: true,
		inputStatus: "not_found" as const,
	};
	const snapshot = vi.fn(async () => base);
	const send = vi.fn().mockRejectedValueOnce(new RejectedInput("未能发送"));
	const wait = vi.fn().mockRejectedValue(new RemoteUnavailable("busy"));
	const embedded = { snapshot, send, wait, stop: vi.fn() };
	await act(async () => root.render(<ConversationPanel peer={peer} embedded={embedded} />));
	const field = container.querySelector("textarea")!;
	enter(field, "测试");
	expect(container.textContent).toContain("等待连接较多");
	await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="发送"]')?.click());
	expect(send).toHaveBeenCalledOnce();
	expect(field.value).toBe("测试");
	expect(field.readOnly).toBe(false);
	expect(sessionStorage.getItem("chief.studio.pending")).toBeNull();
	snapshot.mockRejectedValue(new BrowserAccessLost());
	await act(async () => root.render(<ConversationPanel peer={peer} embedded={embedded} trialMode="retry" />));
	expect(container.textContent).toContain("刷新页面重新连接");
	expect(container.textContent).not.toContain("核对配对");
});

it("远端启动期间保留进度，不能让轮询把窗口切到故障链接", async () => {
	const peer = { id: "studio", label: "画室" };
	const snapshot = vi
		.fn()
		.mockRejectedValueOnce(new RemoteUnavailable("off", "revision"))
		.mockRejectedValue(new RemoteUnavailable("off", null));
	let finish = () => {};
	const start = vi.fn(
		() =>
			new Promise<void>((resolve) => {
				finish = resolve;
			}),
	);
	const embedded = { snapshot, start, send: vi.fn(), wait: vi.fn(), stop: vi.fn() };
	vi.useFakeTimers();
	try {
		await act(async () =>
			root.render(<ConversationPanel peer={peer} embedded={embedded} unavailableContent="打开主持端" />),
		);
		const button = Array.from(container.querySelectorAll("button")).find((b) => b.textContent?.includes("画室 启动"));
		act(() => button?.click());
		await act(async () => {
			await vi.advanceTimersByTimeAsync(3000);
		});
		expect(snapshot).toHaveBeenCalledOnce();
		expect(container.textContent).toContain("正在启动");
		expect(container.textContent).not.toContain("打开主持端");
		await act(async () => finish());
		expect(snapshot).toHaveBeenCalledTimes(2);
		expect(container.textContent).toContain("打开主持端");
	} finally {
		vi.useRealTimers();
	}
});

it("设备清单故障无需等待本机空快照，窗口直接给出恢复办法", async () => {
	const embedded = { snapshot: vi.fn(() => new Promise<null>(() => {})), wait: vi.fn(), send: vi.fn(), stop: vi.fn() };
	await act(async () =>
		root.render(
			<ConversationPanel
				embedded={embedded}
				unavailableLabel="连接异常"
				unavailableContent="检查本机看板连接后刷新"
			/>,
		),
	);
	expect(container.querySelector("header")?.textContent).toContain("连接异常");
	expect(container.textContent).toContain("检查本机看板连接后刷新");
	expect(embedded.send).not.toHaveBeenCalled();
});
