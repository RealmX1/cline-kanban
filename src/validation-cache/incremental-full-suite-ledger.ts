import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { appendFile, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { z } from "zod";
import { globMatchesRelativePath } from "../../test/affected-integration-test-mapping";
import {
	isPureUnconsumedMarkdownDoc,
	resolveExplicitNonImportRootTestConsumers,
} from "./non-import-root-test-dependencies";
import { acquireSqliteKernelLock } from "./sqlite-kernel-lock";
import { runReadOnlyGit, writeJsonAtomically } from "./validation-cache-io";
import { classifyValidationInputChange, type ValidationInputChange } from "./validation-input-change";

export const INCREMENTAL_LEDGER_SCHEMA_VERSION = 2 as const;
export const INCREMENTAL_LEDGER_STORE_DIR_ENV_VAR = "KANBAN_INCREMENTAL_FULL_SUITE_LEDGER_DIR";
export const INCREMENTAL_LEDGER_MAX_ACTIVE_ROUND_HISTORY = 20;
export const INCREMENTAL_SERIAL_SUB_BATCH_SIZE = 10;
export const INCREMENTAL_PARALLEL_SUB_BATCH_SIZE = 24;

export const DEFAULT_FULL_PROJECT_INVALIDATION_GLOBS: readonly string[] = [
	"package.json",
	"package-lock.json",
	"web-ui/package.json",
	"web-ui/package-lock.json",
	"tsconfig.json",
	"tsconfig.base.json",
	"vitest.config.ts",
	"biome.json",
	"test/vitest-setup-*.ts",
	"test/runtime-integration-serial-files.ts",
	"test/affected-integration-test-mapping.ts",
	"test/utilities/host-test-resource-concurrency-gate.ts",
	"test/git-repository-mutation-safety/**",
];

export const incrementalTestProjectSchema = z.enum([
	"precommit-safe",
	"runtime-integration-parallel",
	"runtime-integration-serial",
]);
export type IncrementalTestProject = z.infer<typeof incrementalTestProjectSchema>;

const ALL_INCREMENTAL_PROJECTS: readonly IncrementalTestProject[] = [
	"precommit-safe",
	"runtime-integration-parallel",
	"runtime-integration-serial",
];

export const incrementalTestFileRecordSchema = z.strictObject({
	testFile: z.string().min(1),
	project: incrementalTestProjectSchema,
	status: z.enum(["passed", "failed"]),
	// 同树失败实际跑过的断言，独立于是否有资格签发整树共享收据。
	failedAssertionsSha256: z
		.string()
		.regex(/^[0-9a-f]{64}$/u)
		.optional(),
	durationMs: z.number().nonnegative(),
	verifiedCommitSha: z.string().nullable(),
	verifiedTreeOid: z.string().nullable(),
	verifiedWorktreeFingerprintSha256: z.string().min(1),
	observedAtIso: z.string().min(1),
});
export type IncrementalTestFileRecord = z.infer<typeof incrementalTestFileRecordSchema>;

export const incrementalRoundSummarySchema = z.strictObject({
	roundNumber: z.number().int().positive(),
	startedAtIso: z.string().min(1),
	concludedAtIso: z.string().min(1),
	diffFilesSincePreviousRound: z.array(z.string()),
	executedFilesCount: z.number().int().nonnegative(),
	carriedOverFilesCount: z.number().int().nonnegative(),
	failedFiles: z.array(z.string()),
	coverageMode: z.enum(["direct-full-tree", "incremental-composite"]),
	allPassed: z.boolean(),
});
export type IncrementalRoundSummary = z.infer<typeof incrementalRoundSummarySchema>;

export const incrementalFullSuiteLedgerSchema = z.strictObject({
	schemaVersion: z.literal(INCREMENTAL_LEDGER_SCHEMA_VERSION),
	ledgerId: z.string().min(1),
	gitCommonDirectory: z.string().min(1),
	worktreePath: z.string().min(1),
	environmentKeySha256: z.string().min(1),
	platformKey: z.string().min(1),
	createdAtIso: z.string().min(1),
	updatedAtIso: z.string().min(1),
	lastCandidateCommitSha: z.string().nullable(),
	lastCandidateTreeOid: z.string().nullable(),
	lastCandidateWorktreeFingerprintSha256: z.string().min(1),
	lastCandidateDirtyFileHashesByPath: z.record(z.string(), z.string()),
	// 只有原树实跑的打包态专项可以写入，默认套件的同名跳过文件不能证明覆盖。
	packagedCliSha256: z
		.string()
		.regex(/^[0-9a-f]{64}$/u)
		.optional(),
	// 只用于本账本核实上轮直通根套件的失败是否都已实跑通过。不能改变共享收据的原始结论。
	rootFailure: z
		.strictObject({
			treeOid: z.string().min(1),
			receiptSha256: z.string().regex(/^[0-9a-f]{64}$/u),
			assertions: z.record(z.string().min(1), z.string().regex(/^[0-9a-f]{64}$/u)),
		})
		.optional(),
	fileRecordsByPath: z.record(z.string(), incrementalTestFileRecordSchema),
	roundHistory: z.array(incrementalRoundSummarySchema),
});
export type IncrementalFullSuiteLedger = z.infer<typeof incrementalFullSuiteLedgerSchema>;
const legacyLedgerSchema = incrementalFullSuiteLedgerSchema
	.omit({ packagedCliSha256: true, rootFailure: true })
	.extend({
		schemaVersion: z.literal(1),
		fileRecordsByPath: z.record(z.string(), incrementalTestFileRecordSchema.omit({ failedAssertionsSha256: true })),
	});

export interface IncrementalFullSuiteResumePlan {
	mode: "full-initial" | "full-invalidated-by-config" | "incremental-resume" | "already-complete";
	invalidationReason: string | null;
	coverageMode: "direct-full-tree" | "incremental-composite";
	priorityFailedFilesByProject: Record<IncrementalTestProject, string[]>;
	remainingFilesToRunByProject: Record<IncrementalTestProject, string[]>;
	carriedOverPassedFiles: string[];
	totalFilesToExecute: number;
	totalLiveFiles: number;
}

export interface IncrementalCandidateSnapshot {
	commitSha: string;
	treeOid: string;
	isClean: boolean;
	dirtyFileHashesByPath: Record<string, string>;
	worktreeFingerprintSha256: string;
}

export interface ParsedVitestTestFileResult {
	testFile: string;
	status: "passed" | "failed";
	durationMs: number;
}

function sha256Hex(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function normalizeRepoRelativePath(rawPath: string): string {
	return rawPath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function createEmptyProjectFilesMap(): Record<IncrementalTestProject, string[]> {
	return {
		"precommit-safe": [],
		"runtime-integration-parallel": [],
		"runtime-integration-serial": [],
	};
}

export function resolveIncrementalLedgerFilePath(options: {
	ledgerId: string;
	storeRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): string {
	const safeId = options.ledgerId.replace(/[^a-zA-Z0-9._-]/gu, "_");
	const env = options.env ?? process.env;
	const rootDir = options.storeRootDirectory?.trim()
		? resolve(options.storeRootDirectory.trim())
		: env[INCREMENTAL_LEDGER_STORE_DIR_ENV_VAR]?.trim()
			? resolve(env[INCREMENTAL_LEDGER_STORE_DIR_ENV_VAR].trim())
			: join(
					resolve(env.HOME?.trim() || homedir()),
					".cline",
					"kanban-test-ephemeral",
					"incremental-full-suite-ledgers",
				);
	return join(rootDir, `${safeId}.json`);
}

export function captureIncrementalCandidateSnapshot(
	repositoryPath: string,
	env?: NodeJS.ProcessEnv,
): IncrementalCandidateSnapshot {
	const commitSha = runReadOnlyGit(repositoryPath, ["rev-parse", "--verify", "HEAD^{commit}"], env).trim();
	const treeOid = runReadOnlyGit(repositoryPath, ["rev-parse", "--verify", "HEAD^{tree}"], env).trim();
	const tokens = runReadOnlyGit(repositoryPath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], env)
		.split("\0")
		.filter(Boolean);
	const dirtyPaths = new Set<string>();
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		if (!token || token.length < 4) continue;
		const statusCode = token.slice(0, 2);
		const filePath = normalizeRepoRelativePath(token.slice(3));
		if (filePath) dirtyPaths.add(filePath);
		if (statusCode.includes("R") || statusCode.includes("C")) {
			const renamedSource = tokens[index + 1];
			if (renamedSource) {
				dirtyPaths.add(normalizeRepoRelativePath(renamedSource));
				index += 1;
			}
		}
	}

	const dirtyFileHashesByPath: Record<string, string> = {};
	for (const relPath of [...dirtyPaths].sort()) {
		const absPath = join(repositoryPath, relPath);
		if (!existsSync(absPath)) {
			dirtyFileHashesByPath[relPath] = "DELETED";
			continue;
		}
		const stat = lstatSync(absPath);
		dirtyFileHashesByPath[relPath] = stat.isSymbolicLink()
			? `SYMLINK:${sha256Hex(readlinkSync(absPath))}`
			: stat.isFile()
				? `FILE:${sha256Hex(readFileSync(absPath))}:${stat.mode & 0o111 ? "X" : "-"}`
				: "OTHER";
	}

	return {
		commitSha,
		treeOid,
		isClean: Object.keys(dirtyFileHashesByPath).length === 0,
		dirtyFileHashesByPath,
		worktreeFingerprintSha256: sha256Hex(JSON.stringify({ treeOid, dirtyFileHashesByPath })),
	};
}

export function computeChangedFilesBetweenIncrementalSnapshots(options: {
	repositoryPath: string;
	previousCommitSha: string | null;
	previousDirtyFileHashesByPath: Readonly<Record<string, string>>;
	currentSnapshot: IncrementalCandidateSnapshot;
	env?: NodeJS.ProcessEnv;
}): string[] {
	const changed = new Set<string>();
	if (options.previousCommitSha && options.previousCommitSha !== options.currentSnapshot.commitSha) {
		const committedDiff = runReadOnlyGit(
			options.repositoryPath,
			["diff", "--name-only", "--no-renames", "-z", options.previousCommitSha, options.currentSnapshot.commitSha],
			options.env,
		);
		for (const rawEntry of committedDiff.split("\0")) {
			const trimmed = normalizeRepoRelativePath(rawEntry.trim());
			if (trimmed) changed.add(trimmed);
		}
	}
	const allDirtyKeys = new Set([
		...Object.keys(options.previousDirtyFileHashesByPath),
		...Object.keys(options.currentSnapshot.dirtyFileHashesByPath),
	]);
	for (const key of allDirtyKeys) {
		if (options.previousDirtyFileHashesByPath[key] !== options.currentSnapshot.dirtyFileHashesByPath[key]) {
			changed.add(normalizeRepoRelativePath(key));
		}
	}
	return [...changed].sort();
}

function isStandaloneTestFile(repoRelativePath: string): boolean {
	const normalized = normalizeRepoRelativePath(repoRelativePath);
	return normalized.startsWith("test/") && /\.test\.ts$/u.test(normalized);
}

// 首次纳入某目录覆盖的测试，即使改映射这一轮没有再改该目录，也要补齐。既有更宽前缀已覆盖的除外。
function newlyMapped(file: string, change: Extract<ValidationInputChange, { kind: "integration_mapping" }>) {
	const covers = (rule: (typeof change.currentRules)[number]) =>
		rule.integrationTestGlobs.some((glob) => globMatchesRelativePath(glob, file));
	return change.currentRules.some(
		(rule) =>
			covers(rule) &&
			rule.sourcePrefixes.some(
				(prefix) =>
					!change.previousRules.some(
						(old) => old.sourcePrefixes.some((prior) => prefix.startsWith(prior)) && covers(old),
					),
			),
	);
}

export function planIncrementalFullSuiteResume(options: {
	previousLedger: IncrementalFullSuiteLedger | null;
	currentEnvironmentKeySha256: string;
	currentGitCommonDirectory?: string;
	currentWorktreePath?: string;
	repositoryRootPath?: string;
	currentAllTestFilesByProject: Record<IncrementalTestProject, readonly string[]>;
	diffFilesSinceLastRound: readonly string[];
	reverseDependenciesByTarget: ReadonlyMap<string, readonly string[]>;
	affectedIntegrationSelector: (changedFiles: readonly string[]) => readonly string[];
	fullProjectInvalidationGlobs?: readonly string[];
}): IncrementalFullSuiteResumePlan {
	const normalizedByProject: Record<IncrementalTestProject, string[]> = {
		"precommit-safe": [
			...new Set(options.currentAllTestFilesByProject["precommit-safe"].map(normalizeRepoRelativePath)),
		].sort(),
		"runtime-integration-parallel": [
			...new Set(
				options.currentAllTestFilesByProject["runtime-integration-parallel"].map(normalizeRepoRelativePath),
			),
		].sort(),
		"runtime-integration-serial": [
			...new Set(options.currentAllTestFilesByProject["runtime-integration-serial"].map(normalizeRepoRelativePath)),
		].sort(),
	};
	const projectByLiveFile = new Map<string, IncrementalTestProject>();
	for (const project of ALL_INCREMENTAL_PROJECTS) {
		for (const file of normalizedByProject[project]) projectByLiveFile.set(file, project);
	}
	const totalLiveFiles = projectByLiveFile.size;

	const buildFullPlan = (
		mode: "full-initial" | "full-invalidated-by-config",
		invalidationReason: string | null,
		preserveFailedPriority = false,
	): IncrementalFullSuiteResumePlan => {
		const priorityFailedFilesByProject = createEmptyProjectFilesMap();
		const remainingFilesToRunByProject = createEmptyProjectFilesMap();
		for (const project of ALL_INCREMENTAL_PROJECTS) {
			for (const file of normalizedByProject[project]) {
				const prevRecord = preserveFailedPriority ? options.previousLedger?.fileRecordsByPath[file] : undefined;
				if (prevRecord?.status === "failed") {
					priorityFailedFilesByProject[project].push(file);
				} else {
					remainingFilesToRunByProject[project].push(file);
				}
			}
		}
		return {
			mode,
			invalidationReason,
			coverageMode: "direct-full-tree",
			priorityFailedFilesByProject,
			remainingFilesToRunByProject,
			carriedOverPassedFiles: [],
			totalFilesToExecute: totalLiveFiles,
			totalLiveFiles,
		};
	};

	if (!options.previousLedger) {
		return buildFullPlan("full-initial", "尚无历史断点账本，执行首轮全量扫测");
	}
	if (options.previousLedger.environmentKeySha256 !== options.currentEnvironmentKeySha256) {
		return buildFullPlan("full-initial", "运行环境或 lockfile 指纹发生变化，重置为全量扫测");
	}
	const canonicalizePath = (rawPath: string): string =>
		existsSync(rawPath) ? realpathSync(rawPath) : resolve(rawPath);
	if (
		options.currentGitCommonDirectory &&
		canonicalizePath(options.previousLedger.gitCommonDirectory) !==
			canonicalizePath(options.currentGitCommonDirectory)
	) {
		return buildFullPlan("full-initial", "账本归属 Git 仓库与当前仓库不一致，重置为全量扫测");
	}
	if (
		options.currentWorktreePath &&
		canonicalizePath(options.previousLedger.worktreePath) !== canonicalizePath(options.currentWorktreePath)
	) {
		return buildFullPlan("full-initial", "账本归属工作树路径与当前工作树不一致，重置为全量扫测");
	}

	const diffFiles = [
		...new Set(options.diffFilesSinceLastRound.map(normalizeRepoRelativePath).filter(Boolean)),
	].sort();
	const root = options.repositoryRootPath ?? options.currentWorktreePath;
	const previous = options.previousLedger;
	const classify = (path: string): ValidationInputChange => {
		// 旧账本仅存脏文件哈希，没有原文，不能用当时的 HEAD 内容代替实际测试过的配置。
		if (
			!root ||
			!previous.lastCandidateCommitSha ||
			Object.hasOwn(previous.lastCandidateDirtyFileHashesByPath, path)
		) {
			return { kind: "conservative" };
		}
		return classifyValidationInputChange({
			repositoryRootPath: root,
			path,
			previousRevision: previous.lastCandidateCommitSha,
		});
	};
	const scoped = new Map<string, ValidationInputChange>();
	const invalidationGlobs = options.fullProjectInvalidationGlobs ?? DEFAULT_FULL_PROJECT_INVALIDATION_GLOBS;
	const globalInvalidationHits = diffFiles.filter((file) => {
		if (!invalidationGlobs.some((glob) => globMatchesRelativePath(glob, file))) return false;
		if (options.fullProjectInvalidationGlobs) return true;
		const change = classify(file);
		if (change.kind === "conservative") return true;
		scoped.set(file, change);
		return false;
	});
	if (globalInvalidationHits.length > 0) {
		return buildFullPlan(
			"full-invalidated-by-config",
			`改动命中全局测试配置/基建（${globalInvalidationHits.slice(0, 3).join(", ")}），保守重置全量`,
			true,
		);
	}

	const priorityFailedSet = new Set<string>();
	const invalidatedOrPendingSet = new Set<string>();
	for (const change of scoped.values()) {
		if (change.kind === "serial_membership") {
			for (const file of change.changedTests) invalidatedOrPendingSet.add(file);
		}
		if (change.kind === "integration_mapping") {
			for (const [file, project] of projectByLiveFile) {
				if (project !== "precommit-safe" && newlyMapped(file, change)) invalidatedOrPendingSet.add(file);
			}
		}
	}
	for (const [liveFile, currentProject] of projectByLiveFile.entries()) {
		const record = options.previousLedger.fileRecordsByPath[liveFile];
		if (record?.status === "failed") priorityFailedSet.add(liveFile);
		else if (!record || record.project !== currentProject) invalidatedOrPendingSet.add(liveFile);
	}

	const nonTestDiffFiles: string[] = [];
	for (const changedFile of diffFiles) {
		if (isStandaloneTestFile(changedFile)) {
			if (projectByLiveFile.has(changedFile)) invalidatedOrPendingSet.add(changedFile);
		} else {
			nonTestDiffFiles.push(changedFile);
		}
	}

	if (nonTestDiffFiles.length > 0) {
		const allLiveFilesList = [...projectByLiveFile.keys()];
		let invalidateAllPrecommit = false;
		let invalidateAllIntegration = false;
		for (const seed of nonTestDiffFiles) {
			const visited = new Set<string>([seed]);
			const queue: string[] = [seed];
			for (let cursor = 0; cursor < queue.length; cursor++) {
				const current = queue[cursor];
				if (!current) continue;
				for (const importer of options.reverseDependenciesByTarget.get(current) ?? []) {
					const normalizedImporter = normalizeRepoRelativePath(importer);
					if (!visited.has(normalizedImporter)) {
						visited.add(normalizedImporter);
						queue.push(normalizedImporter);
					}
				}
			}

			let matchedAnyFromGraph = false;
			let matchedIntegrationFromGraph = false;
			for (const reached of visited) {
				if (!projectByLiveFile.has(reached)) continue;
				invalidatedOrPendingSet.add(reached);
				matchedAnyFromGraph = true;
				if (projectByLiveFile.get(reached) !== "precommit-safe") matchedIntegrationFromGraph = true;
			}

			const mappedIntegration = options
				.affectedIntegrationSelector([seed])
				.map(normalizeRepoRelativePath)
				.filter((file) => projectByLiveFile.has(file));
			for (const file of mappedIntegration) invalidatedOrPendingSet.add(file);

			// 共享显式非导入依赖映射表（覆盖 AGENTS.md / docs/agent-guidance / .agents/.claude/.codex / web-ui 浏览器集成子集等）
			const explicitNonImport = resolveExplicitNonImportRootTestConsumers({
				changedFile: seed,
				allLiveTestFiles: allLiveFilesList,
				repositoryRootPath: root,
			});
			const matchedExplicitLiveFiles = explicitNonImport.matchedTestFiles.filter((file) =>
				projectByLiveFile.has(file),
			);
			for (const file of matchedExplicitLiveFiles) {
				invalidatedOrPendingSet.add(file);
			}
			// 仅当显式非导入规则命中真实存活测试文件（或明确命中 web-ui 浏览器集成子集规则）时才视为已知覆盖；
			// 若映射的目标测试已改名/删除导致零存活命中，必须按 fail-closed 回退全量失活！
			const matchedExplicitNonImportRule =
				explicitNonImport.coveringTestFiles.some((file) => projectByLiveFile.has(file)) ||
				explicitNonImport.matchedWebUiBrowserSubset;

			// 已逐项处理名单、映射变化；保留对其自身的依赖图、消费者测试和快败项。
			const scope = scoped.get(seed)?.kind;
			if (scope === "serial_membership" || scope === "integration_mapping") continue;
			if (scope === "scheduling_only" && matchedAnyFromGraph) continue;
			// CLI 和打包入口由子进程加载；只有具名守卫仍在时才保留其他无关单测。
			if (seed === "src/cli.ts" || seed === "scripts/build.mjs") invalidateAllIntegration = true;
			const unmapped = !matchedAnyFromGraph && mappedIntegration.length === 0 && !matchedExplicitNonImportRule;
			// 只有两端均为纯类型声明且版本守卫仍在，才能免除零运行时消费者引发的全量。
			if (
				unmapped &&
				seed.startsWith("src/") &&
				matchedExplicitLiveFiles.length > 0 &&
				classify(seed).kind === "static_only"
			)
				continue;
			const isSensitiveCoreSeed =
				seed.startsWith("src/core/") ||
				seed.startsWith("src/state/") ||
				seed.startsWith("src/server/") ||
				seed.startsWith("src/trpc/") ||
				seed.startsWith("test/utilities/");
			if (isSensitiveCoreSeed && mappedIntegration.length === 0 && !matchedIntegrationFromGraph) {
				invalidateAllIntegration = true;
			}
			const isPureDoc = isPureUnconsumedMarkdownDoc(seed);
			if (!isPureDoc && unmapped) {
				invalidateAllPrecommit = true;
				invalidateAllIntegration = true;
			}
		}

		if (invalidateAllIntegration) {
			for (const file of normalizedByProject["runtime-integration-parallel"]) invalidatedOrPendingSet.add(file);
			for (const file of normalizedByProject["runtime-integration-serial"]) invalidatedOrPendingSet.add(file);
		}
		if (invalidateAllPrecommit) {
			for (const file of normalizedByProject["precommit-safe"]) invalidatedOrPendingSet.add(file);
		}
	}

	const priorityFailedFilesByProject = createEmptyProjectFilesMap();
	const remainingFilesToRunByProject = createEmptyProjectFilesMap();
	const carriedOverPassedFiles: string[] = [];

	for (const project of ALL_INCREMENTAL_PROJECTS) {
		for (const liveFile of normalizedByProject[project]) {
			if (priorityFailedSet.has(liveFile)) priorityFailedFilesByProject[project].push(liveFile);
			else if (invalidatedOrPendingSet.has(liveFile)) remainingFilesToRunByProject[project].push(liveFile);
			else carriedOverPassedFiles.push(liveFile);
		}
	}

	const totalFilesToExecute = ALL_INCREMENTAL_PROJECTS.reduce(
		(sum, p) => sum + priorityFailedFilesByProject[p].length + remainingFilesToRunByProject[p].length,
		0,
	);
	const coverageMode: "direct-full-tree" | "incremental-composite" =
		carriedOverPassedFiles.length === 0 ? "direct-full-tree" : "incremental-composite";

	if (totalFilesToExecute === 0) {
		return {
			mode: "already-complete",
			invalidationReason: null,
			coverageMode,
			priorityFailedFilesByProject,
			remainingFilesToRunByProject,
			carriedOverPassedFiles,
			totalFilesToExecute: 0,
			totalLiveFiles,
		};
	}
	return {
		mode: "incremental-resume",
		invalidationReason:
			diffFiles.length > 0
				? `距上轮变更 ${diffFiles.length} 个文件，需复测 ${totalFilesToExecute}/${totalLiveFiles} 个测试文件（结转 ${carriedOverPassedFiles.length} 个已通过文件）`
				: `承接上轮未通过/未执行项，需运行 ${totalFilesToExecute}/${totalLiveFiles} 个测试文件`,
		coverageMode,
		priorityFailedFilesByProject,
		remainingFilesToRunByProject,
		carriedOverPassedFiles,
		totalFilesToExecute,
		totalLiveFiles,
	};
}

export function parseVitestJsonTestFileResults(
	vitestJsonText: string,
	repositoryPath: string,
): ParsedVitestTestFileResult[] {
	const parsed = JSON.parse(vitestJsonText) as {
		testResults?: Array<{ name?: string; status?: string; startTime?: number; endTime?: number }>;
	};
	if (!Array.isArray(parsed.testResults)) {
		throw new Error("Vitest JSON 报告缺少 testResults 数组");
	}
	const resolvedRepo = existsSync(repositoryPath) ? realpathSync(repositoryPath) : resolve(repositoryPath);
	const rawResolvedRepo = resolve(repositoryPath);
	const results: ParsedVitestTestFileResult[] = [];
	for (const entry of parsed.testResults) {
		if (typeof entry.name !== "string" || !entry.name) continue;
		const canonicalEntryPath = existsSync(entry.name) ? realpathSync(entry.name) : resolve(entry.name);
		const relPath =
			canonicalEntryPath.startsWith(`${resolvedRepo}/`) || canonicalEntryPath === resolvedRepo
				? normalizeRepoRelativePath(relative(resolvedRepo, canonicalEntryPath))
				: entry.name.startsWith(`${rawResolvedRepo}/`) || entry.name === rawResolvedRepo
					? normalizeRepoRelativePath(relative(rawResolvedRepo, entry.name))
					: normalizeRepoRelativePath(entry.name);
		const durationMs =
			typeof entry.startTime === "number" && typeof entry.endTime === "number" && entry.endTime >= entry.startTime
				? entry.endTime - entry.startTime
				: 0;
		results.push({ testFile: relPath, status: entry.status === "passed" ? "passed" : "failed", durationMs });
	}
	return results;
}

export async function readIncrementalFullSuiteLedger(ledgerPath: string): Promise<IncrementalFullSuiteLedger | null> {
	if (!existsSync(ledgerPath)) return null;
	try {
		const raw: unknown = JSON.parse(await readFile(ledgerPath, "utf8"));
		const parsed = incrementalFullSuiteLedgerSchema.safeParse(raw);
		if (parsed.success) return parsed.data;
		// 保留 v1 逐文件实绩与失败。旧账本缺打包证明，最多补专项，不重新跑整个默认套件。
		const legacy = legacyLedgerSchema.safeParse(raw);
		return legacy.success ? { ...legacy.data, schemaVersion: INCREMENTAL_LEDGER_SCHEMA_VERSION } : null;
	} catch {
		return null;
	}
}

export async function writeIncrementalFullSuiteLedger(
	ledgerPath: string,
	ledger: IncrementalFullSuiteLedger,
): Promise<void> {
	await writeJsonAtomically(ledgerPath, incrementalFullSuiteLedgerSchema.parse(ledger));
}

export async function resetIncrementalFullSuiteLedger(ledgerPath: string): Promise<void> {
	await rm(ledgerPath, { force: true });
}

export function resolveIncrementalLedgerArchivePath(ledgerPath: string): string {
	return `${resolve(ledgerPath)}.archive.jsonl`;
}

/**
 * 将历史轮次摘要归档至独立 JSONL sidecar，既保持活跃账本 v1 strict JSON 精简高效，
 * 又不丢失因环境/配置变更重置或轮次滚动之前的完整审计记录。
 */
export async function archiveIncrementalLedgerRounds(options: {
	ledgerPath: string;
	ledgerId: string;
	resetReason: string;
	previousEnvironmentKeySha256: string;
	newEnvironmentKeySha256: string;
	rounds: readonly IncrementalRoundSummary[];
	archivedAtIso?: string;
}): Promise<string | null> {
	if (options.rounds.length === 0) return null;
	const archivePath = resolveIncrementalLedgerArchivePath(options.ledgerPath);
	mkdirSync(dirname(archivePath), { recursive: true });
	const record = {
		schemaVersion: 1,
		ledgerId: options.ledgerId,
		archivedAtIso: options.archivedAtIso ?? new Date().toISOString(),
		resetReason: options.resetReason,
		previousEnvironmentKeySha256: options.previousEnvironmentKeySha256,
		newEnvironmentKeySha256: options.newEnvironmentKeySha256,
		rounds: options.rounds,
	};
	await appendFile(archivePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
	return archivePath;
}

/**
 * 按项目类型将待跑文件切分为独立完成的确定性子批次（不依赖自定义 reporter 或 SIGTERM 抢写）：
 * - precommit-safe 不切分，集成套件有历史耗时时优先分散慢文件；
 * - runtime-integration-serial 按 10 文件分批，单批约 4–5 分钟；
 * - runtime-integration-parallel 超过 24 文件时按 24 文件分批。
 */
export function splitFilesIntoDeterministicSubBatches(
	project: IncrementalTestProject,
	files: readonly string[],
	options?: {
		serialBatchSize?: number;
		parallelBatchSize?: number;
		history?: Readonly<Record<string, Pick<IncrementalTestFileRecord, "durationMs" | "project">>>;
	},
): string[][] {
	const sorted = [...new Set(files.map(normalizeRepoRelativePath).filter(Boolean))].sort();
	if (sorted.length === 0) return [];
	if (project === "precommit-safe") return [sorted];
	const batchSize =
		project === "runtime-integration-serial"
			? Math.max(1, options?.serialBatchSize ?? INCREMENTAL_SERIAL_SUB_BATCH_SIZE)
			: Math.max(1, options?.parallelBatchSize ?? INCREMENTAL_PARALLEL_SUB_BATCH_SIZE);
	if (sorted.length <= batchSize) return [sorted];
	const weight = (file: string) => {
		const record = options?.history?.[file];
		return record?.project === project ? record.durationMs : 0;
	};
	if (sorted.some((file) => weight(file) > 0)) {
		const bins = Array.from({ length: Math.ceil(sorted.length / batchSize) }, () => ({
			total: 0,
			files: [] as string[],
		}));
		for (const file of sorted.sort((a, b) => weight(b) - weight(a))) {
			const bin = bins
				.filter((b) => b.files.length < batchSize)
				.reduce((a, b) => (b.total < a.total || (b.total === a.total && b.files.length < a.files.length) ? b : a));
			bin.files.push(file);
			bin.total += weight(file);
		}
		return bins.map((b) => b.files.sort());
	}
	const batches: string[][] = [];
	for (let index = 0; index < sorted.length; index += batchSize) {
		batches.push(sorted.slice(index, index + batchSize));
	}
	return batches;
}

export async function acquireIncrementalFullSuiteLedgerLock(
	ledgerPath: string,
): Promise<{ acquired: true; release: () => Promise<void> } | { acquired: false; lockDatabasePath: string }> {
	return acquireSqliteKernelLock(`${resolve(ledgerPath)}.lock.sqlite`);
}

/**
 * 清除本轮已失活的 passed 记录与已删除文件记录，保留存活文件的既有 failed 标记以维持快败优先级。
 */
export function evictInvalidatedFilesBeforeIncrementalRound(options: {
	ledger: IncrementalFullSuiteLedger;
	plan: IncrementalFullSuiteResumePlan;
	allLiveTestFiles: readonly string[];
	currentSnapshot: IncrementalCandidateSnapshot;
	observedAtIso: string;
}): IncrementalFullSuiteLedger {
	const liveSet = new Set(options.allLiveTestFiles.map(normalizeRepoRelativePath));
	const pendingSet = new Set<string>();
	for (const project of ALL_INCREMENTAL_PROJECTS) {
		for (const file of options.plan.priorityFailedFilesByProject[project])
			pendingSet.add(normalizeRepoRelativePath(file));
		for (const file of options.plan.remainingFilesToRunByProject[project])
			pendingSet.add(normalizeRepoRelativePath(file));
	}

	const nextRecords: Record<string, IncrementalTestFileRecord> = {};
	for (const [filePath, record] of Object.entries(options.ledger.fileRecordsByPath)) {
		const normalized = normalizeRepoRelativePath(filePath);
		if (!liveSet.has(normalized)) continue;
		if (pendingSet.has(normalized) && record.status === "passed") continue;
		nextRecords[normalized] = record;
	}
	return {
		...options.ledger,
		updatedAtIso: options.observedAtIso,
		lastCandidateCommitSha: options.currentSnapshot.commitSha,
		lastCandidateTreeOid: options.currentSnapshot.treeOid,
		lastCandidateWorktreeFingerprintSha256: options.currentSnapshot.worktreeFingerprintSha256,
		lastCandidateDirtyFileHashesByPath: { ...options.currentSnapshot.dirtyFileHashesByPath },
		fileRecordsByPath: nextRecords,
	};
}

/**
 * 严格 fail-closed 写回单批 Vitest 结果：batchInvalidated=true 或非零退出且存在缺项/无明确失败文件时整批标红。
 */
export function applyIncrementalBatchOutcomeToLedger(options: {
	ledger: IncrementalFullSuiteLedger;
	project: IncrementalTestProject;
	expectedFiles: readonly string[];
	parsedResults: readonly ParsedVitestTestFileResult[];
	assertionSets?: ReadonlyMap<string, string>;
	exitCode: number;
	batchInvalidated?: boolean;
	abortedBySignal?: boolean;
	nonConclusiveInfraInvalidation?: boolean;
	currentSnapshot: IncrementalCandidateSnapshot;
	observedAtIso: string;
}): { ledger: IncrementalFullSuiteLedger; failedFiles: string[] } {
	// 子批次被信号中止、或因 canary/基线漂移/报告损坏等非测试基础设施异常作废时：
	// 绝不落盘 passed，也不将未经证实的整批文件写入 failed 污染 priorityFailedFiles（保留为待重测）。
	if (options.abortedBySignal || options.nonConclusiveInfraInvalidation) {
		return {
			ledger: { ...options.ledger, updatedAtIso: options.observedAtIso },
			failedFiles: [],
		};
	}

	const byFile = new Map(options.parsedResults.map((item) => [normalizeRepoRelativePath(item.testFile), item]));
	const nextRecords: Record<string, IncrementalTestFileRecord> = { ...options.ledger.fileRecordsByPath };
	const failedFiles = new Set<string>();
	let explicitlyFailedCount = 0;
	let missingCount = 0;

	for (const rawFile of options.expectedFiles) {
		const item = byFile.get(normalizeRepoRelativePath(rawFile));
		if (!item) missingCount += 1;
		else if (item.status === "failed") explicitlyFailedCount += 1;
	}

	const invalidateEntireBatch =
		Boolean(options.batchInvalidated) ||
		(options.exitCode !== 0 && (missingCount > 0 || explicitlyFailedCount === 0));

	for (const rawFile of options.expectedFiles) {
		const file = normalizeRepoRelativePath(rawFile);
		const item = byFile.get(file);
		const fileFailed = invalidateEntireBatch || !item || item.status === "failed";
		if (fileFailed) failedFiles.add(file);
		const failedAssertionsSha256 = item?.status === "failed" ? options.assertionSets?.get(file) : undefined;
		nextRecords[file] = {
			testFile: file,
			project: options.project,
			status: fileFailed ? "failed" : "passed",
			...(failedAssertionsSha256 ? { failedAssertionsSha256 } : {}),
			durationMs: item?.durationMs ?? 0,
			verifiedCommitSha: options.currentSnapshot.isClean ? options.currentSnapshot.commitSha : null,
			verifiedTreeOid: options.currentSnapshot.isClean ? options.currentSnapshot.treeOid : null,
			verifiedWorktreeFingerprintSha256: options.currentSnapshot.worktreeFingerprintSha256,
			observedAtIso: options.observedAtIso,
		};
	}

	return {
		ledger: { ...options.ledger, updatedAtIso: options.observedAtIso, fileRecordsByPath: nextRecords },
		failedFiles: [...failedFiles].sort(),
	};
}
