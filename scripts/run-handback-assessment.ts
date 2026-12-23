// 采证与交回分别执行。旧 collect 永远只供诊断，正式 execute 必须先锁定计划。
import {
	collectionPlan,
	environments,
	freezeOperationPlan,
	freezePlan,
	hasCurrentHandbackPackage,
} from "../src/mainline-test-train/handback-plan";
import { findTracker } from "../src/mainline-test-train/handback-tracking";

export { hasRequiredWebInventory } from "../src/mainline-test-train/handback-plan";
export { externalTrackerId } from "../src/mainline-test-train/handback-tracking";

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	evaluateHandback,
	type HandbackPlan,
	handbackProject,
	type Observations,
	previewHandback,
} from "../src/mainline-test-train/handback-assessment";
import {
	captureHandbackSegment,
	evidenceDigest,
	type HandbackCoverage,
	type HandbackSegment,
	isHandbackInterruption,
} from "../src/mainline-test-train/handback-evidence";
import {
	handbackSubject,
	isInterruptedCollectionOnly,
	mergeSupplement,
	readObservations,
	requireNewHandback,
	revokeHandback,
	type Supplement,
	saveObservations,
	saveSupplement,
} from "../src/mainline-test-train/handback-history";
import {
	attributeCommitToKanbanTask,
	bisectFirstBadCommitInIsolatedWorktree,
	triageFailingTestFilesTwoOfTwo,
} from "../src/mainline-test-train/mainline-failure-triage-and-attribution";
import { readPlatformMainlineTrainStateDetailed } from "../src/mainline-test-train/mainline-test-train-watermark-store";
import { requestHandbackAdvice } from "../src/mainline-test-train/train-failure-assessment";
import { findInstalledDependencyLockfileMismatches } from "../src/validation-cache/full-test-suite-host-tool-preflight";
import {
	captureCleanCandidateTreeSnapshot,
	evaluateSharedValidationReceiptSafetyGate,
	hasPackagedDistributionArtifact,
	resolveGitCommonDirectory,
	rootTestExecutionEnvironment,
} from "../src/validation-cache/shared-validation-receipt-store";
import { acquireSqliteKernelLock } from "../src/validation-cache/sqlite-kernel-lock";
import { runReadOnlyGit } from "../src/validation-cache/validation-cache-io";
import { createTemporaryValidationWorktree } from "../src/validation-cache/validation-worktree";
import { runCommandStreaming, runIncrementalFullCheckCli } from "./run-incremental-full-check";

async function runFiles(root: string, files: string[], signal: AbortSignal) {
	const project = handbackProject(files[0]);
	const web = project === "web:test";
	const args = web
		? ["run", "web:test", "--", ...files.map((f) => f.slice(7))]
		: ["run", "test:guarded", "--", "--project", project, ...files];
	const { segment } = await captureHandbackSegment(root, project, files, (reporter, env) =>
		runCommandStreaming(signal, project, "npm", [...args, "--reporter=default", reporter], root, env),
	);
	return segment;
}

async function supplement(root: string, plan: HandbackPlan, segments: HandbackSegment[], signal: AbortSignal) {
	for (const name of ["lint", "typecheck", "web:typecheck", "test:policy"]) {
		const { exitCode, signal: childSignal } = await runCommandStreaming(signal, name, "npm", ["run", name], root);
		segments.push({ name, exitCode, signal: childSignal, files: [] });
		if (exitCode) return exitCode;
	}
	const tests = [...plan.rootFiles, ...plan.webFiles];
	for (const project of new Set(tests.map(handbackProject))) {
		const files = tests.filter((file) => handbackProject(file) === project);
		if (!files?.length) continue;
		const segment = await runFiles(root, files, signal);
		segments.push(segment);
		if (segment.exitCode || !segment.files) return segment.exitCode || 1;
	}
	return 0;
}

async function withIsolatedCandidate<T>(
	root: string,
	plan: HandbackPlan,
	commit: string,
	run: (path: string) => Promise<T>,
) {
	const isolated = createTemporaryValidationWorktree(root, resolveGitCommonDirectory(root), commit, "task");
	const verify = () => {
		const snapshot = captureCleanCandidateTreeSnapshot(isolated.path);
		const env = environments(isolated.path);
		if (
			snapshot.commitSha !== commit ||
			(commit === plan.binding.candidateHeadSha && snapshot.contentManifestSha256 !== plan.manifest) ||
			!evaluateSharedValidationReceiptSafetyGate({
				suiteScope: "root-tests",
				repositoryPath: isolated.path,
				env: rootTestExecutionEnvironment(),
			}).allowed ||
			env.rootEnvironment !== plan.rootEnvironment ||
			env.webEnvironment !== plan.webEnvironment ||
			findInstalledDependencyLockfileMismatches(isolated.path).length
		)
			throw new Error("隔离环境不匹配");
	};
	let result: T;
	try {
		verify();
		result = await run(isolated.path);
		verify();
	} finally {
		isolated.remove();
	}
	if (existsSync(isolated.path)) throw new Error("临时工作树未清理");
	return result;
}

async function probe(
	root: string,
	plan: HandbackPlan,
	commit: string,
	file: string,
	signal: AbortSignal,
	segments: HandbackSegment[],
	existing: HandbackSegment[] = [],
) {
	await triageFailingTestFilesTwoOfTwo({
		worktreePath: root,
		failingTestFiles: [file],
		isolatedRunner: async ({ attemptNumber }) => {
			const prior = existing[attemptNumber - 1];
			if (prior) return { passed: prior.exitCode === 0, errorExcerpt: null };
			signal.throwIfAborted();
			const segment = await withIsolatedCandidate(root, plan, commit, (path) => runFiles(path, [file], signal));
			segments.push(segment);
			return {
				passed: segment.exitCode === 0,
				errorExcerpt: null,
				infraOrSignalFailure: !!segment.signal || !segment.files,
			};
		},
	});
}

export function collectionReceipt(
	plan: HandbackPlan,
	evidence: Observations,
	digest: string,
	originalExitCode: number,
) {
	const preview = previewHandback(plan, evidence, Date.now(), null);
	const { disposition, reason, trackingMarker } = preview;
	return {
		digest,
		...(plan.operationId ? { disposition, reason, trackingMarker } : preview),
		originalExitCode,
		retryCollection: isInterruptedCollectionOnly(evidence),
	};
}

function writeReceipt(plan: HandbackPlan, evidence: Observations, digest: string, originalExitCode: number) {
	process.stdout.write(`\n${JSON.stringify(collectionReceipt(plan, evidence, digest, originalExitCode))}\n`);
}

async function main([mode, source, ...args]: string[]) {
	const root = process.cwd();
	const dir = join(runReadOnlyGit(root, ["rev-parse", "--absolute-git-dir"]).trim(), "handback-assessments");
	if (mode === "revoke" || mode === "recheck" || mode === "complete") {
		if (!/^[a-f0-9]{64}$/u.test(source) || args.length) throw new Error("请提供原始证据摘要");
		if (mode === "revoke") return revokeHandback(dir, source);
		const record = readObservations(dir, source);
		const evidence = record.evidence;
		const recompute = () =>
			record.plan.operationId
				? freezeOperationPlan(
						root,
						record.source,
						record.plan.operationId,
						process.env.KANBAN_TASK_ID ?? "",
						"recheck",
					)
				: freezePlan(
						root,
						record.source,
						record.flags,
						record.source === "candidate" && evidence.exitCode === 0 ? "diagnostic_pass" : "start",
					);
		const plan = await recompute();
		if (
			evidence.planDigest !== evidenceDigest(plan) ||
			record.subject !== handbackSubject(plan) ||
			findInstalledDependencyLockfileMismatches(root).length
		)
			throw new Error("候选或环境已变化");
		if (mode === "complete") {
			const lock = await acquireSqliteKernelLock(join(dir, `${record.subject}.sqlite`));
			if (!lock.acquired) throw new Error("候选采证中");
			try {
				if (existsSync(join(dir, `${source}.supplement`))) throw new Error("补证机会已用尽");
				const initial = evaluateHandback(plan, evidence, Date.now(), false);
				const packageOnly =
					["strict_checks_passed", "tracking_unconfirmed", "incomplete_coverage"].includes(initial.reason) &&
					!!remainingHandbackCoverage(root, plan, evidence);
				if (!packageOnly && !["missing_probes", "missing_advice", "interrupted"].includes(initial.reason))
					throw new Error("当前结论不可追加补证");
				if (record.source === "train" && evidence.segments.some(isHandbackInterruption))
					throw new Error("列车补验中断且已有真实失败，禁止缩减原计划");
				const controller = new AbortController();
				const cancel = (signal: NodeJS.Signals) => controller.abort(signal);
				process.on("SIGINT", cancel);
				process.on("SIGTERM", cancel);
				const delta: Supplement = { segments: [], probes: [], advice: null };
				let interruption: Error | undefined;
				try {
					await completeEvidence(root, plan, evidence, delta, controller.signal);
					controller.signal.throwIfAborted();
					if (evidence.planDigest !== evidenceDigest(await recompute())) throw new Error("补证期间候选或基线变化");
				} catch (error) {
					interruption = error instanceof Error ? error : new Error(String(error));
					delta.segments.push({
						name: "supplement_interrupted",
						exitCode: 2,
						signal: controller.signal.reason ?? null,
						files: null,
					});
				} finally {
					process.off("SIGINT", cancel);
					process.off("SIGTERM", cancel);
				}
				// 一次补证耗尽后，即使再中断也必须保留已完成探针和新失败，不允许换参数反复抽样。
				process.exitCode = record.originalExitCode;
				try {
					const merged = saveSupplement(dir, source, delta);
					writeReceipt(plan, merged, source, record.originalExitCode);
				} catch (error) {
					if (interruption)
						throw new AggregateError(
							[interruption, error],
							`补证中断（${interruption.message}），记录失败（${String(error)}）`,
						);
					throw error;
				}
				if (interruption) throw new Error(`补证中断且机会已用尽，禁止条件交回（${interruption.message}）`);
			} finally {
				await lock.release();
			}
			return;
		}
		const marker = previewHandback(plan, evidence, Date.now(), null).trackingMarker;
		const tracker = await findTracker(root, marker, plan.binding.baseRef);
		if (evidenceDigest(readObservations(dir, source).evidence) !== evidenceDigest(evidence))
			throw new Error("复核期间证据变化");
		const preview = previewHandback(plan, evidence, Date.now(), tracker);
		if ((preview.decision || preview.disposition === "passed") && !hasCurrentHandbackPackage(root, plan, evidence))
			throw new Error("打包产物已有变化或缺少实跑摘要，请仅补当前专项");
		process.stdout.write(`${JSON.stringify({ ...preview, originalExitCode: record.originalExitCode })}\n`);
		process.exitCode = preview.decision || preview.disposition === "passed" ? 0 : 2;
		return;
	}
	if (!["collect", "plan", "execute"].includes(mode) || (source !== "train" && source !== "candidate"))
		throw new Error(
			"用法：plan train|candidate <操作号>、执行冻结计划、collect train|candidate 或 complete|recheck|revoke <摘要>",
		);
	let plan: HandbackPlan;
	if (mode === "collect") plan = freezePlan(root, source, args);
	else {
		if (args.includes("--require-full") || args.includes("--high-semantic-conflict"))
			throw new Error("严格全量或高语义风险禁止条件交回");
		if (args.length !== (mode === "plan" ? 1 : 2)) throw new Error("须使用原操作和计划");
		const bound = await freezeOperationPlan(root, source, args[0], process.env.KANBAN_TASK_ID ?? "");
		if (mode === "plan") {
			process.stdout.write(`${JSON.stringify({ validationPlan: collectionPlan(bound) })}\n`);
			return;
		}
		if (args[1] !== evidenceDigest(bound)) throw new Error("正式采证计划已变化");
		plan = bound;
	}
	if (findInstalledDependencyLockfileMismatches(root).length) throw new Error("依赖未就绪");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const subject = handbackSubject(plan);
	const lock = await acquireSqliteKernelLock(join(dir, `${subject}.sqlite`));
	if (!lock.acquired) throw new Error("同一候选采证中");
	try {
		requireNewHandback(dir, subject);
		await collect(root, dir, source, mode === "collect" ? args : [], plan);
	} finally {
		await lock.release();
	}
}

// 只在固定基线往后的单链上二分。允许末端的 Remote-first 整合提交，拒绝把分叉历史拉平归因。
export function regressionPath(base: string, head: string, history: string) {
	const commits: string[] = [];
	let previous = base;
	for (const row of history.trim().split("\n")) {
		const [commit, ...parents] = row.split(" ");
		const integration = commit === head && parents.length === 2 && parents[0] === base && parents[1] === previous;
		if (!integration && (parents.length !== 1 || parents[0] !== previous)) return [];
		commits.push(commit);
		previous = commit;
	}
	return previous === head ? commits : [];
}

// 只有固定基线确为前序绿水位、两次对照均通过、候选两次复现同一断言时才给出归因线索。
async function diagnoseRegression(root: string, plan: HandbackPlan, evidence: Observations, signal: AbortSignal) {
	const assessment = evaluateHandback(plan, evidence, Date.now(), false);
	const record = evidence.probes[0];
	const { fixedBaseCommitSha: base, candidateHeadSha: head, baseRef } = plan.binding;
	if (
		!head ||
		!base ||
		assessment.reason !== "deterministic_regression" ||
		assessment.failures.length !== 1 ||
		!record ||
		record.baseline.length !== 2 ||
		record.baseline.some(
			(s) => s.signal || s.exitCode !== 0 || !s.files?.[0]?.passed || s.files[0].passed !== s.files[0].total,
		)
	)
		return;
	const gitCommonDirectory = resolveGitCommonDirectory(root);
	const state = await readPlatformMainlineTrainStateDetailed({
		gitCommonDirectory,
		baseRef,
		platformKey: plan.platformKey,
	});
	const green = state.slot.kind === "valid" ? state.slot.value.watermark : null;
	if (
		state.corruptedReason ||
		green?.lastGreenCommitSha !== base ||
		green.lastGreenTreeOid !== plan.baseTree ||
		green.environmentKeySha256 !== plan.rootEnvironment
	)
		return;
	const commits = regressionPath(
		base,
		head,
		runReadOnlyGit(root, ["rev-list", "--parents", "--topo-order", "--reverse", `${base}..${head}`]),
	);
	if (!commits.length) return;
	const isolated = createTemporaryValidationWorktree(root, gitCommonDirectory, head, "task");
	try {
		const diagnosis = await bisectFirstBadCommitInIsolatedWorktree({
			isolatedWorktreePath: isolated.path,
			batchedCommitShas: commits,
			failingTestFile: record.file,
			isolatedRunner: async ({ worktreePath }) => {
				const env = environments(worktreePath);
				if (env.rootEnvironment !== plan.rootEnvironment || env.webEnvironment !== plan.webEnvironment)
					return { passed: false, errorExcerpt: null, infraOrSignalFailure: true };
				const result = await runFiles(worktreePath, [record.file], signal);
				const observed = result.files?.[0];
				const comparable =
					observed &&
					observed.total === assessment.failures[0].total &&
					(observed.passed === observed.total ||
						evidenceDigest(observed.failures) === evidenceDigest(assessment.failures[0].failures));
				return { passed: result.exitCode === 0, errorExcerpt: null, infraOrSignalFailure: !comparable };
			},
		});
		const firstBad = diagnosis.firstBadCommitSha;
		const owner = firstBad ? attributeCommitToKanbanTask({ repositoryPath: root, commitSha: firstBad }) : null;
		process.stdout.write(
			`${JSON.stringify({ firstBad, taskHint: owner?.attributedTaskId ?? null, steps: diagnosis.steps })}\n`,
		);
	} finally {
		isolated.remove();
	}
}

export function remainingHandbackCoverage(
	root: string,
	plan: HandbackPlan,
	evidence: Observations,
): HandbackCoverage | null {
	const interrupted = evidence.segments.some(isHandbackInterruption);
	const missingPackage = !hasCurrentHandbackPackage(root, plan, evidence);
	if (!interrupted && !missingPackage) return null;
	const completed = new Set(
		evidence.segments
			.filter((segment) => !isHandbackInterruption(segment) && segment.name !== "packaged")
			.flatMap((segment) => segment.files?.map((file) => file.file) ?? []),
	);
	const missingFiles = [...plan.rootFiles, ...plan.webFiles].some((file) => !completed.has(file));
	if (missingFiles && !interrupted) return null;
	if (!missingFiles && !missingPackage) return null;
	const completedStatic = new Set(
		evidence.segments
			.filter((segment) => segment.exitCode === 0 && segment.signal === null && segment.files?.length === 0)
			.map((segment) => segment.name),
	);
	return { completed, completedStatic, rootFiles: plan.rootFiles, webFiles: plan.webFiles, segments: [] };
}

async function completeEvidence(
	root: string,
	plan: HandbackPlan,
	evidence: Observations,
	delta: Supplement,
	signal: AbortSignal,
) {
	const { candidateHeadSha, fixedBaseCommitSha } = plan.binding;
	if (!candidateHeadSha || !fixedBaseCommitSha) throw new Error("缺少固定提交");
	const progress = () => evaluateHandback(plan, mergeSupplement(evidence, delta), Date.now(), false);
	const observed = remainingHandbackCoverage(root, plan, evidence);
	if (observed) {
		try {
			const status = await runIncrementalFullCheckCli(
				["--ledger", `handback-${randomUUID()}`, ...(plan.webFiles.length ? [] : ["--skip-web"])],
				observed,
			);
			signal.throwIfAborted();
			if (status !== 0 && !observed.segments.some((s) => s.exitCode !== 0)) throw new Error("补跑未取得可靠结果");
		} finally {
			for (const segment of observed.segments) {
				const repeatedGuard =
					!segment.files?.length &&
					segment.name !== "packaged" &&
					evidence.segments.some((s) => s.name === segment.name && s.exitCode === 0);
				if (!repeatedGuard || segment.exitCode !== 0) delta.segments.push(segment);
			}
		}
	}
	const initial = progress();
	if (initial.reason === "missing_probes" || initial.reason === "interrupted") {
		for (const { file } of initial.failures) {
			const old = evidence.probes.find((p) => p.file === file);
			const item: Observations["probes"][number] = { file, candidate: [], baseline: [] };
			delta.probes.push(item);
			await probe(
				root,
				plan,
				candidateHeadSha,
				file,
				signal,
				item.candidate,
				old?.candidate.filter((s) => !isHandbackInterruption(s)),
			);
			await probe(
				root,
				plan,
				fixedBaseCommitSha,
				file,
				signal,
				item.baseline,
				old?.baseline.filter((s) => !isHandbackInterruption(s)),
			);
		}
	}
	if (progress().reason === "missing_advice")
		delta.advice = await requestHandbackAdvice(
			initial.failures.map((f) => f.file),
			`handback-${evidence.planDigest}`,
		);
}

// 受控中断只允许用同一原件补齐一次。已确认的区间或内容漂移仍使原件失效。
function plannerSignal(error: unknown) {
	if (!(error instanceof Error) || !("signal" in error)) return null;
	return error.signal === "SIGTERM" || error.signal === "SIGINT" || error.signal === "SIGKILL" ? error.signal : null;
}
export function collectionFailureSegment(checkingFinalBinding: boolean, error: unknown, aborted: boolean) {
	const timedOut = error instanceof Error && "code" in error && error.code === "ETIMEDOUT";
	return checkingFinalBinding && !aborted && !timedOut && !plannerSignal(error)
		? "collection_invalidated"
		: "collection_interrupted";
}

async function collect(root: string, dir: string, source: "candidate" | "train", args: string[], plan: HandbackPlan) {
	const evidence: Observations = {
		schemaVersion: 1,
		kind: "handback-observations",
		planDigest: evidenceDigest(plan),
		startedAtMs: Date.now(),
		exitCode: 2,
		segments: [],
		probes: [],
		advice: null,
	};
	const coverage: HandbackCoverage = {
		rootFiles: plan.rootFiles,
		webFiles: plan.webFiles,
		segments: evidence.segments,
	};
	const controller = new AbortController();
	const cancel = (signal: NodeJS.Signals) => controller.abort(signal);
	process.on("SIGINT", cancel);
	process.on("SIGTERM", cancel);
	let checkingFinalBinding = false;
	try {
		const ledger = `handback-${randomUUID()}`;
		if (source === "train") {
			const head = plan.binding.candidateHeadSha;
			if (!head) throw new Error("缺少固定候选");
			const run = (path: string) => supplement(path, plan, evidence.segments, controller.signal);
			evidence.exitCode = hasPackagedDistributionArtifact(root)
				? await withIsolatedCandidate(root, plan, head, run)
				: await run(root);
		} else {
			evidence.exitCode = await runIncrementalFullCheckCli(
				["--ledger", ledger, ...(plan.webFiles.length ? [] : ["--skip-web"])],
				coverage,
			);
		}
		controller.signal.throwIfAborted();
		const delta: Supplement = { segments: [], probes: evidence.probes, advice: null };
		if (evaluateHandback(plan, evidence, Date.now(), false).reason === "missing_probes") {
			await completeEvidence(root, plan, { ...evidence, probes: [] }, delta, controller.signal);
			evidence.advice = delta.advice;
			await diagnoseRegression(root, plan, evidence, controller.signal).catch(() =>
				process.stderr.write("归因证据不足，保持阻断。\n"),
			);
		}
		controller.signal.throwIfAborted();
		const strictResult = !plan.operationId && source === "candidate" && evidence.exitCode === 0;
		if (strictResult) {
			delete plan.train;
			evidence.planDigest = evidenceDigest(plan);
		}
		checkingFinalBinding = true;
		const current = plan.operationId
			? await freezeOperationPlan(root, source, plan.operationId, process.env.KANBAN_TASK_ID ?? "", "recheck")
			: freezePlan(root, source, args, strictResult ? "diagnostic_pass" : "start");
		if (evidence.planDigest !== evidenceDigest(current)) throw new Error("验证期间基线、候选或覆盖范围变化");
	} catch (error) {
		evidence.segments.push({
			name: collectionFailureSegment(checkingFinalBinding, error, controller.signal.aborted),
			exitCode: 2,
			signal: controller.signal.reason ?? plannerSignal(error),
			files: null,
		});
		evidence.exitCode ||= 2;
		throw error;
	} finally {
		process.off("SIGINT", cancel);
		process.off("SIGTERM", cancel);
		const digest = saveObservations(dir, source, args, plan, evidence);
		writeReceipt(plan, evidence, digest, evidence.exitCode);
		process.exitCode = evidence.exitCode;
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	void main(process.argv.slice(2)).catch((error) => {
		process.stderr.write(`交回诊断未完成：${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode ||= 2;
	});
