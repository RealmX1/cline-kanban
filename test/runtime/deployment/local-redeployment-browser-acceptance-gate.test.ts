import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	buildSignedPackagedBrowserAcceptanceReceipt,
	type PackagedBrowserAcceptanceReceipt,
	type PackagedBrowserAcceptanceSourceIdentity,
} from "../../../src/core/packaged-browser-acceptance-receipt-contract";
import { fingerprintLocalDeploymentDistribution } from "../../../src/deployment/local-deployment-distribution-manifest";
import {
	LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER,
	localDeploymentExecutionManifestSchema,
} from "../../../src/deployment/local-deployment-execution-contract";
import {
	LocalRedeploymentIdentityMismatch,
	LocalRedeploymentQualityFailure,
	localRedeploymentRequestSchema,
	localRedeploymentSha256,
} from "../../../src/deployment/local-redeployment-preparation";
import { extractLocalDeploymentManifestRequestFields } from "../../../src/deployment/local-redeployment-standard-execution";
import { smokeLocalRedeploymentPackagedRelease } from "../../../src/deployment/local-redeployment-validation";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function createFakePackagedDistribution() {
	const root = await mkdtemp(join(tmpdir(), "kanban-deploy-browser-gate-"));
	tempDirs.push(root);
	const distDir = join(root, "dist");
	await mkdir(join(distDir, "web-ui"), { recursive: true });
	const cliSource = [
		"const { createServer } = require('node:http');",
		"const { createHash } = require('node:crypto');",
		"const { readFileSync, writeFileSync } = require('node:fs');",
		"const { join } = require('node:path');",
		"const entrypointSha256 = createHash('sha256').update(readFileSync(__filename)).digest('hex');",
		"const runtimeHomeDirectoryPath = join(process.env.HOME, '.cline', 'kanban');",
		"writeFileSync(join(process.env.HOME, 'observed-env.json'), JSON.stringify({",
		"  quotaPollingDisabled: process.env.KANBAN_QUOTA_DISABLE_BACKGROUND_POLLING_FOR_TESTS,",
		"  claudeUsageDisabled: process.env.KANBAN_CLAUDE_ACCOUNT_USAGE_MONITOR_DISABLED,",
		"  quotaRoot: process.env.KANBAN_QUOTA_CONTROL_PLANE_ROOT_FOR_TESTS,",
		"  claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,",
		"}));",
		"const server = createServer((request, response) => {",
		"  if (request.url === '/') return response.end('<html><body>ok</body></html>');",
		"  const data = request.url.endsWith('getConfig') ? { detectedCommands: [] } : {",
		"    runtimeProcessId: process.pid, runtimeLoadedEntrypointSha256: entrypointSha256,",
		"    runtimeIdentity: { runtimeHomeDirectoryPath, runtimePort: server.address().port },",
		"    supportsBackgroundTaskCommandPresentation: true,",
		"  };",
		"  response.setHeader('content-type', 'application/json');",
		"  response.end(JSON.stringify({ result: { data } }));",
		"});",
		"server.listen(0, '127.0.0.1', () => process.stdout.write('Cline Kanban running at http://127.0.0.1:' + server.address().port + '\\n'));",
	].join("\n");
	await writeFile(join(distDir, "cli.js"), cliSource);
	await writeFile(join(distDir, "local-deployment-execution.js"), "process.exit(0);\n");
	await writeFile(join(distDir, "local-redeployment-source-validation-preparer.mjs"), "export const ok = true;\n");
	await writeFile(join(distDir, "web-ui", "index.html"), "<html><body>fake</body></html>");
	const fp = await fingerprintLocalDeploymentDistribution(distDir);
	return {
		root,
		distDir,
		target: {
			sourceCommit: "a".repeat(40),
			distributionSha256: fp.candidateDistributionSha256,
			entrypointSha256: localRedeploymentSha256(cliSource),
			nodeBinarySha256: localRedeploymentSha256(await readFile(process.execPath)),
			nodeBinaryPath: process.execPath,
			distributionDirectoryPath: distDir,
			installedDependencyMetadataSha256: "f".repeat(64),
		},
	};
}

function makeBrowserReceipt(
	distributionSha256: string,
	entrypointSha256: string,
	overallStatus: "passed" | "failed" | "environment_blocked",
	diagnosticCode: "react_runtime_error" | "browser_binary_missing" | null,
	sourceIdentity: PackagedBrowserAcceptanceSourceIdentity | null = null,
): PackagedBrowserAcceptanceReceipt {
	const ok = overallStatus === "passed";
	const specFp = "1".repeat(64);
	return buildSignedPackagedBrowserAcceptanceReceipt({
		kind: "cline-kanban-packaged-browser-acceptance-receipt",
		schemaVersion: 1,
		receiptId: `pba-gate-${overallStatus}`,
		sourceIdentity,
		artifactIdentity: {
			distributionSha256,
			runtimeDistributionSha256: "9".repeat(64),
			webUiRuntimeAssetsSha256: "e".repeat(64),
			cliEntrypointSha256: entrypointSha256,
			appVersion: "0.1.68",
		},
		producer: {
			producerKind: "local-redeployment",
			producerRunId: "exec-1",
			machineId: null,
			osPlatform: process.platform,
			cpuArch: process.arch,
			nodeVersion: process.version,
			nodeModulesAbi: process.versions.modules,
			browserEngine: "chromium",
			browserVersion: ok ? "145.0.0.0" : null,
			playwrightVersion: "1.58.2",
		},
		checks: {
			mockPackagedE2e: {
				status: overallStatus,
				specFingerprintSha256: specFp,
				passedCount: ok ? 5 : 0,
				failedCount: overallStatus === "failed" ? 5 : 0,
				durationMs: 5200,
				diagnosticCode,
				reusedFromReceiptId: null,
			},
			isolatedRealRuntimeSmoke: {
				status: overallStatus === "failed" ? "not_run" : overallStatus,
				specFingerprintSha256: specFp,
				durationMs: ok ? 4100 : 0,
				assertions: {
					assetsHealthy: ok,
					zeroErrorBoundary: ok,
					zeroPageErrors: ok,
					initialSnapshotLoaded: ok,
					liveDeltaUpdated: ok,
					postReloadLiveDeltaUpdated: ok,
				},
				diagnosticCode: overallStatus === "environment_blocked" ? diagnosticCode : null,
				reusedFromReceiptId: null,
			},
		},
		overallStatus,
		failureSummary: ok ? null : `simulated ${diagnosticCode ?? overallStatus}`,
		startedAtIso: "2026-12-16T00:00:00.000Z",
		concludedAtIso: "2026-12-16T00:00:09.000Z",
	});
}

describe("local-redeployment packaged browser acceptance gate", () => {
	it("部署请求携带新增浏览器回执路径与降级策略字段时，剥离后可通过执行清单 strict schema 校验", () => {
		const request = localRedeploymentRequestSchema.parse({
			schemaVersion: 1,
			executionId: "11111111-1111-4111-8111-111111111111",
			workspaceId: "cline-kanban",
			taskId: "22928",
			originatingTaskWorktreePath: "/tmp/worktree",
			sourceCheckoutPath: "/tmp/repo",
			candidateSourceCommit: "a".repeat(40),
			packagedBrowserAcceptanceEvidenceFilePaths: ["/tmp/ci-browser-receipt.json"],
			packagedBrowserAcceptancePolicy: { allowHeadlessProtocolFallbackWhenLayerAReused: true },
			deploymentNodeBinaryPath: "/usr/local/bin/node",
			distributionDirectoryPath: "/tmp/repo/dist",
			runtimeIdentity: {
				runtimeHomeDirectoryPath: "/tmp/home/.cline/kanban",
				runtimeHost: "127.0.0.1",
				runtimePort: 3484,
			},
			serviceLaunch: { command: ["/tmp/run-kanban"] },
			authorization: { sourceReference: "test", userRequestQuote: "deploy" },
		});

		const manifestFields = extractLocalDeploymentManifestRequestFields(request);
		const effectStages = new Set(["build_publication", "runtime_restart", "deployment_record"]);

		const manifest = localDeploymentExecutionManifestSchema.parse({
			...manifestFields,
			schemaVersion: 2,
			previousDeployedSourceCommit: null,
			previousDeploymentId: null,
			candidateDistributionDirectoryPath: "/tmp/exec/candidate-source-checkout/dist",
			candidateDistributionSha256: "b".repeat(64),
			runtimeBefore: null,
			runtimeStartingState: "verified_offline",
			runtimeStartingStateEvidenceFilePath: "/tmp/exec/runtime-starting-state-evidence.json",
			redeploymentRequestSha256: "c".repeat(64),
			stages: LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER.map((stage) => ({
				stage,
				command: ["/usr/local/bin/node", "/tmp/exec.mjs", stage],
				...(effectStages.has(stage)
					? { effectVerificationCommand: ["/usr/local/bin/node", "/tmp/exec.mjs", "verify", stage] }
					: {}),
			})),
		});
		expect(manifest.executionId).toBe(request.executionId);
	});

	it("浏览器验收命中 React #185 失败时抛 LocalRedeploymentQualityFailure 阻断发布切换且不写通过回执", async () => {
		const { root, target } = await createFakePackagedDistribution();
		const runner = vi.fn(async () => ({
			receipt: makeBrowserReceipt(
				target.distributionSha256,
				target.entrypointSha256,
				"failed",
				"react_runtime_error",
			),
			storeReceiptPath: join(root, "browser-fail.json"),
			explicitOutputPath: join(root, "packaged-browser-acceptance-receipt.json"),
			reusedLayerA: false,
			reusedLayerB: false,
		}));

		await expect(
			smokeLocalRedeploymentPackagedRelease(root, target, {
				browserAcceptance: {
					repoRootPath: process.cwd(),
					producerRunId: "exec-fail",
					receiptStoreDirectory: join(root, "receipt-store"),
					runner,
				},
			}),
		).rejects.toThrow(LocalRedeploymentQualityFailure);

		await expect(readFile(join(root, "packaged-release-smoke-receipt.json"), "utf8")).rejects.toThrow();
	});

	it("缺浏览器环境受阻（browser_binary_missing）时 fail-closed 阻断发布，绝不虚报通过", async () => {
		const { root, target } = await createFakePackagedDistribution();
		const runner = vi.fn(async () => ({
			receipt: makeBrowserReceipt(
				target.distributionSha256,
				target.entrypointSha256,
				"environment_blocked",
				"browser_binary_missing",
			),
			storeReceiptPath: join(root, "browser-blocked.json"),
			explicitOutputPath: join(root, "packaged-browser-acceptance-receipt.json"),
			reusedLayerA: false,
			reusedLayerB: false,
		}));

		await expect(
			smokeLocalRedeploymentPackagedRelease(root, target, {
				browserAcceptance: {
					repoRootPath: process.cwd(),
					producerRunId: "exec-blocked",
					receiptStoreDirectory: join(root, "receipt-store"),
					runner,
				},
			}),
		).rejects.toThrow(/browser_binary_missing/u);
	});

	it("浏览器验收回执绑定了其他 dist 摘要时抛 LocalRedeploymentIdentityMismatch 拒绝放行", async () => {
		const { root, target } = await createFakePackagedDistribution();
		const runner = vi.fn(async () => ({
			receipt: makeBrowserReceipt("0".repeat(64), target.entrypointSha256, "passed", null),
			storeReceiptPath: join(root, "browser-wrong-dist.json"),
			explicitOutputPath: join(root, "packaged-browser-acceptance-receipt.json"),
			reusedLayerA: true,
			reusedLayerB: true,
		}));

		await expect(
			smokeLocalRedeploymentPackagedRelease(root, target, {
				browserAcceptance: {
					repoRootPath: process.cwd(),
					producerRunId: "exec-mismatch",
					receiptStoreDirectory: join(root, "receipt-store"),
					runner,
				},
			}),
		).rejects.toThrow(LocalRedeploymentIdentityMismatch);
	});

	it("浏览器验收通过时写入回执并加固 Keychain 隔离，二次重入须核验浏览器回执真实存在且完整，被删后自动重跑", async () => {
		const { root, target } = await createFakePackagedDistribution();
		const explicitBrowserReceiptPath = join(root, "packaged-browser-acceptance-receipt.json");
		const receiptStoreDirectory = join(root, "receipt-store");
		const runner = vi.fn(async (options) => {
			const browserReceipt = makeBrowserReceipt(
				target.distributionSha256,
				target.entrypointSha256,
				"passed",
				null,
				options.sourceIdentityOverride ?? null,
			);
			await writeFile(explicitBrowserReceiptPath, JSON.stringify(browserReceipt, null, 2));
			return {
				receipt: browserReceipt,
				storeReceiptPath: explicitBrowserReceiptPath,
				explicitOutputPath: explicitBrowserReceiptPath,
				reusedLayerA: false,
				reusedLayerB: false,
			};
		});

		await smokeLocalRedeploymentPackagedRelease(root, target, {
			browserAcceptance: { repoRootPath: process.cwd(), producerRunId: "exec-pass", receiptStoreDirectory, runner },
		});
		expect(runner).toHaveBeenCalledTimes(1);

		const receipt = JSON.parse(await readFile(join(root, "packaged-release-smoke-receipt.json"), "utf8")) as {
			browserAcceptanceStatus: string;
			browserAcceptanceReceiptPath: string;
			originalOutputDirectoryPath: string;
		};
		expect(receipt.browserAcceptanceStatus).toBe("passed");
		expect(receipt.browserAcceptanceReceiptPath).toBe(explicitBrowserReceiptPath);

		// 验证隔离冒烟子进程注入了 Keychain / 配额 / 凭据隔离变量。
		const observedEnv = JSON.parse(
			await readFile(join(receipt.originalOutputDirectoryPath, "home", "observed-env.json"), "utf8"),
		) as Record<string, string>;
		expect(observedEnv.quotaPollingDisabled).toBe("1");
		expect(observedEnv.claudeUsageDisabled).toBe("1");
		expect(observedEnv.quotaRoot).toContain("quota-control-plane");
		expect(observedEnv.claudeConfigDir).toContain(".claude");

		// 浏览器回执完整存在时，二次进入 0s 复用不再重复调用 runner。
		await smokeLocalRedeploymentPackagedRelease(root, target, {
			browserAcceptance: { repoRootPath: process.cwd(), producerRunId: "exec-pass", receiptStoreDirectory, runner },
		});
		expect(runner).toHaveBeenCalledTimes(1);

		// 若指向的浏览器回执文件丢失或损坏，重入必须拒绝盲信旧冒烟回执并重新执行验收！
		await rm(explicitBrowserReceiptPath, { force: true });
		await smokeLocalRedeploymentPackagedRelease(root, target, {
			browserAcceptance: { repoRootPath: process.cwd(), producerRunId: "exec-pass", receiptStoreDirectory, runner },
		});
		expect(runner).toHaveBeenCalledTimes(2);
	});
});
