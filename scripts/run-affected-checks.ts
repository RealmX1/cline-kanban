import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import {
	DEFAULT_MAX_AFFECTED_INTEGRATION_FILES,
	globMatchesRelativePath,
	selectAffectedIntegrationTests,
} from "../test/affected-integration-test-mapping";
import { RUNTIME_INTEGRATION_SERIAL_FILES } from "../test/runtime-integration-serial-files";
import {
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	isRvfReviewerSession,
} from "../test/utilities/host-test-resource-concurrency-gate";

export interface MainlineTestTrainPolicy {
	schemaVersion: number;
	enabled: boolean;
	tier1Command?: string;
	fullValidationCommand?: string;
	fullSuiteBaselineMinutes?: number;
	supportedTrainPlatforms?: string[];
	highBlastRadiusPathGlobs: string[];
	platformSpecificPathGlobs?: string[];
}

export interface WebUiSharedRuntimeDependencyGraph {
	directEntryPaths: string[];
	/**
	 * 任意被 web-ui 直接或传递依赖的根仓源码文件 → 依赖它的直接入口路径列表（用于传给 web-ui vitest related）。
	 */
	dependencyToDirectEntries: Record<string, string[]>;
}

export interface AffectedChecksPlan {
	changedFiles: string[];
	runWebTypecheck: boolean;
	webSkipReason: string | null;
	webTestMode: "skip" | "related" | "full";
	webRelatedInputFiles: string[];
	rootRelatedInputFiles: string[];
	explicitPrecommitTestFiles: string[];
	selectedIntegrationTestFiles: string[];
	truncatedIntegrationOverflowFiles: string[];
	highBlastRadiusMatches: string[];
	platformSpecificMatches: string[];
	policyEnabled: boolean;
}

const SERIAL_INTEGRATION_FILE_SET = new Set<string>(RUNTIME_INTEGRATION_SERIAL_FILES);

const WEB_UI_FULL_TEST_TRIGGER_PATHS = new Set([
	"package.json",
	"web-ui/package.json",
	"web-ui/package-lock.json",
	"web-ui/tsconfig.json",
	"web-ui/vite.config.ts",
	"web-ui/vitest.config.ts",
	"web-ui/vitest.setup.ts",
	"test/output-mode/test-output-mode.ts",
	"test/output-mode/vitest-compact-reporter.ts",
]);

const NON_SRC_EXPLICIT_PRECOMMIT_TEST_RULES: ReadonlyArray<{
	pathGlobs: readonly string[];
	testFiles: readonly string[];
}> = [
	{
		pathGlobs: [".codex/skills/cline-kanban-simplified-review-and-validated-fix/**"],
		testFiles: [
			"test/agent-skills/simplified-rvf-reviewer-launcher.test.ts",
			"test/scripts/launch-rvf-reviewer-availability-cache.test.ts",
		],
	},
	{
		pathGlobs: [
			"vitest.config.ts",
			"test/runtime-integration-serial-files.ts",
			"test/mainline-test-train-policy.json",
		],
		testFiles: [
			"test/utilities/host-test-resource-concurrency-gate.test.ts",
			"test/scripts/run-affected-checks.test.ts",
		],
	},
];

function normalizeRepoRelativePath(rawPath: string): string {
	return rawPath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function createCleanGitEnvironment(): NodeJS.ProcessEnv {
	const cleanEnv: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.toUpperCase().startsWith("GIT_")) {
			cleanEnv[key] = value;
		}
	}
	cleanEnv.GIT_CONFIG_NOSYSTEM = "1";
	cleanEnv.GIT_TERMINAL_PROMPT = "0";
	return cleanEnv;
}

export function extractWebUiSharedRuntimeSourcePaths(webUiTsconfigJsonText: string): string[] {
	const parsedResult = ts.parseConfigFileTextToJson("web-ui/tsconfig.json", webUiTsconfigJsonText);
	if (parsedResult.error) {
		const message = ts.flattenDiagnosticMessageText(parsedResult.error.messageText, "\n");
		throw new Error(`无法解析 web-ui/tsconfig.json：${message}`);
	}
	const config = parsedResult.config as { compilerOptions?: { paths?: Record<string, string[]> } } | undefined;
	const pathsRecord = config?.compilerOptions?.paths ?? {};
	const sharedPaths = new Set<string>();
	for (const targets of Object.values(pathsRecord)) {
		if (!Array.isArray(targets)) continue;
		for (const target of targets) {
			if (typeof target !== "string" || !target.startsWith("../")) continue;
			const resolvedRelative = normalize(join("web-ui", target)).split(sep).join("/");
			if (!resolvedRelative.startsWith("..")) {
				sharedPaths.add(resolvedRelative);
			}
		}
	}
	return [...sharedPaths].sort();
}

function resolveLocalImportTarget(
	fromRepoRelativeFilePath: string,
	specifier: string,
	repositoryRootPath: string,
): string | null {
	if (!specifier.startsWith(".")) return null;
	const baseDirectory = dirname(join(repositoryRootPath, fromRepoRelativeFilePath));
	const strippedJsExtension = specifier.replace(/\.[cm]?js$/u, "");
	const candidateAbsolutePaths = [
		resolve(baseDirectory, specifier),
		resolve(baseDirectory, `${strippedJsExtension}.ts`),
		resolve(baseDirectory, `${strippedJsExtension}.tsx`),
		resolve(baseDirectory, `${strippedJsExtension}.mts`),
		resolve(baseDirectory, `${strippedJsExtension}.js`),
		resolve(baseDirectory, `${strippedJsExtension}.mjs`),
		resolve(baseDirectory, strippedJsExtension, "index.ts"),
		resolve(baseDirectory, strippedJsExtension, "index.tsx"),
	];
	for (const candidateAbsolutePath of candidateAbsolutePaths) {
		if (!existsSync(candidateAbsolutePath)) continue;
		const rel = normalizeRepoRelativePath(relative(repositoryRootPath, candidateAbsolutePath));
		if (!rel.startsWith("..") && (rel.startsWith("src/") || rel.startsWith("test/"))) {
			return rel;
		}
	}
	return null;
}

function collectDirectRelativeRootImportsFromWebUiSrc(repositoryRootPath: string): string[] {
	const webUiSrcDir = join(repositoryRootPath, "web-ui", "src");
	if (!existsSync(webUiSrcDir)) return [];
	const discovered = new Set<string>();
	const relativeImportRegex = /(?:from|import)\s*\(?\s*["'](\.\.[^"']+)["']/gu;

	const walk = (directoryPath: string): void => {
		for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
			const entryPath = join(directoryPath, entry.name);
			if (entry.isDirectory()) {
				walk(entryPath);
			} else if (entry.isFile() && /\.(?:[cm]?[jt]sx?)$/u.test(entry.name)) {
				const sourceText = readFileSync(entryPath, "utf8");
				if (!sourceText.includes("../")) continue;
				const repoRelFile = normalizeRepoRelativePath(relative(repositoryRootPath, entryPath));
				for (const match of sourceText.matchAll(relativeImportRegex)) {
					const specifier = match[1];
					if (!specifier) continue;
					const resolvedTarget = resolveLocalImportTarget(repoRelFile, specifier, repositoryRootPath);
					if (resolvedTarget?.startsWith("src/")) {
						discovered.add(resolvedTarget);
					}
				}
			}
		}
	};
	walk(webUiSrcDir);
	return [...discovered].sort();
}

export function resolveWebUiSharedRuntimeDependencyGraph(
	webUiTsconfigJsonText: string,
	repositoryRootPath: string,
): WebUiSharedRuntimeDependencyGraph {
	const aliasEntryPaths = extractWebUiSharedRuntimeSourcePaths(webUiTsconfigJsonText);
	const relativeDirectEntryPaths = collectDirectRelativeRootImportsFromWebUiSrc(repositoryRootPath);
	const directEntryPaths = [...new Set([...aliasEntryPaths, ...relativeDirectEntryPaths])].sort();
	const dependencyToEntriesSet = new Map<string, Set<string>>();
	const importsCache = new Map<string, string[]>();

	const getLocalImports = (repoRelativeFilePath: string): string[] => {
		const cached = importsCache.get(repoRelativeFilePath);
		if (cached) return cached;
		const absolutePath = join(repositoryRootPath, repoRelativeFilePath);
		if (!existsSync(absolutePath)) {
			importsCache.set(repoRelativeFilePath, []);
			return [];
		}
		const sourceText = readFileSync(absolutePath, "utf8");
		const preProcessed = ts.preProcessFile(sourceText, true, true);
		const resolvedTargets: string[] = [];
		for (const imported of preProcessed.importedFiles) {
			const target = resolveLocalImportTarget(repoRelativeFilePath, imported.fileName, repositoryRootPath);
			if (target) resolvedTargets.push(target);
		}
		importsCache.set(repoRelativeFilePath, resolvedTargets);
		return resolvedTargets;
	};

	for (const entryPath of directEntryPaths) {
		const visited = new Set<string>();
		const stack = [entryPath];
		while (stack.length > 0) {
			const current = stack.pop();
			if (!current || visited.has(current)) continue;
			visited.add(current);
			let owners = dependencyToEntriesSet.get(current);
			if (!owners) {
				owners = new Set<string>();
				dependencyToEntriesSet.set(current, owners);
			}
			owners.add(entryPath);
			for (const importedFile of getLocalImports(current)) {
				if (!visited.has(importedFile)) {
					stack.push(importedFile);
				}
			}
		}
	}

	const dependencyToDirectEntries: Record<string, string[]> = {};
	for (const [depPath, entrySet] of [...dependencyToEntriesSet.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		dependencyToDirectEntries[depPath] = [...entrySet].sort();
	}
	return {
		directEntryPaths,
		dependencyToDirectEntries,
	};
}

export function analyzeAffectedChecksPlan(options: {
	changedFiles: readonly string[];
	webUiSharedRuntimePaths?: readonly string[];
	webUiSharedRuntimeDependencyGraph?: WebUiSharedRuntimeDependencyGraph;
	policy: MainlineTestTrainPolicy | null;
	allIntegrationTestFiles: readonly string[];
	maxIntegrationFiles?: number;
}): AffectedChecksPlan {
	const changedFiles = [...new Set(options.changedFiles.map(normalizeRepoRelativePath).filter(Boolean))].sort();

	const dependencyToDirectEntries: Record<string, string[]> = {};
	if (options.webUiSharedRuntimeDependencyGraph) {
		Object.assign(dependencyToDirectEntries, options.webUiSharedRuntimeDependencyGraph.dependencyToDirectEntries);
	}
	for (const directPath of options.webUiSharedRuntimePaths ?? []) {
		const normalized = normalizeRepoRelativePath(directPath);
		if (!dependencyToDirectEntries[normalized]) {
			dependencyToDirectEntries[normalized] = [normalized];
		}
	}

	const highBlastRadiusGlobs = options.policy?.highBlastRadiusPathGlobs ?? [];
	const platformSpecificGlobs = options.policy?.platformSpecificPathGlobs ?? [];

	const highBlastRadiusMatches = changedFiles.filter((file) =>
		highBlastRadiusGlobs.some((glob) => globMatchesRelativePath(glob, file)),
	);
	const platformSpecificMatches = changedFiles.filter((file) =>
		platformSpecificGlobs.some((glob) => globMatchesRelativePath(glob, file)),
	);

	const touchedWebUiFullTrigger = changedFiles.some((file) => WEB_UI_FULL_TEST_TRIGGER_PATHS.has(file));
	const touchedWebUiSourceFiles = changedFiles.filter(
		(file) => file.startsWith("web-ui/src/") && /\.(?:[cm]?[jt]sx?|css)$/u.test(file),
	);
	const touchedWebUiOtherTsFiles = changedFiles.filter(
		(file) => file.startsWith("web-ui/") && !file.startsWith("web-ui/src/") && /\.(?:[cm]?[jt]sx?)$/u.test(file),
	);
	const touchedSharedRuntimeFiles = changedFiles.filter((file) => Boolean(dependencyToDirectEntries[file]));

	const runWebTypecheck =
		touchedWebUiFullTrigger ||
		touchedWebUiSourceFiles.length > 0 ||
		touchedWebUiOtherTsFiles.length > 0 ||
		touchedSharedRuntimeFiles.length > 0;

	let webTestMode: "skip" | "related" | "full" = "skip";
	let webSkipReason: string | null = null;
	const webRelatedInputSet = new Set<string>();

	if (touchedWebUiFullTrigger) {
		webTestMode = "full";
	} else if (touchedWebUiSourceFiles.length > 0 || touchedSharedRuntimeFiles.length > 0) {
		webTestMode = "related";
		for (const file of touchedWebUiSourceFiles) {
			webRelatedInputSet.add(file.slice("web-ui/".length));
		}
		for (const file of touchedSharedRuntimeFiles) {
			webRelatedInputSet.add(`../${file}`);
			for (const directEntry of dependencyToDirectEntries[file] ?? []) {
				webRelatedInputSet.add(`../${directEntry}`);
			}
		}
	} else {
		webSkipReason = "no web-ui or shared runtime contract changes";
	}

	const rootRelatedInputFiles = changedFiles.filter(
		(file) =>
			(file.startsWith("src/") ||
				file.startsWith("scripts/") ||
				(file.startsWith("test/") && !file.endsWith(".integration.test.ts"))) &&
			/\.(?:[cm]?[jt]sx?|mjs|cjs|json)$/u.test(file),
	);

	const explicitPrecommitTestSet = new Set<string>();
	for (const file of changedFiles) {
		for (const rule of NON_SRC_EXPLICIT_PRECOMMIT_TEST_RULES) {
			if (rule.pathGlobs.some((glob) => globMatchesRelativePath(glob, file))) {
				for (const testFile of rule.testFiles) {
					explicitPrecommitTestSet.add(testFile);
				}
			}
		}
	}

	const integrationSelection = selectAffectedIntegrationTests({
		changedFiles,
		allIntegrationTestFiles: options.allIntegrationTestFiles,
		maxSelectedFiles: options.maxIntegrationFiles ?? DEFAULT_MAX_AFFECTED_INTEGRATION_FILES,
	});

	return {
		changedFiles,
		runWebTypecheck,
		webSkipReason,
		webTestMode,
		webRelatedInputFiles: [...webRelatedInputSet].sort(),
		rootRelatedInputFiles,
		explicitPrecommitTestFiles: [...explicitPrecommitTestSet].sort(),
		selectedIntegrationTestFiles: integrationSelection.selectedFiles,
		truncatedIntegrationOverflowFiles: integrationSelection.truncatedOverflowFiles,
		highBlastRadiusMatches,
		platformSpecificMatches,
		policyEnabled: options.policy?.enabled ?? false,
	};
}

function resolveRepositoryRootDirectory(): string {
	return realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
}

function collectIntegrationTestFiles(repositoryRootPath: string): string[] {
	const results: string[] = [];
	const walk = (directoryPath: string): void => {
		if (!existsSync(directoryPath)) return;
		for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
			const entryPath = join(directoryPath, entry.name);
			if (entry.isDirectory()) {
				walk(entryPath);
			} else if (entry.isFile() && entry.name.endsWith(".integration.test.ts")) {
				results.push(normalizeRepoRelativePath(relative(repositoryRootPath, entryPath)));
			}
		}
	};
	walk(join(repositoryRootPath, "test"));
	return results.sort();
}

function readMainlineTestTrainPolicy(repositoryRootPath: string): MainlineTestTrainPolicy | null {
	const policyPath = join(repositoryRootPath, "test", "mainline-test-train-policy.json");
	if (!existsSync(policyPath)) return null;
	return JSON.parse(readFileSync(policyPath, "utf8")) as MainlineTestTrainPolicy;
}

function runGitLines(
	repositoryRootPath: string,
	args: readonly string[],
	options: { required?: boolean } = {},
): string[] {
	try {
		const stdout = execFileSync("git", ["-c", "core.quotePath=false", ...args], {
			cwd: repositoryRootPath,
			env: createCleanGitEnvironment(),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return stdout
			.split(/\r?\n/u)
			.map((line) => line.trim())
			.filter(Boolean);
	} catch (error) {
		if (options.required) {
			const detail = error instanceof Error ? error.message : String(error);
			throw new Error(`Git 变更探测命令失败（git ${args.join(" ")}）：${detail}`);
		}
		return [];
	}
}

export function resolveChangedFilesInWorktree(repositoryRootPath: string, explicitBaseRef: string | null): string[] {
	let mergeBaseCommit: string | null = null;
	if (explicitBaseRef) {
		const lines = runGitLines(repositoryRootPath, ["merge-base", explicitBaseRef, "HEAD"], { required: true });
		mergeBaseCommit = lines[0] ?? null;
		if (!mergeBaseCommit) {
			throw new Error(`无法计算与指定基准 ${explicitBaseRef} 的 merge-base。`);
		}
	} else {
		for (const ref of ["main", "origin/main", "HEAD~1"]) {
			const lines = runGitLines(repositoryRootPath, ["merge-base", ref, "HEAD"]);
			if (lines[0]) {
				mergeBaseCommit = lines[0];
				break;
			}
		}
	}

	const changedSet = new Set<string>();
	if (mergeBaseCommit) {
		for (const file of runGitLines(repositoryRootPath, ["diff", "--name-only", mergeBaseCommit, "HEAD"])) {
			changedSet.add(normalizeRepoRelativePath(file));
		}
	}
	for (const file of runGitLines(repositoryRootPath, ["diff", "--name-only"])) {
		changedSet.add(normalizeRepoRelativePath(file));
	}
	for (const file of runGitLines(repositoryRootPath, ["diff", "--cached", "--name-only"])) {
		changedSet.add(normalizeRepoRelativePath(file));
	}
	for (const file of runGitLines(repositoryRootPath, ["ls-files", "--others", "--exclude-standard"])) {
		changedSet.add(normalizeRepoRelativePath(file));
	}
	// 保留已删除路径，确保高扇出提示、前端 typecheck 与领域集成测试不会因文件被删而静默漏检。
	return [...changedSet].sort();
}

interface StepResult {
	name: string;
	status: "passed" | "failed" | "skipped";
	durationMs: number;
	detail?: string;
}

const SIGNAL_EXIT_CODES: Partial<Record<NodeJS.Signals, number>> = {
	SIGINT: 130,
	SIGTERM: 143,
};

function runSubprocess(options: {
	command: string;
	args: readonly string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
}): Promise<number> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(options.command, [...options.args], {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: "inherit",
			shell: process.platform === "win32" && options.command.toLowerCase().endsWith(".cmd"),
		});
		const signalHandlers = new Map<NodeJS.Signals, () => void>();
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			const handler = () => {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill(signal);
				}
			};
			signalHandlers.set(signal, handler);
			process.on(signal, handler);
		}
		const cleanupHandlers = () => {
			for (const [signal, handler] of signalHandlers) {
				process.removeListener(signal, handler);
			}
		};
		child.once("error", (error) => {
			cleanupHandlers();
			rejectPromise(error);
		});
		child.once("close", (code, signal) => {
			cleanupHandlers();
			resolvePromise(code ?? (signal ? (SIGNAL_EXIT_CODES[signal] ?? 1) : 1));
		});
	});
}

async function runStep(
	results: StepResult[],
	name: string,
	action: () => Promise<{ exitCode: number; detail?: string }>,
): Promise<boolean> {
	const startedAt = Date.now();
	process.stdout.write(`\n[check:task] ▶ ${name}\n`);
	const outcome = await action();
	const durationMs = Date.now() - startedAt;
	results.push({
		name,
		status: outcome.exitCode === 0 ? "passed" : "failed",
		durationMs,
		detail: outcome.detail,
	});
	return outcome.exitCode === 0;
}

function parseCliOptions(argv: readonly string[]): {
	mode: "check" | "tests-only";
	baseRef: string | null;
	jsonPlanOnly: boolean;
} {
	let mode: "check" | "tests-only" = "check";
	let baseRef: string | null = null;
	let jsonPlanOnly = false;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--tests-only") {
			mode = "tests-only";
		} else if (arg === "--json-plan") {
			jsonPlanOnly = true;
		} else if (arg === "--base" && argv[index + 1]) {
			baseRef = argv[index + 1] ?? null;
			index += 1;
		} else if (arg.startsWith("--base=")) {
			baseRef = arg.slice("--base=".length);
		}
	}
	return { mode, baseRef, jsonPlanOnly };
}

async function main(): Promise<void> {
	const cli = parseCliOptions(process.argv.slice(2));
	const repositoryRootPath = resolveRepositoryRootDirectory();
	const webUiTsconfigPath = join(repositoryRootPath, "web-ui", "tsconfig.json");
	const webUiSharedRuntimeDependencyGraph = existsSync(webUiTsconfigPath)
		? resolveWebUiSharedRuntimeDependencyGraph(readFileSync(webUiTsconfigPath, "utf8"), repositoryRootPath)
		: undefined;
	const policy = readMainlineTestTrainPolicy(repositoryRootPath);
	const allIntegrationTestFiles = collectIntegrationTestFiles(repositoryRootPath);
	const changedFiles = resolveChangedFilesInWorktree(repositoryRootPath, cli.baseRef);

	const plan = analyzeAffectedChecksPlan({
		changedFiles,
		webUiSharedRuntimeDependencyGraph,
		policy,
		allIntegrationTestFiles,
	});

	if (cli.jsonPlanOnly) {
		process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
		return;
	}

	const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
	const canaryScript = join(
		repositoryRootPath,
		"test",
		"git-repository-mutation-safety",
		"run-test-projects-with-invoking-repository-mutation-canary.ts",
	);

	process.stdout.write(
		`[check:task] 变更文件 ${plan.changedFiles.length} 个 | highBlastRadius=${plan.highBlastRadiusMatches.length} | trainPolicyEnabled=${String(plan.policyEnabled)}\n`,
	);
	if (plan.highBlastRadiusMatches.length > 0) {
		process.stdout.write(
			`[check:task] ⚠ 命中高扇出路径：${plan.highBlastRadiusMatches.join(", ")}（落地主干前建议全量验证）\n`,
		);
	}
	if (plan.platformSpecificMatches.length > 0) {
		process.stdout.write(`[check:task] ⚠ 命中平台相关路径：${plan.platformSpecificMatches.join(", ")}\n`);
	}

	const stepResults: StepResult[] = [];
	const overallStartedAt = Date.now();
	let allPassed = true;

	if (cli.mode === "check") {
		allPassed =
			(await runStep(stepResults, "biome check", async () => ({
				exitCode: await runSubprocess({
					command: process.execPath,
					args: ["--import", "tsx", "test/output-mode/run-check-biome.ts"],
					cwd: repositoryRootPath,
				}),
			}))) && allPassed;

		if (allPassed) {
			allPassed =
				(await runStep(stepResults, "typecheck (root)", async () => ({
					exitCode: await runSubprocess({
						command: npmCommand,
						args: ["run", "typecheck"],
						cwd: repositoryRootPath,
					}),
				}))) && allPassed;
		}

		if (allPassed) {
			if (plan.runWebTypecheck) {
				allPassed =
					(await runStep(stepResults, "web:typecheck", async () => ({
						exitCode: await runSubprocess({
							command: npmCommand,
							args: ["run", "web:typecheck"],
							cwd: repositoryRootPath,
						}),
					}))) && allPassed;
			} else {
				stepResults.push({
					name: "web:typecheck",
					status: "skipped",
					durationMs: 0,
					detail: plan.webSkipReason ?? "skipped",
				});
			}
		}
	}

	if (allPassed) {
		allPassed =
			(await runStep(stepResults, "test:policy", async () => ({
				exitCode: await runSubprocess({
					command: npmCommand,
					args: ["run", "test:policy"],
					cwd: repositoryRootPath,
				}),
			}))) && allPassed;
	}

	const existingRootRelatedFiles = plan.rootRelatedInputFiles.filter((file) =>
		existsSync(join(repositoryRootPath, file)),
	);
	const existingExplicitPrecommitTests = plan.explicitPrecommitTestFiles.filter((file) =>
		existsSync(join(repositoryRootPath, file)),
	);
	// 合并 related 输入与显式映射的 precommit 单测，避免同一单测分两次启动 Vitest + canary 重复执行。
	const combinedPrecommitRelatedInputs = [
		...new Set([...existingRootRelatedFiles, ...existingExplicitPrecommitTests]),
	].sort();

	if (allPassed) {
		if (combinedPrecommitRelatedInputs.length > 0) {
			// `vitest related` 仍由外层分类器保守走 heavy-test，防止高扇出单文件与全量套件互相踩踏。
			allPassed =
				(await runStep(
					stepResults,
					`precommit-safe (related: ${combinedPrecommitRelatedInputs.length} files)`,
					async () => ({
						exitCode: await runSubprocess({
							command: process.execPath,
							args: [
								"--import",
								"tsx",
								canaryScript,
								"--",
								"vitest",
								"related",
								"--run",
								"--passWithNoTests",
								"--project",
								"precommit-safe",
								...combinedPrecommitRelatedInputs,
							],
							cwd: repositoryRootPath,
						}),
					}),
				)) && allPassed;
		} else {
			stepResults.push({
				name: "precommit-safe (related)",
				status: "skipped",
				durationMs: 0,
				detail: "no root source/test changes",
			});
		}
	}

	const existingSelectedIntegrationTests = plan.selectedIntegrationTestFiles.filter((file) =>
		existsSync(join(repositoryRootPath, file)),
	);
	if (allPassed) {
		if (existingSelectedIntegrationTests.length > 0) {
			const hasSerialFile = existingSelectedIntegrationTests.some((file) => SERIAL_INTEGRATION_FILE_SET.has(file));
			const mustUseHeavyPool =
				plan.highBlastRadiusMatches.length > 0 || existingSelectedIntegrationTests.length > 12 || hasSerialFile;
			const childEnv: NodeJS.ProcessEnv = { ...process.env };
			childEnv[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR] = mustUseHeavyPool ? "heavy-test" : "light-test";
			allPassed =
				(await runStep(
					stepResults,
					`runtime-integration (affected: ${existingSelectedIntegrationTests.length} files)`,
					async () => ({
						exitCode: await runSubprocess({
							command: process.execPath,
							args: [
								"--import",
								"tsx",
								canaryScript,
								"--",
								"vitest",
								"run",
								"--project",
								"runtime-integration",
								...existingSelectedIntegrationTests,
							],
							cwd: repositoryRootPath,
							env: childEnv,
						}),
						detail:
							plan.truncatedIntegrationOverflowFiles.length > 0
								? `${plan.truncatedIntegrationOverflowFiles.length} files deferred to full suite`
								: undefined,
					}),
				)) && allPassed;
		} else {
			stepResults.push({
				name: "runtime-integration (affected)",
				status: "skipped",
				durationMs: 0,
				detail: "no matching integration tests",
			});
		}
	}

	if (allPassed) {
		if (plan.webTestMode === "skip") {
			stepResults.push({
				name: "web:test",
				status: "skipped",
				durationMs: 0,
				detail: plan.webSkipReason ?? "skipped",
			});
		} else if (plan.webTestMode === "full") {
			if (isRvfReviewerSession(process.env)) {
				stepResults.push({
					name: "web:test (full: config changed)",
					status: "skipped",
					durationMs: 0,
					detail: "skipped in RVF reviewer session (run targeted web:test files instead)",
				});
			} else {
				const fullWebTestEnv: NodeJS.ProcessEnv = {
					...process.env,
					[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1",
				};
				allPassed =
					(await runStep(stepResults, "web:test (full: config changed)", async () => ({
						exitCode: await runSubprocess({
							command: npmCommand,
							args: ["run", "web:test"],
							cwd: repositoryRootPath,
							env: fullWebTestEnv,
						}),
					}))) && allPassed;
			}
		} else {
			const existingWebRelatedFiles = plan.webRelatedInputFiles.filter((webRelativePath) =>
				existsSync(resolve(repositoryRootPath, "web-ui", webRelativePath)),
			);
			if (existingWebRelatedFiles.length > 0) {
				allPassed =
					(await runStep(stepResults, `web:test (related: ${existingWebRelatedFiles.length} files)`, async () => ({
						exitCode: await runSubprocess({
							command: npmCommand,
							args: ["run", "web:test", "--", "related", ...existingWebRelatedFiles],
							cwd: repositoryRootPath,
						}),
					}))) && allPassed;
			} else {
				// 仅删除了 web-ui/src 文件时，vitest related 无法按已删文件解析依赖，交由已通过的 web:typecheck 或全量覆盖。
				stepResults.push({
					name: "web:test (related)",
					status: "skipped",
					durationMs: 0,
					detail: "only deleted web-ui files (covered by web:typecheck)",
				});
			}
		}
	}

	const totalSeconds = ((Date.now() - overallStartedAt) / 1000).toFixed(1);
	process.stdout.write(`\n[check:task] 汇总（总耗时 ${totalSeconds}s）：\n`);
	for (const step of stepResults) {
		const icon = step.status === "passed" ? "PASS" : step.status === "skipped" ? "SKIP" : "FAIL";
		const sec = (step.durationMs / 1000).toFixed(1);
		const suffix = step.detail ? ` (${step.detail})` : "";
		process.stdout.write(`  - [${icon}] ${step.name} (${sec}s)${suffix}\n`);
	}
	if (plan.truncatedIntegrationOverflowFiles.length > 0) {
		process.stdout.write(
			`  - 未在 Tier 1 覆盖的额外集成测试（${plan.truncatedIntegrationOverflowFiles.length} 个，交全量/列车覆盖）：${plan.truncatedIntegrationOverflowFiles.slice(0, 5).join(", ")}${plan.truncatedIntegrationOverflowFiles.length > 5 ? " ..." : ""}\n`,
		);
	}

	process.exitCode = allPassed ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	void main().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 2;
	});
}
