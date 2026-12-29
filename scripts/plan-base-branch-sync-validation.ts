import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { publicMainRef } from "../src/cross-device-sync/public-first";
import { readVerifiedConditionalTrainDecision } from "../src/cross-device-sync/train-integration";
import {
	type AffectedChecksJsonPlanInput,
	computePolicySha256,
	computeUnbudgetedSafetyImpactSet,
	type HandbackScope,
	mainlineTestTrainPolicyFileSchema,
	planBaseBranchSyncValidation,
	resolveWebUiRuntimeSharedDependencyGraph,
} from "../src/mainline-test-train/base-branch-sync-validation-planner";
import { effectiveTrainWatermark } from "../src/mainline-test-train/effective-train-watermark";
import { FAILURE_CAPABILITIES } from "../src/mainline-test-train/handback-assessment";
import {
	hasLiveMainlineTrainOrCoordinatorOwner,
	isLaunchdMainlineTrainAgentLoaded,
	resolveCanonicalMainRepositoryRoot,
} from "../src/mainline-test-train/mainline-test-train-debounced-trigger";
import {
	collectPendingFirstParentCoverage,
	computeReverifySnapshotKey,
	deriveMainlineHealthAssessment,
	evaluateStrongFixSignalSinceFailedRun,
	readReverifyBudgetStoreDetailed,
	readTriageReportForRunStrict,
} from "../src/mainline-test-train/mainline-test-train-health-and-reverify";
import {
	inspectLaunchdRuntimeMetadata,
	readMainlineTrainRunTelemetrySidecar,
} from "../src/mainline-test-train/mainline-test-train-telemetry-sidecar";
import { writeMainlineTestTrainWarning } from "../src/mainline-test-train/mainline-test-train-warning";
import { readPlatformMainlineTrainStateDetailed } from "../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	formatNativeRuntimeAbiFailureMessage,
	probeExternalNodeExecutableAbi,
	probeNativeRuntimeAbiCompatibility,
	resolveSiblingNpmPath,
} from "../src/mainline-test-train/native-runtime-abi-guard";
import {
	assessTaskValidation,
	TASK_VALIDATION_CAPABILITY,
	type TaskWork,
	WORK_VALIDATION_CAPABILITY,
	workValidationEnabled,
} from "../src/mainline-test-train/task-validation-reuse";
import {
	readTrainFailureAssessment,
	readTrainFailureExecution,
} from "../src/mainline-test-train/train-failure-assessment";
import { readTrainOutage } from "../src/mainline-test-train/train-supervision";
import {
	findMissingFullTestSuiteHostTools,
	type MissingFullTestSuiteHostTool,
} from "../src/validation-cache/full-test-suite-host-tool-preflight";
import { resolveExplicitNonImportRootTestConsumers } from "../src/validation-cache/non-import-root-test-dependencies";
import {
	computeValidationRuntimeEnvironment,
	resolveGitCommonDirectory,
} from "../src/validation-cache/shared-validation-receipt-store";
import { runReadOnlyGit, writeJsonAtomically } from "../src/validation-cache/validation-cache-io";
import { createTemporaryValidationWorktree } from "../src/validation-cache/validation-worktree";
import { analyzeAlwaysSkippedTestFile, buildRootReverseImportIndex, planChangedFiles } from "./run-affected-checks";

interface PlannerCliArgs {
	help: boolean;
	baseRef: string;
	writePlanPath: string | null;
	ledgerId: string | null;
	npmExecutablePath: string | null;
	repairIncremental: boolean;
	forceNonIncrementalFull: boolean;
	requireFull: boolean;
	highSemanticConflict: boolean;
	allowDeferWhenTrainRed: boolean;
	allowBootstrapTrigger: boolean;
	json: boolean;
	workReviewFrom?: string;
	handbackScope?: boolean;
	handbackContext?: string;
	capabilities?: boolean;
}

const USAGE_TEXT =
	"用法：node --import tsx scripts/plan-base-branch-sync-validation.ts [--base-ref main] [--write-plan <path>] [--ledger <id>] [--npm-executable <path>] [--repair-incremental] [--force-non-incremental-full] [--require-full] [--high-semantic-conflict] [--allow-defer-when-train-red] [--allow-bootstrap-trigger] [--json] [--work-review-from <previous/primary> | --handback-scope | --handback-context <operationId/sha256>] 或单独 --capabilities\n";

function requireNextValue(argv: readonly string[], index: number, flagName: string): string {
	const next = argv[index + 1]?.trim();
	if (!next || next.startsWith("--")) {
		throw new Error(`参数 ${flagName} 缺少必填值`);
	}
	return next;
}

export function parsePlannerCliArgs(argv: readonly string[]): PlannerCliArgs {
	const parsed: PlannerCliArgs = {
		help: false,
		baseRef: "main",
		writePlanPath: null,
		ledgerId: null,
		npmExecutablePath: null,
		repairIncremental: false,
		forceNonIncrementalFull: false,
		requireFull: false,
		highSemanticConflict: false,
		allowDeferWhenTrainRed: false,
		allowBootstrapTrigger: false,
		json: false,
	};

	for (let index = 0; index < argv.length; index++) {
		const token = argv[index];
		if (!token) continue;
		if (token === "--help" || token === "-h") {
			parsed.help = true;
		} else if (token === "--base-ref") {
			parsed.baseRef = requireNextValue(argv, index, "--base-ref");
			index += 1;
		} else if (token.startsWith("--base-ref=")) {
			const val = token.slice("--base-ref=".length).trim();
			if (!val) throw new Error("参数 --base-ref 不能为空");
			parsed.baseRef = val;
		} else if (token === "--write-plan") {
			parsed.writePlanPath = requireNextValue(argv, index, "--write-plan");
			index += 1;
		} else if (token.startsWith("--write-plan=")) {
			const val = token.slice("--write-plan=".length).trim();
			if (!val) throw new Error("参数 --write-plan 不能为空");
			parsed.writePlanPath = val;
		} else if (token === "--ledger") {
			parsed.ledgerId = requireNextValue(argv, index, "--ledger");
			index += 1;
		} else if (token.startsWith("--ledger=")) {
			const val = token.slice("--ledger=".length).trim();
			if (!val) throw new Error("参数 --ledger 不能为空");
			parsed.ledgerId = val;
		} else if (token === "--npm-executable") {
			parsed.npmExecutablePath = requireNextValue(argv, index, "--npm-executable");
			index += 1;
		} else if (token.startsWith("--npm-executable=")) {
			const val = token.slice("--npm-executable=".length).trim();
			if (!val) throw new Error("参数 --npm-executable 不能为空");
			parsed.npmExecutablePath = val;
		} else if (token === "--repair-incremental") {
			parsed.repairIncremental = true;
		} else if (token === "--force-non-incremental-full") {
			parsed.forceNonIncrementalFull = true;
		} else if (token === "--require-full") {
			parsed.requireFull = true;
		} else if (token === "--high-semantic-conflict") {
			parsed.highSemanticConflict = true;
		} else if (token === "--allow-defer-when-train-red") {
			parsed.allowDeferWhenTrainRed = true;
		} else if (token === "--allow-bootstrap-trigger") {
			parsed.allowBootstrapTrigger = true;
		} else if (token === "--capabilities") {
			parsed.capabilities = true;
		} else if (token === "--handback-context" || token.startsWith("--handback-context=")) {
			if (parsed.handbackContext) throw new Error("不能重复指定交回上下文");
			parsed.handbackContext =
				token === "--handback-context"
					? requireNextValue(argv, index++, token)
					: token.slice("--handback-context=".length).trim();
			if (!parsed.handbackContext) throw new Error("交回上下文不能为空");
		} else if (token === "--work-review-from") {
			parsed.workReviewFrom = requireNextValue(argv, index++, token);
		} else if (token === "--handback-scope") {
			parsed.handbackScope = true;
		} else if (token === "--json") {
			parsed.json = true;
		} else {
			throw new Error(`未知或不支持的参数：${token}（如需查看用法请传 --help）`);
		}
	}
	if (
		parsed.workReviewFrom &&
		(argv.length !== 3 || !parsed.json || !/^[0-9a-f]{40}\/[0-9a-f]{40}$/u.test(parsed.workReviewFrom))
	)
		throw new Error("复核提示仅接受 --work-review-from <上次主线/主要验证基线> --json");
	if (parsed.capabilities && argv.length !== 1) throw new Error("能力探测需单独运行");
	if (parsed.handbackContext && (parsed.handbackScope || parsed.baseRef !== "main" || parsed.allowDeferWhenTrainRed))
		throw new Error("交回资格仅适用于 main，不能同时申请失败例外或诊断");
	return parsed;
}

function createCleanGitEnv(): NodeJS.ProcessEnv {
	const cleaned: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (key.startsWith("GIT_")) continue;
		cleaned[key] = value;
	}
	cleaned.GIT_OPTIONAL_LOCKS = "0";
	cleaned.GIT_NO_REPLACE_OBJECTS = "1";
	return cleaned;
}

function runGitCaptureOptional(repoRoot: string, args: readonly string[]): string | null {
	try {
		return execFileSync("git", ["-c", "core.quotePath=false", ...args], {
			cwd: repoRoot,
			env: createCleanGitEnv(),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch {
		return null;
	}
}

function probeWorktreeDirtyStatusStrict(repoRoot: string): {
	dirtyEntries: string[];
	dirtyPaths: string[];
} {
	const raw = execFileSync("git", ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-uall"], {
		cwd: repoRoot,
		env: createCleanGitEnv(),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	const dirtyEntries = raw
		.split(/\r?\n/u)
		.map((line) => line.trimEnd())
		.filter((line) => line.length > 0)
		.sort();
	const dirtyPaths = dirtyEntries
		.filter((line) => line.length >= 4)
		.map((line) => line.slice(3).trim())
		.filter(Boolean)
		.sort();
	return { dirtyEntries, dirtyPaths };
}

interface CandidateSnapshotCapture {
	fixedBaseCommitSha: string | null;
	candidateHeadSha: string | null;
	candidateTreeOid: string | null;
	dirtyEntries: string[];
	dirtyPaths: string[];
	rawPolicyText: string;
	policySha256: string;
}

function collectAllLiveRootTestFiles(repoRoot: string): string[] {
	const testRoot = join(repoRoot, "test");
	const results: string[] = [];
	const walk = (dirPath: string): void => {
		if (!existsSync(dirPath)) return;
		for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			const fullPath = join(dirPath, entry.name);
			if (entry.isDirectory()) walk(fullPath);
			else if (entry.isFile() && /\.test\.ts$/u.test(entry.name)) {
				results.push(relative(repoRoot, fullPath).replaceAll("\\", "/"));
			}
		}
	};
	walk(testRoot);
	return results.sort();
}

async function captureCandidateSnapshot(
	repoRoot: string,
	baseRef: string,
	policyPath: string,
): Promise<CandidateSnapshotCapture> {
	if (!existsSync(policyPath)) {
		throw new Error(`找不到基线列车策略文件：${policyPath}`);
	}
	const rawPolicyText = readFileSync(policyPath, "utf8");
	const policySha256 = computePolicySha256(rawPolicyText);
	const publicRef = await publicMainRef(repoRoot, baseRef);
	const fixedBaseCommitSha = publicRef
		? runGitCaptureOptional(repoRoot, ["rev-parse", "--verify", `${publicRef}^{commit}`])
		: (runGitCaptureOptional(repoRoot, ["rev-parse", "--verify", `refs/heads/${baseRef}^{commit}`]) ??
			runGitCaptureOptional(repoRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`]));
	if (publicRef && !fixedBaseCommitSha) throw new Error("缺少 origin/main 的已核验缓存，请先刷新远端基线。");
	const candidateHeadSha = runGitCaptureOptional(repoRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
	const candidateTreeOid = runGitCaptureOptional(repoRoot, ["rev-parse", "--verify", "HEAD^{tree}"]);
	const { dirtyEntries, dirtyPaths } = probeWorktreeDirtyStatusStrict(repoRoot);
	return {
		fixedBaseCommitSha,
		candidateHeadSha,
		candidateTreeOid,
		dirtyEntries,
		dirtyPaths,
		rawPolicyText,
		policySha256,
	};
}

function assertCandidateSnapshotsMatch(before: CandidateSnapshotCapture, after: CandidateSnapshotCapture): void {
	if (
		before.fixedBaseCommitSha !== after.fixedBaseCommitSha ||
		before.candidateHeadSha !== after.candidateHeadSha ||
		before.candidateTreeOid !== after.candidateTreeOid ||
		before.dirtyEntries.join("\0") !== after.dirtyEntries.join("\0") ||
		before.policySha256 !== after.policySha256
	) {
		throw new Error(
			"工作树状态、策略文件或基准分支在影响面规划期间发生变更（TOCTOU 漂移），拒绝写出失配的 validation-plan，请在稳定候选上重新执行 sync:plan-validation。",
		);
	}
}

function invokeAffectedChecksJsonPlan(repoRoot: string, baseRef: string): AffectedChecksJsonPlanInput {
	// 直接使用当前已通过 ABI 护栏的 process.execPath 调起 scripts/run-affected-checks.ts，
	// 严禁经 npm run 避免横幅污染 stdout JSON，且显式使用真实参数 --base。
	const scriptPath = join(repoRoot, "scripts", "run-affected-checks.ts");
	const stdout = execFileSync(process.execPath, ["--import", "tsx", scriptPath, "--json-plan", "--base", baseRef], {
		cwd: repoRoot,
		env: createCleanGitEnv(),
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	return JSON.parse(stdout) as AffectedChecksJsonPlanInput;
}

export function inlineValidationWait(route: string, missing: MissingFullTestSuiteHostTool[], nowMs = Date.now()) {
	if (route !== "inline_full_before_handback" || missing.length === 0) return null;
	return {
		route: "waiting_for_environment",
		validationPlan: null,
		missingTools: missing.map((tool) => tool.tool),
		detail: "交回前全量检查所需的宿主工具不可用，恢复后请重新规划。",
		retryAfterMs: nowMs + 300_000,
	};
}

// 只在显式请求时执行。失败留在未知态，常规 v1 规划和验证范围不变。
export function hasUnenumeratedWebImpact(
	root: string,
	affected: AffectedChecksJsonPlanInput,
	webRuntimePaths: string[],
) {
	if (affected.webTestMode === "full") return false;
	const inputs = new Set(
		affected.webRelatedInputFiles.map((input) =>
			relative(root, resolve(root, "web-ui", input)).replaceAll("\\", "/"),
		),
	);
	return webRuntimePaths.some((file) => affected.webTestMode === "skip" || !inputs.has(file));
}

export function baselineWebInputs(root: string, inputs: readonly string[], added: Set<string>) {
	return inputs.filter((input) => !added.has(relative(root, resolve(root, "web-ui", input)).replaceAll("\\", "/")));
}

function enumerateWebTests(root: string, base: string, affected: AffectedChecksJsonPlanInput) {
	const script = join(root, "web-ui", "scripts", "list-handback-tests.mjs");
	const files = z.array(z.string().regex(/^web-ui\/src\/(?!.*\.\.\/).+\.test\.tsx?$/u));
	const read = (repo: string, inputs: readonly string[]) =>
		z.strictObject({ all: files.min(1), affected: files }).parse(
			JSON.parse(
				execFileSync(process.execPath, [script, ...inputs], {
					cwd: join(repo, "web-ui"),
					encoding: "utf8",
					timeout: 120_000,
					maxBuffer: 8 * 1024 * 1024,
				}),
			),
		);
	const inputs = affected.webRelatedInputFiles;
	const current = read(root, inputs);
	if (affected.webTestMode === "full") return { ...current, affected: current.all };
	if (!inputs.length) throw new Error("缺少 Web 相关输入");
	const added = new Set(
		runReadOnlyGit(root, ["diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", base, "HEAD"]).split("\0"),
	);
	const baselineInputs = baselineWebInputs(root, inputs, added);
	if (!baselineInputs.length) return current;
	const baseline = createTemporaryValidationWorktree(root, resolveGitCommonDirectory(root), base, "task");
	let previous: typeof current;
	try {
		previous = read(baseline.path, baselineInputs);
	} finally {
		baseline.remove();
	}
	if (existsSync(baseline.path)) throw new Error("隔离树清理失败");
	return { all: current.all, affected: [...new Set([...previous.affected, ...current.affected])].sort() };
}

/** 只给本轮 Agent 阅读的原始关系。预算截断、不确定依赖、无导入的消费者均不能被解释为已验证。 */
export function workReviewImpact(root: string, previous: string, primary: string, base: string, candidate: string) {
	const paths = (a: string, b: string) =>
		runReadOnlyGit(root, ["--no-replace-objects", "diff", "--name-only", "--no-renames", "-z", a, b, "--"])
			.split("\0")
			.filter(Boolean);
	const task = paths(base, candidate);
	const inventory = collectAllLiveRootTestFiles(root);
	const index = buildRootReverseImportIndex(root);
	const affected = (files: string[]) => {
		const plan = planChangedFiles(root, files, null, index);
		const safety = computeUnbudgetedSafetyImpactSet(plan, {
			allLiveRootTestFiles: inventory,
			repositoryRootPath: root,
		});
		const consumers = new Set(files);
		for (const file of consumers)
			for (const importer of index.reverseDependenciesByTarget.get(file) ?? []) consumers.add(importer);
		const unknown = [...safety.unknownReasons];
		if (files.some((path) => !existsSync(join(root, path)))) unknown.push("removed_path");
		if (plan.webTestMode !== "skip") unknown.push("web_scope_not_enumerated");
		return {
			consumers,
			tests: new Set(safety.allImpactedTestFiles),
			unknown,
			overflow: [...plan.truncatedIntegrationOverflowFiles, ...plan.truncatedPrecommitOverflowFiles],
		};
	};
	const local = affected(task);
	const summarize = (files: string[]) => {
		const upstream = affected(files);
		return {
			changedConsumersOfTask: files.filter((path) => local.consumers.has(path)),
			taskConsumersOfUpstream: task.filter((path) => upstream.consumers.has(path)),
			sharedConsumers: [...upstream.consumers].filter((path) => local.consumers.has(path)).sort(),
			sharedTests: [...upstream.tests].filter((path) => local.tests.has(path)).sort(),
			unknown: upstream.unknown,
		};
	};
	const incremental = summarize(paths(previous, base));
	return {
		previewOnly: true,
		base,
		candidate,
		incremental,
		cumulative: primary === previous ? incremental : summarize(paths(primary, base)),
		taskUnknown: local.unknown,
		taskOverflow: local.overflow,
	};
}

// 补测范围取本卡影响或本卡实际执行的文件。全量证明不意味着所有测试都和本卡相关。
// 设施文件只查直接测试消费者及显式映射，不把调度器的所有间接依赖按任务重跑。
export function selectWorkValidationConsumers(
	root: string,
	inputs: TaskWork["validationInputs"],
	relevant: ReadonlySet<string>,
	taskPaths: readonly string[],
	live: ReadonlySet<string>,
) {
	const candidates = new Set<string>();
	const index = buildRootReverseImportIndex(root);
	for (const { path, changedTests } of inputs) {
		const taskInput = taskPaths.includes(path);
		const add = (file: string) => {
			if (live.has(file) && (taskInput || relevant.has(file) || taskPaths.includes(file))) candidates.add(file);
		};
		for (const file of changedTests ?? []) add(file);
		for (const file of index.reverseDependenciesByTarget.get(path) ?? []) add(file);
		for (const file of resolveExplicitNonImportRootTestConsumers({
			changedFile: path,
			allLiveTestFiles: [...live],
			repositoryRootPath: root,
		}).matchedTestFiles)
			add(file);
	}
	const selected: string[] = [];
	const deferred: string[] = [];
	for (const file of [...candidates].sort()) {
		const skip = analyzeAlwaysSkippedTestFile(file, readFileSync(join(root, file), "utf8")).alwaysSkipped;
		(skip ? deferred : selected).push(file);
	}
	return { selected, deferred };
}

async function main(): Promise<void> {
	const args = parsePlannerCliArgs(process.argv.slice(2));
	if (args.capabilities) {
		process.stdout.write(
			`${JSON.stringify({ capabilities: [TASK_VALIDATION_CAPABILITY, ...(workValidationEnabled() ? [WORK_VALIDATION_CAPABILITY] : []), ...FAILURE_CAPABILITIES] })}\n`,
		);
		return;
	}
	if (args.help) {
		process.stdout.write(USAGE_TEXT);
		return;
	}

	const abiProbe = probeNativeRuntimeAbiCompatibility();
	if (!abiProbe.compatible) {
		process.stderr.write(formatNativeRuntimeAbiFailureMessage("sync:plan-validation", abiProbe));
		process.exit(2);
	}

	const repoRoot = realpathSync(runReadOnlyGit(process.cwd(), ["rev-parse", "--show-toplevel"]).trimEnd());
	const policyPath = join(repoRoot, "test", "mainline-test-train-policy.json");

	if (args.workReviewFrom) {
		const [previous, primary] = args.workReviewFrom.split("/");
		const before = await captureCandidateSnapshot(repoRoot, "main", policyPath);
		if (!before.fixedBaseCommitSha || !before.candidateHeadSha || before.dirtyPaths.length)
			throw new Error("复核需固定已提交的候选");
		const result = workReviewImpact(repoRoot, previous, primary, before.fixedBaseCommitSha, before.candidateHeadSha);
		assertCandidateSnapshotsMatch(before, await captureCandidateSnapshot(repoRoot, "main", policyPath));
		process.stdout.write(`${JSON.stringify(result)}\n`);
		return;
	}
	let npmExecutablePath: string;
	if (args.npmExecutablePath) {
		const trimmedNpm = args.npmExecutablePath.trim();
		if (!trimmedNpm.includes("/") && !trimmedNpm.includes("\\")) {
			throw new Error(
				`参数 --npm-executable 必须指定显式的绝对或相对路径（包含路径分隔符），不接受裸命令名：${trimmedNpm}`,
			);
		}
		const resolvedNpmPath = resolve(trimmedNpm);
		if (!existsSync(resolvedNpmPath)) {
			throw new Error(`指定的 --npm-executable 不存在：${resolvedNpmPath}`);
		}
		const siblingNodePath = join(dirname(resolvedNpmPath), process.platform === "win32" ? "node.exe" : "node");
		if (!existsSync(siblingNodePath)) {
			throw new Error(`--npm-executable 同目录下未找到配套 Node 可执行文件：${siblingNodePath}`);
		}
		const externalAbiProbe = probeExternalNodeExecutableAbi(siblingNodePath, repoRoot);
		if (!externalAbiProbe.compatible) {
			process.stderr.write(formatNativeRuntimeAbiFailureMessage("sync:plan-validation", externalAbiProbe));
			process.exit(2);
		}
		npmExecutablePath = resolvedNpmPath;
	} else {
		npmExecutablePath =
			resolveSiblingNpmPath(process.execPath) ||
			join(dirname(process.execPath), process.platform === "win32" ? "npm.cmd" : "npm");
	}

	const gitCommonDirectory = resolveGitCommonDirectory(repoRoot);
	const mainRepositoryRoot = resolveCanonicalMainRepositoryRoot(repoRoot, gitCommonDirectory);
	// 主线健康度与复验预算统一以规范主仓库根计算根/Web 环境指纹，避免仅候选卡改 lockfile 误判主线环境已变化
	const runtimeEnv = computeValidationRuntimeEnvironment(mainRepositoryRoot, { dependencyScope: "root" });

	// 前后双采候选快照（含策略文件 SHA 与完整 porcelain 行），防止规划期间 HEAD/baseRef/工作树/策略切换导致影响面分析失配
	const snapshotBefore = await captureCandidateSnapshot(repoRoot, args.baseRef, policyPath);
	const affectedPlan = invokeAffectedChecksJsonPlan(repoRoot, snapshotBefore.fixedBaseCommitSha ?? args.baseRef);
	let allWebTests: string[] = [];
	const scopeUnknown: string[] = [];
	if (args.handbackScope) {
		if (!args.json || args.writePlanPath) throw new Error("--handback-scope 只用于 --json 诊断");
		const base = snapshotBefore.fixedBaseCommitSha;
		if (!base || snapshotBefore.dirtyPaths.length) scopeUnknown.push("dirty_or_missing_base");
		else if (
			runReadOnlyGit(repoRoot, ["diff", "--no-renames", "--diff-filter=DT", "--name-only", base, "HEAD"]).trim()
		)
			scopeUnknown.push("deleted_or_type_changed_input");
		else if (affectedPlan.webTestMode !== "skip") {
			try {
				const inventory = enumerateWebTests(repoRoot, base, affectedPlan);
				allWebTests = inventory.all;
				affectedPlan.enumeratedWebTests = inventory.affected;
			} catch {
				scopeUnknown.push("web_inventory_unavailable");
			}
		}
	}
	const webRuntimeGraph = resolveWebUiRuntimeSharedDependencyGraph(repoRoot);
	const snapshotAfter = await captureCandidateSnapshot(repoRoot, args.baseRef, policyPath);
	assertCandidateSnapshotsMatch(snapshotBefore, snapshotAfter);

	const policy = mainlineTestTrainPolicyFileSchema.parse(JSON.parse(snapshotAfter.rawPolicyText));
	const policySha256 = snapshotAfter.policySha256;

	const taskValidation = args.handbackContext
		? await assessTaskValidation(repoRoot, process.env.KANBAN_TASK_ID ?? "", args.handbackContext)
		: undefined;
	if (taskValidation?.discoveryOnly) throw new Error("收据发现不能生成交回计划");
	const observedAtMs = Date.now();
	const scope = { baseRef: args.baseRef, platformKey: runtimeEnv.platformKey };
	const target = snapshotAfter.fixedBaseCommitSha;
	// 工作验证不消费列车状态作为放行凭证。不可读的观测保留未知，候选和发布复核仍在外层强制进行。
	async function observeMainline() {
		const detailedState = await readPlatformMainlineTrainStateDetailed({
			gitCommonDirectory,
			baseRef: args.baseRef,
			platformKey: runtimeEnv.platformKey,
		});
		const localWatermark = detailedState.slot.kind === "valid" ? detailedState.slot.value.watermark : null;
		const latestRun = detailedState.latestRun?.kind === "valid" ? detailedState.latestRun.value : null;
		const latestRunTelemetry = latestRun
			? await readMainlineTrainRunTelemetrySidecar({ gitCommonDirectory, runId: latestRun.runId })
			: null;
		const assessment = latestRun ? await readTrainFailureAssessment({ runRecord: latestRun }) : null;
		const latestFailureExecution = latestRun ? await readTrainFailureExecution({ runRecord: latestRun }) : null;
		const latestTriageReport = latestRun ? await readTriageReportForRunStrict(latestRun) : null;
		const [watermark, conditional, trainOutage] = await Promise.all([
			!taskValidation?.work && target && !detailedState.corruptedReason
				? effectiveTrainWatermark({
						...scope,
						repositoryPath: mainRepositoryRoot,
						targetCommitSha: target,
						watermark: localWatermark,
						latestRun,
					})
				: localWatermark,
			!taskValidation?.work && target && !detailedState.corruptedReason
				? readVerifiedConditionalTrainDecision({ ...scope, repoPath: mainRepositoryRoot, targetCommitSha: target })
				: null,
			readTrainOutage({ ...scope, gitCommonDirectory }),
		]);
		// 远端决定不可抹消本机不同失败，迟到的建议不能覆盖后来的严格绿证。
		const verifiedConditionalDecision =
			conditional &&
			(latestRun?.status === "failed" ||
				!watermark ||
				watermark.lastGreenCommitSha !== target ||
				Date.parse(watermark.verifiedAtIso) < conditional.issuedAtMs)
				? conditional
				: null;
		// 私仓核验有网络等待。若此时运行、候选或策略已有变化，拒绝写出旧绑定。
		const refreshed = taskValidation?.work
			? detailedState
			: await readPlatformMainlineTrainStateDetailed({ gitCommonDirectory, ...scope });
		if (JSON.stringify(detailedState) !== JSON.stringify(refreshed))
			throw new Error("核验期间列车状态已更新，请重新规划。");
		assertCandidateSnapshotsMatch(snapshotAfter, await captureCandidateSnapshot(repoRoot, args.baseRef, policyPath));
		const fixedBaseTreeOid = snapshotAfter.fixedBaseCommitSha
			? runGitCaptureOptional(mainRepositoryRoot, [
					"rev-parse",
					"--verify",
					`${snapshotAfter.fixedBaseCommitSha}^{tree}`,
				])
			: null;
		const pendingCoverage = collectPendingFirstParentCoverage({
			repositoryPath: mainRepositoryRoot,
			lastGreenCommitSha: watermark?.lastGreenCommitSha ?? null,
			targetCommitSha: snapshotAfter.fixedBaseCommitSha,
		});
		const fixSignalEvidence =
			latestRun?.status === "failed" && snapshotAfter.fixedBaseCommitSha
				? evaluateStrongFixSignalSinceFailedRun({
						repositoryPath: mainRepositoryRoot,
						failedRun: latestRun,
						targetCommitSha: snapshotAfter.fixedBaseCommitSha,
						currentRootEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
						latestRunTelemetry,
						currentLaunchdRuntime: inspectLaunchdRuntimeMetadata(),
					})
				: null;
		const webRuntimeEnv = existsSync(join(mainRepositoryRoot, "web-ui", "package.json"))
			? computeValidationRuntimeEnvironment(mainRepositoryRoot, { dependencyScope: "web" })
			: null;
		const budgetRead = await readReverifyBudgetStoreDetailed({
			gitCommonDirectory,
			baseRef: args.baseRef,
			platformKey: runtimeEnv.platformKey,
		});
		const budgetKey =
			fixedBaseTreeOid !== null
				? computeReverifySnapshotKey({
						gitCommonDirectory,
						baseRef: args.baseRef,
						platformKey: runtimeEnv.platformKey,
						targetTreeOid: fixedBaseTreeOid,
						rootEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
						webEnvironmentKeySha256: webRuntimeEnv?.environmentKeySha256 ?? null,
					})
				: null;
		const mainlineHealth = deriveMainlineHealthAssessment({
			currentBaseCommitSha: snapshotAfter.fixedBaseCommitSha,
			currentBaseTreeOid: fixedBaseTreeOid,
			watermark,
			latestRun,
			latestRunTelemetry,
			latestTriageReport,
			stateIntegrityCorruptedReason: detailedState.corruptedReason,
			pendingCoverage,
			fixSignalEvidence,
			reverifyBudgetEntry:
				budgetRead.kind === "valid" && budgetKey ? (budgetRead.value.entries[budgetKey] ?? null) : null,
			reverifyBudgetCorrupted: budgetRead.kind === "corrupted",
			redRecoveryPolicy: policy.redRecoveryPolicy,
		});

		const activeTrainLockPresent = hasLiveMainlineTrainOrCoordinatorOwner({
			gitCommonDirectory,
			baseRef: args.baseRef,
			platformKey: runtimeEnv.platformKey,
		});
		const launchdAgentLoaded = isLaunchdMainlineTrainAgentLoaded({
			expectedMainRepositoryRoot: mainRepositoryRoot,
			expectedBaseRef: args.baseRef,
		});

		return {
			watermark,
			latestRun,
			latestTriageReport,
			latestFailureExecution,
			verifiedConditionalDecision,
			mainlineHealth,
			trainOutage,
			activeTrainLockPresent,
			launchdAgentLoaded,
			assessment,
			corruptedReason: detailedState.corruptedReason,
		};
	}
	const {
		watermark,
		latestRun,
		latestTriageReport,
		latestFailureExecution,
		verifiedConditionalDecision,
		mainlineHealth,
		trainOutage,
		activeTrainLockPresent,
		launchdAgentLoaded,
		assessment,
		corruptedReason,
	} = await observeMainline().catch((error: unknown) => {
		if (!taskValidation?.work) throw error;
		return {
			watermark: null,
			latestRun: null,
			latestTriageReport: null,
			latestFailureExecution: null,
			verifiedConditionalDecision: null,
			mainlineHealth: null,
			trainOutage: "integrity" as const,
			activeTrainLockPresent: false,
			launchdAgentLoaded: false,
			assessment: null,
			corruptedReason: "列车观测不可读",
		};
	});

	// 旧协议仅按预算溢出选测。新版另向复核者呈现双方共同影响的范围。
	let mainlineDelta: AffectedChecksJsonPlanInput | undefined;
	let mainlineDeletions = false;
	if (
		taskValidation?.testedSnapshot &&
		(taskValidation.work ||
			affectedPlan.truncatedPrecommitOverflowFiles.length ||
			affectedPlan.truncatedIntegrationOverflowFiles.length)
	) {
		const paths = runReadOnlyGit(repoRoot, [
			"--no-replace-objects",
			"diff",
			"--name-only",
			"--no-renames",
			"-z",
			taskValidation.testedSnapshot.base,
			taskValidation.snapshot.base,
		])
			.split("\0")
			.filter(Boolean);
		mainlineDelta = planChangedFiles(repoRoot, paths);
		mainlineDeletions = !!runReadOnlyGit(repoRoot, [
			"--no-replace-objects",
			"diff",
			"--no-renames",
			"--diff-filter=DT",
			"--name-only",
			"-z",
			taskValidation.testedSnapshot.base,
			taskValidation.snapshot.base,
		]);
	}
	const precisionInputs =
		taskValidation?.work?.validationInputs.filter((change) =>
			["serial_membership", "integration_mapping", "static_only"].includes(change.kind),
		) ?? [];
	const allLiveRootTestFiles = collectAllLiveRootTestFiles(repoRoot);
	const consumers = precisionInputs.length
		? selectWorkValidationConsumers(
				repoRoot,
				precisionInputs,
				new Set([
					...(taskValidation?.priorTests ?? []),
					...computeUnbudgetedSafetyImpactSet(affectedPlan, { allLiveRootTestFiles, repositoryRootPath: repoRoot })
						.allImpactedTestFiles,
				]),
				affectedPlan.changedFiles,
				new Set(allLiveRootTestFiles),
			)
		: undefined;
	const decision = planBaseBranchSyncValidation({
		validationConsumers: consumers?.selected,
		deferredConsumers: consumers?.deferred,
		mainlineDeletions,
		mainlineDelta,
		taskValidation,
		policy,
		policySha256,
		affectedPlan,
		candidateBinding: {
			baseRef: args.baseRef,
			fixedBaseCommitSha: snapshotAfter.fixedBaseCommitSha,
			candidateHeadSha: snapshotAfter.candidateHeadSha,
			candidateTreeOid: snapshotAfter.candidateTreeOid,
			worktreeDirty: snapshotAfter.dirtyPaths.length > 0,
			dirtyPaths: snapshotAfter.dirtyPaths,
		},
		trainReadiness: {
			trainOutage,
			verifiedConditionalDecision,
			latestFailureExecution,
			latestTriageReport,
			platformKey: runtimeEnv.platformKey,
			osPlatform: runtimeEnv.osPlatform,
			cpuArch: runtimeEnv.cpuArch,
			watermark,
			latestRun,
			stateIntegrityCorruptedReason: corruptedReason,
			mainlineHealth,
			activeTrainLockPresent,
			launchdAgentLoaded,
			allowBootstrapTrigger: args.allowBootstrapTrigger,
			allowDeferWhenTrainRed: args.allowDeferWhenTrainRed,
		},
		webRuntimeDirectEntryPaths: webRuntimeGraph.directEntryPaths,
		webRuntimeDependencyGraph: webRuntimeGraph.dependencyToDirectEntries,
		npmExecutablePath,
		worktreeRootPath: repoRoot,
		allLiveRootTestFiles,
		ledgerId: args.ledgerId ?? undefined,
		requireFull: args.requireFull,
		highSemanticConflict: args.highSemanticConflict,
		repairIncremental: args.repairIncremental,
		forceNonIncrementalFull: args.forceNonIncrementalFull,
	});

	// 仅真正准备生成交回计划时报告平台级降级。单卡高风险、显式全量和归因中的失败都不触发。
	const operational = decision.dimensions.dimension1TrainOperational;
	const fallback = [
		"policy_disabled",
		"state_corrupted",
		"no_producer_configured",
		"candidate_base_unresolved",
		"stale_train_watermark",
	].includes(operational.status);
	if (!taskValidation?.work && args.writePlanPath && !trainOutage && (fallback || operational.ok)) {
		await writeMainlineTestTrainWarning({
			...scope,
			gitCommonDirectory,
			targetCommit: target ?? undefined,
			producer: "planner",
			pending: false,
			reason: fallback ? "fallback" : undefined,
			observedAtMs,
		}).catch(() => decision.warnings.push("全局降级告警更新失败，请核对列车状态目录。"));
	}

	// launchd 的环境可能与本次交回不同，只有本机交回实际缺工具时才停止生成计划。
	const waiting = inlineValidationWait(
		decision.route,
		decision.route === "inline_full_before_handback"
			? findMissingFullTestSuiteHostTools({ repositoryPath: repoRoot })
			: [],
	);
	if (waiting) {
		if (args.json) process.stdout.write(`${JSON.stringify(waiting)}\n`);
		else process.stderr.write(`[sync:plan-validation] ${waiting.detail} ${waiting.missingTools.join(", ")}\n`);
		process.exitCode = 2;
		return;
	}

	if (taskValidation)
		assertCandidateSnapshotsMatch(snapshotAfter, await captureCandidateSnapshot(repoRoot, args.baseRef, policyPath));
	if (args.writePlanPath) {
		await writeJsonAtomically(resolve(args.writePlanPath), decision.validationPlan);
	}

	if (args.json) {
		let handbackScope: HandbackScope | undefined;
		let handbackInventory: { allRoot: string[]; inactiveIntegrations: string[] } | undefined;
		if (args.handbackScope) {
			const allRoot = collectAllLiveRootTestFiles(repoRoot);
			const safety = computeUnbudgetedSafetyImpactSet(affectedPlan, {
				repositoryRootPath: repoRoot,
				allLiveRootTestFiles: allRoot,
			});
			const dim = decision.dimensions;
			if (hasUnenumeratedWebImpact(repoRoot, affectedPlan, decision.matchedWebRuntimePaths))
				scopeUnknown.push("web_runtime_scope_unenumerated");
			const blockers: string[] = [];
			if (dim.dimension2ChangeRisk.highBlastRadiusMatches.length) blockers.push("high_blast_radius");
			if (dim.dimension3SemanticConflictRisk.highRisk) blockers.push("high_semantic_conflict");
			if (dim.dimension4UserProofRequirement.requireFull) blockers.push("require_full");
			if (!dim.dimension5PlatformCoverage.currentPlatformSupported) blockers.push("platform_gap");
			if (!policy.enabled || corruptedReason || trainOutage === "integrity" || !affectedPlan.changedFiles.length)
				blockers.push("missing_or_invalid_scope");
			if ((latestRun?.status === "failed" || verifiedConditionalDecision) && !decision.conditionalValidationPreview)
				blockers.push("unresolved_train_failure");
			handbackScope = {
				changedFiles: [...affectedPlan.changedFiles].sort(),
				allWebTests,
				requiredAffectedTests: [
					...new Set([
						...safety.allImpactedTestFiles,
						...(dim.dimension2ChangeRisk.contractFastGateMatches.length
							? (policy.contractFastGateRequiredTests ?? [])
							: []),
					]),
				].sort(),
				unknownReasons: [...scopeUnknown, ...safety.unknownReasons],
				blockers,
			};
			handbackInventory = {
				allRoot,
				inactiveIntegrations: handbackScope.requiredAffectedTests.filter(
					(f) =>
						f.endsWith(".integration.test.ts") &&
						allRoot.includes(f) &&
						!affectedPlan.changedFiles.includes(f) &&
						analyzeAlwaysSkippedTestFile(f, readFileSync(join(repoRoot, f), "utf8")).alwaysSkipped,
				),
			};
			if (handbackScope.unknownReasons.length || blockers.length) delete decision.conditionalValidationPreview;
		}
		process.stdout.write(
			`${JSON.stringify({ ...decision, handbackScope, handbackInventory, failureAssessment: assessment }, null, 2)}\n`,
		);
		return;
	}

	process.stdout.write(
		`${[
			`[sync:plan-validation] route=${decision.route} platform=${runtimeEnv.platformKey}`,
			`  baseRef=${args.baseRef} fixedBase=${snapshotAfter.fixedBaseCommitSha?.slice(0, 9) ?? "null"} candidateTree=${snapshotAfter.candidateTreeOid?.slice(0, 9) ?? "null"} dirty=${snapshotAfter.dirtyPaths.length > 0}`,
			`  webTypecheckAffected=${decision.webTypecheckAffected} webRuntimeAffected=${decision.webRuntimeAffected} checkTaskEntersHeavyTestPool=${decision.checkTaskEntersHeavyTestPool}`,
			`  recommendedRequiredValidationCoverage: ${decision.recommendedRequiredValidationCoverage.join(", ")}`,
			...(assessment
				? [`  列车评估级别 ${assessment.severity}，详见 --json failureAssessment，建议无放行权限。`]
				: []),
			...decision.reasons.map((reason) => `  - ${reason}`),
			...decision.warnings.map((warning) => `  ! ${warning}`),
			`  recommendedSyncFlags (WS3): ${decision.recommendedSyncFlags.join(" ")}`,
			...(decision.recommendedPostHandbackAction
				? [`  recommendedPostHandbackAction: ${decision.recommendedPostHandbackAction}`]
				: []),
			...(args.writePlanPath ? [`  wrotePlan: ${resolve(args.writePlanPath)}`] : []),
		].join("\n")}\n`,
	);
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFilePath)) {
	void main().catch((error: unknown) => {
		process.stderr.write(`[sync:plan-validation] 失败：${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	});
}
