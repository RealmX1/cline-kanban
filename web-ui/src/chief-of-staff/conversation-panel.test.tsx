import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationPanel } from "./conversation-panel";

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
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("EventSource", TestEvents);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => ({
			ok: true,
			json: async () => ({
				messages: [],
				writable: true,
				cursor: 0,
				inputStatus: "not_found",
				opening: { decisions: [], gaps: [], asOf: "2026-01-01T00:00:00Z" },
			}),
		})),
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

it.each(["", "insertFromYank", "insertReplacementText", "unexpected"])(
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
it.each(["historyUndo", "historyRedo"])("清空重写后 %s 不凭当前撰写历史为跨稿内容作证", async (type) => {
	const field = await mountChat();
	enter(field, "最初的粘贴", "insertFromPaste");
	enter(field, "", "deleteContentBackward");
	enter(field, "写");
	enter(field, "最初的粘贴", type);
	expect(await submitted()).not.toHaveProperty("draftHistory");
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
		vi.mocked(fetch).mockImplementation(async () => new Response(JSON.stringify(snapshot)));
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
