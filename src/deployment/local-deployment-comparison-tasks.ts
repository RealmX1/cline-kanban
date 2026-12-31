import type { LocalDeploymentComparisonRequest, LocalDeploymentComparisonTasks } from "../core/api-contract";
import { deployImpactDeclarationSchema } from "../cross-device-sync/deploy-impact";
import { createNonInteractiveGitEnv } from "../cross-device-sync/git-refs";
import { DEPLOY_IMPACT_NOTES_REF, toRemoteTrackingNotesRef } from "../cross-device-sync/notes";
import { computeStablePatchIdsOfNonMergeCommitsInRevisionRange, runGit } from "../workspace/git-utils";
import { parseKanbanOriginTrailersFromCommitMessage } from "../workspace/kanban-origin-trailers";
import { readObservedTaskCommitsAcrossIncarnationsByTaskId } from "../workspace/task-commit-integration-provenance";
import { currentDeploymentComparison, readDeploymentHistory } from "./local-deployment-status";

type Scope = { workspaceId: string; workspacePath: string };
type Owner = { instanceId: string; workspaceId: string; taskId: string };
type Side = NonNullable<LocalDeploymentComparisonTasks>["left"];
type Directory = { device: string; titles: Map<string, string>; stillAuthorized: () => boolean };
export interface DeploymentTaskAccess {
	localInstanceId: string;
	readDirectory: (instanceId: string, workspaceId: string) => Promise<Directory | null>;
}

function sources(body: string, notes: string) {
	const { originInstanceId, originWorkspaceId, originTaskId, conflict } = parseKanbanOriginTrailersFromCommitMessage(
		body,
		true,
	);
	if (conflict) return null;
	const owners: Owner[] = [];
	if (originInstanceId && originWorkspaceId && originTaskId)
		owners.push({ instanceId: originInstanceId, workspaceId: originWorkspaceId, taskId: originTaskId });
	for (const line of notes.split("\n")) {
		if (!line.trim()) continue;
		try {
			const record = deployImpactDeclarationSchema.safeParse(JSON.parse(line));
			if (!record.success) continue;
			const {
				declaredByInstanceId: instanceId,
				declaredByWorkspaceId: workspaceId,
				declaredByTaskId: taskId,
			} = record.data;
			if (instanceId && workspaceId && taskId) owners.push({ instanceId, workspaceId, taskId });
		} catch {
			/* 与读单条 notes 一样，忽略非 JSON 行。 */
		}
	}
	return owners;
}
async function readFacts(repo: string, input: LocalDeploymentComparisonRequest) {
	const history = await readDeploymentHistory(repo, input);
	if (!history) return null;
	const commits = [...history.left, ...history.right];
	const owners = new Map<string, Owner[] | null>();
	if (!commits.length) return { ...history, owners, patches: new Map<string, string>() };
	const [metadata, patches] = await Promise.all([
		runGit(
			repo,
			[
				"--no-replace-objects",
				"log",
				"--no-walk",
				"--no-notes",
				"--notes=" + DEPLOY_IMPACT_NOTES_REF,
				"--notes=" + toRemoteTrackingNotesRef(DEPLOY_IMPACT_NOTES_REF),
				"-z",
				"--format=%H%x00%B%x00%N",
				"--stdin",
			],
			{
				env: createNonInteractiveGitEnv({ GIT_NO_LAZY_FETCH: "1" }),
				stdin: commits.join("\n") + "\n",
				trimStdout: false,
				timeoutMs: 5000,
			},
		),
		computeStablePatchIdsOfNonMergeCommitsInRevisionRange(repo, input.left + "..." + input.right, {
			localOnly: true,
		}),
	]);
	if (!metadata.ok || !patches) return null;
	const fields = metadata.stdout.split("\0");
	if (fields.length !== commits.length * 3 + 1) return null;
	for (let i = 0; i < fields.length - 1; i += 3) {
		const sha = fields[i],
			body = fields[i + 1],
			notes = fields[i + 2];
		if (!sha || body === undefined || notes === undefined) return null;
		owners.set(sha, sources(body, notes));
	}
	return { ...history, owners, patches };
}
// 只缓存本地 Git 事实。标题、配对授权和自有提交记录在每次查询中重新核对。
const cache = new Map<string, { expires: number; result: ReturnType<typeof readFacts> }>();
function facts(scope: Scope, input: LocalDeploymentComparisonRequest) {
	const key = JSON.stringify([scope.workspaceId, scope.workspacePath, input.left, input.right]);
	const prior = cache.get(key);
	if (prior && prior.expires > Date.now()) return prior.result;
	const entry = { expires: Infinity, result: readFacts(scope.workspacePath, input).catch(() => null) };
	if (cache.size >= 16) cache.delete(cache.keys().next().value ?? "");
	cache.set(key, entry);
	void entry.result.then((value) => {
		entry.expires = value ? Date.now() + 30000 : 0;
	});
	return entry.result;
}

export async function readLocalDeploymentComparisonTasks(
	scope: Scope,
	input: LocalDeploymentComparisonRequest,
	access: DeploymentTaskAccess,
): Promise<LocalDeploymentComparisonTasks> {
	const pair = currentDeploymentComparison(scope, input);
	if (!pair?.effective) return null;
	const [git, observed] = await Promise.all([
		facts(scope, input),
		readObservedTaskCommitsAcrossIncarnationsByTaskId(scope.workspaceId, true).catch(() => null),
	]);
	if (!git || !observed || git.left.length !== pair.effective.ahead || git.right.length !== pair.effective.behind)
		return null;
	const owned = new Map<string, Owner[]>();
	const patches = new Map<string, Owner[]>();
	for (const [taskId, commits] of observed) {
		const owner = { taskId, workspaceId: scope.workspaceId, instanceId: access.localInstanceId };
		for (const commit of commits)
			for (const [index, key] of [
				[owned, commit.commitSha],
				[patches, commit.stablePatchId],
			] as const) {
				if (!key) continue;
				const list = index.get(key) ?? [];
				list.push(owner);
				index.set(key, list);
			}
	}
	const directories = new Map<string, Directory | null>();
	const targets = new Map<string, Owner>();
	const directoryKey = (o: Owner) => JSON.stringify([o.instanceId, o.workspaceId]);
	function group(shas: string[]) {
		const rows = new Map<string, { owner: Owner; count: number }>();
		for (const sha of shas) {
			if (git?.owners.get(sha) === null) continue;
			const candidates = [...(git?.owners.get(sha) ?? []), ...(owned.get(sha) ?? [])];
			// 等价补丁仅作回退，不能覆盖直接来源或精确 SHA。
			if (!candidates.length) candidates.push(...(patches.get(git?.patches.get(sha) ?? "") ?? []));
			const owner = candidates[0];
			if (
				!owner ||
				candidates.some(
					(o) =>
						o.instanceId !== owner.instanceId || o.workspaceId !== owner.workspaceId || o.taskId !== owner.taskId,
				)
			)
				continue;
			if (owner.instanceId === access.localInstanceId && owner.workspaceId !== scope.workspaceId) continue;
			const key = directoryKey(owner);
			targets.set(key, owner);
			const id = JSON.stringify([key, owner.taskId]);
			rows.set(id, { owner, count: (rows.get(id)?.count ?? 0) + 1 });
		}
		return () => {
			const side: Side = { tasks: [], unconfirmed: shas.length };
			for (const { owner, count } of rows.values()) {
				const directory = directories.get(directoryKey(owner));
				const title = directory?.titles.get(owner.taskId);
				if (!title || !directory?.stillAuthorized()) continue;
				side.tasks.push({ ...owner, title, device: directory.device, count });
				side.unconfirmed -= count;
			}
			return side;
		};
	}
	const left = group(git.left),
		right = group(git.right);
	await Promise.all(
		[...targets].map(async ([key, { instanceId, workspaceId }]) => {
			directories.set(key, await access.readDirectory(instanceId, workspaceId).catch(() => null));
		}),
	);
	if (!currentDeploymentComparison(scope, input)) return null;
	return { left: left(), right: right() };
}
