import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkMainDependencies } from "../../../src/cross-device-sync/dependency-maintenance";
import { dispatchFollowTask } from "../../../src/cross-device-sync/deploy-follow-cli-dispatch";
import type { BaseRefreshResult } from "../../../src/cross-device-sync/refresh";
import {
	type EnvironmentBlock,
	followTrainEnvironment,
	observeEnvironment,
} from "../../../src/cross-device-sync/train-environment-recovery";
import { LockedFileSystem, lockedFileSystem } from "../../../src/fs/locked-file-system";
import {
	readMainlineTestTrainWarnings,
	readNativeProbeFailure,
	recordNativeProbe,
	writeMainlineTestTrainWarning,
} from "../../../src/mainline-test-train/mainline-test-train-warning";
import { observeTrainOutcome } from "../../../src/mainline-test-train/train-supervision";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

let fixture: ReturnType<typeof createIsolatedGitTestWorkspaceFixture>;
let repo: string;
let commonDirectory: string;
const target = "b".repeat(40);
const platform = "darwin-arm64-node26";
const refresh: BaseRefreshResult = {
	baseRef: "main",
	repoPath: "",
	publicRemote: "origin",
	status: "already_equal",
	remoteTip: target,
	localTipAfter: target,
	localTipBefore: target,
	changedDependencyManifestPaths: [],
	detail: null,
};
const block: EnvironmentBlock = {
	target,
	platform,
	since: 42,
	attempts: 3,
	reason: "原生模块加载失败",
	ready: true,
	causes: ["native_abi"],
};
const context = () => ({ repo, commonDirectory, groupIds: ["only"], stillCurrent: async () => true });
function policy(enabled: boolean) {
	mkdirSync(join(repo, "test"), { recursive: true });
	writeFileSync(
		join(repo, "test", "mainline-test-train-policy.json"),
		JSON.stringify({
			schemaVersion: 1,
			enabled: true,
			environmentRemediation: enabled,
			alertRemediationDispatch: { enabled: true, monitorFixTaskStartInPlanMode: true },
		}),
	);
}
beforeEach(async () => {
	fixture = createIsolatedGitTestWorkspaceFixture();
	const device = fixture.createNonBareRepository({ repositoryDirectoryName: "train", initialBranchName: "main" });
	repo = device.repositoryPath;
	commonDirectory = join(repo, ".git");
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR", join(fixture.fixtureRootDirectoryPath, "trains"));
	const fs = await LockedFileSystem.forIsolatedTestDirectory(fixture.fixtureRootDirectoryPath);
	vi.spyOn(lockedFileSystem, "acquireLock").mockImplementation((request) => fs.acquireLock(request));
	policy(true);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.cleanup();
});

it("读列车实跑平台和有限原因，保留快进阻塞，第三次才允许处置，恢复后消警", async () => {
	const scope = { gitCommonDirectory: commonDirectory, baseRef: "main", platformKey: platform };
	const observation = { target, snapshot: "x", started: Date.now() };
	const dirty = { ...refresh, status: "skipped_dirty" as const, localTipAfter: "a".repeat(40) };
	for (let attempt = 1; attempt <= 3; attempt++) {
		await observeTrainOutcome(scope, {
			...observation,
			kind: "environment_blocked",
			causes: ["native_abi", "node_modules", "native_abi"],
		});
		expect(await observeEnvironment(commonDirectory, dirty)).toMatchObject({
			platform,
			attempts: attempt,
			ready: attempt === 3,
			causes: ["checkout", "native_abi", "node_modules"],
		});
	}
	const snapshot = await checkMainDependencies({ ...context(), refresh: dirty, unmanagedBusy: async () => false });
	expect(snapshot.train?.headline).toContain("本地改动");
	expect(snapshot.train?.headline).toContain("Node ABI");
	expect(snapshot.train?.command).toBe("npm run train:status");
	expect(
		await observeEnvironment(commonDirectory, {
			...refresh,
			remoteTip: "d".repeat(40),
			localTipAfter: "d".repeat(40),
		}),
	).toBeNull();
	await observeTrainOutcome(scope, { ...observation, kind: "green" });
	expect(await observeEnvironment(commonDirectory, dirty)).toBeNull();
});

function harness() {
	const path = join(fixture.fixtureRootDirectoryPath, "fake-kanban");
	writeFileSync(path, "#!/bin/sh\nexit 1\n");
	chmodSync(path, 0o755);
	const calls: string[][] = [];
	let cards: Array<{ marker: string; id: string; closed: boolean; startable: boolean }> = [];
	const options = { timeout: false, paused: false, failPreview: false, notCreated: false };
	const dispatch = vi.fn((request: Parameters<typeof dispatchFollowTask>[0]) =>
		dispatchFollowTask(request, {
			env: { KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH: path, PATH: "/usr/bin:/bin" },
			runCli: async ({ args }) => {
				calls.push(args);
				const output = (value: unknown) => ({
					stdout: JSON.stringify(value),
					stderr: "",
					exitCode: 0,
					signal: null,
					timedOut: false,
				});
				if (args.includes("--preview"))
					return output({ ok: true, resolvedSettingsFingerprint: options.failPreview ? "" : "bound" });
				if (args[1] === "create") {
					if (options.notCreated) return { ...output({ ok: false, taskCreated: false }), exitCode: 1 };
					if (options.timeout) return { ...output(null), exitCode: null, timedOut: true };
					cards = [
						{
							id: "agent1",
							marker: request.prompt.split("\n")[0] ?? "",
							closed: false,
							startable: !options.paused,
						},
					];
					return output({ ok: true, task: { id: "agent1" } });
				}
				return output({ ok: true, started: true });
			},
		}),
	);
	return { calls, options, dispatch, history: async () => cards };
}

it("创建前预览并绑定指纹，状态与目标变化时只复用同仓未结案卡", async () => {
	const h = harness();
	expect(await followTrainEnvironment(context(), block, h)).toContain("已启动");
	expect(h.calls.map((a) => a[1])).toEqual(["create", "create", "start"]);
	expect(h.calls[0]).toContain("--preview");
	expect(h.calls[1]).toEqual(
		expect.arrayContaining(["--expect-resolved-settings-fingerprint", "bound", "--start-in-plan-mode", "true"]),
	);
	expect(await followTrainEnvironment(context(), { ...block, target: "c".repeat(40), since: 52 }, h)).toContain(
		"agent1",
	);
	expect(h.dispatch).toHaveBeenCalledTimes(1);
	const saved = JSON.parse(readFileSync(join(commonDirectory, "kanban-train-environment.json"), "utf8"));
	expect(saved).toMatchObject({ status: "started", taskId: "agent1" });
});
it("未知建卡结果跨轮保留，换新提交也不重发", async () => {
	const h = harness();
	h.options.timeout = true;
	await followTrainEnvironment(context(), block, h);
	expect(await followTrainEnvironment(context(), { ...block, target: "c".repeat(40), since: 66 }, h)).toContain(
		"待核对",
	);
	expect(h.dispatch).toHaveBeenCalledTimes(1);
});
it("创建后停止、搁置或迁出不补启，下一轮只观察", async () => {
	const h = harness();
	h.options.paused = true;
	await expect(followTrainEnvironment(context(), block, h)).rejects.toThrow("启动资格");
	expect(await followTrainEnvironment(context(), block, h)).toContain("agent1");
	expect(h.calls.map((a) => a[1])).toEqual(["create", "create"]);
});
it("确定未创建才允许冷却后重试，策略停用和证据变化均阻止派发", async () => {
	const h = harness();
	h.options.failPreview = true;
	const start = Date.now();
	await followTrainEnvironment(context(), block, { ...h, now: () => start });
	await followTrainEnvironment(context(), block, { ...h, now: () => start + 1 });
	expect(h.calls).toHaveLength(1);
	h.options.failPreview = false;
	policy(false);
	expect(await followTrainEnvironment(context(), block, h)).toBeNull();
	policy(true);
	const later = { ...h, now: () => start + 16 * 60_000 };
	await expect(
		followTrainEnvironment({ ...context(), stillCurrent: async () => false }, block, later),
	).rejects.toThrow("处置条件");
	await followTrainEnvironment(context(), block, later);
	expect(h.calls).toHaveLength(4);
});

it("SQLite 不可用时仅凭本机预检原件定位实际 Node 平台，其他平台首报不遮蔽，恢复后清除", async () => {
	const scope = { gitCommonDirectory: commonDirectory, baseRef: "main", platformKey: platform };
	const now = Date.now();
	for (let i = 0; i < 3; i++) {
		await writeMainlineTestTrainWarning({
			...scope,
			observedAtMs: now - 5000 + i * 1000,
			pending: true,
			reason: "environment_blocked",
			nativeProbeFailures: 1,
		});
		expect(await observeEnvironment(commonDirectory, refresh)).toMatchObject({
			ready: i === 2,
			platform,
			causes: ["native_abi"],
			attempts: i + 1,
		});
	}
	const other = { ...scope, platformKey: "darwin-arm64-node24" };
	await observeTrainOutcome(other, { kind: "environment_blocked", snapshot: "old", target, started: now });
	expect(await observeEnvironment(commonDirectory, refresh)).toMatchObject({ ready: true, platform });
	expect(await readNativeProbeFailure(scope, now + 30 * 60_000)).toBeNull();
	expect((await readMainlineTestTrainWarnings(scope, now + 30 * 60_000)).some((w) => w.platformKey === platform)).toBe(
		false,
	);
	await recordNativeProbe(scope, true);
	expect(await observeEnvironment(commonDirectory, refresh)).toMatchObject({
		ready: false,
		platform: other.platformKey,
	});
	await observeTrainOutcome(other, { kind: "green", target, started: now, snapshot: "old" });
	expect(await observeEnvironment(commonDirectory, refresh)).toBeNull();
});

it("创建明确拒绝才会消耗重试预算，新一轮故障不继承旧预算", async () => {
	const h = harness();
	h.options.notCreated = true;
	for (let i = 0; i < 4; i++) {
		await followTrainEnvironment(context(), block, { ...h, now: () => Date.now() + i * 16 * 60_000 });
	}
	expect(h.dispatch).toHaveBeenCalledTimes(3);
	h.options.notCreated = false;
	expect(
		await followTrainEnvironment(context(), { ...block, since: 999 }, { ...h, now: () => Date.now() + 70 * 60_000 }),
	).toContain("已启动");
});

it("上一轮建卡结果未知，两次完整核对确认缺失后仅放行独立新事件", async () => {
	const h = harness();
	h.options.timeout = true;
	const now = Date.now();
	await followTrainEnvironment(context(), block, { ...h, now: () => now });
	const next = { ...block, since: 999 };
	await followTrainEnvironment(context(), next, { ...h, now: () => now + 1 });
	await followTrainEnvironment(context(), next, { ...h, now: () => now + 60_000 });
	await followTrainEnvironment(
		context(),
		{ ...block, causes: ["checkout", "native_abi"] },
		{ ...h, now: () => now + 180_000 },
	);
	expect(h.dispatch).toHaveBeenCalledTimes(1);
	h.options.timeout = false;
	expect(await followTrainEnvironment(context(), next, { ...h, now: () => now + 240_000 })).toContain("已启动");
});

it("只建卡策略不发起启动也不要求满足启动条件", async () => {
	writeFileSync(
		join(repo, "test", "mainline-test-train-policy.json"),
		JSON.stringify({
			schemaVersion: 1,
			enabled: true,
			environmentRemediation: true,
			alertRemediationDispatch: { enabled: true, autoStartMonitorFixTask: false },
		}),
	);
	const h = harness();
	h.options.paused = true;
	expect(await followTrainEnvironment(context(), block, h)).toContain("待启动");
	expect(h.calls).toHaveLength(2);
});
