import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import pLimit from "p-limit";
import { z } from "zod";
import type {
	RuntimeTaskCommitIntegrationTrackingStatus,
	RuntimeTaskRetainedCommittedLineChangeHistory,
	RuntimeTaskRetainedCommittedLineChangeSummary,
	RuntimeTaskWorkspaceGitStatus,
	RuntimeTaskWorkspaceGitStatusBaseRefComparisonTargetKind,
	RuntimeTaskWorktreeMode,
} from "../core/api-contract";
import { runtimeTaskRetainedCommittedLineChangeHistorySchema } from "../core/api-contract";
import { PUBLIC_REF_PREFIX } from "../cross-device-sync/public-first";
import { lockedFileSystem } from "../fs/locked-file-system";
import { assertWorkspaceBackgroundStateWritesAreAllowed } from "../state/duplicate-project-consolidation-status";
import { createParsedPersistedJsonFileReadCache } from "../state/parsed-persisted-json-file-read-cache";
import {
	describeUnreadablePersistedJsonFailure,
	preserveUnreadablePersistedJsonFileBeforeFailOpenFallback,
} from "../state/unreadable-persisted-json-file-preservation";
import { getWorkspaceDirectoryPath, getWorkspacesRootPath } from "../state/workspace-state";
import {
	checkGitCommitAncestry,
	readBaseRefTipCommit,
	resolveEffectiveTaskBaseRef,
} from "./effective-task-base-ref-resolution";
import { computeStablePatchId, readGitHeadInfo, runGit } from "./git-utils";
import {
	evaluateSharedTaskCommitLandingCriterionAgainstLocalBaseCommits,
	matchTaskCommitsOneToOneIntoBaseRefCommits,
	type TaskCommitIntegrationIntoBaseRefMatchKind,
} from "./shared-task-commit-landing-criterion-against-local-base";
import {
	getRegisteredSharedTaskCommitLandingCriterionSatisfiedObservationSink,
	type LastKnownTaskHeadObservationSourceForSharedLandingCriterion,
	reportSharedTaskCommitLandingCriterionSatisfiedObservation,
} from "./shared-task-commit-landing-criterion-satisfied-observation-port";
import {
	cachedTaskCommitLineChangeStatisticsSchema,
	createUnavailableTaskRetainedCommittedLineChangeHistory,
	refreshTaskRetainedCommittedLineChangeStatistics,
} from "./task-retained-committed-line-change-statistics";
import { recoverTaskCreatedCommitShasFromHeadReflog } from "./task-worktree-head-reflog-commit-ownership-evidence";

const TASK_COMMIT_INTEGRATION_PROVENANCE_FILENAME = "task-commit-integration-provenance.json";
const TASK_COMMIT_INTEGRATION_PROVENANCE_SCHEMA_VERSION = 1;
const TASK_COMMIT_INTEGRATION_GIT_CONCURRENCY_LIMIT = 4;
const TASK_COMMIT_IDENTITY_CACHE_MAX_ENTRIES = 10_000;
const BASE_REF_COMMIT_IDENTITY_RANGE_CACHE_MAX_ENTRIES = 128;

const taskCommitIntegrationGitConcurrencyLimiter = pLimit(TASK_COMMIT_INTEGRATION_GIT_CONCURRENCY_LIMIT);

// 只记录「这一代 live 捕获已经求过落地判据」的任务。激活补发据此跳过重复 Git。
// 登记必须晚于持久写成功和求值函数返回。写盘或求值抛错时旧快照仍须补发，不能把准备动作当成完成。
// observedAt 是墙钟，不能当本代身份：与激活同一毫秒的历史快照，以及时钟回退后更大的 observedAt，仍须补发。
// 这张表只服务启动补发那一次扫描。补发完成、失败或停用收尾后释放并停止新增，避免长寿命进程按累计任务数保留。
// 释放只作用于仍是当前代的登记。上一代在途收尾不得清空新代。
let taskCommitLandingCriterionLiveCaptureActivationGeneration = 0;
let taskCommitLandingCriterionLiveCaptureActivationGenerationAcceptsEvaluations = false;
const taskCommitLandingCriterionEvaluatedGenerationByTaskKey = new Map<string, number>();

export function beginTaskCommitLandingCriterionLiveCaptureActivationGeneration(): number {
	taskCommitLandingCriterionLiveCaptureActivationGeneration += 1;
	taskCommitLandingCriterionLiveCaptureActivationGenerationAcceptsEvaluations = true;
	taskCommitLandingCriterionEvaluatedGenerationByTaskKey.clear();
	return taskCommitLandingCriterionLiveCaptureActivationGeneration;
}

export function releaseTaskCommitLandingCriterionLiveCaptureActivationGeneration(generation: number): void {
	if (generation !== taskCommitLandingCriterionLiveCaptureActivationGeneration) return;
	taskCommitLandingCriterionLiveCaptureActivationGenerationAcceptsEvaluations = false;
	taskCommitLandingCriterionEvaluatedGenerationByTaskKey.clear();
}

function recordTaskCommitLandingCriterionEvaluationForLiveCaptureActivation(input: {
	workspaceId: string;
	taskId: string;
	liveCaptureActivationGenerationAtEvaluationStart: number;
}): void {
	const generation = input.liveCaptureActivationGenerationAtEvaluationStart;
	if (generation === 0 || generation !== taskCommitLandingCriterionLiveCaptureActivationGeneration) return;
	if (!taskCommitLandingCriterionLiveCaptureActivationGenerationAcceptsEvaluations) return;
	if (getRegisteredSharedTaskCommitLandingCriterionSatisfiedObservationSink() === null) return;
	taskCommitLandingCriterionEvaluatedGenerationByTaskKey.set(`${input.workspaceId}\0${input.taskId}`, generation);
}

function taskCommitLandingCriterionWasEvaluatedByCurrentLiveCaptureActivation(
	workspaceId: string,
	taskId: string,
): boolean {
	return (
		taskCommitLandingCriterionEvaluatedGenerationByTaskKey.get(`${workspaceId}\0${taskId}`) ===
		taskCommitLandingCriterionLiveCaptureActivationGeneration
	);
}

const observedTaskCommitSchema = z.object({
	commitSha: z.string(),
	stablePatchId: z.string().nullable(),
});
export type ObservedTaskCommit = z.infer<typeof observedTaskCommitSchema>;

const taskCommitProvenanceIncarnationSchema = z.object({
	incarnationId: z.string(),
	initialBaseCommit: z.string(),
	// 复制来源时，initialBaseCommit 是继承提交的排除锚点，未必属于 base 历史；探测下界单独保存。
	baseRefCommitHistoryProbeFloorCommit: z.string().optional(),
	captureSource: z.enum(["worktree_creation", "live_pre_handback_backfill"]),
	startedAt: z.number(),
	observedTaskCommits: z.array(observedTaskCommitSchema),
	taskCommitShasRecoveredFromHeadReflog: z.array(z.string()).optional(),
	taskHeadCommitWithVerifiedBaseOverlapOwnership: z.string().optional(),
});
type TaskCommitProvenanceIncarnation = z.infer<typeof taskCommitProvenanceIncarnationSchema>;

const persistedTaskWorkspaceGitSnapshotSchema = z.object({
	path: z.string(),
	headCommit: z.string(),
	taskCommitProvenanceIncarnationId: z.string().optional(),
	headReflogChangeToken: z.string().optional(),
	baseRefTipCommit: z.string(),
	commitsAheadOfBaseRef: z.number().int().nonnegative(),
	commitsBehindBaseRef: z.number().int().nonnegative(),
	taskCommitsIntegratedIntoBaseRef: z.number().int().nonnegative(),
	isDetached: z.boolean(),
	// dd2db 1a 落地数据保全（§R3 Y-PHASE-3）：每次探测都记下「从最后已知 HEAD 可达的非 merge 自有提交」，
	// 共享落地判据（exact SHA → patch-id 一对一进 base）在 1c 求值。可达集合必须在探测时采集，worktree 删掉后
	// 就再也算不出来。旧文件没有这个字段（optional）。
	// 「自有」= 最新一世观测到的 task 提交（旧世提交经 base 被新一世吸收时不属于新一世）；「可达」= 从 HEAD 可达、
	// 且不可从最新一世的创建锚点到达。1c 之前的代码误取了 `baseRef..HEAD`，提交一旦以 merge 方式进了 base，
	// 下一次探测就把它清空——persisted 分支会按需重算纠正。
	taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead: z.array(observedTaskCommitSchema).optional(),
	observedAt: z.number(),
});
type PersistedTaskWorkspaceGitSnapshot = z.infer<typeof persistedTaskWorkspaceGitSnapshotSchema>;

const taskCommitIntegrationProvenanceEntrySchema = z.object({
	// 创建时间来自卡片本身，不能用浏览器和运行时的时钟先后推定新记录的归属。
	taskCreatedAt: z.number().optional(),
	taskId: z.string(),
	baseRef: z.string(),
	declaredBaseRef: z.string().optional(),
	incarnations: z.array(taskCommitProvenanceIncarnationSchema),
	lastWorkspaceGitSnapshot: persistedTaskWorkspaceGitSnapshotSchema.nullable(),
	retainedCommittedLineChangeHistory: runtimeTaskRetainedCommittedLineChangeHistorySchema.optional(),
	committedLineChangeStatisticsByCommitSha: z
		.record(z.string(), cachedTaskCommitLineChangeStatisticsSchema)
		.optional(),
});
type TaskCommitIntegrationProvenanceEntry = z.infer<typeof taskCommitIntegrationProvenanceEntrySchema>;

const taskCommitIntegrationProvenanceFileSchema = z.object({
	schemaVersion: z.literal(TASK_COMMIT_INTEGRATION_PROVENANCE_SCHEMA_VERSION),
	tasks: z.record(z.string(), taskCommitIntegrationProvenanceEntrySchema),
});
type TaskCommitIntegrationProvenanceFile = z.infer<typeof taskCommitIntegrationProvenanceFileSchema>;

function resolvePersistedRetainedCommittedLineChangeHistory(
	previousHistory: RuntimeTaskRetainedCommittedLineChangeHistory | undefined,
	refreshedHistory: RuntimeTaskRetainedCommittedLineChangeHistory,
): RuntimeTaskRetainedCommittedLineChangeHistory {
	// 临时统计失败只影响当前摘要，保留最后完整明细供只读请求展示，并由摘要版本差异标明它不是当前结果。
	return previousHistory?.summary.status === "complete" &&
		refreshedHistory.summary.unavailableReason?.startsWith("commit_statistics_")
		? previousHistory
		: refreshedHistory;
}

export interface TaskCommitIdentity {
	commitSha: string;
	stablePatchId: string | null;
}

export interface CountTaskCommitsIntegratedIntoBaseRefResult {
	integratedTaskCommitCount: number;
	exactHashMatchedTaskCommitShas: string[];
	patchIdMatchedTaskCommitShas: string[];
}

/**
 * 对两个已解析的 commit identity 集合做一对一关联（与 dd2db 共享落地判据同一个匹配器，见
 * shared-task-commit-landing-criterion-against-local-base.ts）：先消费 exact SHA，再消费 stable patch-id；
 * base 侧每个 commit 最多消费一次，防止重复 patch 被虚高计数。merge / 空提交没有 patch-id，天然只走 exact。
 */
export function countTaskCommitsIntegratedIntoBaseRef(input: {
	observedTaskCommits: readonly TaskCommitIdentity[];
	baseRefCommits: readonly TaskCommitIdentity[];
}): CountTaskCommitsIntegratedIntoBaseRefResult {
	const { taskCommitsIntegratedIntoBaseRef } = matchTaskCommitsOneToOneIntoBaseRefCommits({
		taskCommits: input.observedTaskCommits,
		baseRefCommits: input.baseRefCommits,
	});
	const shasMatchedBy = (matchKind: TaskCommitIntegrationIntoBaseRefMatchKind): string[] =>
		taskCommitsIntegratedIntoBaseRef
			.filter((match) => match.taskCommitIntegrationIntoBaseRefMatchKind === matchKind)
			.map((match) => match.taskCommitSha);
	return {
		integratedTaskCommitCount: taskCommitsIntegratedIntoBaseRef.length,
		exactHashMatchedTaskCommitShas: shasMatchedBy("exact_commit_sha"),
		patchIdMatchedTaskCommitShas: shasMatchedBy("stable_patch_id_equivalent"),
	};
}

function createEmptyProvenanceFile(): TaskCommitIntegrationProvenanceFile {
	return {
		schemaVersion: TASK_COMMIT_INTEGRATION_PROVENANCE_SCHEMA_VERSION,
		tasks: {},
	};
}

function getTaskCommitIntegrationProvenancePath(workspaceId: string): string {
	const workspaceDirectory = resolve(getWorkspaceDirectoryPath(workspaceId));
	const workspacesRoot = resolve(getWorkspacesRootPath());
	if (dirname(workspaceDirectory) !== workspacesRoot) {
		throw new Error(
			`Refusing task commit integration provenance access outside workspaces root for workspaceId: ${workspaceId}`,
		);
	}
	return join(workspaceDirectory, TASK_COMMIT_INTEGRATION_PROVENANCE_FILENAME);
}

async function readProvenanceFile(
	workspaceId: string,
	requireCompleteRead = false,
): Promise<TaskCommitIntegrationProvenanceFile> {
	let raw: string;
	try {
		raw = await readFile(getTaskCommitIntegrationProvenancePath(workspaceId), "utf8");
	} catch (error) {
		if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT") {
			return createEmptyProvenanceFile();
		}
		throw error;
	}
	try {
		const parsed = taskCommitIntegrationProvenanceFileSchema.safeParse(JSON.parse(raw) as unknown);
		if (!parsed.success) throw parsed.error;
		return parsed.data;
	} catch (error) {
		if (requireCompleteRead) throw error;
		// provenance 损坏时保守降级 unknown；绝不能把不可证明的历史解释成 0。下一次写入会覆盖原文件：先另存原文。
		await preserveUnreadablePersistedJsonFileBeforeFailOpenFallback({
			filePath: getTaskCommitIntegrationProvenancePath(workspaceId),
			storeLabel: "task-commit-integration-provenance",
			reason: describeUnreadablePersistedJsonFailure(error),
		});
		return createEmptyProvenanceFile();
	}
}

const provenanceWriteQueueByWorkspaceId = new Map<string, Promise<unknown>>();

function enqueueProvenanceMutation<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
	const previous = provenanceWriteQueueByWorkspaceId.get(workspaceId) ?? Promise.resolve();
	const next = previous.then(operation, operation);
	provenanceWriteQueueByWorkspaceId.set(
		workspaceId,
		next.catch(() => undefined),
	);
	return next;
}

async function mutateProvenanceFile<T>(
	workspaceId: string,
	mutator: (file: TaskCommitIntegrationProvenanceFile) => T,
): Promise<T> {
	return await enqueueProvenanceMutation(workspaceId, async () => {
		const provenancePath = getTaskCommitIntegrationProvenancePath(workspaceId);
		return await lockedFileSystem.withLock({ path: provenancePath }, async () => {
			await assertWorkspaceBackgroundStateWritesAreAllowed(workspaceId);
			const file = await readProvenanceFile(workspaceId);
			const result = mutator(file);
			await lockedFileSystem.writeJsonFileAtomic(provenancePath, file, { lock: null });
			return result;
		});
	});
}

export async function recordTaskWorktreeCreationCommitProvenance(input: {
	taskCreatedAt?: number;
	workspaceId: string;
	taskId: string;
	baseRef: string;
	declaredBaseRef?: string;
	initialBaseCommit: string;
	baseRefCommitHistoryProbeFloorCommit?: string;
	recordedAt?: number;
}): Promise<void> {
	const recordedAt = input.recordedAt ?? Date.now();
	const effectiveDeclaredBaseRef = input.declaredBaseRef ?? input.baseRef;
	await mutateProvenanceFile(input.workspaceId, (file) => {
		const existing = file.tasks[input.taskId];
		// 升格写入 entry.baseRef = defaultBranch 后，重建 worktree 仍会从卡片声明的 declaredBaseRef 传入；
		// 只要现有条目的 baseRef 或 declaredBaseRef 与本次基准/声明基准一致，就延续旧世代而不是清空历史。
		const preservesExistingHistory =
			existing !== undefined &&
			(existing.baseRef === input.baseRef ||
				existing.baseRef === effectiveDeclaredBaseRef ||
				(existing.declaredBaseRef !== undefined && existing.declaredBaseRef === effectiveDeclaredBaseRef));
		const nextEntryBaseRef =
			// 重建工作树不改变旧快照的证据来源。等下一次探测完成共同祖先与集成数迁移。
			preservesExistingHistory &&
			(existing.baseRef !== effectiveDeclaredBaseRef || input.baseRef.startsWith(PUBLIC_REF_PREFIX))
				? existing.baseRef
				: input.baseRef;
		const previousIncarnation = existing?.incarnations.at(-1);
		if (
			preservesExistingHistory &&
			previousIncarnation?.initialBaseCommit === input.initialBaseCommit &&
			previousIncarnation.baseRefCommitHistoryProbeFloorCommit === input.baseRefCommitHistoryProbeFloorCommit &&
			previousIncarnation.observedTaskCommits.length === 0 &&
			existing.baseRef === nextEntryBaseRef
		) {
			if (input.declaredBaseRef !== undefined && existing.declaredBaseRef !== input.declaredBaseRef) {
				existing.declaredBaseRef = input.declaredBaseRef;
			}
			return;
		}
		const incarnation: TaskCommitProvenanceIncarnation = {
			incarnationId: `${input.initialBaseCommit}:${recordedAt}`,
			initialBaseCommit: input.initialBaseCommit,
			baseRefCommitHistoryProbeFloorCommit: input.baseRefCommitHistoryProbeFloorCommit,
			captureSource: "worktree_creation",
			startedAt: recordedAt,
			observedTaskCommits: [],
		};
		file.tasks[input.taskId] = {
			taskId: input.taskId,
			taskCreatedAt: preservesExistingHistory ? existing.taskCreatedAt : input.taskCreatedAt,
			baseRef: nextEntryBaseRef,
			...(input.declaredBaseRef !== undefined
				? { declaredBaseRef: input.declaredBaseRef }
				: existing?.declaredBaseRef !== undefined && preservesExistingHistory
					? { declaredBaseRef: existing.declaredBaseRef }
					: {}),
			incarnations: preservesExistingHistory ? [...existing.incarnations, incarnation] : [incarnation],
			lastWorkspaceGitSnapshot: preservesExistingHistory ? existing.lastWorkspaceGitSnapshot : null,
			retainedCommittedLineChangeHistory: preservesExistingHistory
				? existing.retainedCommittedLineChangeHistory
				: undefined,
			committedLineChangeStatisticsByCommitSha: preservesExistingHistory
				? existing.committedLineChangeStatisticsByCommitSha
				: undefined,
		};
	});
}

async function listCommitShas(cwd: string, revisionRange: string, firstParent = false): Promise<string[] | null> {
	const result = await runGit(cwd, [
		"rev-list",
		"--reverse",
		...(firstParent ? ["--first-parent"] : []),
		revisionRange,
	]);
	if (!result.ok) {
		return null;
	}
	return result.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

// 同一次 rev-list 里用 --parents 顺带判定 merge，不为「非 merge」多起一个 git 进程。
async function listCommitShasWithMergeCommitFlag(
	cwd: string,
	revisionRange: string,
	...commitsReachableFromExcludedCommits: string[]
): Promise<Array<{ commitSha: string; isMergeCommit: boolean }> | null> {
	const result = await runGit(cwd, [
		"rev-list",
		"--reverse",
		"--parents",
		...commitsReachableFromExcludedCommits.map((commitSha) => `^${commitSha}`),
		revisionRange,
	]);
	if (!result.ok) {
		return null;
	}
	return result.stdout
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.map((line) => {
			const [commitSha = "", ...parentShas] = line.split(/\s+/);
			return { commitSha, isMergeCommit: parentShas.length > 1 };
		});
}

const commitIdentityPromiseByRepositoryPathAndCommitSha = new Map<string, Promise<TaskCommitIdentity>>();

function rememberCommitIdentityPromise(cacheKey: string, identityPromise: Promise<TaskCommitIdentity>): void {
	commitIdentityPromiseByRepositoryPathAndCommitSha.set(cacheKey, identityPromise);
	while (commitIdentityPromiseByRepositoryPathAndCommitSha.size > TASK_COMMIT_IDENTITY_CACHE_MAX_ENTRIES) {
		const oldestCacheKey = commitIdentityPromiseByRepositoryPathAndCommitSha.keys().next().value;
		if (typeof oldestCacheKey !== "string") {
			break;
		}
		commitIdentityPromiseByRepositoryPathAndCommitSha.delete(oldestCacheKey);
	}
}

async function resolveCommitIdentity(cwd: string, commitSha: string): Promise<TaskCommitIdentity> {
	const cacheKey = `${resolve(cwd)}\0${commitSha}`;
	const cached = commitIdentityPromiseByRepositoryPathAndCommitSha.get(cacheKey);
	if (cached) {
		return await cached;
	}
	const pending = taskCommitIntegrationGitConcurrencyLimiter(async () => ({
		commitSha,
		stablePatchId: await computeStablePatchId(cwd, commitSha),
	}));
	rememberCommitIdentityPromise(cacheKey, pending);
	return await pending;
}

async function resolveCommitIdentities(cwd: string, commitShas: readonly string[]): Promise<TaskCommitIdentity[]> {
	return await Promise.all(commitShas.map(async (commitSha) => await resolveCommitIdentity(cwd, commitSha)));
}

function deduplicateObservedTaskCommits(
	incarnations: readonly TaskCommitProvenanceIncarnation[],
): ObservedTaskCommit[] {
	const commitsBySha = new Map<string, ObservedTaskCommit>();
	for (const incarnation of incarnations) {
		for (const commit of incarnation.observedTaskCommits) {
			commitsBySha.set(commit.commitSha, commit);
		}
	}
	return [...commitsBySha.values()];
}

function resolveRetainedTaskCommitShasForCommittedLineChangeStatistics(input: {
	observedTaskCommits: readonly ObservedTaskCommit[];
	taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead: readonly ObservedTaskCommit[];
	baseRefCommits: readonly TaskCommitIdentity[];
}): string[] {
	const reachableTaskCommitShaSet = new Set(
		input.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead.map((commit) => commit.commitSha),
	);
	// 仅为累计投影优先匹配仍可达的版本，避免旧 amend/rebase 版本抢占同一个等价落地提交。
	// 匹配器仍优先消费 exact SHA，保留已经独立落地的提交；原集成计数与 landing/deploy 判据不变。
	const integration = countTaskCommitsIntegratedIntoBaseRef({
		observedTaskCommits: [
			...input.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead,
			...input.observedTaskCommits.filter((commit) => !reachableTaskCommitShaSet.has(commit.commitSha)),
		],
		baseRefCommits: input.baseRefCommits,
	});
	const retainedTaskCommitShaSet = new Set([
		...reachableTaskCommitShaSet,
		...integration.exactHashMatchedTaskCommitShas,
		...integration.patchIdMatchedTaskCommitShas,
	]);
	return input.observedTaskCommits
		.filter((commit) => retainedTaskCommitShaSet.has(commit.commitSha))
		.map((commit) => commit.commitSha);
}

/**
 * 共享落地判据的 S：**最新一世**观测到的自有提交里，从 task HEAD 可达、不可从最新一世创建锚点到达、且非 merge 的那些。
 * 不取各世累积：旧世提交若经 base 被新一世吸收，HEAD 可达它、锚点又不可达它，会被误算进新一世的 S（新一世没有自有提交
 * 也被判「全部落地」）。跨世累积只用于集成计数 `countTaskCommitsIntegratedIntoBaseRef`。
 * 不能用 `baseRef..HEAD`：提交以 merge 方式进了 base 之后它就是空的，判据会把「已落地」看成「没产出提交」。
 * 已知可达集合（本次探测的 `baseRef..HEAD`）覆盖全部自有提交时不再起 git；否则补一次 `<锚点>..HEAD`。
 * 返回 null 表示 git 读不出（HEAD 或锚点对象不在了）。
 */
async function resolveTaskOwnedNonMergeCommitsReachableFromTaskHead(input: {
	gitCwd: string;
	taskHeadCommit: string;
	latestTaskCommitProvenanceIncarnationInitialBaseCommit: string;
	taskOwnedCommitsObservedInLatestIncarnation: readonly ObservedTaskCommit[];
	commitsAlreadyKnownReachableFromTaskHeadWithMergeCommitFlag: ReadonlyArray<{
		commitSha: string;
		isMergeCommit: boolean;
	}>;
}): Promise<ObservedTaskCommit[] | null> {
	let isMergeCommitByReachableCommitSha = new Map(
		input.commitsAlreadyKnownReachableFromTaskHeadWithMergeCommitFlag.map((commit) => [
			commit.commitSha,
			commit.isMergeCommit,
		]),
	);
	const someOwnedCommitOutsideKnownReachableSet = input.taskOwnedCommitsObservedInLatestIncarnation.some(
		(commit) => !isMergeCommitByReachableCommitSha.has(commit.commitSha),
	);
	if (someOwnedCommitOutsideKnownReachableSet) {
		const reachableSinceLatestIncarnationAnchor = await listCommitShasWithMergeCommitFlag(
			input.gitCwd,
			`${input.latestTaskCommitProvenanceIncarnationInitialBaseCommit}..${input.taskHeadCommit}`,
		);
		if (reachableSinceLatestIncarnationAnchor === null) {
			return null;
		}
		isMergeCommitByReachableCommitSha = new Map(
			reachableSinceLatestIncarnationAnchor.map((commit) => [commit.commitSha, commit.isMergeCommit]),
		);
	}
	return input.taskOwnedCommitsObservedInLatestIncarnation.filter(
		(commit) => isMergeCommitByReachableCommitSha.get(commit.commitSha) === false,
	);
}

// 判据满足才上报（经端口交给 runtime 的账本记录；未注册的进程不记账）。不满足的结局留给阶段 3 的门评估器按需求值。
function reportSharedTaskCommitLandingCriterionSatisfiedObservationWhenSatisfied(input: {
	workspaceId: string;
	taskId: string;
	taskCommitProvenanceIncarnationId: string;
	localBaseRef: string;
	localBaseRefTipCommitAtObservation: string;
	localBaseRefCommits: readonly TaskCommitIdentity[];
	lastKnownTaskHeadCommit: string;
	lastTaskWorktreeGitSnapshotObservedAt: number;
	lastKnownTaskHeadObservationSource: LastKnownTaskHeadObservationSourceForSharedLandingCriterion;
	taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead: readonly ObservedTaskCommit[];
}): void {
	const evaluation = evaluateSharedTaskCommitLandingCriterionAgainstLocalBaseCommits({
		taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead:
			input.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead,
		localBaseRefCommits: input.localBaseRefCommits,
	});
	if (
		evaluation.sharedTaskCommitLandingCriterionOutcome !==
		"all_task_owned_non_merge_commits_integrated_into_local_base"
	) {
		return;
	}
	reportSharedTaskCommitLandingCriterionSatisfiedObservation({
		workspaceId: input.workspaceId,
		taskId: input.taskId,
		taskCommitProvenanceIncarnationId: input.taskCommitProvenanceIncarnationId,
		localBaseRef: input.localBaseRef,
		localBaseRefTipCommitAtObservation: input.localBaseRefTipCommitAtObservation,
		lastKnownTaskHeadCommit: input.lastKnownTaskHeadCommit,
		lastTaskWorktreeGitSnapshotObservedAt: input.lastTaskWorktreeGitSnapshotObservedAt,
		lastKnownTaskHeadObservationSource: input.lastKnownTaskHeadObservationSource,
		taskOwnedNonMergeCommitsIntegratedIntoLocalBase: evaluation.taskCommitsIntegratedIntoBaseRef,
	});
}

const baseRefCommitIdentityCache = new Map<string, Promise<TaskCommitIdentity[] | null>>();

async function loadBaseRefCommitIdentities(input: {
	repoPath: string;
	baseRef: string;
	baseRefTipCommit: string;
	provenanceFloorCommit: string;
}): Promise<TaskCommitIdentity[] | null> {
	const cacheKey = [input.repoPath, input.baseRef, input.baseRefTipCommit, input.provenanceFloorCommit].join("\0");
	const cached = baseRefCommitIdentityCache.get(cacheKey);
	if (cached) {
		return await cached;
	}
	const pending = (async () => {
		const floorIsBaseTipAncestor = await runGit(input.repoPath, [
			"merge-base",
			"--is-ancestor",
			input.provenanceFloorCommit,
			input.baseRefTipCommit,
		]);
		if (!floorIsBaseTipAncestor.ok) {
			return null;
		}
		const commitShas = await listCommitShas(
			input.repoPath,
			`${input.provenanceFloorCommit}..${input.baseRefTipCommit}`,
		);
		return commitShas === null ? null : await resolveCommitIdentities(input.repoPath, commitShas);
	})();
	baseRefCommitIdentityCache.set(cacheKey, pending);
	while (baseRefCommitIdentityCache.size > BASE_REF_COMMIT_IDENTITY_RANGE_CACHE_MAX_ENTRIES) {
		const oldestCacheKey = baseRefCommitIdentityCache.keys().next().value;
		if (typeof oldestCacheKey !== "string") {
			break;
		}
		baseRefCommitIdentityCache.delete(oldestCacheKey);
	}
	return await pending;
}

interface WorkspaceGitStatusBaseRefComparisonMetadata {
	declaredBaseRef?: string;
	baseRefComparisonTargetKind?: RuntimeTaskWorkspaceGitStatusBaseRefComparisonTargetKind;
	isEffectiveBaseRefRepositoryDefaultBranch?: boolean;
}

function buildBaseRefComparisonMetadataFields(
	metadata?: WorkspaceGitStatusBaseRefComparisonMetadata,
): WorkspaceGitStatusBaseRefComparisonMetadata {
	if (!metadata) {
		return {};
	}
	return {
		...(metadata.declaredBaseRef !== undefined ? { declaredBaseRef: metadata.declaredBaseRef } : {}),
		...(metadata.baseRefComparisonTargetKind !== undefined
			? { baseRefComparisonTargetKind: metadata.baseRefComparisonTargetKind }
			: {}),
		...(metadata.isEffectiveBaseRefRepositoryDefaultBranch !== undefined
			? { isEffectiveBaseRefRepositoryDefaultBranch: metadata.isEffectiveBaseRefRepositoryDefaultBranch }
			: {}),
	};
}

function createUnavailableWorkspaceGitStatus(
	baseRef: string,
	trackingStatus: RuntimeTaskCommitIntegrationTrackingStatus,
	knownDivergence?: {
		commitsAheadOfBaseRef: number;
		commitsBehindBaseRef: number;
	},
	comparisonMetadata?: WorkspaceGitStatusBaseRefComparisonMetadata,
): RuntimeTaskWorkspaceGitStatus {
	return {
		baseRef,
		...buildBaseRefComparisonMetadataFields(comparisonMetadata),
		commitsAheadOfBaseRef: knownDivergence?.commitsAheadOfBaseRef ?? null,
		commitsBehindBaseRef: knownDivergence?.commitsBehindBaseRef ?? null,
		taskCommitsIntegratedIntoBaseRef: null,
		taskCommitIntegrationTrackingStatus: trackingStatus,
		observationSource: knownDivergence ? "live_worktree" : "unavailable",
		observedAt: knownDivergence ? Date.now() : null,
	};
}

const provenanceFallbackAnchorFileReadCache =
	createParsedPersistedJsonFileReadCache<TaskCommitIntegrationProvenanceFile>();

/**
 * 读取已删 declaredBaseRef 回落到默认分支时需要核验的全部已知基准锚点（创建锚点 + 若快照仍属该旧基准则含其最后已知 tip）。
 * 通过 mtime/size 缓存读取 provenance 文件，避免 3 秒轮询热路径上逐任务重复 JSON/Zod 全表解析。
 */
export async function readTaskCommitIntegrationProvenanceFallbackAnchorCommits(
	workspaceId: string,
	taskId: string,
	declaredBaseRef: string,
): Promise<string[]> {
	let file: TaskCommitIntegrationProvenanceFile;
	try {
		const provenancePath = getTaskCommitIntegrationProvenancePath(workspaceId);
		file = await provenanceFallbackAnchorFileReadCache.read(provenancePath, () => readProvenanceFile(workspaceId));
	} catch {
		return [];
	}
	const entry = file.tasks[taskId];
	if (!entry) {
		return [];
	}
	const firstIncarnation = entry.incarnations[0];
	const floorCommit = firstIncarnation?.baseRefCommitHistoryProbeFloorCommit ?? firstIncarnation?.initialBaseCommit;
	const anchors: string[] = [];
	if (floorCommit) {
		anchors.push(floorCommit);
	}
	// 若最后快照记录的正是已删旧 baseRef 的 tip，则该 tip 也必须位于默认分支内，防止未合入推进后的旧分支被删后误回落。
	if (
		entry.baseRef === declaredBaseRef &&
		entry.lastWorkspaceGitSnapshot?.baseRefTipCommit &&
		!anchors.includes(entry.lastWorkspaceGitSnapshot.baseRefTipCommit)
	) {
		anchors.push(entry.lastWorkspaceGitSnapshot.baseRefTipCommit);
	}
	return anchors;
}

function hasUnverifiedObservedCommitsOverlappingBaseRef(
	incarnations: readonly TaskCommitProvenanceIncarnation[],
	baseRefCommits: readonly TaskCommitIdentity[],
	extraCommitsToCheck?: {
		commits: readonly ObservedTaskCommit[] | undefined;
		verifiedCommitShas: ReadonlySet<string>;
		captureSource: TaskCommitProvenanceIncarnation["captureSource"];
	},
): boolean {
	const baseShaSet = new Set(baseRefCommits.map((commit) => commit.commitSha));
	const basePatchIdSet = new Set(
		baseRefCommits.map((commit) => commit.stablePatchId).filter((patchId): patchId is string => patchId !== null),
	);
	const overlapsBase = (commit: ObservedTaskCommit): boolean =>
		baseShaSet.has(commit.commitSha) || (commit.stablePatchId !== null && basePatchIdSet.has(commit.stablePatchId));

	for (const incarnation of incarnations) {
		const verifiedShas = new Set(incarnation.taskCommitShasRecoveredFromHeadReflog ?? []);
		for (const commit of incarnation.observedTaskCommits) {
			if (!overlapsBase(commit)) continue;
			if (incarnation.captureSource !== "worktree_creation" || !verifiedShas.has(commit.commitSha)) {
				return true;
			}
		}
	}
	if (extraCommitsToCheck?.commits) {
		for (const commit of extraCommitsToCheck.commits) {
			if (!overlapsBase(commit)) continue;
			if (
				extraCommitsToCheck.captureSource !== "worktree_creation" ||
				!extraCommitsToCheck.verifiedCommitShas.has(commit.commitSha)
			) {
				return true;
			}
		}
	}
	return false;
}

function snapshotFactsEqual(
	left: PersistedTaskWorkspaceGitSnapshot | null,
	right: Omit<PersistedTaskWorkspaceGitSnapshot, "observedAt">,
): boolean {
	return (
		left !== null &&
		left.path === right.path &&
		left.headCommit === right.headCommit &&
		left.taskCommitProvenanceIncarnationId === right.taskCommitProvenanceIncarnationId &&
		left.headReflogChangeToken === right.headReflogChangeToken &&
		left.baseRefTipCommit === right.baseRefTipCommit &&
		left.commitsAheadOfBaseRef === right.commitsAheadOfBaseRef &&
		left.commitsBehindBaseRef === right.commitsBehindBaseRef &&
		left.taskCommitsIntegratedIntoBaseRef === right.taskCommitsIntegratedIntoBaseRef &&
		left.isDetached === right.isDetached &&
		describeObservedTaskCommitsForEquality(left.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead) ===
			describeObservedTaskCommitsForEquality(right.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead)
	);
}

function describeObservedTaskCommitsForEquality(commits: readonly ObservedTaskCommit[] | undefined): string {
	return (commits ?? []).map((commit) => `${commit.commitSha}:${commit.stablePatchId ?? ""}`).join(",");
}

export interface RefreshTaskCommitIntegrationProvenanceInput {
	workspaceId: string;
	taskId: string;
	repoPath: string;
	worktreePath: string;
	baseRef: string;
	declaredBaseRef?: string;
	baseRefComparisonTargetKind?: RuntimeTaskWorkspaceGitStatusBaseRefComparisonTargetKind;
	isEffectiveBaseRefRepositoryDefaultBranch?: boolean;
	worktreeMode?: RuntimeTaskWorktreeMode;
	worktreeExists: boolean;
	headCommit: string | null;
	headReflogChangeToken?: string;
	baseRefTipCommit: string | null;
	commitsAheadOfBaseRef: number | null;
	commitsBehindBaseRef: number | null;
	isDetached: boolean;
	observedAt?: number;
	// 探针复用本次已读/已写的统计，避免为卡片摘要再读一遍整个 provenance 文件。
	onTaskRetainedCommittedLineChangeSummary?: (summary: RuntimeTaskRetainedCommittedLineChangeSummary) => void;
	// 列表缓存只能把本次结果复用到这个版本。它是计算所依据的条目，或写入锁内实际写出的条目；不是返回之后的再次读盘。
	onEstablishedTaskCommitIntegrationProvenanceVersion?: (version: string | null) => void;
}

/**
 * 合并 live Git 事实、持久 task commit provenance 与最后快照，返回 UI/CLI 共用的状态投影。
 * 新 task 从 worktree 创建锚点获得完整覆盖；legacy task 只有仍在 handback 前且 ahead>0 时才允许证据回填。
 */
export async function refreshTaskCommitIntegrationProvenance(
	input: RefreshTaskCommitIntegrationProvenanceInput,
): Promise<RuntimeTaskWorkspaceGitStatus> {
	const liveObservationTimestamp = input.observedAt ?? Date.now();
	const liveCaptureActivationGenerationAtEvaluationStart = taskCommitLandingCriterionLiveCaptureActivationGeneration;
	let establishedTaskCommitIntegrationProvenanceVersion = false;
	const establishTaskCommitIntegrationProvenanceVersion = (
		entryForVersion: TaskCommitIntegrationProvenanceEntry | null | undefined,
	) => {
		establishedTaskCommitIntegrationProvenanceVersion = true;
		input.onEstablishedTaskCommitIntegrationProvenanceVersion?.(
			taskCommitIntegrationProvenanceEntryVersion(entryForVersion),
		);
	};
	const establishTaskCommitIntegrationProvenanceVersionIfUnset = (
		entryForVersion: TaskCommitIntegrationProvenanceEntry | null | undefined,
	) => {
		if (!establishedTaskCommitIntegrationProvenanceVersion) {
			establishTaskCommitIntegrationProvenanceVersion(entryForVersion);
		}
	};
	const comparisonMetadata: WorkspaceGitStatusBaseRefComparisonMetadata = {
		declaredBaseRef: input.declaredBaseRef,
		baseRefComparisonTargetKind: input.baseRefComparisonTargetKind,
		isEffectiveBaseRefRepositoryDefaultBranch: input.isEffectiveBaseRefRepositoryDefaultBranch,
	};
	if (input.worktreeMode === "inplace") {
		return {
			baseRef: input.baseRef,
			...buildBaseRefComparisonMetadataFields(comparisonMetadata),
			commitsAheadOfBaseRef: input.commitsAheadOfBaseRef,
			commitsBehindBaseRef: input.commitsBehindBaseRef,
			taskCommitsIntegratedIntoBaseRef: null,
			taskCommitIntegrationTrackingStatus: "inplace_task_commit_ownership_unavailable",
			observationSource:
				input.commitsAheadOfBaseRef === null || input.commitsBehindBaseRef === null
					? "unavailable"
					: "live_worktree",
			observedAt:
				input.commitsAheadOfBaseRef === null || input.commitsBehindBaseRef === null
					? null
					: liveObservationTimestamp,
		};
	}

	const file = await readProvenanceFile(input.workspaceId);
	let entry: TaskCommitIntegrationProvenanceEntry | null = file.tasks[input.taskId] ?? null;
	const persistedEntryBaseRefBeforeRefresh = entry?.baseRef ?? null;
	let isMigratingProvenanceBaseRef = false;
	let migratedBaseRefCommitHistoryProbeFloorCommit: string | undefined;
	if (input.baseRef.startsWith(PUBLIC_REF_PREFIX) && !input.baseRefTipCommit)
		return createUnavailableWorkspaceGitStatus(input.baseRef, "git_probe_unavailable", undefined, comparisonMetadata);
	if (entry !== null && entry.baseRef !== input.baseRef) {
		const firstIncarnation = entry.incarnations[0];
		const provenanceFloorCommit =
			firstIncarnation?.baseRefCommitHistoryProbeFloorCommit ?? firstIncarnation?.initialBaseCommit ?? null;
		if (input.baseRefTipCommit === null) {
			return createUnavailableWorkspaceGitStatus(
				input.baseRef,
				"git_probe_unavailable",
				undefined,
				comparisonMetadata,
			);
		}
		if (provenanceFloorCommit === null) {
			await removeTaskCommitIntegrationProvenance(input.workspaceId, input.taskId);
			entry = null;
			establishTaskCommitIntegrationProvenanceVersion(null);
		} else {
			const ancestry = await checkGitCommitAncestry(input.repoPath, provenanceFloorCommit, input.baseRefTipCommit);
			if (ancestry === "git_error") {
				// Git 瞬时故障或对象不可读时绝不删除既有 provenance。
				return createUnavailableWorkspaceGitStatus(
					input.baseRef,
					"git_probe_unavailable",
					undefined,
					comparisonMetadata,
				);
			}
			if (ancestry === "ancestor") {
				isMigratingProvenanceBaseRef = true;
			} else {
				// 手动切换 baseRef 到尚未包含旧前置分支锚点的同源分支（例如从尚未合入的 task/prereq 切到 main）：
				// 若与新 baseRef 存在公共祖先，保留旧 incarnations（含 initialBaseCommit，避免把前置分支提交错算给本任务），
				// 仅把 base 历史探测下界调整为公共祖先；只有在彻底无共同祖先（orphan 无关历史线）时才清理旧 provenance。
				const commonAncestorResult = await runGit(input.repoPath, [
					"merge-base",
					provenanceFloorCommit,
					input.baseRefTipCommit,
				]);
				if (commonAncestorResult.ok && commonAncestorResult.stdout) {
					isMigratingProvenanceBaseRef = true;
					migratedBaseRefCommitHistoryProbeFloorCommit = commonAncestorResult.stdout;
				} else if (commonAncestorResult.exitCode === 1 && !input.baseRef.startsWith(PUBLIC_REF_PREFIX)) {
					await removeTaskCommitIntegrationProvenance(input.workspaceId, input.taskId);
					entry = null;
					establishTaskCommitIntegrationProvenanceVersion(null);
				} else {
					return createUnavailableWorkspaceGitStatus(
						input.baseRef,
						"git_probe_unavailable",
						undefined,
						comparisonMetadata,
					);
				}
			}
		}
	}
	if (!input.worktreeExists) {
		if (entry?.lastWorkspaceGitSnapshot === null || entry === null) {
			establishTaskCommitIntegrationProvenanceVersionIfUnset(entry);
			return createUnavailableWorkspaceGitStatus(
				input.baseRef,
				"legacy_history_unavailable",
				undefined,
				comparisonMetadata,
			);
		}
		let snapshot = entry.lastWorkspaceGitSnapshot;
		let retainedCommittedLineChangeHistory = entry.retainedCommittedLineChangeHistory;
		const firstIncarnation = entry.incarnations[0];
		const provenanceFloorCommit =
			migratedBaseRefCommitHistoryProbeFloorCommit ??
			firstIncarnation?.baseRefCommitHistoryProbeFloorCommit ??
			firstIncarnation?.initialBaseCommit;
		if (input.baseRefTipCommit !== null && provenanceFloorCommit) {
			const baseRefCommits = await loadBaseRefCommitIdentities({
				repoPath: input.repoPath,
				baseRef: input.baseRef,
				baseRefTipCommit: input.baseRefTipCommit,
				provenanceFloorCommit,
			});
			if (baseRefCommits === null && isMigratingProvenanceBaseRef) {
				return createUnavailableWorkspaceGitStatus(
					input.baseRef,
					"git_probe_unavailable",
					undefined,
					comparisonMetadata,
				);
			}
			if (baseRefCommits !== null) {
				let migratedAheadCount = snapshot.commitsAheadOfBaseRef;
				let migratedBehindCount = snapshot.commitsBehindBaseRef;
				if (isMigratingProvenanceBaseRef) {
					const divergenceResult = await runGit(input.repoPath, [
						"rev-list",
						"--left-right",
						"--count",
						`${input.baseRefTipCommit}...${snapshot.headCommit}`,
					]);
					if (!divergenceResult.ok || !divergenceResult.stdout) {
						// 无法相对新基准重算分歧（例如 headCommit 已被 GC 或瞬时 Git 故障）时，
						// 绝不能把旧基准的 ahead/behind 静默写入新基准。
						return createUnavailableWorkspaceGitStatus(
							input.baseRef,
							"git_probe_unavailable",
							undefined,
							comparisonMetadata,
						);
					}
					const [behindText, aheadText] = divergenceResult.stdout.split(/\s+/);
					const parsedBehind = Number.parseInt(behindText ?? "", 10);
					const parsedAhead = Number.parseInt(aheadText ?? "", 10);
					if (!Number.isFinite(parsedBehind) || !Number.isFinite(parsedAhead)) {
						return createUnavailableWorkspaceGitStatus(
							input.baseRef,
							"git_probe_unavailable",
							undefined,
							comparisonMetadata,
						);
					}
					migratedBehindCount = parsedBehind;
					migratedAheadCount = parsedAhead;
				}
				const latestIncarnation = entry.incarnations.at(-1);
				if (
					isMigratingProvenanceBaseRef &&
					hasUnverifiedObservedCommitsOverlappingBaseRef(
						entry.incarnations,
						baseRefCommits,
						latestIncarnation
							? {
									commits: snapshot.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead,
									verifiedCommitShas: new Set(latestIncarnation.taskCommitShasRecoveredFromHeadReflog ?? []),
									captureSource: latestIncarnation.captureSource,
								}
							: undefined,
					)
				) {
					// worktree 已删除且旧记录中存在未经 reflog 核验、又与新 baseRef 重叠的提交（可能含他人 main 提交污染）：
					// 诚实降级为归属不完整，不虚增已集成计数也不误报共享落地，但准确返回相对新基准的分歧。
					establishTaskCommitIntegrationProvenanceVersionIfUnset(entry);
					return createUnavailableWorkspaceGitStatus(
						input.baseRef,
						"task_commit_ownership_history_incomplete",
						{
							commitsAheadOfBaseRef: migratedAheadCount,
							commitsBehindBaseRef: migratedBehindCount,
						},
						comparisonMetadata,
					);
				}
				const taskOwnedCommitsObservedAcrossIncarnations = deduplicateObservedTaskCommits(entry.incarnations);
				const integration = countTaskCommitsIntegratedIntoBaseRef({
					observedTaskCommits: taskOwnedCommitsObservedAcrossIncarnations,
					baseRefCommits,
				});
				const lastTaskWorktreeGitSnapshotObservedAtBeforeThisRefresh = snapshot.observedAt;
				let taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead =
					snapshot.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead;
				// 1c 之前的探测按 `baseRef..HEAD` 取值，merge 落地后被清成空；最新一世有自有提交却记成空的，用仓库里的对象重算一次
				// （只看最新一世：旧世提交经 base 被吸收进本世时不属于本世，不得因此触发重算）。
				if (
					taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead?.length === 0 &&
					latestIncarnation &&
					latestIncarnation.observedTaskCommits.length > 0
				) {
					taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead =
						(await resolveTaskOwnedNonMergeCommitsReachableFromTaskHead({
							gitCwd: input.repoPath,
							taskHeadCommit: snapshot.headCommit,
							latestTaskCommitProvenanceIncarnationInitialBaseCommit: latestIncarnation.initialBaseCommit,
							taskOwnedCommitsObservedInLatestIncarnation: latestIncarnation.observedTaskCommits,
							commitsAlreadyKnownReachableFromTaskHeadWithMergeCommitFlag: [],
						})) ?? taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead;
				}
				const retainedLineStatistics =
					taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead === undefined
						? {
								history: createUnavailableTaskRetainedCommittedLineChangeHistory(
									"task_commit_ownership_history_incomplete",
								),
								cachedStatisticsByCommitSha: entry.committedLineChangeStatisticsByCommitSha ?? {},
							}
						: await refreshTaskRetainedCommittedLineChangeStatistics({
								repoPath: input.repoPath,
								retainedCommitShas: resolveRetainedTaskCommitShasForCommittedLineChangeStatistics({
									observedTaskCommits: taskOwnedCommitsObservedAcrossIncarnations,
									taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead,
									baseRefCommits,
								}),
								cachedStatisticsByCommitSha: entry.committedLineChangeStatisticsByCommitSha ?? {},
							});
				retainedCommittedLineChangeHistory = retainedLineStatistics.history;
				const nextSnapshotFacts: Omit<PersistedTaskWorkspaceGitSnapshot, "observedAt"> = {
					...snapshot,
					baseRefTipCommit: input.baseRefTipCommit,
					commitsAheadOfBaseRef: migratedAheadCount,
					commitsBehindBaseRef: migratedBehindCount,
					taskCommitsIntegratedIntoBaseRef: isMigratingProvenanceBaseRef
						? integration.integratedTaskCommitCount
						: Math.max(snapshot.taskCommitsIntegratedIntoBaseRef, integration.integratedTaskCommitCount),
					taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead,
				};
				const observedAt =
					!isMigratingProvenanceBaseRef && snapshotFactsEqual(snapshot, nextSnapshotFacts)
						? snapshot.observedAt
						: (input.observedAt ?? Date.now());
				snapshot = { ...nextSnapshotFacts, observedAt };
				await mutateProvenanceFile(input.workspaceId, (nextFile) => {
					const nextEntry = nextFile.tasks[input.taskId];
					if (
						nextEntry &&
						(nextEntry.baseRef === persistedEntryBaseRefBeforeRefresh || nextEntry.baseRef === input.baseRef)
					) {
						const entryWasOnPreviousBaseRef = nextEntry.baseRef !== input.baseRef;
						nextEntry.retainedCommittedLineChangeHistory = resolvePersistedRetainedCommittedLineChangeHistory(
							nextEntry.retainedCommittedLineChangeHistory,
							retainedLineStatistics.history,
						);
						nextEntry.committedLineChangeStatisticsByCommitSha =
							retainedLineStatistics.cachedStatisticsByCommitSha;
						nextEntry.baseRef = input.baseRef;
						if (input.declaredBaseRef !== undefined) {
							nextEntry.declaredBaseRef = input.declaredBaseRef;
						}
						if (migratedBaseRefCommitHistoryProbeFloorCommit && nextEntry.incarnations[0]) {
							nextEntry.incarnations[0].baseRefCommitHistoryProbeFloorCommit =
								migratedBaseRefCommitHistoryProbeFloorCommit;
						}
						nextEntry.lastWorkspaceGitSnapshot = {
							...snapshot,
							taskCommitsIntegratedIntoBaseRef: entryWasOnPreviousBaseRef
								? snapshot.taskCommitsIntegratedIntoBaseRef
								: Math.max(
										snapshot.taskCommitsIntegratedIntoBaseRef,
										nextEntry.lastWorkspaceGitSnapshot?.taskCommitsIntegratedIntoBaseRef ?? 0,
									),
						};
						establishTaskCommitIntegrationProvenanceVersion(nextEntry);
					} else {
						establishTaskCommitIntegrationProvenanceVersion(entry);
					}
				});
				// 没有该字段的快照来自 1a 之前的探测，S 无从得知：不求值（激活补发扫描也不覆盖它们，留给 2b 回填）。
				if (taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead !== undefined && latestIncarnation) {
					reportSharedTaskCommitLandingCriterionSatisfiedObservationWhenSatisfied({
						workspaceId: input.workspaceId,
						taskId: input.taskId,
						taskCommitProvenanceIncarnationId: latestIncarnation.incarnationId,
						localBaseRef: input.baseRef,
						localBaseRefTipCommitAtObservation: input.baseRefTipCommit,
						localBaseRefCommits: baseRefCommits,
						lastKnownTaskHeadCommit: snapshot.headCommit,
						lastTaskWorktreeGitSnapshotObservedAt: lastTaskWorktreeGitSnapshotObservedAtBeforeThisRefresh,
						lastKnownTaskHeadObservationSource: "persisted_last_task_worktree_snapshot_after_worktree_removal",
						taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead,
					});
					recordTaskCommitLandingCriterionEvaluationForLiveCaptureActivation({
						workspaceId: input.workspaceId,
						taskId: input.taskId,
						liveCaptureActivationGenerationAtEvaluationStart,
					});
				}
			}
		} else if (isMigratingProvenanceBaseRef) {
			return createUnavailableWorkspaceGitStatus(
				input.baseRef,
				"git_probe_unavailable",
				undefined,
				comparisonMetadata,
			);
		}
		input.onTaskRetainedCommittedLineChangeSummary?.(
			(
				retainedCommittedLineChangeHistory ??
				createUnavailableTaskRetainedCommittedLineChangeHistory("task_commit_history_unavailable")
			).summary,
		);
		establishTaskCommitIntegrationProvenanceVersionIfUnset(entry);
		return {
			baseRef: input.baseRef,
			...buildBaseRefComparisonMetadataFields(comparisonMetadata),
			commitsAheadOfBaseRef: snapshot.commitsAheadOfBaseRef,
			commitsBehindBaseRef: snapshot.commitsBehindBaseRef,
			taskCommitsIntegratedIntoBaseRef: snapshot.taskCommitsIntegratedIntoBaseRef,
			taskCommitIntegrationTrackingStatus: "complete",
			observationSource: "persisted_final_snapshot",
			observedAt: snapshot.observedAt,
		};
	}

	if (
		input.headCommit === null ||
		input.baseRefTipCommit === null ||
		input.commitsAheadOfBaseRef === null ||
		input.commitsBehindBaseRef === null
	) {
		return createUnavailableWorkspaceGitStatus(input.baseRef, "git_probe_unavailable", undefined, comparisonMetadata);
	}

	if (entry === null) {
		if (input.commitsAheadOfBaseRef === 0) {
			establishTaskCommitIntegrationProvenanceVersionIfUnset(null);
			return createUnavailableWorkspaceGitStatus(
				input.baseRef,
				"legacy_history_unavailable",
				{
					commitsAheadOfBaseRef: input.commitsAheadOfBaseRef,
					commitsBehindBaseRef: input.commitsBehindBaseRef,
				},
				comparisonMetadata,
			);
		}
		const mergeBaseResult = await runGit(input.worktreePath, [
			"merge-base",
			input.headCommit,
			input.baseRefTipCommit,
		]);
		if (!mergeBaseResult.ok || !mergeBaseResult.stdout) {
			return createUnavailableWorkspaceGitStatus(
				input.baseRef,
				"git_probe_unavailable",
				undefined,
				comparisonMetadata,
			);
		}
		const observedCommitShas = await listCommitShas(
			input.worktreePath,
			`${input.baseRefTipCommit}..${input.headCommit}`,
		);
		if (observedCommitShas === null) {
			return createUnavailableWorkspaceGitStatus(
				input.baseRef,
				"git_probe_unavailable",
				undefined,
				comparisonMetadata,
			);
		}
		const observedTaskCommits = await resolveCommitIdentities(input.worktreePath, observedCommitShas);
		const observedAt = input.observedAt ?? Date.now();
		entry = {
			taskId: input.taskId,
			baseRef: input.baseRef,
			incarnations: [
				{
					incarnationId: `${mergeBaseResult.stdout}:${observedAt}`,
					initialBaseCommit: mergeBaseResult.stdout,
					captureSource: "live_pre_handback_backfill",
					startedAt: observedAt,
					observedTaskCommits,
				},
			],
			lastWorkspaceGitSnapshot: null,
		};
		await mutateProvenanceFile(input.workspaceId, (nextFile) => {
			nextFile.tasks[input.taskId] = entry as TaskCommitIntegrationProvenanceEntry;
			establishTaskCommitIntegrationProvenanceVersion(nextFile.tasks[input.taskId]);
		});
	}

	const activeIncarnation = entry.incarnations.at(-1);
	if (!activeIncarnation) {
		establishTaskCommitIntegrationProvenanceVersionIfUnset(entry);
		return createUnavailableWorkspaceGitStatus(
			input.baseRef,
			"task_commit_ownership_history_incomplete",
			undefined,
			comparisonMetadata,
		);
	}

	const observedTaskCommitsBySha = new Map(
		deduplicateObservedTaskCommits(entry.incarnations).map((commit) => [commit.commitSha, commit]),
	);
	const creationAnchor = activeIncarnation.initialBaseCommit;
	// 迁移到新 baseRef 时，旧 baseRef 下验证过的 verifiedHead 不能直接背书新基准，须重新经 reflog/拓扑核验。
	const verifiedHead = isMigratingProvenanceBaseRef
		? undefined
		: activeIncarnation.taskHeadCommitWithVerifiedBaseOverlapOwnership;
	const previouslyObservedActiveTaskCommitShas = new Set(
		activeIncarnation.observedTaskCommits.map(({ commitSha }) => commitSha),
	);
	const previouslyVerifiedActiveReflogCommitShas = new Set(
		activeIncarnation.taskCommitShasRecoveredFromHeadReflog ?? [],
	);
	const candidateCommitsWithMergeFlag = await listCommitShasWithMergeCommitFlag(
		input.worktreePath,
		`${input.baseRefTipCommit}..${input.headCommit}`,
		creationAnchor,
		...(verifiedHead ? [verifiedHead] : []),
	);
	if (candidateCommitsWithMergeFlag === null) {
		return createUnavailableWorkspaceGitStatus(input.baseRef, "git_probe_unavailable", undefined, comparisonMetadata);
	}
	const candidateCommitShas = new Set(candidateCommitsWithMergeFlag.map(({ commitSha }) => commitSha));
	let recoveredTaskCommitShas: Set<string> | null = null;
	const liveSnapshot = entry.lastWorkspaceGitSnapshot;
	const baseCanContainNewlyLandedTaskCommits =
		input.baseRefTipCommit !== (activeIncarnation.baseRefCommitHistoryProbeFloorCommit ?? creationAnchor);
	if (
		activeIncarnation.captureSource === "worktree_creation" &&
		(isMigratingProvenanceBaseRef ||
			(input.headCommit !== creationAnchor && input.headCommit !== verifiedHead) ||
			(baseCanContainNewlyLandedTaskCommits &&
				(verifiedHead !== input.headCommit ||
					liveSnapshot?.baseRefTipCommit !== input.baseRefTipCommit ||
					input.headReflogChangeToken !== liveSnapshot?.headReflogChangeToken ||
					input.headReflogChangeToken === undefined)))
	) {
		recoveredTaskCommitShas = await recoverTaskCreatedCommitShasFromHeadReflog({
			worktreePath: input.worktreePath,
			initialBaseCommit: creationAnchor,
			headCommit: input.headCommit,
			baseTipCommit: input.baseRefTipCommit,
			isDetached: input.isDetached,
		});
		if (recoveredTaskCommitShas === null && baseCanContainNewlyLandedTaskCommits) {
			const unverifiedCommits = await listCommitShasWithMergeCommitFlag(
				input.worktreePath,
				`${creationAnchor}..${input.headCommit}`,
				...(verifiedHead ? [verifiedHead] : []),
			);
			if (unverifiedCommits === null)
				return createUnavailableWorkspaceGitStatus(
					input.baseRef,
					"git_probe_unavailable",
					undefined,
					comparisonMetadata,
				);
			const trustedObservedCommitShasForOverlap = isMigratingProvenanceBaseRef
				? previouslyVerifiedActiveReflogCommitShas
				: previouslyObservedActiveTaskCommitShas;
			const hasUnverifiedOverlap = unverifiedCommits.some(
				({ commitSha, isMergeCommit }) =>
					!isMergeCommit &&
					!candidateCommitShas.has(commitSha) &&
					!trustedObservedCommitShasForOverlap.has(commitSha),
			);
			if (
				hasUnverifiedOverlap ||
				(!verifiedHead && candidateCommitShas.size === 0 && trustedObservedCommitShasForOverlap.size === 0)
			) {
				establishTaskCommitIntegrationProvenanceVersionIfUnset(entry);
				return createUnavailableWorkspaceGitStatus(
					input.baseRef,
					"task_commit_ownership_history_incomplete",
					{
						commitsAheadOfBaseRef: input.commitsAheadOfBaseRef,
						commitsBehindBaseRef: input.commitsBehindBaseRef,
					},
					comparisonMetadata,
				);
			}
		} else if (recoveredTaskCommitShas !== null) {
			for (const { commitSha, isMergeCommit } of candidateCommitsWithMergeFlag) {
				if (!isMergeCommit && !recoveredTaskCommitShas.has(commitSha)) candidateCommitShas.delete(commitSha);
			}
			if (!baseCanContainNewlyLandedTaskCommits) {
				recoveredTaskCommitShas = new Set(
					[...recoveredTaskCommitShas].filter((commitSha) => candidateCommitShas.has(commitSha)),
				);
			}
		}
	}
	// 迁移到新 baseRef 且连续 reflog 完整还原出本世全部自有提交时，用 reflog 精确结果净化旧记录，
	// 清除此前追踪已冻结旧 baseRef 期间吸收 main 而混入的他人提交。
	const isPurifyingActiveIncarnationObservedTaskCommits =
		isMigratingProvenanceBaseRef && recoveredTaskCommitShas !== null;
	// reflog 的先后顺序也覆盖已离开 HEAD 的提交，保留相同提交时间的父子顺序。
	const orderedTaskCommitShas = [
		...new Set([
			...(isPurifyingActiveIncarnationObservedTaskCommits
				? []
				: [...previouslyObservedActiveTaskCommitShas].filter(
						(commitSha) => !recoveredTaskCommitShas?.has(commitSha),
					)),
			...(recoveredTaskCommitShas ?? []),
			...candidateCommitShas,
		]),
	];
	const newCommitShas = orderedTaskCommitShas.filter((commitSha) => !observedTaskCommitsBySha.has(commitSha));
	for (const commit of await resolveCommitIdentities(input.worktreePath, newCommitShas)) {
		observedTaskCommitsBySha.set(commit.commitSha, commit);
	}
	const taskOwnedCommitsObservedInActiveIncarnation = orderedTaskCommitShas.flatMap((commitSha) => {
		const identity = observedTaskCommitsBySha.get(commitSha);
		return identity ? [identity] : [];
	});

	const firstIncarnation = entry.incarnations[0];
	const provenanceFloorCommit =
		migratedBaseRefCommitHistoryProbeFloorCommit ??
		firstIncarnation?.baseRefCommitHistoryProbeFloorCommit ??
		firstIncarnation?.initialBaseCommit;
	if (!provenanceFloorCommit) {
		establishTaskCommitIntegrationProvenanceVersionIfUnset(entry);
		return createUnavailableWorkspaceGitStatus(
			input.baseRef,
			"task_commit_ownership_history_incomplete",
			undefined,
			comparisonMetadata,
		);
	}
	const baseRefCommits = await loadBaseRefCommitIdentities({
		repoPath: input.repoPath,
		baseRef: input.baseRef,
		baseRefTipCommit: input.baseRefTipCommit,
		provenanceFloorCommit,
	});
	if (baseRefCommits === null) {
		return createUnavailableWorkspaceGitStatus(
			input.baseRef,
			"git_probe_unavailable",
			{
				commitsAheadOfBaseRef: input.commitsAheadOfBaseRef,
				commitsBehindBaseRef: input.commitsBehindBaseRef,
			},
			comparisonMetadata,
		);
	}
	if (isMigratingProvenanceBaseRef) {
		// 迁移到新 baseRef 时，检查前序世代、回填世代、或 reflog 缺失的当前世代中是否残留未经 reflog 核验且与新 baseRef 重叠的提交：
		// 若存在无法排除的他人提交污染风险，诚实降级为归属不完整（仍返回准确实时 ahead/behind）。
		const priorIncarnationsHaveUnverifiedOverlap = hasUnverifiedObservedCommitsOverlappingBaseRef(
			entry.incarnations.slice(0, -1),
			baseRefCommits,
		);
		const activeIncarnationHasUnverifiedOverlap =
			!isPurifyingActiveIncarnationObservedTaskCommits &&
			hasUnverifiedObservedCommitsOverlappingBaseRef(
				[
					{
						...activeIncarnation,
						observedTaskCommits: activeIncarnation.observedTaskCommits.filter(
							({ commitSha }) => !candidateCommitShas.has(commitSha),
						),
					},
				],
				baseRefCommits,
			);
		if (priorIncarnationsHaveUnverifiedOverlap || activeIncarnationHasUnverifiedOverlap) {
			establishTaskCommitIntegrationProvenanceVersionIfUnset(entry);
			return createUnavailableWorkspaceGitStatus(
				input.baseRef,
				"task_commit_ownership_history_incomplete",
				{
					commitsAheadOfBaseRef: input.commitsAheadOfBaseRef,
					commitsBehindBaseRef: input.commitsBehindBaseRef,
				},
				comparisonMetadata,
			);
		}
	}
	const taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead =
		await resolveTaskOwnedNonMergeCommitsReachableFromTaskHead({
			gitCwd: input.worktreePath,
			taskHeadCommit: input.headCommit,
			latestTaskCommitProvenanceIncarnationInitialBaseCommit: creationAnchor,
			taskOwnedCommitsObservedInLatestIncarnation: taskOwnedCommitsObservedInActiveIncarnation,
			commitsAlreadyKnownReachableFromTaskHeadWithMergeCommitFlag: candidateCommitsWithMergeFlag,
		});
	if (taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead === null) {
		return createUnavailableWorkspaceGitStatus(
			input.baseRef,
			"git_probe_unavailable",
			{
				commitsAheadOfBaseRef: input.commitsAheadOfBaseRef,
				commitsBehindBaseRef: input.commitsBehindBaseRef,
			},
			comparisonMetadata,
		);
	}
	const orderedObservedTaskCommits = deduplicateObservedTaskCommits([
		...entry.incarnations.slice(0, -1),
		{ ...activeIncarnation, observedTaskCommits: taskOwnedCommitsObservedInActiveIncarnation },
	]);
	const retainedCommitShas = resolveRetainedTaskCommitShasForCommittedLineChangeStatistics({
		observedTaskCommits: orderedObservedTaskCommits,
		taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead,
		baseRefCommits,
	});
	// 离开 HEAD 且未匹配落地的补采版本不进入共享归属记录。
	const retainedCommitShaSet = new Set(retainedCommitShas);
	const confirmedActiveTaskCommits = taskOwnedCommitsObservedInActiveIncarnation.filter(
		({ commitSha }) =>
			candidateCommitShas.has(commitSha) ||
			retainedCommitShaSet.has(commitSha) ||
			(!isPurifyingActiveIncarnationObservedTaskCommits && previouslyObservedActiveTaskCommitShas.has(commitSha)),
	);
	const integration = countTaskCommitsIntegratedIntoBaseRef({
		observedTaskCommits: deduplicateObservedTaskCommits([
			...entry.incarnations.slice(0, -1),
			{ ...activeIncarnation, observedTaskCommits: confirmedActiveTaskCommits },
		]),
		baseRefCommits,
	});
	const candidateTaskCommitsIntegratedIntoBaseRef = isMigratingProvenanceBaseRef
		? integration.integratedTaskCommitCount
		: Math.max(
				entry.lastWorkspaceGitSnapshot?.taskCommitsIntegratedIntoBaseRef ?? 0,
				integration.integratedTaskCommitCount,
			);
	const retainedLineStatistics = await refreshTaskRetainedCommittedLineChangeStatistics({
		repoPath: input.repoPath,
		retainedCommitShas,
		cachedStatisticsByCommitSha: entry.committedLineChangeStatisticsByCommitSha ?? {},
	});
	const candidateSnapshotFacts: Omit<PersistedTaskWorkspaceGitSnapshot, "observedAt"> = {
		taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead,
		path: input.worktreePath,
		headCommit: input.headCommit,
		taskCommitProvenanceIncarnationId: activeIncarnation.incarnationId,
		headReflogChangeToken: input.headReflogChangeToken,
		baseRefTipCommit: input.baseRefTipCommit,
		commitsAheadOfBaseRef: input.commitsAheadOfBaseRef,
		commitsBehindBaseRef: input.commitsBehindBaseRef,
		taskCommitsIntegratedIntoBaseRef: candidateTaskCommitsIntegratedIntoBaseRef,
		isDetached: input.isDetached,
	};
	const candidateObservedAt =
		!isMigratingProvenanceBaseRef && snapshotFactsEqual(entry.lastWorkspaceGitSnapshot, candidateSnapshotFacts)
			? (entry.lastWorkspaceGitSnapshot?.observedAt ?? liveObservationTimestamp)
			: liveObservationTimestamp;

	const persistedSnapshot = await mutateProvenanceFile(input.workspaceId, (nextFile) => {
		const nextEntry = nextFile.tasks[input.taskId];
		const nextActiveIncarnation = nextEntry?.incarnations.at(-1);
		const expectedBaseRefBeforeMutation = persistedEntryBaseRefBeforeRefresh ?? input.baseRef;
		if (
			(nextEntry?.baseRef !== expectedBaseRefBeforeMutation && nextEntry?.baseRef !== input.baseRef) ||
			nextActiveIncarnation?.incarnationId !== activeIncarnation.incarnationId
		) {
			return null;
		}
		const entryWasOnPreviousBaseRef = nextEntry.baseRef !== input.baseRef;
		const existingSnapshot = nextEntry.lastWorkspaceGitSnapshot;
		const candidateIsOlderThanPersistedSnapshot =
			!entryWasOnPreviousBaseRef && existingSnapshot !== null && candidateObservedAt < existingSnapshot.observedAt;
		if (isPurifyingActiveIncarnationObservedTaskCommits && entryWasOnPreviousBaseRef) {
			// 只有抢先完成基准迁移的写入者才执行全量净化替换；若并发的更新探针已先行迁移，不得用较旧净化结果覆写新提交。
			nextActiveIncarnation.observedTaskCommits = [...confirmedActiveTaskCommits];
			nextActiveIncarnation.taskCommitShasRecoveredFromHeadReflog = confirmedActiveTaskCommits
				.filter(({ commitSha }) => recoveredTaskCommitShas?.has(commitSha))
				.map(({ commitSha }) => commitSha);
		} else if (!candidateIsOlderThanPersistedSnapshot) {
			const concurrentObservedTaskCommits = new Map(
				nextActiveIncarnation.observedTaskCommits.map((commit) => [commit.commitSha, commit]),
			);
			for (const commit of confirmedActiveTaskCommits) {
				concurrentObservedTaskCommits.delete(commit.commitSha);
				concurrentObservedTaskCommits.set(commit.commitSha, commit);
			}
			nextActiveIncarnation.observedTaskCommits = [...concurrentObservedTaskCommits.values()];
			if (recoveredTaskCommitShas !== null) {
				nextActiveIncarnation.taskCommitShasRecoveredFromHeadReflog = [
					...new Set([
						...(nextActiveIncarnation.taskCommitShasRecoveredFromHeadReflog ?? []),
						...confirmedActiveTaskCommits
							.filter(({ commitSha }) => recoveredTaskCommitShas?.has(commitSha))
							.map(({ commitSha }) => commitSha),
					]),
				];
			}
		} else if (!isMigratingProvenanceBaseRef) {
			// 非迁移的常规乱序旧探针：仍只做幂等增量并集，不覆写新提交也不倒退快照。
			const concurrentObservedTaskCommits = new Map(
				nextActiveIncarnation.observedTaskCommits.map((commit) => [commit.commitSha, commit]),
			);
			for (const commit of confirmedActiveTaskCommits) {
				if (!concurrentObservedTaskCommits.has(commit.commitSha)) {
					concurrentObservedTaskCommits.set(commit.commitSha, commit);
				}
			}
			nextActiveIncarnation.observedTaskCommits = [...concurrentObservedTaskCommits.values()];
		}
		nextEntry.baseRef = input.baseRef;
		if (input.declaredBaseRef !== undefined) {
			nextEntry.declaredBaseRef = input.declaredBaseRef;
		}
		if (migratedBaseRefCommitHistoryProbeFloorCommit && nextEntry.incarnations[0] && entryWasOnPreviousBaseRef) {
			nextEntry.incarnations[0].baseRefCommitHistoryProbeFloorCommit = migratedBaseRefCommitHistoryProbeFloorCommit;
		}
		if (!candidateIsOlderThanPersistedSnapshot) {
			if (activeIncarnation.captureSource === "worktree_creation") {
				nextActiveIncarnation.taskHeadCommitWithVerifiedBaseOverlapOwnership = candidateSnapshotFacts.headCommit;
			}
			nextEntry.retainedCommittedLineChangeHistory = resolvePersistedRetainedCommittedLineChangeHistory(
				nextEntry.retainedCommittedLineChangeHistory,
				retainedLineStatistics.history,
			);
		}
		nextEntry.committedLineChangeStatisticsByCommitSha = {
			...nextEntry.committedLineChangeStatisticsByCommitSha,
			...retainedLineStatistics.cachedStatisticsByCommitSha,
		};
		const chronologicallyPreferredSnapshotFacts = candidateIsOlderThanPersistedSnapshot
			? existingSnapshot
			: candidateSnapshotFacts;
		const mergedSnapshotFacts: Omit<PersistedTaskWorkspaceGitSnapshot, "observedAt"> = {
			...chronologicallyPreferredSnapshotFacts,
			taskCommitsIntegratedIntoBaseRef: entryWasOnPreviousBaseRef
				? candidateTaskCommitsIntegratedIntoBaseRef
				: Math.max(
						candidateTaskCommitsIntegratedIntoBaseRef,
						existingSnapshot?.taskCommitsIntegratedIntoBaseRef ?? 0,
					),
		};
		const mergedObservedAt =
			!entryWasOnPreviousBaseRef && snapshotFactsEqual(existingSnapshot, mergedSnapshotFacts)
				? (existingSnapshot?.observedAt ?? candidateObservedAt)
				: Math.max(candidateObservedAt, existingSnapshot?.observedAt ?? candidateObservedAt);
		nextEntry.lastWorkspaceGitSnapshot = { ...mergedSnapshotFacts, observedAt: mergedObservedAt };
		nextFile.tasks[input.taskId] = nextEntry;
		establishTaskCommitIntegrationProvenanceVersion(nextEntry);
		input.onTaskRetainedCommittedLineChangeSummary?.(
			(candidateIsOlderThanPersistedSnapshot
				? (nextEntry.retainedCommittedLineChangeHistory ?? retainedLineStatistics.history)
				: retainedLineStatistics.history
			).summary,
		);
		return nextEntry.lastWorkspaceGitSnapshot;
	});
	if (persistedSnapshot === null)
		return createUnavailableWorkspaceGitStatus(input.baseRef, "git_probe_unavailable", undefined, comparisonMetadata);
	// 按本次探测读到的事实求值（不按合并后的持久快照）：观测就是「此刻在 worktree 上看到的」，与快照的时序取舍无关。
	reportSharedTaskCommitLandingCriterionSatisfiedObservationWhenSatisfied({
		workspaceId: input.workspaceId,
		taskId: input.taskId,
		taskCommitProvenanceIncarnationId: activeIncarnation.incarnationId,
		localBaseRef: input.baseRef,
		localBaseRefTipCommitAtObservation: input.baseRefTipCommit,
		localBaseRefCommits: baseRefCommits,
		lastKnownTaskHeadCommit: input.headCommit,
		lastTaskWorktreeGitSnapshotObservedAt: liveObservationTimestamp,
		lastKnownTaskHeadObservationSource: "live_task_worktree_probe",
		taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead,
	});
	recordTaskCommitLandingCriterionEvaluationForLiveCaptureActivation({
		workspaceId: input.workspaceId,
		taskId: input.taskId,
		liveCaptureActivationGenerationAtEvaluationStart,
	});

	return {
		baseRef: input.baseRef,
		...buildBaseRefComparisonMetadataFields(comparisonMetadata),
		commitsAheadOfBaseRef: persistedSnapshot.commitsAheadOfBaseRef,
		commitsBehindBaseRef: persistedSnapshot.commitsBehindBaseRef,
		taskCommitsIntegratedIntoBaseRef: persistedSnapshot.taskCommitsIntegratedIntoBaseRef,
		taskCommitIntegrationTrackingStatus: "complete",
		observationSource: "live_worktree",
		observedAt: persistedSnapshot.observedAt,
	};
}

export async function probeAndRefreshTaskCommitIntegrationProvenance(input: {
	workspaceId: string;
	taskId: string;
	repoPath: string;
	worktreePath: string;
	baseRef: string;
	disableEffectiveBaseRefPromotion?: boolean;
	worktreeMode?: RuntimeTaskWorktreeMode;
	worktreeExists: boolean;
	knownBaseRefTipCommit?: string | null;
	observedAt?: number;
}): Promise<RuntimeTaskWorkspaceGitStatus> {
	const declaredBaseRef = input.baseRef.trim();
	// 严格保持「先读 HEAD、后采 baseTip」的防竞态取样顺序，避免采样窗口内 base 推进并被吸收进 worktree 时错报 ahead。
	const headInfo = input.worktreeExists ? await readGitHeadInfo(input.worktreePath) : null;

	let effectiveBaseRef = declaredBaseRef;
	let effectiveBaseRefTipCommit: string | null = null;
	let comparisonMetadata: WorkspaceGitStatusBaseRefComparisonMetadata;

	if (input.disableEffectiveBaseRefPromotion) {
		effectiveBaseRefTipCommit =
			!input.worktreeExists && input.knownBaseRefTipCommit !== undefined
				? input.knownBaseRefTipCommit
				: await readBaseRefTipCommit(input.repoPath, declaredBaseRef);
		comparisonMetadata = {
			declaredBaseRef,
			baseRefComparisonTargetKind: "declared_base_ref",
		};
	} else {
		let resolvedBase = await resolveEffectiveTaskBaseRef(input.repoPath, declaredBaseRef);
		if (
			input.worktreeMode !== "inplace" &&
			resolvedBase.declaredBaseRefTipCommit === null &&
			resolvedBase.baseRefComparisonTargetKind === "declared_base_ref" &&
			resolvedBase.repositoryDefaultBranchTipCommit !== null
		) {
			const fallbackAnchorCommits = await readTaskCommitIntegrationProvenanceFallbackAnchorCommits(
				input.workspaceId,
				input.taskId,
				declaredBaseRef,
			);
			if (fallbackAnchorCommits.length > 0) {
				resolvedBase = await resolveEffectiveTaskBaseRef(input.repoPath, declaredBaseRef, {
					fallbackAnchorCommitsForDeletedDeclaredBaseRef: fallbackAnchorCommits,
				});
			}
		}
		effectiveBaseRef = resolvedBase.effectiveBaseRef;
		effectiveBaseRefTipCommit =
			!input.worktreeExists &&
			input.knownBaseRefTipCommit !== undefined &&
			resolvedBase.baseRefComparisonTargetKind === "declared_base_ref" &&
			effectiveBaseRef === declaredBaseRef
				? input.knownBaseRefTipCommit
				: resolvedBase.effectiveBaseRefTipCommit;
		comparisonMetadata = {
			declaredBaseRef,
			baseRefComparisonTargetKind: resolvedBase.baseRefComparisonTargetKind,
			isEffectiveBaseRefRepositoryDefaultBranch: resolvedBase.isEffectiveBaseRefRepositoryDefaultBranch,
		};
	}

	if (!input.worktreeExists) {
		return await refreshTaskCommitIntegrationProvenance({
			...input,
			baseRef: effectiveBaseRef,
			...comparisonMetadata,
			headCommit: null,
			baseRefTipCommit: effectiveBaseRefTipCommit,
			commitsAheadOfBaseRef: null,
			commitsBehindBaseRef: null,
			isDetached: false,
		});
	}

	if (!headInfo?.headCommit || !effectiveBaseRefTipCommit) {
		return createUnavailableWorkspaceGitStatus(
			effectiveBaseRef,
			"git_probe_unavailable",
			undefined,
			comparisonMetadata,
		);
	}
	const divergenceResult = await runGit(input.worktreePath, [
		"rev-list",
		"--left-right",
		"--count",
		`${effectiveBaseRefTipCommit}...${headInfo.headCommit}`,
	]);
	const [behindText, aheadText] = divergenceResult.stdout.split(/\s+/);
	const commitsBehindBaseRef = Number.parseInt(behindText ?? "", 10);
	const commitsAheadOfBaseRef = Number.parseInt(aheadText ?? "", 10);
	return await refreshTaskCommitIntegrationProvenance({
		...input,
		baseRef: effectiveBaseRef,
		...comparisonMetadata,
		headCommit: headInfo.headCommit,
		baseRefTipCommit: effectiveBaseRefTipCommit,
		commitsAheadOfBaseRef:
			divergenceResult.ok && Number.isFinite(commitsAheadOfBaseRef) ? commitsAheadOfBaseRef : null,
		commitsBehindBaseRef: divergenceResult.ok && Number.isFinite(commitsBehindBaseRef) ? commitsBehindBaseRef : null,
		isDetached: headInfo.isDetached,
	});
}

async function resolveBaseRefTipCommit(repoPath: string, baseRef: string): Promise<string | null> {
	const result = await runGit(repoPath, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
	return result.ok && result.stdout ? result.stdout : null;
}

// 原始落地快照（Y-EVENT-14 PDV 事件、1c 落地判据的输入）：只搬运已持久化的事实，不在这里判定是否已落地。
export async function readRawTaskCommitLandingSnapshotForRelationLedgerEvent(
	workspaceId: string,
	taskId: string,
): Promise<{
	lastKnownTaskHeadCommit: string | null;
	taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead: ObservedTaskCommit[] | null;
	lastKnownTaskHeadObservedAt: number | null;
	taskCommitIntegrationProvenanceBaseRef: string | null;
}> {
	const entry = (await readProvenanceFile(workspaceId)).tasks[taskId] ?? null;
	const snapshot = entry?.lastWorkspaceGitSnapshot ?? null;
	return {
		lastKnownTaskHeadCommit: snapshot?.headCommit ?? null,
		taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead:
			snapshot?.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead ?? null,
		lastKnownTaskHeadObservedAt: snapshot?.observedAt ?? null,
		taskCommitIntegrationProvenanceBaseRef: entry?.baseRef ?? null,
	};
}

/** 分出任务的手动启动复用共享落地判据，不读取 ahead 作为结案证明。 */
export async function readSourceTaskCommitLandingReadiness(input: {
	workspaceId: string;
	taskId: string;
	repoPath: string;
	localBaseRef: string;
	liveWorktreePath?: string;
}): Promise<boolean> {
	const entry = (await readProvenanceFile(input.workspaceId)).tasks[input.taskId];
	const incarnation = entry?.incarnations.at(-1);
	const snapshot = entry?.lastWorkspaceGitSnapshot;
	const owned = snapshot?.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead;
	if (!incarnation || !snapshot || !owned || entry.baseRef !== input.localBaseRef) return false;
	const base = await resolveBaseRefTipCommit(input.repoPath, input.localBaseRef);
	if (!base) return false;
	const commits = await loadBaseRefCommitIdentities({
		repoPath: input.repoPath,
		baseRef: input.localBaseRef,
		baseRefTipCommit: base,
		provenanceFloorCommit: incarnation.baseRefCommitHistoryProbeFloorCommit ?? incarnation.initialBaseCommit,
	});
	if (!commits) return false;
	if (input.liveWorktreePath !== undefined) {
		if (
			snapshot.path !== input.liveWorktreePath ||
			snapshot.taskCommitProvenanceIncarnationId !== incarnation.incarnationId
		)
			return false;
		const currentRevisions = await runGit(input.liveWorktreePath, [
			"rev-parse",
			"HEAD",
			`${input.localBaseRef}^{commit}`,
		]);
		if (!currentRevisions.ok || currentRevisions.stdout !== `${snapshot.headCommit}\n${base}`) return false;
	}
	return (
		evaluateSharedTaskCommitLandingCriterionAgainstLocalBaseCommits({
			taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead: owned,
			localBaseRefCommits: commits,
		}).sharedTaskCommitLandingCriterionOutcome === "all_task_owned_non_merge_commits_integrated_into_local_base"
	);
}

// 部署归属（src/deployment/task-deployment-attribution-from-commit-integration-provenance.ts）的输入：每个 task 跨全部
// 世累积观测到的自有提交（sha + stable patch-id，按 sha 去重）。只读已持久化的事实、不起 git；没有条目的 task 不在 Map 里。
// 用跨世累积而不是最新一世的 S：部署回答「这个 task 的哪些改动随部署上线了」，旧世已落地的提交同样算数。
export async function readObservedTaskCommitsAcrossIncarnationsByTaskId(
	workspaceId: string,
	requireCompleteRead = false,
): Promise<Map<string, ObservedTaskCommit[]>> {
	const file = await readProvenanceFile(workspaceId, requireCompleteRead);
	return new Map(
		Object.values(file.tasks).map((entry) => [entry.taskId, deduplicateObservedTaskCommits(entry.incarnations)]),
	);
}

function taskCommitIntegrationProvenanceEntryVersion(
	entry: TaskCommitIntegrationProvenanceEntry | null | undefined,
): string | null {
	if (!entry) return null;
	// 与读盘后的 zod 结果使用同一规范化对象，避免键序或可选字段让写出时的哈希对不上下一次列表读取。
	const canonical = taskCommitIntegrationProvenanceEntrySchema.parse(JSON.parse(JSON.stringify(entry)));
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

// 列表查询缓存也必须跟随持久归属修复、删除及历史恢复；Git HEAD 不变不能证明这些输入没变。
export async function readTaskCommitIntegrationProvenanceVersionsByTaskId(
	workspaceId: string,
	requestedTaskIds: readonly string[],
): Promise<Map<string, string>> {
	const file = await readProvenanceFile(workspaceId);
	const versions = new Map<string, string>();
	for (const taskId of requestedTaskIds) {
		const version = taskCommitIntegrationProvenanceEntryVersion(file.tasks[taskId]);
		if (version !== null) versions.set(taskId, version);
	}
	return versions;
}

export interface RetainedTaskCommitCoverageInput {
	knownTaskCommits: ObservedTaskCommit[] | null;
	provenanceFloorCommits: string[];
}

// 与卡片的保留提交统计使用同一集合，不把被 amend/rebase 废弃的旧版本重新加回分母。
// 此处只读持久事实；worktree 删除后仍可用，统计失败留下的旧明细不能冒充最新完整集合。
export async function readRetainedTaskCommitCoverageInputsByTaskId(
	workspaceId: string,
	requested?: ReadonlySet<string>,
	observe?: (
		taskId: string,
		snapshot: PersistedTaskWorkspaceGitSnapshot | null,
		entry: TaskCommitIntegrationProvenanceEntry,
		version: string | null,
	) => void,
): Promise<Map<string, RetainedTaskCommitCoverageInput>> {
	const file = await readProvenanceFile(workspaceId);
	return new Map(
		Object.values(file.tasks)
			.filter((entry) => !requested || requested.has(entry.taskId))
			.map((entry) => {
				observe?.(
					entry.taskId,
					entry.lastWorkspaceGitSnapshot,
					entry,
					taskCommitIntegrationProvenanceEntryVersion(entry),
				);
				const history = entry.retainedCommittedLineChangeHistory;
				const observedBySha = new Map(
					deduplicateObservedTaskCommits(entry.incarnations).map((commit) => [commit.commitSha, commit]),
				);
				const retainedShas = new Set(history?.commits.map((commit) => commit.commitSha));
				const reachable = entry.lastWorkspaceGitSnapshot?.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead;
				const complete =
					history?.summary.status === "complete" &&
					history.commits.every((commit) => observedBySha.has(commit.commitSha)) &&
					(reachable?.every((commit) => retainedShas.has(commit.commitSha)) ?? true);
				return [
					entry.taskId,
					{
						knownTaskCommits: complete
							? history.commits.flatMap((commit) => {
									const observed = observedBySha.get(commit.commitSha);
									return observed ? [observed] : [];
								})
							: null,
						provenanceFloorCommits: [
							...new Set(entry.incarnations.map((incarnation) => incarnation.initialBaseCommit)),
						],
					},
				];
			}),
	);
}

/** 明细只读持久缓存，不在 hover 请求里扫描 Git 历史或重算 diff。 */
export async function readTaskRetainedCommittedLineChangeHistory(
	workspaceId: string,
	taskId: string,
): Promise<RuntimeTaskRetainedCommittedLineChangeHistory> {
	const file = await readProvenanceFile(workspaceId);
	return (
		file.tasks[taskId]?.retainedCommittedLineChangeHistory ??
		createUnavailableTaskRetainedCommittedLineChangeHistory("task_commit_history_unavailable")
	);
}

// 激活补发扫描的范围（§R3 Y-PHASE-3「对 1a–1c 期间的快照补发」）：快照带自有提交集合字段的条目，即 1a 起被探测过的 task，
// 含已删卡（provenance 不再随删卡、删 worktree 删除）。更早的条目没有 S，交给 2b 回填。
// 本代 live 捕获已经求过值的任务不在此列，避免和随后的列表查询重复派生 Git。没有本代求值记录的历史快照一律保留。
export async function listTaskCommitIntegrationProvenanceEntriesProbedSinceLandingDataPreservation(
	workspaceId: string,
): Promise<Array<{ taskId: string; baseRef: string }>> {
	const file = await readProvenanceFile(workspaceId);
	return Object.values(file.tasks)
		.filter((entry) => {
			const snapshot = entry.lastWorkspaceGitSnapshot;
			if (snapshot?.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead === undefined) return false;
			return !taskCommitLandingCriterionWasEvaluatedByCurrentLiveCaptureActivation(workspaceId, entry.taskId);
		})
		.map((entry) => ({ taskId: entry.taskId, baseRef: entry.baseRef }));
}

export async function removeTaskCommitIntegrationProvenance(workspaceId: string, taskId: string): Promise<boolean> {
	return await mutateProvenanceFile(workspaceId, (file) => {
		if (!(taskId in file.tasks)) {
			return false;
		}
		delete file.tasks[taskId];
		return true;
	});
}

export async function mergeTransferredTaskCommitIntegrationProvenance(
	workspaceId: string,
	sourceSnapshotText: string,
): Promise<void> {
	const incoming = taskCommitIntegrationProvenanceFileSchema.parse(JSON.parse(sourceSnapshotText));
	await enqueueProvenanceMutation(workspaceId, async () => {
		const path = getTaskCommitIntegrationProvenancePath(workspaceId);
		await lockedFileSystem.withLock({ path }, async () => {
			const current = await readProvenanceFile(workspaceId, true);
			for (const [taskId, record] of Object.entries(incoming.tasks)) {
				const previous = current.tasks[taskId];
				if (previous && JSON.stringify(previous) !== JSON.stringify(record))
					throw new Error("提交归属历史发生冲突，未覆盖原历史。");
				current.tasks[taskId] ??= record;
			}
			await lockedFileSystem.writeJsonFileAtomic(path, current, { lock: null, durable: true, fileMode: 0o600 });
		});
	});
}

// ── 跨实例认领（ad16b）─────────────────────────────────────────────────────────────
// 提交对象随 Git 材料原样到了本机（SHA 不变），所以来源记下的各世代（创建锚点、观测到的任务提交、
// 已提交改动量的留存历史）在本机照样成立，只需把 taskId 换成本机卡的。来源机器上的工作树快照（绝对路径、
// reflog 令牌）不带：本机下次探测自己重算。

export async function readTaskCommitIntegrationProvenanceEntryForPeerInstanceClaimExport(
	workspaceId: string,
	taskId: string,
): Promise<unknown | null> {
	const file = await readProvenanceFile(workspaceId);
	const entry = file.tasks[taskId];
	return entry ? { ...entry, lastWorkspaceGitSnapshot: null } : null;
}

// 本机卡此前只有物化时记的那一世（没有观测到任何任务提交）：整条换成来源的历史。
// 本机已经观测到自己的提交（不应发生：导入在激活之前）时只把来源的世代接在前面，不动本机的观测。
// 重放：本机记录的第一世已是来源的第一世，跳过。
export async function importTaskCommitIntegrationProvenanceFromPeerInstanceClaim(input: {
	workspaceId: string;
	targetTaskId: string;
	sourceEntry: unknown;
}): Promise<"imported" | "already_imported"> {
	const source = taskCommitIntegrationProvenanceEntrySchema.parse(input.sourceEntry);
	return await mutateProvenanceFile(input.workspaceId, (file) => {
		const existing = file.tasks[input.targetTaskId];
		const sourceFirstIncarnationId = source.incarnations[0]?.incarnationId;
		if (existing && sourceFirstIncarnationId && existing.incarnations[0]?.incarnationId === sourceFirstIncarnationId)
			return "already_imported";
		const existingHasOwnObservations = Boolean(
			existing?.incarnations.some((incarnation) => incarnation.observedTaskCommits.length > 0),
		);
		file.tasks[input.targetTaskId] = {
			...source,
			taskId: input.targetTaskId,
			taskCreatedAt: existing?.taskCreatedAt,
			baseRef: existing?.baseRef ?? source.baseRef,
			incarnations:
				existing && existingHasOwnObservations
					? [...source.incarnations, ...existing.incarnations]
					: source.incarnations,
			lastWorkspaceGitSnapshot: existing && existingHasOwnObservations ? existing.lastWorkspaceGitSnapshot : null,
			committedLineChangeStatisticsByCommitSha: {
				...(source.committedLineChangeStatisticsByCommitSha ?? {}),
				...(existing?.committedLineChangeStatisticsByCommitSha ?? {}),
			},
		};
		return "imported";
	});
}
