import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { findDecisionsWithUnappliedChange, projectDecisionLedger } from "../user-intent-records/decision-ledger";
import {
	appendRecordLines,
	createRecordsStorage,
	readRecordLines,
	recordsPaths,
	resolveUserIntentRecordsRootDirectory,
} from "../user-intent-records/records-storage";
import {
	DECISION_CHANGE_ANSWER_GUIDANCE,
	projectTaskDecisionDependencies,
} from "../user-intent-records/task-decision-dependencies";
import { readGateTask } from "../user-intent-records/tool-call-gate-hook";
import { computeStablePatchId, runGit } from "../workspace/git-utils";
import {
	type ObservedTaskCommit,
	readObservedTaskCommitsAcrossIncarnationsByTaskId,
} from "../workspace/task-commit-integration-provenance";
import { getTaskWorktreePath } from "../workspace/task-worktree";
import { readLocalBrowserDeploymentGrant } from "./local-redeployment-emergency-authorization";
import { LocalRedeploymentIdentityMismatch, type LocalRedeploymentRequest } from "./local-redeployment-preparation";
import {
	loadDeploymentDeltaCommitIdentities,
	toMatchedDeployedCommits,
} from "./task-deployment-attribution-from-commit-integration-provenance";

type Check = {
	taskId: string;
	createdAt?: number;
	workspaceId?: string;
	reference: string;
	kind: "unknown" | "pending" | "adapted" | "not_affected";
	since?: number;
};

const safeId = (id: string) => (/^[\w.-]{1,80}$/u.test(id) ? id : "未知");
const safeDecision = (id: string) => (/^D-[0-9a-z]{4}$/u.test(id) ? id : "未知决定");

/** 与答复写入保持同一锁序。 */
async function withDeploymentDecisionLocks<T>(publish: () => Promise<T>) {
	const storage = createRecordsStorage(resolveUserIntentRecordsRootDirectory());
	return storage.withFileLock(recordsPaths.taskDecisionDependencies(storage.rootDirectory), () =>
		storage.withFileLock(recordsPaths.decisionChanges(storage.rootDirectory), publish),
	);
}

async function readChecks(root: string) {
	const registrations = await readRecordLines(recordsPaths.taskDecisionDependencies(root)).catch(() => ({
		records: [],
		unreadableLineCount: 1,
	}));
	const projection = projectTaskDecisionDependencies(registrations.records);
	const names = await readdir(dirname(recordsPaths.gateTaskMarker(root, "marker"))).catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		},
	);
	const markers = names.flatMap((name) => {
		try {
			return [decodeURIComponent(name)];
		} catch {
			return [];
		}
	});
	const checks: Check[] = [];
	const registered = new Set([...projection.dependencies, ...projection.answers].map((row) => row.task.taskId));
	for (const taskId of markers) {
		if (!registered.has(taskId)) checks.push({ taskId, kind: "unknown", reference: "缺登记记录" });
	}
	for (const pair of projection.unsettledTaskDecisionPairs)
		checks.push({
			taskId: pair.taskId,
			createdAt: pair.taskCreatedAt,
			kind: "unknown",
			reference: `${safeDecision(pair.decisionId)} 登记不完整`,
		});
	if (!registered.size) {
		if (!markers.length && (registrations.unreadableLineCount || projection.unattributableRecordCount))
			throw new Error();
		return checks;
	}
	const changes = await readRecordLines(recordsPaths.decisionChanges(root)).catch(() => ({
		records: [],
		unreadableLineCount: 1,
	}));
	const invalid = findDecisionsWithUnappliedChange(changes.records);
	const corrupt =
		registrations.unreadableLineCount ||
		projection.unattributableRecordCount ||
		changes.unreadableLineCount ||
		invalid.unattributableRecordCount;
	const ledger = projectDecisionLedger(changes.records, []);
	const decisions = new Map(ledger.decisions.map((d) => [d.decisionId, d]));
	for (const { task, decisionId, version } of projection.dependencies) {
		const current = decisions.get(decisionId);
		const reference = `${safeDecision(decisionId)}@${version}`;
		const identity = { taskId: task.taskId, workspaceId: task.workspaceId, createdAt: task.taskCreatedAt };
		if (corrupt || !current || current.currentVersion < version || invalid.decisionIds.has(decisionId)) {
			checks.push({ ...identity, kind: "unknown", reference: `${reference} 决定或依据记录不完整` });
		} else if (current.withdrawal || current.currentVersion > version) {
			checks.push({
				...identity,
				kind: "pending",
				reference: `${reference} → ${current.withdrawal ? "已撤回" : `${decisionId}@${current.currentVersion}`}`,
			});
		}
	}
	for (const { task, decisionId, fromVersion, toVersion, answer, answeredAt } of projection.answers) {
		const current = decisions.get(decisionId);
		const since = Date.parse(answeredAt);
		const valid =
			!corrupt &&
			current &&
			!invalid.decisionIds.has(decisionId) &&
			(toVersion === null
				? current.withdrawal && current.currentVersion >= fromVersion
				: current.currentVersion >= toVersion) &&
			Number.isFinite(since) &&
			since <= Date.now();
		const id = safeDecision(decisionId);
		checks.push({
			taskId: task.taskId,
			createdAt: task.taskCreatedAt,
			workspaceId: task.workspaceId,
			kind: valid ? answer : "unknown",
			since,
			reference: `${id}@${fromVersion} → ${toVersion === null ? "已撤回" : `${id}@${toVersion}`}`,
		});
	}
	if (corrupt)
		for (const taskId of markers) {
			if (!checks.some((item) => item.taskId === taskId && item.kind === "unknown"))
				checks.push({ taskId, kind: "unknown", reference: "依据日志不完整" });
		}
	return checks;
}

// 列表探针可能还没看到刚提交的改动。只补该任务工作树自己创建的提交，不能把吸收主干算作新改动。
async function supplementLiveCommits(
	request: LocalRedeploymentRequest,
	taskId: string,
	observed: ObservedTaskCommit[],
) {
	const path = getTaskWorktreePath(request.sourceCheckoutPath, taskId);
	try {
		await realpath(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const history = await runGit(path, ["reflog", "show", "--format=%H%x00%gs", "HEAD"]);
	if (!history.ok) throw new Error();
	for (const line of history.stdout.split("\n")) {
		const [sha, action] = line.split("\0");
		if (
			!/^[a-f0-9]{40}$/u.test(sha) ||
			!/^(?:revert|commit(?: \(amend\))?):/u.test(action) ||
			observed.some((c) => c.commitSha === sha)
		)
			continue;
		observed.push({ commitSha: sha, stablePatchId: await computeStablePatchId(path, sha) });
	}
}

// 取原任务提交，不能用摘取、合并或重放的时间。没有补丁、同秒和未来均不作新提交证据。
async function hasCorrection(
	path: string,
	observed: ObservedTaskCommit[],
	matched: ReturnType<typeof toMatchedDeployedCommits>,
	since: number,
) {
	for (const { taskCommitSha: sha, deployedCommitSha } of matched) {
		const patch = observed.find((c) => c.commitSha === sha)?.stablePatchId;
		if (!patch || !/^[a-f0-9]{40}$/u.test(sha) || (await computeStablePatchId(path, sha)) !== patch) continue;
		const originals = observed.filter((c) => c.stablePatchId === patch);
		// 补丁等价只能证明内容相同，不能让答复前已有的候选事后取得交付资格。
		if (!originals.some((c) => c.commitSha === deployedCommitSha))
			originals.push({ commitSha: deployedCommitSha, stablePatchId: patch });
		if (originals.some((c) => !/^[a-f0-9]{40}$/u.test(c.commitSha))) continue;
		const result = await runGit(path, [
			"show",
			"--no-patch",
			"--format=%at %ct %P",
			...originals.map((c) => c.commitSha),
		]);
		if (!result.ok) continue;
		const lines = result.stdout.split("\n");
		if (
			lines.length === originals.length &&
			lines.every((line) => {
				const [author, committer, ...parents] = line.split(" ");
				return (
					parents.length === 1 &&
					[author, committer].every((t) => Number(t) * 1000 > since && Number(t) * 1000 <= Date.now())
				);
			})
		)
			return true;
	}
	return false;
}

const grantSchema = z.strictObject({
	action: z.literal("authorize_deployment_decision_override"),
	instanceId: z.string(),
	workspaceId: z.string(),
	taskId: z.string(),
	executionId: z.uuid(),
	previousDeployedSourceCommit: z.string().nullable(),
	candidateSourceCommit: z.string(),
	blockers: z.array(z.string()).min(1),
	expiresAtEpochMs: z.number().int().positive(),
});

export class DeploymentDecisionRefusal extends LocalRedeploymentIdentityMismatch {
	static readonly prefix = "DeploymentDecisionRefusal: ";
	override name = "DeploymentDecisionRefusal";
}

async function authorize(
	request: LocalRedeploymentRequest,
	previous: string | null,
	blockers: string[],
	consume: boolean,
): Promise<string | null> {
	const reference = request.decisionOverrideUtteranceId;
	if (!reference) return "尚无本人放行";
	try {
		const { message, root } = await readLocalBrowserDeploymentGrant(request, reference);
		const grant = grantSchema.parse(JSON.parse(message.text));
		if (
			grant.instanceId !== message.device ||
			grant.workspaceId !== request.workspaceId ||
			grant.taskId !== request.taskId ||
			grant.executionId !== request.executionId
		)
			return "本人放行的设备、项目、部署卡或执行不符";
		if (
			grant.previousDeployedSourceCommit !== previous ||
			grant.candidateSourceCommit !== request.candidateSourceCommit
		)
			return "本人放行的前驱或候选不符";
		if (grant.expiresAtEpochMs <= Date.now()) return "本人放行已过期";
		if (JSON.stringify(grant.blockers) !== JSON.stringify(blockers)) return "本人放行的阻塞项或顺序不符";
		const dir = join(root, "deployment-decision-overrides");
		const path = join(dir, `${grant.executionId}.json`);
		if (!consume)
			return await realpath(path).then(
				() => "本人放行已消费",
				(error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? null : "无法核对本人放行消费记录"),
			);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await writeFile(path, JSON.stringify({ reference, grant, consumedAtEpochMs: Date.now() }), {
			flag: "wx",
			flush: true,
			mode: 0o600,
		});
		return null;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EEXIST"
			? "本人放行已消费"
			: "本人放行来源、格式或消费记录无法核验";
	}
}

async function inspectDelta(request: LocalRedeploymentRequest, previous: string | null, checks: Check[]) {
	const blockers: string[] = [];
	const unaffected: string[] = [];
	const inplace: string[] = [];
	// 结案提示放在操作说明里，不改变已绑定本人放行的阻塞项文本。
	const done = new Set<string>();
	const result = { blockers, unaffected, inplace, done };
	const ids = [...new Set(checks.map((c) => c.taskId))];
	const path = request.sourceCheckoutPath;
	let scope = "任务提交归属记录";
	try {
		const provenance = await readObservedTaskCommitsAcrossIncarnationsByTaskId(request.workspaceId, true);
		const tasks = new Map<string, ObservedTaskCommit[]>();
		for (const taskId of ids) {
			const observed = provenance.get(taskId) ?? [];
			await supplementLiveCommits(request, taskId, observed);
			// 空的已观测集合与来历文件丢失不同。未启动卡和其他项目不要求本项目存在自有提交记录。
			if (!observed.length) {
				if (!provenance.has(taskId)) {
					const task = await readGateTask(request.workspaceId, taskId);
					const relevant = checks.filter((c) => c.taskId === taskId && c.kind !== "not_affected");
					if (
						!task?.backlog &&
						!task?.inplace &&
						relevant.length &&
						(task || relevant.some((c) => c.workspaceId === request.workspaceId))
					) {
						if (task?.done) done.add(safeId(taskId));
						blockers.push(
							`卡 ${safeId(taskId)} ${relevant.map((c) => c.reference).join("、")} 缺少任务提交归属记录`,
						);
					}
				}
				continue;
			}
			if (observed.some((c) => !/^[a-f0-9]{40}$/u.test(c.commitSha))) throw new Error();
			tasks.set(taskId, observed);
		}
		if (!tasks.size) return result;
		scope = "候选提交区间";
		const delta = await loadDeploymentDeltaCommitIdentities(path, previous, request.candidateSourceCommit);
		if (!delta) throw new Error();
		for (const [taskId, observed] of tasks) {
			const matched = toMatchedDeployedCommits(observed, delta);
			if (!matched.length) continue;
			const relevant = checks.filter((c) => c.taskId === taskId);
			const label = `卡 ${safeId(taskId)}`;

			try {
				const task = await readGateTask(request.workspaceId, taskId);
				const createdAt = task?.createdAt ?? null;
				const before = blockers.length;
				for (const item of relevant) {
					const ref = `${label} ${item.reference}`;
					if (createdAt !== null && item.createdAt !== undefined && item.createdAt !== createdAt) {
						// 重用卡号时，仅当命中提交均在新卡建立后创建，才排除旧登记。
						if (item.createdAt < createdAt) {
							let allNew = true;
							for (const match of matched)
								if (!(await hasCorrection(path, observed, [match], createdAt))) {
									allNew = false;
									break;
								}
							if (allNew) continue;
						}
						blockers.push(`${ref} 缺少可核验的建卡身份`);
					} else if (item.kind === "unknown" || (createdAt === null && item.workspaceId !== request.workspaceId)) {
						blockers.push(`${ref} 缺少可核验的依据或建卡身份`);
					} else if (item.kind === "pending") blockers.push(`${ref} 未答复`);
					else if (item.kind === "not_affected") unaffected.push(ref);
					else if (task?.inplace && createdAt !== null) inplace.push(ref);
					else if (!(await hasCorrection(path, observed, matched, item.since ?? NaN)))
						blockers.push(`${ref} 缺少答复后的本卡新提交`);
				}
				if (task?.done && blockers.length > before) done.add(safeId(taskId));
			} catch {
				blockers.push(`${label} ${relevant.map((c) => c.reference).join("、")} 缺少提交归属或建卡记录`);
			}
		}
	} catch {
		throw new DeploymentDecisionRefusal(
			`部署依据核验失败，缺少完整的${scope}，修复后重试。卡 ${ids.map(safeId).join("、")}`,
		);
	}
	return result;
}

/** 省略 publish 时只在占共享预算前预检。耗时的 Git 和发布单元核验在锁外完成。
 * 最后一次投影须与核验过的完全相同，期间发生改口就重新匹配，持锁直到实际写入。 */
export async function assertDeploymentDecisions(
	request: LocalRedeploymentRequest,
	predecessor: string | null | (() => Promise<string>),
	publish?: () => Promise<void>,
	beforePublish?: () => Promise<void>,
) {
	const root = resolveUserIntentRecordsRootDirectory();
	let writing = false;
	let scope = "登记和决定记录";
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			const checks = await readChecks(root);
			scope = "实际前驱";
			const previous =
				typeof predecessor === "function" ? (checks.length ? await predecessor() : null) : predecessor;
			const { blockers, unaffected, inplace, done } =
				checks.length && previous !== request.candidateSourceCommit
					? await inspectDelta(request, previous, checks)
					: { blockers: [], unaffected: [], inplace: [], done: new Set<string>() };
			const doneHint = done.size
				? `卡 ${[...done].join("、")} 已结案，请由创建它的卡核对后代答，并在说明中写明是代答。找不到创建卡就问用户，部署卡不代答。`
				: "";
			const checkPermission = async (consume: boolean) => {
				if (blockers.length) {
					const reason = await authorize(request, previous, blockers.sort(), consume);
					if (reason)
						throw new DeploymentDecisionRefusal(
							`部署已拦下（${reason}）。${doneHint}${DECISION_CHANGE_ANSWER_GUIDANCE}请换含修正的候选，或由用户本人明确放行本次部署后重新准备。\n${blockers.join("\n")}`,
						);
				}
			};
			const complete = async () => {
				await checkPermission(false);
				if (!publish) return;
				writing = true;
				await beforePublish?.();
				writing = false;
				await checkPermission(true);
				scope = "答复裁决留痕";
				if (unaffected.length || inplace.length)
					await appendRecordLines(
						join(root, "gate", "deployment-verdicts.jsonl"),
						[
							{
								v: 1,
								executionId: request.executionId,
								candidateSourceCommit: request.candidateSourceCommit,
								unaffected,
								...(inplace.length ? { inplace } : {}),
								at: new Date().toISOString(),
							},
						],
						root,
					);
				writing = true;
				await publish();
			};
			if (!publish) return await complete();
			scope = "登记和决定记录";
			if (
				await withDeploymentDecisionLocks(async () => {
					if (!isDeepStrictEqual(checks, await readChecks(root))) return false;
					await complete();
					return true;
				})
			)
				return;
		}
	} catch (error) {
		if (writing || error instanceof DeploymentDecisionRefusal) throw error;
		throw new DeploymentDecisionRefusal(`部署无法核验${scope}，请核对后重新准备。`);
	}
	throw new DeploymentDecisionRefusal("核验期间决定连续变更，请重新准备。");
}
