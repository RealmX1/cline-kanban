import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	describeIndependentBackupRouteOccupancy,
	resolveBaseRefLockDirectoryPath,
	tryAcquireBaseRefLock,
} from "../../../src/cross-device-sync/base-ref-lock";
import { readCrossDeviceSyncConfig } from "../../../src/cross-device-sync/config";
import { refreshLocalBaseFromPublicRemote } from "../../../src/cross-device-sync/refresh";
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

/** 两台「设备」共用一个公开 bare 远端，初始时两边 main 相同。 */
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

describe("cross-device-sync 公开远端 ff-only 拉取", () => {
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

	it("检出 base 的工作树有已跟踪改动时跳过", async () => {
		const { deviceA, deviceB } = createTwoDeviceSetup();
		commitFile(deviceA, "a.txt", "a\n", "remote change");
		deviceA.runGit(["push", "origin", "main"]);
		const before = readHead(deviceB);
		writeFileSync(join(deviceB.repositoryPath, "README.md"), "local edit\n");

		const result = await refreshLocalBaseFromPublicRemote({ repoPath: deviceB.repositoryPath, ownerLabel: "test" });

		expect(result.status).toBe("skipped_dirty");
		expect(readHead(deviceB)).toBe(before);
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

	it("配置读取：远端名不合法时按未设置处理，autoRefresh 可关闭", async () => {
		const { deviceB } = createTwoDeviceSetup();
		expect(await readCrossDeviceSyncConfig(deviceB.repositoryPath)).toEqual({
			publicRemote: "origin",
			coordinationRemote: null,
			autoRefresh: true,
			publishBaseOnLanding: false,
			autoDeploy: false,
			autoDeployAuthorizationQuote: null,
			deployReadyPlatforms: [],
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
			deployReadyPlatforms: [],
		});
		deviceB.runGit(["config", "--replace-all", "kanban.crossDeviceSync.coordinationRemote", "private"]);
		expect((await readCrossDeviceSyncConfig(deviceB.repositoryPath)).coordinationRemote).toBe("private");
	});
});
