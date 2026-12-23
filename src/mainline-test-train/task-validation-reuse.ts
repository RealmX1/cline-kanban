// 执行器负责核验命令、日志、内容、进程组和跨操作失败历史。项目端独立核对候选、
// 原件归属、任务差异和环境。这里只裁决剩余验证义务，不签发任何通过或发布证明。

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { type DomainIntegrationTestRule, globMatchesRelativePath } from "../../test/affected-integration-test-mapping";
import { DIST_TRIGGERED_RUNTIME_TEST } from "../../test/runtime-integration-serial-files";
import { publicMainRef } from "../cross-device-sync/public-first";
import { findInstalledDependencyLockfileMismatches } from "../validation-cache/full-test-suite-host-tool-preflight";
import {
	capturePackagedCliSnapshot,
	computeValidationRuntimeEnvironment,
	hasPackagedDistributionArtifact,
} from "../validation-cache/shared-validation-receipt-store";
import { runReadOnlyGit } from "../validation-cache/validation-cache-io";
import { classifyValidationInputChange } from "../validation-cache/validation-input-change";
import {
	type DevelopmentValidation,
	developmentValidationSchema,
	findDevelopmentValidation,
	prepareDevelopmentFailureRecheck,
	prepareDevelopmentValidationRecheck,
	readDevelopmentFailedTests,
	readDevelopmentFailureDigests,
} from "./development-validation";
import {
	artifactExists,
	assertActive,
	hash,
	oid,
	operationId,
	readArtifact,
	readOperation,
	sha,
	snapshot,
	verifyOperation,
} from "./handback-operation";
import { prepareWorkHistory, prepareWorkLogs } from "./task-validation-publication";
import { prepareWorkReceipts, verifyHistoricalWorkReceipts } from "./task-validation-receipts";
import {
	checkRecords,
	type PriorFull,
	priorFull,
	type SharedAnchor,
	sharedAnchor,
	TASK_VALIDATION_CAPABILITY,
	testPath,
	WORK_VALIDATION_CAPABILITY,
	type WorkRecovery,
	workRecovery,
} from "./task-validation-records";
export { TASK_VALIDATION_CAPABILITY, WORK_VALIDATION_CAPABILITY };

export const workReview = z.strictObject({
	reviewedTree: oid,
	action: z.enum(["reuse", "targeted", "affected", "full"]),
	reason: z.string().trim().min(1).max(500).optional(),
	mechanical: z.literal(true).optional(),
	// 不由提交数量决定版本边界。复核者需明确声明，且须完成新的一轮主要验证。
	newVersion: z.boolean().optional(),
	inputs: z
		.array(
			z
				.string()
				.min(1)
				.refine((path) => !path.startsWith("/") && !path.includes("\0") && !path.split("/").includes("..")),
		)
		.optional(),
});

export interface TaskWork {
	version: string;
	netDeltaSha256: string;
	rootEnvironmentSha256: string;
	relationship: "initial" | "unchanged" | "integrated" | "mechanical" | "changed" | "rewritten";
	changedTaskPaths: string[];
	incrementalPaths: string[];
	integrationInputs: string[];
	reviewedThrough?: Snapshot;
	invalidatedTests: string[];
	reviewReason?: string;
	overlap: string[];
	validationInputs: { path: string; kind: string; changedTests?: string[] }[];
	lint: boolean;
	typecheck?: boolean;
	currentChecks?: string[];
	requireWebRecovery?: boolean;
	requireWebTypecheck?: boolean;
	priorConflictValidated?: boolean;
	scope: "review_only" | "targeted" | "affected" | "full";
	trigger: "agent" | "policy";
}

// 这些输入只影响历史全量的可比性，不决定首次验证强度。
const validationInputs = [
	"biome.json",
	"grit/**",
	"scripts/run-affected-checks.ts",
	"scripts/run-incremental-full-check.ts",
	"scripts/run-resource-gated-command.ts",
	"scripts/train-profile.ts",
	"scripts/train-vitest-reporter.ts",
	"scripts/run-sync-tier1-with-contract-guards.ts",
	"scripts/plan-base-branch-sync-validation.ts",
	"test/git-repository-mutation-safety/**",
	"test/vitest-setup*.ts",
	"test/affected-integration-test-mapping.ts",
	"test/runtime-integration-serial-files.ts",
	"test/utilities/host-test-resource-concurrency-gate.ts",
	"test/mainline-test-train-policy.json",
	"web-ui/vite.config.ts",
	"package.json",
	"package-lock.json",
	"vitest.*",
	"tsconfig*.json",
	"web-ui/package.json",
	"web-ui/package-lock.json",
	"web-ui/vitest.*",
	"web-ui/tsconfig*.json",
];
const originalContext = snapshot.extend({
	schemaVersion: z.literal(1),
	capability: z.literal(TASK_VALIDATION_CAPABILITY),
	taskId: z.string().min(1),
	operationId,
	history: z.enum(["clear", "failed", "interrupted", "unknown", "revoked"]),
	review: z.strictObject({ candidate: oid, reason: z.string().trim().min(1).max(500) }).optional(),
	priorFull: priorFull.optional(),
	// 仅接收执行器已核验的本轮语义复核，禁止将用户要求或当前风险从旧证据推断出来。
	integration: z.strictObject({ reviewedTree: oid, tests: z.array(testPath).max(100) }).optional(),
});
function sharedCoverage(proof: SharedAnchor) {
	const suites = new Set(proof.receipts.map((r) => r.suite));
	if (!suites.has("check:full") && !(suites.has("lint") && suites.has("typecheck") && suites.has("root-tests")))
		throw new Error("缺少已验证的完整根套件");
	return [
		"lint",
		"typecheck",
		"root-full-tests",
		...(suites.has("web:typecheck") ? ["web:typecheck"] : []),
		...(suites.has("web:test") ? ["web:test:full"] : []),
	];
}
export function workValidationEnabled() {
	return process.env.CLINE_TASK_VALIDATION_WORK !== "off";
}
const workContext = originalContext.omit({ priorFull: true, integration: true }).extend({
	schemaVersion: z.literal(2),
	capability: z.literal(WORK_VALIDATION_CAPABILITY),
	priorValidation: priorFull.optional(),
	supplements: z.array(priorFull).optional(),
	development: snapshot.optional(),
	developmentProof: developmentValidationSchema.optional(),
	shared: sharedAnchor.optional(),
	discover: z.literal(true).optional(),
	replacement: sha.optional(),
	historyTrees: z.array(oid).optional(),
	recovery: workRecovery.optional(),
	priorConflictValidated: z.literal(true).optional(),
	recoveries: z.array(priorFull).optional(),
	currentChecks: z.array(z.enum(["lint", "typecheck", "web:typecheck"])).optional(),
	failureReference: z.string().optional(),
	integration: workReview.extend({ tests: z.array(testPath) }).optional(),
});
const contextSchema = z.discriminatedUnion("capability", [originalContext, workContext]);
type Snapshot = z.infer<typeof snapshot>;

export interface TaskValidationAssessment {
	context: string;
	snapshot: Snapshot;
	environmentSha256: string;
	policySha256: string;
	review?: { candidate: string; reason: string };
	priorFull?: PriorFull;
	priorValidation?: PriorFull;
	supplements?: PriorFull[];
	development?: DevelopmentValidation;
	shared?: SharedAnchor;
	packagedCliSha256?: string;
	historical?: Array<{ tree: string; manifest: string; commit: string }>;
	discoveryOnly?: true;
	historyTrees?: string[];
	recovery?: WorkRecovery;
	retryTests?: string[];
	recoveries?: PriorFull[];
	disposed?: string[];
	failureReference?: string;
	priorTests?: string[];
	work?: TaskWork;
	outcome: "initial" | "revalidate" | "reuse";
	reason: string;
	supplementalTests: string[];
	priorCoverage?: string[];
	testedSnapshot?: Snapshot;
}

function git(root: string, ...args: string[]) {
	return runReadOnlyGit(root, ["--no-replace-objects", ...args]).trimEnd();
}

// 同文件不同段会改变两端 blob。只对同模式普通文件重放 Git 内置的文本三方合并，
// --stdout 不写对象或工作树，也不运行仓库里的自定义合并驱动。无此能力或冲突时重判。
function sameTaskDelta(root: string, old: Snapshot, now: Snapshot) {
	const delta = (pair: Snapshot) =>
		git(
			root,
			"diff",
			"--raw",
			"-z",
			"--no-renames",
			"--no-abbrev",
			"--ignore-submodules=none",
			pair.base,
			pair.candidate,
		);
	const before = delta(old);
	const after = delta(now);
	if (!before || before.includes("\uFFFD") || after.includes("\uFFFD")) return false;
	if (before === after) return true;
	const previous = before.split("\0");
	const current = after.split("\0");
	if (previous.length !== current.length) return false;
	const modified = /^:(100644|100755) \1 ([0-9a-f]{40}) ([0-9a-f]{40}) M$/u;
	for (let index = 0; index + 1 < previous.length; index += 2) {
		if (previous[index + 1] !== current[index + 1]) return false;
		if (previous[index] === current[index]) continue;
		const original = modified.exec(previous[index]);
		const merged = modified.exec(current[index]);
		if (!original || !merged || original[1] !== merged[1] || original[2] === merged[2]) return false;
		try {
			const expected = runReadOnlyGit(root, [
				"--no-replace-objects",
				"merge-file",
				"--stdout",
				"--object-id",
				merged[2],
				original[2],
				original[3],
			]);
			if (
				expected.includes("\uFFFD") ||
				expected !== runReadOnlyGit(root, ["--no-replace-objects", "cat-file", "blob", merged[3]])
			)
				return false;
		} catch {
			return false;
		}
	}
	return true;
}

// Remote-first 只吸收的每一跳均为 [新的主线, 上一候选]。同时核对实际路径、模式、
// 新旧 blob，不能仅凭 patch-id、合并提交说明或没有文本冲突推定任务版本未变。
function taskDeltaChanged(root: string, old: Snapshot, now: Snapshot) {
	if (old.base === now.base) return old.candidate !== now.candidate || old.tree !== now.tree;
	if (git(root, "rev-parse", `${old.candidate}^{tree}`) !== old.tree) return true;
	const ancestor = (a: string, b: string) => git(root, "merge-base", a, b) === a;
	if (!ancestor(old.base, old.candidate) || !ancestor(old.base, now.base)) return true;
	const chain = git(root, "rev-list", "--topo-order", "--parents", now.candidate, `^${now.base}`, `^${old.candidate}`);
	let expected = now.candidate;
	let base = now.base;
	for (const row of chain.split("\n")) {
		const [head, first, second, extra] = row.split(" ");
		if (head !== expected || !first || !second || extra || !ancestor(first, base)) return true;
		if (head === now.candidate && first !== now.base) return true;
		expected = second;
		base = first;
	}
	if (expected !== old.candidate || !ancestor(old.base, base)) return true;
	return !sameTaskDelta(root, old, now);
}

function delta(root: string, pair: Snapshot) {
	const raw = git(
		root,
		"diff",
		"--raw",
		"-z",
		"--no-renames",
		"--no-abbrev",
		"--ignore-submodules=none",
		pair.base,
		pair.candidate,
	);
	if (!raw || raw.includes("\uFFFD")) throw new Error("任务净改动为空或路径无法辨认");
	const items = raw.split("\0");
	const paths = new Map<string, string>();
	for (let index = 0; index + 1 < items.length; index += 2) paths.set(items[index + 1], items[index]);
	return { paths, sha256: hash(raw) };
}

function mapped(rules: DomainIntegrationTestRule[], task: string[], tests: string[]) {
	const result = new Set<string>();
	for (const rule of rules) {
		if (!task.some((path) => rule.sourcePrefixes.some((prefix) => path.startsWith(prefix)))) continue;
		for (const file of tests)
			if (rule.integrationTestGlobs.some((glob) => globMatchesRelativePath(glob, file))) result.add(file);
	}
	return result;
}

// 手工消解冲突可能先形成 [任务, 新主线]，随后由发布器补一层主线在前的合并。
// 只有主线链上的整合可走机械复核。额外的普通提交仍须按累计差异重判。
function integrationHistory(root: string, old: Snapshot, now: Snapshot) {
	if (old.base === now.base) return old.candidate === now.candidate;
	// rev-list 排除了当前主线的所有祖先。逐行只允许一条任务父链，另外一侧
	// 必须属于主线。只读一次主线成员集合，避免每一轮对过去的每次推进另起 Git。
	const rows = git(root, "rev-list", "--topo-order", "--parents", now.candidate, `^${now.base}`, `^${old.candidate}`);
	const upstream = new Set([old.base, ...git(root, "rev-list", now.base, `^${old.base}`).split("\n")]);
	let cursor = now.candidate;
	for (const row of rows.split("\n")) {
		const [head, a, b, extra] = row.split(" ");
		if (head !== cursor || !a || !b || extra || upstream.has(a) === upstream.has(b)) return false;
		cursor = upstream.has(a) ? b : a;
	}
	return cursor === old.candidate;
}

export interface VerifiedSupplement {
	snapshot: Snapshot;
	inputs: Record<string, string[]>;
	coverage: string[];
}

export function compareTaskWork(options: {
	root: string;
	now: Snapshot;
	old?: Snapshot;
	originalScope?: "affected" | "full" | "targeted";
	originalInputs?: Record<string, string[]>;
	supplements?: VerifiedSupplement[];
	rootEnvironmentSha256: string;
	integration?: z.infer<typeof workReview> & { tests: string[] };
	validationInputs: string[];
	incompatible?: string;
}) {
	const { root, old, now, integration, rootEnvironmentSha256 } = options;
	const current = delta(root, now);
	const work: TaskWork = {
		version: current.sha256,
		netDeltaSha256: current.sha256,
		rootEnvironmentSha256,
		relationship: "initial",
		changedTaskPaths: [],
		incrementalPaths: [],
		integrationInputs: [...new Set(integration?.inputs)].sort(),
		reviewReason: integration?.reason,
		invalidatedTests: [],
		overlap: [],
		validationInputs: [],
		lint: false,
		scope: "affected",
		trigger: "policy",
	};
	const supplemental = new Set(integration?.tests);
	if (integration?.newVersion && integration.action === "reuse") throw new Error("重定工作版本须安排主要验证");
	if (integration?.action === "targeted" && !supplemental.size) throw new Error("专项补验需指定测试");
	if (integration?.action === "reuse" && supplemental.size) throw new Error("有补验要求时不能选择仅复核");
	if (integration && (integration.mechanical || integration.action !== "reuse") && !integration.reason)
		throw new Error("请在原语义复核中说明选择范围的依据");
	const result = (scope: TaskWork["scope"], reason: string, trigger: TaskWork["trigger"] = "policy") => ({
		work: {
			...work,
			scope,
			trigger,
			...(scope === "targeted" && (integration?.action === "targeted" || work.relationship === "changed")
				? { lint: true, typecheck: true }
				: {}),
		},
		outcome: !old
			? ("initial" as const)
			: scope === "review_only" || (!integration?.newVersion && scope === "targeted")
				? ("reuse" as const)
				: ("revalidate" as const),
		reason,
		supplementalTests: [...supplemental].sort(),
	});
	if (!old) {
		if (
			integration?.action === "targeted" &&
			[...current.paths.keys()].some((file) =>
				options.validationInputs.some((glob) => globMatchesRelativePath(glob, file)),
			)
		)
			return result("affected", "new_validation_inputs");
		if (integration?.action === "reuse") return result("affected", "no_prior_validation");
		if (integration) return result(integration.action, "initial_review", "agent");
		return result("affected", "no_prior_validation");
	}
	if (
		git(root, "rev-parse", `${old.candidate}^{tree}`) !== old.tree ||
		git(root, "merge-base", old.base, old.candidate) !== old.base
	)
		throw new Error("原候选或基线无法核实");
	const original = delta(root, old);
	const all = [...new Set([...original.paths.keys(), ...current.paths.keys()])];
	work.changedTaskPaths = all.filter((path) => original.paths.get(path) !== current.paths.get(path)).sort();
	const upstream = git(root, "diff", "--name-only", "-z", "--no-renames", old.base, now.base)
		.split("\0")
		.filter(Boolean);
	const touched = new Set(upstream);
	work.overlap = all.filter((path) => touched.has(path)).sort();
	const ancestor = (a: string, b: string) => git(root, "merge-base", a, b) === a;
	const inherited = ancestor(old.base, now.base) && ancestor(old.candidate, now.candidate);
	// 主版本始终用于展示累计变化。最近补验仅回答哪些局部变化已经验证。
	const supplements = options.supplements ?? [];
	let last = old;
	const applicable = new Map<string, { snapshot: Snapshot; paths: string[] }>();
	for (const [test, paths] of Object.entries(options.originalInputs ?? {}))
		applicable.set(test, { snapshot: old, paths });
	if (inherited)
		for (const proof of supplements) {
			const next = proof.snapshot;
			if (
				!ancestor(last.base, next.base) ||
				!ancestor(last.candidate, next.candidate) ||
				!ancestor(next.base, now.base) ||
				!ancestor(next.candidate, now.candidate) ||
				git(root, "rev-parse", `${next.candidate}^{tree}`) !== next.tree ||
				!ancestor(next.base, next.candidate)
			)
				throw new Error("补验与已核实的工作历史不一致");
			for (const [test, paths] of Object.entries(proof.inputs)) applicable.set(test, { snapshot: next, paths });
			last = next;
		}
	if (last !== old) work.reviewedThrough = last;
	const previous = last === old ? original : delta(root, last);
	work.incrementalPaths = [...new Set([...previous.paths.keys(), ...current.paths.keys()])]
		.filter((path) => previous.paths.get(path) !== current.paths.get(path))
		.sort();
	const onlyMerges = inherited && integrationHistory(root, last, now);
	if (!inherited) work.relationship = "rewritten";
	else if (last.candidate === now.candidate && last.base === now.base) work.relationship = "unchanged";
	else if (onlyMerges && sameTaskDelta(root, last, now)) work.relationship = "integrated";
	else if (
		onlyMerges &&
		integration?.mechanical &&
		work.incrementalPaths.length &&
		work.incrementalPaths.every((file) => touched.has(file) && previous.paths.has(file))
	)
		work.relationship = "mechanical";
	else work.relationship = "changed";
	if (now.base !== old.base && !integration) throw new Error("缺少本轮整合语义复核，先补证再规划");
	if (
		work.relationship === "unchanged" &&
		old.candidate === now.candidate &&
		!options.incompatible &&
		integration &&
		((integration.action === "affected" && options.originalScope !== "targeted") ||
			(integration.action === "full" && options.originalScope === "full"))
	) {
		work.version = original.sha256;
		return result("review_only", "same_reviewed_candidate");
	}
	if (work.relationship === "unchanged" && integration?.action === "targeted")
		for (const [test, proof] of applicable) if (proof.snapshot.candidate === now.candidate) supplemental.delete(test);
	if (integration?.action === "full" || integration?.action === "affected")
		return result(integration.action, "review_requested", "agent");
	if (work.relationship === "rewritten") return result("affected", "history_rewritten");
	if (work.relationship === "changed" && integration?.action !== "targeted")
		return result("affected", "cumulative_work_changed");
	if (options.incompatible) return result("affected", options.incompatible);
	if (work.relationship === "changed" && integration?.action === "targeted") {
		const partial =
			integration.inputs?.length && work.incrementalPaths.some((path) => !integration.inputs?.includes(path));
		const accumulated =
			last !== old &&
			[...previous.paths.keys()].some((path) => previous.paths.get(path) !== original.paths.get(path));
		if (partial || (accumulated && integration.newVersion === undefined))
			return result("affected", "cumulative_scope_unconfirmed");
	}

	// 每项只和它自己的最后一次实测比较。只看最近补验会漏掉更早的一项又有输入变化。
	const changedSince = new Map<string, Set<string>>();
	for (const [test, proof] of applicable) {
		let changes = changedSince.get(proof.snapshot.candidate);
		if (!changes) {
			changes = new Set(
				git(root, "diff", "--name-only", "-z", "--no-renames", proof.snapshot.candidate, now.candidate).split("\0"),
			);
			changedSince.set(proof.snapshot.candidate, changes);
		}
		if (!proof.paths.some((path) => changes.has(path))) continue;
		if (!git(root, "ls-files", "-z", "--", test)) return result("affected", "supplement_removed");
		work.invalidatedTests.push(test);
		work.integrationInputs = [...new Set([...work.integrationInputs, ...proof.paths])].sort();
		supplemental.add(test);
	}
	const pendingUpstream =
		last === old
			? upstream
			: git(root, "diff", "--name-only", "-z", "--no-renames", last.base, now.base).split("\0").filter(Boolean);
	const changedInputs = new Set([...pendingUpstream, ...work.incrementalPaths]);
	for (const path of changedInputs) {
		if (!options.validationInputs.some((glob) => globMatchesRelativePath(glob, path))) continue;
		const change = classifyValidationInputChange({
			repositoryRootPath: root,
			handback: true,
			previousRevision: last.candidate,
			currentRevision: now.candidate,
			path,
		});
		// 换组只列出候选。项目规划器再按原实跑、本卡影响与当前环境选择可执行文件。
		work.validationInputs.push({
			path,
			kind: change.kind,
			...(change.kind === "serial_membership" ? { changedTests: change.changedTests } : {}),
		});
		if (change.kind === "static_only") work.lint = true;
		if (change.kind === "conservative") return result("affected", "validation_inputs_changed");
		if (change.kind === "integration_mapping") {
			const tests = git(root, "ls-files", "-z", "--", "test")
				.split("\0")
				.filter((file) => file.endsWith(".integration.test.ts"));
			const before = mapped(change.previousRules, all, tests);
			for (const file of mapped(change.currentRules, all, tests)) if (!before.has(file)) supplemental.add(file);
		}
	}
	if (integration?.newVersion && supplemental.size) return result("targeted", "review_requested", "agent");
	work.version = original.sha256;
	if (integration?.action === "targeted" && !work.integrationInputs.length)
		work.integrationInputs = work.incrementalPaths.filter((path) => current.paths.has(path));
	if (supplemental.size || work.lint)
		return result("targeted", "supplement_required", integration?.tests.length ? "agent" : "policy");
	return result("review_only", "verified_task_work", integration ? "agent" : "policy");
}

export async function assessTaskValidation(
	root: string,
	taskId: string,
	context: string,
): Promise<TaskValidationAssessment> {
	const [op, digest] = z.tuple([operationId, sha]).parse(context.split("/"));
	const dir = join(git(root, "rev-parse", "--absolute-git-dir"), "base-branch-sync", "durable-operations");
	const file = join(dir, op, "handback", digest);
	const input = contextSchema.parse(readArtifact(`${file}.json`, digest));
	const ref = await publicMainRef(root);
	if (!ref || !taskId || input.operationId !== op || input.taskId !== taskId)
		throw new Error("需要同一绑定任务的 Remote-first 操作");
	verifyOperation(dir, op, taskId, root, ref);
	assertActive(file, digest, input.schemaVersion === 2 ? "current-task.json" : "current.json");
	if (input.history !== "clear") throw new Error("历史失败、中断、撤销或缺证须先处置");
	const now = { base: input.base, candidate: input.candidate, tree: input.tree };
	if (
		git(root, "rev-parse", ref, "HEAD", "HEAD^{tree}") !== [now.base, now.candidate, now.tree].join("\n") ||
		git(root, "merge-base", now.base, now.candidate) !== now.base ||
		git(root, "status", "--porcelain", "-uall")
	)
		throw new Error("交回上下文与当前基线或洁净候选不符");
	const policySha256 = hash(readFileSync(join(root, "test/mainline-test-train-policy.json")));
	const environment = computeValidationRuntimeEnvironment(root, { dependencyScope: "web" });
	const environmentSha256 = environment.environmentKeySha256;
	if (input.integration && input.integration.reviewedTree !== now.tree) throw new Error("本轮整合语义复核不匹配");
	const tests = [...new Set(input.integration?.tests)].sort();
	for (const test of tests) {
		const path = join(root, test);
		if (realpathSync(path) !== path || !statSync(path).isFile()) throw new Error("补验目标不可用");
	}
	const common = {
		context,
		snapshot: now,
		environmentSha256,
		policySha256,
		review: input.review,
		priorFull: input.schemaVersion === 1 ? input.priorFull : undefined,
	};
	const result = (outcome: TaskValidationAssessment["outcome"], reason: string): TaskValidationAssessment => ({
		...common,
		outcome,
		reason,
		supplementalTests: tests,
	});
	if (input.schemaVersion === 2) {
		if (!workValidationEnabled()) throw new Error("本机已停用工作资格复用，保留原操作等待恢复");
		const state = readOperation(dir, op, taskId, root, ref);
		if (state.handbackMode !== WORK_VALIDATION_CAPABILITY || state.fixedBaseTip !== now.base)
			throw new Error("执行器未固定当前工作协议或基线");
		const prior = input.priorValidation;
		const readPrior = (proof: PriorFull, supplement = false) =>
			checkRecords(
				join(dir, proof.operationId),
				verifyOperation(dir, proof.operationId, taskId, root, ref),
				taskId,
				root,
				proof,
				true,
				supplement,
			);
		const disposed = new Set<string>();
		for (const resolution of input.recoveries ?? []) {
			const verified = readPrior(resolution);
			const { snapshot, recovery } = verified.tested;
			if (
				!recovery ||
				snapshot.tree !== recovery.reviewedTree ||
				verified.scope === "targeted" ||
				git(root, "merge-base", now.candidate, snapshot.candidate) !== snapshot.candidate
			)
				throw new Error("原失败处置没有对应的主验证");
			for (const key of recovery.failures) disposed.add(key);
		}
		const requested = new Set(input.recovery?.failures);
		let recoverFull = false;
		let recoverWeb = false;
		let recoverWebTypecheck = false;
		const retryTests = new Set<string>();
		if (input.recovery) {
			if (
				input.recovery.reviewedTree !== now.tree ||
				input.discover ||
				input.development ||
				input.developmentProof ||
				input.shared ||
				prior ||
				input.supplements ||
				[...requested].some((key) => disposed.has(key))
			)
				throw new Error("复验须在本轮候选重新执行，不能沿用旧资格");
			const trees = [...new Set([now.tree, ...(input.historyTrees ?? [])])];
			const found = new Set(readDevelopmentFailureDigests(root, taskId, trees));
			for (const test of readDevelopmentFailedTests(root, taskId, trees, requested)) retryTests.add(test);
			for (const key of requested) disposed.add(key);
			prepareWorkHistory(dir, root, taskId, new Set(trees), input.failureReference, {
				digests: disposed,
				candidateTree: now.tree,
				observe(key, command) {
					if (!requested.has(key)) return;
					found.add(key);
					const argv = command?.argv;
					if (!argv || ["check:full", "check:full:incremental", "web:test:full"].includes(argv[2])) {
						recoverFull = true;
						recoverWeb ||=
							!argv ||
							argv[2] === "web:test:full" ||
							(argv[2] === "check:full:incremental" && !argv.includes("--skip-web"));
					}
					if (argv?.[2] === "web:typecheck" || argv?.[2] === "check:full:incremental") recoverWebTypecheck = true;
					if (argv?.[2] === "test:guarded" || argv?.[2] === "sync:tier1-contract-gate") {
						const files = argv.slice(3).filter((file) => testPath.safeParse(file).success);
						if (!files.length && argv[2] === "test:guarded") recoverFull = true;
						for (const file of files) retryTests.add(file);
					}
					if (argv?.[1] === "test") for (const test of argv.slice(3)) retryTests.add(test);
					if (argv?.[2] === "web:test") for (const test of argv.slice(4)) retryTests.add(`web-ui/${test}`);
					for (const test of command?.completionObservation?.failed ?? []) retryTests.add(test);
				},
			});
			if ([...requested].some((key) => !found.has(key))) throw new Error("处置引用必须逐一对应实际失败原件");
			for (const [old, replacements] of Object.entries(input.recovery.replacements ?? {})) {
				if (!retryTests.has(old) || artifactExists(join(root, old)))
					throw new Error("只能替换原失败中已移除的文件");
				retryTests.delete(old);
				for (const replacement of replacements) retryTests.add(replacement);
			}
		}
		const verified = prior && readPrior(prior);
		const tested = verified?.tested;
		const source = input.development;
		let shared = input.shared;
		if ([prior, input.developmentProof, shared].filter(Boolean).length > 1) throw new Error("主验证快照不唯一");
		if (input.discover) {
			if (prior) throw new Error("已经有执行原件");
			const previous = input.developmentProof?.snapshot ?? shared?.snapshot;
			const manifest = input.developmentProof?.contentManifestSha256 ?? shared?.manifest;
			const trees = [now.tree, ...(source ? [source.tree] : []), ...(previous ? [previous.tree] : [])];
			const failures = prepareDevelopmentFailureRecheck(root, taskId, trees, disposed);
			const check = await prepareWorkReceipts(
				root,
				now,
				previous && manifest ? [{ tree: previous.tree, commit: previous.candidate, manifest }] : [],
			);
			let development = input.developmentProof;
			if (shared || development) {
				// 发现阶段允许舍弃过期的成功证明。失败独立复读，规划和发布阶段只认已经固定的原件。
				try {
					if (shared)
						(await verifyHistoricalWorkReceipts(root, shared.snapshot, shared.manifest, shared.receipts))();
					if (development) prepareDevelopmentValidationRecheck(root, taskId, development, disposed)();
				} catch {
					shared = undefined;
					development = undefined;
				}
			} else if (
				check.manifest &&
				["lint", "typecheck", "root-full-tests"].every((key) => check.coverage.includes(key))
			) {
				const receipts = check.receipts
					.filter((item) => item.subtreeScope === "full-tree")
					.map(({ suite, sha256, path }) => ({ suite, sha256, path }));
				shared = sharedAnchor.parse({ snapshot: now, manifest: check.manifest, policySha256, receipts });
				sharedCoverage(shared);
			} else if (source) {
				development = findDevelopmentValidation(root, taskId, source.base, source.candidate, disposed);
				if (development && !isDeepStrictEqual(development.snapshot, source))
					throw new Error("开发证据与原提交不符");
			}
			failures();
			check.verify();
			return { ...result("initial", "discovery"), shared, development, discoveryOnly: true };
		}
		if (shared) (await verifyHistoricalWorkReceipts(root, shared.snapshot, shared.manifest, shared.receipts))();
		const development =
			input.developmentProof ??
			(source && !prior && !shared
				? findDevelopmentValidation(root, taskId, source.base, source.candidate, disposed)
				: undefined);
		if (input.developmentProof) prepareDevelopmentValidationRecheck(root, taskId, input.developmentProof, disposed)();
		if (development && (prior || (source && !isDeepStrictEqual(development.snapshot, source))))
			throw new Error("开发证据与原提交不符");
		const old = tested?.snapshot ?? development?.snapshot ?? shared?.snapshot;
		const historical = verified
			? [verified.historical]
			: old && (development || shared)
				? [
						{
							tree: old.tree,
							commit: old.candidate,
							manifest: (development?.contentManifestSha256 ?? shared?.manifest) as string,
						},
					]
				: [];
		let packaged = verified?.packagedCliSha256;
		const rootEnvironmentSha256 = computeValidationRuntimeEnvironment(root).environmentKeySha256;
		const coverage = new Set(verified?.coverage ?? development?.coverage ?? (shared ? sharedCoverage(shared) : []));
		const priorTests = new Set(verified?.tests ?? development?.tests);
		const seen: PriorFull[] = [];
		let supplementEnvironmentChanged = false;
		const supplements = (input.supplements ?? []).map((proof) => {
			const item = readPrior(proof, true);
			if (
				!old ||
				!isDeepStrictEqual(prior, item.tested.priorValidation) ||
				!isDeepStrictEqual(development, item.tested.development) ||
				!isDeepStrictEqual(shared, item.tested.shared) ||
				!isDeepStrictEqual(seen, item.tested.supplements ?? [])
			)
				throw new Error("补验必须以同一主版本按原顺序追加");
			seen.push(proof);
			const usesWeb = [...item.coverage].some((key) => key.startsWith("web:") || key === "integration-web-tests");
			if (
				usesWeb
					? item.tested.environmentSha256 !== environmentSha256
					: item.tested.work?.rootEnvironmentSha256 !== rootEnvironmentSha256
			)
				supplementEnvironmentChanged = true;
			historical.push(item.historical);
			if (item.packagedCliSha256) packaged = item.packagedCliSha256;
			for (const name of item.coverage) coverage.add(name);
			for (const test of item.tests) priorTests.add(test);
			return { snapshot: item.tested.snapshot, inputs: item.inputs, coverage: [...item.coverage] };
		});
		const needsWeb =
			!tested?.work || [...coverage].some((key) => key.startsWith("web:") || key === "integration-web-tests");
		const comparable =
			environment.rootLockfileSha256 &&
			environment.installedRootDependencyMetadataSha256 &&
			(needsWeb
				? environment.webLockfileSha256 &&
					environment.installedWebDependencyMetadataSha256 &&
					tested?.environmentSha256 === environmentSha256
				: tested?.work?.rootEnvironmentSha256 === rootEnvironmentSha256);
		if (findInstalledDependencyLockfileMismatches(root).length)
			throw new Error("已安装依赖与锁文件不同，修复环境后再判断验证范围");
		prepareDevelopmentFailureRecheck(
			root,
			taskId,
			[
				now.tree,
				...(old ? [old.tree] : []),
				...(input.historyTrees ?? []),
				...supplements.map((item) => item.snapshot.tree),
			],
			disposed,
		);
		const oldPolicy = tested?.policySha256 ?? development?.policySha256 ?? shared?.policySha256;
		const policyChanged =
			old &&
			oldPolicy !== policySha256 &&
			classifyValidationInputChange({
				repositoryRootPath: root,
				previousRevision: old.candidate,
				currentRevision: now.candidate,
				path: "test/mainline-test-train-policy.json",
			}).kind !== "scheduling_only";
		const assessment = compareTaskWork({
			root,
			now,
			old,
			supplements,
			originalScope: verified?.scope ?? (shared ? "full" : "affected"),
			originalInputs: verified?.inputs,
			rootEnvironmentSha256,
			integration: input.integration,
			validationInputs,
			incompatible:
				(tested && !comparable) || supplementEnvironmentChanged || policyChanged
					? "environment_or_policy_changed"
					: undefined,
		});
		if (input.recovery) {
			assessment.work.scope = recoverFull || assessment.work.scope === "full" ? "full" : "affected";
			assessment.work.requireWebRecovery = recoverWeb;
			assessment.work.requireWebTypecheck = recoverWebTypecheck;
			assessment.reason = "reviewed_failure_recheck";
			for (const file of retryTests) {
				const path = join(root, testPath.parse(file));
				if (!artifactExists(path) || realpathSync(path) !== path || !statSync(path).isFile())
					throw new Error(`失败测试 ${file} 不可用，确认重命名或移除后请用 replacements 指定实际替代测试`);
			}
			assessment.supplementalTests = [...new Set([...assessment.supplementalTests, ...retryTests])].sort();
		}
		if (
			input.priorConflictValidated &&
			assessment.outcome === "reuse" &&
			["integrated", "unchanged"].includes(assessment.work.relationship)
		)
			assessment.work.priorConflictValidated = true;
		if (input.currentChecks?.length && (assessment.work.reviewedThrough ?? old)?.tree !== now.tree)
			assessment.work.currentChecks = input.currentChecks;
		const checksPackage =
			assessment.outcome === "reuse" &&
			(coverage.has("root-full-tests") ||
				coverage.has("root-full-tests-incremental") ||
				priorTests.has(DIST_TRIGGERED_RUNTIME_TEST) ||
				development?.deferred.includes(DIST_TRIGGERED_RUNTIME_TEST) ||
				verified?.deferred.includes(DIST_TRIGGERED_RUNTIME_TEST));
		const packagedCliSha256 =
			checksPackage && hasPackagedDistributionArtifact(root) ? capturePackagedCliSnapshot(root)?.sha256 : undefined;
		if (checksPackage && hasPackagedDistributionArtifact(root) && !packagedCliSha256)
			throw new Error("当前打包产物无法核实");
		if (packagedCliSha256 && packaged !== packagedCliSha256) {
			assessment.supplementalTests = [
				...new Set([...assessment.supplementalTests, DIST_TRIGGERED_RUNTIME_TEST]),
			].sort();
			assessment.work.scope = "targeted";
		}
		return {
			...common,
			...assessment,
			shared,
			historical,
			packagedCliSha256,
			priorValidation: prior,
			development,
			historyTrees: input.historyTrees,
			recovery: input.recovery,
			retryTests: input.recovery ? [...retryTests].sort() : undefined,
			recoveries: input.recoveries,
			disposed: disposed.size ? [...disposed].sort() : undefined,
			failureReference: input.failureReference,
			supplements: input.supplements,
			testedSnapshot: old,
			priorTests: old && [...priorTests].sort(),
			priorCoverage: old && [...coverage].sort(),
		};
	}
	const old = input.priorFull;
	if (!old) return result("initial", "no_prior_full");
	const { coverage, tested } = checkRecords(
		join(dir, old.operationId),
		verifyOperation(dir, old.operationId, taskId, root, ref),
		taskId,
		root,
		old,
	);
	if (
		!environment.rootLockfileSha256 ||
		!environment.installedRootDependencyMetadataSha256 ||
		!environment.webLockfileSha256 ||
		!environment.installedWebDependencyMetadataSha256 ||
		tested.environmentSha256 !== environmentSha256 ||
		tested.policySha256 !== policySha256
	)
		return result("revalidate", "environment_or_policy_changed");
	if (taskDeltaChanged(root, tested.snapshot, now)) return result("revalidate", "task_or_merge_changed");
	const changed = git(root, "diff", "--name-only", "-z", "--no-renames", tested.snapshot.base, now.base).split("\0");
	if (changed.some((path) => validationInputs.some((pattern) => globMatchesRelativePath(pattern, path))))
		return result("revalidate", "validation_inputs_changed");
	if (tested.snapshot.base !== now.base && input.integration?.reviewedTree !== now.tree)
		throw new Error("缺少本轮整合语义复核，先补证再规划");
	return {
		...result("reuse", "verified_task_delta"),
		testedSnapshot: tested.snapshot,
		priorCoverage: [...coverage].sort(),
	};
}

// 新协议一经协商，省略引用不能退回到 --validated。远端已包含候选时不调用此门。
export async function prepareUnreferencedPublicationCheck(root: string, taskId: string, candidate: string) {
	const directory = join(git(root, "rev-parse", "--absolute-git-dir"), "base-branch-sync", "durable-operations");
	const tree = oid.parse(git(root, "rev-parse", `${oid.parse(candidate)}^{tree}`));
	const ref = await publicMainRef(root);
	if (!ref) throw new Error("无法核实公开主线");
	const preparedBase = oid.parse(git(root, "rev-parse", ref));
	// 锁外捕获固定区间内的全部任务树，手工解冲突的父序也适用。
	const trees = new Set([
		tree,
		...git(root, "log", "--format=%T", candidate, `^${preparedBase}`).split("\n").filter(Boolean),
	]);
	const failures = prepareDevelopmentFailureRecheck(root, taskId, [...trees]);
	return (base: string, head: string) => {
		if (head !== candidate || base !== preparedBase) throw new Error("发布候选或主线变化");
		failures();
		if (!artifactExists(directory)) return;
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const path = join(directory, entry.name, "operation-state.json");
			if (!artifactExists(path)) continue;
			const state = z
				.object({
					taskId: z.string(),
					worktree: z.string(),
					handbackMode: z.string().optional(),
					status: z.string().optional(),
					publicCandidate: z.string().optional(),

					taskValidationResult: z.object({ testedSnapshot: snapshot.nullish() }).nullish(),
				})
				.parse(readArtifact(path, undefined, 16 * 1024 * 1024));
			if (state.taskId !== taskId || state.worktree !== root || !state.handbackMode) continue;
			if (
				state.publicCandidate === head ||
				state.status !== "COMPLETED" ||
				(state.taskValidationResult?.testedSnapshot && trees.has(state.taskValidationResult.testedSnapshot.tree))
			)
				throw new Error("当前任务已协商交回复核，请从原操作接续并传入对应证明");
		}
		prepareWorkHistory(directory, root, taskId, trees);
	};
}

// 解析 Git 父链放在锁外，确认后锁内只复核同一区间、快照和本机原件。此门只能拒绝，
// 完成当前计划、授权、敏感信息检查和远端 CAS 仍各自独立。
export async function prepareTaskValidationRecheck(
	root: string,
	taskId: string,
	reference: string,
	failureReference?: string,
) {
	const [op, digest, expected] = z.tuple([operationId, sha, sha]).parse(reference.split("/"));
	const assessment = await assessTaskValidation(root, taskId, `${op}/${digest}`);
	if (hash(JSON.stringify(assessment)) !== expected) throw new Error("交回资格已变化，须重新规划");
	const dir = join(git(root, "rev-parse", "--absolute-git-dir"), "base-branch-sync", "durable-operations");
	const file = join(dir, op, "handback", digest);
	const old = assessment.priorValidation ?? assessment.priorFull;
	const ref = await publicMainRef(root);
	if (!ref) throw new Error("项目协议已变化");
	const session = verifyOperation(dir, op, taskId, root, ref);
	if (assessment.failureReference !== failureReference || (failureReference && !failureReference.startsWith(`${op}/`)))
		throw new Error("任务资格与正式失败处置须在同一次发布中复核");
	if (assessment.discoveryOnly) throw new Error("发现阶段不能放行");
	const guards: Array<() => void> = [];
	if (assessment.work) {
		const disposed = new Set(assessment.disposed);
		const trees = new Set([assessment.snapshot.tree, ...(assessment.historyTrees ?? [])]);
		if (assessment.shared)
			guards.push(
				await verifyHistoricalWorkReceipts(
					root,
					assessment.shared.snapshot,
					assessment.shared.manifest,
					assessment.shared.receipts,
				),
			);
		const receiptChecks = await prepareWorkReceipts(root, assessment.snapshot, assessment.historical);
		guards.push(receiptChecks.verify);
		if (assessment.testedSnapshot) trees.add(assessment.testedSnapshot.tree);
		const proofs = [
			...(assessment.priorValidation ? [assessment.priorValidation] : []),
			...(assessment.supplements ?? []),
			...(assessment.recoveries ?? []),
		];
		for (const proof of assessment.recoveries ?? []) {
			guards.push(() =>
				checkRecords(
					join(dir, proof.operationId),
					verifyOperation(dir, proof.operationId, taskId, root, ref),
					taskId,
					root,
					proof,
					true,
				),
			);
		}
		for (const proof of assessment.supplements ?? []) {
			const check = () =>
				checkRecords(
					join(dir, proof.operationId),
					verifyOperation(dir, proof.operationId, taskId, root, ref),
					taskId,
					root,
					proof,
					true,
					true,
				);
			trees.add(check().tested.snapshot.tree);
			guards.push(check);
		}
		if (assessment.development)
			guards.push(prepareDevelopmentValidationRecheck(root, taskId, assessment.development, disposed));
		const getResult = () =>
			z
				.object({
					handbackMode: z.literal(WORK_VALIDATION_CAPABILITY),
					taskValidationResult: z.object({
						planSha256: sha,
						assessmentSha256: z.literal(expected),
						execution: priorFull.optional(),
						validationScope: z.enum(["review_only", "targeted", "affected", "full"]),
					}),
				})
				.parse(readArtifact(join(dir, op, "operation-state.json"))).taskValidationResult;
		const result = getResult();
		const issued = join(dir, op, "handback", `${result.planSha256}.plan`);
		const checkPlan = () => {
			if (!isDeepStrictEqual(getResult(), result) || artifactExists(`${issued}.revoked`))
				throw new Error("本轮验证计划已撤销或改变");
			const plan = z
				.object({
					validationScope: z.literal(result.validationScope),
					taskValidation: z.unknown(),
					requiredExecutorCapabilities: z.tuple([z.literal(WORK_VALIDATION_CAPABILITY)]),
					commands: z.array(z.unknown()),
					obligations: z.object({
						role: z.enum(["primary", "supplement", "review_only"]),
						carried: z.array(z.string()),
					}),
				})
				.parse(readArtifact(`${issued}.json`, result.planSha256));
			if (hash(JSON.stringify(plan.taskValidation)) !== expected) throw new Error("计划与本轮资格不符");
			if (plan.validationScope === "review_only") {
				if (
					plan.commands.length ||
					result.execution ||
					plan.obligations.role !== "review_only" ||
					assessment.outcome !== "reuse" ||
					!assessment.testedSnapshot ||
					!plan.obligations.carried.length
				)
					throw new Error("仅复核缺少原工作证明");
			} else {
				const proof = result.execution;
				if (!proof || proof.operationId !== op || proof.planSha256 !== result.planSha256)
					throw new Error("本轮缺少实际执行证明");
				const run = checkRecords(
					join(dir, op),
					session,
					taskId,
					root,
					proof,
					true,
					plan.obligations.role === "supplement",
				);
				if (
					assessment.recovery &&
					(plan.obligations.role !== "primary" ||
						run.scope === "targeted" ||
						(assessment.work?.scope === "full" && run.scope !== "full") ||
						(assessment.work?.requireWebRecovery && !run.coverage.has("web:test:full")) ||
						(assessment.work?.requireWebTypecheck && !run.coverage.has("web:typecheck")) ||
						assessment.retryTests?.some((file) => !run.tests.includes(file) || run.deferred.includes(file)))
				)
					throw new Error("复验未覆盖已核实的失败范围");
			}
		};
		checkPlan();
		guards.push(checkPlan);
		let packageSha = assessment.packagedCliSha256;
		if (result.execution) {
			const current = checkRecords(
				join(dir, op),
				session,
				taskId,
				root,
				result.execution,
				true,
				result.validationScope === "targeted" && assessment.outcome === "reuse",
			);
			packageSha = current.packagedCliSha256 ?? packageSha;
			if (result.validationScope === "full" && hasPackagedDistributionArtifact(root) && !packageSha)
				throw new Error("本轮全量未能核实打包专项");
		}
		guards.push(() => {
			if (!workValidationEnabled()) throw new Error("工作协议已暂停");
			if (packageSha && capturePackagedCliSnapshot(root)?.sha256 !== packageSha)
				throw new Error("交回前打包产物发生变化");
		});
		if (result.execution) proofs.push(result.execution);
		guards.push(
			prepareWorkHistory(dir, root, taskId, trees, failureReference, {
				digests: disposed,
				candidateTree: assessment.snapshot.tree,
			}),
			prepareDevelopmentFailureRecheck(root, taskId, [...trees], disposed),
		);
		guards.push(await prepareWorkLogs(dir, proofs));
	}
	return (base: string, candidate: string) => {
		if (
			verifyOperation(dir, op, taskId, root, ref) !== session ||
			assessment.snapshot.base !== base ||
			assessment.snapshot.candidate !== candidate ||
			hash(readFileSync(join(root, "test/mainline-test-train-policy.json"))) !== assessment.policySha256 ||
			computeValidationRuntimeEnvironment(root, { dependencyScope: "web" }).environmentKeySha256 !==
				assessment.environmentSha256
		)
			throw new Error("交回区间、环境或策略已变化");
		if (old) {
			const priorDir = join(dir, old.operationId);
			const sessionId = verifyOperation(dir, old.operationId, taskId, root, ref);
			checkRecords(priorDir, sessionId, taskId, root, old, !!assessment.work);
		}
		for (const recheck of guards) recheck();
		readArtifact(`${file}.json`, digest);
		assertActive(file, digest, assessment.work ? "current-task.json" : "current.json");
	};
}
