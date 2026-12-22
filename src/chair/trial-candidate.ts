import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
	answerDecisionReferenceStanding,
	formatDecisionReference,
	loadDecisionLedger,
	parseDecisionReference,
} from "../user-intent-records/decision-ledger";
import { createRecordsStorage, readJsonFileIfPresent } from "../user-intent-records/records-storage";
import {
	hasTaskIdDeclaredAnyDependency,
	isSameDependentTask,
	loadTaskDecisionDependencies,
	readAnsweredChanges,
} from "../user-intent-records/task-decision-dependencies";
import { readGateMode } from "../user-intent-records/tool-call-gate";
import { loadUtteranceIndex, sha256Hex } from "../user-intent-records/utterance-index";
import { CORE_COMMIT_VALIDATION_SUITES } from "../validation-cache/core-commit-validation-suite-catalog";
import {
	captureCleanCandidateTreeSnapshot,
	evaluateSharedValidationReceiptSafetyGate,
	hasExistingReceiptBucketForRepository,
	lookupLatestConclusiveSharedValidationReceipt,
	resolveGitCommonDirectory,
	type SharedValidationReceipt,
} from "../validation-cache/shared-validation-receipt-store";
import { getGitStdout } from "../workspace/git-utils";
import {
	readObservedTaskCommitsAcrossIncarnationsByTaskId,
	readRetainedTaskCommitCoverageInputsByTaskId,
} from "../workspace/task-commit-integration-provenance";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import type { TrialEvidenceScope } from "./trial-evidence";

const oid = z.string().regex(/^[a-f0-9]{40,64}$/u);
export const candidateSchema = z
	.object({
		sha: oid,
		tree: oid,
		reference: z.string(),
		binding: z.string(),
		manifest: z.string().nullable(),
		receipts: z.array(z.string()),
		ready: z.boolean(),
	})
	.strict();
type Candidate = z.infer<typeof candidateSchema>;

// 已更正的输入不能靠旧收据变成当前结果。承认的版本必须在提交之前已由执行卡答复。
const delegationSchema = z.object({
	instanceId: z.string(),
	inputs: z.array(z.object({ result: z.string(), expected: z.string().nullable() })),
	work: z.array(
		z.object({
			id: z.string(),
			decision: z.string(),
			task: z.object({ workspaceId: z.string(), taskId: z.string(), taskCreatedAt: z.number() }),
		}),
	),
});
async function basis(target: TrialEvidenceScope) {
	const { intentRoot, workspaceId, taskId, activatedAt } = target;
	const storage = createRecordsStorage(intentRoot);
	if ((await readGateMode(intentRoot)) !== "block" || !(await hasTaskIdDeclaredAnyDependency(intentRoot, taskId)))
		return null;
	const initial = parseDecisionReference(target.reference);
	const local = delegationSchema.parse(await readJsonFileIfPresent(join(target.root, "local-delegations.json")));
	const bound = local.work.find((w) => w.id === target.delegationId);
	if (
		!initial ||
		local.instanceId !== target.instanceId ||
		!bound ||
		!isSameDependentTask(bound.task, target) ||
		bound.task.workspaceId !== workspaceId ||
		bound.decision !== target.reference ||
		local.inputs.some(
			(i) =>
				i.expected &&
				["pending", "clarify"].includes(i.result) &&
				parseDecisionReference(i.expected)?.decisionId === initial.decisionId,
		)
	)
		return null;
	const deps = await loadTaskDecisionDependencies(storage);
	const refs = deps.dependencies.filter(
		(d) => isSameDependentTask(d.task, target) || d.decisionId === initial.decisionId,
	);
	const [ref] = refs;
	if (
		deps.skippedRecordCount ||
		deps.quoteDependencies.some((d) => isSameDependentTask(d.task, target)) ||
		refs.length !== 1 ||
		!ref ||
		ref.decisionId !== initial.decisionId ||
		ref.version < initial.version ||
		ref.task.workspaceId !== workspaceId ||
		!isSameDependentTask(ref.task, target)
	)
		return null;
	const index = await loadUtteranceIndex(storage);
	const ledger = await loadDecisionLedger(storage, index.utterances);
	const reference = formatDecisionReference(ref);
	const fact = answerDecisionReferenceStanding(ledger, reference);
	if (
		index.unreadableLineCount ||
		ledger.skippedChangeRecordCount ||
		fact.answer !== "仍是当前版本" ||
		fact.status !== "有效"
	)
		return null;
	if (initial.version === ref.version) return { reference, since: activatedAt };
	const answers = (await readAnsweredChanges(storage)).filter(
		(a) =>
			a.decisionId === ref.decisionId &&
			a.toVersion === ref.version &&
			a.task.workspaceId === workspaceId &&
			isSameDependentTask(a.task, target),
	);
	const since = answers.length === 1 ? Date.parse(answers[0].answeredAt) : NaN;
	return since >= activatedAt ? { reference, since } : null;
}

export function matchesTrialReceipt(
	receipt: Pick<
		SharedValidationReceipt,
		"commitSha" | "treeOid" | "contentManifestSha256" | "status" | "exitCode" | "startedAtIso" | "concludedAtIso"
	>,
	snapshot: { commitSha: string; treeOid: string; contentManifestSha256: string },
	commitTime: number,
	now: number,
) {
	const start = Date.parse(receipt.startedAtIso),
		end = Date.parse(receipt.concludedAtIso);
	return (
		receipt.commitSha === snapshot.commitSha &&
		receipt.treeOid === snapshot.treeOid &&
		receipt.contentManifestSha256 === snapshot.contentManifestSha256 &&
		receipt.status === "passed" &&
		receipt.exitCode === 0 &&
		start >= commitTime &&
		start <= end &&
		end <= now
	);
}

/** HEAD 可在查看别的分支后回到原提交。只认这个工作树创建目标提交的原始记录。
 *  切换、摘取、变基或重置自身的时间不能把旧成果变新。整秒与答复同秒时无法证明先后。 */
export function creationTime(history: string, sha: string, since: number, now: number) {
	let first = Infinity;
	for (const line of history.split("\n")) {
		const [id, selector, action] = line.split("\0");
		if (id !== sha || !/^commit(?: \(amend\))?:/u.test(action)) continue;
		const match = /^HEAD@\{(\d+)\}$/u.exec(selector);
		if (!match) return null;
		first = Math.min(first, Number(match[1]) * 1000);
	}
	return first > since && first <= now ? first : null;
}

/** 仅在有完整归属记录的独立工作树上核对。不触发测试、交回、部署或修改其资格。 */
export async function inspectCandidate(
	target: TrialEvidenceScope,
	repo: string,
	prior: Candidate | null,
): Promise<Candidate | null> {
	const fallback = prior ? { ...prior, ready: false } : null;
	try {
		const { workspaceId, taskId } = target;
		const own = (await readRetainedTaskCommitCoverageInputsByTaskId(workspaceId)).get(taskId);
		if (!own?.knownTaskCommits?.length || own.provenanceFloorCommits.length !== 1) return fallback;
		const treePath = await realpath(getTaskWorktreePath(target.workspacePath, taskId));
		if (
			(await realpath(repo)) !== treePath ||
			resolveGitCommonDirectory(repo) !== resolveGitCommonDirectory(target.workspacePath)
		)
			return fallback;
		const git = (...args: string[]) =>
			getGitStdout(
				["--no-replace-objects", "--no-optional-locks", "-c", "core.hooksPath=/dev/null", ...args],
				treePath,
				{ timeoutMs: 3000 },
			);
		const floor = oid.parse(own.provenanceFloorCommits[0]);
		const [sha, tree] = (await git("rev-parse", "HEAD", "HEAD^{tree}")).split("\n");
		const owned = new Set(own.knownTaskCommits.map((c) => c.commitSha));
		if (!owned.has(sha)) return fallback;
		const ancestry = (await git("rev-list", "--parents", "--max-count=128", `${floor}..${sha}`)).split("\n");
		let expected = sha;
		for (const line of ancestry) {
			const [commit, parent, ...extra] = line.split(" ");
			if (extra.length || expected !== commit || !owned.has(commit)) return fallback;
			expected = parent;
		}
		if (expected !== floor) return fallback;
		const families = await readObservedTaskCommitsAcrossIncarnationsByTaskId(workspaceId);
		for (const [task, commits] of families)
			if (task !== taskId && commits.some((c) => owned.has(c.commitSha))) return fallback;
		const current = await basis(target);
		if (!current) return fallback;
		// 取本工作树 reflog 的落地时间。提交时间可随 cherry-pick 改写，不能拿来认定版本。
		const history = await git("reflog", "show", "--date=unix", "-128", "--format=%H%x00%gd%x00%gs", "HEAD");
		const at = creationTime(history, sha, current.since, Date.now());
		if (at === null) return fallback;
		const { reference } = current;
		const binding = sha256Hex(
			JSON.stringify([
				workspaceId,
				taskId,
				target.taskCreatedAt,
				target.delegationId,
				treePath,
				reference,
				sha,
				tree,
				at,
			]),
		);
		if (prior && (prior.sha === sha || prior.tree === tree) && prior.binding !== binding) return fallback;
		const snapshotOptions = { repositoryPath: treePath };
		const evidence: Candidate = { sha, tree, reference, binding, ready: false, manifest: null, receipts: [] };
		if (
			CORE_COMMIT_VALIDATION_SUITES.some(
				({ suiteScope }) =>
					!hasExistingReceiptBucketForRepository({ ...snapshotOptions, suiteScope }) ||
					!evaluateSharedValidationReceiptSafetyGate({ ...snapshotOptions, suiteScope }).allowed,
			)
		)
			return evidence;
		const snapshot = captureCleanCandidateTreeSnapshot(treePath);
		if (snapshot.commitSha !== sha || snapshot.treeOid !== tree) return fallback;
		for (const { suiteScope, subtreeScope } of CORE_COMMIT_VALIDATION_SUITES) {
			const latest = await lookupLatestConclusiveSharedValidationReceipt({
				...snapshotOptions,
				suiteScope,
				subtreeScope,
				precomputedSnapshot: snapshot,
			});
			if (latest?.status !== "passed" || !matchesTrialReceipt(latest.match.receipt, snapshot, at, Date.now()))
				return evidence;
			evidence.receipts.push(latest.match.receiptSha256);
		}
		evidence.manifest = snapshot.contentManifestSha256;
		evidence.ready =
			(await git("rev-parse", "HEAD")) === sha &&
			!(await git("status", "--porcelain", "--untracked-files=all")) &&
			(await basis(target))?.reference === reference;
		return evidence;
	} catch {
		return fallback;
	}
}
