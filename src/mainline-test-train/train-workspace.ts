// 绑定 CLI 与列车共用只读归属及 Stop 检查。这里不加载列车执行器及可执行测试入口。
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { isTaskCardShelved } from "../core/task-shelving-state";
import {
	getWorkspacesRootPath,
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	loadWorkspaceContextById,
} from "../state/workspace-state";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import type { TaskOwnershipExecutionContext } from "./mainline-failure-triage-and-attribution";
export type CanonicalWorkspaceResolution =
	| { status: "found"; workspace: { workspaceId: string; repoPath: string; statePath: string } }
	| { status: "not_registered" }
	| { status: "error"; errorMessage: string };

export function resolveCanonicalMainRepositoryRoot(repoRoot: string, gitCommonDirectory: string): string {
	return basename(gitCommonDirectory) === ".git" ? dirname(gitCommonDirectory) : resolve(repoRoot);
}

export async function resolveCanonicalKanbanWorkspace(
	repoRoot: string,
	gitCommonDirectory: string,
	explicitWorkspaceId: string | null,
): Promise<CanonicalWorkspaceResolution> {
	try {
		// 先核验工作区索引文件（若存在）：防止正文为 `null` 或非对象时被底层宽松读取折成“未注册项目”从而绕过 fail-closed
		const indexPath = join(getWorkspacesRootPath(), "index.json");
		if (existsSync(indexPath)) {
			const parsedIndex = JSON.parse(readFileSync(indexPath, "utf8")) as unknown;
			if (!parsedIndex || typeof parsedIndex !== "object" || Array.isArray(parsedIndex)) {
				return {
					status: "error",
					errorMessage: `工作区索引文件 ${indexPath} 正文为 null 或结构损坏`,
				};
			}
		}

		if (explicitWorkspaceId) {
			const ctx = await loadWorkspaceContextById(explicitWorkspaceId);
			return ctx
				? {
						status: "found",
						workspace: { workspaceId: ctx.workspaceId, repoPath: ctx.repoPath, statePath: ctx.statePath },
					}
				: { status: "error", errorMessage: `无法读取或定位显式指定的工作区 ${explicitWorkspaceId}` };
		}
		const canonicalRepoPath = resolveCanonicalMainRepositoryRoot(repoRoot, gitCommonDirectory);
		const ctx = await loadWorkspaceContext(canonicalRepoPath, { autoCreateIfMissing: false });
		return {
			status: "found",
			workspace: { workspaceId: ctx.workspaceId, repoPath: ctx.repoPath, statePath: ctx.statePath },
		};
	} catch (error) {
		if (error instanceof Error && /is not added to Kanban yet\.$/u.test(error.message)) {
			return { status: "not_registered" };
		}
		return { status: "error", errorMessage: error instanceof Error ? error.message : String(error) };
	}
}

export function createReadOnlyLocalTaskContextResolver(workspaceResolution: CanonicalWorkspaceResolution) {
	const operationStore = createTaskConversationSessionOperationStore();
	return async (taskId: string): Promise<TaskOwnershipExecutionContext | null> => {
		if (workspaceResolution.status === "error") {
			// 工作区索引读取异常时必须 fail-closed，绝不降级成“无本机活跃卡”而绕过 Stop 进入自动处置
			return {
				taskId,
				columnId: "unknown",
				hasExplicitUserStop: false,
				stopCheckUnavailable: true,
			};
		}
		if (workspaceResolution.status !== "found") return null;
		const workspace = workspaceResolution.workspace;
		try {
			const board = await loadWorkspaceBoardById(workspace.workspaceId);
			if (!board) return null;

			let matchedCard: (typeof board.columns)[number]["cards"][number] | null = null;
			let matchedColumnId: string | null = null;
			for (const column of board.columns) {
				for (const card of column.cards) {
					if (card.id === taskId) {
						matchedCard = card;
						matchedColumnId = column.id;
						break;
					}
				}
				if (matchedCard) break;
			}
			if (!matchedCard || !matchedColumnId) return null;

			// 与运行时 task-card-action-api.ts 同口径：仅以权威 explicitlyStoppedSessionIds
			// 同时核验 card.id 与当前主会话 ID；读取失败时标记 stopCheckUnavailable=true 触发 fail-closed 上报。
			const scope = { workspaceId: workspace.workspaceId, workspacePath: workspace.repoPath };
			const mainSessionId = resolveMainTaskConversationSessionId(matchedCard);
			try {
				const operationRecord = await operationStore.read(scope);
				const stoppedSessionIds = new Set(operationRecord.explicitlyStoppedSessionIds);
				const hasExplicitUserStop = [matchedCard.id, mainSessionId].some((id) => stoppedSessionIds.has(id));
				return {
					taskId,
					columnId: matchedColumnId,
					isShelved: isTaskCardShelved(matchedCard),
					hasExplicitUserStop,
					taskPeerInstanceOwnershipTransfer: matchedCard.taskPeerInstanceOwnershipTransfer,
				};
			} catch {
				return {
					taskId,
					columnId: matchedColumnId,
					isShelved: isTaskCardShelved(matchedCard),
					hasExplicitUserStop: false,
					stopCheckUnavailable: true,
					taskPeerInstanceOwnershipTransfer: matchedCard.taskPeerInstanceOwnershipTransfer,
				};
			}
		} catch {
			return {
				taskId,
				columnId: "unknown",
				hasExplicitUserStop: false,
				stopCheckUnavailable: true,
			};
		}
	};
}
