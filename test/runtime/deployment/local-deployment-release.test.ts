import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { fingerprintLocalDeploymentDistribution } from "../../../src/deployment/local-deployment-distribution-manifest";
import { proveLocalDeploymentProcessChanged } from "../../../src/deployment/local-deployment-process-identity";
import {
	acceptLocalDeploymentActiveRelease,
	readLoadedReleaseCommit,
	readLocalDeploymentAcceptedRelease,
	readLocalDeploymentActiveRelease,
	rollbackLocalDeploymentActiveRelease,
	switchLocalDeploymentActiveRelease,
	verifyLocalDeploymentRelease,
	verifyLocalDeploymentReleasePublished,
} from "../../../src/deployment/local-deployment-release";
import {
	prepareLocalDeploymentStableReleaseLauncher,
	verifyLocalDeploymentInstalledReleaseLaunchers,
} from "../../../src/deployment/local-deployment-release-launcher";
import { executeLocalDeploymentVersionedRollback } from "../../../src/deployment/local-redeployment-versioned-rollback";
import type * as LockedFileSystemModule from "../../../src/fs/locked-file-system";
import { createTempDir } from "../../utilities/temp-dir";

vi.mock("../../../src/fs/locked-file-system", async (importOriginal) => {
	const actual = await importOriginal<typeof LockedFileSystemModule>();
	const directory = process.env.TMPDIR;
	if (!directory) throw new Error("必须通过 guarded runner 提供独占测试目录。");
	return { ...actual, lockedFileSystem: await actual.LockedFileSystem.forIsolatedTestDirectory(directory) };
});

const execute = promisify(execFile);
const allowed = () => undefined;
const hash = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

async function makeTestRelease(root: string, nodeBinaryPath: string, label: string) {
	const directory = join(root, `sample-${label}`);
	const dist = join(directory, "dist");
	await mkdir(dist, { recursive: true });
	await mkdir(join(directory, "node_modules"));
	const cli = `process.stdout.write(${JSON.stringify(label)});\n`;
	const pkg = '{"type":"module"}\n';
	const lock = "{}\n";
	await writeFile(join(dist, "cli.js"), cli, { mode: 0o700 });
	await writeFile(join(directory, "package.json"), pkg);
	await writeFile(join(directory, "package-lock.json"), lock);
	const seal = {
		schemaVersion: 1,
		sourceCommit: hash(label).slice(0, 40),
		distributionSha256: (await fingerprintLocalDeploymentDistribution(dist)).candidateDistributionSha256,
		entrypointSha256: hash(cli),
		packageSha256: hash(pkg),
		lockfileSha256: hash(lock),
		dependencyTreeSha256: hash(""),
		nodeBinaryPath,
		nodeBinarySha256: hash(await readFile(nodeBinaryPath)),
		nodeRuntime: {
			platform: process.platform,
			arch: process.arch,
			version: process.version,
			abi: process.versions.modules,
		},
		probedDependencies: {},
	};
	await writeFile(join(directory, "release-seal.json"), JSON.stringify(seal));
	const releaseId = hash(JSON.stringify(seal));
	await mkdir(join(root, "releases"), { recursive: true });
	await rename(directory, join(root, "releases", releaseId));
	return { releaseId, entrypointSha256: seal.entrypointSha256 };
}

async function prepareTestReleaseRoot() {
	const temporary = createTempDir("kanban-versioned-release-");
	onTestFinished(temporary.cleanup);
	const releaseRootDirectoryPath = await realpath(temporary.path);
	const execution = async (label: string) => {
		const directory = join(releaseRootDirectoryPath, label);
		await mkdir(directory);
		return directory;
	};
	return { releaseRootDirectoryPath, execution };
}

describe("版本化本地发布的持久切换", () => {
	it("顶栏只采信进程实际加载的发布目录与入口", async () => {
		const { releaseRootDirectoryPath: root } = await prepareTestReleaseRoot();
		const node = join(root, "fixture-node");
		await writeFile(node, "node");
		const release = await makeTestRelease(root, node, "webA");
		const entry = join(root, "releases", release.releaseId, "dist", "cli.js");
		expect(await readLoadedReleaseCommit(entry, release.entrypointSha256)).toBe(hash("webA").slice(0, 40));
		expect(await readLoadedReleaseCommit(entry, hash("changed"))).toBeNull();
	});
	it("只接受本次写前意图对应的发布代际，并隔绝 A→B→A 时迟到的执行", async () => {
		const { releaseRootDirectoryPath, execution } = await prepareTestReleaseRoot();
		const node = join(releaseRootDirectoryPath, "fixture-node");
		await writeFile(node, "本例仅验证发布指针");
		const first = await makeTestRelease(releaseRootDirectoryPath, node, "A");
		const second = await makeTestRelease(releaseRootDirectoryPath, node, "B");
		const base = { releaseRootDirectoryPath, assertMayWrite: allowed };
		const firstIntent = {
			...base,
			executionDirectory: await execution("first"),
			releaseId: first.releaseId,
			expected: null,
		};
		const a = await switchLocalDeploymentActiveRelease(firstIntent);
		expect(await switchLocalDeploymentActiveRelease(firstIntent)).toEqual(a);
		expect(await verifyLocalDeploymentReleasePublished(firstIntent)).toEqual(a);
		const secondIntent = {
			...base,
			executionDirectory: await execution("second"),
			releaseId: second.releaseId,
			expected: a,
		};
		// 发出意图后拒绝的发布不能修改指针。
		await expect(
			switchLocalDeploymentActiveRelease({
				...secondIntent,
				guardPublication: async () => {
					throw new Error("决定变更");
				},
			}),
		).rejects.toThrow("决定变更");
		expect(await readLocalDeploymentActiveRelease(releaseRootDirectoryPath)).toEqual(a);
		const b = await switchLocalDeploymentActiveRelease(secondIntent);
		const aAgain = await rollbackLocalDeploymentActiveRelease({
			...base,
			executionDirectory: await execution("rollback"),
			releaseId: first.releaseId,
			expected: b,
		});
		expect(aAgain).toMatchObject({ releaseId: first.releaseId, previousReleaseId: second.releaseId });
		expect(aAgain.revision).not.toEqual(a.revision);
		expect(await verifyLocalDeploymentReleasePublished(firstIntent)).toBeNull();
		await expect(switchLocalDeploymentActiveRelease(secondIntent)).rejects.toThrow("代际已变化");
	});

	it("只留下 Stop 前的意图，且闭包外软链禁止续跑发布", async () => {
		const { releaseRootDirectoryPath, execution } = await prepareTestReleaseRoot();
		const node = join(releaseRootDirectoryPath, "fixture-node");
		await writeFile(node, "本例仅验证发布指针");
		const release = await makeTestRelease(releaseRootDirectoryPath, node, "A");
		const directory = await execution("stopped");
		const assertMayWrite = vi
			.fn(allowed)
			.mockImplementationOnce(allowed)
			.mockImplementationOnce(() => {
				throw new Error("Stop");
			});
		const input = {
			releaseRootDirectoryPath,
			assertMayWrite,
			executionDirectory: directory,
			releaseId: release.releaseId,
			expected: null,
		};
		await expect(switchLocalDeploymentActiveRelease(input)).rejects.toThrow("Stop");
		expect(JSON.parse(await readFile(join(directory, "release-publish-intent.json"), "utf8"))).toHaveProperty(
			"next.releaseId",
			release.releaseId,
		);
		expect(await readLocalDeploymentActiveRelease(releaseRootDirectoryPath)).toBeNull();
		const currentSeal = await verifyLocalDeploymentRelease(releaseRootDirectoryPath, release.releaseId);
		await symlink(node, join(currentSeal.releaseDirectoryPath, "node_modules", "foreign"));
		await expect(verifyLocalDeploymentRelease(releaseRootDirectoryPath, release.releaseId)).rejects.toThrow(
			"越出发布闭包",
		);
	});

	it("CLI 桥连续使用旧入口，直到正在服务的候选得到独立接受", async () => {
		const { releaseRootDirectoryPath, execution } = await prepareTestReleaseRoot();
		const deploymentNodeBinaryPath = await realpath(process.execPath);
		const release = await makeTestRelease(releaseRootDirectoryPath, deploymentNodeBinaryPath, "NEW");
		const legacyEntrypointPath = join(releaseRootDirectoryPath, "legacy.mjs");
		await writeFile(legacyEntrypointPath, 'process.stdout.write("OLD");\n');
		const launcher = await prepareLocalDeploymentStableReleaseLauncher({
			releaseRootDirectoryPath,
			deploymentNodeBinaryPath,
			legacyEntrypointPath,
			launcherDirectoryPath: join(releaseRootDirectoryPath, "launcher's entry"),
		});
		const pointer = await switchLocalDeploymentActiveRelease({
			releaseRootDirectoryPath,
			executionDirectory: await execution("switch"),
			releaseId: release.releaseId,
			expected: null,
			assertMayWrite: allowed,
		});
		expect(await readLocalDeploymentAcceptedRelease(releaseRootDirectoryPath)).toBeNull();
		expect((await execute(launcher.cliLauncherPath)).stdout).toBe("OLD");
		const accepted = {
			releaseRootDirectoryPath,
			expected: pointer,
			observedEntrypointPath: legacyEntrypointPath,
			observedEntrypointSha256: release.entrypointSha256,
			observedNodeBinaryPath: deploymentNodeBinaryPath,
			assertMayWrite: allowed,
		};
		await expect(acceptLocalDeploymentActiveRelease(accepted)).rejects.toThrow("实际运行入口或 Node");
		const unit = await verifyLocalDeploymentRelease(releaseRootDirectoryPath, release.releaseId);
		await acceptLocalDeploymentActiveRelease({
			...accepted,
			observedEntrypointPath: join(unit.distributionDirectoryPath, "cli.js"),
		});
		expect((await execute(launcher.cliLauncherPath)).stdout).toBe("NEW");
	});

	it("同一 PID 时仅通过系统 boot 和原生进程代际证明换代", () => {
		const original = {
			processId: 7,
			nativeIdentity: { systemBootIdentity: "a", nativeProcessGenerationIdentity: "linux:42" },
		};
		expect(proveLocalDeploymentProcessChanged(original, { processId: 7 })).toBe(false);
		expect(proveLocalDeploymentProcessChanged(original, original)).toBe(false);
		expect(
			proveLocalDeploymentProcessChanged(original, {
				...original,
				nativeIdentity: { ...original.nativeIdentity, nativeProcessGenerationIdentity: "linux:43" },
			}),
		).toBe(true);
		expect(
			proveLocalDeploymentProcessChanged(original, {
				...original,
				nativeIdentity: { ...original.nativeIdentity, systemBootIdentity: "b" },
			}),
		).toBe(true);
	});

	it("回退的未知交接先读回，真实旧代健康和 CLI 采用后才确认", async () => {
		const { releaseRootDirectoryPath, execution } = await prepareTestReleaseRoot();
		const nodeBinaryPath = join(releaseRootDirectoryPath, "fixture-node");
		await writeFile(nodeBinaryPath, "本例以受保护执行者验证回退编排");
		const previous = await makeTestRelease(releaseRootDirectoryPath, nodeBinaryPath, "A");
		const current = await makeTestRelease(releaseRootDirectoryPath, nodeBinaryPath, "B");
		const operation = { releaseRootDirectoryPath, assertMayWrite: allowed };
		const a = await switchLocalDeploymentActiveRelease({
			...operation,
			executionDirectory: await execution("A"),
			expected: null,
			releaseId: previous.releaseId,
		});
		const b = await switchLocalDeploymentActiveRelease({
			...operation,
			executionDirectory: await execution("B"),
			expected: a,
			releaseId: current.releaseId,
		});
		const liveUnit = await verifyLocalDeploymentRelease(releaseRootDirectoryPath, current.releaseId);
		const previousUnit = await verifyLocalDeploymentRelease(releaseRootDirectoryPath, previous.releaseId);
		const originalRuntime = {
			runtimeHomeDirectoryPath: join(releaseRootDirectoryPath, "home"),
			runtimePort: 4321,
			processId: 7,
			nativeIdentity: { systemBootIdentity: "boot", nativeProcessGenerationIdentity: "linux:42" },
			launcherPath: join(releaseRootDirectoryPath, "stable-launcher"),
			entrypointPath: join(liveUnit.distributionDirectoryPath, "cli.js"),
			entrypointSha256: current.entrypointSha256,
			nodeBinaryPath,
		};
		await acceptLocalDeploymentActiveRelease({
			...operation,
			expected: b,
			observedEntrypointPath: originalRuntime.entrypointPath,
			observedEntrypointSha256: originalRuntime.entrypointSha256,
			observedNodeBinaryPath: nodeBinaryPath,
		});
		const input = {
			schemaVersion: 1 as const,
			rollbackId: "12345678-1234-4abc-8abc-1234567890ab",
			sourceDeploymentId: "abcdefab-cdef-4abc-8abc-abcdefabcdef",
			releaseRootDirectoryPath,
			active: b,
			originalRuntime,
			authorization: { sourceReference: "test:rollback", userRequestQuote: "只回退隔离实例" },
		};
		const directory = await execution("versioned-rollback-action");
		let live = originalRuntime;
		const checkAllSessionsPreservable = vi.fn(async () => false);
		const requestProtectedHandover = vi.fn(async () => {
			throw new Error("响应丢失");
		});
		const verifyRestoredRuntimeHealthAndSessionAcceptance = vi.fn(async (): Promise<void> => {
			throw new Error("接管待证");
		});
		const verifyInstalledCli = vi.fn(async () => undefined);
		const controls: Parameters<typeof executeLocalDeploymentVersionedRollback>[2] = {
			withTargetResourcesLocked: async (work) => await work(),
			assertMayWrite: allowed,
			assertStorageRollbackCompatible: async () => undefined,
			readVerifiedRuntime: async () => ({ status: "online", runtime: live }),
			checkAllSessionsPreservable,
			requestProtectedHandover,
			verifyRestoredRuntimeHealthAndSessionAcceptance,
			verifyInstalledCli,
		};
		expect(await executeLocalDeploymentVersionedRollback(directory, input, controls)).toMatchObject({
			status: "pending",
			phase: "preflight",
		});
		expect(await readLocalDeploymentActiveRelease(releaseRootDirectoryPath)).toEqual(b);
		checkAllSessionsPreservable.mockResolvedValue(true);
		await expect(executeLocalDeploymentVersionedRollback(directory, input, controls)).rejects.toThrow("响应丢失");
		expect(await readLocalDeploymentActiveRelease(releaseRootDirectoryPath)).toHaveProperty(
			"releaseId",
			previous.releaseId,
		);
		expect(await readLocalDeploymentAcceptedRelease(releaseRootDirectoryPath)).toEqual(b);
		expect(await executeLocalDeploymentVersionedRollback(directory, input, controls)).toMatchObject({
			status: "pending",
			phase: "handover_requested",
		});
		expect(requestProtectedHandover).toHaveBeenCalledTimes(1);
		live = {
			...originalRuntime,
			nativeIdentity: { ...originalRuntime.nativeIdentity, nativeProcessGenerationIdentity: "linux:43" },
			entrypointPath: join(previousUnit.distributionDirectoryPath, "cli.js"),
			entrypointSha256: previous.entrypointSha256,
		};
		await expect(executeLocalDeploymentVersionedRollback(directory, input, controls)).rejects.toThrow("接管待证");
		expect(await readLocalDeploymentAcceptedRelease(releaseRootDirectoryPath)).toEqual(b);
		verifyRestoredRuntimeHealthAndSessionAcceptance.mockResolvedValue(undefined);
		const receipt = await executeLocalDeploymentVersionedRollback(directory, input, controls);
		expect(receipt).toMatchObject({ status: "rolled_back", runtime: live });
		expect(await readLocalDeploymentAcceptedRelease(releaseRootDirectoryPath)).toHaveProperty(
			"releaseId",
			previous.releaseId,
		);
		expect(await executeLocalDeploymentVersionedRollback(directory, input, controls)).toEqual(receipt);
		expect(verifyInstalledCli).toHaveBeenCalledTimes(1);
	});
});

async function prepareRvFRollbackFixture(startingWith: "previous" | "candidate" | "offline") {
	const { releaseRootDirectoryPath, execution } = await prepareTestReleaseRoot();
	const nodeBinaryPath = join(releaseRootDirectoryPath, "fixture-node");
	await writeFile(nodeBinaryPath, "本例以受保护执行者验证真实回退编排");
	const previous = await makeTestRelease(releaseRootDirectoryPath, nodeBinaryPath, "A");
	const current = await makeTestRelease(releaseRootDirectoryPath, nodeBinaryPath, "B");
	const operation = { releaseRootDirectoryPath, assertMayWrite: allowed };
	const a = await switchLocalDeploymentActiveRelease({
		...operation,
		executionDirectory: await execution("publish-a"),
		expected: null,
		releaseId: previous.releaseId,
	});
	const firstUnit = await verifyLocalDeploymentRelease(releaseRootDirectoryPath, previous.releaseId);
	await acceptLocalDeploymentActiveRelease({
		...operation,
		expected: a,
		observedEntrypointPath: join(firstUnit.distributionDirectoryPath, "cli.js"),
		observedEntrypointSha256: previous.entrypointSha256,
		observedNodeBinaryPath: nodeBinaryPath,
	});
	const b = await switchLocalDeploymentActiveRelease({
		...operation,
		executionDirectory: await execution("publish-b"),
		expected: a,
		releaseId: current.releaseId,
	});
	const [currentUnit, previousUnit] = await Promise.all([
		verifyLocalDeploymentRelease(releaseRootDirectoryPath, current.releaseId),
		verifyLocalDeploymentRelease(releaseRootDirectoryPath, previous.releaseId),
	]);
	const target = {
		runtimeHomeDirectoryPath: join(releaseRootDirectoryPath, "home"),
		runtimePort: 4321,
		launcherPath: join(releaseRootDirectoryPath, "stable-launcher"),
	};
	const oldRuntime = {
		...target,
		processId: 7,
		nativeIdentity: { systemBootIdentity: "boot", nativeProcessGenerationIdentity: "linux:43" },
		entrypointPath: join(previousUnit.distributionDirectoryPath, "cli.js"),
		entrypointSha256: previous.entrypointSha256,
		nodeBinaryPath,
	};
	const candidateRuntime = {
		...oldRuntime,
		nativeIdentity: { ...oldRuntime.nativeIdentity, nativeProcessGenerationIdentity: "linux:42" },
		entrypointPath: join(currentUnit.distributionDirectoryPath, "cli.js"),
		entrypointSha256: current.entrypointSha256,
	};
	const originalRuntime =
		startingWith === "candidate" ? candidateRuntime : startingWith === "previous" ? oldRuntime : null;
	const offline = {
		status: "offline" as const,
		systemBootIdentity: "boot",
		listenerObservation: "connection_refused_and_no_listener" as const,
	};
	let live: Awaited<ReturnType<Parameters<typeof executeLocalDeploymentVersionedRollback>[2]["readVerifiedRuntime"]>> =
		originalRuntime ? { status: "online", runtime: originalRuntime } : offline;
	const input = {
		schemaVersion: 2 as const,
		rollbackId: "12345678-1234-4abc-8abc-1234567890ab",
		sourceDeploymentId: "abcdefab-cdef-4abc-8abc-abcdefabcdef",
		releaseRootDirectoryPath,
		active: b,
		priorAccepted: a,
		target,
		originalRuntime,
		authorization: { sourceReference: "test:rollback", userRequestQuote: "只回退隔离实例" },
	};
	const directory = await execution("versioned-rollback-action");
	const controls = {
		withTargetResourcesLocked: async <T>(work: () => Promise<T>) => await work(),
		assertMayWrite: vi.fn(async () => undefined),
		assertStorageRollbackCompatible: vi.fn(async () => undefined),
		assertSourcePublicationBinding: vi.fn(async () => undefined),
		readVerifiedRuntime: async () => live,
		checkAllSessionsPreservable: vi.fn(async () => true),
		requestProtectedHandover: vi.fn(async () => {
			throw new Error("禁止回退到不绑定代际的旧入口");
		}),
		requestGenerationBoundProtectedHandover: vi.fn(async () => undefined),
		startVerifiedOfflineRuntime: vi.fn(async () => undefined),
		verifyRestoredRuntimeHealthAndSessionAcceptance: vi.fn(async () => undefined),
		verifyInstalledCli: vi.fn(async () => undefined),
	};
	return {
		input,
		directory,
		controls,
		releaseRootDirectoryPath,
		a,
		b,
		offline,
		oldRuntime,
		selectOldRuntime: () => {
			live = { status: "online", runtime: oldRuntime };
		},
	};
}

describe("失败候选的版本化回退", () => {
	it("确证启动失败后先恢复前驱指针，再经绑定 launcher 启动、验收并回执", async () => {
		const fixture = await prepareRvFRollbackFixture("offline");
		const { input, directory, controls, a, releaseRootDirectoryPath, offline } = fixture;
		expect(await executeLocalDeploymentVersionedRollback(directory, input, controls)).toMatchObject({
			status: "pending",
			phase: "handover_requested",
		});
		const rolledBack = await readLocalDeploymentActiveRelease(releaseRootDirectoryPath);
		expect(rolledBack?.releaseId).toBe(a.releaseId);
		expect(controls.startVerifiedOfflineRuntime).toHaveBeenCalledExactlyOnceWith({
			rollbackId: input.rollbackId,
			activeRevision: rolledBack?.revision,
			observation: offline,
		});
		expect(await readLocalDeploymentAcceptedRelease(releaseRootDirectoryPath)).toEqual(a);
		fixture.selectOldRuntime();
		expect(await executeLocalDeploymentVersionedRollback(directory, input, controls)).toMatchObject({
			status: "rolled_back",
			transition: "offline_recovery",
			previousProcess: null,
			runtime: fixture.oldRuntime,
		});
		expect(await readLocalDeploymentAcceptedRelease(releaseRootDirectoryPath)).toEqual(rolledBack);
	});

	it("候选未接受且旧进程仍在线时恢复指针并验收原进程", async () => {
		const { input, directory, controls, a, oldRuntime, releaseRootDirectoryPath } =
			await prepareRvFRollbackFixture("previous");
		controls.checkAllSessionsPreservable.mockResolvedValue(false);
		expect(await executeLocalDeploymentVersionedRollback(directory, input, controls)).toMatchObject({
			status: "rolled_back",
			transition: "already_running_previous",
			runtime: oldRuntime,
		});
		expect(controls.checkAllSessionsPreservable).not.toHaveBeenCalled();
		expect(controls.requestGenerationBoundProtectedHandover).not.toHaveBeenCalled();
		expect(controls.startVerifiedOfflineRuntime).not.toHaveBeenCalled();
		expect(await readLocalDeploymentAcceptedRelease(releaseRootDirectoryPath)).toHaveProperty(
			"releaseId",
			a.releaseId,
		);
	});

	it("prepared 意图可安全继续，结果未知时只按代际绑定幂等入口提交", async () => {
		const fixture = await prepareRvFRollbackFixture("candidate");
		const { input, directory, controls, a, releaseRootDirectoryPath } = fixture;
		const intentPath = join(directory, "versioned-rollback-handover-intent.json");
		let shouldFailBeforeDispatch = true;
		controls.assertMayWrite.mockImplementation(async () => {
			const intent = await readFile(intentPath, "utf8")
				.then((text) => JSON.parse(text))
				.catch(() => null);
			if (shouldFailBeforeDispatch && intent?.dispatchBoundary === "prepared") throw new Error("派发前进程退出");
		});
		await expect(executeLocalDeploymentVersionedRollback(directory, input, controls)).rejects.toThrow(
			"派发前进程退出",
		);
		expect(controls.requestGenerationBoundProtectedHandover).not.toHaveBeenCalled();
		shouldFailBeforeDispatch = false;
		controls.requestGenerationBoundProtectedHandover.mockRejectedValueOnce(new Error("响应丢失"));
		await expect(executeLocalDeploymentVersionedRollback(directory, input, controls)).rejects.toThrow("响应丢失");
		expect(controls.requestGenerationBoundProtectedHandover).toHaveBeenCalledTimes(1);
		expect(await executeLocalDeploymentVersionedRollback(directory, input, controls)).toMatchObject({
			status: "pending",
		});
		expect(controls.requestGenerationBoundProtectedHandover).toHaveBeenCalledTimes(1);
		await executeLocalDeploymentVersionedRollback(directory, input, {
			...controls,
			readHandoverRetryEvidence: async () => "same_generation_idempotent",
		});
		expect(controls.requestGenerationBoundProtectedHandover).toHaveBeenCalledTimes(2);
		expect(controls.requestGenerationBoundProtectedHandover.mock.calls[1]).toEqual(
			controls.requestGenerationBoundProtectedHandover.mock.calls[0],
		);
		expect(await readLocalDeploymentAcceptedRelease(releaseRootDirectoryPath)).toEqual(a);
		fixture.selectOldRuntime();
		expect(await executeLocalDeploymentVersionedRollback(directory, input, controls)).toMatchObject({
			status: "rolled_back",
			transition: "online_handover",
		});
	});
});

it("已启用的 launcher 隔离旧入口及旧 Web 资产故障，且校验 Node 别名旁的真实 CLI 槽位", async () => {
	const { releaseRootDirectoryPath, execution } = await prepareTestReleaseRoot();
	const actualNode = await realpath(process.execPath);
	const bin = join(releaseRootDirectoryPath, "stable-bin");
	await mkdir(bin);
	const deploymentNodeBinaryPath = join(bin, "node");
	await symlink(actualNode, deploymentNodeBinaryPath);
	const legacyEntrypointPath = join(releaseRootDirectoryPath, "legacy.mjs");
	await writeFile(legacyEntrypointPath, 'process.stdout.write("0.9.0");\n');
	const binding = {
		releaseRootDirectoryPath,
		launcherDirectoryPath: join(releaseRootDirectoryPath, "stable-launcher"),
		deploymentNodeBinaryPath,
		legacyEntrypointPath,
	};
	const launcher = await prepareLocalDeploymentStableReleaseLauncher(binding);
	expect(launcher.deploymentNodeBinaryPath).toBe(actualNode);
	expect(launcher.cliInstallationPath).toBe(join(bin, "kanban"));
	await symlink(launcher.cliLauncherPath, launcher.cliInstallationPath);
	const previous = await makeTestRelease(releaseRootDirectoryPath, actualNode, "1.0.0");
	const current = await makeTestRelease(releaseRootDirectoryPath, actualNode, "2.0.0");
	const operation = { releaseRootDirectoryPath, assertMayWrite: allowed };
	const a = await switchLocalDeploymentActiveRelease({
		...operation,
		executionDirectory: await execution("publish-old"),
		expected: null,
		releaseId: previous.releaseId,
	});
	const b = await switchLocalDeploymentActiveRelease({
		...operation,
		executionDirectory: await execution("publish-new"),
		expected: a,
		releaseId: current.releaseId,
	});
	const unit = await verifyLocalDeploymentRelease(releaseRootDirectoryPath, current.releaseId);
	await acceptLocalDeploymentActiveRelease({
		...operation,
		expected: b,
		observedEntrypointPath: join(unit.distributionDirectoryPath, "cli.js"),
		observedEntrypointSha256: current.entrypointSha256,
		observedNodeBinaryPath: actualNode,
	});
	await unlink(legacyEntrypointPath);
	await rename(
		join(releaseRootDirectoryPath, "releases", previous.releaseId),
		join(releaseRootDirectoryPath, "retired"),
	);
	expect(await verifyLocalDeploymentInstalledReleaseLaunchers(binding, launcher.serviceCommandPrefix)).toEqual(
		launcher,
	);
	const cli = await execute(launcher.cliLauncherPath);
	expect(cli.stdout).toBe("2.0.0");
	expect(cli.stderr).toBe("");
	const service = await execute(actualNode, [launcher.launcherPath, "serve"]);
	expect(service.stdout).toBe("2.0.0");
	expect(service.stderr).toContain("Previous release Web assets unavailable");
	await writeFile(join(unit.distributionDirectoryPath, "cli.js"), 'process.stdout.write("damaged");\n');
	await expect(execute(actualNode, [launcher.launcherPath, "serve"])).rejects.toThrow("Invalid release entrypoint");
});
