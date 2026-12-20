import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveCliHardTimeoutMs, resolveCliTrpcTimeoutMs } from "../../../src/core/cli-process-guards";
import { refreshConfiguration } from "../../../src/cross-device-sync/configuration-delivery";
import * as policy from "../../../src/cross-device-sync/configuration-policy";
import { inspectRequirements } from "../../../src/cross-device-sync/configuration-requirements";
import { handleConfigurationGap, recordConfigurationCheck } from "../../../src/cross-device-sync/configuration-status";
import { publicDestination } from "../../../src/cross-device-sync/public-first";
import { evaluateRemediationClaimGate } from "../../../src/cross-device-sync/train-integration";
import * as identity from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import * as git from "../../../src/workspace/git-utils";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const commit = "a".repeat(40);
function device() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const device = fixture.createNonBareRepository({ repositoryDirectoryName: "device", initialBranchName: "main" });
	const repo = device.repositoryPath;
	const commonDirectory = join(repo, ".git");
	device.runGit([
		"remote",
		"add",
		"origin",
		fixture.createBareRepository({ repositoryDirectoryName: "public.git" }).repositoryPath,
	]);
	device.runGit([
		"remote",
		"add",
		"private",
		fixture.createBareRepository({ repositoryDirectoryName: "private.git" }).repositoryPath,
	]);
	return { device, repo, commonDirectory, context: { commonDirectory, commit, stillCurrent: async () => true } };
}

function managed() {
	vi.spyOn(policy, "readConfigurationPolicy").mockResolvedValue({
		instanceId: "local",
		originFingerprint: "f".repeat(64),
		coordination: { remote: "private", repositoryId: "id", repairCommit: commit },
	});
	const verify = vi.spyOn(policy, "verifyExpectedRepository").mockResolvedValue(true);
	const run = git.runGit;
	const probe = vi.spyOn(git, "runGit").mockImplementation(async (path, args, options) => {
		if (args[0] === "ls-remote") return { ok: true, stdout: "", stderr: "", output: "", error: null, exitCode: 0 };
		return run(path, args, options);
	});
	return { verify, probe };
}
afterEach(() => {
	vi.restoreAllMocks();
});
describe("逐机配置要求", () => {
	it("存量试点只沿用现场已绑定的私仓，预期 ID 未登记时不补缺", async () => {
		const { repo, context, device: local } = device();
		const { verify } = managed();
		vi.mocked(policy.readConfigurationPolicy).mockResolvedValue(null);
		vi.spyOn(policy, "isCoordinationPilot").mockResolvedValue(true);
		local.runGit(["config", policy.remoteKey, "private"]);
		const first = await inspectRequirements(repo, true, context);
		expect(first.changes).toEqual([]);
		expect(first.coordination.status).toBe("pending");
		local.runGit(["config", "--add", "notes.rewriteRef", "refs/notes/kanban/deploy-impact"]);
		const ready = await inspectRequirements(repo, true, context);
		expect(ready.coordination.status).toBe("verified");
		expect(verify).toHaveBeenCalled();
		expect(ready.changes).toEqual([]);
	});
	it("试点身份损坏时仍能报告缺口，不影响授权项", async () => {
		const { repo } = device();
		vi.spyOn(policy, "isCoordinationPilot").mockRejectedValue(new Error("origin drift"));
		const result = await inspectRequirements(repo, false);
		expect(result.coordination.status).toBe("pending");
		expect(result.autoDeploy.status).toBe("not_applicable");
	});
	it("没有跨机要求的普通仓不生成实例身份、不误报。登记绑定后不继承其他设备的授权", async () => {
		const { repo, device: local } = device();
		const read = vi.spyOn(identity, "readPersistentKanbanInstanceIdentityIfAlreadyCreated").mockResolvedValue(null);
		expect(await refreshConfiguration(repo, "project")).toBeNull();
		const instanceId = "abcdefgh1234";
		const binding = { instanceId, originFingerprint: (await publicDestination(repo)).fingerprint, coordination: {} };
		local.runGit(["config", "--local", policy.policyKey, JSON.stringify(binding)]);
		read.mockResolvedValue({ persistentKanbanInstanceId: "other", displayName: "other", createdAtEpochMs: 1 });
		await expect(policy.readConfigurationPolicy(repo)).rejects.toThrow();
		read.mockResolvedValue({ persistentKanbanInstanceId: instanceId, displayName: "test", createdAtEpochMs: 1 });
		expect(await policy.readConfigurationPolicy(repo)).toEqual(binding);
		expect((await refreshConfiguration(repo, "project"))?.coordination.gap).toBeDefined();
	});
	it("长时间分诊不占用状态锁，已消警时把迟到回执留给已结缺口", async () => {
		const { commonDirectory } = device();
		const target = {
			commonDirectory,
			isMainWorktree: true,
			project: "p",
			instanceId: "i",
			path: join(commonDirectory, "status.json"),
		};
		const record = (status: "pending" | "verified") =>
			recordConfigurationCheck(target, { workspaceId: "p", deploymentId: null, commit }, async () => ({
				coordination: { status, reason: status },
				autoDeploy: { status: "not_applicable", reason: "off" },
				changes: [],
			}));
		const key = (await record("pending")).coordination.gap?.key;
		if (!key) throw new Error("缺口缺失");
		await handleConfigurationGap(target, "p", "coordination", key, {
			triage: async () => {
				await record("verified");
				return "done";
			},
		});
		const next = await record("verified");
		expect(next.coordination.gap).toBeUndefined();
		expect(next.coordination.closed?.taskId).toBe("done");
	});
	it("试点未登记且协调仓缺失，仍识别要求并只暂停派修", async () => {
		const { repo } = device();
		vi.spyOn(policy, "isCoordinationPilot").mockResolvedValue(true);
		const result = await inspectRequirements(repo, false);
		expect(result.coordination.status).toBe("pending");
		expect(result.autoDeploy.status).toBe("not_applicable");
		expect(
			(
				await evaluateRemediationClaimGate({
					repoPath: repo,
					baseRef: "main",
					platformKey: "test",
					redCommitSha: commit,
					previousUnknownDeferrals: 100,
				})
			).decision,
		).toBe("defer");
	});
	it("分诊超时与已有入口一致", () => {
		const argv = ["node", "cli", "cross-device-sync", "configuration-triage"];
		const existing = ["node", "cli", "support", "triage-incoming-work-item"];
		expect(resolveCliHardTimeoutMs(argv)).toBe(resolveCliHardTimeoutMs(existing));
		expect(resolveCliTrpcTimeoutMs(argv)).toBe(resolveCliTrpcTimeoutMs(existing));
	});
	it("降低临时不可达和关闭自动刷新的噪声，保留已有验收时间", async () => {
		const { commonDirectory } = device();
		const target = {
			commonDirectory,
			isMainWorktree: true,
			project: "p",
			instanceId: "i",
			path: join(commonDirectory, "status.json"),
		};
		const record = (status: "pending" | "unreachable" | "verified") =>
			recordConfigurationCheck(target, { workspaceId: "p", deploymentId: null, commit }, async () => ({
				coordination: { status, reason: status, deferred: status === "pending" },
				autoDeploy: { status: "not_applicable", reason: "off" },
				changes: [],
			}));
		expect((await record("pending")).coordination.gap).toBeUndefined();
		const checked = await record("verified");
		const next = await record("unreachable");
		expect(next.coordination.gap).toBeUndefined();
		expect(next.coordination.lastVerifiedAt).toEqual(checked.checkedAt);
		expect((await record("unreachable")).coordination.gap).toBeDefined();
	});
	it("只为显式参加跨机派修的设备延后，未知次数不会放开", async () => {
		const { repo } = device();
		const input = {
			repoPath: repo,
			baseRef: "main",
			platformKey: "test",
			redCommitSha: commit,
			previousUnknownDeferrals: 100,
		};
		expect((await evaluateRemediationClaimGate(input)).decision).toBe("proceed");
		managed();
		expect((await evaluateRemediationClaimGate(input)).decision).toBe("defer");
	});
	it("离线、只读、授权版本不符和登记变化均不写入，现场一致才补一次", async () => {
		const { repo, context, device: local } = device();
		const { verify } = managed();
		local.runGit(["config", "--add", "notes.rewriteRef", "refs/notes/custom"]);
		expect((await inspectRequirements(repo, false, context)).coordination.status).toBe("pending");
		expect(verify).not.toHaveBeenCalled();
		expect((await inspectRequirements(repo, true)).changes).toEqual([]);
		expect((await inspectRequirements(repo, true, { ...context, commit: "other" })).changes).toEqual([]);
		expect((await inspectRequirements(repo, true, { ...context, stillCurrent: async () => false })).changes).toEqual(
			[],
		);
		expect(await policy.configValues(repo, policy.remoteKey)).toEqual([]);
		const result = await inspectRequirements(repo, true, context);
		expect(result.changes).toEqual([policy.remoteKey, "notes.rewriteRef"]);
		expect(result.coordination.status).toBe("verified");
		expect((await inspectRequirements(repo, true, context)).changes).toEqual([]);
		expect(await policy.configValues(repo, "notes.rewriteRef")).toEqual([
			"refs/notes/custom",
			"refs/notes/kanban/deploy-impact",
		]);
	});
	it("拒绝身份不符、不可达与用户自定义值，独立核对自动部署授权", async () => {
		const { repo, context, device: local } = device();
		const { verify } = managed();
		verify
			.mockRejectedValueOnce(new Error("wrong id"))
			.mockRejectedValueOnce(new policy.ConfigurationProbeUnavailable());
		expect((await inspectRequirements(repo, true, context)).coordination.status).toBe("pending");
		expect((await inspectRequirements(repo, true, context)).coordination.status).toBe("unreachable");
		expect(await policy.configValues(repo, policy.remoteKey)).toEqual([]);
		local.runGit(["config", policy.remoteKey, "custom"]);
		expect((await inspectRequirements(repo, true, context)).autoDeploy.status).toBe("not_applicable");
		local.runGit(["config", "kanban.crossDeviceSync.autoDeploy", "true"]);
		expect((await inspectRequirements(repo, true, context)).autoDeploy.status).toBe("pending");
		local.runGit(["config", "kanban.crossDeviceSync.autoDeployAuthorizationQuote", "private-text"]);
		const result = await inspectRequirements(repo, true, context);
		expect(result.autoDeploy.status).toBe("verified");
		expect(JSON.stringify(result)).not.toContain("private-text");
		expect(await policy.configValues(repo, policy.remoteKey)).toEqual(["custom"]);
	});
	it("部署重试、接手、消警和复发分别记录，接手不能充当验收", async () => {
		const { commonDirectory } = device();
		const target = {
			commonDirectory,
			isMainWorktree: true,
			project: "project",
			instanceId: "local",
			path: join(commonDirectory, "test-status.json"),
		};
		const observe = (status: "pending" | "verified" | "unreachable") =>
			recordConfigurationCheck(target, { workspaceId: "project", deploymentId: null, commit }, async () => ({
				coordination: { status, reason: status },
				autoDeploy: { status: "not_applicable", reason: "disabled" },
				changes: [],
			}));
		const key = (await observe("pending")).coordination.gap?.key;
		if (!key) throw new Error("未产生缺口");
		const triage = vi.fn().mockRejectedValueOnce(new Error("lost")).mockResolvedValue("task");
		const request = () => handleConfigurationGap(target, "project", "coordination", key, { triage });
		await expect(request()).rejects.toThrow("lost");
		expect((await observe("unreachable")).coordination.gap?.key).toBe(key);
		await Promise.all([request(), request()]);
		expect(triage).toHaveBeenCalledTimes(2);
		expect(triage.mock.calls[0]).toEqual(triage.mock.calls[1]);
		await handleConfigurationGap(target, "project", "coordination", key, {
			owner: "task",
			evidence: "receipt",
			nextCheck: "online",
		});
		expect((await observe("pending")).coordination.gap?.acceptance?.owner).toBe("task");
		expect((await observe("verified")).coordination.closed?.key).toBe(key);
		await expect(request()).rejects.toThrow();
		expect((await observe("pending")).coordination.gap?.key).not.toBe(key);
	});
});
