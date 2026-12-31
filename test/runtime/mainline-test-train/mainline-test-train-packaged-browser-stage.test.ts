import { existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSignedPackagedBrowserAcceptanceReceipt } from "../../../src/core/packaged-browser-acceptance-receipt-contract";
import { emptyIntegrationCounts } from "../../../src/mainline-test-train/integration-results";
import {
	hasCompleteBrowserEvidence,
	type MainlineTrainPackagedBrowserAcceptanceExecutor,
	type MainlineTrainStageExecutor,
	runMainlineTestTrain,
	TrainBuildFailure,
} from "../../../src/mainline-test-train/mainline-test-train-runner";
import { writePackagedBrowserAcceptanceReceipt } from "../../../src/validation-cache/packaged-browser-acceptance-receipt-store";
import { findActiveOptInRootTestEnvironmentVariables } from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

describe("mainline-test-train 第 6 阶段 packaged-browser-acceptance", { timeout: 60_000 }, () => {
	const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];

	afterEach(() => {
		while (activeFixtures.length > 0) activeFixtures.pop()?.cleanup();
	});

	function createTrainFixtureWithPackagedBrowserConfig() {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "mainline-train-packaged-browser",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src", "core"), { recursive: true });
		mkdirSync(join(root, "web-ui", "src"), { recursive: true });
		writeFileSync(join(root, ".gitignore"), "node_modules\n");
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "train-pba-mini", version: "1.0.0" }));
		writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
		writeFileSync(join(root, "web-ui", "package.json"), JSON.stringify({ name: "web-mini", version: "1.0.0" }));
		writeFileSync(join(root, "web-ui", "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
		writeFileSync(join(root, "web-ui", "playwright.packaged.config.ts"), "export default {};\n");
		writeFileSync(join(root, "src", "core", "api-contract.ts"), "export const V = 1;\n");
		writeFileSync(join(root, "web-ui", "src", "index.ts"), "export const ui = 1;\n");
		const commit1 = repo.commitAllRepositoryFilesAtDate({
			message: "initial commit",
			authorAndCommitterIsoDate: "2026-12-16T00:00:00Z",
		});
		const env = fixture.createIsolatedChildProcessEnvironment({}, { independentPtyHostLaunchIsExcluded: true });
		for (const key of findActiveOptInRootTestEnvironmentVariables(env)) delete env[key];
		return {
			root,
			commit1,
			env,
			stateRoot: join(fixture.fixtureRootDirectoryPath, "train-state"),
			receiptRoot: join(fixture.fixtureRootDirectoryPath, "receipt-store"),
			pbaReceiptRoot: join(fixture.fixtureRootDirectoryPath, "pba-receipt-store"),
		};
	}

	const passingStageExecutor: MainlineTrainStageExecutor = async () => ({
		exitCode: 0,
		stdout: "ok",
		stderr: "",
		durationMs: 10,
	});

	it.each([
		[new TrainBuildFailure("Vite 无法解析资源"), "failed"],
		[new Error("工具未启动"), "aborted"],
	] as const)("区分构建失败与基础设施中断 %s", async (error, expected) => {
		const ctx = createTrainFixtureWithPackagedBrowserConfig();
		const result = await runMainlineTestTrain({
			repositoryPath: ctx.root,
			env: ctx.env,
			stateRootDirectory: ctx.stateRoot,
			receiptStoreRootDirectory: ctx.receiptRoot,
			stageExecutor: passingStageExecutor,
			packagedBrowserAcceptanceExecutor: async () => {
				throw error;
			},
		});
		expect(result.outcome).toBe(expected);
		if ("runRecord" in result)
			expect(result.watermarks.latestRunIdByPlatform[result.runRecord.platformKey]).toBe(
				expected === "failed" ? result.runRecord.runId : undefined,
			);
	});
	it("浏览器验收环境不可用时在开跑前停下，不白跑前 5 阶段、不留失败记录；只跑其他阶段时不受影响", async () => {
		const ctx = createTrainFixtureWithPackagedBrowserConfig();
		const executedStages: string[] = [];
		const run = (stages?: ["typecheck"]) =>
			runMainlineTestTrain({
				repositoryPath: ctx.root,
				stateRootDirectory: ctx.stateRoot,
				receiptStoreRootDirectory: ctx.receiptRoot,
				packagedBrowserAcceptanceReceiptStoreDir: ctx.pbaReceiptRoot,
				env: ctx.env,
				stages,
				stageExecutor: async (input) => {
					executedStages.push(input.stage);
					return passingStageExecutor(input);
				},
			});

		expect(await run()).toMatchObject({
			outcome: "environment_blocked",
			targetCommitSha: ctx.commit1,
			missingHostTools: [{ tool: "chromium", reason: expect.any(String) }],
		});
		expect(executedStages).toEqual([]);
		expect(existsSync(ctx.receiptRoot)).toBe(false);

		expect((await run(["typecheck"])).outcome).not.toBe("environment_blocked");
		expect(executedStages).toEqual(["typecheck"]);
	});

	it("第 6 阶段失败时绝不推进平台水位，且回收工作树外临时构建目录、工作树零 dist 残留", async () => {
		const ctx = createTrainFixtureWithPackagedBrowserConfig();
		const stateLink = `${ctx.stateRoot}-link`;
		mkdirSync(ctx.stateRoot);
		symlinkSync(ctx.stateRoot, stateLink, "dir");
		let observedBuildDir = "";
		let observedWorktree = "";

		const failingBrowserExecutor: MainlineTrainPackagedBrowserAcceptanceExecutor = async (input) => {
			observedBuildDir = input.ephemeralBuildRootDirectory;
			observedWorktree = input.worktreePath;
			mkdirSync(input.ephemeralBuildRootDirectory, { recursive: true });
			writeFileSync(join(input.ephemeralBuildRootDirectory, "temp-artifact.txt"), "ephemeral");
			const receipt = buildSignedPackagedBrowserAcceptanceReceipt({
				kind: "cline-kanban-packaged-browser-acceptance-receipt",
				schemaVersion: 1,
				receiptId: "pba-train-fail",
				sourceIdentity: input.sourceIdentity,
				artifactIdentity: {
					distributionSha256: "1".repeat(64),
					runtimeDistributionSha256: "9".repeat(64),
					webUiRuntimeAssetsSha256: "2".repeat(64),
					cliEntrypointSha256: "3".repeat(64),
					appVersion: "1.0.0",
				},
				producer: {
					producerKind: "mainline-test-train",
					producerRunId: input.runId,
					machineId: null,
					osPlatform: process.platform,
					cpuArch: process.arch,
					nodeVersion: process.version,
					nodeModulesAbi: process.versions.modules,
					browserEngine: "chromium",
					browserVersion: "145.0.0.0",
					playwrightVersion: "1.58.2",
				},
				checks: {
					mockPackagedE2e: {
						status: "failed",
						specFingerprintSha256: "4".repeat(64),
						passedCount: 0,
						failedCount: 5,
						durationMs: 3200,
						diagnosticCode: "react_runtime_error",
						reusedFromReceiptId: null,
					},
					isolatedRealRuntimeSmoke: {
						status: "not_run",
						specFingerprintSha256: "4".repeat(64),
						durationMs: 0,
						assertions: {
							assetsHealthy: false,
							zeroErrorBoundary: false,
							zeroPageErrors: false,
							initialSnapshotLoaded: false,
							liveDeltaUpdated: false,
							postReloadLiveDeltaUpdated: false,
						},
						diagnosticCode: null,
						reusedFromReceiptId: null,
					},
				},
				overallStatus: "failed",
				failureSummary: "Minified React error #185",
				startedAtIso: "2026-12-16T00:00:00.000Z",
				concludedAtIso: "2026-12-16T00:00:04.000Z",
			});
			return {
				receipt,
				storeReceiptPath: join(ctx.pbaReceiptRoot, "fail.json"),
				explicitOutputPath: null,
				reusedLayerA: false,
				reusedLayerB: false,
			};
		};

		const result = await runMainlineTestTrain({
			repositoryPath: ctx.root,
			stateRootDirectory: stateLink,
			receiptStoreRootDirectory: ctx.receiptRoot,
			packagedBrowserAcceptanceReceiptStoreDir: ctx.pbaReceiptRoot,
			env: ctx.env,
			stageExecutor: passingStageExecutor,
			packagedBrowserAcceptanceExecutor: failingBrowserExecutor,
		});

		expect(result.outcome).toBe("failed");
		if ("runRecord" in result) {
			expect(Object.keys(result.watermarks.watermarksByPlatform)).toHaveLength(0);
			const browserStage = result.runRecord.stages.find((s) => s.stage === "packaged-browser-acceptance");
			expect(browserStage?.status).toBe("failed");
			expect(browserStage?.errorSummary).toContain("React error #185");
		}
		expect(observedBuildDir.startsWith(join(realpathSync(ctx.stateRoot), "/"))).toBe(true);
		expect(existsSync(observedBuildDir)).toBe(false);
		expect(existsSync(join(observedWorktree, "dist"))).toBe(false);
	});

	it("浏览器回执可复用，打包集成仍须每趟实跑，缺结果不能签绿", async () => {
		const ctx = createTrainFixtureWithPackagedBrowserConfig();
		let calls = 0;
		const retained: boolean[] = [];

		const browserExecutor: MainlineTrainPackagedBrowserAcceptanceExecutor = async (input) => {
			calls++;
			if (calls <= 2)
				input.onPackagedTests(
					{
						...emptyIntegrationCounts(),
						files: 12,
						executed: 25,
						passed: 25,
						expected: 25,
						missing: [],
						problems: [],
					},
					new Date().toISOString(),
				);
			const reused = calls > 1;
			const receipt = buildSignedPackagedBrowserAcceptanceReceipt({
				kind: "cline-kanban-packaged-browser-acceptance-receipt",
				schemaVersion: 1,
				receiptId: `pba-train-pass-${calls}`,
				sourceIdentity: input.sourceIdentity,
				artifactIdentity: {
					distributionSha256: "a".repeat(64),
					runtimeDistributionSha256: "9".repeat(64),
					webUiRuntimeAssetsSha256: "b".repeat(64),
					cliEntrypointSha256: "c".repeat(64),
					appVersion: "1.0.0",
				},
				producer: {
					producerKind: "mainline-test-train",
					producerRunId: input.runId,
					machineId: null,
					osPlatform: process.platform,
					cpuArch: process.arch,
					nodeVersion: process.version,
					nodeModulesAbi: process.versions.modules,
					browserEngine: "chromium",
					browserVersion: "145.0.0.0",
					playwrightVersion: "1.58.2",
				},
				checks: {
					mockPackagedE2e: {
						status: reused ? "reused" : "passed",
						specFingerprintSha256: "d".repeat(64),
						passedCount: 5,
						failedCount: 0,
						durationMs: reused ? 0 : 5000,
						diagnosticCode: null,
						reusedFromReceiptId: reused ? "pba-train-pass-1" : null,
					},
					isolatedRealRuntimeSmoke: {
						status: reused ? "reused" : "passed",
						specFingerprintSha256: "d".repeat(64),
						durationMs: reused ? 0 : 4000,
						assertions: {
							assetsHealthy: true,
							zeroErrorBoundary: true,
							zeroPageErrors: true,
							initialSnapshotLoaded: true,
							liveDeltaUpdated: true,
							postReloadLiveDeltaUpdated: true,
						},
						diagnosticCode: null,
						reusedFromReceiptId: reused ? "pba-train-pass-1" : null,
					},
				},
				overallStatus: "passed",
				failureSummary: null,
				startedAtIso: "2026-12-16T00:00:00.000Z",
				concludedAtIso: "2026-12-16T00:00:09.000Z",
			});
			// 稳定控制器需独立复读真实双层来源。只有复用声明或缺失持久原件不能判绿。
			const storeDirectory = join(ctx.pbaReceiptRoot, `isolated-${calls}`);
			const { storeReceiptPath } = await writePackagedBrowserAcceptanceReceipt({ receipt, storeDirectory });
			const verify = (path: string) =>
				hasCompleteBrowserEvidence(path, input.sourceIdentity, "d".repeat(64), storeDirectory, ctx.env);
			retained.push(await verify(storeReceiptPath), await verify(join(storeDirectory, "missing.json")));
			return {
				receipt,
				storeReceiptPath: join(ctx.pbaReceiptRoot, `pass-${calls}.json`),
				explicitOutputPath: null,
				reusedLayerA: reused,
				reusedLayerB: reused,
			};
		};

		const run = () =>
			runMainlineTestTrain({
				repositoryPath: ctx.root,
				stateRootDirectory: ctx.stateRoot,
				receiptStoreRootDirectory: ctx.receiptRoot,
				packagedBrowserAcceptanceReceiptStoreDir: ctx.pbaReceiptRoot,
				env: ctx.env,
				stageExecutor: passingStageExecutor,
				packagedBrowserAcceptanceExecutor: browserExecutor,
			});
		const run1 = await run();
		expect(run1.outcome).toBe("passed");
		if ("runRecord" in run1) {
			const watermark = Object.values(run1.watermarks.watermarksByPlatform)[0];
			expect(watermark?.lastGreenCommitSha).toBe(ctx.commit1);
			expect(watermark?.receiptPaths["packaged-browser-acceptance"]).toContain("pass-1.json");
		}

		const run2 = await run();
		expect(run2.outcome).toBe("passed");
		if ("runRecord" in run2)
			expect(run2.integrationTests).toMatchObject({ browserReused: true, packaged: { executed: 25 } });
		expect(retained).toEqual([true, false, false, false]);
		const missing = await run();
		expect(missing.outcome).toBe("aborted");
		if ("runRecord" in missing && "runRecord" in run2)
			expect(Object.values(missing.watermarks.watermarksByPlatform)[0]?.trainRunId).toBe(run2.runRecord.runId);
	});

	it("后批缺证保留先前确证的失败，但不继续归因或推进水位", async () => {
		const ctx = createTrainFixtureWithPackagedBrowserConfig();
		const file = "test/integration/duplicate-project-consolidation-packaged-runtime.integration.test.ts";
		const result = await runMainlineTestTrain({
			repositoryPath: ctx.root,
			stateRootDirectory: ctx.stateRoot,
			receiptStoreRootDirectory: ctx.receiptRoot,
			packagedBrowserAcceptanceReceiptStoreDir: ctx.pbaReceiptRoot,
			env: ctx.env,
			stageExecutor: passingStageExecutor,
			packagedBrowserAcceptanceExecutor: async (input) => {
				input.onPackagedTests(
					{
						...emptyIntegrationCounts(),
						expected: 25,
						files: 11,
						executed: 24,
						passed: 23,
						failed: 1,
						failingTestFiles: [file],
						missing: [],
						problems: ["后批缺报告"],
					},
					new Date().toISOString(),
				);
				throw new Error("不应继续验收");
			},
			onFailureInsideLock: async () => {
				throw new Error("缺证不得复验");
			},
		});
		expect(result).toMatchObject({ outcome: "failed", interrupted: true, runRecord: { failingTestFiles: [file] } });
		if ("runRecord" in result) {
			expect(Object.values(result.watermarks.watermarksByPlatform)).toHaveLength(0);
			expect(result.watermarks.latestRunIdByPlatform[result.runRecord.platformKey]).toBe(result.runRecord.runId);
		}
	});
});
