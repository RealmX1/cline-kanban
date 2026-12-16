import { isAltGraphCharacterInputKeyboardEvent } from "@/utils/keyboard-event-alt-graph-detection";
import { isKeyboardEventEmittedDuringImeComposition } from "@/utils/keyboard-event-ime-composition-detection";
import { isMacPlatform } from "@/utils/platform";

const OPEN_MODAL_DIALOG_SELECTOR =
	'[data-state="open"][role="alertdialog"], [data-state="open"][role="dialog"]:not([aria-modal="false"]):not([data-related-tasks-preview-dialog]), dialog[open]';

const EXPANDED_FOREGROUND_VIEW_ACTIVE_SELECTOR = '[data-expanded-foreground-view="active"]';
const NON_TERMINAL_OVERLAY_TARGET_SELECTOR =
	'[role="dialog"], [role="alertdialog"], dialog, [role="menu"], [role="listbox"]';
const EDITABLE_TARGET_SELECTOR =
	'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"]';

/**
 * 终端重启热键：macOS 显示为 ⌃⌥R，其它平台显示为 Ctrl+Alt+R。
 *
 * 保留 R 助记，同时完全不涉及 ⌘（不会误触浏览器页面刷新 ⌘R / ⌘⇧R），
 * 也不与终端反向搜索（Ctrl+R）、macOS 特殊字符（⌥R = ®）或 Windows AltGr 冲突。
 */
export function isAgentTerminalRestartKeyboardEvent(
	event: KeyboardEvent,
	options?: { readonly isMac?: boolean },
): boolean {
	if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) {
		return false;
	}
	if (isAltGraphCharacterInputKeyboardEvent(event, options)) {
		return false;
	}
	const normalizedKey = event.key.toLowerCase();
	// macOS 按下 Control+Option+R 时 event.key 可能是 "®"、"\x12" 或 "Dead"，此时按物理 KeyR 兜底；
	// 若 event.key 已明确是另一个 ASCII 字母（如 Dvorak/Colemak 布局的物理 KeyR 映射到其它字母），尊重逻辑键位。
	return normalizedKey === "r" || (event.code === "KeyR" && !/^[a-z]$/.test(normalizedKey));
}

export function formatAgentTerminalRestartHotkeyLabel(): string {
	return isMacPlatform ? "⌃⌥R" : "Ctrl+Alt+R";
}

export const AGENT_TERMINAL_RESTART_ARIA_KEYSHORTCUTS = "Control+Alt+R";

export function isTargetInsideTerminalContainer(
	target: EventTarget | null,
	terminalContainerElement: HTMLElement | null,
): boolean {
	return target instanceof Node && terminalContainerElement !== null && terminalContainerElement.contains(target);
}

function isTargetInsideEditableElementOutsideTerminal(
	target: EventTarget | null,
	terminalContainerElement: HTMLElement | null,
): boolean {
	if (!(target instanceof Element)) return false;
	if (isTargetInsideTerminalContainer(target, terminalContainerElement)) return false;
	return target.closest(EDITABLE_TARGET_SELECTOR) !== null;
}

export function shouldIgnoreAgentTerminalRestartHotkey(
	event: KeyboardEvent,
	terminalContainerElement: HTMLElement | null,
): boolean {
	if (event.defaultPrevented || isKeyboardEventEmittedDuringImeComposition(event)) {
		return true;
	}
	if (terminalContainerElement !== null && terminalContainerElement.closest("[inert]") !== null) {
		return true;
	}
	if (
		typeof document !== "undefined" &&
		(document.querySelector(OPEN_MODAL_DIALOG_SELECTOR) !== null ||
			document.querySelector(EXPANDED_FOREGROUND_VIEW_ACTIVE_SELECTOR) !== null)
	) {
		return true;
	}
	if (event.target instanceof Element && event.target.closest(NON_TERMINAL_OVERLAY_TARGET_SELECTOR) !== null) {
		return true;
	}
	if (isTargetInsideEditableElementOutsideTerminal(event.target, terminalContainerElement)) {
		return true;
	}
	return false;
}
