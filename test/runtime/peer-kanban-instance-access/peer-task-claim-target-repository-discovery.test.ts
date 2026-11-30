import { mkdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	matchDiscoveredRepositoriesAgainstSourceRepository,
	parseRemoteUrlsFromGitConfigText,
	resolvePeerTaskClaimLocalRepositoryDiscoveryRoots,
	scanLocalGitRepositoriesUnderDiscoveryRoots,
	selectUniqueOriginMatchedRepository,
} from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-target-repository-discovery";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

// 认领时在本机找来源仓库副本：只读目录与 `.git/config`（不起 git 进程），所以这里用普通目录模拟仓库布局，
// 目录放在 git 夹具自有的项目目录里（不碰真实 HOME）。

async function fakeRepository(path: string, config = ""): Promise<string> {
	await mkdir(join(path, ".git"), { recursive: true });
	await writeFile(join(path, ".git", "config"), config);
	return realpath(path);
}

describe("认领目标仓库发现", () => {
	it("解析 .git/config 里各 remote 的 url（忽略注释、其他小节）", () => {
		const urls = parseRemoteUrlsFromGitConfigText(
			[
				"[core]",
				"\turl = 不是 remote 的",
				'[remote "origin"]',
				"\turl = git@github.com:acme/widget.git",
				"\tfetch = +refs/heads/*:refs/remotes/origin/*",
				"; 注释",
				'[remote "upstream"]',
				'\turl = "https://github.com/upstream/widget"',
			].join("\n"),
		);
		expect([...urls]).toEqual([
			["origin", "git@github.com:acme/widget.git"],
			["upstream", "https://github.com/upstream/widget"],
		]);
	});

	it("macOS 的搜索根是磁盘上实际写法的 ~/Documents/GitHub，再加已登记项目最常见的父目录；其他平台只有后者", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const home = join(fixture.ownedIntegrationProjectsDirectoryPath, "home");
		await mkdir(join(home, "Documents", "Github"), { recursive: true });
		await mkdir(join(home, "work", "a"), { recursive: true });
		const registered = [join(home, "work", "a"), join(home, "work", "b"), join(home, "elsewhere", "c")];
		const darwin = await resolvePeerTaskClaimLocalRepositoryDiscoveryRoots({
			platform: "darwin",
			homeDirectoryPath: home,
			registeredProjectPaths: registered,
		});
		expect(darwin.searchRootDirectoryPaths).toEqual([join(home, "Documents", "Github"), join(home, "work")]);
		expect(darwin.defaultCloneParentDirectoryPath).toBe(join(home, "Documents", "Github"));
		const linux = await resolvePeerTaskClaimLocalRepositoryDiscoveryRoots({
			platform: "linux",
			homeDirectoryPath: home,
			registeredProjectPaths: registered,
		});
		expect(linux.searchRootDirectoryPaths).toEqual([join(home, "work")]);
		expect(linux.defaultCloneParentDirectoryPath).toBe(join(home, "work"));
	});

	it("~/Documents 与 GitHub 是软链到目录时照样作搜索根与默认克隆父目录；软链到文件的不算", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const base = fixture.ownedIntegrationProjectsDirectoryPath;
		const home = join(base, "home-with-links");
		await mkdir(home, { recursive: true });
		await mkdir(join(base, "external-disk", "docs"), { recursive: true });
		await mkdir(join(base, "external-disk", "code"), { recursive: true });
		await symlink(join(base, "external-disk", "docs"), join(home, "Documents"));
		await symlink(join(base, "external-disk", "code"), join(base, "external-disk", "docs", "GitHub"));
		const repository = await fakeRepository(join(base, "external-disk", "code", "widget"));
		const roots = await resolvePeerTaskClaimLocalRepositoryDiscoveryRoots({
			platform: "darwin",
			homeDirectoryPath: home,
			registeredProjectPaths: [],
		});
		expect(roots.searchRootDirectoryPaths).toEqual([join(home, "Documents", "GitHub")]);
		expect(roots.defaultCloneParentDirectoryPath).toBe(join(home, "Documents", "GitHub"));
		const scan = await scanLocalGitRepositoriesUnderDiscoveryRoots({
			searchRootDirectoryPaths: roots.searchRootDirectoryPaths,
		});
		expect(scan.repositories.map((entry) => entry.repositoryPath)).toEqual([repository]);

		const fileHome = join(base, "home-with-file-link");
		await mkdir(join(fileHome, "Documents"), { recursive: true });
		await writeFile(join(base, "not-a-directory"), "");
		await symlink(join(base, "not-a-directory"), join(fileHome, "Documents", "GitHub"));
		const fileRoots = await resolvePeerTaskClaimLocalRepositoryDiscoveryRoots({
			platform: "darwin",
			homeDirectoryPath: fileHome,
			registeredProjectPaths: [],
		});
		expect(fileRoots.searchRootDirectoryPaths).toEqual([]);
	});

	it("已登记项目最常见的父目录是 HOME（或它的祖先）时不作搜索根，避免在 HOME 下扫描", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const home = join(fixture.ownedIntegrationProjectsDirectoryPath, "home-projects-directly-under");
		await mkdir(join(home, "a"), { recursive: true });
		await mkdir(join(home, "b"), { recursive: true });
		const linux = await resolvePeerTaskClaimLocalRepositoryDiscoveryRoots({
			platform: "linux",
			homeDirectoryPath: home,
			registeredProjectPaths: [join(home, "a"), join(home, "b")],
		});
		expect(linux.searchRootDirectoryPaths).toEqual([]);
		// 克隆建议仍可放在 HOME 下（项目本来就放在那里），只是不在 HOME 里扫描。
		expect(linux.defaultCloneParentDirectoryPath).toBe(home);
		const ancestor = await resolvePeerTaskClaimLocalRepositoryDiscoveryRoots({
			platform: "linux",
			homeDirectoryPath: home,
			registeredProjectPaths: ["/a", "/b"],
		});
		expect(ancestor.searchRootDirectoryPaths).toEqual([]);
		// 软链到 HOME 的目录按真实路径判断，同样不搜。
		await symlink(home, join(fixture.ownedIntegrationProjectsDirectoryPath, "link-to-home"));
		const linked = await resolvePeerTaskClaimLocalRepositoryDiscoveryRoots({
			platform: "linux",
			homeDirectoryPath: home,
			registeredProjectPaths: [
				join(fixture.ownedIntegrationProjectsDirectoryPath, "link-to-home", "a"),
				join(fixture.ownedIntegrationProjectsDirectoryPath, "link-to-home", "b"),
			],
		});
		expect(linked.searchRootDirectoryPaths).toEqual([]);
	});

	it("检查过的条目数也有上限：一个子目录极多的目录不会拖过上限", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const root = join(fixture.ownedIntegrationProjectsDirectoryPath, "wide-root");
		for (const name of ["a", "b", "c", "d"]) await mkdir(join(root, name), { recursive: true });
		const limited = await scanLocalGitRepositoriesUnderDiscoveryRoots({
			searchRootDirectoryPaths: [root],
			maximumExaminedEntries: 2,
		});
		expect(limited.truncated).toBe(true);
		const unlimited = await scanLocalGitRepositoriesUnderDiscoveryRoots({ searchRootDirectoryPaths: [root] });
		expect(unlimited.truncated).toBe(false);
		// 时限在条目循环内也检查：第一次读目录之后时钟就超了，不再继续检查条目。
		let tick = 0;
		const timed = await scanLocalGitRepositoriesUnderDiscoveryRoots({
			searchRootDirectoryPaths: [root],
			timeBudgetMs: 1,
			now: () => {
				tick += 1;
				return tick <= 2 ? 0 : 10;
			},
		});
		expect(timed.truncated).toBe(true);
		expect(timed.repositories).toEqual([]);
	});

	it("仓库在根下第 1–3 层才找；不进隐藏目录、node_modules、软链与仓库内部，`.git` 是文件的跳过；超出上限标 truncated", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const root = join(fixture.ownedIntegrationProjectsDirectoryPath, "root");
		const depth1 = await fakeRepository(join(root, "one"));
		const depth3 = await fakeRepository(join(root, "g", "h", "three"));
		await fakeRepository(join(root, "g", "h", "i", "four"));
		await fakeRepository(join(root, ".hidden", "x"));
		await fakeRepository(join(root, "node_modules", "y"));
		await fakeRepository(join(root, "one", "nested"));
		await mkdir(join(root, "worktree"), { recursive: true });
		await writeFile(join(root, "worktree", ".git"), "gitdir: /somewhere\n");
		await symlink(join(root, "g"), join(root, "link-to-g"));
		const scan = await scanLocalGitRepositoriesUnderDiscoveryRoots({ searchRootDirectoryPaths: [root] });
		expect(scan.repositories.map((repository) => repository.repositoryPath).sort()).toEqual([depth1, depth3].sort());
		expect(scan.truncated).toBe(false);
		const limited = await scanLocalGitRepositoriesUnderDiscoveryRoots({
			searchRootDirectoryPaths: [root],
			maximumVisitedDirectories: 1,
		});
		expect(limited.truncated).toBe(true);
	});

	it("origin 这个 remote 对上的优先预选；两个都对上就不预选；只有目录名对上的从不预选", () => {
		const normalize = (url: string) => url.replace(/\.git$/u, "").toLowerCase();
		const repository = (repositoryPath: string, remotes: Record<string, string>) => ({
			repositoryPath,
			remoteUrlByName: new Map(Object.entries(remotes)),
		});
		const matches = matchDiscoveredRepositoriesAgainstSourceRepository({
			repositories: [
				repository("/r/fork/widget", { origin: "u://me/widget", upstream: "u://acme/widget" }),
				repository("/r/acme/widget", { origin: "u://acme/widget.git" }),
				repository("/r/other/widget", { origin: "u://someone/widget" }),
			],
			normalizedSourceOriginUrl: "u://acme/widget",
			sourceRepositoryDirectoryName: "widget",
			normalizeRemoteUrl: normalize,
		});
		expect(matches.map((match) => [match.repositoryPath, match.matchedBy, match.matchedRemoteName])).toEqual([
			["/r/acme/widget", "origin_url", "origin"],
			["/r/fork/widget", "origin_url", "upstream"],
			["/r/other/widget", "directory_name", null],
		]);
		expect(selectUniqueOriginMatchedRepository(matches)?.repositoryPath).toBe("/r/acme/widget");
		expect(
			selectUniqueOriginMatchedRepository([...matches, { ...matches[0], repositoryPath: "/r/b" } as never]),
		).toBe(null);
		expect(selectUniqueOriginMatchedRepository(matches.filter((match) => match.matchedBy === "directory_name"))).toBe(
			null,
		);
	});
});
