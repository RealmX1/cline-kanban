import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	computeUnbudgetedSafetyImpactSet,
	readMainlineTestTrainPolicyFromRepo,
} from "../src/mainline-test-train/base-branch-sync-validation-planner";
import type { TrainShadowSelection } from "../src/mainline-test-train/selection-shadow";
import { resolveExplicitNonImportRootTestConsumers } from "../src/validation-cache/non-import-root-test-dependencies";
import { runReadOnlyGit, tryRunReadOnlyGit } from "../src/validation-cache/validation-cache-io";
import { globMatchesRelativePath, selectAffectedIntegrationTests } from "../test/affected-integration-test-mapping";
import {
	buildRootReverseImportIndex,
	DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES,
	planChangedFiles,
} from "./run-affected-checks";

const testFile = /\.(?:test|spec)\.[cm]?[jt]sx?$/iu;
const projectTest = /^(?:test|web-ui\/src)\//u;

/** 只做选择。缺失依赖图的旧边、全局输入和未映射改动单列，不能由空集合推断零风险。 */
export function planTrainShadow(root: string, base: string, baseTree: string, target: string): TrainShadowSelection {
	if (![base, baseTree, target].every((value) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)))
		throw new Error("列车影子选测需要完整对象 ID");
	const git = (...args: string[]) => runReadOnlyGit(root, ["--no-replace-objects", ...args]);
	if (
		git("rev-parse", "HEAD").trim() !== target ||
		git("rev-parse", `${base}^{tree}`).trim() !== baseTree ||
		tryRunReadOnlyGit(root, ["--no-replace-objects", "merge-base", "--is-ancestor", base, target]) === null
	)
		throw new Error("绿灯基线与当前目标不在同一条已核实的提交链上");
	const changed = git("diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", base, target, "--")
		.split("\0")
		.filter(Boolean);
	const files = git("ls-tree", "--name-only", "-r", "-z", target, "--", "test/", "web-ui/src/").split("\0");
	return selectTrainTests(root, changed, files);
}

/** 离线历史回放传目标归档和对应清单，走同一选测逻辑。 */
export function selectTrainTests(root: string, changed: string[], files: readonly string[]): TrainShadowSelection {
	const started = performance.now();
	const cpu = process.cpuUsage();
	const inventory = files.filter((file) => projectTest.test(file) && testFile.test(file));
	const rootFiles = inventory.filter((file) => file.startsWith("test/"));
	const allIntegrationTestFiles = rootFiles.filter((file) => file.endsWith(".integration.test.ts"));
	const webFiles = inventory.filter((file) => file.startsWith("web-ui/"));
	const policy = readMainlineTestTrainPolicyFromRepo(root);
	const reasons: string[] = [];
	if (!policy || !rootFiles.length) reasons.push("policy_or_inventory_unavailable");
	const removedInputs = changed.filter((file) => !existsSync(join(root, file)));
	if (removedInputs.length) reasons.push("removed_input");
	const index = buildRootReverseImportIndex(root);
	const plan = planChangedFiles(
		root,
		changed,
		policy?.tier1MaxAffectedPrecommitFiles ?? DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES,
		index,
	);
	// Web 有运行时影响时保留整套 Web。这里不载入 Vite 配置、不执行候选代码。
	const includeWeb = plan.webTestMode !== "skip" || changed.some((file) => file.startsWith("web-ui/"));
	if (includeWeb && !webFiles.length) reasons.push("web_inventory_unavailable");
	const impact = computeUnbudgetedSafetyImpactSet(
		{ ...plan, enumeratedWebTests: includeWeb ? webFiles : [] },
		{ allLiveRootTestFiles: rootFiles, repositoryRootPath: root },
	);
	reasons.push(...impact.unknownReasons);
	// 预算前的受影响集合覆盖 precommit 和映射到的 integration；另补转递导入发现的集成用例。
	const reachable = new Set(changed);
	for (const file of reachable) {
		for (const consumer of index.reverseDependenciesByTarget.get(file) ?? []) reachable.add(consumer);
	}
	const guards = changed.some((file) =>
		policy?.contractFastGatePathGlobs?.some((glob) => globMatchesRelativePath(glob, file)),
	)
		? (policy?.contractFastGateRequiredTests ?? [])
		: [];
	const selected = new Set([...impact.allImpactedTestFiles, ...guards]);
	if (guards.some((file) => !inventory.includes(file))) reasons.push("contract_guard_not_found");
	if (plan.highBlastRadiusMatches.length) reasons.push("broad_impact");
	const unrecognizedInputs = new Set(
		changed.filter((file) => impact.unknownReasons.includes(`unmapped_or_outside_known_roots:${file}`)),
	);
	// 纯静态契约扫描等附带检查不能证明有真正的消费者。
	for (const file of plan.rootRelatedInputFiles) {
		if (
			testFile.test(file) ||
			index.reverseDependenciesByTarget.has(file) ||
			plan.webRelatedInputFiles.includes(`../${file}`) ||
			resolveExplicitNonImportRootTestConsumers({ changedFile: file }).coveringTestFiles.some((test) =>
				inventory.includes(test),
			) ||
			selectAffectedIntegrationTests({ changedFiles: [file], allIntegrationTestFiles }).selectedFiles.length
		)
			continue;
		unrecognizedInputs.add(file);
	}
	if (unrecognizedInputs.size) reasons.push("unknown_consumers");
	const usage = process.cpuUsage(cpu);
	return {
		changed,
		guards,
		removedInputs,
		unrecognizedInputs: [...unrecognizedInputs].sort(),
		// 记录同一输入在日常预算下会被截断的范围，这些文件仍计入本次影子集合。
		tier1BudgetOverflow: [
			...new Set([...plan.truncatedPrecommitOverflowFiles, ...plan.truncatedIntegrationOverflowFiles]),
		]
			.filter((file) => inventory.includes(file))
			.sort(),
		selectionMs: Math.round(performance.now() - started),
		selectionCpuMs: Math.round((usage.user + usage.system) / 1000),
		requiresReview: [...new Set(reasons)].sort(),
		inventorySize: inventory.length,
		selected: inventory.filter((file) => reachable.has(file) || selected.has(file)).sort(),
	};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [, , root, base, baseTree, target] = process.argv;
	process.stdout.write(JSON.stringify(planTrainShadow(root, base, baseTree, target)));
}
