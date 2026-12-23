// 外部执行器负责操作级失败历史、命令执行、进程组与授权。绑定 CLI 只按本地
// 操作号和摘要取原件，独立重算范围及判据。不得从预览 JSON 构造交回决定。
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

import {
	coordinationEndpoint,
	coordinationRemoteRef,
	resolveVerifiedCoordinationRemote,
} from "../cross-device-sync/coordination";
import { GREEN_ATTESTATION_NOTES_REF } from "../cross-device-sync/notes";
import { publicGitEnv, publicMainRef } from "../cross-device-sync/public-first";
import { readVerifiedConditionalTrainDecision } from "../cross-device-sync/train-integration";
import { findInstalledDependencyLockfileMismatches } from "../validation-cache/full-test-suite-host-tool-preflight";
import {
	evaluateSharedValidationReceiptSafetyGate,
	hasPackagedDistributionArtifact,
	resolveGitCommonDirectory,
	rootTestExecutionEnvironment,
} from "../validation-cache/shared-validation-receipt-store";
import { runReadOnlyGit } from "../validation-cache/validation-cache-io";
import { runGit } from "../workspace/git-utils";
import { effectiveTrainWatermark } from "./effective-train-watermark";
import { evaluateHandback, handbackIssue } from "./handback-assessment";
import { evidenceDigest } from "./handback-evidence";
import { handbackSubject, readObservations } from "./handback-history";
import {
	artifactExists,
	assertActive,
	hash,
	MAX_OBSERVATION_BYTES,
	operationId,
	readArtifact,
	readOperation,
	sha,
	snapshot,
} from "./handback-operation";
import {
	checkInputs,
	collectionPlan,
	environments,
	freezeOperationPlan,
	hasCurrentHandbackPackage,
	type OperationPlan,
} from "./handback-plan";
import { findTracker } from "./handback-tracking";
import { readTriageReportForRunStrict } from "./mainline-test-train-health-and-reverify";
import { readPlatformMainlineTrainStateDetailed } from "./mainline-test-train-watermark-store";
import { WORK_VALIDATION_CAPABILITY } from "./task-validation-reuse";
import { matchesFailureDecision, readTrainFailureExecution } from "./train-failure-assessment";
import { readTrainOutage } from "./train-supervision";
import { resolveCanonicalMainRepositoryRoot } from "./train-workspace";

const failureContext = snapshot.extend({
	schemaVersion: z.literal(1),
	operationId,
	taskId: z.string().min(1),
	planSha256: sha,
	commandId: z.string().regex(/^[a-f0-9]{32}$/u),
	commandSha256: sha,
	digest: sha,
});

function git(root: string, ...args: string[]) {
	return runReadOnlyGit(root, ["--no-replace-objects", ...args]).trimEnd();
}

function readBound(root: string, ref: string, taskId: string, context: string, locked = false) {
	const [op, key] = z.tuple([operationId, sha]).parse(context.split("/"));
	const gitDir = git(root, "rev-parse", "--absolute-git-dir");
	const operations = join(gitDir, "base-branch-sync", "durable-operations");
	const dir = join(operations, op);
	const active = join(dir, "handback", key);
	const input = failureContext.parse(readArtifact(`${active}.json`, key));
	const state = readOperation(operations, op, taskId, root, ref);
	if (
		input.operationId !== op ||
		!taskId ||
		input.taskId !== taskId ||
		state.fixedBaseTip !== input.base ||
		(state.handbackMode !== "failure" && state.handbackMode !== WORK_VALIDATION_CAPABILITY) ||
		git(root, "rev-parse", ref, "HEAD", "HEAD^{tree}") !== [input.base, input.candidate, input.tree].join("\n")
	)
		throw new Error("交回操作、任务或固定区间不匹配");
	if (locked) {
		if (ref !== "refs/heads/main" || !state.ownedBaseLock) throw new Error("本地锁内复核只接受原操作的落地锁");
		z.object({
			baseTip: z.literal(input.base),
			taskTip: z.literal(input.candidate),
			treeOid: z.literal(input.tree),
		}).parse(state.landingIntent);
	}
	const saved = join(dir, "handback", `${input.planSha256}.plan`);
	if (artifactExists(`${saved}.revoked`)) throw new Error("采证计划已撤销");
	const plan = readArtifact(`${saved}.json`, input.planSha256);
	const observations = join(gitDir, "handback-assessments");
	if (realpathSync(observations) !== observations) throw new Error("采证原件目录不符");
	const record = readObservations(observations, input.digest);
	if (record.plan.operationId !== op || record.plan.taskId !== taskId || record.flags.length)
		throw new Error("旧预览或不同操作的采证不可用于交回");

	const entry = z.object({
		commandId: failureContext.shape.commandId,
		sha256: sha,
		id: failureContext.shape.commandId,
		exitCode: z.literal(record.originalExitCode),
	});
	const attempts = z
		.array(z.object({ tree: snapshot.shape.tree, retryCollection: z.boolean().optional() }).passthrough())
		.parse(state.failureAssessments);
	const [attempt] = z
		.tuple([
			z.object({
				base: z.literal(input.base),
				candidate: z.literal(input.candidate),
				manifest: sha,
				planSha256: z.literal(input.planSha256),
				digest: z.literal(input.digest),
				subject: z.literal(record.subject),
				originalExitCode: z.literal(record.originalExitCode),
				collection: entry,
				supplement: entry.optional(),
				supplementSha256: sha.optional(),
				supersededPackageDecisionSha256: sha.optional(),
				decisionSha256: sha.optional(),
			}),
		])
		.parse(attempts.filter((item) => item.tree === input.tree && !item.retryCollection));
	if (attempt.collection.commandId !== input.commandId || attempt.collection.sha256 !== input.commandSha256)
		throw new Error("执行器登记的采证命令不符");
	const readCommand = (stage: string, ref: z.infer<typeof entry>) => {
		const commandDir = join(dir, "commands", ref.commandId);
		return z
			.object({
				stage: z.literal(stage),
				status: z.literal("COMPLETED"),
				cwd: z.literal(root),
				argv: z.array(z.string().min(1)).min(1),
				returncode: z.literal(ref.exitCode),
				stdoutPath: z.literal(join(commandDir, "stdout")),
				stderrPath: z.literal(join(commandDir, "stderr")),
				stdoutSha256: sha,
				stderrSha256: sha,
				completionObservation: z.object({ contentStable: z.literal(true) }),
				assessmentBinding: z.object({
					attempt: z.literal(ref.id),
					operationId: z.literal(op),
					planSha256: z.literal(input.planSha256),
					base: z.literal(input.base),
					candidate: z.literal(input.candidate),
					tree: z.literal(input.tree),
					contentManifestSha256: z.literal(attempt.manifest),
				}),
			})
			.parse(readArtifact(join(commandDir, "command.json"), ref.sha256));
	};
	const command = readCommand("handback-assessment", attempt.collection);
	const node = command.argv[0];
	if (
		!isAbsolute(node) ||
		realpathSync(state.environmentPreflight?.runtime?.executable ?? process.execPath) !== realpathSync(node)
	)
		throw new Error("采证进程和预检 Node 不匹配");
	let approvedEndpoint: string | undefined;
	let previousDecision: Record<string, unknown> | undefined;
	if (attempt.supersededPackageDecisionSha256) {
		const prior = attempt.supersededPackageDecisionSha256;
		const file = join(dir, "handback", `${prior}.decision`);
		if (artifactExists(`${file}.revoked`) || !record.packageRefreshFrom || prior === attempt.decisionSha256)
			throw new Error("换包前决定已撤销或未取得独立的打包专项补证");
		previousDecision = z
			.object({ evidenceDigest: z.literal(record.packageRefreshFrom) })
			.passthrough()
			.parse(readArtifact(`${file}.json`, prior));
	}
	if (attempt.decisionSha256) {
		const file = join(dir, "handback", `${attempt.decisionSha256}.decision`);
		if (artifactExists(`${file}.revoked`)) throw new Error("交回决定已撤销");
		const savedDecision = readArtifact(`${file}.json`, attempt.decisionSha256);
		if (locked && record.plan.train)
			approvedEndpoint = z.object({ localCoordinationSha256: sha }).parse(savedDecision).localCoordinationSha256;
	}
	const extra = join(observations, `${input.digest}.supplement`);
	if (artifactExists(extra) !== !!attempt.supplement || !!attempt.supplementSha256 !== !!attempt.supplement)
		throw new Error("一次补证未完成或未由执行器登记");
	const supplement = attempt.supplement ? readCommand("handback-supplement", attempt.supplement) : null;
	if (supplement) {
		readArtifact(extra, attempt.supplementSha256, MAX_OBSERVATION_BYTES);
		if (!isDeepStrictEqual(supplement.argv, [...command.argv.slice(0, 4), "complete", input.digest]))
			throw new Error("补证命令与原件不符");
	}
	assertActive(active, key);
	return {
		input,
		paired: state.handbackMode === WORK_VALIDATION_CAPABILITY,
		sessionId: state.sessionId,
		plan,
		record,
		command,
		supplement,
		previousDecision,
		attempt,
		approvedEndpoint,
	};
}

type Bound = ReturnType<typeof readBound>;

// 日志可远大于命令描述。只保留末行，流式核验全部字节。锁内再查同一日志的文件身份。
function logStamp(path: string) {
	const s = statSync(path, { bigint: true });
	if (!s.isFile() || realpathSync(path) !== path) throw new Error("采证日志位置不符");
	return [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs].join("/");
}
async function verifyLog(path: string, expected: string) {
	const stamp = logStamp(path);
	const digest = createHash("sha256");
	let tail = Buffer.alloc(0);
	for await (const chunk of createReadStream(path)) {
		digest.update(chunk);
		tail = Buffer.concat([tail, chunk]).subarray(-4096);
	}
	if (digest.digest("hex") !== expected || logStamp(path) !== stamp) throw new Error("采证日志已变化");
	return { stamp, last: tail.toString("utf8").trimEnd().split("\n").at(-1) ?? "" };
}

async function checkTrain(root: string, plan: OperationPlan, checkRemoteGreen: boolean) {
	const { platformKey } = plan;
	const scope = { gitCommonDirectory: resolveGitCommonDirectory(root), baseRef: "main", platformKey };
	const state = await readPlatformMainlineTrainStateDetailed(scope);
	const outage = await readTrainOutage(scope);
	if (state.corruptedReason || outage === "integrity") throw new Error("列车状态不完整");
	const run = state.latestRun?.kind === "valid" ? state.latestRun.value : null;
	const train = plan.train?.preLandMainlineHealthGate.decision;
	if (run?.status === "failed") {
		if (
			!train ||
			!matchesFailureDecision(
				run,
				await readTriageReportForRunStrict(run),
				train,
				await readTrainFailureExecution({ runRecord: run }),
			)
		)
			throw new Error("新增或未核实的列车失败");
	} else if (train) {
		const watermark = state.slot.kind === "valid" ? state.slot.value.watermark : null;
		const green = checkRemoteGreen
			? await effectiveTrainWatermark({
					repositoryPath: resolveCanonicalMainRepositoryRoot(root, scope.gitCommonDirectory),
					baseRef: "main",
					platformKey,
					targetCommitSha: train.targetCommitSha,
					watermark,
					latestRun: run,
				})
			: watermark;
		if (
			run?.status === "aborted" ||
			(green?.lastGreenCommitSha === train.targetCommitSha && Date.parse(green.verifiedAtIso) >= train.issuedAtMs)
		)
			throw new Error("列车建议已失效");
	}
}

async function decide(root: string, context: string, plan: OperationPlan, bound: Bound) {
	const { input, record, command } = bound;
	const { evidence, originalExitCode } = record;
	const frozen = collectionPlan(plan, command.argv[0]);
	if (
		!isDeepStrictEqual(bound.plan, frozen) ||
		!isDeepStrictEqual(command.argv, frozen.commands[0].argv) ||
		handbackSubject(plan) !== record.subject ||
		plan.manifest !== bound.attempt.manifest ||
		evidenceDigest(plan) !== evidence.planDigest ||
		plan.binding.fixedBaseCommitSha !== input.base ||
		plan.binding.candidateHeadSha !== input.candidate ||
		plan.binding.candidateTreeOid !== input.tree ||
		(plan.source === "train" && (originalExitCode !== 0 || !plan.train))
	)
		throw new Error("正式验证计划、原命令或覆盖不符");
	const initial = evaluateHandback(plan, evidence, Date.now(), false);
	if (initial.reason !== "tracking_unconfirmed" && initial.disposition !== "passed")
		throw new Error(`不能交回（${initial.disposition} / ${initial.reason}）`);
	const issue = handbackIssue(plan, initial.failures, evidence.startedAtMs);
	const marker = initial.disposition === "passed" ? null : issue.trackingMarker;
	const trackingTaskId = await findTracker(root, marker, plan.binding.baseRef, plan.taskId);
	const current = evaluateHandback(plan, evidence, Date.now(), !!trackingTaskId && trackingTaskId !== plan.taskId);
	if (current.disposition !== "conditional_preview" && current.disposition !== "passed")
		throw new Error(`交回证据不足（${current.reason}）`);
	const decision = {
		context,
		disposition: current.disposition === "passed" ? "passed" : "conditional_acceptance",
		requiredExecutorCapabilities: frozen.requiredExecutorCapabilities,
		candidateBinding: plan.binding,
		planDigest: evidence.planDigest,
		digest: input.digest,
		evidenceDigest: evidenceDigest(evidence),
		originalExitCode,
		trackingTaskId,
		issuedAtMs: evidence.startedAtMs,
		expiresAtMs: issue.expiresAtMs,
	};
	const previous = bound.previousDecision;
	if (
		previous &&
		Object.entries(decision).some(
			([key, value]) => key !== "evidenceDigest" && !isDeepStrictEqual(value, previous[key]),
		)
	)
		throw new Error("换包补证不允许更改原判定、责任归属或时效");
	return decision;
}

// 本地落地锁有五秒上限。锁外将线上建议和绿证的引用与已核实内容绑定，
// 锁内只看同一私仓的引用是否变化，不下载对象或创建临时引用。
async function trainRefs(worktree: string, platform: string, approvedEndpoint?: string) {
	const root = resolveCanonicalMainRepositoryRoot(worktree, resolveGitCommonDirectory(worktree));
	// 锁外已核实可见性。锁内先比对登记的地址摘要，绝不联系已切换的目标，也不发起写入。
	const remote = approvedEndpoint
		? (await coordinationEndpoint(root)).fetchUrl
		: await resolveVerifiedCoordinationRemote(root);
	const endpoint = hash(remote);
	if (approvedEndpoint && endpoint !== approvedEndpoint) throw new Error("协调仓地址已变化");
	const conditional = coordinationRemoteRef("main", "conditional", platform);
	const green = coordinationRemoteRef("main", "green", platform);
	const result = await runGit(
		root,
		["ls-remote", "--refs", "--", remote, conditional, green, GREEN_ATTESTATION_NOTES_REF],
		{ env: publicGitEnv(), timeoutMs: approvedEndpoint ? 2000 : 10_000 },
	);
	if (!result.ok || !result.stdout.split("\n").some((line) => line.endsWith(`\t${conditional}`)))
		throw new Error("无法核对当前列车引用");
	return { endpoint, refs: evidenceDigest(result.stdout.split("\n").sort()) };
}

function verifyLockedPlan(root: string, bound: Bound): OperationPlan {
	const { input, record } = bound;
	const plan = record.plan;
	const paths = z.array(z.string().min(1));
	z.object({
		source: z.literal(record.source),
		taskId: z.literal(input.taskId),
		operationId: z.literal(input.operationId),
		baseTree: z.literal(git(root, "rev-parse", `${input.base}^{tree}`)),
		binding: z.object({ baseRef: z.literal("main"), worktreeDirty: z.literal(false), dirtyPaths: z.tuple([]) }),
		scope: z.object({
			changedFiles: paths.min(1),
			requiredAffectedTests: paths,
			allWebTests: paths,
			blockers: z.tuple([]),
			unknownReasons: z.tuple([]),
		}),
		rootFiles: paths,
		webFiles: paths,
		platformKey: z.literal(environments(root).platformKey),
		packaged: z.literal(record.source === "candidate" && hasPackagedDistributionArtifact(root)),
	}).parse(plan);
	const safety = evaluateSharedValidationReceiptSafetyGate({
		suiteScope: "root-tests",
		repositoryPath: root,
		env: rootTestExecutionEnvironment(),
	});
	if (
		!bound.attempt.decisionSha256 ||
		git(root, "status", "--porcelain", "-uall") ||
		git(root, "merge-base", input.base, input.candidate) !== input.base ||
		(!safety.allowed && safety.reason !== "packaged_dist_present") ||
		findInstalledDependencyLockfileMismatches(root).length
	)
		throw new Error("本地锁内候选、依赖、验证环境或决定失效");
	return { ...plan, source: record.source, operationId: input.operationId, taskId: input.taskId };
}

// 完整重规划和长日志校验在锁外进行。调用方只缓存本次进程内的只读复核函数。
async function prepare(root: string, taskId: string, context: string, mode: "assess" | "publish" | "locked") {
	const ref = (await publicMainRef(root)) ?? "refs/heads/main";
	const locked = mode === "locked";
	if (mode === "publish" && ref === "refs/heads/main") throw new Error("远端交回需要 Remote-first");
	const bound = readBound(root, ref, taskId, context, locked);
	const { command, input } = bound;
	const local = ref === "refs/heads/main";
	if (locked) checkInputs(root, input.base, input.candidate);
	// 换包会改变本地日志摘要，但不能更换协调仓。先核对旧决定，避免向改址后的仓库查询引用。
	if (local && bound.record.plan.train && bound.previousDecision) {
		const prior = sha.parse(bound.previousDecision.localCoordinationSha256);
		const current = locked
			? bound.approvedEndpoint
			: hash(
					(await coordinationEndpoint(resolveCanonicalMainRepositoryRoot(root, resolveGitCommonDirectory(root))))
						.fetchUrl,
				);
		if (prior !== current) throw new Error("换包补证期间协调仓地址已变化");
	}
	const remoteBefore =
		local && !locked && bound.record.plan.train ? await trainRefs(root, bound.record.plan.platformKey) : undefined;
	const logs = new Map<string, string>();
	let tail = "";
	for (const item of [command, bound.supplement]) {
		if (!item) continue;
		if (locked) {
			for (const path of [item.stdoutPath, item.stderrPath]) logs.set(path, logStamp(path));
			continue;
		}
		const stdout = await verifyLog(item.stdoutPath, item.stdoutSha256);
		if (item === command) tail = stdout.last;
		logs.set(item.stdoutPath, stdout.stamp);
		logs.set(item.stderrPath, (await verifyLog(item.stderrPath, item.stderrSha256)).stamp);
	}
	if (!locked)
		z.object({
			digest: z.literal(input.digest),
			originalExitCode: z.literal(command.returncode),
			retryCollection: z.literal(false),
		}).parse(JSON.parse(tail));
	// 本地锁内仅重读已在锁外完成重规划、且由同一执行器按摘要登记的原计划。
	const plan = locked
		? verifyLockedPlan(root, bound)
		: await freezeOperationPlan(root, bound.record.source, input.operationId, taskId, "recheck");
	if (plan.taskId !== taskId || plan.operationId !== input.operationId || plan.source !== bound.record.source)
		throw new Error("原计划归属不符");
	const { expiresAtMs } = handbackIssue(plan, [], bound.record.evidence.startedAtMs);
	const assertCurrent = () => {
		if (expiresAtMs <= Date.now()) throw new Error("交回条件已过期");
		if (!hasCurrentHandbackPackage(root, plan, bound.record.evidence))
			throw new Error("采证后打包产物已改变，请补验打包专项");
		if (
			[...logs].some(([path, stamp]) => logStamp(path) !== stamp) ||
			!isDeepStrictEqual(readBound(root, ref, taskId, context, locked), bound)
		)
			throw new Error("交回原件已经变化");
	};
	async function read(publish: boolean) {
		if (publish && !locked && plan.train) {
			const online = await readVerifiedConditionalTrainDecision({
				repoPath: resolveCanonicalMainRepositoryRoot(root, resolveGitCommonDirectory(root)),
				baseRef: "main",
				platformKey: plan.platformKey,
				targetCommitSha: input.base,
			});
			if (!isDeepStrictEqual(online, plan.train.preLandMainlineHealthGate.decision))
				throw new Error("列车决定已变化或不可核验");
		}
		const result = await decide(root, context, plan, bound);
		await checkTrain(root, plan, publish && !locked);
		const remote = local && plan.train ? await trainRefs(root, plan.platformKey, bound.approvedEndpoint) : undefined;
		if (!locked && !isDeepStrictEqual(remote, remoteBefore)) throw new Error("核验期间列车引用变化");
		if (bound.previousDecision && bound.previousDecision.localCoordinationSha256 !== remote?.endpoint)
			throw new Error("换包补证期间协调仓地址已变化");
		const decision = local
			? {
					...result,
					...(remote ? { localCoordinationSha256: remote.endpoint } : {}),
					localEvidenceSha256: evidenceDigest([[...logs.values()], remote]),
				}
			: result;
		const env = environments(root);
		if (
			env.rootEnvironment !== plan.rootEnvironment ||
			env.webEnvironment !== plan.webEnvironment ||
			hash(readFileSync(join(root, "test/mainline-test-train-policy.json"))) !== plan.binding.policySha256 ||
			(bound.attempt.decisionSha256 !== undefined && bound.attempt.decisionSha256 !== evidenceDigest(decision))
		)
			throw new Error("交回证据、列车或环境已变化");
		assertCurrent();
		return decision;
	}
	return { read, assertCurrent, issued: bound.attempt.decisionSha256, paired: bound.paired };
}

export async function assessHandback(root: string, taskId: string, context: string, locked = false) {
	const { read } = await prepare(root, taskId, context, locked ? "locked" : "assess");
	const handbackAssessment = await read(locked);
	return { handbackAssessment, assessmentSha256: evidenceDigest(handbackAssessment) };
}

export async function prepareHandbackRecheck(root: string, taskId: string, reference: string, taskReference?: string) {
	const [op, key, expectedDigest] = z.tuple([operationId, sha, sha]).parse(reference.split("/"));
	const { read, assertCurrent, issued, paired } = await prepare(root, taskId, `${op}/${key}`, "publish");
	if (paired !== !!taskReference || (taskReference && !taskReference.startsWith(`${op}/`)))
		throw new Error("缺少同一操作关联的任务验证资格");
	if (issued !== expectedDigest || evidenceDigest(await read(false)) !== expectedDigest)
		throw new Error("交回判定已变化");

	return {
		expectedDigest,
		assertCurrent,
		readCurrent: async () => ({ previewOnly: false, decision: await read(true) }),
	};
}
