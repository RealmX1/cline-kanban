import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	readCanaryStructuredOutcome,
	selectNewestCrossScopeConclusiveReceipt,
	shouldRecordConclusiveReceiptOutcome,
	tryReuseSharedValidationReceiptForSubstep,
} from "../../scripts/run-resource-gated-command";
import {
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
	recordSharedValidationReceipt,
	resolveDependencyScopeForSuite,
	SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR,
	SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR,
} from "../../src/validation-cache/shared-validation-receipt-store";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR,
	CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR,
	CANARY_OUTCOME_FILE_ENV_VAR,
	formatCleanTreeBaselineFingerprint,
	runCommandWithInvokingRepositoryMutationCanary,
} from "../git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary";
import { HOST_TEST_RESOURCE_GATE_ENV_VAR } from "../utilities/host-test-resource-concurrency-gate";

const createdDirs: string[] = [];

afterEach(() => {
	while (createdDirs.length > 0) {
		const dir = createdDirs.pop();
		if (dir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("run-resource-gated-command 共享收据与 canary 结构化闭环回归", () => {
	it("selectNewestCrossScopeConclusiveReceipt 按 Date.parse 毫秒合并跨作用域结论，支持不同时区/格式与 corrupted 阻断", () => {
		const winner = selectNewestCrossScopeConclusiveReceipt([
			{
				subtreeScope: "web-ui-subtree",
				status: "passed",
				// +08:00 等价于 10:00:00Z（字符串字典序 "18:00" > "10:05"，必须用 Date.parse 比较）
				concludedAtIso: "2026-12-12T18:00:00+08:00",
				receiptPath: "/tmp/sub-passed.json",
			},
			{
				subtreeScope: "full-tree",
				status: "failed",
				concludedAtIso: "2026-12-12T10:05:00.000Z",
				receiptPath: "/tmp/full-failed.json",
			},
		]);
		expect(winner?.status).toBe("failed");
		expect(winner?.subtreeScope).toBe("full-tree");

		// 同时间戳时 failed 严格优先（fail-closed）
		const tieWinner = selectNewestCrossScopeConclusiveReceipt([
			{
				subtreeScope: "web-ui-subtree",
				status: "passed",
				concludedAtIso: "2026-12-12T10:05:00Z",
				receiptPath: "/tmp/sub-passed.json",
			},
			{
				subtreeScope: "full-tree",
				status: "failed",
				concludedAtIso: "2026-12-12T10:05:00.000Z",
				receiptPath: "/tmp/full-failed.json",
			},
		]);
		expect(tieWinner?.status).toBe("failed");

		// 任一作用域 corrupted 立即 fail-closed 阻断
		const corruptedWinner = selectNewestCrossScopeConclusiveReceipt([
			{
				subtreeScope: "web-ui-subtree",
				status: "passed",
				concludedAtIso: "2026-12-12T10:05:00.000Z",
				receiptPath: "/tmp/sub-passed.json",
			},
			{
				subtreeScope: "full-tree",
				status: "corrupted",
				concludedAtMs: 0,
				receiptPath: "/tmp/full-corrupted.json",
			},
		]);
		expect(corruptedWinner?.status).toBe("corrupted");
	});

	it("tryReuseSharedValidationReceiptForSubstep 在 full-tree 有更新 failed 或损坏收据时均拒绝复用旧 web-ui-subtree passed", async () => {
		const gitFixture = createIsolatedGitTestWorkspaceFixture();
		const repo = gitFixture.createNonBareRepository({ repositoryDirectoryName: "cross-scope-web-test" });
		const root = repo.repositoryPath;
		const storeRoot = mkdtempSync(join(tmpdir(), "kanban-receipt-cross-scope-store-"));
		createdDirs.push(storeRoot);

		const writeRepoFile = (relPath: string, content: string): void => {
			const fullPath = join(root, relPath);
			mkdirSync(dirname(fullPath), { recursive: true });
			writeFileSync(fullPath, content);
		};
		writeRepoFile("package.json", JSON.stringify({ name: "mini", version: "1.0.0" }));
		writeRepoFile("package-lock.json", JSON.stringify({ name: "mini", lockfileVersion: 3 }));
		writeRepoFile("web-ui/package.json", JSON.stringify({ name: "mini-web", version: "1.0.0" }));
		writeRepoFile("web-ui/package-lock.json", JSON.stringify({ name: "mini-web", lockfileVersion: 3 }));
		writeRepoFile("web-ui/tsconfig.json", JSON.stringify({ compilerOptions: { paths: {} } }));
		writeRepoFile("web-ui/src/app.ts", "export const v = 1;\n");
		repo.runGit(["add", "."]);
		repo.runGit(["commit", "-m", "init"]);

		// 显式开启共享收据开关，确保本用例在全量/列车/本地部署注入 KANBAN_SHARED_VALIDATION_RECEIPTS=off 的外层环境下也稳定通过
		const env: NodeJS.ProcessEnv = {
			...process.env,
			[SHARED_VALIDATION_RECEIPT_STORE_DIR_ENV_VAR]: storeRoot,
			[SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR]: "on",
		};

		await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-12T08:00:00.000Z",
			concludedAtIso: "2026-12-12T08:00:05.000Z",
			producerKind: "manual-check",
		});

		// 仅有 web-ui-subtree passed 时允许复用
		expect(
			await tryReuseSharedValidationReceiptForSubstep({
				suiteScope: "web:test",
				repositoryRootPath: root,
				extraArgs: [],
				env,
			}),
		).toBe(true);

		// 1) 在 full-tree 作用域记录损坏收据（先记录后破坏 JSON）-> 必须 fail-closed 拒绝复用
		const fullReceipt = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-12T08:00:10.000Z",
			concludedAtIso: "2026-12-12T08:00:15.000Z",
			producerKind: "manual-check",
		});
		writeFileSync(fullReceipt.receiptPath, "{corrupted-json", "utf8");
		expect(
			await tryReuseSharedValidationReceiptForSubstep({
				suiteScope: "web:test",
				repositoryRootPath: root,
				extraArgs: [],
				env,
			}),
		).toBe(false);

		// 2) T1 full-tree failed + T2 web-ui-subtree passed + T3 full-tree corrupted -> 必须 fail-closed 拒绝复用（不降回 T1 误让 T2 胜出）
		rmSync(fullReceipt.receiptPath, { force: true });
		await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "",
			stderrContent: "old-fail\n",
			startedAtIso: "2026-12-12T07:50:00.000Z",
			concludedAtIso: "2026-12-12T07:50:05.000Z",
			producerKind: "manual-check",
		});
		const t3CorruptedFull = await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "",
			stderrContent: "t3-fail\n",
			startedAtIso: "2026-12-12T08:05:00.000Z",
			concludedAtIso: "2026-12-12T08:05:05.000Z",
			producerKind: "manual-check",
		});
		writeFileSync(t3CorruptedFull.receiptPath, "{corrupted-t3", "utf8");
		expect(
			await tryReuseSharedValidationReceiptForSubstep({
				suiteScope: "web:test",
				repositoryRootPath: root,
				extraArgs: [],
				env,
			}),
		).toBe(false);

		// 清理 T3 损坏记录后写入更新的 full-tree failed 收据 -> 同样阻断复用
		rmSync(t3CorruptedFull.receiptPath, { force: true });
		await recordSharedValidationReceipt({
			storeRootDirectory: storeRoot,
			repositoryPath: root,
			subtreeScope: "full-tree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "",
			stderrContent: "failed\n",
			startedAtIso: "2026-12-12T08:01:00.000Z",
			concludedAtIso: "2026-12-12T08:01:05.000Z",
			producerKind: "manual-check",
		});

		expect(
			await tryReuseSharedValidationReceiptForSubstep({
				suiteScope: "web:test",
				repositoryRootPath: root,
				extraArgs: [],
				env,
			}),
		).toBe(false);

		// 3) typecheck / root-tests 环境指纹绑定 web-ui/node_modules/.package-lock.json
		expect(resolveDependencyScopeForSuite("typecheck")).toBe("web");
		expect(resolveDependencyScopeForSuite("root-tests")).toBe("web");
		const envBeforeWebModules = computeValidationRuntimeEnvironment(root, {
			dependencyScope: resolveDependencyScopeForSuite("typecheck"),
		});
		writeRepoFile("web-ui/node_modules/.package-lock.json", JSON.stringify({ lockfileVersion: 3, packages: {} }));
		const envAfterWebModules = computeValidationRuntimeEnvironment(root, {
			dependencyScope: resolveDependencyScopeForSuite("typecheck"),
		});
		expect(envAfterWebModules.environmentKeySha256).not.toBe(envBeforeWebModules.environmentKeySha256);
	});

	it("canary 在获槽后校验干净树指纹并结构化上报 SIGKILL / spawnError，以及 CLI outcome 读写闭环", async () => {
		const gitFixture = createIsolatedGitTestWorkspaceFixture();
		const repo = gitFixture.createNonBareRepository({ repositoryDirectoryName: "canary-structured-outcome" });
		const root = repo.repositoryPath;
		writeFileSync(join(root, "a.txt"), "v1\n");
		repo.runGit(["add", "."]);
		repo.runGit(["commit", "-m", "init"]);

		const cleanSnapshot = captureCleanCandidateTreeSnapshot(root);
		const cleanEnvKey = computeValidationRuntimeEnvironment(root, {
			dependencyScope: resolveDependencyScopeForSuite("root-tests"),
		}).environmentKeySha256;
		const prevGate = process.env[HOST_TEST_RESOURCE_GATE_ENV_VAR];
		const prevExpected = process.env[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR];
		const prevExpectedEnvKey = process.env[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR];
		const outcomeDir = mkdtempSync(join(tmpdir(), "kanban-canary-outcome-"));
		createdDirs.push(outcomeDir);
		try {
			process.env[HOST_TEST_RESOURCE_GATE_ENV_VAR] = "off";
			process.env[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR] =
				formatCleanTreeBaselineFingerprint(cleanSnapshot);
			process.env[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR] = cleanEnvKey;

			// 1. 正常通过且输出包含 invoking-repository-mutation-canary 字符串：无漂移且获槽前后均匹配
			const passResult = await runCommandWithInvokingRepositoryMutationCanary({
				invokingDirectoryPath: root,
				command: process.execPath,
				arguments: ["-e", 'console.log("invoking-repository-mutation-canary.integration.test.ts passed")'],
			});
			expect(passResult.exitCode).toBe(0);
			expect(passResult.spawnError).toBe(false);
			expect(passResult.mutationCategories).toEqual([]);
			expect(passResult.postSlotBaselineMatched).toBe(true);
			expect(passResult.postExecBaselineMatched).toBe(true);

			// 2. 子进程被 SIGKILL 终止：originalChildSignal 精确保留为 SIGKILL，不视为确定性质量失败
			const killedResult = await runCommandWithInvokingRepositoryMutationCanary({
				invokingDirectoryPath: root,
				command: process.execPath,
				arguments: ["-e", 'process.kill(process.pid, "SIGKILL")'],
			});
			expect(killedResult.originalChildSignal).toBe("SIGKILL");
			expect(
				shouldRecordConclusiveReceiptOutcome({
					exitCode: killedResult.originalChildExitCode,
					signal: killedResult.originalChildSignal,
					suiteScope: "root-tests",
					spawnError: killedResult.spawnError,
				}),
			).toBeNull();

			// 3. 获槽前候选取反（模拟排队期间切换候选）：postSlotBaselineMatched 必须为 false
			process.env[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR] = "0".repeat(64);
			const driftResult = await runCommandWithInvokingRepositoryMutationCanary({
				invokingDirectoryPath: root,
				command: process.execPath,
				arguments: ["-e", "process.exit(0)"],
			});
			expect(driftResult.postSlotBaselineMatched).toBe(false);
			expect(driftResult.postExecBaselineMatched).toBe(false);
			expect(driftResult).toMatchObject({ exitCode: 2, originalChildExitCode: null });

			// 3b. 获槽后依赖环境指纹漂移（即使树指纹一致）：postSlotBaselineMatched 必须为 false
			process.env[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR] =
				formatCleanTreeBaselineFingerprint(cleanSnapshot);
			process.env[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR] = "f".repeat(64);
			const envDriftResult = await runCommandWithInvokingRepositoryMutationCanary({
				invokingDirectoryPath: root,
				command: process.execPath,
				arguments: ["-e", "process.exit(0)"],
			});
			expect(envDriftResult.postSlotBaselineMatched).toBe(false);
			expect(envDriftResult.postExecBaselineMatched).toBe(false);
			expect(envDriftResult).toMatchObject({ exitCode: 2, originalChildExitCode: null });
			process.env[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR] = cleanEnvKey;

			// 4. 启动不存在的命令：spawnError 精确为 true
			const spawnFailResult = await runCommandWithInvokingRepositoryMutationCanary({
				invokingDirectoryPath: root,
				command: join(outcomeDir, "non-existent-command-xyz"),
				arguments: [],
			});
			expect(spawnFailResult.spawnError).toBe(true);
			expect(
				shouldRecordConclusiveReceiptOutcome({
					exitCode: spawnFailResult.originalChildExitCode,
					signal: spawnFailResult.originalChildSignal,
					suiteScope: "root-tests",
					spawnError: spawnFailResult.spawnError,
				}),
			).toBeNull();

			// 5. CLI 端到端验证：runInvokingRepositoryMutationCanaryCommand 写入 outcome JSON，readCanaryStructuredOutcome 精确还原
			const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
			const canaryScriptPath = join(
				repoRoot,
				"test",
				"git-repository-mutation-safety",
				"run-test-projects-with-invoking-repository-mutation-canary.ts",
			);
			const tsxLoaderPath = createRequire(import.meta.url).resolve("tsx");
			const cliOutcomePath = join(outcomeDir, "cli-outcome.json");
			const cliRun = spawnSync(
				process.execPath,
				["--import", tsxLoaderPath, canaryScriptPath, "--", process.execPath, "-e", "process.exit(0)"],
				{
					cwd: root,
					env: gitFixture.createIsolatedChildProcessEnvironment({
						[HOST_TEST_RESOURCE_GATE_ENV_VAR]: "off",
						[CANARY_OUTCOME_FILE_ENV_VAR]: cliOutcomePath,
						[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR]: formatCleanTreeBaselineFingerprint(cleanSnapshot),
					}),
					encoding: "utf8",
				},
			);
			expect(cliRun.status, cliRun.stderr).toBe(0);
			const parsedOutcome = readCanaryStructuredOutcome(cliOutcomePath);
			expect(parsedOutcome).toEqual({
				exitCode: 0,
				originalChildExitCode: 0,
				originalChildSignal: null,
				spawnError: false,
				canaryDrifted: false,
				postSlotBaselineMatched: true,
				postExecBaselineMatched: true,
			});
		} finally {
			if (prevGate === undefined) delete process.env[HOST_TEST_RESOURCE_GATE_ENV_VAR];
			else process.env[HOST_TEST_RESOURCE_GATE_ENV_VAR] = prevGate;
			if (prevExpected === undefined) delete process.env[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR];
			else process.env[CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR] = prevExpected;
			if (prevExpectedEnvKey === undefined) delete process.env[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR];
			else process.env[CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR] = prevExpectedEnvKey;
		}
	});
});
