import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import { globMatchesRelativePath } from "../../test/affected-integration-test-mapping";

export const INCREMENTAL_LEDGER_SCHEMA_VERSION = 1 as const;
export const INCREMENTAL_LEDGER_STORE_DIR_ENV_VAR = "KANBAN_INCREMENTAL_FULL_SUITE_LEDGER_DIR";
const activeInProcessLedgerLockDatabasePaths = new Set<string>();

export const DEFAULT_FULL_PROJECT_INVALIDATION_GLOBS: readonly string[] = [
	"package.json",
	"package-lock.json",
	"tsconfig.json",
	"tsconfig.base.json",
	"vitest.config.ts",
	"biome.json",
	"test/vitest-setup-*.ts",
	"test/runtime-integration-serial-files.ts",
	"test/utilities/host-test-resource-concurrency-gate.ts",
	"test/git-repository-mutation-safety/**",
];

export const incrementalTestProjectSchema = z.enum([
	"precommit-safe",
	"runtime-integration-parallel",
	"runtime-integration-serial",
]);
export type IncrementalTestProject = z.infer<typeof incrementalTestProjectSchema>;

export const incrementalTestFileRecordSchema = z.strictObject({
	testFile: z.string().min(1),
	project: incrementalTestProjectSchema,
	status: z.enum(["passed", "failed"]),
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
	fileRecordsByPath: z.record(z.string(), incrementalTestFileRecordSchema),
	roundHistory: z.array(incrementalRoundSummarySchema),
});
export type IncrementalFullSuiteLedger = z.infer<typeof incrementalFullSuiteLedgerSchema>;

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

function createCleanGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const sourceEnv = env ?? process.env;
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(sourceEnv)) {
		if (!key.toUpperCase().startsWith("GIT_")) {
			clean[key] = value;
		}
	}
	clean.GIT_OPTIONAL_LOCKS = "0";
	clean.GIT_CONFIG_NOSYSTEM = "1";
	clean.GIT_TERMINAL_PROMPT = "0";
	return clean;
}

function runReadOnlyGit(repositoryPath: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
	return execFileSync(
		"git",
		["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-C", repositoryPath, ...args],
		{
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
			env: createCleanGitEnv(env),
		},
	);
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
	const statusRaw = runReadOnlyGit(repositoryPath, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], env);
	const tokens = statusRaw.split("\0").filter(Boolean);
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
		if (stat.isSymbolicLink()) {
			dirtyFileHashesByPath[relPath] = `SYMLINK:${sha256Hex(readlinkSync(absPath))}`;
		} else if (stat.isFile()) {
			dirtyFileHashesByPath[relPath] = `FILE:${sha256Hex(readFileSync(absPath))}:${stat.mode & 0o111 ? "X" : "-"}`;
		} else {
			dirtyFileHashesByPath[relPath] = "OTHER";
		}
	}

	const isClean = Object.keys(dirtyFileHashesByPath).length === 0;
	const worktreeFingerprintSha256 = sha256Hex(
		JSON.stringify({
			treeOid,
			dirtyFileHashesByPath,
		}),
	);

	return {
		commitSha,
		treeOid,
		isClean,
		dirtyFileHashesByPath,
		worktreeFingerprintSha256,
	};
}

/**
 * 计算两个候选快照之间实际变化的文件集合（覆盖提交间差异 + 工作区未提交改动增删改）。
 */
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
			["diff", "--name-only", "-z", options.previousCommitSha, options.currentSnapshot.commitSha],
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

export function planIncrementalFullSuiteResume(options: {
	previousLedger: IncrementalFullSuiteLedger | null;
	currentEnvironmentKeySha256: string;
	currentGitCommonDirectory?: string;
	currentWorktreePath?: string;
	currentAllTestFilesByProject: Record<IncrementalTestProject, readonly string[]>;
	diffFilesSinceLastRound: readonly string[];
	reverseDependenciesByTarget: ReadonlyMap<string, readonly string[]>;
	affectedIntegrationSelector: (changedFiles: readonly string[]) => readonly string[];
	fullProjectInvalidationGlobs?: readonly string[];
}): IncrementalFullSuiteResumePlan {
	const projects: IncrementalTestProject[] = [
		"precommit-safe",
		"runtime-integration-parallel",
		"runtime-integration-serial",
	];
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
	for (const project of projects) {
		for (const file of normalizedByProject[project]) {
			projectByLiveFile.set(file, project);
		}
	}
	const totalLiveFiles = projectByLiveFile.size;

	const buildFullPlan = (
		mode: "full-initial" | "full-invalidated-by-config",
		invalidationReason: string | null,
		preserveFailedPriorityFromPreviousLedger = false,
	): IncrementalFullSuiteResumePlan => {
		const priorityFailedFilesByProject: Record<IncrementalTestProject, string[]> = {
			"precommit-safe": [],
			"runtime-integration-parallel": [],
			"runtime-integration-serial": [],
		};
		const remainingFilesToRunByProject: Record<IncrementalTestProject, string[]> = {
			"precommit-safe": [],
			"runtime-integration-parallel": [],
			"runtime-integration-serial": [],
		};
		for (const project of projects) {
			for (const file of normalizedByProject[project]) {
				const prevRecord = preserveFailedPriorityFromPreviousLedger
					? options.previousLedger?.fileRecordsByPath[file]
					: undefined;
				// 即使测试文件因修改 serial 清单在 parallel <-> serial 间迁移，只要上轮曾失败仍保持快败优先级
				if (prevRecord && prevRecord.status === "failed") {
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
	const invalidationGlobs = options.fullProjectInvalidationGlobs ?? DEFAULT_FULL_PROJECT_INVALIDATION_GLOBS;
	const globalInvalidationHits = diffFiles.filter((file) =>
		invalidationGlobs.some((glob) => globMatchesRelativePath(glob, file)),
	);
	if (globalInvalidationHits.length > 0) {
		// 命中全局配置失活时仍重跑全部文件（0 结转，coverageMode=direct-full-tree），
		// 但把上轮同工作树已失败文件放进 priorityFailedFilesByProject，确保快败早于全量 web:test！
		return buildFullPlan(
			"full-invalidated-by-config",
			`改动命中全局测试配置/基建（${globalInvalidationHits.slice(0, 3).join(", ")}），保守重置全量`,
			true,
		);
	}

	const priorityFailedSet = new Set<string>();
	const invalidatedOrPendingSet = new Set<string>();

	for (const [liveFile, currentProject] of projectByLiveFile.entries()) {
		const record = options.previousLedger.fileRecordsByPath[liveFile];
		if (!record || record.project !== currentProject) {
			invalidatedOrPendingSet.add(liveFile);
		} else if (record.status === "failed") {
			priorityFailedSet.add(liveFile);
		}
	}

	// 1. 直接改动的测试文件必须重跑
	const nonTestDiffFiles: string[] = [];
	for (const changedFile of diffFiles) {
		if (isStandaloneTestFile(changedFile)) {
			if (projectByLiveFile.has(changedFile)) {
				invalidatedOrPendingSet.add(changedFile);
			}
		} else {
			nonTestDiffFiles.push(changedFile);
		}
	}

	// 2. 源码或共享测试 helper 改动：逐文件通过运行时反向依赖图 + 领域集成映射精确失活（未知影响面 fail-closed）
	if (nonTestDiffFiles.length > 0) {
		let shouldConservativelyInvalidateAllPrecommit = false;
		let shouldConservativelyInvalidateAllIntegration = false;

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

			let matchedAnyTestFromGraphForSeed = false;
			let matchedIntegrationFromGraphForSeed = false;
			for (const reachedFile of visited) {
				if (projectByLiveFile.has(reachedFile)) {
					invalidatedOrPendingSet.add(reachedFile);
					matchedAnyTestFromGraphForSeed = true;
					if (projectByLiveFile.get(reachedFile) !== "precommit-safe") {
						matchedIntegrationFromGraphForSeed = true;
					}
				}
			}

			const mappedIntegrationForSeed = options
				.affectedIntegrationSelector([seed])
				.map(normalizeRepoRelativePath)
				.filter((file) => projectByLiveFile.has(file));
			for (const integrationFile of mappedIntegrationForSeed) {
				invalidatedOrPendingSet.add(integrationFile);
			}

			const isSensitiveCoreOrHelperSeed =
				seed.startsWith("src/core/") ||
				seed.startsWith("src/state/") ||
				seed.startsWith("src/server/") ||
				seed.startsWith("src/trpc/") ||
				seed.startsWith("test/utilities/");
			const hasIntegrationHitForSeed = mappedIntegrationForSeed.length > 0 || matchedIntegrationFromGraphForSeed;

			if (isSensitiveCoreOrHelperSeed && !hasIntegrationHitForSeed) {
				shouldConservativelyInvalidateAllIntegration = true;
			}
			// 仅纯 Markdown 文档豁免保守回退；.codex/**/*.mjs、scripts/** 等未知影响面文件若无图/映射命中，对全部测试集 fail-closed 失活
			const isMarkdownDocOnly = seed.endsWith(".md") && !seed.startsWith("src/") && !seed.startsWith("test/");
			if (!isMarkdownDocOnly && !matchedAnyTestFromGraphForSeed && mappedIntegrationForSeed.length === 0) {
				shouldConservativelyInvalidateAllPrecommit = true;
				shouldConservativelyInvalidateAllIntegration = true;
			}
		}

		if (shouldConservativelyInvalidateAllIntegration) {
			for (const file of normalizedByProject["runtime-integration-parallel"]) {
				invalidatedOrPendingSet.add(file);
			}
			for (const file of normalizedByProject["runtime-integration-serial"]) {
				invalidatedOrPendingSet.add(file);
			}
		}
		if (shouldConservativelyInvalidateAllPrecommit) {
			for (const file of normalizedByProject["precommit-safe"]) {
				invalidatedOrPendingSet.add(file);
			}
		}
	}

	const priorityFailedFilesByProject: Record<IncrementalTestProject, string[]> = {
		"precommit-safe": [],
		"runtime-integration-parallel": [],
		"runtime-integration-serial": [],
	};
	const remainingFilesToRunByProject: Record<IncrementalTestProject, string[]> = {
		"precommit-safe": [],
		"runtime-integration-parallel": [],
		"runtime-integration-serial": [],
	};
	const carriedOverPassedFiles: string[] = [];

	for (const project of projects) {
		for (const liveFile of normalizedByProject[project]) {
			if (priorityFailedSet.has(liveFile)) {
				priorityFailedFilesByProject[project].push(liveFile);
			} else if (invalidatedOrPendingSet.has(liveFile)) {
				remainingFilesToRunByProject[project].push(liveFile);
			} else {
				carriedOverPassedFiles.push(liveFile);
			}
		}
	}

	const totalFilesToExecute =
		priorityFailedFilesByProject["precommit-safe"].length +
		priorityFailedFilesByProject["runtime-integration-parallel"].length +
		priorityFailedFilesByProject["runtime-integration-serial"].length +
		remainingFilesToRunByProject["precommit-safe"].length +
		remainingFilesToRunByProject["runtime-integration-parallel"].length +
		remainingFilesToRunByProject["runtime-integration-serial"].length;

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
		testResults?: Array<{
			name?: string;
			status?: string;
			startTime?: number;
			endTime?: number;
		}>;
	};
	if (!Array.isArray(parsed.testResults)) {
		throw new Error("Vitest JSON 报告缺少 testResults 数组");
	}
	const results: ParsedVitestTestFileResult[] = [];
	const resolvedRepo = existsSync(repositoryPath) ? realpathSync(repositoryPath) : resolve(repositoryPath);
	const rawResolvedRepo = resolve(repositoryPath);
	for (const entry of parsed.testResults) {
		if (typeof entry.name !== "string" || !entry.name) continue;
		const canonicalEntryPath = existsSync(entry.name) ? realpathSync(entry.name) : resolve(entry.name);
		let relPath: string;
		if (canonicalEntryPath.startsWith(`${resolvedRepo}/`) || canonicalEntryPath === resolvedRepo) {
			relPath = normalizeRepoRelativePath(relative(resolvedRepo, canonicalEntryPath));
		} else if (entry.name.startsWith(`${rawResolvedRepo}/`) || entry.name === rawResolvedRepo) {
			relPath = normalizeRepoRelativePath(relative(rawResolvedRepo, entry.name));
		} else {
			relPath = normalizeRepoRelativePath(entry.name);
		}
		const durationMs =
			typeof entry.startTime === "number" && typeof entry.endTime === "number" && entry.endTime >= entry.startTime
				? entry.endTime - entry.startTime
				: 0;
		results.push({
			testFile: relPath,
			status: entry.status === "passed" ? "passed" : "failed",
			durationMs,
		});
	}
	return results;
}

export async function readIncrementalFullSuiteLedger(ledgerPath: string): Promise<IncrementalFullSuiteLedger | null> {
	if (!existsSync(ledgerPath)) return null;
	try {
		const raw = await readFile(ledgerPath, "utf8");
		const parsed = incrementalFullSuiteLedgerSchema.safeParse(JSON.parse(raw));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export async function writeIncrementalFullSuiteLedger(
	ledgerPath: string,
	ledger: IncrementalFullSuiteLedger,
): Promise<void> {
	const validated = incrementalFullSuiteLedgerSchema.parse(ledger);
	await mkdir(dirname(ledgerPath), { recursive: true });
	const tempPath = `${ledgerPath}.${process.pid}.${randomUUID()}.tmp`;
	const handle = await open(tempPath, "wx", 0o600);
	try {
		await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(tempPath, ledgerPath);
	await chmod(ledgerPath, 0o600);
}

export async function resetIncrementalFullSuiteLedger(ledgerPath: string): Promise<void> {
	await rm(ledgerPath, { force: true });
}

function isLedgerSqliteContentionError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = (error as { code?: unknown }).code;
	return (
		typeof code === "string" &&
		(code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || code.startsWith("SQLITE_BUSY_"))
	);
}

/**
 * 基于操作系统内核文件锁（SQLite BEGIN IMMEDIATE）串行化同一断点账本的 reset、读取、规划与每次落盘，
 * 防止两个并发增量全量进程互相覆盖断点进度或抹除失败记录。
 */
export async function acquireIncrementalFullSuiteLedgerLock(
	ledgerPath: string,
): Promise<{ acquired: true; release: () => Promise<void> } | { acquired: false; lockDatabasePath: string }> {
	const canonicalLedgerPath = resolve(ledgerPath);
	const lockDatabasePath = `${canonicalLedgerPath}.lock.sqlite`;
	await mkdir(dirname(lockDatabasePath), { recursive: true });

	if (activeInProcessLedgerLockDatabasePaths.has(lockDatabasePath)) {
		return { acquired: false, lockDatabasePath };
	}

	activeInProcessLedgerLockDatabasePaths.add(lockDatabasePath);
	let database: Database.Database | null = null;
	try {
		database = new Database(lockDatabasePath, { timeout: 0 });
		database.pragma("busy_timeout = 0");
		database.exec("BEGIN IMMEDIATE");
	} catch (error) {
		if (database) {
			try {
				if (database.inTransaction) database.exec("ROLLBACK");
			} catch {
				// 忽略未开事务回滚错误
			}
			try {
				database.close();
			} catch {
				// 忽略关闭错误
			}
		}
		activeInProcessLedgerLockDatabasePaths.delete(lockDatabasePath);
		if (isLedgerSqliteContentionError(error)) {
			return { acquired: false, lockDatabasePath };
		}
		throw error;
	}

	let released = false;
	return {
		acquired: true,
		release: async () => {
			if (released) return;
			released = true;
			try {
				if (database?.inTransaction) database.exec("ROLLBACK");
			} catch {
				// 忽略回滚错误
			}
			try {
				database?.close();
			} finally {
				activeInProcessLedgerLockDatabasePaths.delete(lockDatabasePath);
			}
		},
	};
}

/**
 * 在推进候选基准并运行任何测试批次之前，清除本轮已失活的 passed 记录与已删除文件记录，
 * 确保快败早退后绝不会在下一轮把失活 passed 洗白结转；同时保留存活文件的既有 failed 标记，
 * 使跨 project 的失败文件在静态检查失败或前序批次快败后仍保持优先复测顺序。
 */
export function evictInvalidatedFilesBeforeIncrementalRound(options: {
	ledger: IncrementalFullSuiteLedger;
	plan: IncrementalFullSuiteResumePlan;
	allLiveTestFiles: readonly string[];
	currentSnapshot: IncrementalCandidateSnapshot;
	observedAtIso: string;
}): IncrementalFullSuiteLedger {
	const liveSet = new Set(options.allLiveTestFiles.map(normalizeRepoRelativePath));
	const nextRecords: Record<string, IncrementalTestFileRecord> = {};
	const pendingSet = new Set<string>();
	const projects: IncrementalTestProject[] = [
		"precommit-safe",
		"runtime-integration-parallel",
		"runtime-integration-serial",
	];
	for (const project of projects) {
		for (const file of options.plan.priorityFailedFilesByProject[project]) {
			pendingSet.add(normalizeRepoRelativePath(file));
		}
		for (const file of options.plan.remainingFilesToRunByProject[project]) {
			pendingSet.add(normalizeRepoRelativePath(file));
		}
	}

	for (const [filePath, record] of Object.entries(options.ledger.fileRecordsByPath)) {
		const normalized = normalizeRepoRelativePath(filePath);
		if (!liveSet.has(normalized)) {
			continue;
		}
		if (pendingSet.has(normalized) && record.status === "passed") {
			continue;
		}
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
 * 将单批 Vitest 运行结果以严格 fail-closed 语义写入账本：
 * - 区分「JSON 中明确标为 failed 的文件」「JSON 缺失的预期文件」与「批次级异常（canary/crash/非零无明示失败）」；
 * - 若 batchInvalidated=true，或进程非零退出且（存在 JSON 缺项 或 没有任何明确的测试文件失败），
 *   说明无法确认批次级验证有效（worker 崩溃、canary 失败或运行截断），整批所有预期文件一律标为 failed，绝不结转部分通过；
 * - 仅在所有预期文件均有完整 JSON 报告且无批次级失效时，才保留本批明确 passed 的文件记录。
 */
export function applyIncrementalBatchOutcomeToLedger(options: {
	ledger: IncrementalFullSuiteLedger;
	project: IncrementalTestProject;
	expectedFiles: readonly string[];
	parsedResults: readonly ParsedVitestTestFileResult[];
	exitCode: number;
	batchInvalidated?: boolean;
	currentSnapshot: IncrementalCandidateSnapshot;
	observedAtIso: string;
}): { ledger: IncrementalFullSuiteLedger; failedFiles: string[] } {
	const byFile = new Map(options.parsedResults.map((item) => [normalizeRepoRelativePath(item.testFile), item]));
	const nextRecords: Record<string, IncrementalTestFileRecord> = { ...options.ledger.fileRecordsByPath };
	const failedFiles = new Set<string>();
	let explicitlyFailedCount = 0;
	let missingCount = 0;

	for (const rawFile of options.expectedFiles) {
		const file = normalizeRepoRelativePath(rawFile);
		const item = byFile.get(file);
		if (!item) {
			missingCount += 1;
		} else if (item.status === "failed") {
			explicitlyFailedCount += 1;
		}
	}

	const invalidateEntireBatch =
		Boolean(options.batchInvalidated) ||
		(options.exitCode !== 0 && (missingCount > 0 || explicitlyFailedCount === 0));

	for (const rawFile of options.expectedFiles) {
		const file = normalizeRepoRelativePath(rawFile);
		const item = byFile.get(file);
		const fileFailed = invalidateEntireBatch || !item || item.status === "failed";
		if (fileFailed) {
			failedFiles.add(file);
		}
		nextRecords[file] = {
			testFile: file,
			project: options.project,
			status: fileFailed ? "failed" : "passed",
			durationMs: item?.durationMs ?? 0,
			verifiedCommitSha: options.currentSnapshot.isClean ? options.currentSnapshot.commitSha : null,
			verifiedTreeOid: options.currentSnapshot.isClean ? options.currentSnapshot.treeOid : null,
			verifiedWorktreeFingerprintSha256: options.currentSnapshot.worktreeFingerprintSha256,
			observedAtIso: options.observedAtIso,
		};
	}

	return {
		ledger: {
			...options.ledger,
			updatedAtIso: options.observedAtIso,
			fileRecordsByPath: nextRecords,
		},
		failedFiles: [...failedFiles].sort(),
	};
}
