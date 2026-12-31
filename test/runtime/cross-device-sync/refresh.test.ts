import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	describeIndependentBackupRouteOccupancy,
	resolveBaseRefLockDirectoryPath,
	tryAcquireBaseRefLock,
} from "../../../src/cross-device-sync/base-ref-lock";
import { readCrossDeviceSyncConfig } from "../../../src/cross-device-sync/config";
import { createNonInteractiveGitEnv } from "../../../src/cross-device-sync/git-refs";
import {
	enablePublicFirst,
	fetchPublicMain,
	publicDestination,
	publicMainRef,
} from "../../../src/cross-device-sync/public-first";
import { refreshLocalBaseFromPublicRemote } from "../../../src/cross-device-sync/refresh";
import * as gitUtils from "../../../src/workspace/git-utils";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const COMMIT_DATE = "2026-12-16T00:00:00Z";

interface TwoDeviceSetup {
	fixture: IsolatedGitTestWorkspaceFixture;
	publicRemote: IsolatedGitTestRepository;
	deviceA: IsolatedGitTestRepository;
	deviceB: IsolatedGitTestRepository;
}

function commitFile(repo: IsolatedGitTestRepository, relativePath: string, contents: string, message: string): string {
	writeFileSync(join(repo.repositoryPath, relativePath), contents);
	return repo.commitAllRepositoryFilesAtDate({ message, authorAndCommitterIsoDate: COMMIT_DATE });
}

/** 两台「设备」共用一个主线 bare 远端，初始时两边 main 相同。 */
function createTwoDeviceSetup(): TwoDeviceSetup {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const publicRemote = fixture.createBareRepository({ repositoryDirectoryName: "public.git" });
	const deviceA = fixture.createNonBareRepository({ repositoryDirectoryName: "device-a", initialBranchName: "main" });
	commitFile(deviceA, "README.md", "hello\n", "init");
	deviceA.runGit(["remote", "add", "origin", publicRemote.repositoryPath]);
	deviceA.runGit(["push", "origin", "main"]);
	const deviceB = fixture.createNonBareRepository({ repositoryDirectoryName: "device-b", initialBranchName: "main" });
	deviceB.runGit(["remote", "add", "origin", publicRemote.repositoryPath]);
	deviceB.runGit(["fetch", "origin"]);
	deviceB.runGit(["reset", "--hard", "origin/main"]);
	return { fixture, publicRemote, deviceA, deviceB };
}

function readHead(repo: IsolatedGitTestRepository, ref = "refs/heads/main"): string {
	return repo.runGit(["rev-parse", ref]).stdout.trim();
}

describe("cross-device-sync 主线远端 ff-only 拉取", () => {
	it("Remote-first 缺目录或非 Git 目录不会误报未知协议，错误配置拒绝启用", async () => {
		const { fixture, deviceB } = createTwoDeviceSetup();
		expect(await publicMainRef(join(fixture.fixtureRootDirectoryPath, "missing"))).toBeNull();
		expect(await publicMainRef(fixture.fixtureRootDirectoryPath)).toBeNull();
		deviceB.runGit(["config", "kanban.crossDeviceSync.publishBaseOnLanding", "invalid"]);
		await expect(publicDestination(deviceB.repositoryPath)).rejects.toThrow(/旧技能/);
	});

	it("Remote-first 慢 fetch 复用并发推进的后继；交回后复用观察，不二次联网", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const path = deviceB.repositoryPath;
		await enablePublicFirst(path, (await publicDestination(path)).fingerprint);
		const ref = await publicMainRef(path);
		if (!ref) throw new Error("未启用远端基线");
		const initial = await fetchPublicMain(path, ref);
		if (!initial) throw new Error("未读到初始基线");
		const newer = commitFile(deviceA, "advanced", "content", "advance");
		const original = gitUtils.runGit;
		let fetches = 0;
		const spy = vi.spyOn(gitUtils, "runGit").mockImplementation(async (cwd, args, options) => {
			const result = await original(cwd, args, options);
			if (args.includes("fetch") && ++fetches === 1) {
				deviceA.runGit(["push", "origin", "main"]);
				expect(await fetchPublicMain(path, ref)).toBe(newer);
			}
			return result;
		});
		try {
			expect(await fetchPublicMain(path, ref)).toBe(newer);
			expect(
				await refreshLocalBaseFromPublicRemote({ repoPath: path, ownerLabel: "test", observedPublicTip: initial }),
			).toMatchObject({ status: "fast_forwarded", remoteTip: newer });
			expect(fetches).toBe(2);
			expect(readHead(deviceB)).toBe(newer);
		} finally {
			spy.mockRestore();
		}
	}, 30000);

	it("本地落后且工作树干净时快进，并报告改动的依赖清单", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		commitFile(deviceA, "package.json", '{"name":"x"}\n', "add package.json");
		deviceA.runGit(["push", "origin", "main"]);
		const remoteTip = readHead(deviceA);

		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });

		expect(result.status).toBe("fast_forwarded");
		expect(result.baseRef).toBe("main");
		expect(result.localTipAfter).toBe(remoteTip);
		expect(readHead(deviceB)).toBe(remoteTip);
		expect(result.changedDependencyManifestPaths).toEqual(["package.json"]);
		// 工作树文件随快进更新，锁已释放。
		expect(deviceB.runGit(["status", "--porcelain"]).stdout.trim()).toBe("");
		const lockAttempt = await tryAcquireBaseRefLock({
			repoPath: deviceB.repositoryPath,
			baseRef: "main",
			ownerLabel: "probe",
		});
		expect(lockAttempt.acquired).toBe(true);
		if (lockAttempt.acquired) await lockAttempt.lock.release();
	});

	it("本地领先或与远端分叉时不改动本地 base", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const localOnly = commitFile(deviceB, "b.txt", "b\n", "local only");

		const ahead = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(ahead.status).toBe("local_ahead");
		expect(readHead(deviceB)).toBe(localOnly);

		commitFile(deviceA, "a.txt", "a\n", "remote only");
		deviceA.runGit(["push", "origin", "main"]);
		const diverged = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(diverged.status).toBe("diverged");
		expect(readHead(deviceB)).toBe(localOnly);
	});

	it.each(["unstaged", "staged", "partial", "rename"])("快进保留未重叠的 %s 改动和原暂存边界", async (mode) => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		commitFile(deviceA, "a.txt", "a\n", "remote change");
		deviceA.runGit(["push", "origin", "main"]);
		deviceB.runGit(["config", "merge.autoStash", "true"]);
		writeFileSync(join(deviceB.repositoryPath, "README.md"), "local edit\n");
		if (mode !== "unstaged") deviceB.runGit(["add", "README.md"]);
		if (mode === "partial") writeFileSync(join(deviceB.repositoryPath, "README.md"), "newer local edit\n");
		if (mode === "rename") deviceB.runGit(["mv", "README.md", "other.txt"]);
		const snapshot = () => ({
			staged: deviceB.runGit(["diff", "--cached", "--binary"]).stdout,
			unstaged: deviceB.runGit(["diff", "--binary"]).stdout,
			contents: readFileSync(join(deviceB.repositoryPath, mode === "rename" ? "other.txt" : "README.md"), "utf8"),
			stashes: deviceB.runGit(["stash", "list"]).stdout,
		});
		const before = snapshot();
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status, result.detail ?? "").toBe("fast_forwarded");
		expect(snapshot()).toEqual(before);
		expect(readHead(deviceB)).toBe(readHead(deviceA));
	});

	it.each(["local edit\n", "upstream\n"])("保护与远端同路径的暂存改动 %j，即使内容相同", async (edit) => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		commitFile(deviceA, "README.md", "upstream\n", "remote change");
		deviceA.runGit(["push", "origin", "main"]);
		const before = readHead(deviceB);
		writeFileSync(join(deviceB.repositoryPath, "README.md"), edit);
		deviceB.runGit(["add", "README.md"]);
		const staged = deviceB.runGit(["diff", "--cached"]).stdout;

		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });

		expect(result.status).toBe("skipped_dirty");
		expect(result.detail).toContain("README.md");
		expect(deviceB.runGit(["diff", "--cached"]).stdout).toBe(staged);
		expect(readHead(deviceB)).toBe(before);
	});

	it("识别含换行的文件和父目录重叠", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const path = "space\n name";
		mkdirSync(join(deviceA.repositoryPath, path));
		commitFile(deviceA, `${path}/child`, "remote\n", "remote dir");
		deviceA.runGit(["push", "origin", "main"]);
		const before = readHead(deviceB);
		writeFileSync(join(deviceB.repositoryPath, path), "keep");
		deviceB.runGit(["add", "--", path]);
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status).toBe("skipped_dirty");
		expect(readFileSync(join(deviceB.repositoryPath, path), "utf8")).toBe("keep");
		expect(readHead(deviceB)).toBe(before);
	});

	it.each(["--skip-worktree", "--assume-unchanged"])("不覆盖 %s 隐藏的工作区改动", async (flag) => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		commitFile(deviceA, "README.md", "remote\n", "remote change");
		deviceA.runGit(["push", "origin", "main"]);
		const before = readHead(deviceB);
		deviceB.runGit(["update-index", flag, "README.md"]);
		writeFileSync(join(deviceB.repositoryPath, "README.md"), "hidden\n");
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status).toBe("skipped_dirty");
		expect(readFileSync(join(deviceB.repositoryPath, "README.md"), "utf8")).toBe("hidden\n");
		expect(readHead(deviceB)).toBe(before);
	});

	it.each(["delete", "rename"])("远端 %s 触及本地改动时保留工作树", async (action) => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const before = readHead(deviceB);
		deviceA.runGit(action === "rename" ? ["mv", "README.md", "moved.md"] : ["rm", "README.md"]);
		deviceA.commitAllRepositoryFilesAtDate({ message: action, authorAndCommitterIsoDate: COMMIT_DATE });
		deviceA.runGit(["push", "origin", "main"]);
		writeFileSync(join(deviceB.repositoryPath, "README.md"), "keep");
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status).toBe("skipped_dirty");
		expect(readHead(deviceB)).toBe(before);
		expect(readFileSync(join(deviceB.repositoryPath, "README.md"), "utf8")).toBe("keep");
	});

	it("工作树清单读取失败时不把已检出分支当成未检出分支", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const before = readHead(deviceB);
		commitFile(deviceA, "incoming", "new", "remote");
		deviceA.runGit(["push", "origin", "main"]);
		const original = gitUtils.runGit;
		const spy = vi.spyOn(gitUtils, "runGit").mockImplementation(async (cwd, args, options) => {
			const result = await original(cwd, args, options);
			return args[0] === "worktree" && args[1] === "list"
				? { ...result, ok: false, stdout: "", exitCode: 1 }
				: result;
		});
		try {
			const result = await refreshLocalBaseFromPublicRemote({
				repoPath: deviceB.repositoryPath,
				ownerLabel: "test",
			});
			expect(result.status).toBe("skipped_dirty");
			expect(readHead(deviceB)).toBe(before);
		} finally {
			spy.mockRestore();
		}
	});

	it("仍保留待对账的历史登记", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const before = readHead(deviceB);
		commitFile(deviceA, "incoming", "new", "remote");
		deviceA.runGit(["push", "origin", "main"]);
		const directory = join(deviceB.repositoryPath, ".git", "rvf-independent-backup-route", "normal-mutations");
		mkdirSync(directory, { recursive: true });
		const evidence = join(directory, "previous.json");
		const data = JSON.stringify({ operation_state: "settled", outcome: "unknown" });
		writeFileSync(evidence, data);
		expect(
			(await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" })).status,
		).toBe("skipped_backup_route");
		expect(readFileSync(evidence, "utf8")).toBe(data);
		expect(readHead(deviceB)).toBe(before);
	});

	it("无关工作树目录失联时仍检查管理记录，不阻塞正常快进", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const { worktreePath } = deviceB.createLinkedWorktree({ worktreeDirectoryName: "stale", branchName: "side" });
		rmSync(worktreePath, { recursive: true });
		writeFileSync(join(deviceB.repositoryPath, ".git", "worktrees", ".DS_Store"), "unrelated");
		commitFile(deviceA, "incoming", "new", "remote");
		deviceA.runGit(["push", "origin", "main"]);
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status, result.detail ?? "").toBe("fast_forwarded");
		expect(readHead(deviceB)).toBe(readHead(deviceA));
	});

	it("已跟踪文件可以与目录互换，忽略目录内的私有文件不会被覆盖", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const refresh = () => refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		const entry = "README.md";
		deviceA.runGit(["rm", entry]);
		mkdirSync(join(deviceA.repositoryPath, entry));
		commitFile(deviceA, `${entry}/child`, "remote", "to directory");
		deviceA.runGit(["push", "origin", "main"]);
		expect((await refresh()).status).toBe("fast_forwarded");
		deviceA.runGit(["rm", "-r", entry]);
		commitFile(deviceA, entry, "updated", "to file");
		deviceA.runGit(["push", "origin", "main"]);
		const secret = join(deviceB.repositoryPath, entry, "ignored");
		writeFileSync(join(deviceB.repositoryPath, ".git", "info", "exclude"), "ignored\n");
		writeFileSync(secret, "keep");
		expect((await refresh()).status).toBe("skipped_untracked_would_be_overwritten");
		expect(readFileSync(secret, "utf8")).toBe("keep");
		rmSync(secret);
		expect((await refresh()).status).toBe("fast_forwarded");
		expect(readFileSync(join(deviceB.repositoryPath, entry), "utf8")).toBe("updated");
	}, 30000);

	it("本地子路径有暂存改动时不能被远端同名文件覆盖", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		commitFile(deviceA, "config", "remote", "remote file");
		deviceA.runGit(["push", "origin", "main"]);
		mkdirSync(join(deviceB.repositoryPath, "config"));
		const child = join(deviceB.repositoryPath, "config", "keep");
		writeFileSync(child, "keep");
		deviceB.runGit(["add", "config/keep"]);
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status).toBe("skipped_dirty");
		expect(readFileSync(child, "utf8")).toBe("keep");
	});

	it("gitlink 改为普通文件时保护未初始化目录里的本地文件", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		deviceA.runGit(["update-index", "--add", "--cacheinfo", `160000,${readHead(deviceA)},vendor`]);
		deviceA.runGit(["commit", "-m", "gitlink"]);
		deviceA.runGit(["push", "origin", "main"]);
		deviceB.runGit(["fetch", "origin"]);
		deviceB.runGit(["merge", "--ff-only", "origin/main"]);
		const before = readHead(deviceB);
		const folder = join(deviceB.repositoryPath, "vendor");
		mkdirSync(folder, { recursive: true });
		const local = join(folder, "ignored");
		writeFileSync(join(deviceB.repositoryPath, ".git", "info", "exclude"), "ignored\n");
		writeFileSync(local, "keep");
		deviceA.runGit(["rm", "--cached", "vendor"]);
		commitFile(deviceA, "vendor", "upstream", "replace gitlink");
		deviceA.runGit(["push", "origin", "main"]);
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status).toBe("skipped_dirty");
		expect(result.detail).toContain("vendor");
		expect(readHead(deviceB)).toBe(before);
		expect(readFileSync(local, "utf8")).toBe("keep");
	});

	it("普通文件变为符号链接时仍能安全快进", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		deviceA.runGit(["rm", "README.md"]);
		symlinkSync("docs.md", join(deviceA.repositoryPath, "README.md"));
		commitFile(deviceA, "docs.md", "upstream", "make symlink");
		deviceA.runGit(["push", "origin", "main"]);
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status).toBe("fast_forwarded");
		expect(readFileSync(join(deviceB.repositoryPath, "README.md"), "utf8")).toBe("upstream");
	});

	it("全删除产生的空索引保留暂存内容", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const before = readHead(deviceB);
		commitFile(deviceA, "different", "file", "separate change");
		deviceA.runGit(["push", "origin", "main"]);
		deviceB.runGit(["rm", "README.md"]);
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status).toBe("skipped_dirty");
		expect(readHead(deviceB)).toBe(before);
		expect(deviceB.runGit(["ls-files"]).stdout).toBe("");
	});

	it("base ref 锁被他人持有时跳过，不等待也不偷锁", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		commitFile(deviceA, "a.txt", "a\n", "remote change");
		deviceA.runGit(["push", "origin", "main"]);
		const before = readHead(deviceB);
		const held = await tryAcquireBaseRefLock({
			repoPath: deviceB.repositoryPath,
			baseRef: "main",
			ownerLabel: "other",
		});
		expect(held.acquired).toBe(true);
		if (!held.acquired) return;
		try {
			const result = await refreshLocalBaseFromPublicRemote({
				repoPath: deviceB.repositoryPath,
				ownerLabel: "test",
			});
			expect(result.status).toBe("skipped_locked");
			expect(result.detail).toContain(held.lock.ownerToken);
			expect(readHead(deviceB)).toBe(before);
		} finally {
			await held.lock.release();
		}
	});

	it("锁目录与 skill 的 mkdir 协议同一路径", async () => {
		const { deviceB } = createTwoDeviceSetup();
		const lockDirectory = await resolveBaseRefLockDirectoryPath(deviceB.repositoryPath, "main");
		expect(lockDirectory).toBe(
			join(deviceB.repositoryPath, ".git", "base-branch-sync-base-ref-locks", "refs", "heads", "main.lock"),
		);
	});

	it("快进会覆盖本机被忽略的同名文件时跳过，文件原样保留", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		writeFileSync(join(deviceB.repositoryPath, ".git", "info", "exclude"), "local.env\n");
		writeFileSync(join(deviceB.repositoryPath, "local.env"), "SETTING=device-b\n");
		commitFile(deviceA, "local.env", "SETTING=example\n", "add shared env template");
		deviceA.runGit(["push", "origin", "main"]);
		const before = readHead(deviceB);

		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });

		expect(result.status).toBe("skipped_untracked_would_be_overwritten");
		expect(result.detail).toContain("local.env");
		expect(readHead(deviceB)).toBe(before);
		expect(readFileSync(join(deviceB.repositoryPath, "local.env"), "utf8")).toBe("SETTING=device-b\n");
	});

	it("快进新增路径的父路径是本机被忽略的同名文件时同样跳过", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		writeFileSync(join(deviceB.repositoryPath, ".git", "info", "exclude"), "config\n");
		writeFileSync(join(deviceB.repositoryPath, "config"), "device-b local config\n");
		mkdirSync(join(deviceA.repositoryPath, "config"));
		commitFile(deviceA, "config/local.json", "{}\n", "add config dir");
		deviceA.runGit(["push", "origin", "main"]);
		const before = readHead(deviceB);

		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });

		expect(result.status).toBe("skipped_untracked_would_be_overwritten");
		expect(readHead(deviceB)).toBe(before);
		expect(readFileSync(join(deviceB.repositoryPath, "config"), "utf8")).toBe("device-b local config\n");
	});

	it("base 正在 rebase（HEAD 已分离）时跳过，不用 update-ref 改写", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		const initial = readHead(deviceA);
		commitFile(deviceA, "README.md", "from main\n", "c");
		deviceA.runGit(["push", "origin", "main"]);
		deviceB.runGit(["fetch", "origin"]);
		deviceB.runGit(["reset", "--hard", "origin/main"]);
		commitFile(deviceA, "a.txt", "a\n", "r");
		deviceA.runGit(["push", "origin", "main"]);
		deviceB.runGit(["checkout", "-b", "other", initial]);
		commitFile(deviceB, "README.md", "from other\n", "y");
		deviceB.runGit(["checkout", "main"]);
		deviceB.runGit(["rebase", "other"], { expectedExitCodes: [1] });
		const before = readHead(deviceB);

		const result = await refreshLocalBaseFromPublicRemote({
			repoPath: deviceB.repositoryPath,
			baseRef: "main",
			ownerLabel: "test",
		});

		expect(result.status).toBe("skipped_git_operation_in_progress");
		expect(readHead(deviceB)).toBe(before);
		deviceB.runGit(["rebase", "--abort"]);
	});

	it("base 未被任何工作树检出时用 update-ref CAS 快进", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		deviceB.runGit(["checkout", "-b", "side"]);
		commitFile(deviceA, "a.txt", "a\n", "remote change");
		deviceA.runGit(["push", "origin", "main"]);
		const remoteTip = readHead(deviceA);

		const result = await refreshLocalBaseFromPublicRemote({
			repoPath: deviceB.repositoryPath,
			baseRef: "main",
			ownerLabel: "test",
		});

		expect(result.status).toBe("fast_forwarded");
		expect(readHead(deviceB)).toBe(remoteTip);
		expect(deviceB.runGit(["symbolic-ref", "--short", "HEAD"]).stdout.trim()).toBe("side");
	});

	it("没有远端、detached HEAD 与备用路线占用时分别跳过", async () => {
		const { fixture, deviceA, deviceB } = createTwoDeviceSetup();
		const lonely = fixture.createNonBareRepository({ repositoryDirectoryName: "lonely", initialBranchName: "main" });
		commitFile(lonely, "x.txt", "x\n", "init");
		expect(
			(await refreshLocalBaseFromPublicRemote({ repoPath: lonely.repositoryPath, ownerLabel: "test" })).status,
		).toBe("skipped_remote_missing");

		lonely.runGit(["checkout", "--detach"]);
		expect(
			(await refreshLocalBaseFromPublicRemote({ repoPath: lonely.repositoryPath, ownerLabel: "test" })).status,
		).toBe("skipped_not_on_branch");

		commitFile(deviceA, "a.txt", "a\n", "remote change");
		deviceA.runGit(["push", "origin", "main"]);
		const controlDirectory = join(deviceB.repositoryPath, ".git", "rvf-independent-backup-route");
		mkdirSync(controlDirectory, { recursive: true });
		writeFileSync(join(controlDirectory, "active-owner"), "{}\n");
		expect(await describeIndependentBackupRouteOccupancy(deviceB.repositoryPath)).toContain("已接管");
		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });
		expect(result.status).toBe("skipped_backup_route");
	});

	it("后台 git 环境固定英文 locale 并禁止终端凭据提示（控制流依赖英文 stderr）", () => {
		const env = createNonInteractiveGitEnv({ GIT_AUTHOR_NAME: "x" });
		expect(env).toMatchObject({ LC_ALL: "C", LANGUAGE: "C", GIT_TERMINAL_PROMPT: "0", GIT_AUTHOR_NAME: "x" });
	});

	it("配置读取：远端名不合法时按未设置处理，autoRefresh 可关闭", async () => {
		const { deviceB } = createTwoDeviceSetup();
		expect(await readCrossDeviceSyncConfig(deviceB.repositoryPath)).toEqual({
			publicRemote: "origin",
			coordinationRemote: null,
			autoRefresh: true,
			publishBaseOnLanding: false,
			autoDeploy: false,
			autoDeployAuthorizationQuote: null,
			deployReadyPlatforms: ["darwin-arm64-node22"],
			requiredValidationEnvironments: [],
			preferredValidationDevice: null,
			autoDeployIntervalMinutes: 1440,
		});
		deviceB.runGit(["config", "kanban.crossDeviceSync.coordinationRemote", "bad name!"]);
		deviceB.runGit(["config", "kanban.crossDeviceSync.autoRefresh", "false"]);
		deviceB.runGit(["config", "kanban.crossDeviceSync.publishBaseOnLanding", "yes"]);
		expect(await readCrossDeviceSyncConfig(deviceB.repositoryPath)).toEqual({
			publicRemote: "origin",
			coordinationRemote: null,
			autoRefresh: false,
			publishBaseOnLanding: true,
			autoDeploy: false,
			autoDeployAuthorizationQuote: null,
			deployReadyPlatforms: ["darwin-arm64-node22"],
			requiredValidationEnvironments: [],
			preferredValidationDevice: null,
			autoDeployIntervalMinutes: 1440,
		});
		deviceB.runGit(["config", "--replace-all", "kanban.crossDeviceSync.coordinationRemote", "private"]);
		expect((await readCrossDeviceSyncConfig(deviceB.repositoryPath)).coordinationRemote).toBe("private");
	});

	it("显式切到 Node 26 后清空配置，恢复 Node 22 的发布要求", async () => {
		const { deviceB } = createTwoDeviceSetup();
		const key = "kanban.crossDeviceSync.deployReadyPlatforms";
		deviceB.runGit(["config", key, "darwin-arm64-node26"]);
		expect((await readCrossDeviceSyncConfig(deviceB.repositoryPath)).deployReadyPlatforms).toEqual([
			"darwin-arm64-node26",
		]);
		deviceB.runGit(["config", key, ""]);
		expect((await readCrossDeviceSyncConfig(deviceB.repositoryPath)).deployReadyPlatforms).toEqual([
			"darwin-arm64-node22",
		]);
	});
});
