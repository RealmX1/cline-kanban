import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import ts from "typescript";

import { publicMainRef } from "../src/cross-device-sync/public-first";
import { type AffectedCommand, beginDevelopmentValidation } from "../src/mainline-test-train/development-validation";
import { EXPLICIT_NON_IMPORT_ROOT_TEST_RULES } from "../src/validation-cache/non-import-root-test-dependencies";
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
	tier1MaxAffectedPrecommitFiles?: number;
	fullValidationCommand?: string;
	fullSuiteBaselineMinutes?: number;
	supportedTrainPlatforms?: string[];
	highBlastRadiusPathGlobs: string[];
	contractFastGatePathGlobs?: string[];
	platformSpecificPathGlobs?: string[];
}

export const DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES = 60;
export const CHECK_TASK_MAX_PRECOMMIT_FILES_ENV_VAR = "KANBAN_CHECK_TASK_MAX_PRECOMMIT_FILES";

export type PrecommitSafeExecutionMode = "skip" | "related" | "budgeted-explicit";

export interface BudgetedPrecommitTestSelection {
	mode: PrecommitSafeExecutionMode;
	selectedFiles: string[];
	truncatedOverflowFiles: string[];
	totalAffectedCount: number;
}

export interface WebUiSharedRuntimeDependencyGraph {
	directEntryPaths: string[];
	/**
	 * 任意被 web-ui 直接或传递依赖的根仓源码文件 → 依赖它的直接入口路径列表（用于传给 web-ui vitest related）。
	 */
	dependencyToDirectEntries: Record<string, string[]>;
}

export interface AlwaysSkippedTestFileAnalysis {
	alwaysSkipped: boolean;
	reasons: string[];
}

export interface SkippedIntegrationTestFileEntry {
	file: string;
	reasons: string[];
}

export interface ChangedFilesResolutionResult {
	changedFiles: string[];
	degraded: boolean;
	mergeBaseCommit: string | null;
}

export interface BiomeCheckPlan {
	mode: "full" | "scoped" | "skip";
	targets: string[];
	reason: string;
}

export const DEFAULT_MAX_SCOPED_BIOME_FILES = 150;

export interface AffectedChecksPlan {
	changedFiles: string[];
	rootPackageWebInputsUnchanged?: boolean;
	runWebTypecheck: boolean;
	webSkipReason: string | null;
	webTestMode: "skip" | "related" | "full";
	webRelatedInputFiles: string[];
	rootRelatedInputFiles: string[];
	explicitPrecommitTestFiles: string[];
	precommitTestMode: PrecommitSafeExecutionMode;
	selectedPrecommitTestFiles: string[];
	truncatedPrecommitOverflowFiles: string[];
	totalAffectedPrecommitCount: number;
	maxPrecommitFiles: number;
	selectedIntegrationTestFiles: string[];
	selectedParallelIntegrationTestFiles: string[];
	selectedRunnableSerialIntegrationTestFiles: string[];
	skippedEnvGatedSerialIntegrationTestFiles: SkippedIntegrationTestFileEntry[];
	truncatedIntegrationOverflowFiles: string[];
	highBlastRadiusMatches: string[];
	platformSpecificMatches: string[];
	policyEnabled: boolean;
}

const SERIAL_INTEGRATION_FILE_SET = new Set<string>(RUNTIME_INTEGRATION_SERIAL_FILES);

const WEB_UI_FULL_TEST_TRIGGER_PATHS = new Set([
	"scripts/worktree-write-paths.mjs",
	"scripts/worktree-write-paths.d.mts",
	"web-ui/package.json",
	"web-ui/package-lock.json",
	"web-ui/tsconfig.json",
	"web-ui/vite.config.ts",
	"web-ui/vitest.config.ts",
	"web-ui/vitest.setup.ts",
	"test/output-mode/test-output-mode.ts",
	"test/output-mode/vitest-compact-reporter.ts",
]);

// 仅豁免已知与 Web 无关的字段。Vite 与 Vitest 都读取 version，不能把它归为说明文字。
// 条件导出的键序有意义，比较时保留 JSON 中的顺序。
const ROOT_PACKAGE_METADATA = new Set([
	"scripts",
	"description",
	"keywords",
	"author",
	"contributors",
	"license",
	"repository",
	"homepage",
	"bugs",
	"funding",
	"man",
	"publishConfig",
	"private",
	"files",
]);

function rootPackageWebInputsUnchanged(root: string, base: string): boolean {
	try {
		const before: Record<string, unknown> = JSON.parse(
			execFileSync("git", ["--no-replace-objects", "show", `${base}:package.json`], {
				cwd: root,
				env: createCleanGitEnvironment(),
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}),
		);
		const after: Record<string, unknown> = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		if ([before, after].some((pkg) => !pkg || typeof pkg !== "object" || Array.isArray(pkg))) return false;
		return [...Object.keys(before), ...Object.keys(after)].every(
			(key) => ROOT_PACKAGE_METADATA.has(key) || JSON.stringify(before[key]) === JSON.stringify(after[key]),
		);
	} catch {
		return false;
	}
}

const NON_SRC_EXPLICIT_PRECOMMIT_TEST_RULES = EXPLICIT_NON_IMPORT_ROOT_TEST_RULES;

function normalizeRepoRelativePath(rawPath: string): string {
	const normalizedSeparators = process.platform === "win32" ? rawPath.replaceAll("\\", "/") : rawPath;
	return normalizedSeparators.replace(/^\.\//u, "");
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
		try {
			if (!statSync(candidateAbsolutePath).isFile()) continue;
		} catch {
			continue;
		}
		const rel = normalizeRepoRelativePath(relative(repositoryRootPath, candidateAbsolutePath));
		if (!rel.startsWith("..") && (rel.startsWith("src/") || rel.startsWith("scripts/") || rel.startsWith("test/"))) {
			return rel;
		}
	}
	return null;
}

const PRECOMMIT_SAFE_TEST_FILE_PATTERN = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const INTEGRATION_TEST_FILE_PATTERN = /\.integration\.(?:test|spec)\.[cm]?[jt]sx?$/i;

// vitest.config.ts 的全局 setupFiles 会被 Vitest 4 并入 forceRerunTriggers：只有直接改动它们本身时 vitest related 才会命中全套单测（其传递依赖不会触发全局重跑）。
export const ROOT_GLOBAL_PRECOMMIT_RERUN_TRIGGER_FILES: readonly string[] = [
	"test/vitest-setup-diagnostic-event-journal-isolation.ts",
];

export interface RootReverseImportIndex {
	reverseDependenciesByTarget: Map<string, string[]>;
	existingPrecommitTestFiles: Set<string>;
}

export function isPrecommitSafeTestFile(repoRelativePath: string): boolean {
	const normalized = normalizeRepoRelativePath(repoRelativePath);
	return (
		normalized.startsWith("test/") &&
		PRECOMMIT_SAFE_TEST_FILE_PATTERN.test(normalized) &&
		!INTEGRATION_TEST_FILE_PATTERN.test(normalized)
	);
}

/**
 * 基于 TypeScript AST 仅收集运行时本地依赖（跳过 `import type` / `export type` / 全类型命名导入），
 * 与 Vitest 4 `vitest related` 仅追踪运行时转换依赖的行为对齐，避免纯类型边引发虚假扇出或挤占预算。
 */
export function collectRuntimeLocalImportSpecifiers(filePath: string, sourceText: string): string[] {
	const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, false);
	const specifiers = new Set<string>();

	const visit = (node: ts.Node): void => {
		if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
			const clause = node.importClause;
			let isTypeOnly = false;
			if (clause) {
				if (clause.isTypeOnly) {
					isTypeOnly = true;
				} else if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
					if (
						clause.namedBindings.elements.length > 0 &&
						clause.namedBindings.elements.every((element) => element.isTypeOnly)
					) {
						isTypeOnly = true;
					}
				}
			}
			if (!isTypeOnly && node.moduleSpecifier.text.startsWith(".")) {
				specifiers.add(node.moduleSpecifier.text);
			}
			return;
		}

		if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
			let isTypeOnly = node.isTypeOnly;
			if (!isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
				if (
					node.exportClause.elements.length > 0 &&
					node.exportClause.elements.every((element) => element.isTypeOnly)
				) {
					isTypeOnly = true;
				}
			}
			if (!isTypeOnly && node.moduleSpecifier.text.startsWith(".")) {
				specifiers.add(node.moduleSpecifier.text);
			}
			return;
		}

		if (
			ts.isImportEqualsDeclaration(node) &&
			!node.isTypeOnly &&
			ts.isExternalModuleReference(node.moduleReference) &&
			ts.isStringLiteral(node.moduleReference.expression) &&
			node.moduleReference.expression.text.startsWith(".")
		) {
			specifiers.add(node.moduleReference.expression.text);
			return;
		}

		if (ts.isCallExpression(node) && node.arguments.length >= 1) {
			const firstArg = node.arguments[0];
			if (
				firstArg &&
				(ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) &&
				firstArg.text.startsWith(".")
			) {
				const expr = node.expression;
				if (
					expr.kind === ts.SyntaxKind.ImportKeyword ||
					(ts.isIdentifier(expr) && expr.text === "require") ||
					(ts.isPropertyAccessExpression(expr) &&
						ts.isIdentifier(expr.expression) &&
						expr.expression.text === "vi" &&
						(expr.name.text === "mock" ||
							expr.name.text === "doMock" ||
							expr.name.text === "importActual" ||
							expr.name.text === "importMock"))
				) {
					specifiers.add(firstArg.text);
				}
			}
		}

		ts.forEachChild(node, visit);
	};

	visit(sourceFile);
	return [...specifiers];
}

function extractDomainAffinityTokens(repoRelativePath: string): string[] {
	const normalized = normalizeRepoRelativePath(repoRelativePath);
	const stem = basename(normalized)
		.replace(/\.(?:integration\.)?(?:test|spec)\.[cm]?[jt]sx?$/i, "")
		.replace(/\.[cm]?[jt]sx?$/i, "")
		.replace(/-contract$/i, "");
	const dirParts = dirname(normalized)
		.split("/")
		.filter(
			(segment) => segment && segment !== "." && segment !== "src" && segment !== "test" && segment !== "runtime",
		);
	const tokens = new Set<string>();
	if (stem.length >= 4) tokens.add(stem.toLowerCase());
	for (const segment of dirParts) {
		if (segment.length >= 4) tokens.add(segment.toLowerCase());
	}
	return [...tokens];
}

function computeDomainAffinityScore(testFilePath: string, changedAffinityTokens: ReadonlySet<string>): number {
	if (changedAffinityTokens.size === 0) return 0;
	const lower = testFilePath.toLowerCase();
	let score = 0;
	for (const token of changedAffinityTokens) {
		if (lower.includes(token)) {
			score += token.length;
		}
	}
	return score;
}

/**
 * 构建根仓（src / scripts / test）的运行时反向本地依赖索引（target -> importers[] + 磁盘实存 precommit-safe 单测集合），
 * 用于在 check:task 启动 Vitest 前准确判定 precommit-safe 扇出并在超预算时做优先级收敛。
 */
export function buildRootReverseImportIndex(repositoryRootPath: string): RootReverseImportIndex {
	const reverseSetMap = new Map<string, Set<string>>();
	const existingPrecommitTestFiles = new Set<string>();
	const sourceDirectories = ["src", "scripts", "test"]
		.map((dir) => join(repositoryRootPath, dir))
		.filter((dir) => existsSync(dir));

	const walk = (directoryPath: string): void => {
		for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
			const entryPath = join(directoryPath, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
				walk(entryPath);
			} else if (entry.isFile() && /\.(?:[cm]?[jt]sx?)$/u.test(entry.name)) {
				const repoRelFile = normalizeRepoRelativePath(relative(repositoryRootPath, entryPath));
				if (isPrecommitSafeTestFile(repoRelFile)) {
					existingPrecommitTestFiles.add(repoRelFile);
				}
				const sourceText = readFileSync(entryPath, "utf8");
				for (const specifier of collectRuntimeLocalImportSpecifiers(repoRelFile, sourceText)) {
					const target = resolveLocalImportTarget(repoRelFile, specifier, repositoryRootPath);
					if (!target) continue;
					let importers = reverseSetMap.get(target);
					if (!importers) {
						importers = new Set<string>();
						reverseSetMap.set(target, importers);
					}
					importers.add(repoRelFile);
				}
			}
		}
	};

	for (const directoryPath of sourceDirectories) {
		walk(directoryPath);
	}

	const reverseDependenciesByTarget = new Map<string, string[]>();
	for (const [target, importers] of reverseSetMap.entries()) {
		reverseDependenciesByTarget.set(target, [...importers].sort());
	}
	return { reverseDependenciesByTarget, existingPrecommitTestFiles };
}

export function buildRootReverseImportGraph(repositoryRootPath: string): Map<string, string[]> {
	return buildRootReverseImportIndex(repositoryRootPath).reverseDependenciesByTarget;
}

export function selectBudgetedPrecommitSafeTestFiles(options: {
	rootRelatedInputFiles: readonly string[];
	explicitPrecommitTestFiles: readonly string[];
	highBlastRadiusMatches: readonly string[];
	highBlastRadiusPathGlobs?: readonly string[];
	contractFastGatePathGlobs?: readonly string[];
	reverseDependenciesByTarget: ReadonlyMap<string, readonly string[]>;
	existingPrecommitTestFiles?: ReadonlySet<string>;
	globalRerunTriggerFiles?: readonly string[];
	maxSelectedFiles: number;
}): BudgetedPrecommitTestSelection {
	const rootInputs = [...new Set(options.rootRelatedInputFiles.map(normalizeRepoRelativePath).filter(Boolean))].sort();
	const explicitTests = [
		...new Set(options.explicitPrecommitTestFiles.map(normalizeRepoRelativePath).filter(Boolean)),
	].sort();
	if (rootInputs.length === 0 && explicitTests.length === 0) {
		return { mode: "skip", selectedFiles: [], truncatedOverflowFiles: [], totalAffectedCount: 0 };
	}
	if (options.maxSelectedFiles <= 0) {
		return { mode: "related", selectedFiles: [], truncatedOverflowFiles: [], totalAffectedCount: 0 };
	}

	const existingTestSet = options.existingPrecommitTestFiles;
	const isLivePrecommitTest = (file: string): boolean =>
		isPrecommitSafeTestFile(file) && (existingTestSet === undefined || existingTestSet.has(file));

	const allSeeds = [...new Set([...rootInputs, ...explicitTests])];
	const fullDistanceByFile = new Map<string, number>();
	const fullQueue: string[] = [];
	for (const seed of allSeeds) {
		// 已删除的测试路径不再作为活跃测试种子，避免虚高受影响计数或吞噬 Priority 0 预算。
		if (isPrecommitSafeTestFile(seed) && !isLivePrecommitTest(seed)) {
			continue;
		}
		fullDistanceByFile.set(seed, 0);
		fullQueue.push(seed);
	}
	for (let queueIndex = 0; queueIndex < fullQueue.length; queueIndex++) {
		const current = fullQueue[queueIndex];
		if (!current) continue;
		const currentDistance = fullDistanceByFile.get(current) ?? 0;
		for (const importer of options.reverseDependenciesByTarget.get(current) ?? []) {
			if (!fullDistanceByFile.has(importer)) {
				fullDistanceByFile.set(importer, currentDistance + 1);
				fullQueue.push(importer);
			}
		}
	}

	// 若本次直接改动命中 vitest.config.ts 的全局 setupFiles，Vitest 会将其视为 forceRerunTriggers 并重跑全部 precommit-safe 单测；
	// 仅匹配直接改动种子（与 Vitest forceRerunTriggers 语义一致，避免修改 setupFiles 的普通依赖时误把 6 个相关测试放大到 60 个），
	// 并显式展开实存单测集合，防止直接改 setupFiles 因静态导入数为 0 绕过 60 文件扇出上限。
	const globalTriggerSet = new Set(
		(options.globalRerunTriggerFiles ?? ROOT_GLOBAL_PRECOMMIT_RERUN_TRIGGER_FILES).map(normalizeRepoRelativePath),
	);
	let hitGlobalRerunTrigger = false;
	for (const seed of allSeeds) {
		if (globalTriggerSet.has(seed)) {
			hitGlobalRerunTrigger = true;
			break;
		}
	}
	if (hitGlobalRerunTrigger && existingTestSet) {
		for (const liveTestFile of existingTestSet) {
			if (!fullDistanceByFile.has(liveTestFile)) {
				fullDistanceByFile.set(liveTestFile, Number.MAX_SAFE_INTEGER);
			}
		}
	}

	const fullAffectedTests = [...fullDistanceByFile.entries()]
		.filter(([file]) => isLivePrecommitTest(file))
		.map(([file, distance]) => ({ file, distance }));

	if (fullAffectedTests.length <= options.maxSelectedFiles) {
		return {
			mode: "related",
			selectedFiles: fullAffectedTests.map((entry) => entry.file).sort(),
			truncatedOverflowFiles: [],
			totalAffectedCount: fullAffectedTests.length,
		};
	}

	// 扇出超过 Tier 1 预算：按「直接改动测试 → 非高扇出聚焦依赖 → 高扇出文件直接单测 → 其余传递依赖」分层选满预算。
	const hubSet = new Set(options.highBlastRadiusMatches.map(normalizeRepoRelativePath));
	const highBlastRadiusGlobs = options.highBlastRadiusPathGlobs ?? [];
	const contractFastGateGlobs = options.contractFastGatePathGlobs ?? [];
	const isHighBlastRadiusHub = (file: string): boolean =>
		hubSet.has(file) ||
		highBlastRadiusGlobs.some((glob) => globMatchesRelativePath(glob, file)) ||
		contractFastGateGlobs.some((glob) => globMatchesRelativePath(glob, file));

	const changedAffinityTokens = new Set<string>();
	for (const seed of allSeeds) {
		if (isPrecommitSafeTestFile(seed) && !isLivePrecommitTest(seed)) continue;
		for (const token of extractDomainAffinityTokens(seed)) {
			changedAffinityTokens.add(token);
		}
	}

	const selectedSet = new Set<string>();
	const selectedFiles: string[] = [];
	const pushSelected = (file: string): void => {
		if (selectedSet.has(file)) return;
		selectedSet.add(file);
		selectedFiles.push(file);
	};

	// Priority 0（永不截断）：本次直接改动/新增的实存 precommit 单测 + 规则显式命中的实存单测。
	const priorityZeroTests = [
		...new Set([...rootInputs.filter(isLivePrecommitTest), ...explicitTests.filter(isLivePrecommitTest)]),
	].sort();
	for (const file of priorityZeroTests) {
		pushSelected(file);
	}
	const effectiveBudget = Math.max(selectedFiles.length, options.maxSelectedFiles);

	const compareByHopThenAffinity = (
		left: { file: string; distance: number },
		right: { file: string; distance: number },
	): number => {
		if (left.distance !== right.distance) return left.distance - right.distance;
		const affinityDiff =
			computeDomainAffinityScore(right.file, changedAffinityTokens) -
			computeDomainAffinityScore(left.file, changedAffinityTokens);
		if (affinityDiff !== 0) return affinityDiff;
		return left.file.localeCompare(right.file);
	};

	// Priority 1：从非高扇出改动文件出发的聚焦 BFS，遇到中心枢纽节点（含未改动但命中 highBlastRadiusPathGlobs / contractFastGatePathGlobs，或直接被导入数 >= 预算）停止向外扩散。
	const focusedDistanceByFile = new Map<string, number>();
	const focusedQueue: string[] = [];
	for (const seed of rootInputs) {
		if (isPrecommitSafeTestFile(seed) || isHighBlastRadiusHub(seed)) continue;
		const directImporterCount = options.reverseDependenciesByTarget.get(seed)?.length ?? 0;
		focusedDistanceByFile.set(seed, 0);
		if (directImporterCount < options.maxSelectedFiles) {
			focusedQueue.push(seed);
		}
	}
	for (let queueIndex = 0; queueIndex < focusedQueue.length; queueIndex++) {
		const current = focusedQueue[queueIndex];
		if (!current) continue;
		const currentDistance = focusedDistanceByFile.get(current) ?? 0;
		for (const importer of options.reverseDependenciesByTarget.get(current) ?? []) {
			if (focusedDistanceByFile.has(importer)) continue;
			focusedDistanceByFile.set(importer, currentDistance + 1);
			const isHubBarrier =
				isHighBlastRadiusHub(importer) ||
				(options.reverseDependenciesByTarget.get(importer)?.length ?? 0) >= options.maxSelectedFiles;
			if (!isHubBarrier && !isPrecommitSafeTestFile(importer)) {
				focusedQueue.push(importer);
			}
		}
	}
	const priorityOneTests = [...focusedDistanceByFile.entries()]
		.filter(([file]) => isLivePrecommitTest(file) && !selectedSet.has(file))
		.map(([file, distance]) => ({ file, distance }))
		.sort(compareByHopThenAffinity);
	for (const entry of priorityOneTests) {
		if (selectedFiles.length >= effectiveBudget) break;
		pushSelected(entry.file);
	}

	// Priority 2：高扇出/被跳过扩展的改动源码文件的直接（hop=1）单测，优先同领域/同名 stem。
	if (selectedFiles.length < effectiveBudget) {
		const directHubTests = new Set<string>();
		for (const seed of rootInputs) {
			if (isPrecommitSafeTestFile(seed)) continue;
			for (const importer of options.reverseDependenciesByTarget.get(seed) ?? []) {
				if (isLivePrecommitTest(importer) && !selectedSet.has(importer)) {
					directHubTests.add(importer);
				}
			}
		}
		const priorityTwoTests = [...directHubTests]
			.map((file) => ({ file, distance: 1 }))
			.sort(compareByHopThenAffinity);
		for (const entry of priorityTwoTests) {
			if (selectedFiles.length >= effectiveBudget) break;
			pushSelected(entry.file);
		}
	}

	// Priority 3：其余完整受影响集合按 hop 距离与领域亲和度补齐至预算上限。
	if (selectedFiles.length < effectiveBudget) {
		const remainingTests = fullAffectedTests
			.filter((entry) => !selectedSet.has(entry.file))
			.sort(compareByHopThenAffinity);
		for (const entry of remainingTests) {
			if (selectedFiles.length >= effectiveBudget) break;
			pushSelected(entry.file);
		}
	}

	const truncatedOverflowFiles = fullAffectedTests
		.map((entry) => entry.file)
		.filter((file) => !selectedSet.has(file))
		.sort();

	return {
		mode: "budgeted-explicit",
		selectedFiles,
		truncatedOverflowFiles,
		totalAffectedCount: fullAffectedTests.length,
	};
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

function extractRelativePathFromVitestAliasExpression(expression: ts.Expression): string | null {
	let current: ts.Expression = expression;
	while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current)) {
		current = current.expression;
	}
	if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) {
		return current.text.startsWith("../") ? current.text : null;
	}
	if (ts.isCallExpression(current) && current.arguments.length >= 2) {
		const callee = current.expression;
		const calleeName = ts.isIdentifier(callee)
			? callee.text
			: ts.isPropertyAccessExpression(callee)
				? callee.name.text
				: null;
		if (calleeName === "resolve" || calleeName === "join") {
			const firstArg = current.arguments[0];
			if (firstArg && ts.isIdentifier(firstArg) && firstArg.text === "__dirname") {
				const literalSegments: string[] = [];
				for (const arg of current.arguments.slice(1)) {
					if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) {
						literalSegments.push(arg.text);
					} else {
						return null;
					}
				}
				if (literalSegments.length > 0 && (literalSegments[0] === ".." || literalSegments[0]?.startsWith("../"))) {
					return join(...literalSegments).replaceAll("\\", "/");
				}
			}
		}
	}
	return null;
}

/**
 * 使用 TypeScript AST 解析 `web-ui/vitest.config.ts` 中 `resolve.alias` 指向根仓 `../src/...`（含多行 `resolve(__dirname, ...)`）
 * 的运行时共享入口，天然排除仅存在于 `web-ui/tsconfig.json` 的纯类型别名（如 `@runtime-trpc`）。
 */
export function extractWebUiRuntimeAliasPathsFromVitestConfig(vitestConfigText: string): string[] {
	const sourceFile = ts.createSourceFile("web-ui/vitest.config.ts", vitestConfigText, ts.ScriptTarget.Latest, true);
	const sharedPaths = new Set<string>();

	const recordTarget = (relativeFromWebUi: string | null): void => {
		if (!relativeFromWebUi || !relativeFromWebUi.startsWith("../")) return;
		const resolvedRelative = normalize(join("web-ui", relativeFromWebUi)).split(sep).join("/");
		if (
			!resolvedRelative.startsWith("..") &&
			(resolvedRelative.startsWith("src/") ||
				resolvedRelative.startsWith("test/") ||
				resolvedRelative.startsWith("scripts/"))
		) {
			sharedPaths.add(resolvedRelative);
		}
	};

	const getPropertyNameText = (name: ts.PropertyName): string | null => {
		if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) {
			return name.text;
		}
		return null;
	};

	const inspectAliasValue = (aliasExpr: ts.Expression): void => {
		let unwrapped = aliasExpr;
		while (
			ts.isParenthesizedExpression(unwrapped) ||
			ts.isAsExpression(unwrapped) ||
			ts.isSatisfiesExpression(unwrapped)
		) {
			unwrapped = unwrapped.expression;
		}
		if (ts.isObjectLiteralExpression(unwrapped)) {
			for (const prop of unwrapped.properties) {
				if (ts.isPropertyAssignment(prop)) {
					recordTarget(extractRelativePathFromVitestAliasExpression(prop.initializer));
				}
			}
			return;
		}
		if (ts.isArrayLiteralExpression(unwrapped)) {
			for (const element of unwrapped.elements) {
				if (!ts.isObjectLiteralExpression(element)) continue;
				for (const prop of element.properties) {
					if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === "replacement") {
						recordTarget(extractRelativePathFromVitestAliasExpression(prop.initializer));
					}
				}
			}
		}
	};

	const visit = (node: ts.Node): void => {
		if (
			ts.isPropertyAssignment(node) &&
			getPropertyNameText(node.name) === "resolve" &&
			ts.isObjectLiteralExpression(node.initializer)
		) {
			for (const subProp of node.initializer.properties) {
				if (ts.isPropertyAssignment(subProp) && getPropertyNameText(subProp.name) === "alias") {
					inspectAliasValue(subProp.initializer);
				}
			}
		}
		ts.forEachChild(node, visit);
	};

	visit(sourceFile);
	return [...sharedPaths].sort();
}

function collectDirectRelativeRootRuntimeImportsFromWebUi(repositoryRootPath: string): string[] {
	const discovered = new Set<string>();

	const scanFile = (absoluteFilePath: string): void => {
		if (!existsSync(absoluteFilePath)) return;
		const sourceText = readFileSync(absoluteFilePath, "utf8");
		if (!sourceText.includes("../")) return;
		const repoRelFile = normalizeRepoRelativePath(relative(repositoryRootPath, absoluteFilePath));
		for (const specifier of collectRuntimeLocalImportSpecifiers(repoRelFile, sourceText)) {
			if (!specifier.startsWith("..")) continue;
			const resolvedTarget = resolveLocalImportTarget(repoRelFile, specifier, repositoryRootPath);
			if (
				resolvedTarget &&
				(resolvedTarget.startsWith("src/") ||
					resolvedTarget.startsWith("test/") ||
					resolvedTarget.startsWith("scripts/"))
			) {
				discovered.add(resolvedTarget);
			}
		}
	};

	const walk = (directoryPath: string): void => {
		if (!existsSync(directoryPath)) return;
		for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
			const entryPath = join(directoryPath, entry.name);
			if (entry.isDirectory()) {
				walk(entryPath);
			} else if (entry.isFile() && /\.(?:[cm]?[jt]sx?)$/u.test(entry.name)) {
				scanFile(entryPath);
			}
		}
	};

	walk(join(repositoryRootPath, "web-ui", "src"));
	scanFile(join(repositoryRootPath, "web-ui", "vitest.setup.ts"));
	return [...discovered].sort();
}

/**
 * 构建 web-ui 仅包含**运行时依赖边**的共享根仓依赖图（起点为 `web-ui/vitest.config.ts` 的 `resolve.alias`
 * 与 `web-ui/src/**`、`web-ui/vitest.setup.ts` 的非类型相对导入，沿 AST 运行时边展开）。
 * 用于精确驱动 `web:test related`，彻底避免经纯类型 `@runtime-trpc` 扇出到数百个纯后端文件。
 */
export function resolveWebUiRuntimeOnlyDependencyGraph(
	webUiVitestConfigText: string,
	repositoryRootPath: string,
): WebUiSharedRuntimeDependencyGraph {
	const aliasEntryPaths = extractWebUiRuntimeAliasPathsFromVitestConfig(webUiVitestConfigText);
	const relativeDirectEntryPaths = collectDirectRelativeRootRuntimeImportsFromWebUi(repositoryRootPath);
	const directEntryPaths = [...new Set([...aliasEntryPaths, ...relativeDirectEntryPaths])].sort();
	const dependencyToEntriesSet = new Map<string, Set<string>>();
	const importsCache = new Map<string, string[]>();

	const getRuntimeLocalImports = (repoRelativeFilePath: string): string[] => {
		const cached = importsCache.get(repoRelativeFilePath);
		if (cached) return cached;
		const absolutePath = join(repositoryRootPath, repoRelativeFilePath);
		if (!existsSync(absolutePath)) {
			importsCache.set(repoRelativeFilePath, []);
			return [];
		}
		const sourceText = readFileSync(absolutePath, "utf8");
		const resolvedTargets: string[] = [];
		for (const specifier of collectRuntimeLocalImportSpecifiers(repoRelativeFilePath, sourceText)) {
			const target = resolveLocalImportTarget(repoRelativeFilePath, specifier, repositoryRootPath);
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
			for (const importedFile of getRuntimeLocalImports(current)) {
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

type StaticPrimitiveValue = string | boolean | number | null | undefined;
type StaticEvalResult = { known: true; value: StaticPrimitiveValue; reasons: string[] } | { known: false };

function mergeUniqueReasons(left: readonly string[], right: readonly string[]): string[] {
	return [...new Set([...left, ...right])];
}

function unwrapExpressionForStaticEval(expr: ts.Expression): ts.Expression {
	let current = expr;
	while (
		ts.isParenthesizedExpression(current) ||
		ts.isAsExpression(current) ||
		ts.isSatisfiesExpression(current) ||
		ts.isNonNullExpression(current)
	) {
		current = current.expression;
	}
	return current;
}

function readProcessEnvKeyAccess(expr: ts.Expression): string | null {
	const unwrapped = unwrapExpressionForStaticEval(expr);
	if (ts.isPropertyAccessExpression(unwrapped)) {
		const target = unwrapExpressionForStaticEval(unwrapped.expression);
		if (
			ts.isPropertyAccessExpression(target) &&
			ts.isIdentifier(target.expression) &&
			target.expression.text === "process" &&
			target.name.text === "env"
		) {
			return unwrapped.name.text;
		}
	}
	if (ts.isElementAccessExpression(unwrapped)) {
		const target = unwrapExpressionForStaticEval(unwrapped.expression);
		if (
			ts.isPropertyAccessExpression(target) &&
			ts.isIdentifier(target.expression) &&
			target.expression.text === "process" &&
			target.name.text === "env" &&
			(ts.isStringLiteral(unwrapped.argumentExpression) ||
				ts.isNoSubstitutionTemplateLiteral(unwrapped.argumentExpression))
		) {
			return unwrapped.argumentExpression.text;
		}
	}
	return null;
}

// Vitest worker / canary / setupFiles 会在实际测试执行期注入或覆盖以下环境变量；
// 计划进程（run-affected-checks）中的值不能代表 worker 运行时值，必须按 unknown(fail-closed) 处理。
const WORKER_MUTATED_ENV_VAR_NAMES = new Set([
	"NODE_OPTIONS",
	"VITEST",
	"VITEST_WORKER_ID",
	"VITEST_POOL_ID",
	"VITEST_MODE",
	"NODE_ENV",
	"TEST",
	"HOME",
	"TMPDIR",
	"XDG_CONFIG_HOME",
	"KANBAN_TEST_HEAVY_SLOT_EXCLUSIVE",
	"KANBAN_DIAGNOSTIC_EVENT_JOURNAL_ROOT_DIR",
	"KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT",
	"KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT",
	"KANBAN_TASK_INCIDENT_EVENT_ARCHIVE_ROOT",
	"KANBAN_RUNTIME_PROCESS_LOG_ROOT_DIR",
	"KANBAN_UNREADABLE_PERSISTED_STATE_PRESERVATION_ROOT",
	"KANBAN_DISPATCHED_WORK_MONITORING_STORAGE_ROOT",
	"KANBAN_DISPATCHED_WORK_MONITORING_DISABLED",
]);

function evaluateStaticSkipConditionExpression(
	expression: ts.Expression,
	bindings: ReadonlyMap<string, StaticEvalResult>,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
): StaticEvalResult {
	const expr = unwrapExpressionForStaticEval(expression);

	if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
		return { known: true, value: expr.text, reasons: [] };
	}
	if (ts.isNumericLiteral(expr)) {
		return { known: true, value: Number(expr.text), reasons: [] };
	}
	if (expr.kind === ts.SyntaxKind.TrueKeyword) {
		return { known: true, value: true, reasons: [] };
	}
	if (expr.kind === ts.SyntaxKind.FalseKeyword) {
		return { known: true, value: false, reasons: [] };
	}
	if (expr.kind === ts.SyntaxKind.NullKeyword) {
		return { known: true, value: null, reasons: [] };
	}
	if (ts.isIdentifier(expr)) {
		if (expr.text === "undefined") {
			return { known: true, value: undefined, reasons: [] };
		}
		return bindings.get(expr.text) ?? { known: false };
	}

	// process.platform
	if (
		ts.isPropertyAccessExpression(expr) &&
		ts.isIdentifier(expr.expression) &&
		expr.expression.text === "process" &&
		expr.name.text === "platform"
	) {
		return { known: true, value: platform, reasons: [`platform=${platform}`] };
	}

	// process.env.KEY / process.env["KEY"]
	const envKey = readProcessEnvKeyAccess(expr);
	if (envKey !== null) {
		if (WORKER_MUTATED_ENV_VAR_NAMES.has(envKey)) {
			return { known: false };
		}
		return { known: true, value: env[envKey], reasons: [envKey] };
	}

	// !expr
	if (ts.isPrefixUnaryExpression(expr) && expr.operator === ts.SyntaxKind.ExclamationToken) {
		const inner = evaluateStaticSkipConditionExpression(expr.operand, bindings, env, platform);
		if (!inner.known) return { known: false };
		return { known: true, value: !inner.value, reasons: inner.reasons };
	}

	// Boolean(x) / expr.trim() / expr?.trim()
	if (ts.isCallExpression(expr)) {
		const callee = unwrapExpressionForStaticEval(expr.expression);
		if (ts.isIdentifier(callee) && callee.text === "Boolean" && expr.arguments.length === 1 && expr.arguments[0]) {
			const inner = evaluateStaticSkipConditionExpression(expr.arguments[0], bindings, env, platform);
			if (!inner.known) return { known: false };
			return { known: true, value: Boolean(inner.value), reasons: inner.reasons };
		}
		if (ts.isPropertyAccessExpression(callee) && callee.name.text === "trim" && expr.arguments.length === 0) {
			const target = evaluateStaticSkipConditionExpression(callee.expression, bindings, env, platform);
			if (!target.known) return { known: false };
			if (target.value === null || target.value === undefined) {
				if (callee.questionDotToken) {
					return { known: true, value: undefined, reasons: target.reasons };
				}
				return { known: false };
			}
			if (typeof target.value === "string") {
				return { known: true, value: target.value.trim(), reasons: target.reasons };
			}
			return { known: false };
		}
		return { known: false };
	}

	if (ts.isBinaryExpression(expr)) {
		const op = expr.operatorToken.kind;
		if (op === ts.SyntaxKind.BarBarToken) {
			const left = evaluateStaticSkipConditionExpression(expr.left, bindings, env, platform);
			if (!left.known) return { known: false };
			if (left.value) return left;
			const right = evaluateStaticSkipConditionExpression(expr.right, bindings, env, platform);
			if (!right.known) return { known: false };
			return { known: true, value: right.value, reasons: mergeUniqueReasons(left.reasons, right.reasons) };
		}
		if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
			const left = evaluateStaticSkipConditionExpression(expr.left, bindings, env, platform);
			if (!left.known) return { known: false };
			if (!left.value) return left;
			const right = evaluateStaticSkipConditionExpression(expr.right, bindings, env, platform);
			if (!right.known) return { known: false };
			return { known: true, value: right.value, reasons: mergeUniqueReasons(left.reasons, right.reasons) };
		}
		if (op === ts.SyntaxKind.QuestionQuestionToken) {
			const left = evaluateStaticSkipConditionExpression(expr.left, bindings, env, platform);
			if (!left.known) return { known: false };
			if (left.value !== null && left.value !== undefined) return left;
			const right = evaluateStaticSkipConditionExpression(expr.right, bindings, env, platform);
			if (!right.known) return { known: false };
			return { known: true, value: right.value, reasons: mergeUniqueReasons(left.reasons, right.reasons) };
		}
		if (
			op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
			op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
			op === ts.SyntaxKind.EqualsEqualsToken ||
			op === ts.SyntaxKind.ExclamationEqualsToken
		) {
			const left = evaluateStaticSkipConditionExpression(expr.left, bindings, env, platform);
			const right = evaluateStaticSkipConditionExpression(expr.right, bindings, env, platform);
			if (!left.known || !right.known) return { known: false };
			const reasons = mergeUniqueReasons(left.reasons, right.reasons);
			if (op === ts.SyntaxKind.EqualsEqualsEqualsToken) {
				return { known: true, value: left.value === right.value, reasons };
			}
			if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
				return { known: true, value: left.value !== right.value, reasons };
			}
			const leftNullish = left.value === null || left.value === undefined;
			const rightNullish = right.value === null || right.value === undefined;
			if (leftNullish || rightNullish) {
				const equalNullish = leftNullish && rightNullish;
				return {
					known: true,
					value: op === ts.SyntaxKind.EqualsEqualsToken ? equalNullish : !equalNullish,
					reasons,
				};
			}
			return { known: false };
		}
	}

	return { known: false };
}

interface ParsedTestRegistrationCall {
	rootName: "describe" | "it" | "test";
	modifiers: Array<{ kind: "prop"; name: string } | { kind: "call"; name: string; args: readonly ts.Expression[] }>;
	outermostArgs: readonly ts.Expression[];
}

function parseTestRegistrationCall(expression: ts.Expression): ParsedTestRegistrationCall | null {
	const unwrapped = unwrapExpressionForStaticEval(expression);
	if (!ts.isCallExpression(unwrapped)) return null;

	const outermostArgs = unwrapped.arguments;
	const reversedModifiers: ParsedTestRegistrationCall["modifiers"] = [];
	let current: ts.Expression = unwrapped.expression;

	while (true) {
		current = unwrapExpressionForStaticEval(current);
		if (ts.isIdentifier(current)) {
			if (current.text === "describe" || current.text === "it" || current.text === "test") {
				return {
					rootName: current.text,
					modifiers: reversedModifiers.reverse(),
					outermostArgs,
				};
			}
			return null;
		}
		if (ts.isPropertyAccessExpression(current)) {
			reversedModifiers.push({ kind: "prop", name: current.name.text });
			current = current.expression;
			continue;
		}
		if (ts.isCallExpression(current)) {
			const innerCallee = unwrapExpressionForStaticEval(current.expression);
			if (ts.isPropertyAccessExpression(innerCallee)) {
				reversedModifiers.push({ kind: "call", name: innerCallee.name.text, args: current.arguments });
				current = innerCallee.expression;
				continue;
			}
			return null;
		}
		return null;
	}
}

const SAFE_VITEST_NON_TEST_CALL_NAMES = new Set(["beforeAll", "afterAll", "beforeEach", "afterEach"]);
// 不包含 vi.hoisted：其回调在顶层求值期立即执行，可能修改 process.env 或动态注册测试，必须按 fail-closed 保留。
const SAFE_VI_SETUP_METHODS = new Set(["mock", "doMock", "setConfig", "useFakeTimers", "useRealTimers"]);

const SAFE_VARIABLE_INITIALIZER_CALL_NAMES = new Set([
	"Boolean",
	"String",
	"Number",
	"resolve",
	"join",
	"dirname",
	"basename",
	"fileURLToPath",
	"promisify",
	"createRequire",
	"computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts",
	"createSpawnedChildProcessRegistrySigkilledAfterEachTest",
]);

const SAFE_PURE_MEMBER_METHOD_NAMES = new Set([
	"trim",
	"toLowerCase",
	"toUpperCase",
	"startsWith",
	"endsWith",
	"includes",
]);

const SAFE_PURE_ARRAY_TRANSFORM_METHOD_NAMES = new Set(["map", "flatMap", "filter"]);

function isRootedInIdentifier(expr: ts.Expression, identifierName: string): boolean {
	let current = unwrapExpressionForStaticEval(expr);
	while (true) {
		if (ts.isIdentifier(current)) {
			return current.text === identifierName;
		}
		if (ts.isPropertyAccessExpression(current)) {
			current = unwrapExpressionForStaticEval(current.expression);
			continue;
		}
		if (ts.isCallExpression(current)) {
			current = unwrapExpressionForStaticEval(current.expression);
			continue;
		}
		return false;
	}
}

function isSafePureVariableInitializerCall(call: ts.CallExpression): boolean {
	if (parseTestRegistrationCall(call) !== null) {
		return false;
	}
	const callee = unwrapExpressionForStaticEval(call.expression);
	if (ts.isIdentifier(callee)) {
		return SAFE_VARIABLE_INITIALIZER_CALL_NAMES.has(callee.text);
	}
	if (ts.isPropertyAccessExpression(callee)) {
		if (isRootedInIdentifier(callee.expression, "z")) {
			return true;
		}
		if (SAFE_PURE_MEMBER_METHOD_NAMES.has(callee.name.text)) {
			return true;
		}
		// 对 .map / .flatMap / .filter 允许展开纯参数矩阵，但必须递归审查其回调体内不含非纯调用或 env 改写。
		if (SAFE_PURE_ARRAY_TRANSFORM_METHOD_NAMES.has(callee.name.text)) {
			return call.arguments.every((arg) => {
				const unwrappedArg = unwrapExpressionForStaticEval(arg);
				if (ts.isArrowFunction(unwrappedArg) || ts.isFunctionExpression(unwrappedArg)) {
					return !nodeContainsUnsafeVariableInitializerExpression(unwrappedArg.body);
				}
				return false;
			});
		}
	}
	return false;
}

function collectDeclaredBindingNames(bindingName: ts.BindingName, out: Set<string>): void {
	if (ts.isIdentifier(bindingName)) {
		out.add(bindingName.text);
		return;
	}
	for (const element of bindingName.elements) {
		if (ts.isOmittedExpression(element)) continue;
		collectDeclaredBindingNames(element.name, out);
	}
}

function isSafeNonTestSetupCall(expression: ts.Expression): boolean {
	const unwrapped = unwrapExpressionForStaticEval(expression);
	if (!ts.isCallExpression(unwrapped)) return false;
	const callee = unwrapExpressionForStaticEval(unwrapped.expression);
	if (ts.isIdentifier(callee)) {
		return SAFE_VITEST_NON_TEST_CALL_NAMES.has(callee.text);
	}
	if (
		ts.isPropertyAccessExpression(callee) &&
		ts.isIdentifier(callee.expression) &&
		callee.expression.text === "vi" &&
		SAFE_VI_SETUP_METHODS.has(callee.name.text)
	) {
		return true;
	}
	return false;
}

function nodeContainsUnsafeVariableInitializerExpression(rootNode: ts.Node): boolean {
	let foundUnsafe = false;
	const visit = (node: ts.Node): void => {
		if (foundUnsafe) return;
		if (ts.isFunctionLike(node)) return;
		if (ts.isCallExpression(node)) {
			if (!isSafePureVariableInitializerCall(node)) {
				foundUnsafe = true;
				return;
			}
		}
		if (
			ts.isBinaryExpression(node) &&
			node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
			readProcessEnvKeyAccess(node.left) !== null
		) {
			foundUnsafe = true;
			return;
		}
		ts.forEachChild(node, visit);
	};
	visit(rootNode);
	return foundUnsafe;
}

/**
 * 严格 fail-closed 静态分析测试文件是否在当前环境与平台下所有用例必然跳过（env-gated / 异平台串行测试）。
 * 仅当文件内所有测试注册均可由不可变顶层/外层 `const`、`process.env`、`process.platform` 与 `skipIf`/`runIf`
 * 静态确证跳过，且不含未知动态注册或未门控用例时返回 `alwaysSkipped: true`。
 */
export function analyzeAlwaysSkippedTestFile(
	filePath: string,
	sourceText: string,
	options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): AlwaysSkippedTestFileAnalysis {
	const env = options.env ?? process.env;
	const platform = options.platform ?? process.platform;
	const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
	const collectedReasons = new Set<string>();

	const analyzeStatements = (
		statements: readonly ts.Statement[],
		parentBindings: ReadonlyMap<string, StaticEvalResult>,
	): { ok: boolean; testCount: number } => {
		const bindings = new Map(parentBindings);
		let testCount = 0;

		for (const statement of statements) {
			if (
				ts.isImportDeclaration(statement) ||
				ts.isTypeAliasDeclaration(statement) ||
				ts.isInterfaceDeclaration(statement) ||
				ts.isEnumDeclaration(statement) ||
				ts.isEmptyStatement(statement)
			) {
				continue;
			}

			if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
				if (statement.name) {
					bindings.delete(statement.name.text);
				}
				continue;
			}

			if (ts.isVariableStatement(statement)) {
				const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
				for (const decl of statement.declarationList.declarations) {
					if (decl.initializer && nodeContainsUnsafeVariableInitializerExpression(decl.initializer)) {
						return { ok: false, testCount };
					}
					const declaredNames = new Set<string>();
					collectDeclaredBindingNames(decl.name, declaredNames);
					for (const declaredName of declaredNames) {
						bindings.delete(declaredName);
					}
					if (isConst && ts.isIdentifier(decl.name) && decl.initializer) {
						const evaluated = evaluateStaticSkipConditionExpression(decl.initializer, bindings, env, platform);
						if (evaluated.known) {
							bindings.set(decl.name.text, evaluated);
						}
					}
				}
				continue;
			}

			if (ts.isExpressionStatement(statement)) {
				const parsedCall = parseTestRegistrationCall(statement.expression);
				if (parsedCall) {
					// 注册调用的参数（如 it.skipIf(...)(register(), () => {}) 的标题/选项实参或修饰器实参）会在 JS 求值期立即执行；
					// 若任一非函数实参包含未知函数调用或 env 改写，必须按 fail-closed 保留该文件不可静态跳过。
					for (const arg of parsedCall.outermostArgs) {
						if (nodeContainsUnsafeVariableInitializerExpression(arg)) {
							return { ok: false, testCount };
						}
					}
					for (const modifier of parsedCall.modifiers) {
						if (modifier.kind === "call") {
							for (const arg of modifier.args) {
								if (nodeContainsUnsafeVariableInitializerExpression(arg)) {
									return { ok: false, testCount };
								}
							}
						}
					}
					let staticallySkipped = false;
					for (const modifier of parsedCall.modifiers) {
						if (modifier.kind === "prop" && modifier.name === "skip") {
							staticallySkipped = true;
							collectedReasons.add("explicit .skip");
							break;
						}
						if (
							modifier.kind === "call" &&
							modifier.name === "skipIf" &&
							modifier.args.length === 1 &&
							modifier.args[0]
						) {
							const cond = evaluateStaticSkipConditionExpression(modifier.args[0], bindings, env, platform);
							if (cond.known && Boolean(cond.value)) {
								staticallySkipped = true;
								for (const reason of cond.reasons.length > 0 ? cond.reasons : ["skipIf(true)"]) {
									collectedReasons.add(reason);
								}
								break;
							}
						}
						if (
							modifier.kind === "call" &&
							modifier.name === "runIf" &&
							modifier.args.length === 1 &&
							modifier.args[0]
						) {
							const cond = evaluateStaticSkipConditionExpression(modifier.args[0], bindings, env, platform);
							if (cond.known && !cond.value) {
								staticallySkipped = true;
								for (const reason of cond.reasons.length > 0 ? cond.reasons : ["runIf(false)"]) {
									collectedReasons.add(reason);
								}
								break;
							}
						}
					}

					if (staticallySkipped) {
						testCount += 1;
						continue;
					}

					if (parsedCall.rootName === "describe") {
						const callbackArg = [...parsedCall.outermostArgs]
							.reverse()
							.find(
								(arg): arg is ts.ArrowFunction | ts.FunctionExpression =>
									(ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) && ts.isBlock(arg.body),
							);
						if (!callbackArg || !ts.isBlock(callbackArg.body)) {
							return { ok: false, testCount };
						}
						// describe.each / describe 回调参数会遮蔽外层同名绑定，进入子块前必须先移除这些参数名。
						const callbackBindings = new Map(bindings);
						for (const param of callbackArg.parameters) {
							const paramNames = new Set<string>();
							collectDeclaredBindingNames(param.name, paramNames);
							for (const paramName of paramNames) {
								callbackBindings.delete(paramName);
							}
						}
						const nested = analyzeStatements(callbackArg.body.statements, callbackBindings);
						if (!nested.ok || nested.testCount === 0) {
							return { ok: false, testCount };
						}
						testCount += nested.testCount;
						continue;
					}

					return { ok: false, testCount };
				}

				if (isSafeNonTestSetupCall(statement.expression)) {
					continue;
				}
				return { ok: false, testCount };
			}

			return { ok: false, testCount };
		}

		return { ok: true, testCount };
	};

	const result = analyzeStatements(sourceFile.statements, new Map());
	if (!result.ok || result.testCount === 0) {
		return { alwaysSkipped: false, reasons: [] };
	}
	return {
		alwaysSkipped: true,
		reasons: [...collectedReasons].sort(),
	};
}

const BIOME_GLOBAL_CONFIG_TRIGGER_PATHS = new Set(["biome.json", "biome.jsonc", "package.json"]);
const BIOME_CANDIDATE_FILE_EXTENSION_PATTERN = /\.(?:[cm]?[jt]sx?|jsonc?|css)$/u;

export function resolveBiomeCheckPlan(options: {
	changedFiles: readonly string[];
	changedFilesDetectionDegraded: boolean;
	repositoryRootPath: string;
	maxScopedFiles?: number;
}): BiomeCheckPlan {
	if (options.changedFilesDetectionDegraded) {
		return { mode: "full", targets: [], reason: "git change detection degraded; falling back to full biome check" };
	}
	const maxScopedFiles = options.maxScopedFiles ?? DEFAULT_MAX_SCOPED_BIOME_FILES;
	const normalized = [...new Set(options.changedFiles.map(normalizeRepoRelativePath).filter(Boolean))].sort();
	for (const file of normalized) {
		if (BIOME_GLOBAL_CONFIG_TRIGGER_PATHS.has(file) || file.startsWith("grit/")) {
			return { mode: "full", targets: [], reason: `global Biome config/plugin changed (${file})` };
		}
	}
	const targets = normalized.filter(
		(file) => BIOME_CANDIDATE_FILE_EXTENSION_PATTERN.test(file) && existsSync(join(options.repositoryRootPath, file)),
	);
	if (targets.length === 0) {
		return { mode: "skip", targets: [], reason: "no Biome-covered changed files" };
	}
	if (targets.length > maxScopedFiles) {
		return {
			mode: "full",
			targets: [],
			reason: `changed Biome files (${targets.length}) exceed scoped limit (${maxScopedFiles})`,
		};
	}
	return {
		mode: "scoped",
		targets,
		reason: `${targets.length} changed files`,
	};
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

export function resolveMaxAffectedPrecommitFiles(options: {
	cliMaxPrecommitFiles?: number | null;
	env?: NodeJS.ProcessEnv;
	policy?: MainlineTestTrainPolicy | null;
}): number {
	if (
		typeof options.cliMaxPrecommitFiles === "number" &&
		Number.isInteger(options.cliMaxPrecommitFiles) &&
		options.cliMaxPrecommitFiles >= 0
	) {
		return options.cliMaxPrecommitFiles;
	}
	const rawEnv = (options.env ?? process.env)[CHECK_TASK_MAX_PRECOMMIT_FILES_ENV_VAR]?.trim();
	if (rawEnv !== undefined && rawEnv.length > 0 && /^\d+$/u.test(rawEnv)) {
		const parsed = Number.parseInt(rawEnv, 10);
		if (Number.isSafeInteger(parsed) && parsed >= 0) {
			return parsed;
		}
	}
	const policyCap = options.policy?.tier1MaxAffectedPrecommitFiles;
	if (typeof policyCap === "number" && Number.isInteger(policyCap) && policyCap >= 0) {
		return policyCap;
	}
	return DEFAULT_MAX_AFFECTED_PRECOMMIT_FILES;
}

export function analyzeAffectedChecksPlan(options: {
	changedFiles: readonly string[];
	rootPackageWebInputsUnchanged?: boolean;
	webUiSharedRuntimePaths?: readonly string[];
	webUiSharedRuntimeDependencyGraph?: WebUiSharedRuntimeDependencyGraph;
	webUiRuntimeDependencyGraph?: WebUiSharedRuntimeDependencyGraph;
	rootReverseDependenciesByTarget?: ReadonlyMap<string, readonly string[]>;
	existingPrecommitTestFiles?: ReadonlySet<string>;
	alwaysSkippedIntegrationFiles?: ReadonlyMap<string, readonly string[]>;
	policy: MainlineTestTrainPolicy | null;
	allIntegrationTestFiles: readonly string[];
	maxIntegrationFiles?: number;
	maxPrecommitFiles?: number;
}): AffectedChecksPlan {
	const changedFiles = [...new Set(options.changedFiles.map(normalizeRepoRelativePath).filter(Boolean))].sort();

	const typecheckDependencyToDirectEntries: Record<string, string[]> = {};
	if (options.webUiSharedRuntimeDependencyGraph) {
		Object.assign(
			typecheckDependencyToDirectEntries,
			options.webUiSharedRuntimeDependencyGraph.dependencyToDirectEntries,
		);
	}
	for (const directPath of options.webUiSharedRuntimePaths ?? []) {
		const normalized = normalizeRepoRelativePath(directPath);
		if (!typecheckDependencyToDirectEntries[normalized]) {
			typecheckDependencyToDirectEntries[normalized] = [normalized];
		}
	}

	const runtimeDependencyToDirectEntries: Record<string, string[]> = options.webUiRuntimeDependencyGraph
		? { ...options.webUiRuntimeDependencyGraph.dependencyToDirectEntries }
		: typecheckDependencyToDirectEntries;

	const highBlastRadiusGlobs = options.policy?.highBlastRadiusPathGlobs ?? [];
	const contractFastGateGlobs = options.policy?.contractFastGatePathGlobs ?? [];
	const platformSpecificGlobs = options.policy?.platformSpecificPathGlobs ?? [];

	const highBlastRadiusMatches = changedFiles.filter((file) =>
		highBlastRadiusGlobs.some((glob) => globMatchesRelativePath(glob, file)),
	);
	const platformSpecificMatches = changedFiles.filter((file) =>
		platformSpecificGlobs.some((glob) => globMatchesRelativePath(glob, file)),
	);

	const rootPackageChanged = changedFiles.includes("package.json");
	const touchedWebUiFullTrigger =
		(rootPackageChanged && !options.rootPackageWebInputsUnchanged) ||
		changedFiles.some((file) => WEB_UI_FULL_TEST_TRIGGER_PATHS.has(file));
	const touchedWebUiSourceFiles = changedFiles.filter(
		(file) => file.startsWith("web-ui/src/") && /\.(?:[cm]?[jt]sx?|css)$/u.test(file),
	);
	const touchedWebUiOtherTsFiles = changedFiles.filter(
		(file) => file.startsWith("web-ui/") && !file.startsWith("web-ui/src/") && /\.(?:[cm]?[jt]sx?)$/u.test(file),
	);
	const touchedTypecheckSharedRuntimeFiles = changedFiles.filter((file) =>
		Boolean(typecheckDependencyToDirectEntries[file]),
	);
	const touchedRuntimeSharedRuntimeFiles = changedFiles.filter((file) =>
		Boolean(runtimeDependencyToDirectEntries[file]),
	);

	const runWebTypecheck =
		rootPackageChanged ||
		touchedWebUiFullTrigger ||
		touchedWebUiSourceFiles.length > 0 ||
		touchedWebUiOtherTsFiles.length > 0 ||
		touchedTypecheckSharedRuntimeFiles.length > 0;

	let webTestMode: "skip" | "related" | "full" = "skip";
	let webSkipReason: string | null = null;
	const webRelatedInputSet = new Set<string>();

	if (touchedWebUiFullTrigger) {
		webTestMode = "full";
	} else if (touchedWebUiSourceFiles.length > 0 || touchedRuntimeSharedRuntimeFiles.length > 0) {
		webTestMode = "related";
		for (const file of touchedWebUiSourceFiles) {
			webRelatedInputSet.add(file.slice("web-ui/".length));
		}
		for (const file of touchedRuntimeSharedRuntimeFiles) {
			webRelatedInputSet.add(`../${file}`);
			for (const directEntry of runtimeDependencyToDirectEntries[file] ?? []) {
				webRelatedInputSet.add(`../${directEntry}`);
			}
		}
	} else if (touchedTypecheckSharedRuntimeFiles.length > 0) {
		webSkipReason = "only type-only web-ui contract dependencies changed (covered by web:typecheck)";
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
	const explicitIntegrationTestSet = new Set<string>();
	const allIntegrationSet = new Set(options.allIntegrationTestFiles.map(normalizeRepoRelativePath));
	for (const file of changedFiles) {
		for (const rule of NON_SRC_EXPLICIT_PRECOMMIT_TEST_RULES) {
			if (rule.pathGlobs.some((glob) => globMatchesRelativePath(glob, file))) {
				for (const testFile of rule.testFiles) {
					const normalizedTest = normalizeRepoRelativePath(testFile);
					if (isPrecommitSafeTestFile(normalizedTest)) {
						explicitPrecommitTestSet.add(normalizedTest);
					} else if (
						INTEGRATION_TEST_FILE_PATTERN.test(normalizedTest) &&
						(allIntegrationSet.size === 0 || allIntegrationSet.has(normalizedTest))
					) {
						explicitIntegrationTestSet.add(normalizedTest);
					}
				}
			}
		}
	}

	const deferredSkippedFiles = options.alwaysSkippedIntegrationFiles
		? new Set(options.alwaysSkippedIntegrationFiles.keys())
		: undefined;
	const integrationSelection = selectAffectedIntegrationTests({
		changedFiles,
		allIntegrationTestFiles: options.allIntegrationTestFiles,
		maxSelectedFiles: options.maxIntegrationFiles ?? DEFAULT_MAX_AFFECTED_INTEGRATION_FILES,
		deferredSkippedFiles,
	});
	const existingSelectedIntegrationSet = new Set(integrationSelection.selectedFiles);
	const mergedSelectedIntegrationFiles = [
		...integrationSelection.selectedFiles,
		...[...explicitIntegrationTestSet].filter((file) => !existingSelectedIntegrationSet.has(file)).sort(),
	];

	const mergedSelectedIntegrationSet = new Set(mergedSelectedIntegrationFiles);
	const dedupedTruncatedIntegrationOverflowFiles = integrationSelection.truncatedOverflowFiles.filter(
		(file) => !mergedSelectedIntegrationSet.has(file),
	);
	const selectedParallelIntegrationTestFiles: string[] = [];
	const selectedRunnableSerialIntegrationTestFiles: string[] = [];
	const skippedEnvGatedSerialIntegrationTestFiles: SkippedIntegrationTestFileEntry[] = [];
	for (const file of mergedSelectedIntegrationFiles) {
		if (!SERIAL_INTEGRATION_FILE_SET.has(file)) {
			selectedParallelIntegrationTestFiles.push(file);
			continue;
		}
		const skipReasons = options.alwaysSkippedIntegrationFiles?.get(file);
		if (skipReasons !== undefined) {
			skippedEnvGatedSerialIntegrationTestFiles.push({ file, reasons: [...skipReasons] });
		} else {
			selectedRunnableSerialIntegrationTestFiles.push(file);
		}
	}

	const explicitPrecommitTestFiles = [...explicitPrecommitTestSet].sort();
	const effectiveMaxPrecommitFiles = resolveMaxAffectedPrecommitFiles({
		cliMaxPrecommitFiles: options.maxPrecommitFiles,
		env: {},
		policy: options.policy,
	});

	const precommitSelection: BudgetedPrecommitTestSelection =
		rootRelatedInputFiles.length === 0 && explicitPrecommitTestFiles.length === 0
			? { mode: "skip", selectedFiles: [], truncatedOverflowFiles: [], totalAffectedCount: 0 }
			: options.rootReverseDependenciesByTarget
				? selectBudgetedPrecommitSafeTestFiles({
						rootRelatedInputFiles,
						explicitPrecommitTestFiles,
						highBlastRadiusMatches,
						highBlastRadiusPathGlobs: highBlastRadiusGlobs,
						contractFastGatePathGlobs: contractFastGateGlobs,
						reverseDependenciesByTarget: options.rootReverseDependenciesByTarget,
						existingPrecommitTestFiles: options.existingPrecommitTestFiles,
						maxSelectedFiles: effectiveMaxPrecommitFiles,
					})
				: { mode: "related", selectedFiles: [], truncatedOverflowFiles: [], totalAffectedCount: 0 };

	return {
		changedFiles,
		...(options.rootPackageWebInputsUnchanged ? { rootPackageWebInputsUnchanged: true } : {}),
		runWebTypecheck,
		webSkipReason,
		webTestMode,
		webRelatedInputFiles: [...webRelatedInputSet].sort(),
		rootRelatedInputFiles,
		explicitPrecommitTestFiles,
		precommitTestMode: precommitSelection.mode,
		selectedPrecommitTestFiles: precommitSelection.selectedFiles,
		truncatedPrecommitOverflowFiles: precommitSelection.truncatedOverflowFiles,
		totalAffectedPrecommitCount: precommitSelection.totalAffectedCount,
		maxPrecommitFiles: effectiveMaxPrecommitFiles,
		selectedIntegrationTestFiles: mergedSelectedIntegrationFiles,
		selectedParallelIntegrationTestFiles,
		selectedRunnableSerialIntegrationTestFiles,
		skippedEnvGatedSerialIntegrationTestFiles,
		truncatedIntegrationOverflowFiles: dedupedTruncatedIntegrationOverflowFiles,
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

function runGitNullSeparatedPaths(
	repositoryRootPath: string,
	args: readonly string[],
): { ok: true; paths: string[] } | { ok: false } {
	try {
		const stdout = execFileSync("git", ["-c", "core.quotePath=false", ...args], {
			cwd: repositoryRootPath,
			env: createCleanGitEnvironment(),
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return {
			ok: true,
			paths: stdout.split("\0").filter((entry) => entry.length > 0),
		};
	} catch {
		return { ok: false };
	}
}

export function resolveChangedFilesInWorktreeWithStatus(
	repositoryRootPath: string,
	explicitBaseRef: string | null,
): ChangedFilesResolutionResult {
	let mergeBaseCommit: string | null = null;
	let degraded = false;
	if (explicitBaseRef) {
		const lines = runGitLines(repositoryRootPath, ["--no-replace-objects", "merge-base", explicitBaseRef, "HEAD"], {
			required: true,
		});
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
		if (!mergeBaseCommit) {
			degraded = true;
		}
	}

	const changedSet = new Set<string>();
	const gitCommands: string[][] = [];
	if (mergeBaseCommit) {
		gitCommands.push(["diff", "--name-only", "-z", mergeBaseCommit, "HEAD"]);
	}
	gitCommands.push(
		["diff", "--name-only", "-z"],
		["diff", "--cached", "--name-only", "-z"],
		["ls-files", "--others", "--exclude-standard", "-z"],
	);
	for (const commandArgs of gitCommands) {
		const result = runGitNullSeparatedPaths(repositoryRootPath, commandArgs);
		if (!result.ok) {
			degraded = true;
			continue;
		}
		for (const file of result.paths) {
			changedSet.add(normalizeRepoRelativePath(file));
		}
	}
	// 保留已删除路径，确保高扇出提示、前端 typecheck 与领域集成测试不会因文件被删而静默漏检。
	return {
		changedFiles: [...changedSet].sort(),
		degraded,
		mergeBaseCommit,
	};
}

export function resolveChangedFilesInWorktree(repositoryRootPath: string, explicitBaseRef: string | null): string[] {
	return resolveChangedFilesInWorktreeWithStatus(repositoryRootPath, explicitBaseRef).changedFiles;
}

// 开发核验只读已绑定的缓存，不联网或推动本机 main。显式 --base 仍由调用者固定。
export async function resolveCheckTaskChanges(root: string, explicitBase: string | null) {
	const ref = explicitBase ? null : await publicMainRef(root);
	const cached = ref && runGitLines(root, ["--no-replace-objects", "rev-parse", "--verify", `${ref}^{commit}`])[0];
	return resolveChangedFilesInWorktreeWithStatus(root, explicitBase ?? cached ?? null);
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

function launchCheck(
	options: AffectedCommand,
	output?: (chunk: Buffer) => void,
): Promise<{
	exitCode: number;
	signal: NodeJS.Signals | null;
	notStarted?: "tool_unavailable";
	forwarded?: "SIGINT" | "SIGTERM";
}> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(options.command, [...options.args], {
			cwd: options.cwd,
			env: options.env ?? process.env,
			stdio: output ? ["inherit", "pipe", "pipe"] : "inherit",
			shell: process.platform === "win32" && options.command.toLowerCase().endsWith(".cmd"),
		});
		if (output) {
			child.stdout?.on("data", output).pipe(process.stdout, { end: false });
			child.stderr?.on("data", output).pipe(process.stderr, { end: false });
		}
		const signalHandlers = new Map<NodeJS.Signals, () => void>();
		let forwarded: "SIGINT" | "SIGTERM" | undefined;
		for (const signal of ["SIGINT", "SIGTERM"] as const) {
			const handler = () => {
				if (child.exitCode === null && child.signalCode === null) {
					if (child.kill(signal)) forwarded = signal;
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
			if (
				!child.pid &&
				"code" in error &&
				(error.code === "EACCES" || error.code === "ENOENT" || error.code === "ENOEXEC")
			) {
				process.stderr.write(`${error.message}\n`);
				resolvePromise({ exitCode: 1, signal: null, notStarted: "tool_unavailable" });
				return;
			}
			rejectPromise(error);
		});
		child.once("close", (code, signal) => {
			cleanupHandlers();
			resolvePromise({ exitCode: code ?? (signal ? (SIGNAL_EXIT_CODES[signal] ?? 1) : 1), signal, forwarded });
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
	maxPrecommitFiles: number | null;
} {
	let mode: "check" | "tests-only" = "check";
	let baseRef: string | null = null;
	let jsonPlanOnly = false;
	let maxPrecommitFiles: number | null = null;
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
		} else if (arg === "--max-precommit-files") {
			const rawValue = argv[index + 1];
			const parsed = rawValue && /^\d+$/u.test(rawValue) ? Number.parseInt(rawValue, 10) : Number.NaN;
			if (!Number.isSafeInteger(parsed) || parsed < 0) {
				throw new Error(`--max-precommit-files 必须是非负安全整数，收到：${String(rawValue ?? "")}`);
			}
			maxPrecommitFiles = parsed;
			index += 1;
		} else if (arg.startsWith("--max-precommit-files=")) {
			const rawValue = arg.slice("--max-precommit-files=".length);
			const parsed = /^\d+$/u.test(rawValue) ? Number.parseInt(rawValue, 10) : Number.NaN;
			if (!Number.isSafeInteger(parsed) || parsed < 0) {
				throw new Error(`--max-precommit-files 必须是非负安全整数，收到：${rawValue}`);
			}
			maxPrecommitFiles = parsed;
		}
	}
	return { mode, baseRef, jsonPlanOnly, maxPrecommitFiles };
}

export function planChangedFiles(
	repositoryRootPath: string,
	changedFiles: readonly string[],
	maxPrecommitFiles: number | null = null,
	/** 列车影子选测还要遍历集成测试的反向依赖，共用一次构图。 */
	precomputedRootIndex?: RootReverseImportIndex,
	mergeBaseCommit?: string | null,
) {
	const webUiTsconfigPath = join(repositoryRootPath, "web-ui", "tsconfig.json");
	const webUiSharedRuntimeDependencyGraph = existsSync(webUiTsconfigPath)
		? resolveWebUiSharedRuntimeDependencyGraph(readFileSync(webUiTsconfigPath, "utf8"), repositoryRootPath)
		: undefined;
	const webUiVitestConfigPath = join(repositoryRootPath, "web-ui", "vitest.config.ts");
	const webUiRuntimeDependencyGraph = existsSync(webUiVitestConfigPath)
		? resolveWebUiRuntimeOnlyDependencyGraph(readFileSync(webUiVitestConfigPath, "utf8"), repositoryRootPath)
		: undefined;
	const policy = readMainlineTestTrainPolicy(repositoryRootPath);
	const allIntegrationTestFiles = collectIntegrationTestFiles(repositoryRootPath);
	const effectiveMaxPrecommitFiles = resolveMaxAffectedPrecommitFiles({
		cliMaxPrecommitFiles: maxPrecommitFiles,
		policy,
	});
	const needsRootReverseGraph =
		effectiveMaxPrecommitFiles > 0 &&
		changedFiles.some(
			(file) =>
				(file.startsWith("src/") ||
					file.startsWith("scripts/") ||
					(file.startsWith("test/") && !file.endsWith(".integration.test.ts"))) &&
				/\.(?:[cm]?[jt]sx?|mjs|cjs|json)$/u.test(file),
		);
	const rootReverseImportIndex = needsRootReverseGraph
		? (precomputedRootIndex ?? buildRootReverseImportIndex(repositoryRootPath))
		: undefined;

	// 仅对本次改动可能命中的串行集成测试做 fail-closed 静态跳过分析，在计划阶段即可排在可执行测试之后且对 --json-plan 可见。
	const candidateIntegrationSelection = selectAffectedIntegrationTests({
		changedFiles,
		allIntegrationTestFiles,
		maxSelectedFiles: allIntegrationTestFiles.length,
	});
	const alwaysSkippedIntegrationFiles = new Map<string, string[]>();
	for (const candidateFile of candidateIntegrationSelection.selectedFiles) {
		if (!SERIAL_INTEGRATION_FILE_SET.has(candidateFile)) continue;
		const absolutePath = join(repositoryRootPath, candidateFile);
		if (!existsSync(absolutePath)) continue;
		try {
			const analysis = analyzeAlwaysSkippedTestFile(candidateFile, readFileSync(absolutePath, "utf8"));
			if (analysis.alwaysSkipped) {
				alwaysSkippedIntegrationFiles.set(candidateFile, analysis.reasons);
			}
		} catch {
			// 解析失败按 fail-closed 保守视为可执行。
		}
	}

	return analyzeAffectedChecksPlan({
		changedFiles,
		rootPackageWebInputsUnchanged: Boolean(
			mergeBaseCommit &&
				changedFiles.includes("package.json") &&
				rootPackageWebInputsUnchanged(repositoryRootPath, mergeBaseCommit),
		),
		webUiSharedRuntimeDependencyGraph,
		webUiRuntimeDependencyGraph,
		rootReverseDependenciesByTarget: rootReverseImportIndex?.reverseDependenciesByTarget,
		existingPrecommitTestFiles: rootReverseImportIndex?.existingPrecommitTestFiles,
		alwaysSkippedIntegrationFiles,
		policy,
		allIntegrationTestFiles,
		maxPrecommitFiles: effectiveMaxPrecommitFiles,
	});
}

async function main(): Promise<void> {
	const cli = parseCliOptions(process.argv.slice(2));
	const repositoryRootPath = resolveRepositoryRootDirectory();
	const observation =
		cli.mode === "check" && !cli.jsonPlanOnly ? beginDevelopmentValidation(repositoryRootPath) : undefined;
	const changedFilesResolution = await resolveCheckTaskChanges(repositoryRootPath, cli.baseRef);
	const plan = planChangedFiles(
		repositoryRootPath,
		changedFilesResolution.changedFiles,
		cli.maxPrecommitFiles,
		undefined,
		changedFilesResolution.degraded ? null : changedFilesResolution.mergeBaseCommit,
	);
	if (cli.jsonPlanOnly) {
		if (changedFilesResolution.degraded) throw new Error("Git 影响范围不完整，无法生成交回计划");
		process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
		return;
	}

	const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
	const runSubprocess = async (options: AffectedCommand) =>
		observation ? observation.run(options, launchCheck) : (await launchCheck(options)).exitCode;
	const canaryScript = join(
		repositoryRootPath,
		"test",
		"git-repository-mutation-safety",
		"run-test-projects-with-invoking-repository-mutation-canary.ts",
	);

	process.stdout.write(
		`[check:task] 变更文件 ${plan.changedFiles.length} 个 | trainPolicyEnabled=${String(plan.policyEnabled)}\n`,
	);

	const stepResults: StepResult[] = [];
	const overallStartedAt = Date.now();
	let allPassed = true;

	if (cli.mode === "check") {
		const biomePlan = resolveBiomeCheckPlan({
			changedFiles: plan.changedFiles,
			changedFilesDetectionDegraded: changedFilesResolution.degraded,
			repositoryRootPath,
		});
		if (biomePlan.mode === "skip") {
			stepResults.push({
				name: "biome check",
				status: "skipped",
				durationMs: 0,
				detail: biomePlan.reason,
			});
		} else {
			const biomeArgs =
				biomePlan.mode === "scoped"
					? ["--import", "tsx", "test/output-mode/run-check-biome.ts", "--", ...biomePlan.targets]
					: ["--import", "tsx", "test/output-mode/run-check-biome.ts"];
			const biomeLabel =
				biomePlan.mode === "scoped"
					? `biome check (scoped: ${biomePlan.targets.length} files)`
					: "biome check (full)";
			allPassed =
				(await runStep(stepResults, biomeLabel, async () => ({
					exitCode: await runSubprocess({
						command: process.execPath,
						args: biomeArgs,
						cwd: repositoryRootPath,
					}),
					detail: biomePlan.mode === "full" ? biomePlan.reason : undefined,
				}))) && allPassed;
		}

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

	const existingSelectedPrecommitTests = plan.selectedPrecommitTestFiles.filter((file) =>
		existsSync(join(repositoryRootPath, file)),
	);

	if (allPassed) {
		if (plan.precommitTestMode === "budgeted-explicit") {
			if (existingSelectedPrecommitTests.length > 0) {
				// 高扇出改动命中 Tier 1 预算上限：仅跑优先级最高的受影响单测（由 medium-test / light-test 承接，不与 heavy-test 队头互堵）。
				allPassed =
					(await runStep(
						stepResults,
						`precommit-safe (budgeted: ${existingSelectedPrecommitTests.length}/${plan.totalAffectedPrecommitCount} affected files)`,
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
									"precommit-safe",
									...existingSelectedPrecommitTests,
								],
								cwd: repositoryRootPath,
							}),
						}),
					)) && allPassed;
			} else {
				// 预算模式下已无可执行实存单测时直接跳过，绝不跌回无上限 vitest related 绕过扇出上限。
				stepResults.push({
					name: "precommit-safe (budgeted)",
					status: "skipped",
					durationMs: 0,
					detail: "no existing precommit-safe test files selected",
				});
			}
		} else if (combinedPrecommitRelatedInputs.length > 0) {
			// `vitest related --project precommit-safe` 归入 medium-test，避免被 25+ 分钟全量/串行集成队头阻塞。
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

	const existingParallelIntegrationTests = plan.selectedParallelIntegrationTestFiles.filter((file) =>
		existsSync(join(repositoryRootPath, file)),
	);
	const existingRunnableSerialIntegrationTests = plan.selectedRunnableSerialIntegrationTestFiles.filter((file) =>
		existsSync(join(repositoryRootPath, file)),
	);
	const skippedSerialEntries = plan.skippedEnvGatedSerialIntegrationTestFiles;
	if (allPassed) {
		if (
			existingParallelIntegrationTests.length === 0 &&
			existingRunnableSerialIntegrationTests.length === 0 &&
			skippedSerialEntries.length === 0
		) {
			stepResults.push({
				name: "runtime-integration (affected)",
				status: "skipped",
				durationMs: 0,
				detail: "no matching integration tests",
			});
		} else {
			if (existingParallelIntegrationTests.length > 0) {
				const parallelPool = existingParallelIntegrationTests.length <= 12 ? "light-test" : "medium-test";
				const parallelEnv: NodeJS.ProcessEnv = { ...process.env };
				parallelEnv[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR] = parallelPool;
				allPassed =
					(await runStep(
						stepResults,
						`runtime-integration-parallel (affected: ${existingParallelIntegrationTests.length} files)`,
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
									"runtime-integration-parallel",
									...existingParallelIntegrationTests,
								],
								cwd: repositoryRootPath,
								env: parallelEnv,
							}),
						}),
					)) && allPassed;
			}
			if (skippedSerialEntries.length > 0) {
				const preview = skippedSerialEntries
					.slice(0, 3)
					.map((entry) => `${basename(entry.file)} [${entry.reasons.join(", ")}]`)
					.join("; ");
				stepResults.push({
					name: `runtime-integration-serial (env-gated: ${skippedSerialEntries.length} files)`,
					status: "skipped",
					durationMs: 0,
					detail: `${preview}${skippedSerialEntries.length > 3 ? " ..." : ""}`,
				});
			}
			if (allPassed && existingRunnableSerialIntegrationTests.length > 0) {
				const serialEnv: NodeJS.ProcessEnv = { ...process.env };
				serialEnv[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR] = "heavy-test";
				allPassed =
					(await runStep(
						stepResults,
						`runtime-integration-serial (affected: ${existingRunnableSerialIntegrationTests.length} files)`,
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
									"runtime-integration-serial",
									...existingRunnableSerialIntegrationTests,
								],
								cwd: repositoryRootPath,
								env: serialEnv,
							}),
						}),
					)) && allPassed;
			}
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
	if (plan.truncatedPrecommitOverflowFiles.length > 0) {
		process.stdout.write(
			`  - 未在 Tier 1 覆盖的额外 precommit-safe 单测（${plan.truncatedPrecommitOverflowFiles.length} 个，命中高扇出预算上限 ${plan.maxPrecommitFiles}，交全量/列车覆盖；需补跑关键溢出项可用 npm run test:guarded -- --project precommit-safe <溢出测试文件...>，整套补齐可用 ${CHECK_TASK_MAX_PRECOMMIT_FILES_ENV_VAR}=0 或 npm run test:precommit）：${plan.truncatedPrecommitOverflowFiles.slice(0, 5).join(", ")}${plan.truncatedPrecommitOverflowFiles.length > 5 ? " ..." : ""}\n`,
		);
	}
	if (plan.truncatedIntegrationOverflowFiles.length > 0) {
		process.stdout.write(
			`  - 未在 Tier 1 覆盖的额外集成测试（${plan.truncatedIntegrationOverflowFiles.length} 个，交全量/列车覆盖）：${plan.truncatedIntegrationOverflowFiles.slice(0, 5).join(", ")}${plan.truncatedIntegrationOverflowFiles.length > 5 ? " ..." : ""}\n`,
		);
	}

	process.exitCode = allPassed ? 0 : 1;
	const interrupted = await observation?.finish(changedFilesResolution, plan, stepResults, process.exitCode);
	if (interrupted) process.exitCode = interrupted;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
	void main().catch((error: unknown) => {
		process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 2;
	});
}
