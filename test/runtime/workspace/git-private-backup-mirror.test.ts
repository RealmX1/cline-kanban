import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerBackupCommand } from "../../../src/commands/backup";
import {
	buildIsolatedGitBackupRefspecs,
	createGitHubCliJsonOutputEnvironment,
	GitBackupPublicExposureRefusedError,
	inspectGitBackupRemoteVisibility,
	isLocalFilesystemGitRemoteUrl,
	parseGitHubRepositorySlugFromRemoteUrl,
	runPrivateGitBackupMirror,
} from "../../../src/workspace/git-private-backup-mirror";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

describe("git-private-backup-mirror 私有仓可见性硬门禁与命名空间隔离", () => {
	it("调 gh 读 JSON 时强制关闭宿主环境里的颜色输出，避免可见性被误判为未知", () => {
		const environment = createGitHubCliJsonOutputEnvironment({
			PATH: "/usr/bin",
			CLICOLOR_FORCE: "1",
			FORCE_COLOR: "3",
			GH_FORCE_TTY: "1",
		});
		expect(environment).toEqual({ PATH: "/usr/bin", CLICOLOR_FORCE: "0", NO_COLOR: "1" });
	});

	it("正确解析 GitHub SSH 与 HTTPS 远端仓库 slug", () => {
		expect(parseGitHubRepositorySlugFromRemoteUrl("git@github.com:org/private-backup.git")).toBe(
			"org/private-backup",
		);
		expect(parseGitHubRepositorySlugFromRemoteUrl("https://github.com/org/public-repo")).toBe("org/public-repo");
		expect(parseGitHubRepositorySlugFromRemoteUrl("ssh://git@github.com/org/repo.git")).toBe("org/repo");
		expect(parseGitHubRepositorySlugFromRemoteUrl("https://gitlab.example.com/org/repo.git")).toBeNull();
	});

	it("硬拒绝向 public 或可见性未确认的仓库推送备份分支，除非带明确公开暴露授权", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "source-repo",
			initialBranchName: "main",
		});
		await writeFile(join(repo.repositoryPath, "wip.txt"), "secret wip\n");
		repo.commitAllRepositoryFilesAtDate({ message: "wip", authorAndCommitterIsoDate: "2026-12-08T00:00:00Z" });
		const publicRemoteUrl = "https://github.com/example/public-repo.git";

		await expect(
			runPrivateGitBackupMirror({
				repoPath: repo.repositoryPath,
				remote: publicRemoteUrl,
				backupNamespace: "ws-b-backup",
				includeLocalHeads: true,
				dryRun: true,
				probe: {
					inspectGitHubRepositoryVisibility: async () => ({
						visibility: "public",
						reason: "测试桩：仓库为公开可见",
					}),
				},
			}),
		).rejects.toThrow(GitBackupPublicExposureRefusedError);

		// 可见性 unknown 也默认 fail-closed 拒绝
		await expect(
			runPrivateGitBackupMirror({
				repoPath: repo.repositoryPath,
				remote: publicRemoteUrl,
				backupNamespace: "ws-b-backup",
				includeLocalHeads: true,
				dryRun: true,
				probe: {
					inspectGitHubRepositoryVisibility: async () => ({
						visibility: "unknown",
						reason: "测试桩：gh 未登录",
					}),
				},
			}),
		).rejects.toThrow(GitBackupPublicExposureRefusedError);

		// 显式提供公开暴露用户授权原话与来源引用时，允许 dry-run 通过
		const authorized = await runPrivateGitBackupMirror({
			repoPath: repo.repositoryPath,
			remote: publicRemoteUrl,
			backupNamespace: "ws-b-backup",
			includeLocalHeads: true,
			dryRun: true,
			allowPublicExposureAuthorization: {
				userQuote: "确认允许推送到公开仓库",
				sourceReference: "unit-test",
			},
			probe: {
				inspectGitHubRepositoryVisibility: async () => ({
					visibility: "public",
					reason: "测试桩：仓库为公开可见",
				}),
			},
		});
		expect(authorized.dryRun).toBe(true);
		expect(authorized.inspection.visibility).toBe("public");
	});

	it("推送到本地裸仓库备份时严格隔离 refs/mirrors/origin/* 与 refs/backups/<ns>/* 命名空间", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const upstreamBare = fixture.createBareRepository({ repositoryDirectoryName: "upstream.git" });
		const backupBare = fixture.createBareRepository({ repositoryDirectoryName: "private-backup.git" });
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "work-repo", initialBranchName: "main" });
		await writeFile(join(repo.repositoryPath, "hello.txt"), "hello\n");
		repo.commitAllRepositoryFilesAtDate({ message: "init", authorAndCommitterIsoDate: "2026-12-08T00:00:00Z" });
		repo.runGit(["remote", "add", "origin", upstreamBare.repositoryPath]);
		repo.runGit(["push", "origin", "main"]);
		repo.runGit(["fetch", "origin"]);
		const headSha = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		repo.runGit(["update-ref", "refs/kanban/checkpoints/task1/turn/1", headSha]);
		repo.runGit(["remote", "add", "backup", backupBare.repositoryPath]);

		const result = await runPrivateGitBackupMirror({
			repoPath: repo.repositoryPath,
			remote: "backup",
			backupNamespace: "ws-b/run-1",
			includeOriginMirror: true,
			includeLocalHeads: true,
			includeKanbanRefs: true,
		});
		expect(result.pushed).toBe(true);
		expect(result.inspection.visibility).toBe("local_filesystem");

		const backupRefs = backupBare
			.runGit(["for-each-ref", "--format=%(refname)"])
			.stdout.trim()
			.split("\n")
			.filter(Boolean)
			.sort();
		expect(backupRefs).toEqual([
			"refs/backups/ws-b/run-1/heads/main",
			"refs/backups/ws-b/run-1/kanban/checkpoints/task1/turn/1",
			"refs/mirrors/origin/main",
		]);
		// 绝不污染目标仓库的 refs/heads/*
		expect(backupRefs.some((ref) => ref.startsWith("refs/heads/"))).toBe(false);
	});

	it("拒绝非法备份命名空间、路径穿越与违反 git-check-ref-format 的段（F13）", () => {
		for (const badNamespace of ["../escape", "foo.lock", "a/.hidden", "a.", "a/b.lock/c"]) {
			expect(() =>
				buildIsolatedGitBackupRefspecs({
					backupNamespace: badNamespace,
					includeLocalHeads: true,
				}),
			).toThrow(/命名空间/);
		}
	});

	it("硬门禁按所有实际 pushurl 与 pushInsteadOf 核验可见性，禁止 fetch 私有 + pushurl 公开绕过（F1）", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repo = fixture.createNonBareRepository({
			repositoryDirectoryName: "pushurl-guard-repo",
			initialBranchName: "main",
		});
		const localBare = fixture.createBareRepository({ repositoryDirectoryName: "local-fetch.git" });
		await writeFile(join(repo.repositoryPath, "wip.txt"), "wip\n");
		repo.commitAllRepositoryFilesAtDate({ message: "wip", authorAndCommitterIsoDate: "2026-12-08T00:00:00Z" });

		// 1) fetch 为本地路径，但 pushurl 指向公开仓 → 必须拦截
		repo.runGit(["remote", "add", "sneaky", localBare.repositoryPath]);
		repo.runGit(["config", "--add", "remote.sneaky.pushurl", "https://github.com/example/private-ok.git"]);
		repo.runGit(["config", "--add", "remote.sneaky.pushurl", "https://github.com/example/public-leak.git"]);
		const visibilityProbe = {
			inspectGitHubRepositoryVisibility: async (slug: string) =>
				slug.includes("public")
					? { visibility: "public" as const, reason: "公开仓库" }
					: { visibility: "private" as const, reason: "私有仓库" },
		};
		await expect(
			runPrivateGitBackupMirror({
				repoPath: repo.repositoryPath,
				remote: "sneaky",
				backupNamespace: "ws-b",
				includeLocalHeads: true,
				dryRun: true,
				probe: visibilityProbe,
			}),
		).rejects.toThrow(GitBackupPublicExposureRefusedError);

		// 2) url.<base>.pushInsteadOf 将私有/本地 URL 改写到公开组织 → 必须拦截（含命名远端与原始 URL）
		repo.runGit(["remote", "add", "rewritten", localBare.repositoryPath]);
		repo.runGit(["config", "url.https://github.com/public-org/repo.git.pushInsteadOf", localBare.repositoryPath]);
		repo.runGit(["config", "url.https://github.com/public-org/.pushInsteadOf", "https://github.com/private-org/"]);
		const rewrittenInspection = await inspectGitBackupRemoteVisibility({
			repoPath: repo.repositoryPath,
			remote: "rewritten",
			probe: visibilityProbe,
		});
		expect(rewrittenInspection.visibility).toBe("public");
		expect(rewrittenInspection.githubRepositorySlug).toBe("public-org/repo");

		const rawRewrittenInspection = await inspectGitBackupRemoteVisibility({
			repoPath: repo.repositoryPath,
			remote: "https://github.com/private-org/direct.git",
			probe: visibilityProbe,
		});
		expect(rawRewrittenInspection.visibility).toBe("public");
		expect(rawRewrittenInspection.githubRepositorySlug).toBe("public-org/direct");

		// 3) 裸名称即使与当前仓库工作目录下已有文件/目录同名，也不能被误判为 local_filesystem
		await mkdir(join(repo.repositoryPath, "typo-remote"), { recursive: true });
		expect(isLocalFilesystemGitRemoteUrl("typo-remote", repo.repositoryPath)).toBe(false);
		expect(isLocalFilesystemGitRemoteUrl("./typo-remote", repo.repositoryPath)).toBe(true);
		const typoInspection = await inspectGitBackupRemoteVisibility({
			repoPath: repo.repositoryPath,
			remote: "typo-remote",
		});
		expect(typoInspection.visibility).toBe("unknown");
	});

	it("kanban backup git-mirror 支持 --no-include-local-heads 与 --no-include-kanban-refs 关闭默认开关（F13）", () => {
		const program = new Command();
		registerBackupCommand(program);
		const backupCmd = program.commands.find((cmd) => cmd.name() === "backup");
		const gitMirrorCmd = backupCmd?.commands.find((cmd) => cmd.name() === "git-mirror");
		expect(gitMirrorCmd).toBeDefined();
		const optionLongs = gitMirrorCmd?.options.map((opt) => opt.long) ?? [];
		expect(optionLongs).toContain("--no-include-local-heads");
		expect(optionLongs).toContain("--no-include-kanban-refs");
	});
});
