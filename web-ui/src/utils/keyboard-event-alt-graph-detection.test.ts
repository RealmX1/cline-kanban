import { afterEach, describe, expect, it, vi } from "vitest";
import { isAltGraphCharacterInputKeyboardEvent } from "@/utils/keyboard-event-alt-graph-detection";
import type * as PlatformModule from "@/utils/platform";

const mockPlatformOverrides = vi.hoisted(() => ({
	isMacPlatform: null as boolean | null,
}));

vi.mock("@/utils/platform", async (importOriginal) => {
	const actual = (await importOriginal()) as typeof PlatformModule;
	return {
		...actual,
		get isMacPlatform() {
			return mockPlatformOverrides.isMacPlatform ?? actual.isMacPlatform;
		},
	};
});

function createKeyEventWithAltGraph(altGraph: boolean): KeyboardEvent {
	const event = new KeyboardEvent("keydown", {
		key: "r",
		code: "KeyR",
		ctrlKey: true,
		altKey: true,
		modifierAltGraph: altGraph,
		bubbles: true,
		cancelable: true,
	});
	// 兜底确保不同 jsdom 版本下 getModifierState("AltGraph") 行为确定一致。
	Object.defineProperty(event, "getModifierState", {
		value: (modifier: string) => modifier === "AltGraph" && altGraph,
		configurable: true,
	});
	return event;
}

describe("keyboard-event-alt-graph-detection", () => {
	afterEach(() => {
		mockPlatformOverrides.isMacPlatform = null;
	});

	it("macOS 上即使浏览器同时置位 AltGraph（如 Firefox 按 Option），也恒判定为非 AltGr 字符输入", () => {
		expect(isAltGraphCharacterInputKeyboardEvent(createKeyEventWithAltGraph(true), { isMac: true })).toBe(false);
		expect(isAltGraphCharacterInputKeyboardEvent(createKeyEventWithAltGraph(false), { isMac: true })).toBe(false);
	});

	it("非 macOS（Windows/Linux）按 getModifierState('AltGraph') 准确区分 AltGr 与真 Ctrl+Alt", () => {
		expect(isAltGraphCharacterInputKeyboardEvent(createKeyEventWithAltGraph(true), { isMac: false })).toBe(true);
		expect(isAltGraphCharacterInputKeyboardEvent(createKeyEventWithAltGraph(false), { isMac: false })).toBe(false);
	});

	it("省略 options 时默认回退读取当前平台 isMacPlatform", () => {
		mockPlatformOverrides.isMacPlatform = true;
		expect(isAltGraphCharacterInputKeyboardEvent(createKeyEventWithAltGraph(true))).toBe(false);

		mockPlatformOverrides.isMacPlatform = false;
		expect(isAltGraphCharacterInputKeyboardEvent(createKeyEventWithAltGraph(true))).toBe(true);
		expect(isAltGraphCharacterInputKeyboardEvent(createKeyEventWithAltGraph(false))).toBe(false);
	});

	it("缺少 getModifierState 时安全返回 false", () => {
		const eventWithoutModifierState = new KeyboardEvent("keydown", {
			key: "r",
			code: "KeyR",
			ctrlKey: true,
			altKey: true,
		});
		Object.defineProperty(eventWithoutModifierState, "getModifierState", {
			value: undefined,
			configurable: true,
		});
		expect(isAltGraphCharacterInputKeyboardEvent(eventWithoutModifierState, { isMac: false })).toBe(false);
	});
});
