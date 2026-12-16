import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildSignedPackagedBrowserAcceptanceReceipt,
	evaluatePackagedBrowserAcceptanceReceiptReuse,
	evaluatePreBuildTrainReuseBySourceTree,
	type PackagedBrowserAcceptanceReceipt,
	verifyPackagedBrowserAcceptanceReceiptIntegrity,
} from "../../../src/core/packaged-browser-acceptance-receipt-contract";
import {
	buildIsolatedPackagedRuntimeEnvironment,
	evaluatePackagedBrowserSandboxGuard,
	parsePlaywrightJsonReportStrict,
	runOrReusePackagedBrowserAcceptance,
} from "../../../src/deployment/packaged-browser-acceptance-runner";
import {
	discoverAndEvaluatePackagedBrowserAcceptanceReuse,
	fingerprintPackagedDistributionForBrowserAcceptance,
	writePackagedBrowserAcceptanceReceipt,
} from "../../../src/validation-cache/packaged-browser-acceptance-receipt-store";

const tempDirectories: string[] = [];

afterEach(async () => {
	while (tempDirectories.length > 0) {
		const dir = tempDirectories.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirectories.push(dir);
	return dir;
}

function createSampleReceipt(
	overrides: {
		receiptId?: string;
		concludedAtIso?: string;
		osPlatform?: string;
		cpuArch?: string;
		nodeModulesAbi?: string;
		overallStatus?: "passed" | "failed" | "environment_blocked";
		layerAStatus?: "passed" | "failed" | "environment_blocked" | "reused" | "not_run";
		layerBStatus?: "passed" | "failed" | "environment_blocked" | "reused" | "headless_protocol_fallback" | "not_run";
		layerAPassedCount?: number;
		webUiRuntimeAssetsSha256?: string;
		runtimeDistributionSha256?: string;
		distributionSha256?: string;
		cliEntrypointSha256?: string;
		sourceIdentity?: { commitSha: string; treeOid: string; contentManifestSha256: string } | null;
		treeOid?: string;
		contentManifestSha256?: string;
		specFingerprintSha256?: string;
		layerBSpecFingerprintSha256?: string;
	} = {},
): PackagedBrowserAcceptanceReceipt {
	const overallStatus = overrides.overallStatus ?? "passed";
	const layerAStatus = overrides.layerAStatus ?? (overallStatus === "passed" ? "passed" : "failed");
	const layerBStatus = overrides.layerBStatus ?? (overallStatus === "passed" ? "passed" : "failed");
	const passedLive = layerBStatus === "passed" || layerBStatus === "reused";
	const specFp = overrides.specFingerprintSha256 ?? "d".repeat(64);
	return buildSignedPackagedBrowserAcceptanceReceipt({
		kind: "cline-kanban-packaged-browser-acceptance-receipt",
		schemaVersion: 1,
		receiptId: overrides.receiptId ?? "pba-test-1",
		sourceIdentity:
			overrides.sourceIdentity !== undefined
				? overrides.sourceIdentity
				: {
						commitSha: "1".repeat(40),
						treeOid: overrides.treeOid ?? "2".repeat(40),
						contentManifestSha256: overrides.contentManifestSha256 ?? "3".repeat(64),
					},
		artifactIdentity: {
			distributionSha256: overrides.distributionSha256 ?? "a".repeat(64),
			runtimeDistributionSha256: overrides.runtimeDistributionSha256 ?? "9".repeat(64),
			webUiRuntimeAssetsSha256: overrides.webUiRuntimeAssetsSha256 ?? "b".repeat(64),
			cliEntrypointSha256: overrides.cliEntrypointSha256 ?? "c".repeat(64),
			appVersion: "0.1.68",
		},
		producer: {
			producerKind: "mainline-test-train",
			producerRunId: "train-1",
			machineId: "m2-max",
			osPlatform: overrides.osPlatform ?? "darwin",
			cpuArch: overrides.cpuArch ?? "arm64",
			nodeVersion: "v22.23.4",
			nodeModulesAbi: overrides.nodeModulesAbi ?? "127",
			browserEngine: "chromium",
			browserVersion: "145.0.0.0",
			playwrightVersion: "1.58.2",
		},
		checks: {
			mockPackagedE2e: {
				status: layerAStatus,
				specFingerprintSha256: specFp,
				passedCount:
					overrides.layerAPassedCount ?? (layerAStatus === "passed" || layerAStatus === "reused" ? 5 : 0),
				failedCount: layerAStatus === "failed" ? 1 : 0,
				durationMs: 5000,
				diagnosticCode: layerAStatus === "failed" ? "react_runtime_error" : null,
				reusedFromReceiptId: layerAStatus === "reused" ? "origin-pass" : null,
			},
			isolatedRealRuntimeSmoke: {
				status: layerBStatus,
				specFingerprintSha256: overrides.layerBSpecFingerprintSha256 ?? specFp,
				durationMs: 4200,
				assertions: {
					assetsHealthy: passedLive,
					zeroErrorBoundary: passedLive,
					zeroPageErrors: passedLive,
					initialSnapshotLoaded: passedLive,
					liveDeltaUpdated: passedLive,
					postReloadLiveDeltaUpdated: passedLive,
				},
				diagnosticCode: layerBStatus === "failed" ? "realtime_update_failed" : null,
				reusedFromReceiptId: layerBStatus === "reused" ? "origin-pass" : null,
			},
		},
		overallStatus,
		failureSummary: overallStatus === "passed" ? null : "failed",
		startedAtIso: "2026-12-16T00:00:00.000Z",
		concludedAtIso: overrides.concludedAtIso ?? "2026-12-16T00:00:12.000Z",
	});
}

describe("packaged-browser-acceptance-receipt-contract & store", () => {
	it("校验回执内容哈希并在任意字段被篡改时 fail-closed 拒绝", () => {
		const valid = createSampleReceipt();
		expect(verifyPackagedBrowserAcceptanceReceiptIntegrity(valid).ok).toBe(true);

		const tampered = { ...valid, overallStatus: "failed" as const };
		const check = verifyPackagedBrowserAcceptanceReceiptIntegrity(tampered);
		expect(check.ok).toBe(false);
	});

	it("Layer A 跨平台复用，Layer B 仅同平台同 ABI 且允许不同 .map 路径但强制核对用例指纹，不误复用无头兜底", () => {
		const darwinReceipt = createSampleReceipt({
			receiptId: "darwin-pass",
			osPlatform: "darwin",
			cpuArch: "arm64",
			nodeModulesAbi: "127",
			distributionSha256: "a".repeat(64),
			runtimeDistributionSha256: "9".repeat(64),
		});
		const linuxTarget = {
			sourceIdentity: darwinReceipt.sourceIdentity,
			artifactIdentity: darwinReceipt.artifactIdentity,
			targetRuntimePlatform: { osPlatform: "linux", cpuArch: "x64", nodeModulesAbi: "127" },
			expectedSpecFingerprintSha256: "d".repeat(64),
		};

		const crossPlatform = evaluatePackagedBrowserAcceptanceReceiptReuse({
			rawCandidates: [{ raw: darwinReceipt, receiptPath: "/tmp/darwin.json" }],
			target: linuxTarget,
		});
		expect(crossPlatform.reusableLayerA?.receipt.receiptId).toBe("darwin-pass");
		expect(crossPlatform.reusableLayerB).toBeNull();

		// 同平台但不同输出目录（.map 路径不同导致 distributionSha256 不同，但 runtimeDistributionSha256 完全相同）：Layer B 仍可 0s 复用。
		const samePlatformDifferentMap = evaluatePackagedBrowserAcceptanceReceiptReuse({
			rawCandidates: [{ raw: darwinReceipt, receiptPath: "/tmp/darwin.json" }],
			target: {
				...linuxTarget,
				artifactIdentity: {
					...darwinReceipt.artifactIdentity,
					distributionSha256: "f".repeat(64),
				},
				targetRuntimePlatform: { osPlatform: "darwin", cpuArch: "arm64", nodeModulesAbi: "127" },
			},
		});
		expect(samePlatformDifferentMap.reusableLayerA?.receipt.receiptId).toBe("darwin-pass");
		expect(samePlatformDifferentMap.reusableLayerB?.receipt.receiptId).toBe("darwin-pass");

		// 用例指纹变动后，Layer A 与 Layer B 均必须失效，不得复用旧实测。
		const changedSpec = evaluatePackagedBrowserAcceptanceReceiptReuse({
			rawCandidates: [{ raw: darwinReceipt, receiptPath: "/tmp/darwin.json" }],
			target: {
				...linuxTarget,
				targetRuntimePlatform: { osPlatform: "darwin", cpuArch: "arm64", nodeModulesAbi: "127" },
				expectedSpecFingerprintSha256: "e".repeat(64),
			},
		});
		expect(changedSpec.reusableLayerA).toBeNull();
		expect(changedSpec.reusableLayerB).toBeNull();

		const headlessFallbackReceipt = createSampleReceipt({
			receiptId: "linux-headless-fallback",
			osPlatform: "linux",
			cpuArch: "x64",
			nodeModulesAbi: "127",
			layerAStatus: "reused",
			layerBStatus: "headless_protocol_fallback",
			overallStatus: "passed",
		});
		const fallbackReuse = evaluatePackagedBrowserAcceptanceReceiptReuse({
			rawCandidates: [{ raw: headlessFallbackReceipt, receiptPath: "/tmp/fallback.json" }],
			target: linuxTarget,
		});
		expect(fallbackReuse.reusableLayerA).toBeNull();
		expect(fallbackReuse.reusableLayerB).toBeNull();
	});

	it("阻断 T1 pass -> T2 fail -> T3 reused(T1) 反超，并确保脏树(sourceIdentity=null)新失败同样阻断旧绿灯", () => {
		const t1Pass = createSampleReceipt({
			receiptId: "t1-pass",
			concludedAtIso: "2026-12-16T00:01:00.000Z",
			overallStatus: "passed",
		});
		const t2FailDirtyTree = createSampleReceipt({
			receiptId: "t2-fail",
			concludedAtIso: "2026-12-16T00:02:00.000Z",
			sourceIdentity: null,
			overallStatus: "failed",
			layerAStatus: "failed",
			layerBStatus: "not_run",
		});
		const t3Reused = createSampleReceipt({
			receiptId: "t3-reused",
			concludedAtIso: "2026-12-16T00:03:00.000Z",
			overallStatus: "passed",
			layerAStatus: "reused",
			layerBStatus: "reused",
		});

		const evaluation = evaluatePackagedBrowserAcceptanceReceiptReuse({
			rawCandidates: [
				{ raw: t1Pass, receiptPath: "/tmp/t1.json" },
				{ raw: t2FailDirtyTree, receiptPath: "/tmp/t2.json" },
				{ raw: t3Reused, receiptPath: "/tmp/t3.json" },
			],
			target: {
				sourceIdentity: t1Pass.sourceIdentity,
				artifactIdentity: t1Pass.artifactIdentity,
				targetRuntimePlatform: { osPlatform: "darwin", cpuArch: "arm64", nodeModulesAbi: "127" },
				expectedSpecFingerprintSha256: "d".repeat(64),
			},
		});
		expect(evaluation.reusableLayerA).toBeNull();
		expect(evaluation.blockedLayerAByNewerFailure).toBe(true);
		expect(evaluation.hasUnresolvedBrowserFailureForArtifact).toBe(true);
	});

	it("干净源码树严禁复用脏树(sourceIdentity=null)回执，脱离源码树的独立产物包允许按精确产物摘要复用 CI/列车回执，并拒绝 passedCount=0 或整体失败回执", () => {
		const cleanTreePass = createSampleReceipt({ receiptId: "clean-pass" });
		const dirtyTreePass = createSampleReceipt({ receiptId: "dirty-pass", sourceIdentity: null });

		// 消费端拥有干净源码树时，绝不能复用脏树(sourceIdentity=null)回执。
		const cleanRejectsDirty = evaluatePackagedBrowserAcceptanceReceiptReuse({
			rawCandidates: [{ raw: dirtyTreePass, receiptPath: "/tmp/dirty.json" }],
			target: {
				sourceIdentity: cleanTreePass.sourceIdentity,
				artifactIdentity: cleanTreePass.artifactIdentity,
				targetRuntimePlatform: { osPlatform: "darwin", cpuArch: "arm64", nodeModulesAbi: "127" },
				expectedSpecFingerprintSha256: "d".repeat(64),
			},
		});
		expect(cleanRejectsDirty.reusableLayerA).toBeNull();
		expect(cleanRejectsDirty.reusableLayerB).toBeNull();

		// 脱离源码树的独立产物包（sourceIdentity=null）可通过精确产物摘要复用来自 CI/列车的可信回执。
		const standaloneReusesCi = evaluatePackagedBrowserAcceptanceReceiptReuse({
			rawCandidates: [{ raw: cleanTreePass, receiptPath: "/tmp/clean.json" }],
			target: {
				sourceIdentity: null,
				artifactIdentity: cleanTreePass.artifactIdentity,
				targetRuntimePlatform: { osPlatform: "darwin", cpuArch: "arm64", nodeModulesAbi: "127" },
				expectedSpecFingerprintSha256: "d".repeat(64),
			},
		});
		expect(standaloneReusesCi.reusableLayerA?.receipt.receiptId).toBe("clean-pass");
		expect(standaloneReusesCi.reusableLayerB?.receipt.receiptId).toBe("clean-pass");

		const zeroPassedReceipt = createSampleReceipt({ receiptId: "zero-pass", layerAPassedCount: 0 });
		const partialFailReceipt = createSampleReceipt({
			receiptId: "live-failed",
			overallStatus: "failed",
			layerAStatus: "passed",
			layerBStatus: "failed",
		});
		const strictEval = evaluatePackagedBrowserAcceptanceReceiptReuse({
			rawCandidates: [
				{ raw: zeroPassedReceipt, receiptPath: "/tmp/zero.json" },
				{ raw: partialFailReceipt, receiptPath: "/tmp/live-fail.json" },
			],
			target: {
				sourceIdentity: cleanTreePass.sourceIdentity,
				artifactIdentity: cleanTreePass.artifactIdentity,
				targetRuntimePlatform: { osPlatform: "darwin", cpuArch: "arm64", nodeModulesAbi: "127" },
				expectedSpecFingerprintSha256: "d".repeat(64),
			},
		});
		expect(strictEval.reusableLayerA).toBeNull();
		expect(strictEval.hasUnresolvedBrowserFailureForArtifact).toBe(true);
	});

	it("Playwright 报告解析严格拒绝跳过用例、用例数不足或报告缺失", () => {
		const skippedReport = JSON.stringify({ stats: { expected: 1, unexpected: 0, skipped: 4, flaky: 0 } });
		const skippedRes = parsePlaywrightJsonReportStrict({
			rawReportText: skippedReport,
			stdout: "",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			durationMs: 1000,
			layer: "mock",
			minExpectedTests: 5,
		});
		expect(skippedRes.passed).toBe(false);
		expect(skippedRes.failureSummary).toContain("跳过用例");

		const missingReport = parsePlaywrightJsonReportStrict({
			rawReportText: null,
			stdout: "{}",
			stderr: "",
			exitCode: 0,
			timedOut: false,
			durationMs: 1000,
			layer: "mock",
			minExpectedTests: 5,
		});
		expect(missingReport.passed).toBe(false);
	});

	it("runtimeDistributionSha256 与 webUiRuntimeAssetsSha256 排除 .map 噪声，但实际 JS 改 1 字节立即失效", async () => {
		const distDir = await makeTempDir("kanban-pba-fp-");
		await mkdir(join(distDir, "web-ui", "assets"), { recursive: true });
		await writeFile(join(distDir, "cli.js"), "console.log('cli');\n");
		await writeFile(join(distDir, "cli.js.map"), '{"version":3,"sources":["/dir/a"]}');
		await writeFile(join(distDir, "web-ui", "index.html"), "<html><script src='/assets/app.js'></script></html>");
		await writeFile(join(distDir, "web-ui", "assets", "app.js"), "console.log('v1');");
		await writeFile(join(distDir, "web-ui", "assets", "app.js.map"), '{"version":3,"sources":["/path/a"]}');

		const fp1 = await fingerprintPackagedDistributionForBrowserAcceptance(distDir, "0.1.68");

		// 仅改 .map：完整 distributionSha256 变化，但可执行产物摘要保持稳定。
		await writeFile(join(distDir, "cli.js.map"), '{"version":3,"sources":["/dir/b"]}');
		await writeFile(join(distDir, "web-ui", "assets", "app.js.map"), '{"version":3,"sources":["/path/b"]}');
		const fp2 = await fingerprintPackagedDistributionForBrowserAcceptance(distDir, "0.1.68");
		expect(fp2.webUiRuntimeAssetsSha256).toBe(fp1.webUiRuntimeAssetsSha256);
		expect(fp2.runtimeDistributionSha256).toBe(fp1.runtimeDistributionSha256);
		expect(fp2.distributionSha256).not.toBe(fp1.distributionSha256);

		// 改动实际 JS 1 个字节：两者立即失效。
		await writeFile(join(distDir, "web-ui", "assets", "app.js"), "console.log('v2');");
		const fp3 = await fingerprintPackagedDistributionForBrowserAcceptance(distDir, "0.1.68");
		expect(fp3.webUiRuntimeAssetsSha256).not.toBe(fp1.webUiRuntimeAssetsSha256);
		expect(fp3.runtimeDistributionSha256).not.toBe(fp1.runtimeDistributionSha256);
	});

	it("缺浏览器与受限沙箱返回 fail-closed 诊断码，外部 dist 不借用 cwd 源码身份", async () => {
		expect(evaluatePackagedBrowserSandboxGuard({ KANBAN_RVF_REVIEWER_SESSION: "1" }).allowed).toBe(false);
		expect(evaluatePackagedBrowserSandboxGuard({ CODEX_SANDBOX: "seatbelt" }).allowed).toBe(false);
		expect(evaluatePackagedBrowserSandboxGuard({ CODEX_SANDBOX_NETWORK_DISABLED: "1" }).allowed).toBe(false);

		const isolatedEnv = buildIsolatedPackagedRuntimeEnvironment({
			scratchRootDirectory: "/tmp/isolated-smoke",
			nodeBinaryPath: process.execPath,
		});
		expect(isolatedEnv.KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS).toBe("1");
		expect(isolatedEnv.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED).toBe("1");
		expect(isolatedEnv.KANBAN_QUOTA_CONTROL_PLANE_ROOT_FOR_TESTS).toContain("/tmp/isolated-smoke");
		expect(isolatedEnv.KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT).toContain("/tmp/isolated-smoke");
		expect(isolatedEnv.KANBAN_TASK_ID).toBeUndefined();
		expect(isolatedEnv.TMUX).toBeUndefined();

		const distDir = await makeTempDir("kanban-pba-missing-browser-dist-");
		const storeDir = await makeTempDir("kanban-pba-missing-browser-store-");
		await mkdir(join(distDir, "web-ui"), { recursive: true });
		await writeFile(join(distDir, "cli.js"), "// cli\n");
		await writeFile(join(distDir, "web-ui", "index.html"), "<html></html>");

		const result = await runOrReusePackagedBrowserAcceptance({
			distributionDirectoryPath: distDir,
			repoRootPath: process.cwd(),
			receiptStoreDirectory: storeDir,
			allowReuse: false,
			preflightOverride: async () => ({
				ok: false,
				diagnosticCode: "browser_binary_missing",
				message: "缺少 Chromium 二进制",
				playwrightVersion: "1.58.2",
				browserVersion: null,
			}),
		});

		expect(result.receipt.sourceIdentity).toBeNull();
		expect(result.receipt.overallStatus).toBe("environment_blocked");
		expect(result.receipt.checks.mockPackagedE2e.diagnosticCode).toBe("browser_binary_missing");
		expect(result.receipt.checks.isolatedRealRuntimeSmoke.diagnosticCode).toBe("browser_binary_missing");

		const reuseCheck = await discoverAndEvaluatePackagedBrowserAcceptanceReuse({
			artifactIdentity: result.receipt.artifactIdentity,
			sourceIdentity: null,
			expectedSpecFingerprintSha256: result.receipt.checks.mockPackagedE2e.specFingerprintSha256,
			storeDirectory: storeDir,
		});
		expect(reuseCheck.reusableLayerA).toBeNull();
		expect(reuseCheck.reusableLayerB).toBeNull();
	});

	it("支持写入并读取显式外部回执路径，以及列车构建前按源码树 0s 复用预检", async () => {
		const storeDir = await makeTempDir("kanban-pba-store-");
		const externalDir = await makeTempDir("kanban-pba-ext-");
		const externalPath = join(externalDir, "ci-receipt.json");
		const receipt = createSampleReceipt({
			osPlatform: process.platform,
			cpuArch: process.arch,
			nodeModulesAbi: process.versions.modules,
		});

		await writePackagedBrowserAcceptanceReceipt({
			receipt,
			storeDirectory: storeDir,
			explicitOutputPath: externalPath,
		});

		const reuse = await discoverAndEvaluatePackagedBrowserAcceptanceReuse({
			artifactIdentity: receipt.artifactIdentity,
			sourceIdentity: receipt.sourceIdentity,
			expectedSpecFingerprintSha256: receipt.checks.mockPackagedE2e.specFingerprintSha256,
			additionalReceiptFilePaths: [externalPath],
			storeDirectory: join(externalDir, "empty-local-store"),
		});
		expect(reuse.reusableLayerA?.receiptPath).toBe(externalPath);
		expect(reuse.reusableLayerB?.receiptPath).toBe(externalPath);

		expect(receipt.sourceIdentity).not.toBeNull();
		if (receipt.sourceIdentity) {
			const preBuildHit = evaluatePreBuildTrainReuseBySourceTree({
				rawCandidates: [{ raw: receipt, receiptPath: externalPath }],
				sourceIdentity: receipt.sourceIdentity,
				targetRuntimePlatform: {
					osPlatform: process.platform,
					cpuArch: process.arch,
					nodeModulesAbi: process.versions.modules,
				},
				expectedSpecFingerprintSha256: receipt.checks.mockPackagedE2e.specFingerprintSha256,
			});
			expect(preBuildHit?.receipt.receiptId).toBe(receipt.receiptId);

			// 若针对同产物出现了更新的脏树失败回执（sourceIdentity: null），列车构建前预检也必须阻断复用旧绿灯！
			const newerDirtyFailure = createSampleReceipt({
				receiptId: "dirty-artifact-fail",
				concludedAtIso: "2026-12-16T00:05:00.000Z",
				sourceIdentity: null,
				overallStatus: "failed",
				layerAStatus: "failed",
				layerBStatus: "not_run",
			});
			const blockedPreBuild = evaluatePreBuildTrainReuseBySourceTree({
				rawCandidates: [
					{ raw: receipt, receiptPath: externalPath },
					{ raw: newerDirtyFailure, receiptPath: "/tmp/dirty-fail.json" },
				],
				sourceIdentity: receipt.sourceIdentity,
				targetRuntimePlatform: {
					osPlatform: process.platform,
					cpuArch: process.arch,
					nodeModulesAbi: process.versions.modules,
				},
				expectedSpecFingerprintSha256: receipt.checks.mockPackagedE2e.specFingerprintSha256,
			});
			expect(blockedPreBuild).toBeNull();
		}
	});
});
