import {
	hasUsableTaskWorktreeGitMetadataSnapshot,
	useCrossProjectTaskWorktreeGitMetadataPollObservation,
} from "@/stores/cross-project-task-worktree-git-metadata-store";
import { useTaskWorkspaceInfoValue, useTaskWorkspaceSnapshotValue } from "@/stores/workspace-metadata-store";
import type { ReviewTaskWorkspaceSnapshot } from "@/types";

export function selectTaskWorktreeGitMetadataSnapshotForCrossProjectTaskSwitcherEntry({
	currentProjectSnapshot: stream,
	currentProjectWorktreeExists,
	polledSnapshot: polled,
}: {
	currentProjectSnapshot: ReviewTaskWorkspaceSnapshot | null;
	currentProjectWorktreeExists: boolean | null;
	polledSnapshot: ReviewTaskWorkspaceSnapshot | null;
}) {
	const streamOnly = { snapshot: stream, usesCurrentProjectStreamSnapshot: true, usesPolledBaseRefRelation: false };
	if (
		currentProjectWorktreeExists === false ||
		stream?.workspaceGitStatusObservationSource === "persisted_final_snapshot"
	) {
		return streamOnly;
	}
	if (
		stream &&
		polled &&
		(stream.taskId !== polled.taskId ||
			stream.path !== polled.path ||
			(stream.declaredBaseRef && polled.declaredBaseRef && stream.declaredBaseRef !== polled.declaredBaseRef))
	) {
		return streamOnly;
	}
	if (!stream || !hasUsableTaskWorktreeGitMetadataSnapshot(stream)) {
		return { snapshot: polled, usesCurrentProjectStreamSnapshot: false, usesPolledBaseRefRelation: true };
	}
	// 聚焦首帧会先推送缓存，可能早于列表轮询。观测时间只覆盖分支关系，不能用它排序脏文件或部署覆盖。
	if (
		stream.workspaceGitStatusObservationSource !== "live_worktree" ||
		polled?.workspaceGitStatusObservationSource !== "live_worktree" ||
		!stream.declaredBaseRef ||
		!polled.declaredBaseRef ||
		stream.workspaceGitStatusObservedAt == null ||
		polled.workspaceGitStatusObservedAt == null ||
		polled.workspaceGitStatusObservedAt <= stream.workspaceGitStatusObservedAt ||
		polled.commitsAheadOfBaseRef === null ||
		polled.commitsBehindBaseRef === null
	) {
		return streamOnly;
	}
	const snapshot = {
		...stream,
		commitsAheadOfBaseRef: polled.commitsAheadOfBaseRef,
		commitsBehindBaseRef: polled.commitsBehindBaseRef,
		effectiveBaseRef: polled.effectiveBaseRef,
		baseRefComparisonTargetKind: polled.baseRefComparisonTargetKind,
		isEffectiveBaseRefRepositoryDefaultBranch: polled.isEffectiveBaseRefRepositoryDefaultBranch,
		taskCommitsIntegratedIntoBaseRef: polled.taskCommitsIntegratedIntoBaseRef,
		taskCommitIntegrationTrackingStatus: polled.taskCommitIntegrationTrackingStatus,
		workspaceGitStatusObservedAt: polled.workspaceGitStatusObservedAt,
	};
	return { snapshot, usesCurrentProjectStreamSnapshot: true, usesPolledBaseRefRelation: true };
}

// 跨项目切换面板一行的 git 元数据（ahead/behind、未提交改动）的唯一取数入口，两种来源对行组件透明：
//   - 当前项目的行：推流有可用证据或明确说明工作树已删除 / 只有历史快照时优先，否则回落到轮询 store。
//     两种范围下推流只探焦点任务，分支关系另按观测时间选择。
//   - 其他项目的行：读 use-cross-project-task-worktree-git-metadata-polling 轮询写入的复合键 store。
// 只按 taskId 分键的推流 store 跨项目会撞号，所以「是不是当前项目」必须先判，不能两边都读再取一个。
export function useTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntry(
	workspaceId: string,
	taskId: string,
	currentProjectId: string | null,
) {
	const isEntryInCurrentProject = workspaceId === currentProjectId;
	const currentProjectSnapshot = useTaskWorkspaceSnapshotValue(isEntryInCurrentProject ? taskId : null);
	const currentProjectWorkspaceInfo = useTaskWorkspaceInfoValue(isEntryInCurrentProject ? taskId : null);
	const poll = useCrossProjectTaskWorktreeGitMetadataPollObservation(workspaceId, taskId, true);
	const selection = selectTaskWorktreeGitMetadataSnapshotForCrossProjectTaskSwitcherEntry({
		currentProjectSnapshot,
		currentProjectWorktreeExists: currentProjectWorkspaceInfo?.exists ?? null,
		polledSnapshot: poll?.snapshot ?? null,
	});
	return {
		snapshot: selection.snapshot,
		pollStatus: selection.usesCurrentProjectStreamSnapshot ? undefined : poll?.pollStatus,
	};
}
