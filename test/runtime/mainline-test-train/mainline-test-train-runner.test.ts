import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	prepareIsolatedTrainWorktree,
	runMainlineTestTrain,
} from "../../../src/mainline-test-train/mainline-test-train-runner";
import {
	acquireMainlineTestTrainLock,
	readMainlineTrainWatermarks,
	reapOrphanTrainStageProcessGroupIfAlive,
	recordActiveTrainStageProcessGroupSync,
	resolveMainlineTestTrainRepoStateDirectory,
	writePlatformMainlineTrainWatermark,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	computeValidationRuntimeEnvironment,
	recordSharedValidationReceipt,
	resolveGitCommonDirectory,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

const PREPARER_SCRIPT_PATH = resolve(
	process.cwd(),
	".codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs",
);

describe("mainline-test-train-runner & local-redeployment receipt reuse", () => {
	const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];

	afterEach(() => {
		while (activeFixtures.length > 0) {
			activeFixtures.pop()?.cleanup();
		}
	});

	function createTrainRepoFixture() {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "mainline-test-train",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src", "core"), { recursive: true });
		mkdirSync(join(root, "src", "server"), { recursive: true });
		mkdirSync(join(root, "web-ui", "src"), { recursive: true });

		writeFileSync(join(root, ".gitignore"), "node_modules\n");
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "train-mini", version: "1.0.0" }, null, 2));
		writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2));
		writeFileSync(
			join(root, "web-ui", "package.json"),
			JSON.stringify({ name: "web-mini", version: "1.0.0" }, null, 2),
		);
		writeFileSync(
			join(root, "web-ui", "package-lock.json"),
			JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2),
		);
		writeFileSync(
			join(root, "web-ui", "tsconfig.json"),
			JSON.stringify(
				{
					compilerOptions: {
						paths: {
							"@runtime-contract": ["../src/core/api-contract.ts"],
						},
					},
				},
				null,
				2,
			),
		);
		writeFileSync(join(root, "src", "core", "api-contract.ts"), 'export const CONTRACT_VERSION = "v1";\n');
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 1;\n");
		writeFileSync(
			join(root, "web-ui", "src", "index.ts"),
			'import { CONTRACT_VERSION } from "@runtime-contract";\nexport const ui = CONTRACT_VERSION;\n',
		);
		const commit1 = repo.commitAllRepositoryFilesAtDate({
			message: "initial main commit",
			authorAndCommitterIsoDate: "2026-12-10T01:00:00Z",
		});

		const stateRoot = join(fixture.fixtureRootDirectoryPath, "train-state");
		const receiptRoot = join(fixture.fixtureRootDirectoryPath, "receipt-store");
		return { fixture, repo, root, commit1, stateRoot, receiptRoot };
	}

	it("多提交合批推进平台水位、同提交 0 秒短路、纯后端新提交自动 0 秒复用 web-ui 子树收据且失败时不推进水位", async () => {
		const { repo, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const executedStages: string[] = [];

		// 1. 首趟列车在 commit1 全绿并推进水位
		const run1 = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				executedStages.push(`${commit1.slice(0, 7)}:${input.stage}`);
				return { exitCode: 0, stdout: `${input.stage} ok\n`, stderr: "", durationMs: 25 };
			},
		});
		expect(run1.outcome).toBe("passed");
		if (run1.outcome !== "passed") return;
		expect(run1.runRecord.targetCommitSha).toBe(commit1);
		expect(run1.watermarks.watermarksByPlatform[run1.runRecord.platformKey]?.lastGreenCommitSha).toBe(commit1);
		expect(executedStages).toHaveLength(5);

		// 2. 无新提交再次运行 → 全阶段 0 秒复用并判定 already_green
		executedStages.length = 0;
		const run2 = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				executedStages.push(input.stage);
				return { exitCode: 0, stdout: "should not run", stderr: "", durationMs: 1 };
			},
		});
		expect(run2.outcome).toBe("already_green");
		expect(executedStages).toEqual([]);

		// 3. 连续落地 2 个纯后端提交 → 单飞列车一次合批（batchedCommitShas.length === 2），
		// 且 web:test 0 秒复用 commit1 的 web-ui-subtree 收据（web:typecheck 保持 full-tree 重新执行）！
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 2;\n");
		const commit2 = repo.commitAllRepositoryFilesAtDate({
			message: "backend commit 2",
			authorAndCommitterIsoDate: "2026-12-10T01:05:00Z",
		});
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 3;\n");
		const commit3 = repo.commitAllRepositoryFilesAtDate({
			message: "backend commit 3",
			authorAndCommitterIsoDate: "2026-12-10T01:10:00Z",
		});

		const run3 = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				executedStages.push(input.stage);
				return { exitCode: 0, stdout: `${input.stage} ok\n`, stderr: "", durationMs: 30 };
			},
		});
		expect(run3.outcome).toBe("passed");
		if (run3.outcome !== "passed") return;
		expect(run3.runRecord.batchedCommitShas).toEqual([commit2, commit3]);
		expect(executedStages).toEqual(["typecheck", "web:typecheck", "lint", "root-tests"]);
		expect(run3.runRecord.stages.find((s) => s.stage === "web:typecheck")?.status).toBe("passed");
		expect(run3.runRecord.stages.find((s) => s.stage === "web:test")?.status).toBe("reused");
		expect(run3.watermarks.watermarksByPlatform[run3.runRecord.platformKey]?.lastGreenCommitSha).toBe(commit3);

		// 4. 新提交根测试失败 → 记录 failingTestFiles，且水位严格停留在 commit3（绝不前进）
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 4;\n");
		const commit4 = repo.commitAllRepositoryFilesAtDate({
			message: "broken backend commit 4",
			authorAndCommitterIsoDate: "2026-12-10T01:15:00Z",
		});
		const run4 = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				if (input.stage === "root-tests") {
					return {
						exitCode: 1,
						stdout: "test failed\n",
						stderr: "AssertionError\n",
						durationMs: 40,
						failingTestFiles: ["test/runtime/server/service.test.ts"],
					};
				}
				return { exitCode: 0, stdout: `${input.stage} ok\n`, stderr: "", durationMs: 10 };
			},
		});
		expect(run4.outcome).toBe("failed");
		if (run4.outcome !== "failed") return;
		expect(run4.runRecord.targetCommitSha).toBe(commit4);
		expect(run4.runRecord.failingTestFiles).toEqual(["test/runtime/server/service.test.ts"]);
		const persistedWatermarks = await readMainlineTrainWatermarks({
			gitCommonDirectory: resolveGitCommonDirectory(root),
			baseRef: "main",
			stateRootDirectory: stateRoot,
		});
		expect(persistedWatermarks?.watermarksByPlatform[run4.runRecord.platformKey]?.lastGreenCommitSha).toBe(commit3);
	});

	it("单飞锁阻止并发起第二趟列车；local-deploy preparer 密码学校验并 0 秒复用列车整树与子树收据", async () => {
		const { fixture, repo, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const gitCommonDirectory = resolveGitCommonDirectory(root);
		const runtimeEnv = computeValidationRuntimeEnvironment(root);

		// 1. 占用单飞锁时第二趟列车立即返回 already_running
		const heldLock = await acquireMainlineTestTrainLock({
			gitCommonDirectory,
			platformKey: runtimeEnv.platformKey,
			runId: "holder-run-1",
			stateRootDirectory: stateRoot,
		});
		expect(heldLock.acquired).toBe(true);
		const blockedRun = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
		});
		expect(blockedRun.outcome).toBe("already_running");
		if (heldLock.acquired) {
			await heldLock.release();
		}

		// 2. 运行列车为 commit1 产出全部共享收据
		const trainRun = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => ({
				exitCode: 0,
				stdout: `${input.stage} passed\n`,
				stderr: "",
				durationMs: 15,
			}),
		});
		expect(trainRun.outcome).toBe("passed");
		if (trainRun.outcome !== "passed") return;

		// 3. 用真实 prepare-source-validation-with-evidence-reuse.mjs --inspect-only 验证 commit1 全部 5 项 0 秒复用
		const outputDir1 = join(fixture.fixtureRootDirectoryPath, "deploy-val-1");
		const planPath = join(fixture.fixtureRootDirectoryPath, "validation-plan.json");
		const npmCli = join(resolve(process.execPath, ".."), "npm");
		writeFileSync(
			planPath,
			JSON.stringify(
				{
					schemaVersion: 1,
					commands: [
						{ name: "runtime-typecheck", argv: [npmCli, "run", "typecheck"] },
						{ name: "web-typecheck", argv: [npmCli, "run", "web:typecheck"] },
						{ name: "runtime-tests", argv: [npmCli, "run", "test"] },
						{ name: "web-tests", argv: [npmCli, "run", "web:test"] },
						{ name: "source-lint", argv: [npmCli, "run", "lint"] },
					],
				},
				null,
				2,
			),
		);

		const evidenceArgs = Object.values(trainRun.runRecord.receiptPaths).flatMap((receiptPath) => [
			"--source-validation-evidence-file-path",
			receiptPath,
		]);
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commit1,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outputDir1,
				"--validation-plan",
				planPath,
				"--inspect-only",
				...evidenceArgs,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);

		const report1 = JSON.parse(
			readFileSync(join(outputDir1, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as {
			sourceValidationCheckResults: Array<{ name: string; decision: string }>;
		};
		expect(report1.sourceValidationCheckResults).toHaveLength(5);
		for (const item of report1.sourceValidationCheckResults) {
			expect(item.decision).toBe("reused_source_evidence");
		}

		// 3b. 纯后端提交可 0 秒复用 web-tests 的 web-ui-subtree 收据（web-typecheck 绑定 full-tree 不误复用），
		// 且即使本地额外存在 packages/desktop/node_modules/.package-lock.json 也不破坏 root 与 web-ui 复用！
		mkdirSync(join(root, "packages", "desktop", "node_modules"), { recursive: true });
		writeFileSync(
			join(root, "packages", "desktop", "node_modules", ".package-lock.json"),
			'{"lockfileVersion":3,"desktopExtra":true}',
		);
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 99;\n");
		const backendOnlyCommit = repo.commitAllRepositoryFilesAtDate({
			message: "backend only for deploy subtree reuse",
			authorAndCommitterIsoDate: "2026-12-10T01:18:00Z",
		});
		const outputDirBackendOnly = join(fixture.fixtureRootDirectoryPath, "deploy-val-backend-only");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				backendOnlyCommit,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outputDirBackendOnly,
				"--validation-plan",
				planPath,
				"--inspect-only",
				...evidenceArgs,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportBackendOnly = JSON.parse(
			readFileSync(join(outputDirBackendOnly, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as {
			sourceValidationCheckResults: Array<{ name: string; decision: string }>;
		};
		const byName = new Map(reportBackendOnly.sourceValidationCheckResults.map((item) => [item.name, item.decision]));
		expect(byName.get("web-tests")).toBe("reused_source_evidence");
		expect(byName.get("web-typecheck")).not.toBe("reused_source_evidence");
		expect(byName.get("runtime-tests")).not.toBe("reused_source_evidence");
		unlinkSync(join(root, "packages", "desktop", "node_modules", ".package-lock.json"));

		// 3c. 同验证桶追加更新的 failed 收据后，即使显式只传旧 passed 收据路径，preparer 也必须 fail-closed 拒绝复用！
		// 使用相对当前墙钟的未来时间戳，确保严格晚于上一趟真实 runMainlineTestTrain 签发的时间戳，不随墙钟漂移。
		const newerFailStartedMs = Date.now() + 60_000;
		await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: backendOnlyCommit,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "web test regressed\n",
			stderrContent: "AssertionError\n",
			startedAtIso: new Date(newerFailStartedMs).toISOString(),
			concludedAtIso: new Date(newerFailStartedMs + 5_000).toISOString(),
			producerKind: "mainline-test-train",
			producerRunId: "train-fail-override",
		});
		const outputDirAfterBucketFail = join(fixture.fixtureRootDirectoryPath, "deploy-val-bucket-fail");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				backendOnlyCommit,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outputDirAfterBucketFail,
				"--validation-plan",
				planPath,
				"--inspect-only",
				...evidenceArgs,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportAfterBucketFail = JSON.parse(
			readFileSync(join(outputDirAfterBucketFail, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as {
			sourceValidationCheckResults: Array<{ name: string; decision: string }>;
		};
		const webDecisionAfterFail = reportAfterBucketFail.sourceValidationCheckResults.find(
			(item) => item.name === "web-tests",
		)?.decision;
		expect(webDecisionAfterFail).not.toBe("reused_source_evidence");

		// 3d. 修改共享包装脚本 scripts/run-resource-gated-command.ts 后，web-tests 立即失活
		mkdirSync(join(root, "scripts"), { recursive: true });
		writeFileSync(join(root, "scripts", "run-resource-gated-command.ts"), "export const CHANGED = true;\n");
		const wrapperChangedCommit = repo.commitAllRepositoryFilesAtDate({
			message: "modify wrapper script",
			authorAndCommitterIsoDate: "2026-12-10T01:19:30Z",
		});
		const outputDirWrapperChanged = join(fixture.fixtureRootDirectoryPath, "deploy-val-wrapper-changed");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				wrapperChangedCommit,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outputDirWrapperChanged,
				"--validation-plan",
				planPath,
				"--inspect-only",
				...evidenceArgs,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportWrapperChanged = JSON.parse(
			readFileSync(join(outputDirWrapperChanged, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as {
			sourceValidationCheckResults: Array<{ name: string; decision: string }>;
		};
		for (const item of reportWrapperChanged.sourceValidationCheckResults) {
			expect(item.decision).not.toBe("reused_source_evidence");
		}

		// 4. 修改共享 @runtime-contract（不改 web-ui/）后，web:test 与 web:typecheck 不得误复用旧收据！
		writeFileSync(join(root, "src", "core", "api-contract.ts"), 'export const CONTRACT_VERSION = "v2";\n');
		const commit2 = repo.commitAllRepositoryFilesAtDate({
			message: "change shared contract",
			authorAndCommitterIsoDate: "2026-12-10T01:20:00Z",
		});
		const outputDir2 = join(fixture.fixtureRootDirectoryPath, "deploy-val-2");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commit2,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outputDir2,
				"--validation-plan",
				planPath,
				"--inspect-only",
				...evidenceArgs,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const report2 = JSON.parse(
			readFileSync(join(outputDir2, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as {
			sourceValidationCheckResults: Array<{ name: string; decision: string }>;
		};
		for (const item of report2.sourceValidationCheckResults) {
			expect(item.decision).not.toBe("reused_source_evidence");
		}

		// 5. 较新的失败共享收据（即便其 stdout/stderr 日志已被删）必须压过旧 passed 收据且输出 quality_validation_failed；
		//    同时伪造缺少 environmentKeySha256 的收据必须被 MJS 拒绝！
		const passedForCommit2 = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: commit2,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "lint passed earlier\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T01:21:00.000Z",
			concludedAtIso: "2026-12-10T01:21:05.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "train-pass-c2",
		});
		const failedForCommit2 = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: commit2,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "lint failed later\n",
			stderrContent: "biome error\n",
			startedAtIso: "2026-12-10T01:22:00.000Z",
			concludedAtIso: "2026-12-10T01:22:05.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "train-fail-c2",
		});
		// 删除失败收据日志，验证 MJS 仍按失败裁决，不允许洗白复用旧 passed
		unlinkSync(failedForCommit2.receipt.stdoutPath);
		unlinkSync(failedForCommit2.receipt.stderrPath);

		const lintOnlyPlanPath = join(fixture.fixtureRootDirectoryPath, "lint-only-plan.json");
		writeFileSync(
			lintOnlyPlanPath,
			JSON.stringify(
				{
					schemaVersion: 1,
					commands: [{ name: "source-lint", argv: [npmCli, "run", "lint"] }],
				},
				null,
				2,
			),
		);
		const outputDirFailedOverridesPassed = join(fixture.fixtureRootDirectoryPath, "deploy-val-failed-overrides");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commit2,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outputDirFailedOverridesPassed,
				"--validation-plan",
				lintOnlyPlanPath,
				"--inspect-only",
				"--source-validation-evidence-file-path",
				passedForCommit2.receiptPath,
				"--source-validation-evidence-file-path",
				failedForCommit2.receiptPath,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportFailedOverrides = JSON.parse(
			readFileSync(join(outputDirFailedOverridesPassed, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as {
			sourceValidationCheckResults: Array<{ name: string; decision: string }>;
		};
		expect(reportFailedOverrides.sourceValidationCheckResults[0]?.decision).toBe("quality_validation_failed");

		// 伪造缺少 environmentKeySha256 的收据必须被拒绝
		const forgedReceiptPath = join(fixture.fixtureRootDirectoryPath, "forged-no-env-key.json");
		const forgedObj = JSON.parse(readFileSync(passedForCommit2.receiptPath, "utf8")) as Record<string, unknown>;
		forgedObj.environment = {
			...(forgedObj.environment as Record<string, unknown>),
			environmentKeySha256: undefined,
		};
		writeFileSync(forgedReceiptPath, JSON.stringify(forgedObj, null, 2));
		const outputDirForged = join(fixture.fixtureRootDirectoryPath, "deploy-val-forged");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commit2,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outputDirForged,
				"--validation-plan",
				lintOnlyPlanPath,
				"--inspect-only",
				"--source-validation-evidence-file-path",
				forgedReceiptPath,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportForged = JSON.parse(
			readFileSync(join(outputDirForged, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as {
			sourceValidationCheckResults: Array<{ name: string; decision: string }>;
		};
		expect(reportForged.sourceValidationCheckResults[0]?.decision).toBe("missing_check");

		// 篡改 full-tree 收据的 subtreeFingerprint.targetFingerprintSha256 也必须被 MJS 自校验拒绝
		const tamperedTargetFpPath = join(fixture.fixtureRootDirectoryPath, "tampered-target-fp.json");
		const tamperedTargetObj = JSON.parse(readFileSync(passedForCommit2.receiptPath, "utf8")) as Record<
			string,
			unknown
		>;
		tamperedTargetObj.subtreeFingerprint = {
			...(tamperedTargetObj.subtreeFingerprint as Record<string, unknown>),
			targetFingerprintSha256: "e".repeat(64),
		};
		writeFileSync(tamperedTargetFpPath, JSON.stringify(tamperedTargetObj, null, 2));
		const outputDirTamperedFp = join(fixture.fixtureRootDirectoryPath, "deploy-val-tampered-fp");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commit2,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outputDirTamperedFp,
				"--validation-plan",
				lintOnlyPlanPath,
				"--inspect-only",
				"--source-validation-evidence-file-path",
				tamperedTargetFpPath,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportTamperedFp = JSON.parse(
			readFileSync(join(outputDirTamperedFp, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as {
			sourceValidationCheckResults: Array<{ name: string; decision: string }>;
		};
		expect(reportTamperedFp.sourceValidationCheckResults[0]?.decision).toBe("missing_check");
	});

	it("子集阶段运行绝不推进水位、锁内失败回调持有单飞锁、分平台水位文件互不覆盖且自动修复悬空 node_modules 软链", async () => {
		const { fixture, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const gitCommonDirectory = resolveGitCommonDirectory(root);

		// 1. 仅跑 lint 子集阶段通过 → 绝不可推进 lastGreenCommitSha
		const partialRun = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stages: ["lint"],
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async () => ({ exitCode: 0, stdout: "lint ok\n", stderr: "", durationMs: 5 }),
		});
		expect(partialRun.outcome).toBe("passed");
		const afterPartial = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: "main",
			stateRootDirectory: stateRoot,
		});
		expect(afterPartial?.watermarksByPlatform).toEqual({});

		// 2. 失败回调 onFailureInsideLock 必须在单飞锁仍被持有时运行
		let lockHeldDuringCallback = false;
		const failedRun = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				if (input.stage === "typecheck") {
					return { exitCode: 1, stdout: "", stderr: "TS2304", durationMs: 5 };
				}
				return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 };
			},
			onFailureInsideLock: async ({ runRecord }) => {
				const probe = await acquireMainlineTestTrainLock({
					gitCommonDirectory,
					platformKey: runRecord.platformKey,
					runId: "concurrent-probe",
					stateRootDirectory: stateRoot,
				});
				lockHeldDuringCallback = !probe.acquired;
				if (probe.acquired) await probe.release();
				return "/tmp/mock-triage-report.json";
			},
		});
		expect(failedRun.outcome).toBe("failed");
		expect(lockHeldDuringCallback).toBe(true);
		if (failedRun.outcome === "failed") {
			expect(failedRun.runRecord.triageReportPath).toBe("/tmp/mock-triage-report.json");
		}

		// 3. 不同平台水位写入独立槽位文件，聚合读取互不覆盖
		const dummyDigest = "a".repeat(64);
		await Promise.all([
			writePlatformMainlineTrainWatermark({
				gitCommonDirectory,
				baseRef: "main",
				platformKey: "darwin-arm64-node22",
				watermark: {
					platformKey: "darwin-arm64-node22",
					osPlatform: "darwin",
					cpuArch: "arm64",
					nodeVersion: "v22.23.4",
					environmentKeySha256: dummyDigest,
					lastGreenCommitSha: commit1,
					lastGreenTreeOid: commit1,
					lastGreenContentManifestSha256: dummyDigest,
					verifiedAtIso: "2026-12-10T02:00:00.000Z",
					trainRunId: "r-mac",
					receiptPaths: {},
				},
				latestRunId: "r-mac",
				updatedAtIso: "2026-12-10T02:00:00.000Z",
				stateRootDirectory: stateRoot,
			}),
			writePlatformMainlineTrainWatermark({
				gitCommonDirectory,
				baseRef: "main",
				platformKey: "linux-x64-node22",
				watermark: {
					platformKey: "linux-x64-node22",
					osPlatform: "linux",
					cpuArch: "x64",
					nodeVersion: "v22.23.4",
					environmentKeySha256: dummyDigest,
					lastGreenCommitSha: commit1,
					lastGreenTreeOid: commit1,
					lastGreenContentManifestSha256: dummyDigest,
					verifiedAtIso: "2026-12-10T02:01:00.000Z",
					trainRunId: "r-linux",
					receiptPaths: {},
				},
				latestRunId: "r-linux",
				updatedAtIso: "2026-12-10T02:01:00.000Z",
				stateRootDirectory: stateRoot,
			}),
		]);
		const aggregated = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: "main",
			stateRootDirectory: stateRoot,
		});
		expect(aggregated?.watermarksByPlatform["darwin-arm64-node22"]?.trainRunId).toBe("r-mac");
		expect(aggregated?.watermarksByPlatform["linux-x64-node22"]?.trainRunId).toBe("r-linux");

		// 4. 隔离 worktree 存在指向已删目录的悬空 node_modules 软链时，自动重建指向有效源 node_modules
		mkdirSync(join(root, "node_modules"), { recursive: true });
		writeFileSync(join(root, "node_modules", ".package-lock.json"), "{}");
		const healWtPath = join(fixture.fixtureRootDirectoryPath, "heal-wt");
		prepareIsolatedTrainWorktree({
			sourceRepositoryPath: root,
			gitCommonDirectory,
			worktreePath: healWtPath,
			targetCommitSha: commit1,
		});
		unlinkSync(join(healWtPath, "node_modules"));
		symlinkSync(join(fixture.fixtureRootDirectoryPath, "deleted-target-nm"), join(healWtPath, "node_modules"), "dir");
		expect(existsSync(join(healWtPath, "node_modules"))).toBe(false);
		prepareIsolatedTrainWorktree({
			sourceRepositoryPath: root,
			gitCommonDirectory,
			worktreePath: healWtPath,
			targetCommitSha: commit1,
		});
		expect(existsSync(join(healWtPath, "node_modules", ".package-lock.json"))).toBe(true);

		// 5. 分支名无碰撞：release/next 与 release_next 写入不同水位槽目录，互不覆盖
		await writePlatformMainlineTrainWatermark({
			gitCommonDirectory,
			baseRef: "release/next",
			platformKey: "darwin-arm64-node22",
			watermark: {
				platformKey: "darwin-arm64-node22",
				osPlatform: "darwin",
				cpuArch: "arm64",
				nodeVersion: "v22.23.4",
				environmentKeySha256: dummyDigest,
				lastGreenCommitSha: commit1,
				lastGreenTreeOid: commit1,
				lastGreenContentManifestSha256: dummyDigest,
				verifiedAtIso: "2026-12-10T02:05:00.000Z",
				trainRunId: "r-slash",
				receiptPaths: {},
			},
			latestRunId: "r-slash",
			updatedAtIso: "2026-12-10T02:05:00.000Z",
			stateRootDirectory: stateRoot,
		});
		await writePlatformMainlineTrainWatermark({
			gitCommonDirectory,
			baseRef: "release_next",
			platformKey: "darwin-arm64-node22",
			watermark: {
				platformKey: "darwin-arm64-node22",
				osPlatform: "darwin",
				cpuArch: "arm64",
				nodeVersion: "v22.23.4",
				environmentKeySha256: dummyDigest,
				lastGreenCommitSha: commit1,
				lastGreenTreeOid: commit1,
				lastGreenContentManifestSha256: dummyDigest,
				verifiedAtIso: "2026-12-10T02:06:00.000Z",
				trainRunId: "r-underscore",
				receiptPaths: {},
			},
			latestRunId: "r-underscore",
			updatedAtIso: "2026-12-10T02:06:00.000Z",
			stateRootDirectory: stateRoot,
		});
		const slashWm = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: "release/next",
			stateRootDirectory: stateRoot,
		});
		const underscoreWm = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: "release_next",
			stateRootDirectory: stateRoot,
		});
		expect(slashWm?.watermarksByPlatform["darwin-arm64-node22"]?.trainRunId).toBe("r-slash");
		expect(underscoreWm?.watermarksByPlatform["darwin-arm64-node22"]?.trainRunId).toBe("r-underscore");

		// 6. 阶段执行期间依赖元数据漂移（模拟主仓增量 npm install）：自动重跑一次，若再次漂移则 fail-closed 拒绝签发与推进水位
		const driftStateRoot = join(fixture.fixtureRootDirectoryPath, "drift-state");
		const driftReceiptRoot = join(fixture.fixtureRootDirectoryPath, "drift-receipts");
		let driftAttempts = 0;
		const driftRun = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: driftStateRoot,
			receiptStoreRootDirectory: driftReceiptRoot,
			stageExecutor: async (input) => {
				if (input.stage === "typecheck") {
					driftAttempts += 1;
					writeFileSync(
						join(root, "node_modules", ".package-lock.json"),
						JSON.stringify({ driftAttempt: driftAttempts }),
					);
				}
				return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 };
			},
		});
		expect(driftAttempts).toBe(2);
		expect(driftRun.outcome).toBe("failed");
		const driftWm = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: "main",
			stateRootDirectory: driftStateRoot,
		});
		expect(driftWm?.watermarksByPlatform).toEqual({});

		// 7. 跨阶段环境 A -> B -> A 往返漂移：即便收口回到 A，也严禁推进 A 的绿水位
		const bounceStateRoot = join(fixture.fixtureRootDirectoryPath, "bounce-state");
		const bounceReceiptRoot = join(fixture.fixtureRootDirectoryPath, "bounce-receipts");
		writeFileSync(join(root, "node_modules", ".package-lock.json"), JSON.stringify({ env: "A" }));
		let typecheckCalls = 0;
		const bounceRun = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: bounceStateRoot,
			receiptStoreRootDirectory: bounceReceiptRoot,
			stageExecutor: async (input) => {
				if (input.stage === "typecheck") {
					typecheckCalls += 1;
					if (typecheckCalls === 1) {
						// 首轮触发 A -> B 漂移，促使该阶段在 B 下重跑并通过
						writeFileSync(join(root, "node_modules", ".package-lock.json"), JSON.stringify({ env: "B" }));
					}
				} else if (input.stage === "lint") {
					// 后续阶段退回 A，模拟 A -> B -> A 往返
					writeFileSync(join(root, "node_modules", ".package-lock.json"), JSON.stringify({ env: "A" }));
				}
				return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 };
			},
		});
		expect(bounceRun.outcome).toBe("failed");
		const bounceWm = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: "main",
			stateRootDirectory: bounceStateRoot,
		});
		expect(bounceWm?.watermarksByPlatform).toEqual({});

		// 8. 当 web-ui 包含无法静态解析的动态导入时，已通过的 web:test 自动回退签发 full-tree 收据而非将列车判败
		const fallbackFixture = createTrainRepoFixture();
		writeFileSync(
			join(fallbackFixture.root, "web-ui", "src", "index.ts"),
			"export const load = (p: string) => import(p);\n",
		);
		fallbackFixture.repo.commitAllRepositoryFilesAtDate({
			message: "add dynamic import in web-ui",
			authorAndCommitterIsoDate: "2026-12-10T02:10:00Z",
		});
		const fallbackRun = await runMainlineTestTrain({
			repositoryPath: fallbackFixture.root,
			baseRef: "main",
			stateRootDirectory: fallbackFixture.stateRoot,
			receiptStoreRootDirectory: fallbackFixture.receiptRoot,
			stageExecutor: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 }),
		});
		expect(fallbackRun.outcome).toBe("passed");
		if (fallbackRun.outcome === "passed") {
			expect(fallbackRun.runRecord.receiptPaths["web:test"]).toBeTruthy();
		}
	});

	it("孤儿进程组回收在升级 SIGKILL 前二次核验启动时间，且 MJS 拦截缺 kind / null 结论损坏收据与语句块正则动态导入", async () => {
		const { fixture, repo, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const gitCommonDirectory = resolveGitCommonDirectory(root);
		const platformKey = "darwin-arm64-node22";

		// 1. P1-1: SIGTERM 等待期间原进程退出且 PGID 被无关进程复用 → 绝不发 SIGKILL，安全清理标记并返回 true
		recordActiveTrainStageProcessGroupSync({
			gitCommonDirectory,
			platformKey,
			runId: "orphan-reuse-test",
			pgid: process.pid,
			pid: process.pid,
			stateRootDirectory: stateRoot,
		});
		const locksDir = join(
			resolveMainlineTestTrainRepoStateDirectory({
				gitCommonDirectory,
				stateRootDirectory: stateRoot,
			}),
			"locks",
		);
		expect(existsSync(locksDir)).toBe(true);
		const signalsSentOnReuse: NodeJS.Signals[] = [];
		let leaderStartReadCount = 0;
		const originalStartTime = "Thu Dec 10 08:00:00 2026";
		// 覆写固定启动时间以便确定性模拟复用
		const recordActivePath = ((): string => {
			const activeFile = readdirSync(locksDir).find((name) => name.endsWith(".active-stage.json"));
			expect(activeFile).toBeTruthy();
			return join(locksDir, activeFile ?? "");
		})();
		writeFileSync(
			recordActivePath,
			JSON.stringify({
				pgid: 424242,
				pid: 424242,
				processStartedAt: originalStartTime,
				runId: "orphan-reuse-test",
				recordedAtIso: "2026-12-10T08:00:01.000Z",
			}),
		);
		const reapedOnReuse = await reapOrphanTrainStageProcessGroupIfAlive({
			gitCommonDirectory,
			platformKey,
			stateRootDirectory: stateRoot,
			testHooks: {
				isProcessGroupAlive: () => true,
				readProcessStartedAt: () => {
					leaderStartReadCount += 1;
					// 第一次（SIGTERM 前）匹配原进程；第二次（SIGKILL 升级前）已变成复用后的无关进程
					return leaderStartReadCount === 1 ? originalStartTime : "Thu Dec 10 08:00:05 2026";
				},
				sendSignalToProcessGroup: (_pgid, signal) => {
					signalsSentOnReuse.push(signal);
				},
				waitTimeoutMs: 15,
				pollIntervalMs: 5,
			},
		});
		expect(reapedOnReuse).toBe(true);
		expect(signalsSentOnReuse).toEqual(["SIGTERM"]);
		expect(existsSync(recordActivePath)).toBe(false);

		// 1b. SIGKILL 升级前无法读取 leader 启动时间（返回 null）→ fail-closed，绝不发 SIGKILL，保留标记返回 false
		writeFileSync(
			recordActivePath,
			JSON.stringify({
				pgid: 424242,
				pid: 424242,
				processStartedAt: originalStartTime,
				runId: "orphan-unverified-test",
				recordedAtIso: "2026-12-10T08:00:01.000Z",
			}),
		);
		const signalsSentOnUnverified: NodeJS.Signals[] = [];
		let unverifiedReadCount = 0;
		const reapedOnUnverified = await reapOrphanTrainStageProcessGroupIfAlive({
			gitCommonDirectory,
			platformKey,
			stateRootDirectory: stateRoot,
			testHooks: {
				isProcessGroupAlive: () => true,
				readProcessStartedAt: () => {
					unverifiedReadCount += 1;
					return unverifiedReadCount === 1 ? originalStartTime : null;
				},
				sendSignalToProcessGroup: (_pgid, signal) => {
					signalsSentOnUnverified.push(signal);
				},
				waitTimeoutMs: 15,
				pollIntervalMs: 5,
			},
		});
		expect(reapedOnUnverified).toBe(false);
		expect(signalsSentOnUnverified).toEqual(["SIGTERM"]);
		expect(existsSync(recordActivePath)).toBe(true);

		// 1c. SIGKILL 升级前启动时间仍匹配 → 升级发送 SIGKILL，组退出后清理标记返回 true
		const signalsSentOnEscalate: NodeJS.Signals[] = [];
		let alive = true;
		const reapedOnEscalate = await reapOrphanTrainStageProcessGroupIfAlive({
			gitCommonDirectory,
			platformKey,
			stateRootDirectory: stateRoot,
			testHooks: {
				isProcessGroupAlive: () => alive,
				readProcessStartedAt: () => originalStartTime,
				sendSignalToProcessGroup: (_pgid, signal) => {
					signalsSentOnEscalate.push(signal);
					if (signal === "SIGKILL") alive = false;
				},
				waitTimeoutMs: 15,
				pollIntervalMs: 5,
			},
		});
		expect(reapedOnEscalate).toBe(true);
		expect(signalsSentOnEscalate).toEqual(["SIGTERM", "SIGKILL"]);
		expect(existsSync(recordActivePath)).toBe(false);

		// 2. P1-3: MJS 在 failed -> passed -> 最新损坏收据（缺 kind / status+exitCode 均为 null）序列下，绝不返回中间 passed
		const npmCli = process.platform === "win32" ? "npm.cmd" : "npm";
		const lintPlanPath = join(fixture.fixtureRootDirectoryPath, "p13-lint-plan.json");
		writeFileSync(
			lintPlanPath,
			JSON.stringify({ schemaVersion: 1, commands: [{ name: "source-lint", argv: [npmCli, "run", "lint"] }] }),
		);
		await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: commit1,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "early failure\n",
			stderrContent: "err\n",
			startedAtIso: "2026-12-10T03:00:00.000Z",
			concludedAtIso: "2026-12-10T03:00:05.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "p13-early-fail",
		});
		const middlePassed = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: commit1,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "middle passed\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T03:01:00.000Z",
			concludedAtIso: "2026-12-10T03:01:05.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "p13-middle-pass",
		});
		const latestFailed = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: commit1,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "latest failed\n",
			stderrContent: "err\n",
			startedAtIso: "2026-12-10T03:02:00.000Z",
			concludedAtIso: "2026-12-10T03:02:05.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "p13-latest-fail",
		});
		const originalLatestRaw = readFileSync(latestFailed.receiptPath, "utf8");

		// 2a. 最新失败收据缺少 kind 字段
		const missingKindObj = JSON.parse(originalLatestRaw) as Record<string, unknown>;
		delete missingKindObj.kind;
		writeFileSync(latestFailed.receiptPath, JSON.stringify(missingKindObj, null, 2));
		const outMissingKind = join(fixture.fixtureRootDirectoryPath, "p13-out-missing-kind");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commit1,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outMissingKind,
				"--validation-plan",
				lintPlanPath,
				"--inspect-only",
				"--source-validation-evidence-file-path",
				middlePassed.receiptPath,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportMissingKind = JSON.parse(
			readFileSync(join(outMissingKind, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as { sourceValidationCheckResults: Array<{ decision: string }> };
		expect(reportMissingKind.sourceValidationCheckResults[0]?.decision).toBe("quality_validation_failed");

		// 2b. 最新失败收据 status 与 exitCode 均为 null
		const nullConclusionObj = JSON.parse(originalLatestRaw) as Record<string, unknown>;
		nullConclusionObj.status = null;
		nullConclusionObj.exitCode = null;
		writeFileSync(latestFailed.receiptPath, JSON.stringify(nullConclusionObj, null, 2));
		const outNullConclusion = join(fixture.fixtureRootDirectoryPath, "p13-out-null-conclusion");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commit1,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outNullConclusion,
				"--validation-plan",
				lintPlanPath,
				"--inspect-only",
				"--source-validation-evidence-file-path",
				middlePassed.receiptPath,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportNullConclusion = JSON.parse(
			readFileSync(join(outNullConclusion, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as { sourceValidationCheckResults: Array<{ decision: string }> };
		expect(reportNullConclusion.sourceValidationCheckResults[0]?.decision).toBe("quality_validation_failed");

		// 2c. 跨仓隔离：当同哈希桶内仅存在【另一仓库】的合法 failed 收据时，绝不得把当前仓库的有效 passed 改判为 failed
		const crossRepoBucketDir = join(
			receiptRoot,
			middlePassed.receipt.environment.environmentKeySha256,
			"typecheck",
			middlePassed.receipt.subtreeFingerprint.targetFingerprintSha256,
		);
		const typecheckPassed = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: commit1,
			subtreeScope: "full-tree",
			suiteScope: "typecheck",
			argv: ["npm", "run", "typecheck"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "typecheck ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T03:03:00.000Z",
			concludedAtIso: "2026-12-10T03:03:05.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "p13-cross-repo-pass",
		});
		const foreignRepoFailedObj = JSON.parse(readFileSync(typecheckPassed.receiptPath, "utf8")) as Record<
			string,
			unknown
		>;
		foreignRepoFailedObj.receiptId = "foreign-repo-failed";
		foreignRepoFailedObj.gitCommonDirectory = join(fixture.fixtureRootDirectoryPath, "other-repo", ".git");
		foreignRepoFailedObj.status = "failed";
		foreignRepoFailedObj.exitCode = 1;
		foreignRepoFailedObj.startedAtIso = "2026-12-10T03:03:10.000Z";
		foreignRepoFailedObj.concludedAtIso = "2026-12-10T03:03:15.000Z";
		writeFileSync(
			join(crossRepoBucketDir, "foreign-repo-failed.json"),
			JSON.stringify(foreignRepoFailedObj, null, 2),
		);
		const typecheckPlanPath = join(fixture.fixtureRootDirectoryPath, "p13-typecheck-plan.json");
		writeFileSync(
			typecheckPlanPath,
			JSON.stringify({
				schemaVersion: 1,
				commands: [{ name: "source-typecheck", argv: [npmCli, "run", "typecheck"] }],
			}),
		);
		const outCrossRepo = join(fixture.fixtureRootDirectoryPath, "p13-out-cross-repo");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commit1,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outCrossRepo,
				"--validation-plan",
				typecheckPlanPath,
				"--inspect-only",
				"--source-validation-evidence-file-path",
				typecheckPassed.receiptPath,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportCrossRepo = JSON.parse(
			readFileSync(join(outCrossRepo, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as { sourceValidationCheckResults: Array<{ decision: string }> };
		expect(reportCrossRepo.sourceValidationCheckResults[0]?.decision).toBe("reused_source_evidence");

		// 3. P1-2 (MJS): 先在干净的 commit1 上录一张基线 web-ui-subtree 收据；
		// 随后验证对象字面量除法后的导入必须被 MJS 追踪并在目标文件改动时失活，
		// 以及模板插值内 `if (x) {} /[}}]/u.test(x); return await import(specifier);` 必须让 MJS fail-closed 拒绝复用
		const baseCleanWebReceipt = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: commit1,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "web clean ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T03:03:30.000Z",
			concludedAtIso: "2026-12-10T03:03:35.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "p12-web-clean",
		});
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, "src", "shared-dep.ts"), "export const value = 3;\n");
		writeFileSync(
			join(root, "web-ui", "src", "index.ts"),
			'export async function calc() { return { valueOf: () => 12 } / (await import("../../src/shared-dep.ts")).value / 2; }\n',
		);
		const commitObjDiv = repo.commitAllRepositoryFilesAtDate({
			message: "add object-literal division dynamic import",
			authorAndCommitterIsoDate: "2026-12-10T03:04:00Z",
		});
		const webObjDivReceipt = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: commitObjDiv,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "web obj div ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T03:04:10.000Z",
			concludedAtIso: "2026-12-10T03:04:15.000Z",
			producerKind: "mainline-test-train",
			producerRunId: "p12-web-obj-div",
		});
		const webPlanPath = join(fixture.fixtureRootDirectoryPath, "p12-web-plan.json");
		writeFileSync(
			webPlanPath,
			JSON.stringify({
				schemaVersion: 1,
				commands: [{ name: "source-web-test", argv: [npmCli, "run", "web:test"] }],
			}),
		);
		// 在 commitObjDiv 本身可以 0s 复用
		const outObjDivHit = join(fixture.fixtureRootDirectoryPath, "p12-out-obj-div-hit");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commitObjDiv,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outObjDivHit,
				"--validation-plan",
				webPlanPath,
				"--inspect-only",
				"--source-validation-evidence-file-path",
				webObjDivReceipt.receiptPath,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportObjDivHit = JSON.parse(
			readFileSync(join(outObjDivHit, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as { sourceValidationCheckResults: Array<{ decision: string }> };
		expect(reportObjDivHit.sourceValidationCheckResults[0]?.decision).toBe("reused_source_evidence");

		// 仅修改被 `{ valueOf: () => 12 } / (await import(...))` 引用的 ../../src/shared-dep.ts → MJS 必须识别依赖变化并失活！
		writeFileSync(join(root, "src", "shared-dep.ts"), "export const value = 6;\n");
		const commitObjDivMutatedDep = repo.commitAllRepositoryFilesAtDate({
			message: "mutate shared dep referenced after object literal division",
			authorAndCommitterIsoDate: "2026-12-10T03:05:00Z",
		});
		const outObjDivMiss = join(fixture.fixtureRootDirectoryPath, "p12-out-obj-div-miss");
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commitObjDivMutatedDep,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outObjDivMiss,
				"--validation-plan",
				webPlanPath,
				"--inspect-only",
				"--source-validation-evidence-file-path",
				webObjDivReceipt.receiptPath,
			],
			{ env: fixture.createIsolatedChildProcessEnvironment() },
		);
		const reportObjDivMiss = JSON.parse(
			readFileSync(join(outObjDivMiss, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as { sourceValidationCheckResults: Array<{ decision: string }> };
		expect(reportObjDivMiss.sourceValidationCheckResults[0]?.decision).toBe("missing_check");

		// 构造 3 个合法 JS 边界提交（语句块正则、async function 表达式除法、x</[}]/u 比较运算正则），
		// 均按「假设漏掉动态导入」时的 subtreeTreeOid + sharedDependencyFilesDigestSha256 构造对齐收据，验证 MJS 全部 fail-closed 拒绝！
		const { createHash } = await import("node:crypto");
		const mjsDynamicImportBoundaryCases: Array<{ name: string; source: string; isoDate: string }> = [
			{
				name: "block-regex",
				isoDate: "2026-12-10T03:06:00Z",
				source: [
					"export async function run(x: boolean, specifier: string) {",
					`  const s = \`prefix $${"{(async () => { if (x) {} /[}}]/u.test(x); return await import(specifier); })()} suffix"}\`;`,
					"  return s;",
					"}",
					"",
				].join("\n"),
			},
			{
				name: "async-fn-expr-div",
				isoDate: "2026-12-10T03:07:00Z",
				source: [
					"export async function run(specifier: string) {",
					"  const n = async function () {} / (await import(specifier)).value / 2;",
					"  return n;",
					"}",
					"",
				].join("\n"),
			},
			{
				name: "less-than-regex",
				isoDate: "2026-12-10T03:08:00Z",
				source: [
					"export async function run(x: number, specifier: string) {",
					`  const s = \`prefix $${"{x</[}]/u.test(String(x)) ? await import(specifier) : null} suffix"}\`;`,
					"  return s;",
					"}",
					"",
				].join("\n"),
			},
		];
		for (const boundaryCase of mjsDynamicImportBoundaryCases) {
			writeFileSync(join(root, "web-ui", "src", "index.ts"), boundaryCase.source);
			const caseCommit = repo.commitAllRepositoryFilesAtDate({
				message: `add ${boundaryCase.name} dynamic import`,
				authorAndCommitterIsoDate: boundaryCase.isoDate,
			});
			const caseSubtreeOid = repo.runGit(["rev-parse", "--verify", `${caseCommit}^{tree}:web-ui`]).stdout.trim();
			const simulatedMissedTargetFp = createHash("sha256")
				.update(
					JSON.stringify({
						sharedDependencyFilesDigestSha256:
							baseCleanWebReceipt.receipt.subtreeFingerprint.sharedDependencyFilesDigestSha256,
						subtreeScope: "web-ui-subtree",
						subtreeTreeOid: caseSubtreeOid,
					}),
				)
				.digest("hex");
			const alignedReceiptPath = join(fixture.fixtureRootDirectoryPath, `aligned-${boundaryCase.name}-receipt.json`);
			const alignedObj = JSON.parse(readFileSync(baseCleanWebReceipt.receiptPath, "utf8")) as Record<
				string,
				unknown
			>;
			alignedObj.subtreeFingerprint = {
				...(alignedObj.subtreeFingerprint as Record<string, unknown>),
				subtreeTreeOid: caseSubtreeOid,
				targetFingerprintSha256: simulatedMissedTargetFp,
			};
			writeFileSync(alignedReceiptPath, JSON.stringify(alignedObj, null, 2));
			const outCase = join(fixture.fixtureRootDirectoryPath, `p12-out-${boundaryCase.name}`);
			execFileSync(
				process.execPath,
				[
					PREPARER_SCRIPT_PATH,
					"--source-checkout-path",
					root,
					"--candidate-source-commit",
					caseCommit,
					"--runtime-home-directory",
					fixture.isolatedHomeDirectoryPath,
					"--output-directory",
					outCase,
					"--validation-plan",
					webPlanPath,
					"--inspect-only",
					"--source-validation-evidence-file-path",
					alignedReceiptPath,
				],
				{ env: fixture.createIsolatedChildProcessEnvironment() },
			);
			const reportCase = JSON.parse(
				readFileSync(join(outCase, "source-validation-evidence-reuse-report.json"), "utf8"),
			) as { sourceValidationCheckResults: Array<{ decision: string }> };
			expect(reportCase.sourceValidationCheckResults[0]?.decision).toBe("missing_check");
		}
	});
});
