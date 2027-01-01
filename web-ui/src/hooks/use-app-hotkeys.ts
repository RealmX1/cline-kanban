import { useCallback } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { isBoardOrFocusedTaskProjectScopeToggleKeyboardEvent } from "@/components/top-bar-project-switcher/board-or-focused-task-project-scope-toggle-hotkey-descriptor";
import { usePageActive } from "@/hooks/use-page-activity";
import type { CardSelection } from "@/types";
import { isKeyboardEventEmittedDuringImeComposition } from "@/utils/keyboard-event-ime-composition-detection";
import { isMacPlatform } from "@/utils/platform";
import { useDocumentEvent } from "@/utils/react-use";

function isEventInsideDialog(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("[role='dialog'], [role='alertdialog'], dialog") !== null;
}

function isEventInsideTaskSpotlightSearchDialog(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest("[data-task-spotlight-search-dialog]") !== null;
}

interface UseAppHotkeysInput {
	selectedCard: CardSelection | null;
	isDetailTerminalOpen: boolean;
	isHomeTerminalOpen: boolean;
	isHomeGitHistoryOpen: boolean;
	canUseCreateTaskShortcut: boolean;
	canUseTaskSpotlightSearch: boolean;
	handleToggleDetailTerminal: () => void;
	handleToggleHomeTerminal: () => void;
	handleToggleExpandDetailTerminal: () => void;
	handleToggleExpandHomeTerminal: () => void;
	handleOpenCreateTask: () => void;
	handleToggleTaskSpotlightSearch: () => void;
	handleOpenSettings: () => void;
	handleToggleGitHistory: () => void;
	handleCloseGitHistory: () => void;
	handleToggleCurrentPageLeftSidebar?: (() => void) | null;
	handleToggleFocusViewWorkbenchSidebar?: (() => void) | null;
	// null = 当前没有可切的范围（没有项目、或项目不可用）。
	handleToggleBetweenBoardScopeAndFocusedTaskProjectScope: (() => void) | null;
}

export function useAppHotkeys({
	selectedCard,
	isDetailTerminalOpen,
	isHomeTerminalOpen,
	isHomeGitHistoryOpen,
	canUseCreateTaskShortcut,
	canUseTaskSpotlightSearch,
	handleToggleDetailTerminal,
	handleToggleHomeTerminal,
	handleToggleExpandDetailTerminal,
	handleToggleExpandHomeTerminal,
	handleOpenCreateTask,
	handleToggleTaskSpotlightSearch,
	handleOpenSettings,
	handleToggleGitHistory,
	handleCloseGitHistory,
	handleToggleCurrentPageLeftSidebar,
	handleToggleFocusViewWorkbenchSidebar,
	handleToggleBetweenBoardScopeAndFocusedTaskProjectScope,
}: UseAppHotkeysInput): void {
	// ⌘B 收起 / 展开当前页面左栏，⌘⌥B 收起 / 展开 Focus View 工作台侧栏。⌘⇧B（启动全部 Backlog）已随阶段批量动作
	// 退役，不再拦截（AI 用 `kanban task start`，人用 Backlog 多选发起）。
	const pageActive = usePageActive();
	const handleSidebarToggleKeydown = useCallback(
		(event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				isEventInsideDialog(event.target) ||
				isKeyboardEventEmittedDuringImeComposition(event) ||
				event.code !== "KeyB" ||
				!(isMacPlatform ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) ||
				event.shiftKey
			)
				return;
			const action = event.altKey ? handleToggleFocusViewWorkbenchSidebar : handleToggleCurrentPageLeftSidebar;
			if (!action) return;
			// 捕获阶段先于终端处理；长按继续拦截，但只触发一次。
			event.preventDefault();
			event.stopPropagation();
			if (!event.repeat) action();
		},
		[handleToggleCurrentPageLeftSidebar, handleToggleFocusViewWorkbenchSidebar],
	);
	useDocumentEvent("keydown", pageActive ? handleSidebarToggleKeydown : null, true);
	const handleBoardOrFocusedTaskProjectScopeToggleKeydown = useCallback(
		(event: KeyboardEvent) => {
			if (
				event.defaultPrevented ||
				isEventInsideDialog(event.target) ||
				isKeyboardEventEmittedDuringImeComposition(event) ||
				!isBoardOrFocusedTaskProjectScopeToggleKeyboardEvent(event)
			) {
				return;
			}
			// 在捕获阶段接管，不让新组合先经过终端的按键处理或发给 agent。
			// 长按仍拦截重复事件，但只在第一次按下时切换一次。
			event.preventDefault();
			event.stopPropagation();
			if (!event.repeat) {
				handleToggleBetweenBoardScopeAndFocusedTaskProjectScope?.();
			}
		},
		[handleToggleBetweenBoardScopeAndFocusedTaskProjectScope],
	);
	useDocumentEvent(
		"keydown",
		!pageActive || handleToggleBetweenBoardScopeAndFocusedTaskProjectScope === null
			? null
			: handleBoardOrFocusedTaskProjectScopeToggleKeydown,
		true,
	);

	useHotkeys(
		"mod+j",
		() => {
			if (selectedCard) {
				handleToggleDetailTerminal();
				return;
			}
			handleToggleHomeTerminal();
		},
		{
			enableOnFormTags: true,
			enableOnContentEditable: true,
			enabled: pageActive,
			preventDefault: true,
		},
		[handleToggleDetailTerminal, handleToggleHomeTerminal, selectedCard],
	);

	useHotkeys(
		"mod+m",
		() => {
			if (selectedCard) {
				if (isDetailTerminalOpen) {
					handleToggleExpandDetailTerminal();
				}
				return;
			}
			if (isHomeTerminalOpen) {
				handleToggleExpandHomeTerminal();
			}
		},
		{
			enableOnFormTags: true,
			enableOnContentEditable: true,
			enabled: pageActive,
			preventDefault: true,
		},
		[
			handleToggleExpandDetailTerminal,
			handleToggleExpandHomeTerminal,
			isDetailTerminalOpen,
			isHomeTerminalOpen,
			selectedCard,
		],
	);

	useHotkeys(
		"c",
		(event) => {
			if (!canUseCreateTaskShortcut || event.repeat) return;
			const collapsedEditor =
				event.target instanceof Element &&
				event.target.closest('[data-verification-anchor="task-editor-floating-window"][data-collapsed="true"]');
			if (isEventInsideDialog(event.target) && !collapsedEditor) return;
			event.preventDefault();
			handleOpenCreateTask();
		},
		{ enabled: pageActive },
		[canUseCreateTaskShortcut, handleOpenCreateTask],
	);

	// mod 同时匹配 Ctrl 和 Meta，且库在回调前就会 preventDefault。Mac 上把 Ctrl+K 留给行尾删除。
	useHotkeys(
		isMacPlatform ? "meta+k" : "mod+k",
		(event) => {
			// 其它对话框内不切换 Spotlight。
			if (isEventInsideDialog(event.target) && !isEventInsideTaskSpotlightSearchDialog(event.target)) {
				return;
			}
			if (!canUseTaskSpotlightSearch) {
				return;
			}
			// 弹层内再次按快捷键关闭，其它位置打开。
			handleToggleTaskSpotlightSearch();
		},
		{
			enableOnFormTags: true,
			enableOnContentEditable: true,
			enabled: pageActive,
			preventDefault: true,
		},
		[canUseTaskSpotlightSearch, handleToggleTaskSpotlightSearch],
	);

	useHotkeys(
		"mod+g",
		() => {
			handleToggleGitHistory();
		},
		{
			enableOnFormTags: true,
			enableOnContentEditable: true,
			enabled: pageActive,
			preventDefault: true,
		},
		[handleToggleGitHistory],
	);

	useHotkeys(
		"mod+shift+s",
		() => {
			handleOpenSettings();
		},
		{
			enableOnFormTags: true,
			enableOnContentEditable: true,
			enabled: pageActive,
			preventDefault: true,
		},
		[handleOpenSettings],
	);

	useHotkeys(
		"escape",
		(event) => {
			if (selectedCard || !isHomeGitHistoryOpen || isEventInsideDialog(event.target)) {
				return;
			}
			event.preventDefault();
			handleCloseGitHistory();
		},
		{
			enableOnFormTags: true,
			enableOnContentEditable: true,
			enabled: pageActive,
			preventDefault: true,
		},
		[handleCloseGitHistory, isHomeGitHistoryOpen, selectedCard],
	);
}
