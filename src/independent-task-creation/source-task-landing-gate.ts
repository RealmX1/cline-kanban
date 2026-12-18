import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { RuntimeBoardCard } from "../core/api-contract";
import { createGitProcessEnv } from "../core/git-process-env";
import { isCrossDeviceAutoRefreshDisabledByEnvironment, readCrossDeviceSyncConfig } from "../cross-device-sync/config";
import { readRefOid } from "../cross-device-sync/git-refs";
import { fetchPublicMain, publicMainRef } from "../cross-device-sync/public-first";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { loadWorkspaceBoardById } from "../state/workspace-state";
import { runGit } from "../workspace/git-utils";
import {
	probeAndRefreshTaskCommitIntegrationProvenance,
	readSourceTaskCommitLandingReadiness,
} from "../workspace/task-commit-integration-provenance";
import {
	independentTaskCreationArtifactDirectory,
	readIndependentTaskCreationDraft,
	withIndependentTaskCreationDraftLock,
	writeIndependentTaskCreationDraft,
} from "./persisted-creation-draft";

export async function readValidatedIndependentTaskCreationRecord(workspaceId: string, card: RuntimeBoardCard) {
	const provenance = card.independentTaskCreationProvenance;
	if (!provenance) return null;
	const record = await readIndependentTaskCreationDraft(workspaceId, provenance.creationRequestId);
	if (
		!record ||
		record.reservedTaskId !== card.id ||
		provenance.sourceWorkspaceId !== workspaceId ||
		provenance.contextArtifactDirectory !==
			independentTaskCreationArtifactDirectory(workspaceId, provenance.creationRequestId) ||
		record.draft.sourceTaskId !== provenance.sourceTaskId ||
		record.draft.sourceTaskConversationSessionId !== provenance.sourceTaskConversationSessionId ||
		record.draft.worktreeSource !== provenance.worktreeSource ||
		(record.sourceTaskIncarnationCreatedAtEpochMs !== null &&
			record.sourceTaskIncarnationCreatedAtEpochMs !== undefined &&
			provenance.sourceTaskIncarnationCreatedAtEpochMs !== record.sourceTaskIncarnationCreatedAtEpochMs)
	) {
		throw new Error("分出任务的来源记录不一致，未创建或启动工作树。");
	}
	return record;
}

export async function assertIndependentTaskSourceLandedBeforeInitialStart(input: {
	workspaceId: string;
	repoPath: string;
	card: RuntimeBoardCard;
	creationBaseCommit?: string;
}) {
	const provenance = input.card.independentTaskCreationProvenance;
	if (provenance?.worktreeSource !== "local_main_after_source_task_landed") return;
	const record = await readValidatedIndependentTaskCreationRecord(input.workspaceId, input.card);
	const publicRef = await publicMainRef(input.repoPath);
	if (record?.deferredSourceLandingAuthorized && !publicRef) return;
	const target = publicRef ?? "main";
	// 独立任务与实际创建按同一远端基线复核。离线时仍须用已核验的远端历史证明来源全部落地。
	let pinned = input.creationBaseCommit;
	if (publicRef && !pinned) {
		const refresh =
			!isCrossDeviceAutoRefreshDisabledByEnvironment() &&
			(await readCrossDeviceSyncConfig(input.repoPath)).autoRefresh;
		const fetched = refresh ? await fetchPublicMain(input.repoPath, publicRef, 8000) : null;
		pinned = fetched ?? (await readRefOid(input.repoPath, publicRef)) ?? undefined;
	}
	if (publicRef && !pinned) throw new Error("无法复核来源任务的远端基线。");
	const board = await loadWorkspaceBoardById(input.workspaceId);
	const completedSource = board.columns
		.find((column) => column.id === "trash")
		?.cards.find((card) => card.id === provenance.sourceTaskId);
	const displayTarget = publicRef ? "origin/main" : "local main";
	if (!completedSource) throw new Error(`此任务等待来源任务完成并合入 ${displayTarget}；来源任务尚未完成。`);
	if (
		provenance.sourceTaskIncarnationCreatedAtEpochMs !== undefined &&
		completedSource.createdAt !== provenance.sourceTaskIncarnationCreatedAtEpochMs
	)
		throw new Error("来源 Task ID 已用于另一张卡，不能用其完成状态代替原任务的落地证明。");
	const path = record?.sourceSummary?.workspacePath;
	if (!path) throw new Error("缺少来源工作树的持久记录，无法证明已合入。");
	let exists = false;
	try {
		exists = (await stat(path)).isDirectory();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (exists) {
		const status = await runGit(path, ["status", "--porcelain=v1"], {
			env: createGitProcessEnv({ GIT_OPTIONAL_LOCKS: "0" }),
		});
		if (!status.ok || status.stdout)
			throw new Error(`来源工作树仍有未提交修改，尚不能证明全部成果已进入 ${displayTarget}。`);
	}
	// 来源工作树清理时保存的 dirty patch 仍属于未落地成果。
	let retainedPatchFiles: string[] = [];
	try {
		retainedPatchFiles = await readdir(join(getRuntimeHomePath(), "trashed-task-patches"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (retainedPatchFiles.some((name) => name.startsWith(`${provenance.sourceTaskId}.`) && name.endsWith(".patch"))) {
		throw new Error(`来源任务仍保留未落地的工作树补丁，请先恢复并合入 ${displayTarget}。`);
	}
	const sourceGitStatus = await probeAndRefreshTaskCommitIntegrationProvenance({
		workspaceId: input.workspaceId,
		taskId: provenance.sourceTaskId,
		repoPath: input.repoPath,
		worktreePath: path,
		baseRef: target,
		disableEffectiveBaseRefPromotion: true,
		worktreeExists: exists,
	});
	if (
		sourceGitStatus.taskCommitIntegrationTrackingStatus !== "complete" ||
		!(await readSourceTaskCommitLandingReadiness({
			workspaceId: input.workspaceId,
			taskId: provenance.sourceTaskId,
			repoPath: input.repoPath,
			localBaseRef: target,
			...(exists ? { liveWorktreePath: path } : {}),
		}))
	) {
		throw new Error(
			publicRef
				? "尚无来源任务成果全部进入 origin/main 的证明，请完成交回后再启动。"
				: "尚无来源任务成果全部进入 local main 的证明，请完成同步后再手动启动。",
		);
	}
	if (publicRef) {
		const now = await runGit(input.repoPath, ["rev-parse", "--verify", publicRef]);
		if (!now.ok || pinned !== now.stdout) throw new Error("来源核验期间远端基线变化，请重试。");
		return;
	}
	await withIndependentTaskCreationDraftLock(input.workspaceId, provenance.creationRequestId, async () => {
		const current = await readIndependentTaskCreationDraft(input.workspaceId, provenance.creationRequestId);
		if (!current) throw new Error("分出任务持久记录已缺失。");
		current.deferredSourceLandingAuthorized = true;
		await writeIndependentTaskCreationDraft(input.workspaceId, current);
	});
}
