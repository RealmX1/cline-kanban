import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
	isPathEqualOrInsideDirectory,
	resolveKanbanWorkspaceTrustDecision,
} from "../../../src/terminal/kanban-workspace-trust-policy";

const originalHome = process.env.HOME;
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function setupIsolatedHome(): string {
	const home = createTempDir("kanban-trust-policy-home-");
	process.env.HOME = home;
	return home;
}

afterEach(() => {
	if (originalHome === undefined) {
		delete process.env.HOME;
	} else {
		process.env.HOME = originalHome;
	}
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("isPathEqualOrInsideDirectory", () => {
	it("matches identical directory and nested subdirectories with strict directory boundaries", () => {
		expect(isPathEqualOrInsideDirectory("/repo", "/repo")).toBe(true);
		expect(isPathEqualOrInsideDirectory("/repo/", "/repo")).toBe(true);
		expect(isPathEqualOrInsideDirectory("/repo/packages/web-ui", "/repo")).toBe(true);
		expect(isPathEqualOrInsideDirectory("/repo-other", "/repo")).toBe(false);
		expect(isPathEqualOrInsideDirectory("/repo-other/subdir", "/repo")).toBe(false);
		expect(isPathEqualOrInsideDirectory("/repo/../repo-other", "/repo")).toBe(false);
		expect(isPathEqualOrInsideDirectory("", "/repo")).toBe(false);
		expect(isPathEqualOrInsideDirectory("/repo", "")).toBe(false);
	});
});

describe("resolveKanbanWorkspaceTrustDecision", () => {
	it("trusts kanban task worktrees under default policy", async () => {
		const home = setupIsolatedHome();
		const worktreeCwd = join(home, ".cline", "worktrees", "task-123", "my-repo");
		mkdirSync(worktreeCwd, { recursive: true });

		const decision = await resolveKanbanWorkspaceTrustDecision({
			cwd: worktreeCwd,
			registeredProjectPaths: [],
		});
		expect(decision).toEqual({
			trusted: true,
			reason: "kanban_task_worktree",
			physicalCwd: realpathSync(worktreeCwd),
		});
	});

	it("trusts registered project root and subdirectories, while rejecting sibling prefix and external directories", async () => {
		const home = setupIsolatedHome();
		const registeredRepo = join(home, "projects", "repo");
		const registeredSubdir = join(registeredRepo, "packages", "app");
		const siblingPrefixRepo = join(home, "projects", "repo-other");
		const externalDir = join(home, "outside", "stranger");
		mkdirSync(registeredSubdir, { recursive: true });
		mkdirSync(siblingPrefixRepo, { recursive: true });
		mkdirSync(externalDir, { recursive: true });

		const rootDecision = await resolveKanbanWorkspaceTrustDecision({
			cwd: registeredRepo,
			registeredProjectPaths: [registeredRepo],
		});
		expect(rootDecision).toEqual({
			trusted: true,
			reason: "registered_project_directory",
			physicalCwd: realpathSync(registeredRepo),
		});

		const subdirDecision = await resolveKanbanWorkspaceTrustDecision({
			cwd: registeredSubdir,
			registeredProjectPaths: [registeredRepo],
		});
		expect(subdirDecision).toEqual({
			trusted: true,
			reason: "registered_project_directory",
			physicalCwd: realpathSync(registeredSubdir),
		});

		const siblingDecision = await resolveKanbanWorkspaceTrustDecision({
			cwd: siblingPrefixRepo,
			registeredProjectPaths: [registeredRepo],
		});
		expect(siblingDecision).toEqual({
			trusted: false,
			reason: "unregistered_directory",
			physicalCwd: realpathSync(siblingPrefixRepo),
		});

		const externalDecision = await resolveKanbanWorkspaceTrustDecision({
			cwd: externalDir,
			registeredProjectPaths: [registeredRepo],
		});
		expect(externalDecision).toEqual({
			trusted: false,
			reason: "unregistered_directory",
			physicalCwd: realpathSync(externalDir),
		});
	});

	it("resolves symlinked cwd and symlinked project roots via realpath without false positives", async () => {
		const home = setupIsolatedHome();
		const realRepo = join(home, "real-repos", "kanban");
		const realSubdir = join(realRepo, "src");
		const linkToRepo = join(home, "links", "kanban-link");
		mkdirSync(realSubdir, { recursive: true });
		mkdirSync(join(home, "links"), { recursive: true });
		symlinkSync(realRepo, linkToRepo, "dir");

		const symlinkCwdDecision = await resolveKanbanWorkspaceTrustDecision({
			cwd: join(linkToRepo, "src"),
			registeredProjectPaths: [realRepo],
		});
		expect(symlinkCwdDecision).toEqual({
			trusted: true,
			reason: "registered_project_directory",
			physicalCwd: realpathSync(realSubdir),
		});

		const symlinkRootDecision = await resolveKanbanWorkspaceTrustDecision({
			cwd: realSubdir,
			registeredProjectPaths: [linkToRepo],
		});
		expect(symlinkRootDecision).toEqual({
			trusted: true,
			reason: "registered_project_directory",
			physicalCwd: realpathSync(realSubdir),
		});
	});

	it("blocks symlink escapes from registered projects or worktrees and blocks .. traversal out of worktrees", async () => {
		const home = setupIsolatedHome();
		const registeredRepo = join(home, "repos", "registered");
		const worktreeRepo = join(home, ".cline", "worktrees", "task-escape", "repo");
		const outsideDir = join(home, "outside-secret");
		mkdirSync(registeredRepo, { recursive: true });
		mkdirSync(worktreeRepo, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		const repoEscapeLink = join(registeredRepo, "alias-outside");
		const worktreeEscapeLink = join(worktreeRepo, "alias-outside");
		symlinkSync(outsideDir, repoEscapeLink, "dir");
		symlinkSync(outsideDir, worktreeEscapeLink, "dir");

		// 项目内指向外部目录的符号链接（及其尚不存在的子路径）不得借逻辑前缀越界获信
		const repoEscapeDecision = await resolveKanbanWorkspaceTrustDecision({
			cwd: repoEscapeLink,
			registeredProjectPaths: [registeredRepo],
		});
		expect(repoEscapeDecision.trusted).toBe(false);
		expect(repoEscapeDecision.reason).toBe("unregistered_directory");

		const nonExistentChildUnderEscape = await resolveKanbanWorkspaceTrustDecision({
			cwd: join(repoEscapeLink, "future-subdir"),
			registeredProjectPaths: [registeredRepo],
		});
		expect(nonExistentChildUnderEscape.trusted).toBe(false);

		// worktree 内指向外部的符号链接与经 .. 跳出 worktrees 根目录的路径均不得获信
		const worktreeEscapeDecision = await resolveKanbanWorkspaceTrustDecision({
			cwd: worktreeEscapeLink,
			registeredProjectPaths: [registeredRepo],
		});
		expect(worktreeEscapeDecision.trusted).toBe(false);

		const worktreeDotDotEscape = await resolveKanbanWorkspaceTrustDecision({
			cwd: join(worktreeRepo, "..", "..", "..", "..", "outside-secret"),
			registeredProjectPaths: [registeredRepo],
		});
		expect(worktreeDotDotEscape.trusted).toBe(false);

		// symlink/.. 必须按操作系统物理语义先解引用符号链接再取父目录，绝不按词法折叠成已注册项目路径
		const outsideNestedChild = join(outsideDir, "nested-child");
		mkdirSync(outsideNestedChild, { recursive: true });
		const repoLinkToOutsideChild = join(registeredRepo, "link-to-outside-child");
		symlinkSync(outsideNestedChild, repoLinkToOutsideChild, "dir");
		const symlinkParentEscape = await resolveKanbanWorkspaceTrustDecision({
			cwd: `${repoLinkToOutsideChild}/..`,
			registeredProjectPaths: [registeredRepo],
		});
		expect(symlinkParentEscape.trusted).toBe(false);
		expect(symlinkParentEscape.physicalCwd).toBe(realpathSync(outsideDir));
	});

	it("preserves POSIX backslashes as filename characters and preserves trailing spaces in directory names", async () => {
		const home = setupIsolatedHome();
		const registeredRepo = join(home, "projects", "repo");
		mkdirSync(registeredRepo, { recursive: true });

		if (process.platform !== "win32") {
			const backslashSibling = join(home, "projects", "repo\\archive");
			mkdirSync(backslashSibling, { recursive: true });
			expect(isPathEqualOrInsideDirectory(backslashSibling, registeredRepo)).toBe(false);
			const backslashDecision = await resolveKanbanWorkspaceTrustDecision({
				cwd: backslashSibling,
				registeredProjectPaths: [registeredRepo],
			});
			expect(backslashDecision.trusted).toBe(false);
			expect(backslashDecision.reason).toBe("unregistered_directory");
		}

		// 注册根目录末尾带合法空格时，不匹配去掉空格的同名兄弟目录
		const trailingSpaceRoot = join(home, "projects", "spaced ");
		const trimmedSibling = join(home, "projects", "spaced");
		const trailingSpaceSubdir = join(registeredRepo, "apps ");
		mkdirSync(trailingSpaceRoot, { recursive: true });
		mkdirSync(trimmedSibling, { recursive: true });
		mkdirSync(trailingSpaceSubdir, { recursive: true });

		expect(
			(
				await resolveKanbanWorkspaceTrustDecision({
					cwd: trimmedSibling,
					registeredProjectPaths: [trailingSpaceRoot],
				})
			).trusted,
		).toBe(false);

		const subdirDecision = await resolveKanbanWorkspaceTrustDecision({
			cwd: trailingSpaceSubdir,
			registeredProjectPaths: [registeredRepo],
		});
		expect(subdirDecision.trusted).toBe(true);
		expect(subdirDecision.physicalCwd).toBe(realpathSync(trailingSpaceSubdir));
	});

	it("degrades gracefully to input.projectPath and worktree when registry listing fails", async () => {
		const home = setupIsolatedHome();
		const activeProject = join(home, "active-project");
		const activeSubdir = join(activeProject, "sub");
		const unrelatedDir = join(home, "unrelated-dir");
		mkdirSync(activeSubdir, { recursive: true });
		mkdirSync(unrelatedDir, { recursive: true });

		const failingList = async (): Promise<readonly string[]> => {
			throw new Error("index.json unavailable");
		};

		const trustedViaProjectPath = await resolveKanbanWorkspaceTrustDecision({
			cwd: activeSubdir,
			projectPath: activeProject,
			listRegisteredProjectPaths: failingList,
		});
		expect(trustedViaProjectPath.trusted).toBe(true);
		expect(trustedViaProjectPath.reason).toBe("registered_project_directory");

		const untrustedFallback = await resolveKanbanWorkspaceTrustDecision({
			cwd: unrelatedDir,
			projectPath: activeProject,
			listRegisteredProjectPaths: failingList,
		});
		expect(untrustedFallback.trusted).toBe(false);
		expect(untrustedFallback.reason).toBe("unregistered_directory");
	});

	it("trusts all directories under allow_all policy", async () => {
		const home = setupIsolatedHome();
		const externalDir = join(home, "completely-external");
		mkdirSync(externalDir, { recursive: true });

		const decision = await resolveKanbanWorkspaceTrustDecision({
			cwd: externalDir,
			policy: "allow_all",
			registeredProjectPaths: [],
		});
		expect(decision).toEqual({
			trusted: true,
			reason: "policy_allow_all",
			physicalCwd: realpathSync(externalDir),
		});
	});
});
