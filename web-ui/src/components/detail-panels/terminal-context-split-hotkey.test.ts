import { describe, expect, it } from "vitest";

import {
	isTerminalContextSoloToggleKeyboardEvent,
	isTerminalContextSplitToggleKeyboardEvent,
	resolveNextViewModeForContextSoloToggle,
	resolveNextViewModeForSplitToggle,
	shouldIgnoreTerminalContextSplitHotkey,
} from "@/components/detail-panels/terminal-context-split-hotkey";

function createKeyboardEvent(
	init: KeyboardEventInit & { target?: EventTarget | null; altGraph?: boolean },
): KeyboardEvent {
	const { target, altGraph, ...keyboardInit } = init;
	const event = new KeyboardEvent("keydown", {
		bubbles: true,
		cancelable: true,
		...keyboardInit,
	});
	if (target !== undefined) {
		Object.defineProperty(event, "target", { value: target, configurable: true });
	}
	if (altGraph) {
		Object.defineProperty(event, "getModifierState", {
			value: (modifier: string) => modifier === "AltGraph",
			configurable: true,
		});
	}
	return event;
}

describe("terminal-context-split-hotkey", () => {
	it("matches Ctrl+Alt+S and Ctrl+Alt+D including macOS Option symbol fallback and Firefox AltGraph state", () => {
		expect(
			isTerminalContextSplitToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, key: "s", code: "KeyS" }),
			),
		).toBe(true);
		expect(
			isTerminalContextSplitToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, key: "ß", code: "KeyS" }),
			),
		).toBe(true);
		expect(
			isTerminalContextSplitToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, key: "ß", code: "KeyS", altGraph: true }),
				{ isMac: true },
			),
		).toBe(true);
		expect(
			isTerminalContextSoloToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, key: "d", code: "KeyD" }),
			),
		).toBe(true);
		expect(
			isTerminalContextSoloToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, key: "∂", code: "KeyD" }),
			),
		).toBe(true);
		expect(
			isTerminalContextSoloToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, key: "∂", code: "KeyD", altGraph: true }),
				{ isMac: true },
			),
		).toBe(true);
	});

	it("rejects mismatched modifiers, non-mac AltGraph, and remapped logical letters", () => {
		expect(
			isTerminalContextSplitToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, shiftKey: true, key: "s", code: "KeyS" }),
			),
		).toBe(false);
		expect(
			isTerminalContextSplitToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, key: "s", code: "KeyS", altGraph: true }),
				{ isMac: false },
			),
		).toBe(false);
		expect(
			isTerminalContextSoloToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, key: "d", code: "KeyD", altGraph: true }),
				{ isMac: false },
			),
		).toBe(false);
		// Dvorak/Colemak logical key precedence: physical KeyS producing another ASCII letter 'o' must not match S.
		expect(
			isTerminalContextSplitToggleKeyboardEvent(
				createKeyboardEvent({ ctrlKey: true, altKey: true, key: "o", code: "KeyS" }),
			),
		).toBe(false);
	});

	it("guards against editable inputs outside terminal container, dialogs, and inert ancestors", () => {
		const panel = document.createElement("div");
		const terminalContainer = document.createElement("div");
		const xtermTextarea = document.createElement("textarea");
		terminalContainer.appendChild(xtermTextarea);
		const contextSearchInput = document.createElement("input");
		panel.appendChild(contextSearchInput);
		panel.appendChild(terminalContainer);
		document.body.appendChild(panel);

		try {
			expect(
				shouldIgnoreTerminalContextSplitHotkey(
					createKeyboardEvent({ ctrlKey: true, altKey: true, key: "s", target: xtermTextarea }),
					terminalContainer,
					panel,
				),
			).toBe(false);

			expect(
				shouldIgnoreTerminalContextSplitHotkey(
					createKeyboardEvent({ ctrlKey: true, altKey: true, key: "s", target: contextSearchInput }),
					terminalContainer,
					panel,
				),
			).toBe(true);

			panel.setAttribute("inert", "");
			expect(
				shouldIgnoreTerminalContextSplitHotkey(
					createKeyboardEvent({ ctrlKey: true, altKey: true, key: "s", target: xtermTextarea }),
					terminalContainer,
					panel,
				),
			).toBe(true);
		} finally {
			panel.remove();
		}
	});

	it("computes orthogonal 3-state view mode transitions cleanly", () => {
		expect(resolveNextViewModeForSplitToggle("terminal_only")).toBe("split");
		expect(resolveNextViewModeForSplitToggle("split")).toBe("terminal_only");
		expect(resolveNextViewModeForSplitToggle("context_only")).toBe("split");

		expect(resolveNextViewModeForContextSoloToggle("terminal_only", "terminal_only")).toBe("context_only");
		expect(resolveNextViewModeForContextSoloToggle("split", "split")).toBe("context_only");
		expect(resolveNextViewModeForContextSoloToggle("context_only", "split")).toBe("split");
		expect(resolveNextViewModeForContextSoloToggle("context_only", "terminal_only")).toBe("terminal_only");
	});
});
