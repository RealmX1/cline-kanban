import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME } from "../../src/core/quota-blind-environment-scrubbing";
import { createIsolatedGitTestWorkspaceFixture } from "./isolated-git-test-workspace-fixture";

interface GitRepositoryMutationCanarySnapshot {
	config: Buffer;
	head: Buffer;
	index: Buffer;
	statusPorcelainVersion2: string;
}

function captureGitRepositoryMutationCanarySnapshot(
	repository: ReturnType<ReturnType<typeof createIsolatedGitTestWorkspaceFixture>["createNonBareRepository"]>,
): GitRepositoryMutationCanarySnapshot {
	return {
		config: readFileSync(join(repository.repositoryPath, ".git", "config")),
		head: readFileSync(join(repository.repositoryPath, ".git", "HEAD")),
		index: readFileSync(join(repository.repositoryPath, ".git", "index")),
		statusPorcelainVersion2: repository.runGit(["status", "--porcelain=v2", "-z"]).stdout,
	};
}

describe("isolated Git test workspace fixture", () => {
	it("只读 Git 子进程排除独立 PTY 时仍保持 HOME、Git、tmux 和目录隔离", () => {
		vi.stubEnv("GIT_DIR", "/unowned/repository");
		vi.stubEnv("TMUX", "/unowned/tmux-socket,1,0");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const environment = fixture.createIsolatedChildProcessEnvironment(
			{},
			{ independentPtyHostLaunchIsExcluded: true },
		);
		expect(environment.HOME).toBe(fixture.isolatedHomeDirectoryPath);
		expect(environment.GIT_DIR).toBeUndefined();
		expect(environment.TMUX).toBeUndefined();
		expect(environment.GIT_CONFIG_NOSYSTEM).toBe("1");
		expect(environment.GIT_ALLOW_PROTOCOL).toBe("file");
		expect(environment.TMPDIR).toBe(join(fixture.fixtureRootDirectoryPath, "isolated-temporary-directory"));
		expect(() =>
			fixture.createIsolatedChildProcessEnvironment(
				{ GIT_DIR: "/unowned/repository" },
				{ independentPtyHostLaunchIsExcluded: true },
			),
		).toThrow("isolation-owned");
	});
	it("Git Trace2 仅写入隔离 fixture 的专用目录，不能覆盖 Git 安全环境或逃逸输出路径", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const environment = fixture.createIsolatedChildProcessEnvironment(
			{},
			{ gitTrace2EventOutputFileName: "native-installation-events.jsonl" },
		);
		expect(environment.GIT_TRACE2_EVENT).toBe(
			join(fixture.fixtureRootDirectoryPath, "native-git-trace2-events", "native-installation-events.jsonl"),
		);
		expect(environment.GIT_ALLOW_PROTOCOL).toBe("file");
		expect(() =>
			fixture.createIsolatedChildProcessEnvironment({}, { gitTrace2EventOutputFileName: "../escaped.jsonl" }),
		).toThrow();
		expect(() =>
			fixture.createIsolatedChildProcessEnvironment({ GIT_TRACE2_EVENT: "/unowned/trace.jsonl" }),
		).toThrow();
	});
	it("ignores inherited Git repository redirection and leaves the sacrificial canary repository unchanged", () => {
		const sacrificialCanaryFixture = createIsolatedGitTestWorkspaceFixture();
		const sacrificialCanaryRepository = sacrificialCanaryFixture.createNonBareRepository({
			repositoryDirectoryName: "sacrificial-canary-repository",
			initialBranchName: "main",
		});
		writeFileSync(join(sacrificialCanaryRepository.repositoryPath, "canary.txt"), "canary\n");
		sacrificialCanaryRepository.runGit(["add", "canary.txt"]);
		sacrificialCanaryRepository.runGit(["commit", "-m", "canary baseline"]);
		const before = captureGitRepositoryMutationCanarySnapshot(sacrificialCanaryRepository);

		const sacrificialCanaryGitDirectoryPath = join(sacrificialCanaryRepository.repositoryPath, ".git");
		vi.stubEnv("GIT_DIR", sacrificialCanaryGitDirectoryPath);
		vi.stubEnv("GIT_WORK_TREE", sacrificialCanaryRepository.repositoryPath);
		vi.stubEnv("GIT_COMMON_DIR", sacrificialCanaryGitDirectoryPath);
		vi.stubEnv("GIT_INDEX_FILE", join(sacrificialCanaryGitDirectoryPath, "index"));
		vi.stubEnv("GIT_OBJECT_DIRECTORY", join(sacrificialCanaryGitDirectoryPath, "objects"));
		vi.stubEnv("GIT_ALTERNATE_OBJECT_DIRECTORIES", join(sacrificialCanaryGitDirectoryPath, "objects"));
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});

		const subjectFixture = createIsolatedGitTestWorkspaceFixture();
		const subjectRepository = subjectFixture.createNonBareRepository({
			repositoryDirectoryName: "subject-repository",
			initialBranchName: "main",
		});
		writeFileSync(join(subjectRepository.repositoryPath, "subject.txt"), "subject\n");
		subjectRepository.runGit(["add", "subject.txt"]);
		subjectRepository.runGit(["commit", "-m", "subject commit"]);

		expect(subjectRepository.runGit(["rev-parse", "--is-inside-work-tree"]).stdout.trim()).toBe("true");
		expect(captureGitRepositoryMutationCanarySnapshot(sacrificialCanaryRepository)).toEqual(before);
	});

	it("ignores inherited global Git configuration, hooks, signing, and credential helpers", () => {
		const maliciousConfigurationFixture = createIsolatedGitTestWorkspaceFixture();
		const maliciousHooksDirectoryPath = join(
			maliciousConfigurationFixture.fixtureRootDirectoryPath,
			"malicious-global-hooks",
		);
		mkdirSync(maliciousHooksDirectoryPath);
		const maliciousHookExecutionSentinelPath = join(
			maliciousConfigurationFixture.fixtureRootDirectoryPath,
			"malicious-hook-executed",
		);
		writeFileSync(
			join(maliciousHooksDirectoryPath, "pre-commit"),
			`#!/bin/sh\nprintf executed > ${JSON.stringify(maliciousHookExecutionSentinelPath)}\n`,
			{ mode: 0o755 },
		);
		const maliciousGlobalGitConfigurationPath = join(
			maliciousConfigurationFixture.fixtureRootDirectoryPath,
			"malicious-global-git-config",
		);
		writeFileSync(
			maliciousGlobalGitConfigurationPath,
			[
				"[core]",
				`\thooksPath = ${maliciousHooksDirectoryPath}`,
				"[commit]",
				"\tgpgSign = true",
				"[credential]",
				`\thelper = !printf credential-helper-executed > ${maliciousHookExecutionSentinelPath}`,
				"",
			].join("\n"),
		);
		vi.stubEnv("HOME", maliciousConfigurationFixture.isolatedHomeDirectoryPath);
		vi.stubEnv("USERPROFILE", maliciousConfigurationFixture.isolatedHomeDirectoryPath);
		vi.stubEnv("GIT_CONFIG_GLOBAL", maliciousGlobalGitConfigurationPath);
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});

		const subjectFixture = createIsolatedGitTestWorkspaceFixture();
		const subjectRepository = subjectFixture.createNonBareRepository({
			repositoryDirectoryName: "global-configuration-isolation-subject",
		});
		writeFileSync(join(subjectRepository.repositoryPath, "subject.txt"), "subject\n");
		subjectRepository.runGit(["add", "subject.txt"]);
		subjectRepository.runGit(["commit", "-m", "commit must not use inherited global configuration"]);

		expect(existsSync(maliciousHookExecutionSentinelPath)).toBe(false);
		expect(
			subjectRepository.runGit(["config", "--global", "--get", "commit.gpgSign"], {
				expectedExitCodes: [0, 1],
			}).stdout,
		).toBe("");
	});

	it("supports non-bare, bare, linked-worktree, Unicode-path, and expected-failure scenarios", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({
			repositoryDirectoryName: "Unicode-仓库-🧪",
			initialBranchName: "main",
		});
		writeFileSync(join(repository.repositoryPath, "初始文件.txt"), "content\n");
		repository.runGit(["add", "初始文件.txt"]);
		repository.runGit(["commit", "-m", "initial Unicode commit"]);
		const linkedWorktree = repository.createLinkedWorktree({
			worktreeDirectoryName: "Unicode-工作树-🧪",
			branchName: "test/linked-worktree",
		});
		const bareRepository = fixture.createBareRepository({ repositoryDirectoryName: "bare-remote.git" });

		expect(existsSync(linkedWorktree.worktreePath)).toBe(true);
		expect(bareRepository.runGit(["rev-parse", "--is-bare-repository"]).stdout.trim()).toBe("true");
		expect(repository.runGit(["rev-parse", "refs/heads/does-not-exist"], { expectedExitCodes: [128] }).exitCode).toBe(
			128,
		);
		repository.runGit(["remote", "add", "origin", bareRepository.repositoryPath]);
		expect(repository.runGit(["remote", "get-url", "origin"]).stdout.trim()).toBe(bareRepository.repositoryPath);
	});

	it("拒绝指向 fixture root 外或网络位置的 remote", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "remote-containment-repository" });

		expect(() => repository.runGit(["remote", "add", "outside", process.cwd()])).toThrow(
			/escaped isolated Git fixture root/,
		);
		expect(() => repository.runGit(["remote", "add", "network", "https://example.invalid/repo.git"])).toThrow(
			/must be fixture-local/,
		);
		expect(() => repository.runGit(["push", process.cwd(), "main"])).toThrow(
			/may only target a configured fixture-local remote name/,
		);
		expect(repository.runGit(["remote"]).stdout).toBe("");
	});

	it("每次重读全部本地路径配置，保留多值、空白及换行边界", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "configuration-paths" });
		const localRemote = join(fixture.fixtureRootDirectoryPath, "本地 remote\n第二行 ");
		mkdirSync(localRemote);
		repository.runGit(["config", "Core.HooksPath", ""]);
		repository.runGit(["config", "Remote.MixedCase.URL", localRemote]);
		const config = join(repository.repositoryPath, ".git", "config");
		const original = readFileSync(config, "utf8");
		try {
			for (const extra of [
				"[Core]\n HooksPath = /\n HooksPath = .",
				"[Core]\n WorkTree = /\n WorkTree = ..",
				'[Remote "MixedCase"]\n URL = /',
			]) {
				writeFileSync(config, `${original}\n${extra}\n`);
				expect(() => repository.runGit(["remote"])).toThrow(/escaped isolated Git fixture root/);
			}
			writeFileSync(config, `${original}\n[core]\n hooksPath\n`);
			expect(() => repository.runGit(["remote"])).toThrow(/configuration has no value/);
		} finally {
			writeFileSync(config, original);
		}
	});

	it("拒绝通过 Git shell alias 绕过 fixture 的命令边界", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "alias-containment-repository" });
		const escapedCommandSentinelPath = join(fixture.fixtureRootDirectoryPath, "escaped-command-sentinel");

		expect(() =>
			repository.runGit([
				"config",
				"alias.write-escaped-command-sentinel",
				`!touch ${JSON.stringify(escapedCommandSentinelPath)}`,
			]),
		).toThrow(/Git aliases are not permitted/);
		expect(existsSync(escapedCommandSentinelPath)).toBe(false);
	});

	it("rejects working directories, linked-worktree targets, and symlinks that escape the fixture root", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "contained-repository" });
		const escapingSymlinkPath = join(fixture.fixtureRootDirectoryPath, "escaping-working-directory-symlink");
		symlinkSync(process.cwd(), escapingSymlinkPath, "dir");

		expect(() => repository.runGit(["status"], { workingDirectoryPath: process.cwd() })).toThrow(
			/escaped isolated Git fixture root/,
		);
		expect(() => repository.runGit(["status"], { workingDirectoryPath: escapingSymlinkPath })).toThrow(
			/escaped isolated Git fixture root/,
		);
		expect(() =>
			repository.createLinkedWorktree({
				worktreeDirectoryName: "../escaped-linked-worktree",
				branchName: "test/escaped-linked-worktree",
			}),
		).toThrow(/one non-empty directory name/);
	});

	it("provides a sanitized child-process environment without allowing isolation-directory overrides", () => {
		vi.stubEnv("GIT_DIR", "/developer-repository-that-must-not-be-inherited/.git");
		vi.stubEnv("TMUX", "/unowned/production.sock,1,0");
		vi.stubEnv("TMUX_PANE", "%1");
		vi.stubEnv("TMUX_TMPDIR", "/unowned/tmux-directory");
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const fixture = createIsolatedGitTestWorkspaceFixture();

		const childProcessEnvironment = fixture.createIsolatedChildProcessEnvironment({
			KANBAN_RUNTIME_PORT: "43210",
		});

		expect(childProcessEnvironment.GIT_DIR).toBeUndefined();
		expect(childProcessEnvironment.TMUX).toBeUndefined();
		expect(childProcessEnvironment.TMUX_PANE).toBeUndefined();
		expect(childProcessEnvironment.TMUX_TMPDIR).toBe(childProcessEnvironment.TMPDIR);
		expect(childProcessEnvironment.HOME).toBe(fixture.isolatedHomeDirectoryPath);
		expect(childProcessEnvironment.USERPROFILE).toBe(fixture.isolatedHomeDirectoryPath);
		expect(childProcessEnvironment.KANBAN_RUNTIME_PORT).toBe("43210");
		expect(() => fixture.createIsolatedChildProcessEnvironment({ HOME: "/unsafe-home-override" })).toThrow(
			/isolation-owned environment variable HOME/,
		);
		expect(() => fixture.createIsolatedChildProcessEnvironment({ GIT_WORK_TREE: "/unsafe-worktree" })).toThrow(
			/isolation-owned environment variable GIT_WORK_TREE/,
		);
		for (const name of ["TMUX", "TMUX_PANE"]) {
			expect(() => fixture.createIsolatedChildProcessEnvironment({ [name]: "unowned" })).toThrow(
				`isolation-owned environment variable ${name}`,
			);
		}
	});

	it("initializes repositories only at explicitly owned fixture paths", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const ownedRepositoryPath = join(fixture.ownedIntegrationProjectsDirectoryPath, "owned-integration-project");
		mkdirSync(ownedRepositoryPath);
		const repository = fixture.createNonBareRepositoryAtOwnedPath({
			repositoryPath: ownedRepositoryPath,
			initialBranchName: "main",
		});
		writeFileSync(join(repository.repositoryPath, "owned.txt"), "owned\n");
		repository.runGit(["add", "owned.txt"]);
		repository.runGit(["commit", "-m", "owned commit"]);

		expect(repository.runGit(["show", "-s", "--format=%s", "HEAD"]).stdout.trim()).toBe("owned commit");
		expect(() => fixture.createNonBareRepositoryAtOwnedPath({ repositoryPath: process.cwd() })).toThrow(
			/escaped isolated Git fixture root/,
		);
	});

	it("cleanup root identity 被篡改时停止删除并保留现场", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const originalFixtureRootDirectoryPath = fixture.fixtureRootDirectoryPath;
		const movedOriginalFixtureRootDirectoryPath = `${originalFixtureRootDirectoryPath}-moved-original`;
		renameSync(originalFixtureRootDirectoryPath, movedOriginalFixtureRootDirectoryPath);
		mkdirSync(originalFixtureRootDirectoryPath);

		expect(() => fixture.cleanup()).toThrow(/fixture root identity changed/);
		expect(existsSync(movedOriginalFixtureRootDirectoryPath)).toBe(true);

		rmSync(originalFixtureRootDirectoryPath, { recursive: true });
		renameSync(movedOriginalFixtureRootDirectoryPath, originalFixtureRootDirectoryPath);
		fixture.cleanup();
	});

	it("隔离测试子环境默认关闭订阅配额自动后台轮询，批量清理 KANBAN_* 不会误开，仅显式选项可开启", () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const defaultEnv = fixture.createIsolatedChildProcessEnvironment(
			{},
			{ independentPtyHostLaunchIsExcluded: true },
		);
		expect(defaultEnv[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME]).toBe("1");

		const sweptKanbanEnv = fixture.createIsolatedChildProcessEnvironment(
			{ [KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME]: undefined },
			{ independentPtyHostLaunchIsExcluded: true },
		);
		expect(sweptKanbanEnv[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME]).toBe("1");
		const packaged = fixture.createIsolatedChildProcessEnvironment({}, { stripInheritedAgentEnvironment: true });
		expect(packaged[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME]).toBe("1");
		expect(packaged.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED).toBe("1");
		expect(packaged.HOME).toBe(fixture.isolatedHomeDirectoryPath);
		expect(packaged.KANBAN_TRAIN_PACKAGED_ROOT).toBeUndefined();

		const optedInEnv = fixture.createIsolatedChildProcessEnvironment(
			{},
			{
				independentPtyHostLaunchIsExcluded: true,
				allowAutomaticSubscriptionQuotaBackgroundPolling: true,
			},
		);
		expect(optedInEnv[KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS_ENV_NAME]).toBeUndefined();
	});
});
