import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import pLimit from "p-limit";
import type { DeploymentEvidenceRequest, DeploymentEvidenceResult } from "../core/api-contract";
import { createGitProcessEnv } from "../core/git-process-env";
import { deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl } from "../core/git-remote-repository-identity";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { readTaskWorkspaceGitStatusesThroughSharedQueryCache } from "../server/task-workspace-git-status-query-cache";
import { listWorkspaceIndexEntries, loadWorkspaceBoardById } from "../state/workspace-state";
import { computeWorktreeGitChangeToken } from "../workspace/git-change-token";
import { runGit } from "../workspace/git-utils";
import {
	readRetainedTaskCommitCoverageInputsByTaskId,
	readTaskCommitIntegrationProvenanceVersionsByTaskId,
} from "../workspace/task-commit-integration-provenance";
import { getTaskWorkspacePathInfo } from "../workspace/task-worktree";
import {
	findActiveDeploymentGroupOfWorkspace,
	readPostDeployVerificationStateSnapshot,
} from "./post-deploy-verification-state";
import { unmatchedDeploymentCommits } from "./task-commit-coverage-in-current-deployment";

export function deploymentRepositoryKey(url: string | null | undefined) {
	const key = deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(url);
	return key ? createHash("sha256").update(key).digest("hex") : null;
}

const limit = pLimit(4);
type Compare = NonNullable<DeploymentEvidenceRequest["compare"]>;
type Observation = {
	first: number;
	taskCreatedAt?: number;
	baseRef: string;
	head: string;
	path: string;
	version: string;
	reflog?: string;
};

async function observe(
	workspaceId: string,
	cwd: string,
	tasks: Compare["tasks"],
	observations: Map<string, Observation>,
	signal?: AbortSignal,
) {
	const board = await loadWorkspaceBoardById(workspaceId, { requireCompleteRead: true });
	const cards = new Map(
		board.columns.flatMap((column) => column.cards.map((card) => [card.id, { card, column: column.id }] as const)),
	);
	return Promise.all(
		tasks.map(({ taskId, createdAt }) =>
			limit(async () => {
				signal?.throwIfAborted();
				const row = cards.get(taskId);
				if (!row || row.card.createdAt !== createdAt || isTaskCardMovedOutToPeerInstance(row.card))
					return "task_identity_unavailable";
				if (row.column === "backlog" || row.card.worktreeMode === "inplace")
					return "task_commit_history_unavailable";
				const saved = observations.get(taskId);
				if (
					!saved ||
					(saved.taskCreatedAt !== undefined ? saved.taskCreatedAt !== createdAt : saved.first < createdAt) ||
					saved.baseRef !== row.card.baseRef.trim()
				)
					return "task_commit_ownership_history_incomplete";
				const live = await getTaskWorkspacePathInfo({ taskId, cwd, baseRef: row.card.baseRef }).catch(() => null);
				if (!live) return "task_git_observation_unavailable";
				if (!live.exists) {
					const absent = await stat(live.path).then(
						() => false,
						(e: NodeJS.ErrnoException) => e.code === "ENOENT",
					);
					return absent ? "final" : "task_git_observation_unavailable";
				}
				let token: string | undefined;
				await computeWorktreeGitChangeToken(live.path, (value) => {
					token = value;
				});
				if (saved.reflog !== undefined && token !== saved.reflog) return "task_commit_ownership_history_incomplete";
				const head = await runGit(live.path, ["rev-parse", "HEAD"], {
					env: createGitProcessEnv({ GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }),
					timeoutMs: 3000,
					signal,
				});
				signal?.throwIfAborted();
				if (!head.ok) return "task_git_observation_unavailable";
				return head.stdout === saved.head && live.path === saved.path
					? "live"
					: "task_commit_ownership_history_incomplete";
			}),
		),
	);
}

// 活工作树复用列表的共享观测，即使没有浏览器订阅也能更新提交归属。已移除的工作树仅核对保留历史。
async function compareTasks(
	workspaceId: string,
	path: string,
	{ tasks, version, detail }: Compare,
	signal?: AbortSignal,
): Promise<DeploymentEvidenceResult["matches"]> {
	const ids = new Set(tasks.map((t) => t.taskId));

	const board = await loadWorkspaceBoardById(workspaceId, { requireCompleteRead: true });
	const active = board.columns.flatMap((column) =>
		column.id === "backlog"
			? []
			: column.cards.filter(
					(card) =>
						ids.has(card.id) &&
						card.worktreeMode !== "inplace" &&
						!isTaskCardMovedOutToPeerInstance(card) &&
						tasks.some((t) => t.taskId === card.id && t.createdAt === card.createdAt),
				),
	);
	const liveIds = (
		await Promise.all(
			active.map(async (card) => {
				const live = await getTaskWorkspacePathInfo({ taskId: card.id, cwd: path, baseRef: card.baseRef }).catch(
					() => null,
				);
				return live?.exists ? [card.id] : [];
			}),
		)
	).flat();
	signal?.throwIfAborted();
	const status = liveIds.length
		? await readTaskWorkspaceGitStatusesThroughSharedQueryCache(
				{ workspaceId, workspacePath: path },
				{ taskIds: liveIds },
			)
		: null;
	signal?.throwIfAborted();
	const observations = new Map<string, Observation>();
	const input = await readRetainedTaskCommitCoverageInputsByTaskId(workspaceId, ids, (id, snapshot, entry, hash) => {
		const last = entry.incarnations.at(-1);
		if (
			!snapshot ||
			!last ||
			!hash ||
			(liveIds.includes(id) &&
				status?.taskWorkspaceGitStatuses[id]?.taskCommitIntegrationTrackingStatus !== "complete") ||
			(snapshot.taskCommitProvenanceIncarnationId !== undefined &&
				snapshot.taskCommitProvenanceIncarnationId !== last.incarnationId) ||
			last.startedAt > snapshot.observedAt ||
			!snapshot.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead
		)
			return;
		observations.set(id, {
			taskCreatedAt: entry.taskCreatedAt,
			first: Math.min(...entry.incarnations.map((inc) => inc.startedAt)),
			baseRef: entry.declaredBaseRef ?? entry.baseRef,
			head: snapshot.headCommit,
			path: snapshot.path,
			version: hash,
			reflog: snapshot.headReflogChangeToken,
		});
	});
	const before = await observe(workspaceId, path, tasks, observations, signal);
	const candidates = new Map(
		tasks.flatMap(({ taskId }, i) => {
			const entry = input.get(taskId);
			return (before[i] === "live" || before[i] === "final") && entry?.knownTaskCommits?.length
				? [[taskId, entry] as const]
				: [];
		}),
	);
	signal?.throwIfAborted();
	const missing =
		version && candidates.size
			? await unmatchedDeploymentCommits(path, version.deployedSourceCommit, candidates)
			: new Map<string, string[]>();
	const [after, versions] = await Promise.all([
		observe(workspaceId, path, tasks, observations, signal),
		readTaskCommitIntegrationProvenanceVersionsByTaskId(workspaceId, [...ids]),
	]);
	signal?.throwIfAborted();
	return tasks.map(({ taskId, createdAt }, i) => {
		const ref = { taskId, createdAt };
		const unknown = { ...ref, known: null, matched: null };
		if (
			before[i] !== after[i] ||
			(observations.has(taskId) && observations.get(taskId)?.version !== versions.get(taskId))
		)
			return { ...unknown, reason: "task_changed" };
		if (after[i] === "task_commit_ownership_history_incomplete" && liveIds.includes(taskId)) {
			const tracking = status?.taskWorkspaceGitStatuses[taskId]?.taskCommitIntegrationTrackingStatus;
			if (!tracking || tracking === "git_probe_unavailable")
				return { ...unknown, reason: "task_git_observation_unavailable" };
			if (tracking !== "complete") return { ...unknown, reason: tracking };
		}
		if (after[i] !== "live" && after[i] !== "final") return { ...unknown, reason: after[i] };
		const known = input.get(taskId)?.knownTaskCommits?.length;
		if (known === undefined) return { ...unknown, reason: "task_commit_history_unavailable" };
		const unmatched = known === 0 ? [] : missing.get(taskId);
		if (!unmatched)
			return {
				...unknown,
				known,
				reason: version ? "deployment_git_history_unavailable" : "current_deployment_record_unavailable",
			};
		return { ...ref, known, matched: known - unmatched.length, ...(detail ? { unmatched } : {}) };
	});
}

export async function readDeploymentEvidence(
	request: DeploymentEvidenceRequest,
	signal?: AbortSignal,
): Promise<DeploymentEvidenceResult> {
	signal?.throwIfAborted();
	const { workspaceId, repository, compare } = request;
	const entry = (await listWorkspaceIndexEntries()).find((e) => e.workspaceId === workspaceId);
	if (!entry) throw new Error("项目未登记");
	if (repository !== null) {
		const origin = await runGit(entry.repoPath, ["config", "--get", "remote.origin.url"], {
			timeoutMs: 3000,
			signal,
		});
		signal?.throwIfAborted();
		if (!origin.ok || deploymentRepositoryKey(origin.stdout) !== repository) throw new Error("无法核对同源项目");
	}
	const readVersion = async () => {
		const group = findActiveDeploymentGroupOfWorkspace(
			await readPostDeployVerificationStateSnapshot(true),
			workspaceId,
		);
		return group
			? {
					deploymentId: group.deploymentId,
					deployedSourceCommit: group.deployedSourceCommit,
					deployedAt: group.deployedAtIso,
				}
			: null;
	};
	if (!compare) return { workspaceId, repository, version: await readVersion(), matches: [] };
	// 同机比较无需来回读取部署，且对端不能在没有同源证明时自选任意版本。
	const version = repository === null ? await readVersion() : compare.version;
	const matches = await compareTasks(workspaceId, entry.repoPath, { ...compare, version }, signal);
	if (repository === null && JSON.stringify(version) !== JSON.stringify(await readVersion())) {
		return {
			workspaceId,
			repository,
			version: null,
			matches: compare.tasks.map((task) => ({ ...task, known: null, matched: null, reason: "deployment_changed" })),
		};
	}
	return { workspaceId, repository, version, matches };
}
