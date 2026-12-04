import type { Dirent } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

// 认领时在本机找「来源那个仓库」的本机副本（docs/peer-kanban-instance-task-claim.md「目标项目」）。
// 用户约定 macOS 上的项目都放在 ~/Documents/GitHub：先在那里（以及已登记项目最常见的父目录里）找，
// 仓库本身位于搜索根下第 1–3 层（根/<仓库>、根/<分组>/<仓库>、根/<分组>/<子分组>/<仓库>）。
// 只读目录与 `.git/config`，不起 git 进程、不登记任何东西；找到之后是否登记由调用方按显式登记的授权规则决定。

export const PEER_TASK_CLAIM_LOCAL_REPOSITORY_DISCOVERY_MAXIMUM_REPOSITORY_DEPTH = 3;
const DEFAULT_MAXIMUM_VISITED_DIRECTORIES = 3_000;
// 逐条目都要 lstat 一次 `<条目>/.git`：一个子目录极多的普通目录（照片库、下载目录）会产生大量 lstat，所以条目也计数。
const DEFAULT_MAXIMUM_EXAMINED_ENTRIES = 30_000;
const DEFAULT_TIME_BUDGET_MS = 2_000;
const SKIPPED_DIRECTORY_NAMES = new Set(["node_modules"]);

export interface PeerTaskClaimLocalRepositoryDiscoveryRoots {
	searchRootDirectoryPaths: string[];
	// 克隆建议的默认父目录：macOS 为 ~/Documents/GitHub（不存在也照样建议，克隆时会建），否则为已登记项目最常见的父目录。
	defaultCloneParentDirectoryPath: string | null;
}

export interface DiscoveredLocalGitRepository {
	repositoryPath: string;
	remoteUrlByName: Map<string, string>;
}

export interface PeerTaskClaimLocalRepositoryScanResult {
	repositories: DiscoveredLocalGitRepository[];
	truncated: boolean;
}

// 已登记项目最常见的直接父目录（与 web-ui `deriveMostCommonRegisteredProjectParentDirectoryPath` 同一口径：并列时取先出现的）。
export function deriveMostCommonParentDirectoryPathOfRegisteredProjects(
	registeredProjectPaths: readonly string[],
): string | null {
	const countByParent = new Map<string, number>();
	for (const projectPath of registeredProjectPaths) {
		const parent = dirname(projectPath);
		if (!parent || parent === projectPath) continue;
		countByParent.set(parent, (countByParent.get(parent) ?? 0) + 1);
	}
	let best: string | null = null;
	let bestCount = 0;
	for (const [parent, count] of countByParent) {
		if (count <= bestCount) continue;
		best = parent;
		bestCount = count;
	}
	return best;
}

// 条目是目录，或是指向目录的软链（跟随软链确认）：`~/Documents`、`~/Documents/GitHub` 常被软链到外置盘或别的目录。
async function isDirectoryOrSymlinkToDirectory(parentDirectoryPath: string, entry: Dirent): Promise<boolean> {
	if (entry.isDirectory()) return true;
	if (!entry.isSymbolicLink()) return false;
	return (await stat(join(parentDirectoryPath, entry.name)).catch(() => null))?.isDirectory() ?? false;
}

// 父目录里按名字（不分大小写）找子目录（允许是软链到目录），返回磁盘上实际的写法：用户可能建的是 Github 而不是 GitHub。
async function findChildDirectoryIgnoringCase(parentDirectoryPath: string, name: string): Promise<string | null> {
	let entries: Dirent[];
	try {
		entries = await readdir(parentDirectoryPath, { withFileTypes: true });
	} catch {
		return null;
	}
	const wanted = name.toLowerCase();
	const ordered = [
		...entries.filter((entry) => entry.name === name),
		...entries.filter((entry) => entry.name !== name && entry.name.toLowerCase() === wanted),
	];
	for (const entry of ordered)
		if (await isDirectoryOrSymlinkToDirectory(parentDirectoryPath, entry))
			return join(parentDirectoryPath, entry.name);
	return null;
}

// HOME 本身或它的祖先（含 "/"）：在这里扫描会进 Desktop、Downloads、Library 这类目录（macOS 上可能弹出文件访问授权），
// 而且几乎必然耗满时限。已登记项目直接放在 HOME 下时，最常见的父目录就是 HOME，这种情况不把它当搜索根。
function isHomeDirectoryOrItsAncestor(directoryPath: string, homeDirectoryPath: string): boolean {
	const fromDirectoryToHome = relative(resolve(directoryPath), resolve(homeDirectoryPath));
	if (fromDirectoryToHome === "") return true;
	return (
		fromDirectoryToHome !== ".." && !fromDirectoryToHome.startsWith(`..${sep}`) && !isAbsolute(fromDirectoryToHome)
	);
}

export async function resolvePeerTaskClaimLocalRepositoryDiscoveryRoots(input: {
	platform: NodeJS.Platform;
	homeDirectoryPath: string;
	registeredProjectPaths: readonly string[];
}): Promise<PeerTaskClaimLocalRepositoryDiscoveryRoots> {
	const roots: string[] = [];
	let defaultCloneParentDirectoryPath: string | null = null;
	if (input.platform === "darwin") {
		const documents = await findChildDirectoryIgnoringCase(input.homeDirectoryPath, "Documents");
		const github = documents ? await findChildDirectoryIgnoringCase(documents, "GitHub") : null;
		if (github) roots.push(github);
		defaultCloneParentDirectoryPath =
			github ?? join(documents ?? join(input.homeDirectoryPath, "Documents"), "GitHub");
	}
	const mostCommonParent = deriveMostCommonParentDirectoryPathOfRegisteredProjects(input.registeredProjectPaths);
	if (mostCommonParent) roots.push(mostCommonParent);
	defaultCloneParentDirectoryPath ??= mostCommonParent;
	// 同一目录的不同写法（软链、大小写）只搜一次。HOME 及其祖先不搜（见 isHomeDirectoryOrItsAncestor），
	// 按真实路径判断：软链到 HOME 的目录同样不搜。
	const canonicalHome = await realpath(input.homeDirectoryPath).catch(() => resolve(input.homeDirectoryPath));
	const searchRootDirectoryPaths: string[] = [];
	const seen = new Set<string>();
	for (const root of roots) {
		const canonical = await realpath(root).catch(() => null);
		if (!canonical || seen.has(canonical)) continue;
		if (
			isHomeDirectoryOrItsAncestor(root, input.homeDirectoryPath) ||
			isHomeDirectoryOrItsAncestor(canonical, canonicalHome)
		)
			continue;
		seen.add(canonical);
		searchRootDirectoryPaths.push(root);
	}
	return { searchRootDirectoryPaths, defaultCloneParentDirectoryPath };
}

// `.git/config` 里的 `[remote "<name>"] url = …`：只为匹配仓库，不追 include／insteadOf。
export function parseRemoteUrlsFromGitConfigText(text: string): Map<string, string> {
	const urls = new Map<string, string>();
	let currentRemote: string | null = null;
	for (const rawLine of text.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#") || line.startsWith(";")) continue;
		const section = /^\[\s*([^\s\]"]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]$/u.exec(line);
		if (section) {
			currentRemote = section[1]?.toLowerCase() === "remote" && section[2] !== undefined ? section[2] : null;
			continue;
		}
		if (currentRemote === null) continue;
		const entry = /^url\s*=\s*(.*)$/iu.exec(line);
		const value = entry?.[1]?.trim().replace(/^"(.*)"$/u, "$1");
		if (value && !urls.has(currentRemote)) urls.set(currentRemote, value);
	}
	return urls;
}

/**
 * 在搜索根下找 git 仓库：仓库目录位于根下第 1–3 层；跳过隐藏目录与 node_modules；含 `.git` 目录的就当仓库、不再往下走；
 * `.git` 是文件的（linked worktree、submodule）跳过。搜索根本身可以是软链（readdir 跟随），往下不跟软链。
 * 目录访问数、检查过的条目数与时间都有上限，超了就停、标 truncated（不报错）。
 */
export async function scanLocalGitRepositoriesUnderDiscoveryRoots(input: {
	searchRootDirectoryPaths: readonly string[];
	maximumVisitedDirectories?: number;
	maximumExaminedEntries?: number;
	timeBudgetMs?: number;
	now?: () => number;
}): Promise<PeerTaskClaimLocalRepositoryScanResult> {
	const maximumVisitedDirectories = input.maximumVisitedDirectories ?? DEFAULT_MAXIMUM_VISITED_DIRECTORIES;
	const maximumExaminedEntries = input.maximumExaminedEntries ?? DEFAULT_MAXIMUM_EXAMINED_ENTRIES;
	const now = input.now ?? Date.now;
	const deadline = now() + (input.timeBudgetMs ?? DEFAULT_TIME_BUDGET_MS);
	const repositories: DiscoveredLocalGitRepository[] = [];
	const seenRepositoryPaths = new Set<string>();
	let visited = 0;
	let examined = 0;
	let truncated = false;
	for (const root of input.searchRootDirectoryPaths) {
		const queue: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
		while (queue.length) {
			if (visited >= maximumVisitedDirectories || now() > deadline) {
				truncated = true;
				break;
			}
			const next = queue.shift();
			if (!next) break;
			visited += 1;
			let entries: Dirent[];
			try {
				entries = await readdir(next.path, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of entries) {
				// Dirent 的 isDirectory 对软链为 false：不顺着软链走（可能成环，也可能指到搜索根之外）。
				if (!entry.isDirectory() || entry.name.startsWith(".") || SKIPPED_DIRECTORY_NAMES.has(entry.name)) continue;
				// 每个子目录都要 lstat 一次：条目数与时限在循环内也检查，一个子目录极多的目录不会拖过上限。
				if (examined >= maximumExaminedEntries || now() > deadline) {
					truncated = true;
					break;
				}
				examined += 1;
				const childPath = join(next.path, entry.name);
				const childDepth = next.depth + 1;
				const gitEntry = await lstat(join(childPath, ".git")).catch(() => null);
				if (gitEntry?.isDirectory()) {
					const canonical = await realpath(childPath).catch(() => childPath);
					if (!seenRepositoryPaths.has(canonical)) {
						seenRepositoryPaths.add(canonical);
						const configText = await readFile(join(childPath, ".git", "config"), "utf8").catch(() => "");
						repositories.push({
							repositoryPath: canonical,
							remoteUrlByName: parseRemoteUrlsFromGitConfigText(configText),
						});
					}
					continue;
				}
				if (gitEntry) continue;
				if (childDepth < PEER_TASK_CLAIM_LOCAL_REPOSITORY_DISCOVERY_MAXIMUM_REPOSITORY_DEPTH)
					queue.push({ path: childPath, depth: childDepth });
			}
			if (truncated) break;
		}
		if (truncated) break;
	}
	return { repositories, truncated };
}

export interface PeerTaskClaimLocalRepositoryMatch {
	repositoryPath: string;
	matchedBy: "origin_url" | "directory_name";
	// 按 origin_url 匹配到时，是哪个 remote 对上的（origin 优先于其他 remote）。
	matchedRemoteName: string | null;
}

export function matchDiscoveredRepositoriesAgainstSourceRepository(input: {
	repositories: readonly DiscoveredLocalGitRepository[];
	normalizedSourceOriginUrl: string | null;
	sourceRepositoryDirectoryName: string;
	normalizeRemoteUrl: (url: string) => string;
}): PeerTaskClaimLocalRepositoryMatch[] {
	const matches: PeerTaskClaimLocalRepositoryMatch[] = [];
	for (const repository of input.repositories) {
		let matchedRemoteName: string | null = null;
		if (input.normalizedSourceOriginUrl) {
			const remotes = [...repository.remoteUrlByName.entries()].sort(([left], [right]) =>
				left === "origin" ? -1 : right === "origin" ? 1 : 0,
			);
			matchedRemoteName =
				remotes.find(([, url]) => input.normalizeRemoteUrl(url) === input.normalizedSourceOriginUrl)?.[0] ?? null;
		}
		if (matchedRemoteName !== null)
			matches.push({ repositoryPath: repository.repositoryPath, matchedBy: "origin_url", matchedRemoteName });
		else if (basename(repository.repositoryPath) === input.sourceRepositoryDirectoryName)
			matches.push({
				repositoryPath: repository.repositoryPath,
				matchedBy: "directory_name",
				matchedRemoteName: null,
			});
	}
	// origin 对上的排前面，其中 origin 这个 remote 对上的又排在其他 remote 之前。
	const rank = (match: PeerTaskClaimLocalRepositoryMatch) =>
		match.matchedBy === "origin_url" ? (match.matchedRemoteName === "origin" ? 0 : 1) : 2;
	return matches.sort((left, right) => rank(left) - rank(right));
}

// 自动预选：只在「按 origin 这个 remote 对上的恰好一个」，或没有那种、而按任一 remote 对上的恰好一个时。
export function selectUniqueOriginMatchedRepository(
	matches: readonly PeerTaskClaimLocalRepositoryMatch[],
): PeerTaskClaimLocalRepositoryMatch | null {
	const byOriginRemote = matches.filter(
		(match) => match.matchedBy === "origin_url" && match.matchedRemoteName === "origin",
	);
	if (byOriginRemote.length === 1) return byOriginRemote[0] ?? null;
	if (byOriginRemote.length > 1) return null;
	const byAnyRemote = matches.filter((match) => match.matchedBy === "origin_url");
	return byAnyRemote.length === 1 ? (byAnyRemote[0] ?? null) : null;
}
