import { isCrossProjectTaskSwitcherEntryCountedAsLiveRunning } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { isAutomaticAgentFailureContinuationWaiting } from "@runtime-session-activity";
import type { RuntimeProjectSummary } from "@/runtime/types";

/**
 * 「有 live main agent 的任务数」——顶栏 trigger、项目表格 Live 列与统一视图共用全站同一运行中判据。
 *
 * 优先读全列投影 `crossProjectTaskSwitcherEntries`（覆盖 In Progress / Review / Validation 等非 Done 列，
 * 并自动排除 Shelved、已迁出、等待自动恢复与所属后台工作等待，纳入正在启动）；仅在旧测试/旧远端未提供
 * `crossProjectTaskSwitcherEntries` 时回退到 `inProgressTaskDetails`。
 */
export function deriveLiveAgentTaskCount(project: RuntimeProjectSummary, nowMs = Date.now()): number {
	if (project.crossProjectTaskSwitcherEntries.length === 0 && project.inProgressTaskDetails.length > 0) {
		return project.inProgressTaskDetails.filter(
			(taskDetail) =>
				taskDetail.turnOwner === "agent" &&
				taskDetail.liveness !== "retrying" &&
				!isAutomaticAgentFailureContinuationWaiting(taskDetail.automaticAgentFailureContinuation),
		).length;
	}
	return project.crossProjectTaskSwitcherEntries.filter((entry) =>
		isCrossProjectTaskSwitcherEntryCountedAsLiveRunning(entry, nowMs, project.id),
	).length;
}

/**
 * 「等你处理的任务数」。
 *
 * 用 `taskCounts.review` 而非从 `inProgressTaskDetails` 里数 `turnOwner === "user"`：`taskCounts` 在
 * summarizeProject 里已套过 `applyLiveSessionStateToProjectTaskCounts` 的 in_progress→review overlay，
 * 且 TerminalSessionManager 未加载时会退化为原始列计数，因此对**全部**项目都可信。
 *
 * 注意它与任务分布徽章里的 `R` 是同一个数字——两列同时开启会重复展示，故默认二选一
 * （见 project-switcher-table-column-definitions.ts 的默认可见性）。
 */
export function deriveAwaitingUserTaskCount(project: RuntimeProjectSummary): number {
	return project.taskCounts.review;
}
