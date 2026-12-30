import { buildCrossProjectTaskSwitcherEntryKey } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import type { CrossProjectRecentlyActiveTaskSwitcherHostContextValue } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { usePageActive } from "@/hooks/use-page-activity";
import {
	collectViewingSystemFocusViewAdjacentTaskNavigationCandidates,
	findViewingSystemFocusedTaskSourceSectionId,
	openViewingSystemRowAsFocusedTask,
} from "@/state/viewing-system-visible-section-rows";
import { shouldIgnoreAdjacentTaskCardNavigationHotkey } from "@/utils/adjacent-task-card-navigation-hotkey-event";

/**
 * Focus View 里 Alt+↑/↓ 在统一任务视图的可见行之间切换（顺序 = 显示顺序，两种范围、两种分组同一套）。
 * 常驻组合根，跨项目「旧详情 → 过渡壳 → 新详情」期间仍只有一个热键所有者。
 */
export function useViewingSystemFocusViewAdjacentTaskKeyboardNavigation({
	host,
	isFocusViewActive,
}: {
	host: CrossProjectRecentlyActiveTaskSwitcherHostContextValue;
	isFocusViewActive: boolean;
}): void {
	const viewingSystemModel = host.viewingSystemModel;
	const active = usePageActive();
	const enabled =
		active && isFocusViewActive && viewingSystemModel !== undefined && host.focusedTaskInProject !== null;
	const latestHostRef = useRef(host);
	latestHostRef.current = host;
	const navigationCursorRef = useRef(host.focusedTaskInProject);
	useLayoutEffect(() => {
		navigationCursorRef.current = host.focusedTaskInProject;
	});

	useHotkeys(
		["alt+up", "alt+down"],
		(event) => {
			const latestHost = latestHostRef.current;
			const model = latestHost.viewingSystemModel;
			const currentTask = navigationCursorRef.current ?? latestHost.focusedTaskInProject;
			if (!model || !currentTask) return;
			const candidates = collectViewingSystemFocusViewAdjacentTaskNavigationCandidates({
				sections: model.sections,
				visibility: model,
				focusedTaskInProject: currentTask,
			});
			if (candidates.length === 0) return;
			const currentIndex = candidates.findIndex(
				({ workspaceId, entry }) => workspaceId === currentTask.workspaceId && entry.taskId === currentTask.taskId,
			);
			const step = event.key === "ArrowUp" ? -1 : 1;
			const nextIndex =
				currentIndex === -1
					? step === 1
						? 0
						: candidates.length - 1
					: (currentIndex + step + candidates.length) % candidates.length;
			const next = candidates[nextIndex];
			if (!next || (next.workspaceId === currentTask.workspaceId && next.entry.taskId === currentTask.taskId))
				return;
			model.beginDisplayOrderLock("keyboard_navigation");
			// 同一帧连发的按键先推进游标，不等待项目握手或 React 提交。
			navigationCursorRef.current = { workspaceId: next.workspaceId, taskId: next.entry.taskId };
			openViewingSystemRowAsFocusedTask(
				latestHost.onOpenTaskInProject,
				next,
				findViewingSystemFocusedTaskSourceSectionId(
					model.sections,
					buildCrossProjectTaskSwitcherEntryKey(next.workspaceId, next.entry.taskId),
				),
			);
		},
		{
			enabled,
			enableOnFormTags: true,
			enableOnContentEditable: true,
			ignoreEventWhen: shouldIgnoreAdjacentTaskCardNavigationHotkey,
			preventDefault: true,
		},
		[],
	);

	const endDisplayOrderLock = viewingSystemModel?.endDisplayOrderLock;
	const endOrderLock = useCallback(() => endDisplayOrderLock?.("keyboard_navigation"), [endDisplayOrderLock]);
	useEffect(() => {
		if (!enabled) {
			endOrderLock();
			return;
		}
		const releaseWhenOptionIsNotHeld = (event: KeyboardEvent) => {
			if (!event.altKey) endOrderLock();
		};
		const releaseWhenPageIsHidden = () => {
			if (document.hidden) endOrderLock();
		};
		window.addEventListener("keyup", releaseWhenOptionIsNotHeld, true);
		window.addEventListener("keydown", releaseWhenOptionIsNotHeld, true);
		window.addEventListener("blur", endOrderLock);
		document.addEventListener("visibilitychange", releaseWhenPageIsHidden);
		return () => {
			window.removeEventListener("keyup", releaseWhenOptionIsNotHeld, true);
			window.removeEventListener("keydown", releaseWhenOptionIsNotHeld, true);
			window.removeEventListener("blur", endOrderLock);
			document.removeEventListener("visibilitychange", releaseWhenPageIsHidden);
			endOrderLock();
		};
	}, [enabled, endOrderLock]);
}
