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
