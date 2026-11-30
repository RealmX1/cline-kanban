// 跨实例认领的 turn checkpoint：每个会话每轮捕获的工作区快照提交（`refs/kanban/checkpoints/<base64url(会话 ID)>/turn/<n>`，
// 见 src/workspace/turn-checkpoints.ts）。「上一轮的改动」、findings 的轮次锚都指向这些提交。
//
// - A 冻结时把这张卡全部会话的 checkpoint ref 单独打一个 bundle（不进主 bundle：主 bundle 的「恰好三个 ref」核对不变），
//   以 H 为排除边界（B 抓完主 bundle 必然有 H 的历史），装在 side_store_snapshot 里、标签 turn_checkpoints。
//   旧版认领方不认这个标签，直接忽略。体量与主 bundle、原生对话共用每任务的上限。
// - B 在激活前、会话导入时先把它抓进本次认领的暂存命名空间（`refs/kanban/task-peer-claims/<claimId>/turn-checkpoints/`），
//   会话摘要据此接上 latestTurnCheckpoint／previousTurnCheckpoint；摘要写完再发布到本机会话的命名空间
//   （ref 名按本机会话 ID 重写）。只发布给原生对话迁过来了的会话：全新对话里同号的轮次是不相干的内容。
// - 本机同名 ref 已有、指向别的提交时这一轮不导入（摘要不接、不发布，保留本机的），只记提示。

import type { RuntimeTaskTurnCheckpoint } from "../../core/api-contract";
import {
	createGitBundleOfAuxiliaryRefs,
	createGitRefsThatDoNotExistYet,
	deleteGitRefsUnderKanbanPrefixBestEffort,
	fetchVerifiedAuxiliaryRefBundle,
} from "../../workspace/git-working-state-transfer";
import {
	buildTaskTurnCheckpointRefName,
	buildTaskTurnCheckpointRefPrefix,
	listTaskTurnCheckpointRefs,
	parseTaskTurnCheckpointRefName,
	TASK_TURN_CHECKPOINT_REF_ROOT,
} from "../../workspace/turn-checkpoints";

export const PEER_TASK_TURN_CHECKPOINTS_MATERIAL_LABEL = "turn_checkpoints";
// 每会话最多 200 个（MAX_TASK_TURN_CHECKPOINT_REFS），一张卡的会话一般不多；超出时每个会话都只带最新的那些（轮流取）。
export const MAXIMUM_PEER_TASK_TRANSFERRED_TURN_CHECKPOINT_REFS = 2_000;

// 来源会话 ID → 轮次 → 提交（已在本机仓库里的）。
export type PeerTaskImportedTurnCheckpointCommits = ReadonlyMap<string, ReadonlyMap<number, string>>;

export async function exportPeerTaskTurnCheckpointBundle(input: {
	repoPath: string;
	taskConversationSessionIds: readonly string[];
	// 主 bundle 的 H：B 抓完主 bundle 必然有它的历史。
	headCommit: string;
	bundlePath: string;
}): Promise<{ byteLength: number; refCount: number } | null> {
	const refNames = selectTurnCheckpointRefsWithinTransferLimit(
		await Promise.all(
			[...new Set(input.taskConversationSessionIds)].map((sessionId) =>
				listTaskTurnCheckpointRefs({ cwd: input.repoPath, taskId: sessionId }),
			),
		),
		MAXIMUM_PEER_TASK_TRANSFERRED_TURN_CHECKPOINT_REFS,
	);
	if (refNames.length === 0) return null;
	const created = await createGitBundleOfAuxiliaryRefs({
		repoPath: input.repoPath,
		refNames,
		excludedCommits: [input.headCommit],
		bundlePath: input.bundlePath,
	});
	return created ? { byteLength: created.byteLength, refCount: created.bundledRefs.length } : null;
}

// 超出上限时每个会话都保留最新的那些：各会话按轮次从新到旧轮流取，一个轮次很多的会话挤不掉别的会话的近期轮次。
export function selectTurnCheckpointRefsWithinTransferLimit(
	refsBySession: ReadonlyArray<ReadonlyArray<{ ref: string; turn: number }>>,
	maximumRefCount: number,
): string[] {
	const newestFirst = refsBySession.map((entries) => [...entries].sort((left, right) => right.turn - left.turn));
	const selected: string[] = [];
	for (let depth = 0; selected.length < maximumRefCount; depth += 1) {
		let tookAny = false;
		for (const entries of newestFirst) {
			const entry = entries[depth];
			if (!entry) continue;
			tookAny = true;
			if (selected.length >= maximumRefCount) break;
			selected.push(entry.ref);
		}
		if (!tookAny) break;
	}
	return selected;
}

export function peerTaskClaimTurnCheckpointStagingRefPrefix(claimId: string): string {
	return `refs/kanban/task-peer-claims/${claimId}/turn-checkpoints/`;
}

/**
 * B 侧第一步：校验并抓进本次认领的暂存命名空间。bundle 里只能有这张卡来源会话的 checkpoint ref（有别的就整份拒绝）。
 * 可重放：重抓覆盖同一批暂存 ref。
 */
export async function fetchPeerTaskTurnCheckpointBundleIntoClaimStaging(input: {
	repoPath: string;
	bundlePath: string;
	claimId: string;
	sourceTaskConversationSessionIds: ReadonlySet<string>;
}): Promise<Map<string, Map<number, string>>> {
	const stagingPrefix = peerTaskClaimTurnCheckpointStagingRefPrefix(input.claimId);
	const parsedByAdvertisedRefName = new Map<string, { taskId: string; turn: number }>();
	const fetched = await fetchVerifiedAuxiliaryRefBundle({
		repoPath: input.repoPath,
		bundlePath: input.bundlePath,
		targetRefPrefix: stagingPrefix,
		maximumRefCount: MAXIMUM_PEER_TASK_TRANSFERRED_TURN_CHECKPOINT_REFS,
		mapAdvertisedRefName: (refName) => {
			const parsed = parseTaskTurnCheckpointRefName(refName);
			if (!parsed || !input.sourceTaskConversationSessionIds.has(parsed.taskId)) return null;
			parsedByAdvertisedRefName.set(refName, parsed);
			return `${stagingPrefix}${refName.slice(TASK_TURN_CHECKPOINT_REF_ROOT.length)}`;
		},
	});
	const commits = new Map<string, Map<number, string>>();
	for (const entry of fetched) {
		const parsed = parsedByAdvertisedRefName.get(entry.advertisedRefName);
		if (!parsed) continue;
		const bySession = commits.get(parsed.taskId) ?? new Map<number, string>();
		bySession.set(parsed.turn, entry.commit);
		commits.set(parsed.taskId, bySession);
	}
	return commits;
}

/**
 * B 侧，写会话摘要之前：本机同一会话的命名空间里已有同号、指向别的提交的 ref 时，这些轮次不导入——摘要不接上它们，
 * 也不发布（保留本机的）。否则摘要会指向迁来的提交、同名 ref 却指向本机的提交，迁来的提交还会因没有 ref 而被回收。
 * 目标会话 ID 在写摘要的锁内才最终确定（被占用时另起新 ID，新命名空间不会冲突），这里按「不被占用」时的映射预判，
 * 只会多排除、不会漏排除。
 */
export async function excludeImportedTurnCheckpointsConflictingWithLocalRefs(input: {
	repoPath: string;
	importedCommitsBySourceSessionId: PeerTaskImportedTurnCheckpointCommits;
	expectedTargetSessionIdOf: (sourceSessionId: string) => string;
}): Promise<{ importedCommitsBySourceSessionId: PeerTaskImportedTurnCheckpointCommits; excludedTurnCount: number }> {
	const kept = new Map<string, Map<number, string>>();
	let excludedTurnCount = 0;
	for (const [sourceSessionId, commitsByTurn] of input.importedCommitsBySourceSessionId) {
		const existing = new Map(
			(
				await listTaskTurnCheckpointRefs({
					cwd: input.repoPath,
					taskId: input.expectedTargetSessionIdOf(sourceSessionId),
				})
			).map((entry) => [entry.turn, entry.commit]),
		);
		const keptForSession = new Map<number, string>();
		for (const [turn, commit] of commitsByTurn) {
			const local = existing.get(turn);
			if (local !== undefined && local !== commit) excludedTurnCount += 1;
			else keptForSession.set(turn, commit);
		}
		if (keptForSession.size) kept.set(sourceSessionId, keptForSession);
	}
	return { importedCommitsBySourceSessionId: kept, excludedTurnCount };
}

// 会话摘要上的 latest／previous：提交确实迁过来了才接上（ref 名换成本机会话的），否则整对不带——
// 只带 previous 没有 latest 没有意义，只带 latest 时 previous 为 null（「上一轮的改动」按单边 diff 显示）。
export function carryImportedTurnCheckpointsForTargetSession(input: {
	source: {
		latestTurnCheckpoint?: RuntimeTaskTurnCheckpoint | null;
		previousTurnCheckpoint?: RuntimeTaskTurnCheckpoint | null;
	};
	importedCommitsByTurn: ReadonlyMap<number, string> | undefined;
	targetSessionId: string;
}): {
	latestTurnCheckpoint: RuntimeTaskTurnCheckpoint;
	previousTurnCheckpoint: RuntimeTaskTurnCheckpoint | null;
} | null {
	const carry = (checkpoint: RuntimeTaskTurnCheckpoint | null | undefined) =>
		checkpoint && input.importedCommitsByTurn?.get(checkpoint.turn) === checkpoint.commit
			? { ...checkpoint, ref: buildTaskTurnCheckpointRefName(input.targetSessionId, checkpoint.turn) }
			: null;
	const latestTurnCheckpoint = carry(input.source.latestTurnCheckpoint);
	if (!latestTurnCheckpoint) return null;
	return { latestTurnCheckpoint, previousTurnCheckpoint: carry(input.source.previousTurnCheckpoint) };
}

/**
 * B 侧第二步（会话摘要写完之后）：把暂存的提交发布到本机会话的 checkpoint 命名空间，只发布原生对话迁过来了的会话；
 * 本机同名 ref 已指向别的提交的不覆盖（计入冲突；写摘要前已排除过，这里撞上只可能是并发写入）。全部发布、且没有冲突时
 * 删掉暂存 ref；失败或有冲突时保留暂存 ref（它们让摘要可能指向的提交不被回收）。
 */
export async function publishPeerTaskTurnCheckpointsFromClaimStaging(input: {
	repoPath: string;
	claimId: string;
	importedCommitsBySourceSessionId: PeerTaskImportedTurnCheckpointCommits;
	targetSessionIdBySourceSessionId: Readonly<Record<string, string>>;
	nativelyContinuedTargetSessionIds: ReadonlySet<string>;
}): Promise<{ publishedRefCount: number; alreadyPresentRefCount: number; conflictingRefCount: number }> {
	const totals = { publishedRefCount: 0, alreadyPresentRefCount: 0, conflictingRefCount: 0 };
	// 按本机会话逐个发布：每个会话一次读现状、一个事务建 ref。
	for (const [sourceSessionId, commitsByTurn] of input.importedCommitsBySourceSessionId) {
		const targetSessionId = input.targetSessionIdBySourceSessionId[sourceSessionId];
		if (!targetSessionId || !input.nativelyContinuedTargetSessionIds.has(targetSessionId)) continue;
		const result = await createGitRefsThatDoNotExistYet({
			repoPath: input.repoPath,
			refs: [...commitsByTurn].map(([turn, commit]) => ({
				refName: buildTaskTurnCheckpointRefName(targetSessionId, turn),
				commit,
			})),
			commonRefPrefix: buildTaskTurnCheckpointRefPrefix(targetSessionId),
		});
		totals.publishedRefCount += result.createdRefNames.length;
		totals.alreadyPresentRefCount += result.alreadyPresentRefNames.length;
		totals.conflictingRefCount += result.conflictingRefNames.length;
	}
	if (totals.conflictingRefCount === 0)
		await deletePeerTaskClaimTurnCheckpointStagingRefs(input.repoPath, input.claimId);
	return totals;
}

export async function deletePeerTaskClaimTurnCheckpointStagingRefs(repoPath: string, claimId: string): Promise<void> {
	await deleteGitRefsUnderKanbanPrefixBestEffort(repoPath, peerTaskClaimTurnCheckpointStagingRefPrefix(claimId));
}

// findings 导入时判断轮次锚的 turnCheckpointCommit 还能不能沿用：本机这个会话的 checkpoint 里有这个提交。
export async function readTurnCheckpointCommitsOfTargetSessions(
	repoPath: string,
	targetSessionIds: Iterable<string>,
): Promise<Map<string, Set<string>>> {
	const commitsBySession = new Map<string, Set<string>>();
	for (const sessionId of new Set(targetSessionIds)) {
		const entries = await listTaskTurnCheckpointRefs({ cwd: repoPath, taskId: sessionId }).catch(() => []);
		commitsBySession.set(sessionId, new Set(entries.map((entry) => entry.commit)));
	}
	return commitsBySession;
}
