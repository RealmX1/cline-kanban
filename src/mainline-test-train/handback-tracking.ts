import { existsSync, realpathSync } from "node:fs";
import { loadWorkspaceBoardById } from "../state/workspace-state";
import { resolveGitCommonDirectory } from "../validation-cache/shared-validation-receipt-store";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import { evaluateTaskMessagePreflightGuard } from "./mainline-train-alert-remediation-dispatcher";
import {
	createReadOnlyLocalTaskContextResolver,
	resolveCanonicalKanbanWorkspace,
} from "./run-mainline-test-train-with-auto-triage";
export function externalTrackerId(
	columns: readonly {
		id: string;
		cards: readonly { id: string; prompt: string; taskDescription?: string | null }[];
	}[],
	owner: string,
	marker: string,
) {
	const matches = columns
		.filter((column) => column.id !== "done" && column.id !== "trash")
		.flatMap((column) => column.cards)
		.filter((card) => card.id !== owner && (card.taskDescription?.includes(marker) || card.prompt.includes(marker)));
	return matches.length === 1 ? matches[0].id : null;
}

// 仅复用已经登记且仍可执行的跟踪卡。队列受理、派修提示或本地文本不能代替权威卡片。
export async function findTracker(root: string, marker: string | null, baseRef: string, owner?: string) {
	const workspace = await resolveCanonicalKanbanWorkspace(root, resolveGitCommonDirectory(root), null);
	if (workspace.status !== "found") {
		if (!owner) return null;
		throw new Error("无法核对交回工作区");
	}
	const board = await loadWorkspaceBoardById(workspace.workspace.workspaceId, { requireCompleteRead: true });
	const owners = board?.columns
		.filter((c) => c.id !== "trash")
		.flatMap((c) => c.cards)
		.filter((card) => {
			if (
				card.worktreeMode === "inplace" ||
				(card.baseRef ?? "main").replace(/^refs\/heads\//u, "") !== baseRef.replace(/^refs\/heads\//u, "")
			)
				return false;
			const path = getTaskWorktreePath(workspace.workspace.repoPath, card.id);
			return existsSync(path) && realpathSync(path) === realpathSync(root);
		});
	if (owners?.length !== 1 || (owner && owners[0].id !== owner)) {
		if (!owner) return null;
		throw new Error("交回任务归属不符");
	}
	const resolveTask = createReadOnlyLocalTaskContextResolver(workspace);
	if (owner && evaluateTaskMessagePreflightGuard(await resolveTask(owner), owner).blocked)
		throw new Error("交回任务已停止或不可执行");
	if (!marker) return null;
	const id = externalTrackerId(board.columns, owners[0].id, marker);
	if (!id) return null;
	const context = await resolveTask(id);
	return evaluateTaskMessagePreflightGuard(context, id).blocked ? null : id;
}
