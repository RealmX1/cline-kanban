import { useEffect, useRef } from "react";
import { usePageActive } from "@/hooks/use-page-activity";
import { recordTaskOpenedByUserOnRuntime } from "@/runtime/cross-project-recently-active-task-switcher-query";

/**
 * 跨项目切换面板的「我最后打开」：在任一浏览器 origin 里选中任务都记到 runtime（127.0.0.1 / localhost /
 * Tailscale 是不同 origin，localStorage 不共享）。与通知中心「打开即已读」同一时机。
 *
 * 只在 board 已是当前项目的完整快照时记——切项目途中 selectedTaskId 还是上一个项目的，taskId 跨项目会撞号，
 * 记错项目就成了「我打开过」的假事实。同一 (workspaceId, taskId) 连续选中只记一次。
 */
export function useRecordTaskOpenedByUserOnRuntime({
	workspaceId,
	openedTaskId,
	isCurrentProjectBoardSettled,
}: {
	workspaceId: string | null;
	openedTaskId: string | null;
	isCurrentProjectBoardSettled: boolean;
}): void {
	const active = usePageActive();
	const lastRecordedTaskOpenedByUserKeyRef = useRef<string | null>(null);
	useEffect(() => {
		if (!active || !workspaceId || !openedTaskId || !isCurrentProjectBoardSettled) {
			lastRecordedTaskOpenedByUserKeyRef.current = null;
			return;
		}
		const taskOpenedByUserKey = `${workspaceId}:${openedTaskId}`;
		if (lastRecordedTaskOpenedByUserKeyRef.current !== taskOpenedByUserKey) {
			lastRecordedTaskOpenedByUserKeyRef.current = taskOpenedByUserKey;
			void recordTaskOpenedByUserOnRuntime(workspaceId, openedTaskId).catch(() => {
				// 只损失一个排序信号；下次打开再记。
			});
		}
		// 浏览器标签页重新可见时再次上报离散打开信号，确保停留在同一任务卡的 ACP/聊天会话也能续期。
		const handleVisibilityChange = () => {
			if (document.visibilityState !== "visible") {
				return;
			}
			void recordTaskOpenedByUserOnRuntime(workspaceId, openedTaskId).catch(() => {
				// 尽力续期；失败时静默忽略。
			});
		};
		document.addEventListener("visibilitychange", handleVisibilityChange);
		return () => {
			document.removeEventListener("visibilitychange", handleVisibilityChange);
		};
	}, [active, isCurrentProjectBoardSettled, openedTaskId, workspaceId]);
}
