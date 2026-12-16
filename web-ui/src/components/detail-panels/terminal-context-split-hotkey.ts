import type { TerminalContextSplitViewMode } from "@/resize/terminal-context-split-layout";
import { shouldIgnoreAgentTerminalRestartHotkey } from "@/terminal/agent-terminal-restart-hotkey-descriptor";
import { isAltGraphCharacterInputKeyboardEvent } from "@/utils/keyboard-event-alt-graph-detection";
import { isMacPlatform } from "@/utils/platform";

function isCtrlAltLetterKeyboardEvent(
	event: KeyboardEvent,
	letter: string,
	keyCode: string,
	options?: { readonly isMac?: boolean },
): boolean {
	if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey) {
		return false;
	}
	if (isAltGraphCharacterInputKeyboardEvent(event, options)) {
		return false;
	}
	const normalizedKey = event.key.toLowerCase();
	// macOS 按下 Control+Option+<letter> 时 event.key 可能是特殊符号（如 ß / ∂）或 "Dead"，按物理 keyCode 兜底；
	// 若 event.key 已明确是另一个 ASCII 字母（如 Dvorak/Colemak 映射），尊重逻辑键位。
	return normalizedKey === letter || (event.code === keyCode && !/^[a-z]$/.test(normalizedKey));
}

/**
 * 终端对开对照开关热键：macOS 显示为 ⌃⌥S，其它平台显示为 Ctrl+Alt+S。
 * 快速在 terminal_only ↔ split 间切换；当前在 context_only 时返回 split。
 */
export function isTerminalContextSplitToggleKeyboardEvent(
	event: KeyboardEvent,
	options?: { readonly isMac?: boolean },
): boolean {
	return isCtrlAltLetterKeyboardEvent(event, "s", "KeyS", options);
}

/**
 * 终端面板内仅摘要文档独显热键：macOS 显示为 ⌃⌥D，其它平台显示为 Ctrl+Alt+D。
 * 在面板内切换 context_only 与前一个非 context_only 视图（不改变宿主全屏态）。
 */
export function isTerminalContextSoloToggleKeyboardEvent(
	event: KeyboardEvent,
	options?: { readonly isMac?: boolean },
): boolean {
	return isCtrlAltLetterKeyboardEvent(event, "d", "KeyD", options);
}

export function formatTerminalContextSplitHotkeyLabel(): string {
	return isMacPlatform ? "⌃⌥S" : "Ctrl+Alt+S";
}

export function formatTerminalContextSoloHotkeyLabel(): string {
	return isMacPlatform ? "⌃⌥D" : "Ctrl+Alt+D";
}

export const TERMINAL_CONTEXT_SPLIT_ARIA_KEYSHORTCUTS = "Control+Alt+S";
export const TERMINAL_CONTEXT_SOLO_ARIA_KEYSHORTCUTS = "Control+Alt+D";

export function shouldIgnoreTerminalContextSplitHotkey(
	event: KeyboardEvent,
	terminalContainerElement: HTMLElement | null,
	panelContainerElement?: HTMLElement | null,
): boolean {
	if (panelContainerElement !== null && panelContainerElement !== undefined) {
		if (panelContainerElement.closest("[inert]") !== null) {
			return true;
		}
	}
	return shouldIgnoreAgentTerminalRestartHotkey(event, terminalContainerElement);
}

export function resolveNextViewModeForSplitToggle(
	currentMode: TerminalContextSplitViewMode,
): TerminalContextSplitViewMode {
	if (currentMode === "split") {
		return "terminal_only";
	}
	return "split";
}

export function resolveNextViewModeForContextSoloToggle(
	currentMode: TerminalContextSplitViewMode,
	previousNonContextOnlyMode: Exclude<TerminalContextSplitViewMode, "context_only">,
): TerminalContextSplitViewMode {
	if (currentMode === "context_only") {
		return previousNonContextOnlyMode;
	}
	return "context_only";
}
