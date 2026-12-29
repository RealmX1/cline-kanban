import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { tryReserveDependencies } from "../../../scripts/dependency-gate.mjs";
import * as installation from "../../../src/cross-device-sync/dependency-installation";
import { differences } from "../../../src/cross-device-sync/dependency-installation";
import {
	checkMainDependencies,
	type MaintenanceSnapshot,
	maintainDeployedRepository,
	maintenanceDisabled,
} from "../../../src/cross-device-sync/dependency-maintenance";
import { isDependencyCommand } from "../../../src/cross-device-sync/dependency-maintenance-gate";
import { createCrossDevicePeriodicRefreshService } from "../../../src/cross-device-sync/periodic-refresh";
import { createDispatchedWorkMonitoringLoop } from "../../../src/dispatched-work-monitoring/monitoring-loop";
import { deliverNotifications } from "../../../src/dispatched-work-monitoring/notifications";
import { LockedFileSystem, lockedFileSystem } from "../../../src/fs/locked-file-system";
import { acquireMainlineTestTrainLock } from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import { observeTrainOutcome } from "../../../src/mainline-test-train/train-supervision";
import { validationPlatformKey } from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestRepository,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { acquireHostTestResourceSlot } from "../../utilities/host-test-resource-concurrency-gate";
import {
	buildObservation,
	createInMemoryMonitoringStore,
	MINUTE,
	NOW,
	WORKSPACE,
} from "../dispatched-work-monitoring/monitoring-test-fixtures";

let fixture: ReturnType<typeof createIsolatedGitTestWorkspaceFixture>;
let device: IsolatedGitTestRepository;
let repo: string;

function commit(repository: IsolatedGitTestRepository) {
	repository.commitAllRepositoryFilesAtDate({
		message: "locked dependencies",
		authorAndCommitterIsoDate: "2026-12-12T00:00:00Z",
	});
}

function prepare(directory: string, name = "plain", extra: Record<string, unknown> = {}) {
	mkdirSync(directory, { recursive: true });
	const pack = join(directory, "package");
	mkdirSync(pack, { recursive: true });
	writeFileSync(join(pack, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
	execFileSync("tar", ["-czf", "plain.tgz", "package"], { cwd: directory });
	rmSync(pack, { recursive: true });
	const dependencies = { [name]: "file:plain.tgz" };
	writeFileSync(
		join(directory, "package.json"),
		JSON.stringify({
			name: "local",
			version: "1.0.0",
			dependencies,
			scripts: { postinstall: "touch ran-install-script" },
		}),
	);
	writeFileSync(
		join(directory, "package-lock.json"),
		JSON.stringify({
			name: "local",
			version: "1.0.0",
			lockfileVersion: 3,
			requires: true,
			packages: {
				"": { name: "local", version: "1.0.0", dependencies },
				[`node_modules/${name}`]: { version: "1.0.0", resolved: "file:plain.tgz", ...extra },
			},
		}),
	);
}

const check = () =>
	checkMainDependencies({
		repo,
		commonDirectory: join(repo, ".git"),
		stillCurrent: async () => true,
		unmanagedBusy: async () => false,
	});

beforeEach(async () => {
	fixture = createIsolatedGitTestWorkspaceFixture();
	device = fixture.createNonBareRepository({ repositoryDirectoryName: "device", initialBranchName: "main" });
	repo = device.repositoryPath;
	const filesystem = await LockedFileSystem.forIsolatedTestDirectory(fixture.fixtureRootDirectoryPath);
	vi.spyOn(lockedFileSystem, "acquireLock").mockImplementation((request) => filesystem.acquireLock(request));
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("KANBAN_TEST_RESOURCE_GATE_DIR", join(fixture.fixtureRootDirectoryPath, "gate"));
	vi.stubEnv("KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR", join(fixture.fixtureRootDirectoryPath, "train"));
	writeFileSync(join(repo, ".gitignore"), "node_modules\n");
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	fixture.cleanup();
});

async function monitor(sample: MaintenanceSnapshot, expected: string) {
	const channels = { alert: vi.fn(), enqueue: vi.fn() };
	const store = createInMemoryMonitoringStore();
	let now = NOW;
	let maintenance = sample;
	const observe = () =>
		buildObservation({
			observedAt: now,
			deployFollow: {
				complete: true,
				records: [
					{
						repositoryKey: "repo",
						workspaceId: WORKSPACE,
						candidate: null,
						missing: [],
						checkedAtEpochMs: now,
						maintenance,
					},
				],
			},
		});
	const loop = createDispatchedWorkMonitoringLoop({
		store,
		runtimeProcessInstanceId: "current",
		now: () => now,
		observe: async () => observe(),
	});
	async function tick() {
		expect(await loop.tickNow()).toBe("completed");
		await deliverNotifications(join(fixture.fixtureRootDirectoryPath, "monitor"), observe(), store.items, channels);
		now += MINUTE;
	}
	await tick();
	await tick();
	expect(channels.alert).toHaveBeenCalledTimes(1);
	expect(channels.alert).toHaveBeenCalledWith(expect.stringContaining(expected));
	expect(store.items).toMatchObject([{ status: "open", occurrenceCount: 1 }]);
	maintenance = { root: undefined, "web-ui": undefined, train: undefined };
	await tick();
	await tick();
	expect(store.items[0].status).toBe("unknown");
	maintenance = sample;
	await tick();
	expect(channels.alert).toHaveBeenCalledTimes(1);
	maintenance = { root: null, "web-ui": null, train: null };
	await tick();
	await tick();
	expect(store.items[0].status).toBe("closed");
	maintenance = sample;
	await tick();
	await tick();
	expect(channels.alert).toHaveBeenCalledTimes(2);
	expect(channels.enqueue).not.toHaveBeenCalled();
	await loop.stop();
}

it("前一轮已快进，测试占用时不装，释放后无清单事件也会补齐根和 web，保留锁文件且不跑脚本", async () => {
	commit(device);
	const remote = fixture.createBareRepository({ repositoryDirectoryName: "remote.git" });
	device.runGit(["remote", "add", "origin", remote.repositoryPath]);
	device.runGit(["push", "origin", "main"]);
	const writer = fixture.createNonBareRepository({ repositoryDirectoryName: "writer", initialBranchName: "main" });
	writer.runGit(["remote", "add", "origin", remote.repositoryPath]);
	writer.runGit(["fetch", "origin"]);
	writer.runGit(["reset", "--hard", "origin/main"]);
	for (const sub of ["", "web-ui"]) prepare(join(writer.repositoryPath, sub));
	commit(writer);
	writer.runGit(["push", "origin", "main"]);
	const service = createCrossDevicePeriodicRefreshService({
		listRepositories: async () => [{ workspaceId: "w", repoPath: repo }],
		checkDependencies: check,
		warn: vi.fn(),
	});
	const slot = await acquireHostTestResourceSlot({
		pool: "light-test",
		commandLabel: "active test",
		forceEnable: true,
	});
	try {
		expect((await service.runOnce())[0].result?.status).toBe("fast_forwarded");
		expect(differences(repo).size).toBe(2);
		expect(existsSync(join(repo, "node_modules"))).toBe(false);
	} finally {
		slot.release();
	}
	const [record] = await service.runOnce();
	expect(record.result?.changedDependencyManifestPaths).toEqual([]);
	expect(record.maintenance).toMatchObject({ root: null, "web-ui": null });
	expect(differences(repo).size).toBe(0);
	for (const sub of ["", "web-ui"]) {
		expect(readFileSync(join(repo, sub, "package-lock.json"))).toEqual(
			readFileSync(join(writer.repositoryPath, sub, "package-lock.json")),
		);
		expect(existsSync(join(repo, sub, "ran-install-script"))).toBe(false);
		expect(existsSync(join(repo, sub, "node_modules/plain/package.json"))).toBe(true);
	}
	await service.close();
}, 30000);

it.each([
	["sharp", {}, "原生包"],
	["git-package", { resolved: "git+ssh://git@example.com/pkg.git#1234" }, "Git 来源"],
	["script", { hasInstallScript: true }, "安装脚本"],
	["ordinary", {}, "软链"],
] as const)("仅提醒 %s，不写依赖目录", async (name, extra, label) => {
	prepare(repo, name, extra);
	commit(device);
	const modules = join(repo, "node_modules");
	mkdirSync(modules);
	if (label === "软链") symlinkSync(fixture.isolatedHomeDirectoryPath, join(modules, "@outside"), "dir");
	const before = readdirSync(modules);
	const result = await check();
	expect(result.root?.headline).toContain(label);
	expect(await check()).toEqual(result);
	await monitor(result, "npm install");
	expect(readdirSync(modules)).toEqual(before);
});

it("本地包丢失，npm 失败后记住残留状态，包源恢复也不盲重试，人工补齐后自动消警", async () => {
	prepare(repo);
	commit(device);
	rmSync(join(repo, "plain.tgz"));
	const result = await check();
	expect(result.root?.headline).toContain("安装失败");
	await monitor(result, "可能残留");
	prepare(repo);
	expect(await check()).toEqual(result);
	expect(differences(repo).get("")).toEqual(["node_modules/plain"]);
	execFileSync("npm", ["install", "--ignore-scripts", "--no-save", "--offline", "--no-audit", "--no-fund"], {
		cwd: repo,
	});
	expect((await check()).root).toBeNull();
	expect(differences(repo).size).toBe(0);
}, 30000);

it("拒绝脏锁和错误分支，开关只关安装，隔离实例不维护", async () => {
	prepare(repo);
	commit(device);
	expect(maintenanceDisabled()).toBe(true);
	expect(await maintainDeployedRepository(repo, ["w"])).toBeUndefined();
	const lock = join(repo, "package-lock.json");
	const bytes = readFileSync(lock);
	writeFileSync(lock, `${bytes}\n`);
	expect((await check()).root?.headline).toContain("未提交");
	writeFileSync(lock, bytes);
	device.runGit(["checkout", "-b", "feature"]);
	expect((await check()).root?.headline).toContain("未检出");
	device.runGit(["config", "kanban.crossDeviceSync.autoInstallDependencies", "false"]);
	expect((await check()).root?.headline).toContain("已关闭");
	expect(existsSync(join(repo, "node_modules"))).toBe(false);
});

it("列车重叠槽及构建、安装占用时均推迟，写票持有期间拒绝新的读票", async () => {
	prepare(repo);
	commit(device);
	const lock = await acquireMainlineTestTrainLock({
		gitCommonDirectory: join(repo, ".git"),
		platformKey: `${validationPlatformKey()}-overlap`,
		runId: "test",
	});
	if (!lock.acquired) throw new Error("没有拿到隔离列车锁");
	try {
		expect((await check()).root).toBeUndefined();
	} finally {
		await lock.release();
	}
	for (const mode of ["read", "write"] as const) {
		const release = tryReserveDependencies(mode);
		if (!release) throw new Error("未能登记占用");
		try {
			expect((await check()).root).toBeUndefined();
			if (mode === "write") expect(tryReserveDependencies("read")).toBeNull();
		} finally {
			release();
		}
	}
	expect(existsSync(join(repo, "node_modules"))).toBe(false);
});

it("从列车监督读取环境停摆，单独提醒并随列车恢复消警", async () => {
	commit(device);
	const scope = { gitCommonDirectory: join(repo, ".git"), baseRef: "main", platformKey: validationPlatformKey() };
	const input = { target: "a".repeat(40), snapshot: "environment", started: Date.now() };
	await observeTrainOutcome(scope, { ...input, kind: "environment_blocked" });
	const blocked = await check();
	expect(blocked.train?.headline).toContain("测试列车");
	await monitor(blocked, "npm run train:run");
	await observeTrainOutcome(scope, { ...input, kind: "green" });
	expect((await check()).train).toBeNull();
	await observeTrainOutcome(scope, { ...input, kind: "environment_blocked" });
	expect((await check()).train?.state).not.toEqual(blocked.train?.state);
});

it("已关自动跟进时不检查，也不发送停摆提示", async () => {
	prepare(repo);
	commit(device);
	device.runGit(["config", "kanban.crossDeviceSync.autoRefresh", "false"]);
	const callback = vi.fn(check);
	const service = createCrossDevicePeriodicRefreshService({
		listRepositories: async () => [{ workspaceId: "w", repoPath: repo }],
		checkDependencies: callback,
		warn: vi.fn(),
	});
	expect(await service.runOnce()).toEqual([]);
	expect(callback).not.toHaveBeenCalled();
	await service.close();
});

it("当前平台可选依赖有安装脚本时保留列车判据，但拒绝顺带装入", async () => {
	prepare(repo);
	const path = join(repo, "package-lock.json");
	const lock = JSON.parse(readFileSync(path, "utf8"));
	lock.packages["node_modules/optional-script"] = {
		version: "1",
		optional: true,
		os: [process.platform],
		cpu: [process.arch],
		hasInstallScript: true,
	};
	writeFileSync(path, JSON.stringify(lock));
	commit(device);
	expect(differences(repo).get("")).toEqual(["node_modules/plain"]);
	expect((await check()).root?.headline).toContain("optional-script 需要安装脚本");
	expect(existsSync(join(repo, "node_modules"))).toBe(false);
});

it("核对平台二进制，改动后暂停重试，人工修复后消警", async () => {
	prepare(repo);
	commit(device);
	const platform = join(repo, "node_modules/@img/sharp-darwin-arm64");
	mkdirSync(platform, { recursive: true });
	const binary = join(platform, "addon.node");
	writeFileSync(binary, "original");
	const run = installation.install;
	const spy = vi.spyOn(installation, "install").mockImplementation(async (directory) => {
		await run(directory);
		mkdirSync(platform, { recursive: true });
		writeFileSync(binary, "broken");
	});
	const result = await check();
	expect(result.root?.headline).toContain("原生包被改动");
	expect((await check()).root).toEqual(result.root);
	writeFileSync(binary, "original");
	expect((await check()).root).toBeNull();
	expect(spy).toHaveBeenCalledTimes(1);
}, 30000);

it("安装后锁文件被改写时提醒，核对失败不得当作补装成功", async () => {
	prepare(repo);
	commit(device);
	const file = join(repo, "package-lock.json");
	const text = readFileSync(file, "utf8");
	vi.spyOn(installation, "install").mockImplementation(async () => {
		writeFileSync(file, `${text}\n`);
	});
	expect((await check()).root?.headline).toContain("改写了锁文件");
	expect((await check()).root?.headline).toContain("改写了锁文件");
	writeFileSync(file, text);
	expect((await check()).root?.headline).toContain("改写了锁文件");
	expect(installation.install).toHaveBeenCalledTimes(1);
});

it("包名触发监控的敏感词保护时仍发安全的处理指引", async () => {
	prepare(repo, "express-rate-limit", { hasInstallScript: true });
	commit(device);
	await monitor(await check(), "node scripts/use-dependencies.mjs write npm install");
});

it("失败原件损坏只阻止所在目录，工作监控仍能看到其他目录的风险", async () => {
	prepare(repo);
	prepare(join(repo, "web-ui"), "sharp");
	commit(device);
	writeFileSync(join(repo, ".git/kanban-dependency-install-root.json"), "{");
	const result = await check();
	expect(result.root?.headline).toContain("检查失败");
	expect(result["web-ui"]?.headline).toContain("原生包");
	expect(existsSync(join(repo, "node_modules"))).toBe(false);
});

it("兼顾外部 npm 安装进程和带选项的写命令，忽略无关命令与闸门杂文件", () => {
	for (const line of [
		"npm --prefix=web-ui install",
		"npm --offline i",
		"npm ci",
		"npm --prefix web-ui install",
		"/path to/node /path to/npm-cli.js --no-audit install",
	])
		expect(isDependencyCommand(line)).toBe(true);
	expect(isDependencyCommand("npm run example")).toBe(false);
	const dir = join(fixture.fixtureRootDirectoryPath, "gate", "dependencies");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, ".DS_Store"), "");
	const release = tryReserveDependencies("write");
	expect(release).not.toBeNull();
	release?.();
	release?.();
});

it("部署期间不自动装，已知外部安装占用也不写", async () => {
	prepare(repo);
	commit(device);
	const release = await lockedFileSystem.acquireLock({
		path: join(fixture.isolatedHomeDirectoryPath, ".cline", "kanban", ".local-deployment-shared-state-publication"),
	});
	try {
		expect((await check()).root).toBeUndefined();
	} finally {
		await release();
	}
	const result = await checkMainDependencies({
		repo,
		commonDirectory: join(repo, ".git"),
		stillCurrent: async () => true,
		unmanagedBusy: async () => true,
	});
	expect(result.root).toBeUndefined();
	expect(existsSync(join(repo, "node_modules"))).toBe(false);
});

it("网页普通包可补装，其他架构的可选父包所带嵌套依赖不阻断", async () => {
	const web = join(repo, "web-ui");
	prepare(web);
	const path = join(web, "package-lock.json");
	const lock = JSON.parse(readFileSync(path, "utf8"));
	const parent = "node_modules/@vendor/other-arch";
	lock.packages[parent] = {
		version: "1.0.0",
		optional: true,
		cpu: ["wasm32"],
		resolved: "https://example.invalid/other.tgz",
	};
	lock.packages[`${parent}/node_modules/child`] = { version: "1.0.0", optional: true, inBundle: true };
	lock.packages[`${parent}/node_modules/script`] = {
		version: "1.0.0",
		optional: true,
		inBundle: true,
		hasInstallScript: true,
	};
	writeFileSync(path, JSON.stringify(lock));
	commit(device);
	expect(installation.inspectProject(repo, "web-ui", ["node_modules/plain"]).reason).toBeNull();
	expect((await check())["web-ui"]).toBeNull();
	expect(differences(repo).size).toBe(0);
	expect(existsSync(join(web, "node_modules/plain/package.json"))).toBe(true);
}, 30000);
