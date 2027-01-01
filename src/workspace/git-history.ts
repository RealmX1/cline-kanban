import type {
	RuntimeGitCommit,
	RuntimeGitCommitChangedFileMetadata,
	RuntimeGitCommitChangedFileMetadataResponse,
	RuntimeGitCommitDiffResponse,
	RuntimeGitCommitFileDiffPatchResponse,
	RuntimeGitLogResponse,
	RuntimeGitRef,
	RuntimeGitRefsResponse,
} from "../core/api-contract";
import { type RunGitOptions, runGit as runGitWithoutTimeout } from "./git-utils";

// 历史视图的 git 调用都要有时限：文件系统卡住时子进程会一直挂起，前端取消只中止 HTTP，杀不掉它，界面便无限转圈。
const GIT_HISTORY_GIT_TIMEOUT_MS = 30_000;

async function runGit(cwd: string, args: string[], options: RunGitOptions = {}) {
	return await runGitWithoutTimeout(cwd, args, { timeoutMs: GIT_HISTORY_GIT_TIMEOUT_MS, ...options });
}

const LOG_FIELD_SEPARATOR = "\x1f";
const LOG_RECORD_SEPARATOR = "\x1e";

const LOG_FORMAT = ["%H", "%h", "%an", "%ae", "%aI", "%s", "%P"].join(LOG_FIELD_SEPARATOR);

type CommitRelation = NonNullable<RuntimeGitCommit["relation"]>;

async function resolveGitRepositoryRoot(
	cwd: string,
): Promise<{ ok: true; repoRoot: string } | { ok: false; error: string }> {
	const repoRootResult = await runGit(cwd, ["rev-parse", "--show-toplevel"]);
	if (!repoRootResult.ok || !repoRootResult.stdout) {
		// 退出码为负表示超时或进程起不来，要透传真实原因；只有 git 自己判定失败时才说「不是仓库」。
		if (repoRootResult.exitCode < 0 && repoRootResult.error) {
			return { ok: false, error: repoRootResult.error };
		}
		return { ok: false, error: "No git repository detected." };
	}
	return { ok: true, repoRoot: repoRootResult.stdout };
}

function parseCommitRecord(record: string): RuntimeGitCommit | null {
	const fields = record.split(LOG_FIELD_SEPARATOR);
	if (fields.length < 7) {
		return null;
	}
	const [hash, shortHash, authorName, authorEmail, dateIso, subject, parentHashes] = fields;
	if (!hash || !shortHash || !authorName || !dateIso || !subject) {
		return null;
	}
	return {
		hash,
		shortHash,
		authorName,
		authorEmail: authorEmail ?? "",
		date: dateIso,
		message: subject,
		parentHashes: (parentHashes ?? "").split(" ").filter(Boolean),
	};
}

export async function getGitLog(options: {
	cwd: string;
	ref?: string | null;
	refs?: string[] | null;
	maxCount?: number;
	skip?: number;
}): Promise<RuntimeGitLogResponse> {
	const { cwd, ref, refs, maxCount = 200, skip = 0 } = options;

	const repoRootResult = await resolveGitRepositoryRoot(cwd);
	if (!repoRootResult.ok) {
		return { ok: false, commits: [], totalCount: 0, error: repoRootResult.error };
	}
	const repoRoot = repoRootResult.repoRoot;
	const requestedRefs = normalizeRequestedRefs(refs, ref);
	if (!requestedRefs.every(isSafeGitRevisionArgument)) {
		return { ok: false, commits: [], totalCount: 0, error: UNSAFE_GIT_REVISION_ARGUMENT_ERROR };
	}

	const logArgs = [
		"log",
		"--topo-order",
		"--date-order",
		`--format=${LOG_RECORD_SEPARATOR}${LOG_FORMAT}`,
		`--max-count=${maxCount}`,
		`--skip=${skip}`,
	];

	if (requestedRefs.length > 0) {
		logArgs.push("--end-of-options", ...requestedRefs);
	}

	const logResult = await runGit(repoRoot, logArgs);
	if (!logResult.ok) {
		return { ok: false, commits: [], totalCount: 0, error: logResult.error ?? "Failed to read git log." };
	}

	const commits: RuntimeGitCommit[] = [];
	const records = logResult.stdout.split(LOG_RECORD_SEPARATOR).filter(Boolean);
	for (const record of records) {
		const commit = parseCommitRecord(record.trim());
		if (commit) {
			commits.push(commit);
		}
	}

	const relationMap = await buildCommitRelationMap(repoRoot, requestedRefs);
	if (relationMap) {
		for (let index = 0; index < commits.length; index += 1) {
			const commit = commits[index];
			if (!commit) {
				continue;
			}
			commits[index] = {
				...commit,
				relation: relationMap.get(commit.hash) ?? "shared",
			};
		}
	}

	const countResult = await runGit(repoRoot, [
		"rev-list",
		"--count",
		"--end-of-options",
		...(requestedRefs.length > 0 ? requestedRefs : ["HEAD"]),
	]);
	// 总数读不到时按「满页就还有下一页」给下限，否则界面会把当前页误当成历史末尾。
	const minimumTotalCount = skip + commits.length + (records.length > 0 && records.length >= maxCount ? 1 : 0);
	const totalCount = countResult.ok ? Number.parseInt(countResult.stdout, 10) || minimumTotalCount : minimumTotalCount;

	return { ok: true, commits, totalCount };
}

function parseTrackCounts(trackDescriptor: string | null): { ahead?: number; behind?: number } {
	if (!trackDescriptor) {
		return {};
	}
	const aheadMatch = trackDescriptor.match(/ahead (\d+)/);
	const behindMatch = trackDescriptor.match(/behind (\d+)/);
	const ahead = aheadMatch ? Number.parseInt(aheadMatch[1] ?? "", 10) : Number.NaN;
	const behind = behindMatch ? Number.parseInt(behindMatch[1] ?? "", 10) : Number.NaN;
	return {
		ahead: Number.isFinite(ahead) ? ahead : undefined,
		behind: Number.isFinite(behind) ? behind : undefined,
	};
}

export async function getGitRefs(cwd: string): Promise<RuntimeGitRefsResponse> {
	const repoRootResult = await resolveGitRepositoryRoot(cwd);
	if (!repoRootResult.ok) {
		return { ok: false, refs: [], error: repoRootResult.error };
	}
	const repoRoot = repoRootResult.repoRoot;

	const [headResult, branchResult, headRefResult] = await Promise.all([
		runGit(repoRoot, ["rev-parse", "HEAD"]),
		runGit(repoRoot, [
			"for-each-ref",
			"--format=%(refname)\x1f%(refname:short)\x1f%(objectname)\x1f%(upstream:short)\x1f%(upstream:track)",
			"refs/heads/",
			"refs/remotes/",
		]),
		runGit(repoRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
	]);

	// symbolic-ref --quiet 只在游离 HEAD 时返回 1；超时（负值）和其他错误不能据此判成游离。
	if (!headRefResult.ok && headRefResult.exitCode !== 1) {
		return { ok: false, refs: [], error: headRefResult.error ?? "Failed to resolve the current branch." };
	}
	const headCommit = headResult.ok ? headResult.stdout : null;
	const currentBranch = headRefResult.ok ? headRefResult.stdout : null;
	const isDetached = !headRefResult.ok;
	if (!headResult.ok) {
		return { ok: false, refs: [], error: headResult.error ?? "Failed to resolve HEAD." };
	}
	if (!branchResult.ok) {
		return { ok: false, refs: [], error: branchResult.error ?? "Failed to read git refs." };
	}

	const refs: RuntimeGitRef[] = [];

	if (isDetached && headCommit) {
		refs.push({
			name: headCommit.slice(0, 7),
			type: "detached",
			hash: headCommit,
			isHead: true,
		});
	}

	interface BranchEntry {
		fullName: string;
		name: string;
		type: "branch" | "remote";
		hash: string;
		upstream: string | null;
		ahead?: number;
		behind?: number;
	}

	const branches: BranchEntry[] = [];
	if (branchResult.ok && branchResult.stdout) {
		for (const line of branchResult.stdout.split("\n")) {
			const trimmed = line.trim();
			if (!trimmed) {
				continue;
			}
			const parts = trimmed.split("\x1f");
			const fullName = parts[0];
			const name = parts[1];
			const hash = parts[2];
			const upstream = parts[3] || null;
			const trackDescriptor = parts[4] || null;
			if (!fullName || !name || !hash) {
				continue;
			}
			if (fullName.endsWith("/HEAD")) {
				continue;
			}
			const type = fullName.startsWith("refs/remotes/") ? "remote" : "branch";
			branches.push({
				fullName,
				name,
				type,
				hash,
				upstream,
				...parseTrackCounts(type === "branch" ? trackDescriptor : null),
			});
		}
	}

	for (let i = 0; i < branches.length; i++) {
		const branch = branches[i];
		if (!branch) {
			continue;
		}
		refs.push({
			name: branch.name,
			type: branch.type,
			hash: branch.hash,
			isHead: branch.type === "branch" && branch.name === currentBranch,
			upstreamName: branch.type === "branch" ? (branch.upstream ?? undefined) : undefined,
			ahead: branch.ahead,
			behind: branch.behind,
		});
	}

	return { ok: true, refs };
}

// 这些接口的 ref / commitHash 来自请求方（本机界面，也包括经对端入口来访的其他实例）。它们会成为 git 的位置参数，
// 所以两道防线一起上：值本身不能长得像选项或带控制字符；调用处一律放在 `--end-of-options` 之后。
// 少了任何一道，`--output=<路径>` 这类值都能让一个只读接口在本机写文件。
const UNSAFE_GIT_REVISION_ARGUMENT_PATTERN = /^[-^]|\p{Cc}/u;

export function isSafeGitRevisionArgument(value: string): boolean {
	return value.length > 0 && value.length <= 512 && !UNSAFE_GIT_REVISION_ARGUMENT_PATTERN.test(value);
}

const UNSAFE_GIT_REVISION_ARGUMENT_ERROR =
	"Invalid git revision: it must not start with '-' or '^' or contain control characters.";

function normalizeRequestedRefs(refs: string[] | null | undefined, fallbackRef?: string | null): string[] {
	const candidates = refs && refs.length > 0 ? refs : fallbackRef ? [fallbackRef] : [];
	return Array.from(new Set(candidates.map((candidate) => candidate.trim()).filter(Boolean)));
}

async function buildCommitRelationMap(repoRoot: string, refs: string[]): Promise<Map<string, CommitRelation> | null> {
	if (refs.length !== 2) {
		return null;
	}

	const [selectedRef, upstreamRef] = refs;
	if (!selectedRef || !upstreamRef) {
		return null;
	}

	const [selectedOnlyResult, upstreamOnlyResult] = await Promise.all([
		runGit(repoRoot, ["rev-list", "--end-of-options", selectedRef, `^${upstreamRef}`]),
		runGit(repoRoot, ["rev-list", "--end-of-options", upstreamRef, `^${selectedRef}`]),
	]);

	if (!selectedOnlyResult.ok || !upstreamOnlyResult.ok) {
		return null;
	}

	const relationMap = new Map<string, CommitRelation>();
	for (const hash of selectedOnlyResult.stdout.split("\n")) {
		const trimmedHash = hash.trim();
		if (trimmedHash) {
			relationMap.set(trimmedHash, "selected");
		}
	}
	for (const hash of upstreamOnlyResult.stdout.split("\n")) {
		const trimmedHash = hash.trim();
		if (trimmedHash) {
			relationMap.set(trimmedHash, "upstream");
		}
	}
	return relationMap;
}

export interface CommitDiffFile {
	path: string;
	previousPath?: string;
	status: "modified" | "added" | "deleted" | "renamed";
	additions: number;
	deletions: number;
	patch: string;
}

interface CommitDiffStatEntry {
	path: string;
	previousPath?: string;
	additions: number;
	deletions: number;
}

function parseCommitNameStatusEntries(output: string): Array<{
	path: string;
	previousPath?: string;
	status: "modified" | "added" | "deleted" | "renamed";
}> {
	const tokens = output.split("\0").filter(Boolean);
	const entries: Array<{
		path: string;
		previousPath?: string;
		status: "modified" | "added" | "deleted" | "renamed";
	}> = [];

	for (let index = 0; index < tokens.length; index += 1) {
		const statusCode = tokens[index];
		if (!statusCode) {
			continue;
		}
		const kind = statusCode.charAt(0);
		if (kind === "R") {
			const previousPath = tokens[index + 1];
			const path = tokens[index + 2];
			if (previousPath && path) {
				entries.push({
					path,
					previousPath,
					status: "renamed",
				});
			}
			index += 2;
			continue;
		}
		const path = tokens[index + 1];
		if (!path) {
			continue;
		}
		entries.push({
			path,
			status: kind === "A" ? "added" : kind === "D" ? "deleted" : "modified",
		});
		index += 1;
	}

	return entries;
}

function parseCommitNumstatEntries(output: string): CommitDiffStatEntry[] {
	const tokens = output.split("\0").filter(Boolean);
	const entries: CommitDiffStatEntry[] = [];

	for (let index = 0; index < tokens.length; index += 1) {
		const token = tokens[index];
		if (!token) {
			continue;
		}
		const simpleMatch = token.match(/^([-\d]+)\t([-\d]+)\t(.+)$/);
		if (simpleMatch) {
			const additions = simpleMatch[1] === "-" ? 0 : Number.parseInt(simpleMatch[1] ?? "", 10);
			const deletions = simpleMatch[2] === "-" ? 0 : Number.parseInt(simpleMatch[2] ?? "", 10);
			const path = simpleMatch[3];
			if (path) {
				entries.push({
					path,
					additions: Number.isFinite(additions) ? additions : 0,
					deletions: Number.isFinite(deletions) ? deletions : 0,
				});
			}
			continue;
		}

		const renameMatch = token.match(/^([-\d]+)\t([-\d]+)\t$/);
		if (!renameMatch) {
			continue;
		}
		const previousPath = tokens[index + 1];
		const path = tokens[index + 2];
		const additions = renameMatch[1] === "-" ? 0 : Number.parseInt(renameMatch[1] ?? "", 10);
		const deletions = renameMatch[2] === "-" ? 0 : Number.parseInt(renameMatch[2] ?? "", 10);
		if (previousPath && path) {
			entries.push({
				path,
				previousPath,
				additions: Number.isFinite(additions) ? additions : 0,
				deletions: Number.isFinite(deletions) ? deletions : 0,
			});
		}
		index += 2;
	}

	return entries;
}

function getCommitDiffEntryKey(path: string, previousPath?: string): string {
	return previousPath ? `${previousPath}\0${path}` : path;
}

function mergeCommitChangedFileMetadata(
	nameStatusEntries: Array<{
		path: string;
		previousPath?: string;
		status: "modified" | "added" | "deleted" | "renamed";
	}>,
	numstatEntries: CommitDiffStatEntry[],
): RuntimeGitCommitChangedFileMetadata[] {
	const filesByKey = new Map<string, RuntimeGitCommitChangedFileMetadata>();

	for (const entry of nameStatusEntries) {
		filesByKey.set(getCommitDiffEntryKey(entry.path, entry.previousPath), {
			path: entry.path,
			previousPath: entry.previousPath,
			status: entry.status,
			additions: 0,
			deletions: 0,
		});
	}

	for (const entry of numstatEntries) {
		const key = getCommitDiffEntryKey(entry.path, entry.previousPath);
		const existing = filesByKey.get(key);
		if (existing) {
			existing.additions = entry.additions;
			existing.deletions = entry.deletions;
			continue;
		}
		filesByKey.set(key, {
			path: entry.path,
			previousPath: entry.previousPath,
			status: entry.previousPath ? "renamed" : "modified",
			additions: entry.additions,
			deletions: entry.deletions,
		});
	}

	const files = Array.from(filesByKey.values());
	files.sort((a, b) => a.path.localeCompare(b.path));
	return files;
}

async function getCommitChangedFileMetadataFromRepository(
	repoRoot: string,
	commitHash: string,
): Promise<
	| { ok: true; files: RuntimeGitCommitChangedFileMetadata[] }
	| { ok: false; files: RuntimeGitCommitChangedFileMetadata[]; error: string }
> {
	if (!isSafeGitRevisionArgument(commitHash)) {
		return { ok: false, files: [], error: UNSAFE_GIT_REVISION_ARGUMENT_ERROR };
	}
	const [nameStatusResult, numstatResult] = await Promise.all([
		runGit(repoRoot, [
			"diff-tree",
			"--root",
			"--no-commit-id",
			"-r",
			"-M",
			"--name-status",
			"-z",
			"--end-of-options",
			commitHash,
		]),
		runGit(repoRoot, [
			"diff-tree",
			"--root",
			"--no-commit-id",
			"-r",
			"-M",
			"--numstat",
			"-z",
			"--end-of-options",
			commitHash,
		]),
	]);

	if (!nameStatusResult.ok || !numstatResult.ok) {
		return {
			ok: false,
			files: [],
			error:
				nameStatusResult.error ??
				numstatResult.error ??
				`Failed to read changed file metadata for commit ${commitHash}.`,
		};
	}

	const nameStatusEntries = parseCommitNameStatusEntries(nameStatusResult.stdout);
	const numstatEntries = parseCommitNumstatEntries(numstatResult.stdout);
	return {
		ok: true,
		files: mergeCommitChangedFileMetadata(nameStatusEntries, numstatEntries),
	};
}

function parseCommitPatchEntries(output: string): Array<{
	path: string;
	previousPath?: string;
	patch: string;
}> {
	const patchSegments = output.split(/^diff --git /m);
	const entries: Array<{
		path: string;
		previousPath?: string;
		patch: string;
	}> = [];

	for (const segment of patchSegments) {
		if (!segment.trim()) {
			continue;
		}
		const fullPatch = `diff --git ${segment}`;
		const headerMatch = fullPatch.match(/^diff --git a\/(.+) b\/(.+)$/m);
		if (!headerMatch?.[1] || !headerMatch[2]) {
			continue;
		}
		const previousPath = headerMatch[1];
		const path = headerMatch[2];
		entries.push({
			path,
			previousPath: previousPath !== path ? previousPath : undefined,
			patch: fullPatch,
		});
	}

	return entries;
}

export async function getCommitChangedFileMetadata(options: {
	cwd: string;
	commitHash: string;
}): Promise<RuntimeGitCommitChangedFileMetadataResponse> {
	const { cwd, commitHash } = options;

	const repoRootResult = await resolveGitRepositoryRoot(cwd);
	if (!repoRootResult.ok) {
		return { ok: false, commitHash, files: [], error: repoRootResult.error };
	}

	const metadataResult = await getCommitChangedFileMetadataFromRepository(repoRootResult.repoRoot, commitHash);
	if (!metadataResult.ok) {
		return { ok: false, commitHash, files: [], error: metadataResult.error };
	}
	return { ok: true, commitHash, files: metadataResult.files };
}

export async function getCommitFileDiffPatch(options: {
	cwd: string;
	commitHash: string;
	path: string;
	previousPath?: string;
}): Promise<RuntimeGitCommitFileDiffPatchResponse> {
	const { cwd, commitHash, path, previousPath } = options;

	const repoRootResult = await resolveGitRepositoryRoot(cwd);
	if (!repoRootResult.ok) {
		return { ok: false, commitHash, path, previousPath, patch: "", error: repoRootResult.error };
	}

	if (!isSafeGitRevisionArgument(commitHash)) {
		return { ok: false, commitHash, path, previousPath, patch: "", error: UNSAFE_GIT_REVISION_ARGUMENT_ERROR };
	}
	const pathspecs = previousPath && previousPath !== path ? [previousPath, path] : [path];
	const diffResult = await runGit(
		repoRootResult.repoRoot,
		[
			"show",
			"--format=",
			"--find-renames",
			"--patch",
			"--diff-algorithm=histogram",
			"--end-of-options",
			commitHash,
			"--",
			...pathspecs,
		],
		{ trimStdout: false },
	);

	if (!diffResult.ok) {
		return {
			ok: false,
			commitHash,
			path,
			previousPath,
			patch: "",
			error: diffResult.error ?? "Failed to read file diff.",
		};
	}

	return {
		ok: true,
		commitHash,
		path,
		previousPath,
		patch: diffResult.stdout,
	};
}

export async function getCommitDiff(options: {
	cwd: string;
	commitHash: string;
}): Promise<RuntimeGitCommitDiffResponse> {
	const { cwd, commitHash } = options;

	const repoRootResult = await resolveGitRepositoryRoot(cwd);
	if (!repoRootResult.ok) {
		return { ok: false, commitHash, files: [], error: repoRootResult.error };
	}
	const repoRoot = repoRootResult.repoRoot;

	if (!isSafeGitRevisionArgument(commitHash)) {
		return { ok: false, commitHash, files: [], error: UNSAFE_GIT_REVISION_ARGUMENT_ERROR };
	}
	const [changedFileMetadata, diffResult] = await Promise.all([
		getCommitChangedFileMetadataFromRepository(repoRoot, commitHash),
		runGit(
			repoRoot,
			[
				"show",
				"--format=",
				"--find-renames",
				"--patch",
				"--diff-algorithm=histogram",
				"--end-of-options",
				commitHash,
			],
			{ trimStdout: false },
		),
	]);

	if (!changedFileMetadata.ok) {
		return { ok: false, commitHash, files: [], error: changedFileMetadata.error };
	}
	if (!diffResult.ok) {
		return { ok: false, commitHash, files: [], error: diffResult.error ?? "Failed to read commit diff." };
	}

	const filesByKey = new Map<string, RuntimeGitCommitDiffResponse["files"][number]>();
	for (const file of changedFileMetadata.files) {
		filesByKey.set(getCommitDiffEntryKey(file.path, file.previousPath), {
			...file,
			patch: "",
		});
	}

	const patchEntries = parseCommitPatchEntries(diffResult.stdout);
	for (const entry of patchEntries) {
		const key = getCommitDiffEntryKey(entry.path, entry.previousPath);
		const existing = filesByKey.get(key);
		if (existing) {
			existing.patch = entry.patch;
			continue;
		}
		filesByKey.set(key, {
			path: entry.path,
			previousPath: entry.previousPath,
			status: entry.previousPath ? "renamed" : "modified",
			additions: 0,
			deletions: 0,
			patch: entry.patch,
		});
	}

	const files: RuntimeGitCommitDiffResponse["files"] = [];
	for (const file of filesByKey.values()) {
		files.push(file);
	}

	files.sort((a, b) => a.path.localeCompare(b.path));

	return { ok: true, commitHash, files };
}
