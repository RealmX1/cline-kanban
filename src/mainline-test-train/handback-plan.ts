import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { globMatchesRelativePath } from "../../test/affected-integration-test-mapping";
import { publicMainRef } from "../cross-device-sync/public-first";
import { findInstalledDependencyLockfileMismatches } from "../validation-cache/full-test-suite-host-tool-preflight";
import {
	captureCleanCandidateTreeSnapshot,
	capturePackagedCliSnapshot,
	computeValidationRuntimeEnvironment,
	evaluateSharedValidationReceiptSafetyGate,
	hasPackagedDistributionArtifact,
	rootTestExecutionEnvironment,
} from "../validation-cache/shared-validation-receipt-store";
import { runReadOnlyGit } from "../validation-cache/validation-cache-io";
import type { BaseBranchSyncValidationPlanDecision, HandbackScope } from "./base-branch-sync-validation-planner";
import {
	collectRuntimeLocalImportSpecifiersFromSource,
	mainlineTestTrainPolicyFileSchema,
	resolveLocalImportTarget,
} from "./base-branch-sync-validation-planner";
import { FAILURE_CAPABILITIES, type HandbackPlan, type Observations } from "./handback-assessment";
import { evidenceDigest, isPassedPackagedSegment } from "./handback-evidence";
import { operationId } from "./handback-operation";
import { loadValidationTypeScript } from "./validation-typescript";

// 不能让正在修改的规划器、策略或发布逻辑判定自身可获豁免。先从固定基线读策略，
// 再允许工作树内与之相同的入口列举测试、重算影响集和查询在线列车。
export function checkInputs(root: string, base: string, candidate: string) {
	const git = (root: string, ...args: string[]) => runReadOnlyGit(root, ["--no-replace-objects", ...args]).trimEnd();
	const policyPath = "test/mainline-test-train-policy.json";
	const policy = mainlineTestTrainPolicyFileSchema.parse(JSON.parse(git(root, "show", `${base}:${policyPath}`)));
	const changed = git(root, "diff", "--name-only", "--no-renames", "-z", base, candidate).split("\0").filter(Boolean);
	const protectedPaths = [
		...(policy.highBlastRadiusPathGlobs ?? []),
		policyPath,
		"grit/**",
		"src/core/cli-process-guards.ts",
		"src/cross-device-sync/**",
		"src/commands/cross-device-sync.ts",
	];
	if (
		!policy.enabled ||
		!policy.highBlastRadiusPathGlobs?.length ||
		!changed.length ||
		changed.some((file) => protectedPaths.some((pattern) => globMatchesRelativePath(pattern, file)))
	)
		throw new Error("验证策略或受保护项有变更，不能条件交回");
	// 复用 Web 依赖分析的值导入解析，限制的是自证资格，不改变普通任务测试路由。
	const ts = loadValidationTypeScript(root);
	const files = new Set(changed);
	const pending = new Set([
		"scripts/run-handback-assessment.ts",
		"scripts/plan-base-branch-sync-validation.ts",
		"test/output-mode/handback-evidence-reporter.ts",
		"web-ui/scripts/list-handback-tests.mjs",
		"vitest.config.ts",
		"web-ui/vitest.config.ts",
		"web-ui/vitest.setup.ts",
		"test/vitest-setup-diagnostic-event-journal-isolation.ts",
		"test/git-repository-mutation-safety/verify-test-git-repository-mutation-safety-policy.ts",
		"test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts",
		"scripts/run-resource-gated-command.ts",
	]);
	for (const file of pending) {
		if (files.has(file)) throw new Error("改动涉及采证的运行时依赖，不能条件交回");
		const absolute = join(root, file);
		if (!existsSync(absolute)) continue;
		for (const spec of collectRuntimeLocalImportSpecifiersFromSource(file, readFileSync(absolute, "utf8"), ts)) {
			const dep =
				resolveLocalImportTarget(file, spec, root) ??
				[".js", ".mjs", ".cjs"].map((ext) => resolveLocalImportTarget(file, spec + ext, root)).find(Boolean);
			if (dep) pending.add(dep);
		}
	}
}

export function environments(root: string) {
	const runtime = computeValidationRuntimeEnvironment(root, { dependencyScope: "root" });
	return {
		rootEnvironment: runtime.environmentKeySha256,
		platformKey: runtime.platformKey,
		webEnvironment: computeValidationRuntimeEnvironment(root, { dependencyScope: "web" }).environmentKeySha256,
	};
}

export function hasRequiredWebInventory(scope: HandbackScope, webRuntimeAffected: boolean) {
	return (
		scope.allWebTests.length > 0 ||
		(!webRuntimeAffected && !scope.requiredAffectedTests.some((file) => file.startsWith("web-ui/")))
	);
}

/** 计划只冻结打包态义务。实际产物可能在排队时更新，临交回对照获槽后真正运行的那一份。 */
export function hasCurrentHandbackPackage(root: string, plan: HandbackPlan, evidence: Observations) {
	if (!plan.packaged) return true;
	const matches = evidence.segments.filter((segment) => segment.name === "packaged");
	const [segment] = matches;
	return (
		matches.length === 1 &&
		isPassedPackagedSegment(segment) &&
		!!segment.packagedCliSha256 &&
		capturePackagedCliSnapshot(root)?.sha256 === segment.packagedCliSha256
	);
}

export function freezePlan(
	root: string,
	source: "train" | "candidate",
	flags: string[],
	phase: "start" | "recheck" | "diagnostic_pass" = "start",
): HandbackPlan {
	if (
		flags.some(
			(f) =>
				!["--require-full", "--high-semantic-conflict"].includes(f) &&
				!/^--base-ref=[a-zA-Z0-9][a-zA-Z0-9_./-]*$/u.test(f),
		)
	)
		throw new Error("仅允许传入原始基线、全量及语义约束");
	const env = rootTestExecutionEnvironment();
	const safety = evaluateSharedValidationReceiptSafetyGate({ suiteScope: "root-tests", repositoryPath: root, env });
	if (!safety.allowed && safety.reason !== "packaged_dist_present") throw new Error("交回采证环境不适用");
	const snapshot = captureCleanCandidateTreeSnapshot(root);
	const decision: BaseBranchSyncValidationPlanDecision & {
		handbackScope: HandbackScope;
		handbackInventory: { allRoot: string[]; inactiveIntegrations: string[] };
	} = JSON.parse(
		execFileSync(
			process.execPath,
			["--import", "tsx", "scripts/plan-base-branch-sync-validation.ts", "--json", "--handback-scope", ...flags],
			{ cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 150_000, env },
		),
	);
	const { handbackScope: scope, conditionalValidationPreview: train } = decision;
	const binding = decision.validationPlan.candidateBinding;
	if (phase === "diagnostic_pass" && source === "candidate")
		scope.blockers = scope.blockers.filter((reason) => reason !== "unresolved_train_failure");
	if (
		!binding.fixedBaseCommitSha ||
		binding.candidateHeadSha !== snapshot.commitSha ||
		binding.candidateTreeOid !== snapshot.treeOid ||
		binding.worktreeDirty ||
		!scope ||
		!hasRequiredWebInventory(scope, decision.webRuntimeAffected) ||
		scope.blockers.length ||
		scope.unknownReasons.length ||
		(phase === "start" && decision.route !== "inline_full_before_handback") ||
		(source === "train" && !train)
	) {
		throw new Error(
			`无可评估范围，沿用原验证计划 ${[...(scope?.blockers ?? []), ...(scope?.unknownReasons ?? [])].join(",")}`,
		);
	}
	runReadOnlyGit(root, ["merge-base", "--is-ancestor", binding.fixedBaseCommitSha, "HEAD"]);
	const baseTree = runReadOnlyGit(root, ["rev-parse", `${binding.fixedBaseCommitSha}^{tree}`]).trim();
	const { allRoot, inactiveIntegrations } = decision.handbackInventory;
	if (scope.requiredAffectedTests.some((f) => !allRoot.includes(f) && !scope.allWebTests.includes(f)))
		throw new Error("存在无法核实的必跑文件");
	const rootFiles = source === "train" ? scope.requiredAffectedTests.filter((f) => !f.startsWith("web-ui/")) : allRoot;
	const webFiles =
		source === "train"
			? scope.requiredAffectedTests.filter((f) => f.startsWith("web-ui/"))
			: decision.webRuntimeAffected
				? scope.allWebTests
				: [];
	return {
		source,
		inactiveIntegrations,
		binding,
		scope,
		...environments(root),
		manifest: snapshot.contentManifestSha256,
		baseTree,
		rootFiles,
		webFiles,
		packaged: source === "candidate" && hasPackagedDistributionArtifact(root),
		...(train && phase !== "diagnostic_pass" ? { train } : {}),
	};
}

// 诊断计划没有操作身份。正式命令在启动前冻结计划及所需能力，完成后不能补签。
export async function freezeOperationPlan(
	root: string,
	source: "train" | "candidate",
	op: string,
	taskId: string,
	phase: "start" | "recheck" = "start",
) {
	operationId.parse(op);
	if (!taskId) throw new Error("正式采证必须绑定任务");
	if (findInstalledDependencyLockfileMismatches(root).length) throw new Error("依赖未就绪");
	const ref = (await publicMainRef(root)) ?? "refs/heads/main";
	const heads = () => runReadOnlyGit(root, ["--no-replace-objects", "rev-parse", ref, "HEAD"]).trim().split("\n");
	const [base, head] = heads();
	checkInputs(root, base, head);
	const plan = freezePlan(root, source, [], phase);
	const [currentBase, currentHead] = heads();
	if (
		plan.binding.baseRef !== "main" ||
		plan.binding.fixedBaseCommitSha !== base ||
		plan.binding.candidateHeadSha !== head ||
		currentHead !== head ||
		currentBase !== base
	)
		throw new Error("采证计划与实际固定基线或候选不符");
	return { ...plan, source, taskId, operationId: op };
}

export type OperationPlan = Awaited<ReturnType<typeof freezeOperationPlan>>;

export function collectionPlan(plan: OperationPlan, node = process.execPath) {
	const { source, operationId, taskId } = plan;
	const planDigest = evidenceDigest(plan);
	return {
		schemaVersion: 2,
		requiredExecutorCapabilities: [
			...(plan.train ? [FAILURE_CAPABILITIES[0]] : []),
			...(source === "candidate" ? [FAILURE_CAPABILITIES[1]] : []),
		],
		candidateBinding: plan.binding,
		handbackAssessment: { operationId, taskId, source, planDigest },
		commands: [
			{
				name: "handback-assessment",
				argv: [
					node,
					"--import",
					"tsx",
					"scripts/run-handback-assessment.ts",
					"execute",
					source,
					operationId,
					planDigest,
				],
				coverage: ["handback-assessment"],
			},
		],
	};
}
