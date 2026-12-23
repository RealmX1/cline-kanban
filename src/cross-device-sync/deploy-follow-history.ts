import { readFile } from "node:fs/promises";
import { z } from "zod";
import { isTaskCardMainSessionNeverSuccessfullyLaunched } from "../core/session-activity";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { readRegisteredWorkspaceBoardAndSessionsReadOnly } from "../state/workspace-state";
import { readTaskCommandExecutionsForObservation } from "../task-command-execution/task-command-execution-store";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import type { DeployFollowStateRecord } from "./deploy-follow-state";
import { digest } from "./public-first";

export interface FollowHistory {
	taskId: string;
	workspaceId: string;
	target: string;
	predecessor: string;
	requestId: string | null;
	createdAt: number;
	startedAt: number | null;
	closed: boolean;
	authorizationDigest?: string | null;
	paused: boolean;
	execution: "in_flight" | "execution_failed" | "accepted" | "paused" | null;
}

const resultSchema = z.object({
	deploymentExecutionId: z.uuid(),
	analysis: z.object({ deploymentOutcome: z.string(), candidateSourceCommit: z.string() }).optional(),
	error: z.string().optional(),
});

async function executionStatus(
	workspaceId: string,
	taskId: string,
	createdAt: number,
	target: string,
): Promise<FollowHistory["execution"]> {
	const executions = await readTaskCommandExecutionsForObservation(workspaceId);
	const record = executions
		.filter(
			(item) =>
				item.taskId === taskId &&
				item.workspaceId === workspaceId &&
				item.taskIncarnationCreatedAtEpochMs === createdAt &&
				item.idempotencyKey.startsWith("local-redeployment:"),
		)
		.sort((a, b) => b.createdAtEpochMs - a.createdAtEpochMs)[0];
	if (!record) return null;
	if (
		record.revokedAtEpochMs !== null ||
		record.businessDisposition === "cancelled" ||
		record.businessDisposition === "agent_judgment_required"
	)
		return "paused";
	if (record.businessDisposition !== "agent_review_ready") return record.launchState === "exited" ? null : "in_flight";
	const result = await readFile(record.specification.resultFile, "utf8")
		.then((text) => resultSchema.parse(JSON.parse(text)))
		.catch(() => null);
	if (
		!result ||
		(result.analysis && result.analysis.candidateSourceCommit !== target) ||
		record.idempotencyKey !== `local-redeployment:${result.deploymentExecutionId}`
	)
		return null;
	return result.analysis?.deploymentOutcome === "succeeded" ? "accepted" : "execution_failed";
}

export async function readFollowHistory(workspaces: readonly { workspaceId: string; repoPath: string }[]) {
	const history: FollowHistory[] = [];
	for (const { workspaceId, repoPath } of workspaces) {
		const { board, sessions, kind } = await readRegisteredWorkspaceBoardAndSessionsReadOnly(
			getRuntimeHomePath(),
			workspaceId,
		);
		if (!board) {
			if (kind === "uninitialized") continue;
			throw new Error("无法完整读取跟进任务看板，暂停自动部署");
		}
		const operations = await createTaskConversationSessionOperationStore().read({
			workspaceId,
			workspacePath: repoPath,
		});
		for (const column of board.columns) {
			for (const card of column.cards) {
				const match =
					/^## 目标\n把本机运行实例从当前部署 ([a-f0-9]{40,64}) 跟进到私有协调仓的 deploy-ready ([a-f0-9]{40,64})（base：/u.exec(
						card.prompt,
					);
				if (!match?.[1] || !match[2]) continue;
				const sessionId = resolveMainTaskConversationSessionId(card);
				const session = sessions[sessionId];
				const launched = !isTaskCardMainSessionNeverSuccessfullyLaunched(card, session);
				const closed = column.id === "trash";
				const quote =
					/kanban\.crossDeviceSync\.autoDeployAuthorizationQuote）：「([\s\S]*?)」。\n {3}- 该授权只覆盖/u.exec(
						card.prompt,
					)?.[1];
				history.push({
					authorizationDigest: quote ? digest(quote) : null,
					workspaceId,
					taskId: card.id,
					target: match[2],
					predecessor: match[1],
					requestId: /^自动跟进请求 ([0-9a-f-]{36})$/mu.exec(card.prompt)?.[1] ?? null,
					createdAt: card.createdAt,
					startedAt: launched ? (session?.startedAt ?? card.createdAt) : null,
					closed,
					paused:
						!!card.taskShelvingState?.isShelved ||
						!!card.taskPeerInstanceOwnershipTransfer ||
						operations.explicitlyStoppedSessionIds.includes(sessionId),
					execution: launched ? await executionStatus(workspaceId, card.id, card.createdAt, match[2]) : null,
				});
			}
		}
	}
	return history.sort((a, b) => b.createdAt - a.createdAt);
}

// 仅观察旧卡，绝不启动、恢复或关闭。对建卡结果未知的请求等待精确回执，不用标题猜测，也不重复提交。
export function reconcileFollowHistory(
	state: DeployFollowStateRecord,
	history: FollowHistory[],
	deployedOid: string | null,
	now: number,
	completeSnapshot = false,
): string | null {
	let request = state.lastRequest;
	// 旧前驱已被其他发布取代时，历史卡的冻结区间不再可执行。只保留真正在途的命令围栏。
	const relevant = (item: FollowHistory) =>
		item.execution === "in_flight" || (!item.closed && (!deployedOid || item.predecessor === deployedOid));

	for (const item of history)
		if (
			item.startedAt &&
			(!request?.requestId ||
				!request.startedAt ||
				(item.createdAt > request.requestedAt && request.requestId !== item.requestId))
		)
			state.lastStartedAt = Math.max(state.lastStartedAt ?? 0, item.startedAt);
	if (!request || request.outcome === "legacy") {
		const actual = history.find(relevant) ?? history.find((item) => !request || item.target === request.target);
		if (actual) {
			request = state.lastRequest = {
				requestId: actual.requestId,
				taskId: actual.taskId,
				workspaceId: actual.workspaceId,
				target: actual.target,
				predecessor: actual.predecessor,
				requestedAt: actual.createdAt,
				authorizationDigest: actual.authorizationDigest ?? null,
				startedAt: actual.startedAt,
				outcome: "legacy",
			};
		} else if (request && request.target !== deployedOid && !completeSnapshot)
			return "历史派发游标缺少可核对的任务或部署记录";
	}
	if (!request) return null;
	const card = history.find((item) =>
		request.requestId
			? item.requestId === request.requestId
			: item.taskId === request.taskId && item.workspaceId === request.workspaceId,
	);
	if (card) {
		if (
			(request.taskId && request.taskId !== card.taskId) ||
			(request.workspaceId && request.workspaceId !== card.workspaceId) ||
			card.target !== request.target ||
			card.predecessor !== request.predecessor
		)
			return "跟进卡归属或冻结区间变化";
		request.taskId = card.taskId;
		request.workspaceId = card.workspaceId;
		if (!request.requestId && !request.authorizationDigest)
			request.authorizationDigest = card.authorizationDigest ?? null;
		delete request.firstMissingAt;
		if (card.startedAt && !request.startedAt) {
			request.startedAt = card.startedAt;
			state.lastStartedAt = Math.max(state.lastStartedAt ?? 0, card.startedAt);
		}
		if (card.paused) request.outcome = "paused";
		else if (card.execution === "accepted" && deployedOid === request.target) request.outcome = "accepted";
		else if (card.execution === "execution_failed" || card.execution === "paused") request.outcome = card.execution;
		else if (deployedOid === request.target) request.outcome = "switched";
		else if (card.startedAt) request.outcome = "started";
		else if (request.outcome !== "start_failed") request.outcome = "created";
	} else if (request.requestId && request.outcome !== "create_failed") {
		// 未确认建卡或原卡已删除，只在两次完整读取之间留出超时窗口后释放后续新目标。不补派原目标。
		if (completeSnapshot) request.firstMissingAt ??= now;
		if (!completeSnapshot || request.firstMissingAt === undefined || now - request.firstMissingAt < 2 * 60_000)
			return "未能核对自动跟进任务，保留原请求等待对账";
		request.outcome = "missing";
	}
	if (history.some((item) => relevant(item) && (item.paused || item.execution !== "accepted")))
		return "有未完成或已暂停的跟进任务";
	return null;
}
