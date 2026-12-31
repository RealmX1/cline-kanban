import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CROSS_DEVICE_AUTO_REFRESH_DISABLED_ENV_NAME } from "../../../src/cross-device-sync/config";
import { createCrossDevicePeriodicRefreshService } from "../../../src/cross-device-sync/periodic-refresh";
import { refreshBaseBeforeTaskWorktreeCreation } from "../../../src/cross-device-sync/pre-creation-refresh";
import * as git from "../../../src/workspace/git-utils";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const COMMIT_DATE = "2026-12-16T00:00:00Z";

function commitFile(repo: IsolatedGitTestRepository, relativePath: string, contents: string): string {
	writeFileSync(join(repo.repositoryPath, relativePath), contents);
	return repo.commitAllRepositoryFilesAtDate({ message: relativePath, authorAndCommitterIsoDate: COMMIT_DATE });
}

/** 返回一台落后于主线远端一个提交的「设备」仓库。 */
function createDeviceBehindPublicRemote(name: string, incomingPath = "next.txt") {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const publicRemote = fixture.createBareRepository({ repositoryDirectoryName: `${name}-public.git` });
	const writer = fixture.createNonBareRepository({
		repositoryDirectoryName: `${name}-writer`,
		initialBranchName: "main",
	});
	commitFile(writer, "README.md", "hello\n");
	writer.runGit(["remote", "add", "origin", publicRemote.repositoryPath]);
	writer.runGit(["push", "origin", "main"]);
	const device = fixture.createNonBareRepository({
		repositoryDirectoryName: `${name}-device`,
		initialBranchName: "main",
	});
	device.runGit(["remote", "add", "origin", publicRemote.repositoryPath]);
	device.runGit(["fetch", "origin"]);
	device.runGit(["reset", "--hard", "origin/main"]);
	const remoteTip = commitFile(writer, incomingPath, "next\n");
	writer.runGit(["push", "origin", "main"]);
	return { fixture, device, remoteTip };
}

describe("cross-device-sync 定时拉取与建工作树前拉取", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("一轮内同一仓库只拉一次，关闭 autoRefresh 的仓库不拉", async () => {
		const enabled = createDeviceBehindPublicRemote("enabled");
		const disabled = createDeviceBehindPublicRemote("disabled");
		disabled.device.runGit(["config", "kanban.crossDeviceSync.autoRefresh", "false"]);
		const warnings: string[] = [];
		const service = createCrossDevicePeriodicRefreshService({
			listRepositories: async () => [
				{ workspaceId: "w-enabled", repoPath: enabled.device.repositoryPath },
				{ workspaceId: "w-enabled-duplicate", repoPath: enabled.device.repositoryPath },
				{ workspaceId: "w-disabled", repoPath: disabled.device.repositoryPath },
				{ workspaceId: "bad", repoPath: join(disabled.device.repositoryPath, "does-not-exist") },
			],
			warn: (message) => warnings.push(message),
		});

		const records = await service.runOnce();

		expect(records.map((record) => record.workspaceId)).toEqual(["w-enabled"]);
		expect(records[0]?.result?.status).toBe("fast_forwarded");
		expect(enabled.device.runGit(["rev-parse", "main"]).stdout.trim()).toBe(enabled.remoteTip);
		expect(disabled.device.runGit(["rev-parse", "main"]).stdout.trim()).not.toBe(disabled.remoteTip);
		expect(service.listLatestRecords()).toHaveLength(1);
		expect(service.observeDeployFollow(Date.now())).toMatchObject({
			complete: false,
			records: [
				{ workspaceId: "w-enabled", missing: [] },
				{ workspaceId: "w-disabled", missing: [] },
			],
		});
		enabled.device.runGit(["config", "kanban.crossDeviceSync.autoRefresh", "false"]);
		await service.runOnce();
		expect(service.observeDeployFollow(Date.now())).toMatchObject({
			complete: false,
			records: [
				{ workspaceId: "w-enabled", missing: [] },
				{ workspaceId: "w-disabled", missing: [] },
			],
		});
		expect(warnings).toEqual([]);
		await service.close();
	});

	it("git config 异常时只报告未知，不将默认配置当成主动关闭", async () => {
		const { device } = createDeviceBehindPublicRemote("unreadable");
		const run = git.runGit;
		const probe = vi.spyOn(git, "runGit").mockImplementation(async (path, args, options) => {
			if (args[0] === "config" && args.includes("--get-regexp"))
				return { ok: false, stdout: "", stderr: "", output: "", error: "failed", exitCode: 128 };
			return run(path, args, options);
		});
		const service = createCrossDevicePeriodicRefreshService({
			listRepositories: async () => [{ workspaceId: "w", repoPath: device.repositoryPath }],
			warn: vi.fn(),
		});
		try {
			const records = await service.runOnce();
			expect(records[0]?.error).toContain("无法读取跨设备同步配置");
			expect(service.observeDeployFollow(Date.now()).records).toMatchObject([{ missing: null }]);
		} finally {
			probe.mockRestore();
			await service.close();
		}
	});
	it("跳过或需要补装依赖时告警，同一状况连续出现只告警一次", async () => {
		const blocked = createDeviceBehindPublicRemote("blocked", "README.md");
		writeFileSync(join(blocked.device.repositoryPath, "README.md"), "local edit\n");
		const warnings: string[] = [];
		const service = createCrossDevicePeriodicRefreshService({
			listRepositories: async () => [{ workspaceId: "w-blocked", repoPath: blocked.device.repositoryPath }],
			warn: (message) => warnings.push(message),
		});

		await service.runOnce();
		await service.runOnce();
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("skipped_dirty");

		blocked.device.runGit(["checkout", "--", "README.md"]);
		const records = await service.runOnce();
		expect(records[0]?.result?.status).toBe("fast_forwarded");
		expect(warnings).toHaveLength(1);
		await service.close();
	});

	it("同一仓库登记了多个目录时以主工作树为锚，排在前面的特性分支 worktree 不影响拉取 main", async () => {
		const grouped = createDeviceBehindPublicRemote("grouped");
		const { worktreePath } = grouped.device.createLinkedWorktree({
			worktreeDirectoryName: "grouped-feature",
			branchName: "feature",
		});
		const deployedLookups: string[] = [];
		const service = createCrossDevicePeriodicRefreshService({
			listRepositories: async () => [
				{ workspaceId: "w-feature", repoPath: worktreePath },
				{ workspaceId: "w-main", repoPath: grouped.device.repositoryPath },
			],
			warn: () => {},
			readDeployedOid: async (workspaceId) => {
				deployedLookups.push(workspaceId);
				return null;
			},
		});

		const records = await service.runOnce();

		expect(records.map((record) => record.workspaceId)).toEqual(["w-main"]);
		expect(records[0]?.result?.status).toBe("fast_forwarded");
		expect(grouped.device.runGit(["rev-parse", "main"]).stdout.trim()).toBe(grouped.remoteTip);
		await service.close();
	});

	it("项目列表读取失败只告警，不抛出", async () => {
		const warnings: string[] = [];
		const service = createCrossDevicePeriodicRefreshService({
			listRepositories: async () => {
				throw new Error("index unreadable");
			},
			warn: (message) => warnings.push(message),
		});
		expect(await service.runOnce()).toEqual([]);
		expect(warnings[0]).toContain("index unreadable");
		await service.close();
	});

	it("建工作树前拉取：环境变量关闭时不动，打开后快进；baseRef 不是本地分支时跳过", async () => {
		const { device, remoteTip } = createDeviceBehindPublicRemote("pre-create");
		const before = device.runGit(["rev-parse", "main"]).stdout.trim();

		vi.stubEnv(CROSS_DEVICE_AUTO_REFRESH_DISABLED_ENV_NAME, "1");
		expect(
			await refreshBaseBeforeTaskWorktreeCreation({ repoPath: device.repositoryPath, baseRef: "main" }),
		).toBeNull();
		expect(device.runGit(["rev-parse", "main"]).stdout.trim()).toBe(before);

		vi.stubEnv(CROSS_DEVICE_AUTO_REFRESH_DISABLED_ENV_NAME, "");
		expect(
			await refreshBaseBeforeTaskWorktreeCreation({ repoPath: device.repositoryPath, baseRef: "origin/main" }),
		).toBeNull();
		const result = await refreshBaseBeforeTaskWorktreeCreation({ repoPath: device.repositoryPath, baseRef: "main" });
		expect(result?.status).toBe("fast_forwarded");
		expect(device.runGit(["rev-parse", "main"]).stdout.trim()).toBe(remoteTip);
	});
});
