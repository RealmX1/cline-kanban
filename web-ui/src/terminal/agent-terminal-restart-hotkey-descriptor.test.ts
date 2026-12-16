import { describe, expect, it } from "vitest";
import {
	AGENT_TERMINAL_RESTART_ARIA_KEYSHORTCUTS,
	formatAgentTerminalRestartHotkeyLabel,
	isAgentTerminalRestartKeyboardEvent,
	shouldIgnoreAgentTerminalRestartHotkey,
} from "@/terminal/agent-terminal-restart-hotkey-descriptor";
import { isMacPlatform } from "@/utils/platform";

function createRestartKeyEvent(overrides: KeyboardEventInit = {}): KeyboardEvent {
	const event = new KeyboardEvent("keydown", {
		key: "r",
		code: "KeyR",
		ctrlKey: true,
		altKey: true,
		bubbles: true,
		cancelable: true,
		...overrides,
	});
	if (overrides.modifierAltGraph !== undefined) {
		const altGraph = overrides.modifierAltGraph;
		Object.defineProperty(event, "getModifierState", {
			value: (modifier: string) => modifier === "AltGraph" && altGraph,
			configurable: true,
		});
	}
	return event;
}

describe("agent-terminal-restart-hotkey-descriptor", () => {
	it("精确匹配 ⌃⌥R / Ctrl+Alt+R（含 macOS Option 字符 ® 与 Firefox AltGraph 置位），非 macOS 拒绝 AltGr", () => {
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent())).toBe(true);
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ key: "R" }))).toBe(true);
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ key: "®", code: "KeyR" }))).toBe(true);
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ key: "\x12", code: "KeyR" }))).toBe(true);
		// macOS Firefox 按下 Control+Option+R 时 Option 会同时置位 AltGraph，必须正常匹配。
		expect(
			isAgentTerminalRestartKeyboardEvent(
				createRestartKeyEvent({ key: "r", code: "KeyR", modifierAltGraph: true }),
				{
					isMac: true,
				},
			),
		).toBe(true);
		expect(
			isAgentTerminalRestartKeyboardEvent(
				createRestartKeyEvent({ key: "®", code: "KeyR", modifierAltGraph: true }),
				{
					isMac: true,
				},
			),
		).toBe(true);
		expect(
			isAgentTerminalRestartKeyboardEvent(
				createRestartKeyEvent({ key: "\x12", code: "KeyR", modifierAltGraph: true }),
				{
					isMac: true,
				},
			),
		).toBe(true);
		// Dvorak 等非 QWERTY 布局：逻辑 R 在物理 KeyO 上匹配，物理 KeyR 上是其它字母时不误匹配。
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ key: "r", code: "KeyO" }))).toBe(true);
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ key: "p", code: "KeyR" }))).toBe(false);

		// 拒绝浏览器刷新、终端反向搜索、单独 Option+R、带 Shift/Meta、非 macOS AltGr 以及其它按键。
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ altKey: false }))).toBe(false);
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ ctrlKey: false }))).toBe(false);
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ metaKey: true }))).toBe(false);
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ shiftKey: true }))).toBe(false);
		expect(
			isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ modifierAltGraph: true }), { isMac: false }),
		).toBe(false);
		expect(isAgentTerminalRestartKeyboardEvent(createRestartKeyEvent({ key: "k", code: "KeyK" }))).toBe(false);

		expect(formatAgentTerminalRestartHotkeyLabel()).toBe(isMacPlatform ? "⌃⌥R" : "Ctrl+Alt+R");
		expect(AGENT_TERMINAL_RESTART_ARIA_KEYSHORTCUTS).toBe("Control+Alt+R");
	});

	it("允许终端容器内部的 textarea，避让终端外输入框、弹窗、菜单、全屏前景层、inert 与 IME", () => {
		const terminalWrapper = document.createElement("div");
		const terminalContainer = document.createElement("div");
		const xtermTextarea = document.createElement("textarea");
		terminalContainer.appendChild(xtermTextarea);
		terminalWrapper.appendChild(terminalContainer);

		const outsideInput = document.createElement("input");
		const menu = document.createElement("div");
		menu.setAttribute("role", "menu");
		const menuItem = document.createElement("div");
		menu.appendChild(menuItem);

		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		const buttonInsideDialog = document.createElement("button");
		dialog.appendChild(buttonInsideDialog);

		const expandedForeground = document.createElement("section");
		document.body.append(terminalWrapper, outsideInput, menu, dialog, expandedForeground);

		try {
			// terminalContainer 为 null 且焦点在 body 时不应误判 inert。
			const bodyEventWithNullContainer = createRestartKeyEvent();
			Object.defineProperty(bodyEventWithNullContainer, "target", { value: document.body });
			expect(shouldIgnoreAgentTerminalRestartHotkey(bodyEventWithNullContainer, null)).toBe(false);

			const xtermEvent = createRestartKeyEvent();
			Object.defineProperty(xtermEvent, "target", { value: xtermTextarea });
			expect(shouldIgnoreAgentTerminalRestartHotkey(xtermEvent, terminalContainer)).toBe(false);

			// 焦点在 menu / listbox 内让行。
			const menuEvent = createRestartKeyEvent();
			Object.defineProperty(menuEvent, "target", { value: menuItem });
			expect(shouldIgnoreAgentTerminalRestartHotkey(menuEvent, terminalContainer)).toBe(true);

			const outsideInputEvent = createRestartKeyEvent();
			Object.defineProperty(outsideInputEvent, "target", { value: outsideInput });
			expect(shouldIgnoreAgentTerminalRestartHotkey(outsideInputEvent, terminalContainer)).toBe(true);

			const insideDialogEvent = createRestartKeyEvent();
			Object.defineProperty(insideDialogEvent, "target", { value: buttonInsideDialog });
			expect(shouldIgnoreAgentTerminalRestartHotkey(insideDialogEvent, terminalContainer)).toBe(true);

			const imeEvent = createRestartKeyEvent({ isComposing: true });
			Object.defineProperty(imeEvent, "target", { value: xtermTextarea });
			expect(shouldIgnoreAgentTerminalRestartHotkey(imeEvent, terminalContainer)).toBe(true);

			// 祖先被设为 inert 时避让。
			terminalWrapper.setAttribute("inert", "");
			expect(shouldIgnoreAgentTerminalRestartHotkey(xtermEvent, terminalContainer)).toBe(true);
			terminalWrapper.removeAttribute("inert");

			// 桌面全屏 ExpandedForegroundViewSurface 激活时避让。
			expandedForeground.setAttribute("data-expanded-foreground-view", "active");
			expect(shouldIgnoreAgentTerminalRestartHotkey(xtermEvent, terminalContainer)).toBe(true);
			expandedForeground.removeAttribute("data-expanded-foreground-view");

			dialog.setAttribute("data-state", "open");
			const blockedByOpenModalEvent = createRestartKeyEvent();
			Object.defineProperty(blockedByOpenModalEvent, "target", { value: xtermTextarea });
			expect(shouldIgnoreAgentTerminalRestartHotkey(blockedByOpenModalEvent, terminalContainer)).toBe(true);
		} finally {
			terminalWrapper.remove();
			outsideInput.remove();
			menu.remove();
			dialog.remove();
			expandedForeground.remove();
		}
	});
});
