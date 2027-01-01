import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { trainProfile } from "../../../scripts/train-profile";
import { computeReverifySnapshotKey } from "../../../src/mainline-test-train/mainline-test-train-health-and-reverify";
import {
	defaultStageExecutor,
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
import { trainRetry } from "../../../src/mainline-test-train/train-supervision";
import {
	computeValidationRuntimeEnvironment,
	discoverReusableSharedValidationReceiptPathsForCandidate,
	findActiveOptInRootTestEnvironmentVariables,
	recordSharedValidationReceipt,
	resolveGitCommonDirectory,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR,
	CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR,
	CANARY_OUTCOME_FILE_ENV_VAR,
} from "../../git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary";
import {
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	STAGED_FULL_ROOT_TEST_PROJECTS,
} from "../../utilities/host-test-resource-concurrency-gate";

const PREPARER_SCRIPT_PATH = resolve(
	process.cwd(),
	".codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs",
);

// 单用例包含多组真实 Git 仓库/worktree 初始化与子进程分段验证，在负载下会超过默认 15s，按实测留出 60s 预算。
describe("mainline-test-train-runner & local-redeployment receipt reuse", { timeout: 60_000 }, () => {
	const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];

	afterEach(() => {
		while (activeFixtures.length > 0) activeFixtures.pop()?.cleanup();
	});

	function createTrainRepoFixture() {
		const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: "mainline-test-train" });
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src", "core"), { recursive: true });
		mkdirSync(join(root, "src", "server"), { recursive: true });
		mkdirSync(join(root, "web-ui", "src"), { recursive: true });

		writeFileSync(join(root, ".gitignore"), "node_modules\n");
		writeFileSync(join(root, "package.json"), JSON.stringify({ name: "train-mini", version: "1.0.0" }));
		writeFileSync(join(root, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
		writeFileSync(join(root, "web-ui", "package.json"), JSON.stringify({ name: "web-mini", version: "1.0.0" }));
		writeFileSync(join(root, "web-ui", "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }));
		writeFileSync(
			join(root, "web-ui", "vitest.config.ts"),
			'import { resolve } from "node:path";\nexport default { resolve: { alias: { "@runtime-contract": resolve(__dirname, "../src/core/api-contract.ts") } } };\n',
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
		return {
			fixture,
			repo,
			root,
			commit1,
			stateRoot: join(fixture.fixtureRootDirectoryPath, "train-state"),
			receiptRoot: join(fixture.fixtureRootDirectoryPath, "receipt-store"),
		};
	}

	// 部署进程会注入服务路径等变量，真实列车对未知开关拒签根测试收据。
	// 仅为模拟默认列车的临时仓库隔离这些开关，专项用例再显式注入。
	function defaultTrainEnv(fixture: IsolatedGitTestWorkspaceFixture) {
		const env = fixture.createIsolatedChildProcessEnvironment({}, { independentPtyHostLaunchIsExcluded: true });
		for (const key of findActiveOptInRootTestEnvironmentVariables(env)) delete env[key];
		return env;
	}

	function runPreparerInspect(
		fixture: IsolatedGitTestWorkspaceFixture,
		root: string,
		commit: string,
		planPath: string,
		evidencePaths: string[],
		outputName: string,
	): Array<{ name: string; decision: string }> {
		const outputDir = join(fixture.fixtureRootDirectoryPath, outputName);
		execFileSync(
			process.execPath,
			[
				PREPARER_SCRIPT_PATH,
				"--source-checkout-path",
				root,
				"--candidate-source-commit",
				commit,
				"--runtime-home-directory",
				fixture.isolatedHomeDirectoryPath,
				"--output-directory",
				outputDir,
				"--validation-plan",
				planPath,
				"--inspect-only",
				...evidencePaths.flatMap((p) => ["--source-validation-evidence-file-path", p]),
			],
			{ env: defaultTrainEnv(fixture) },
		);
		const report = JSON.parse(
			readFileSync(join(outputDir, "source-validation-evidence-reuse-report.json"), "utf8"),
		) as {
			sourceValidationCheckResults: Array<{ name: string; decision: string }>;
		};
		return report.sourceValidationCheckResults;
	}

	it("继承的旧部署目录不进入根测试，真正改变测试集合的开关仍禁止签发", async () => {
		for (const optIn of [false, true]) {
			const { fixture, root, stateRoot, receiptRoot } = createTrainRepoFixture();
			const env = {
				...defaultTrainEnv(fixture),
				KANBAN_COMMAND_EXECUTION_REVOCATION_FILE: "previous-execution",
				KANBAN_3484_SERVICE_RUNTIME_PORT: "3484",
				KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY: "previous-dist",
				...(optIn ? { RUN_PACKAGED_TESTS: "1" } : {}),
			};
			const result = await runMainlineTestTrain({
				repositoryPath: root,
				baseRef: "main",
				stages: ["root-tests"],
				stateRootDirectory: stateRoot,
				receiptStoreRootDirectory: receiptRoot,
				env,
				stageExecutor: async ({ env: child }) => {
					expect(child.KANBAN_COMMAND_EXECUTION_REVOCATION_FILE).toBeUndefined();
					expect(child.KANBAN_3484_SERVICE_RUNTIME_PORT).toBeUndefined();
					expect(child.KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY).toBeUndefined();
					expect(child.RUN_PACKAGED_TESTS).toBe(optIn ? "1" : undefined);
					return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 5 };
				},
			});
			expect(result.outcome).toBe("passed");
			if (result.outcome === "passed") expect(Boolean(result.runRecord.receiptPaths["root-tests"])).toBe(!optIn);
			expect(env.KANBAN_COMMAND_EXECUTION_REVOCATION_FILE).toBe("previous-execution");
			if (!optIn) {
				let count = 0;
				for (const rerunRootTests of [false, true]) {
					const rerun = await runMainlineTestTrain({
						repositoryPath: root,
						baseRef: "main",
						stateRootDirectory: stateRoot,
						receiptStoreRootDirectory: receiptRoot,
						env,
						stages: ["root-tests"],
						rerunRootTests,
						stageExecutor: async () => {
							count++;
							return { exitCode: 0, stdout: "rerun", stderr: "", durationMs: 5 };
						},
					});
					expect(["passed", "already_green"]).toContain(rerun.outcome);
					expect(count).toBe(rerunRootTests ? 1 : 0);
				}
			}
		}
	});
	it.each([false, true])("列车实写性能记录，后段中断保留失败但排除稳定性样本（中断=%s）", async (interrupted) => {
		const { fixture, root, stateRoot, receiptRoot } = createTrainRepoFixture();
		const path = "test/runtime/observed.test.ts";
		let expectedEnvironment: string | undefined;
		const result = await runMainlineTestTrain({
			env: defaultTrainEnv(fixture),
			repositoryPath: root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				expectedEnvironment = input.expectedEnvironmentKeySha256;
				input.metrics?.push({
					stage: "precommit-safe",
					elapsedMs: 100,
					cpuSeconds: null,
					peakTreeRssKiB: null,
					samples: 0,
					missed: 0,
					observedProcesses: null,
					files: [
						{
							file: path,
							passed: 0,
							failed: 1,
							skipped: 0,
							slowest: [],
							durationMs: 100,
							setupMs: null,
							collectMs: null,
							prepareMs: null,
							environmentMs: null,
							executedIds: ["one"],
							failedCases: [{ id: "one", name: "one", kind: "assertion" }],
						},
					],
				});
				return {
					exitCode: 1,
					stdout: "",
					stderr: "",
					durationMs: 100,
					failingTestFiles: [path],
					integrityDrifted: interrupted,
					priorVerifiedFailure: interrupted,
				};
			},
		});
		expect(result.outcome).toBe("failed");
		const profile = await trainProfile(resolveGitCommonDirectory(root), 1, stateRoot);
		expect(profile.results[0]).toMatchObject({
			status: "failed",
			failures: [path],
			includedInStability: !interrupted,
		});
		expect(profile.results[0].segments).toHaveLength(1);
		expect(expectedEnvironment).toBeTruthy();
		expect(profile.stability).toMatchObject(
			interrupted
				? []
				: [{ file: path, environmentScope: "web", environment: expectedEnvironment, measuredFailures: 1 }],
		);
	});
	it("对照使用临时仓，拒绝缺少隔离目录，重复验证不复用旧收据且不发布跨机绿证", async () => {
		const { fixture, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const options = {
			repositoryPath: root,
			env: defaultTrainEnv(fixture),
			targetCommitRef: commit1,
			isolatedComparison: true,
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async () => ({ exitCode: 0, stdout: "ok", stderr: "", durationMs: 1 }),
		};
		await expect(runMainlineTestTrain(options)).rejects.toThrow(/独立状态/);
		for (let round = 0; round < 2; round++) {
			const result = await runMainlineTestTrain({
				...options,
				packagedBrowserAcceptanceReceiptStoreDir: join(stateRoot, "browser"),
			});
			expect(result.outcome).toBe("passed");
			if (result.outcome !== "passed") return;
			expect(result.crossDeviceGreenPublication).toBeUndefined();
			expect(result.runRecord.stages.map((row) => row.status)).toEqual(Array(5).fill("passed"));
		}
	});
	it("复用早期 Web 子树绿证后，长阶段内出现同一整树的 Web 失败便不能推进水位", async () => {
		const { fixture, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const env = defaultTrainEnv(fixture);
		const record = (failed: boolean) =>
			recordSharedValidationReceipt({
				env,
				storeRootDirectory: receiptRoot,
				repositoryPath: root,
				commitRef: commit1,
				subtreeScope: failed ? "full-tree" : "web-ui-subtree",
				suiteScope: "web:test",
				argv: ["npm", "run", "web:test:full"],
				status: failed ? "failed" : "passed",
				exitCode: failed ? 1 : 0,
				stdoutContent: failed ? "regressed" : "passed",
				stderrContent: "",
				startedAtIso: new Date(Date.now() - 1).toISOString(),
				concludedAtIso: new Date().toISOString(),
				producerKind: "mainline-test-train",
				producerRunId: failed ? "later-failure" : "old-success",
			});
		await record(false);
		const executed: string[] = [];
		const result = await runMainlineTestTrain({
			env,
			repositoryPath: root,
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async ({ stage }) => {
				executed.push(stage);
				if (stage === "root-tests") await record(true);
				return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 1 };
			},
		});
		expect(executed).not.toContain("web:test");
		expect(result).toMatchObject({ outcome: "aborted", completeCoverage: false, interrupted: true });
		if (result.outcome !== "aborted") return;
		expect(result.runRecord.stages.every((stage) => stage.status !== "failed")).toBe(true);
		expect(result.watermarks.watermarksByPlatform[result.runRecord.platformKey]).toBeUndefined();
	});

	it("多提交合批推进水位、同提交 0 秒短路、纯后端新提交 0 秒复用 web:test 且失败时不推进水位", async () => {
		const { fixture, repo, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const env = defaultTrainEnv(fixture);
		const colors = {
			FORCE_COLOR: "3",
			NO_COLOR: "1",
			NODE_DISABLE_COLORS: "1",
			CLICOLOR: "1",
			CLICOLOR_FORCE: "1",
			COLORTERM: "truecolor",
		};
		Object.assign(env, colors);
		const executedStages: string[] = [];

		const run1 = await runMainlineTestTrain({
			env,
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				for (const key of Object.keys(colors)) expect(input.env[key], key).toBeUndefined();
				executedStages.push(input.stage);
				return { exitCode: 0, stdout: `${input.stage} ok\n`, stderr: "", durationMs: 20 };
			},
		});
		expect(env).toMatchObject(colors);
		expect(run1.outcome).toBe("passed");
		if (run1.outcome !== "passed") return;
		expect(run1.watermarks.watermarksByPlatform[run1.runRecord.platformKey]?.lastGreenCommitSha).toBe(commit1);
		expect(executedStages).toHaveLength(5);

		// 同提交再次运行 → already_green
		executedStages.length = 0;
		const run2 = await runMainlineTestTrain({
			env,
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				executedStages.push(input.stage);
				return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
			},
		});
		expect(run2.outcome).toBe("already_green");
		expect(executedStages).toEqual([]);

		// 连续 2 个纯后端提交合批 → web:test 0s 复用，web:typecheck 重跑
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 2;\n");
		const commit2 = repo.commitAllRepositoryFilesAtDate({
			message: "backend 2",
			authorAndCommitterIsoDate: "2026-12-10T01:05:00Z",
		});
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 3;\n");
		const commit3 = repo.commitAllRepositoryFilesAtDate({
			message: "backend 3",
			authorAndCommitterIsoDate: "2026-12-10T01:10:00Z",
		});
		const run3 = await runMainlineTestTrain({
			env,
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => {
				executedStages.push(input.stage);
				return { exitCode: 0, stdout: `${input.stage} ok\n`, stderr: "", durationMs: 20 };
			},
		});
		expect(run3.outcome).toBe("passed");
		if (run3.outcome !== "passed") return;
		expect(run3.runRecord.batchedCommitShas).toEqual([commit2, commit3]);
		expect(executedStages).toEqual(["typecheck", "web:typecheck", "lint", "root-tests"]);
		expect(run3.runRecord.stages.find((s) => s.stage === "web:test")?.status).toBe("reused");

		// 失败提交保持水位停留在 commit3
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 4;\n");
		repo.commitAllRepositoryFilesAtDate({ message: "broken 4", authorAndCommitterIsoDate: "2026-12-10T01:15:00Z" });
		const run4 = await runMainlineTestTrain({
			env,
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) =>
				input.stage === "root-tests"
					? {
							exitCode: 1,
							stdout: "",
							stderr: "AssertionError\n",
							durationMs: 20,
							failingTestFiles: ["test/runtime/server/service.test.ts"],
						}
					: { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 10 },
		});
		expect(run4.outcome).toBe("failed");
		const wm = await readMainlineTrainWatermarks({
			gitCommonDirectory: resolveGitCommonDirectory(root),
			baseRef: "main",
			stateRootDirectory: stateRoot,
		});
		if (run4.outcome === "failed") {
			expect(wm?.watermarksByPlatform[run4.runRecord.platformKey]?.lastGreenCommitSha).toBe(commit3);
		}
	});

	it("--target-commit 只验证指定提交，且旧提交、分支提交都不会改写水位槽位", async () => {
		const { fixture, repo, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const env = defaultTrainEnv(fixture);
		const commitService = (value: number) => {
			writeFileSync(join(root, "src", "server", "service.ts"), `export const SERVICE = ${value};\n`);
			return repo.commitAllRepositoryFilesAtDate({
				message: `service ${value}`,
				authorAndCommitterIsoDate: `2026-12-10T02:0${value}:00Z`,
			});
		};
		const commit2 = commitService(2);
		const commit3 = commitService(3);
		const runFor = async (targetCommitRef: string | undefined, exitCode = 0) => {
			const result = await runMainlineTestTrain({
				env,
				repositoryPath: root,
				baseRef: "main",
				targetCommitRef,
				stateRootDirectory: stateRoot,
				receiptStoreRootDirectory: receiptRoot,
				stageExecutor: async () => ({ exitCode, stdout: "done\n", stderr: "", durationMs: 1 }),
			});
			if (!("runRecord" in result)) throw new Error(`unexpected ${result.outcome}`);
			return result;
		};

		// main 已前进到 commit3，仍精确验证 commit2 并把水位推进到它
		const onCommit2 = await runFor(commit2);
		expect(onCommit2.runRecord.targetCommitSha).toBe(commit2);
		const platformKey = onCommit2.runRecord.platformKey;
		expect(onCommit2.watermarks.watermarksByPlatform[platformKey]?.lastGreenCommitSha).toBe(commit2);

		// 水位之前的旧提交：能得到结论，但水位与 latestRunId 都不动（通过与失败皆然）
		const slotBefore = readFileSync(onCommit2.watermarksPath, "utf8");
		const onOldCommit = await runFor(commit1);
		expect(onOldCommit.outcome).toBe("passed");
		expect(onOldCommit.runRecord.targetCommitSha).toBe(commit1);
		expect(onOldCommit.watermarksPath).toBe(onCommit2.watermarksPath);
		expect(readFileSync(onCommit2.watermarksPath, "utf8")).toBe(slotBefore);

		// 不在 main 链上的 repair 提交同样不改写
		repo.runGit(["checkout", "-q", "-b", "repair", commit3]);
		const repairCommit = commitService(4);
		expect((await runFor(repairCommit, 1)).outcome).toBe("failed");
		expect(readFileSync(onCommit2.watermarksPath, "utf8")).toBe(slotBefore);

		// 更新的提交已跑红：验证较早提交（即使在水位之后）不能把红灯盖成绿灯
		repo.runGit(["checkout", "-q", "main"]);
		const commit5 = commitService(5);
		const redRun = await runFor(commit5, 1);
		expect(redRun.outcome).toBe("failed");
		const redSlot = readFileSync(onCommit2.watermarksPath, "utf8");
		expect((await runFor(commit3)).outcome).toBe("passed");
		expect(readFileSync(onCommit2.watermarksPath, "utf8")).toBe(redSlot);
		expect(JSON.parse(redSlot).latestRunId).toBe(redRun.runRecord.runId);
		repo.runGit(["reset", "-q", "--hard", commit3]);

		// 缺省目标沿 main 正常前进（失败提交已被丢弃，不再约束水位）
		const onTip = await runFor(undefined);
		expect(onTip.watermarks.watermarksByPlatform[platformKey]?.lastGreenCommitSha).toBe(commit3);
	});

	it("main 历史被改写、旧水位已不在链上时仍可重建水位", async () => {
		const { fixture, repo, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const env = defaultTrainEnv(fixture);
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 2;\n");
		const abandoned = repo.commitAllRepositoryFilesAtDate({
			message: "will be dropped",
			authorAndCommitterIsoDate: "2026-12-10T02:01:00Z",
		});
		const run = async () => {
			const result = await runMainlineTestTrain({
				env,
				repositoryPath: root,
				baseRef: "main",
				stateRootDirectory: stateRoot,
				receiptStoreRootDirectory: receiptRoot,
				stageExecutor: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 1 }),
			});
			if (!("runRecord" in result)) throw new Error(`unexpected ${result.outcome}`);
			return result.watermarks.watermarksByPlatform[result.runRecord.platformKey]?.lastGreenCommitSha;
		};
		expect(await run()).toBe(abandoned);
		repo.runGit(["reset", "-q", "--hard", commit1]);
		expect(await run()).toBe(commit1);
	});

	it("固定部署复验隔离使用原候选安装，不混入新主仓依赖，不接受错版目录", async () => {
		const { fixture, repo, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const { worktreePath: candidate } = repo.createLinkedWorktree({
			worktreeDirectoryName: "pinned",
			branchName: "pinned",
			startPoint: commit1,
		});
		for (const base of [root, candidate]) {
			mkdirSync(join(base, "node_modules"), { recursive: true });
			writeFileSync(
				join(base, "node_modules", ".package-lock.json"),
				JSON.stringify({ installed: base === candidate ? 1 : 2 }),
			);
		}
		let rootSeen = false;
		const rerun = (commit: string) =>
			runMainlineTestTrain({
				env: defaultTrainEnv(fixture),
				repositoryPath: root,
				baseRef: "main",
				targetCommitRef: commit,
				deploymentCandidateCheckoutPath: candidate,
				rerunRootTests: true,
				stateRootDirectory: stateRoot,
				receiptStoreRootDirectory: receiptRoot,
				stageExecutor: async ({ worktreePath, stage }) => {
					expect(worktreePath).not.toBe(candidate);
					expect(readFileSync(join(worktreePath, "node_modules", ".package-lock.json"), "utf8")).toBe(
						'{"installed":1}',
					);
					if (stage === "root-tests") rootSeen = true;
					return { exitCode: 0, stdout: "passed", stderr: "", durationMs: 1 };
				},
			});
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE=4;");
		const tip = repo.commitAllRepositoryFilesAtDate({
			message: "later",
			authorAndCommitterIsoDate: "2026-12-10T02:04:00Z",
		});
		expect((await rerun(tip)).outcome).toBe("not_eligible");
		expect((await rerun(commit1)).outcome).toBe("passed");
		expect(rootSeen).toBe(true);
		expect(readFileSync(join(root, "node_modules", ".package-lock.json"), "utf8")).toBe('{"installed":2}');
	});
	it("部署候选模式：收据用不上或不能推进水位时立即返回，不跑任何阶段", async () => {
		const { fixture, repo, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		mkdirSync(join(root, "node_modules"), { recursive: true });
		writeFileSync(join(root, "node_modules", ".package-lock.json"), '{"installed":1}');
		const { worktreePath: candidatePath } = repo.createLinkedWorktree({
			worktreeDirectoryName: "candidate",
			branchName: "deployment-candidate",
			startPoint: commit1,
		});
		mkdirSync(join(candidatePath, "node_modules"), { recursive: true });
		const installInCandidate = (metadata: string) =>
			writeFileSync(join(candidatePath, "node_modules", ".package-lock.json"), metadata);
		let executed = 0;
		const run = (targetCommitRef: string) =>
			runMainlineTestTrain({
				env: defaultTrainEnv(fixture),
				repositoryPath: candidatePath,
				baseRef: "main",
				targetCommitRef,
				deploymentCandidateCheckoutPath: candidatePath,
				stateRootDirectory: stateRoot,
				receiptStoreRootDirectory: receiptRoot,
				stageExecutor: async () => {
					executed += 1;
					return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 1 };
				},
			});

		installInCandidate('{"installed":2}');
		expect(await run(commit1)).toMatchObject({
			outcome: "not_eligible",
			reason: expect.stringContaining("依赖与主仓"),
		});
		expect(executed).toBe(0);

		// 依赖一致：从候选目录启动也能通过，且候选（含自己的 dist）随后能直接发现这些收据
		installInCandidate('{"installed":1}');
		expect((await run(commit1)).outcome).toBe("passed");
		expect(executed).toBe(5);
		mkdirSync(join(candidatePath, "dist"), { recursive: true });
		writeFileSync(join(candidatePath, "dist", "cli.js"), "built");
		writeFileSync(join(resolveGitCommonDirectory(root), "info", "exclude"), "dist\n");
		const discovered = await discoverReusableSharedValidationReceiptPathsForCandidate({
			storeRootDirectory: receiptRoot,
			repositoryPath: candidatePath,
		});
		expect(discovered.some((path) => path.includes("root-tests"))).toBe(true);

		// 水位前进后，再部署更早的提交（回滚）或链外提交（repair）都不占用列车
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 2;\n");
		const commit2 = repo.commitAllRepositoryFilesAtDate({
			message: "service 2",
			authorAndCommitterIsoDate: "2026-12-10T02:02:00Z",
		});
		expect((await run(commit2)).outcome).toBe("passed");
		repo.runGit(["checkout", "-q", "-b", "repair"]);
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 3;\n");
		const repairCommit = repo.commitAllRepositoryFilesAtDate({
			message: "repair",
			authorAndCommitterIsoDate: "2026-12-10T02:03:00Z",
		});
		executed = 0;
		for (const target of [commit1, repairCommit])
			expect(await run(target)).toMatchObject({ outcome: "not_eligible", reason: expect.stringContaining("水位") });
		expect(executed).toBe(0);
	});

	it("宿主缺测试工具时不跑任何阶段，不写运行记录、收据或水位", async () => {
		const { fixture, repo, root, stateRoot, receiptRoot } = createTrainRepoFixture();
		const analyzerDirectory = join(root, "scripts", "agent-command-and-inline-script-usage-analysis");
		mkdirSync(analyzerDirectory, { recursive: true });
		writeFileSync(join(analyzerDirectory, "analyze.py"), "print('ok')\n");
		const target = repo.commitAllRepositoryFilesAtDate({
			message: "add analyzer",
			authorAndCommitterIsoDate: "2026-12-10T02:10:00Z",
		});
		const oldPythonBin = join(fixture.fixtureRootDirectoryPath, "old-python-bin");
		mkdirSync(oldPythonBin);
		writeFileSync(join(oldPythonBin, "python3"), "#!/bin/sh\necho /usr/bin/python3 3.9.6\nexit 1\n");
		chmodSync(join(oldPythonBin, "python3"), 0o755);
		const env = defaultTrainEnv(fixture);
		env.PATH = `${oldPythonBin}${delimiter}${env.PATH ?? ""}`;
		let executed = 0;
		const result = await runMainlineTestTrain({
			env,
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async () => {
				executed += 1;
				return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
			},
		});
		expect(result).toMatchObject({
			outcome: "environment_blocked",
			targetCommitSha: target,
			missingHostTools: [{ tool: "python3", reason: expect.stringContaining("3.9.6") }],
		});
		expect(executed).toBe(0);
		expect(existsSync(receiptRoot)).toBe(false);
		const repoStateDirectory = resolveMainlineTestTrainRepoStateDirectory({
			gitCommonDirectory: resolveGitCommonDirectory(root),
			stateRootDirectory: stateRoot,
		});
		expect(existsSync(join(repoStateDirectory, "runs"))).toBe(false);
		expect(
			await readMainlineTrainWatermarks({
				gitCommonDirectory: resolveGitCommonDirectory(root),
				baseRef: "main",
				stateRootDirectory: stateRoot,
			}),
		).toBeNull();
	});

	it("主仓已装依赖与目标提交的锁文件不一致时不跑任何阶段，也不留红灯；主仓补装后立即恢复验证", async () => {
		const { fixture, repo, root, stateRoot, receiptRoot } = createTrainRepoFixture();
		const corePackageAt = (commit: string) => ({
			"node_modules/core": { version: "0.1.0", resolved: `git+ssh://git@example.com/core.git#${commit}` },
		});
		const install = (checkoutPath: string, commit: string) => {
			mkdirSync(join(checkoutPath, "node_modules", "core"), { recursive: true });
			writeFileSync(
				join(checkoutPath, "node_modules", ".package-lock.json"),
				JSON.stringify({ lockfileVersion: 3, packages: corePackageAt(commit) }),
			);
		};
		writeFileSync(
			join(root, "package-lock.json"),
			JSON.stringify({ lockfileVersion: 3, packages: corePackageAt("060f74f3e339") }),
		);
		const target = repo.commitAllRepositoryFilesAtDate({
			message: "bump git dependency",
			authorAndCommitterIsoDate: "2026-12-10T02:20:00Z",
		});
		const { worktreePath: taskWorktree } = repo.createLinkedWorktree({
			worktreeDirectoryName: "task",
			branchName: "task",
			startPoint: target,
		});
		install(root, "8411d7d6abd8");
		install(taskWorktree, "060f74f3e339");
		const gitCommonDirectory = resolveGitCommonDirectory(root);
		const env = defaultTrainEnv(fixture);
		let executed = 0;
		const run = (repositoryPath: string) =>
			runMainlineTestTrain({
				env,
				repositoryPath,
				baseRef: "main",
				stateRootDirectory: stateRoot,
				receiptStoreRootDirectory: receiptRoot,
				stageExecutor: async () => {
					executed += 1;
					return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 1 };
				},
			});
		// 与触发器相同：按主仓当前依赖计算快照键，命中即处于退避。
		const retryForMainCheckout = () => {
			const { platformKey, environmentKeySha256 } = computeValidationRuntimeEnvironment(root);
			const scope = { gitCommonDirectory, platformKey, baseRef: "main", stateRootDirectory: stateRoot, env };
			return trainRetry(
				scope,
				computeReverifySnapshotKey({
					...scope,
					targetTreeOid: repo.runGit(["rev-parse", `${target}^{tree}`]).stdout.trim(),
					rootEnvironmentKeySha256: environmentKeySha256,
					webEnvironmentKeySha256: computeValidationRuntimeEnvironment(root, { dependencyScope: "web" })
						.environmentKeySha256,
				}),
			);
		};

		expect(await run(taskWorktree)).toMatchObject({
			outcome: "environment_blocked",
			targetCommitSha: target,
			missingHostTools: [{ tool: "node_modules", reason: expect.stringContaining("已装 8411d7d6，需要 060f74f3") }],
		});
		expect(executed).toBe(0);
		expect(existsSync(receiptRoot)).toBe(false);
		const repoStateDirectory = resolveMainlineTestTrainRepoStateDirectory({
			gitCommonDirectory,
			stateRootDirectory: stateRoot,
		});
		expect(existsSync(join(repoStateDirectory, "runs"))).toBe(false);
		expect(await retryForMainCheckout()).toMatchObject({ kind: "environment_blocked" });

		install(root, "060f74f3e339");
		expect(await retryForMainCheckout()).toBeNull();
		expect((await run(root)).outcome).toBe("passed");
		expect(executed).toBeGreaterThan(0);
	});

	it("共享收据损坏时，部署准备器要求该项重跑，不复用别处更早的绿灯", async () => {
		const { fixture, root, commit1, receiptRoot } = createTrainRepoFixture();
		const recordWebTest = (subtreeScope: "full-tree" | "web-ui-subtree", minute: string) =>
			recordSharedValidationReceipt({
				storeRootDirectory: receiptRoot,
				repositoryPath: root,
				commitRef: commit1,
				subtreeScope,
				suiteScope: "web:test",
				argv: ["npm", "run", "web:test:full"],
				status: "passed",
				exitCode: 0,
				stdoutContent: "ok\n",
				stderrContent: "",
				startedAtIso: `2026-12-10T01:${minute}:00.000Z`,
				concludedAtIso: `2026-12-10T01:${minute}:05.000Z`,
				producerKind: "mainline-test-train",
			});
		const olderGreen = await recordWebTest("full-tree", "02");
		const newer = await recordWebTest("web-ui-subtree", "03");
		const planPath = join(fixture.fixtureRootDirectoryPath, "web-plan.json");
		const npmCli = join(resolve(process.execPath, ".."), "npm");
		writeFileSync(
			planPath,
			JSON.stringify({ schemaVersion: 1, commands: [{ name: "web-tests", argv: [npmCli, "run", "web:test"] }] }),
		);
		const discoverAndInspect = async (outputName: string) => {
			const discovered = await discoverReusableSharedValidationReceiptPathsForCandidate({
				storeRootDirectory: receiptRoot,
				repositoryPath: root,
			});
			return {
				discovered,
				decision: runPreparerInspect(fixture, root, commit1, planPath, discovered, outputName)[0]?.decision,
			};
		};
		expect((await discoverAndInspect("out-intact")).decision).toBe("reused_source_evidence");

		const intactJson = readFileSync(newer.receiptPath, "utf8");
		for (const [index, corrupted] of [
			"{ truncated",
			JSON.stringify({ ...(JSON.parse(intactJson) as Record<string, unknown>), status: null, exitCode: null }),
			// 仍能解析、仍声明 passed，但不满足收据契约
			JSON.stringify({ ...(JSON.parse(intactJson) as Record<string, unknown>), commitSha: undefined }),
			JSON.stringify({ ...(JSON.parse(intactJson) as Record<string, unknown>), producerKind: "unknown" }),
			JSON.stringify({ ...(JSON.parse(intactJson) as Record<string, unknown>), producerRunId: "" }),
		].entries()) {
			writeFileSync(newer.receiptPath, corrupted);
			const result = await discoverAndInspect(`out-corrupted-${index}`);
			expect(result.discovered).toEqual([olderGreen.receiptPath, newer.receiptPath].sort());
			expect(result.decision).toBe("missing_check");
		}

		// 同一桶内：较新的收据仍声明通过但不合契约，也不能掩护较早的绿灯
		writeFileSync(newer.receiptPath, intactJson);
		const sibling = await recordWebTest("full-tree", "04");
		const siblingReceipt = JSON.parse(readFileSync(sibling.receiptPath, "utf8")) as Record<string, unknown>;
		for (const [index, violation] of [
			{ commitSha: undefined },
			{ receiptId: "" },
			{ stdoutSha256: null },
			{ commandIdentityKey: "其他命令" },
		].entries()) {
			writeFileSync(sibling.receiptPath, JSON.stringify({ ...siblingReceipt, ...violation }));
			const reusingOlder = runPreparerInspect(
				fixture,
				root,
				commit1,
				planPath,
				[olderGreen.receiptPath],
				`out-sibling-${index}`,
			);
			expect(reusingOlder[0]?.decision).toBe("missing_check");
		}
	});

	it("单飞锁互斥 + local-deploy preparer 端到端校验整树/子树复用、同桶更新失败阻断、缺日志失败与篡改拒绝", async () => {
		const { fixture, repo, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const gitCommonDirectory = resolveGitCommonDirectory(root);
		const runtimeEnv = computeValidationRuntimeEnvironment(root);

		const heldLock = await acquireMainlineTestTrainLock({
			gitCommonDirectory,
			platformKey: runtimeEnv.platformKey,
			runId: "holder-1",
			stateRootDirectory: stateRoot,
		});
		expect(heldLock.acquired).toBe(true);
		expect(
			(
				await runMainlineTestTrain({
					env: defaultTrainEnv(fixture),
					repositoryPath: root,
					baseRef: "main",
					stateRootDirectory: stateRoot,
					receiptStoreRootDirectory: receiptRoot,
				})
			).outcome,
		).toBe("already_running");
		if (heldLock.acquired) await heldLock.release();

		const trainRun = await runMainlineTestTrain({
			env: defaultTrainEnv(fixture),
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) => ({
				exitCode: 0,
				stdout: `${input.stage} passed\n`,
				stderr: "",
				durationMs: 10,
			}),
		});
		expect(trainRun.outcome).toBe("passed");
		if (trainRun.outcome !== "passed") return;

		const npmCli = join(resolve(process.execPath, ".."), "npm");
		const fullPlanPath = join(fixture.fixtureRootDirectoryPath, "full-plan.json");
		writeFileSync(
			fullPlanPath,
			JSON.stringify({
				schemaVersion: 1,
				commands: [
					{ name: "runtime-typecheck", argv: [npmCli, "run", "typecheck"] },
					{ name: "web-typecheck", argv: [npmCli, "run", "web:typecheck"] },
					{ name: "runtime-tests", argv: [npmCli, "run", "test"] },
					{ name: "web-tests", argv: [npmCli, "run", "web:test"] },
					{ name: "source-lint", argv: [npmCli, "run", "lint"] },
				],
			}),
		);
		const evidencePaths = Object.values(trainRun.runRecord.receiptPaths);

		// 1. commit1 全部 5 项 0 秒复用
		const res1 = runPreparerInspect(fixture, root, commit1, fullPlanPath, evidencePaths, "out-commit1");
		expect(res1.map((r) => r.decision)).toEqual(Array(5).fill("reused_source_evidence"));

		// 2. 纯后端提交（且存在多余 desktop 依赖）仅复用 web-tests，不误复用 web-typecheck/runtime-tests
		mkdirSync(join(root, "packages", "desktop", "node_modules"), { recursive: true });
		writeFileSync(join(root, "packages", "desktop", "node_modules", ".package-lock.json"), '{"desktopExtra":true}');
		writeFileSync(join(root, "src", "server", "service.ts"), "export const SERVICE = 99;\n");
		const backendCommit = repo.commitAllRepositoryFilesAtDate({
			message: "backend only",
			authorAndCommitterIsoDate: "2026-12-10T01:18:00Z",
		});
		const resBackend = new Map(
			runPreparerInspect(fixture, root, backendCommit, fullPlanPath, evidencePaths, "out-backend").map((r) => [
				r.name,
				r.decision,
			]),
		);
		expect(resBackend.get("web-tests")).toBe("reused_source_evidence");
		expect(resBackend.get("web-typecheck")).not.toBe("reused_source_evidence");
		expect(resBackend.get("runtime-tests")).not.toBe("reused_source_evidence");
		unlinkSync(join(root, "packages", "desktop", "node_modules", ".package-lock.json"));

		// 3. 同桶追加更新失败收据（相对当前墙钟时间）→ 即便只传旧 passed 路径也阻断复用
		const futureStartMs = Date.now() + 60_000;
		await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: backendCommit,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "regressed\n",
			stderrContent: "err\n",
			startedAtIso: new Date(futureStartMs).toISOString(),
			concludedAtIso: new Date(futureStartMs + 5_000).toISOString(),
			producerKind: "mainline-test-train",
			producerRunId: "fail-override",
		});
		const resAfterFail = runPreparerInspect(
			fixture,
			root,
			backendCommit,
			fullPlanPath,
			evidencePaths,
			"out-after-fail",
		);
		expect(resAfterFail.find((r) => r.name === "web-tests")?.decision).not.toBe("reused_source_evidence");

		// 4. 修改共享 src/core/api-contract.ts → 全部失活
		writeFileSync(join(root, "src", "core", "api-contract.ts"), 'export const CONTRACT_VERSION = "v2";\n');
		const contractCommit = repo.commitAllRepositoryFilesAtDate({
			message: "change shared contract",
			authorAndCommitterIsoDate: "2026-12-10T01:20:00Z",
		});
		const resContract = runPreparerInspect(
			fixture,
			root,
			contractCommit,
			fullPlanPath,
			evidencePaths,
			"out-contract",
		);
		expect(resContract.every((r) => r.decision !== "reused_source_evidence")).toBe(true);

		// 5. 无日志失败覆盖旧 passed + 同桶损坏收据阻断回退中间 passed + 伪造收据拒绝
		const lintPlanPath = join(fixture.fixtureRootDirectoryPath, "lint-plan.json");
		writeFileSync(
			lintPlanPath,
			JSON.stringify({ schemaVersion: 1, commands: [{ name: "source-lint", argv: [npmCli, "run", "lint"] }] }),
		);
		const earlyFail = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: contractCommit,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "fail\n",
			stderrContent: "err\n",
			startedAtIso: "2026-12-10T01:21:00.000Z",
			concludedAtIso: "2026-12-10T01:21:05.000Z",
			producerKind: "mainline-test-train",
		});
		unlinkSync(earlyFail.receipt.stdoutPath);
		const midPass = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: contractCommit,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-10T01:22:00.000Z",
			concludedAtIso: "2026-12-10T01:22:05.000Z",
			producerKind: "mainline-test-train",
		});
		const newestCorrupt = await recordSharedValidationReceipt({
			storeRootDirectory: receiptRoot,
			repositoryPath: root,
			commitRef: contractCommit,
			subtreeScope: "full-tree",
			suiteScope: "lint",
			argv: ["npm", "run", "lint"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "fail2\n",
			stderrContent: "err2\n",
			startedAtIso: "2026-12-10T01:23:00.000Z",
			concludedAtIso: "2026-12-10T01:23:05.000Z",
			producerKind: "mainline-test-train",
		});
		const corruptObj = JSON.parse(readFileSync(newestCorrupt.receiptPath, "utf8")) as Record<string, unknown>;
		corruptObj.status = null;
		corruptObj.exitCode = null;
		writeFileSync(newestCorrupt.receiptPath, JSON.stringify(corruptObj, null, 2));
		expect(
			runPreparerInspect(
				fixture,
				root,
				contractCommit,
				lintPlanPath,
				[midPass.receiptPath],
				"out-corrupt-sibling",
			)[0]?.decision,
		).toBe("quality_validation_failed");

		const forgedPath = join(fixture.fixtureRootDirectoryPath, "forged.json");
		const forgedObj = JSON.parse(readFileSync(midPass.receiptPath, "utf8")) as Record<string, unknown>;
		forgedObj.subtreeFingerprint = {
			...(forgedObj.subtreeFingerprint as Record<string, unknown>),
			targetFingerprintSha256: "e".repeat(64),
		};
		writeFileSync(forgedPath, JSON.stringify(forgedObj, null, 2));
		expect(
			runPreparerInspect(fixture, root, contractCommit, lintPlanPath, [forgedPath], "out-forged")[0]?.decision,
		).toBe("missing_check");
	});

	it("子集不推进水位、锁内回调持锁、分平台与分支名防碰撞、软链自愈、环境漂移拦截、孤儿进程组二次核验与子树回退整树", async () => {
		const { fixture, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const gitCommonDirectory = resolveGitCommonDirectory(root);

		// 1. 子集阶段通过绝不推进水位
		expect(
			(
				await runMainlineTestTrain({
					env: defaultTrainEnv(fixture),
					repositoryPath: root,
					baseRef: "main",
					stages: ["lint"],
					stateRootDirectory: stateRoot,
					receiptStoreRootDirectory: receiptRoot,
					stageExecutor: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 }),
				})
			).outcome,
		).toBe("passed");
		expect(
			await readMainlineTrainWatermarks({ gitCommonDirectory, baseRef: "main", stateRootDirectory: stateRoot }),
		).toBeNull();

		// 2. onFailureInsideLock 持有单飞锁
		let lockHeld = false;
		const failedRun = await runMainlineTestTrain({
			env: defaultTrainEnv(fixture),
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			stageExecutor: async (input) =>
				input.stage === "typecheck"
					? { exitCode: 1, stdout: "", stderr: "TS2304", durationMs: 5 }
					: { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 },
			onFailureInsideLock: async ({ runRecord }) => {
				const probe = await acquireMainlineTestTrainLock({
					gitCommonDirectory,
					platformKey: runRecord.platformKey,
					runId: "probe",
					stateRootDirectory: stateRoot,
				});
				lockHeld = !probe.acquired;
				if (probe.acquired) await probe.release();
				return "/tmp/mock-triage.json";
			},
		});
		expect(failedRun.outcome).toBe("failed");
		expect(lockHeld).toBe(true);

		// 3. 多平台水位并发写 + release/next 与 release_next 分支名无碰撞
		const d = "a".repeat(64);
		const writeWm = (baseRef: string, platformKey: string, runId: string) =>
			writePlatformMainlineTrainWatermark({
				gitCommonDirectory,
				baseRef,
				platformKey,
				watermark: {
					platformKey,
					osPlatform: platformKey.split("-")[0] ?? "darwin",
					cpuArch: "arm64",
					nodeVersion: "v22.23.4",
					environmentKeySha256: d,
					lastGreenCommitSha: commit1,
					lastGreenTreeOid: commit1,
					lastGreenContentManifestSha256: d,
					verifiedAtIso: "2026-12-10T02:00:00.000Z",
					trainRunId: runId,
					receiptPaths: {},
				},
				latestRunId: runId,
				updatedAtIso: "2026-12-10T02:00:00.000Z",
				stateRootDirectory: stateRoot,
			});
		await Promise.all([
			writeWm("main", "darwin-arm64-node22", "r-mac"),
			writeWm("main", "linux-x64-node22", "r-linux"),
			writeWm("release/next", "darwin-arm64-node22", "r-slash"),
			writeWm("release_next", "darwin-arm64-node22", "r-underscore"),
		]);
		const mainWm = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: "main",
			stateRootDirectory: stateRoot,
		});
		expect(mainWm?.watermarksByPlatform["darwin-arm64-node22"]?.trainRunId).toBe("r-mac");
		expect(mainWm?.watermarksByPlatform["linux-x64-node22"]?.trainRunId).toBe("r-linux");
		expect(
			(
				await readMainlineTrainWatermarks({
					gitCommonDirectory,
					baseRef: "release/next",
					stateRootDirectory: stateRoot,
				})
			)?.watermarksByPlatform["darwin-arm64-node22"]?.trainRunId,
		).toBe("r-slash");
		expect(
			(
				await readMainlineTrainWatermarks({
					gitCommonDirectory,
					baseRef: "release_next",
					stateRootDirectory: stateRoot,
				})
			)?.watermarksByPlatform["darwin-arm64-node22"]?.trainRunId,
		).toBe("r-underscore");

		// 4. 悬空 node_modules 软链自愈 + A->B->A 往返依赖漂移 fail-closed
		mkdirSync(join(root, "node_modules"), { recursive: true });
		writeFileSync(join(root, "node_modules", ".package-lock.json"), JSON.stringify({ env: "A" }));
		const healWt = join(fixture.fixtureRootDirectoryPath, "heal-wt");
		prepareIsolatedTrainWorktree({
			sourceRepositoryPath: root,
			gitCommonDirectory,
			worktreePath: healWt,
			targetCommitSha: commit1,
		});
		unlinkSync(join(healWt, "node_modules"));
		symlinkSync(join(fixture.fixtureRootDirectoryPath, "gone-nm"), join(healWt, "node_modules"), "dir");
		prepareIsolatedTrainWorktree({
			sourceRepositoryPath: root,
			gitCommonDirectory,
			worktreePath: healWt,
			targetCommitSha: commit1,
		});
		expect(existsSync(join(healWt, "node_modules", ".package-lock.json"))).toBe(true);

		const bounceState = join(fixture.fixtureRootDirectoryPath, "bounce-state");
		let tcCalls = 0;
		const bounceRun = await runMainlineTestTrain({
			env: defaultTrainEnv(fixture),
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: bounceState,
			receiptStoreRootDirectory: join(fixture.fixtureRootDirectoryPath, "bounce-receipts"),
			stageExecutor: async (input) => {
				if (input.stage === "typecheck" && ++tcCalls === 1) {
					writeFileSync(join(root, "node_modules", ".package-lock.json"), JSON.stringify({ env: "B" }));
				} else if (input.stage === "lint") {
					writeFileSync(join(root, "node_modules", ".package-lock.json"), JSON.stringify({ env: "A" }));
				}
				return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 };
			},
		});
		expect(bounceRun.outcome).toBe("aborted");

		// 5. 孤儿进程组回收在升级 SIGKILL 前二次核验 leader 启动时间
		const platformKey = "darwin-arm64-node22";
		recordActiveTrainStageProcessGroupSync({
			gitCommonDirectory,
			platformKey,
			runId: "orphan-1",
			pgid: process.pid,
			pid: process.pid,
			stateRootDirectory: stateRoot,
		});
		const locksDir = join(
			resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory, stateRootDirectory: stateRoot }),
			"locks",
		);
		const activeFile = join(locksDir, readdirSync(locksDir).find((n) => n.endsWith(".active-stage.json")) ?? "");
		const origStart = "Thu Dec 10 08:00:00 2026";
		const resetActiveMarker = () =>
			writeFileSync(
				activeFile,
				JSON.stringify({
					pgid: 424242,
					pid: 424242,
					processStartedAt: origStart,
					runId: "o",
					recordedAtIso: "2026-12-10T08:00:01.000Z",
				}),
			);

		// 5a: SIGTERM 后 PID 被复用 → 不发 SIGKILL，清理并返回 true
		resetActiveMarker();
		const sigsReuse: NodeJS.Signals[] = [];
		let reads = 0;
		expect(
			await reapOrphanTrainStageProcessGroupIfAlive({
				gitCommonDirectory,
				platformKey,
				stateRootDirectory: stateRoot,
				testHooks: {
					isProcessGroupAlive: () => true,
					readProcessStartedAt: () => (++reads === 1 ? origStart : "Thu Dec 10 08:00:05 2026"),
					sendSignalToProcessGroup: (_pgid, sig) => sigsReuse.push(sig),
					waitTimeoutMs: 10,
					pollIntervalMs: 5,
				},
			}),
		).toBe(true);
		expect(sigsReuse).toEqual(["SIGTERM"]);

		// 5b: SIGTERM 后无法核验启动时间 → fail-closed 不发 SIGKILL，返回 false
		resetActiveMarker();
		const sigsUnverified: NodeJS.Signals[] = [];
		reads = 0;
		expect(
			await reapOrphanTrainStageProcessGroupIfAlive({
				gitCommonDirectory,
				platformKey,
				stateRootDirectory: stateRoot,
				testHooks: {
					isProcessGroupAlive: () => true,
					readProcessStartedAt: () => (++reads === 1 ? origStart : null),
					sendSignalToProcessGroup: (_pgid, sig) => sigsUnverified.push(sig),
					waitTimeoutMs: 10,
					pollIntervalMs: 5,
				},
			}),
		).toBe(false);
		expect(sigsUnverified).toEqual(["SIGTERM"]);

		// 5c: 仍匹配 → 升级 SIGKILL 后组退出返回 true
		const sigsKill: NodeJS.Signals[] = [];
		let alive = true;
		expect(
			await reapOrphanTrainStageProcessGroupIfAlive({
				gitCommonDirectory,
				platformKey,
				stateRootDirectory: stateRoot,
				testHooks: {
					isProcessGroupAlive: () => alive,
					readProcessStartedAt: () => origStart,
					sendSignalToProcessGroup: (_pgid, sig) => {
						sigsKill.push(sig);
						if (sig === "SIGKILL") alive = false;
					},
					waitTimeoutMs: 10,
					pollIntervalMs: 5,
				},
			}),
		).toBe(true);
		expect(sigsKill).toEqual(["SIGTERM", "SIGKILL"]);

		// 6. web-ui 引入清单外跨包引用时，已通过的 web:test 自动回退签发 full-tree 收据
		const fb = createTrainRepoFixture();
		writeFileSync(
			join(fb.root, "web-ui", "src", "index.ts"),
			'import { SERVICE } from "../../src/server/service";\nexport const x = SERVICE;\n',
		);
		fb.repo.commitAllRepositoryFilesAtDate({
			message: "uncovered web-ui import",
			authorAndCommitterIsoDate: "2026-12-10T02:10:00Z",
		});
		const fbRun = await runMainlineTestTrain({
			env: defaultTrainEnv(fb.fixture),
			repositoryPath: fb.root,
			baseRef: "main",
			stateRootDirectory: fb.stateRoot,
			receiptStoreRootDirectory: fb.receiptRoot,
			stageExecutor: async () => ({ exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 }),
		});
		expect(fbRun.outcome).toBe("passed");
		if (fbRun.outcome === "passed") expect(fbRun.runRecord.receiptPaths["web:test"]).toBeTruthy();

		// 7. Astra 6.3 回归：启用 opt-in 环境变量时主线列车不复用普通 root-tests 收据；full-tree 更新失败阻断 web-ui-subtree 旧通过
		const optInFixture = createTrainRepoFixture();
		await recordSharedValidationReceipt({
			storeRootDirectory: optInFixture.receiptRoot,
			repositoryPath: optInFixture.root,
			commitRef: optInFixture.commit1,
			subtreeScope: "full-tree",
			suiteScope: "root-tests",
			argv: ["npm", "run", "test"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-12T01:00:00.000Z",
			concludedAtIso: "2026-12-12T01:00:05.000Z",
			producerKind: "manual-check",
		});
		let optInRootExecuted = 0;
		const optInRun = await runMainlineTestTrain({
			repositoryPath: optInFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: optInFixture.stateRoot,
			receiptStoreRootDirectory: optInFixture.receiptRoot,
			env: {
				...defaultTrainEnv(optInFixture.fixture),
				KANBAN_CODEX_NATIVE_SESSION_TEST_BINARY: "/usr/local/bin/codex",
			},
			stageExecutor: async () => {
				optInRootExecuted += 1;
				return { exitCode: 0, stdout: "ran-opt-in\n", stderr: "", durationMs: 5 };
			},
		});
		expect(optInRun.outcome).toBe("passed");
		expect(optInRootExecuted).toBe(1);

		await recordSharedValidationReceipt({
			storeRootDirectory: optInFixture.receiptRoot,
			repositoryPath: optInFixture.root,
			commitRef: optInFixture.commit1,
			subtreeScope: "web-ui-subtree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "passed",
			exitCode: 0,
			stdoutContent: "ok\n",
			stderrContent: "",
			startedAtIso: "2026-12-12T02:00:00.000Z",
			concludedAtIso: "2026-12-12T02:00:05.000Z",
			producerKind: "manual-check",
		});
		await recordSharedValidationReceipt({
			storeRootDirectory: optInFixture.receiptRoot,
			repositoryPath: optInFixture.root,
			commitRef: optInFixture.commit1,
			subtreeScope: "full-tree",
			suiteScope: "web:test",
			argv: ["npm", "run", "web:test:full"],
			status: "failed",
			exitCode: 1,
			stdoutContent: "",
			stderrContent: "failed\n",
			startedAtIso: "2026-12-12T02:05:00.000Z",
			concludedAtIso: "2026-12-12T02:05:05.000Z",
			producerKind: "manual-check",
		});
		let webExecutedAfterFullFail = 0;
		const webCrossScopeRun = await runMainlineTestTrain({
			env: defaultTrainEnv(optInFixture.fixture),
			repositoryPath: optInFixture.root,
			baseRef: "main",
			stages: ["web:test"],
			stateRootDirectory: optInFixture.stateRoot,
			receiptStoreRootDirectory: optInFixture.receiptRoot,
			stageExecutor: async () => {
				webExecutedAfterFullFail += 1;
				return { exitCode: 0, stdout: "ran-web\n", stderr: "", durationMs: 5 };
			},
		});
		expect(webCrossScopeRun.outcome).toBe("passed");
		expect(webExecutedAfterFullFail).toBe(1);
	});

	it("root-tests 默认执行器按三段顺序独立放槽、合并三份 Vitest JSON、逐段登记进程组并校验树 OID/环境未漂移", async () => {
		const { fixture, root, commit1, stateRoot, receiptRoot } = createTrainRepoFixture();
		const fakeBinDir = join(fixture.fixtureRootDirectoryPath, "fake-bin");
		mkdirSync(fakeBinDir, { recursive: true });
		const invocationsLogPath = join(fixture.fixtureRootDirectoryPath, "npm-invocations.jsonl");
		const mockBehaviorPath = join(fixture.fixtureRootDirectoryPath, "mock-npm-behavior.json");
		const mockScriptPath = join(fixture.fixtureRootDirectoryPath, "mock-npm.mjs");

		writeFileSync(
			mockScriptPath,
			`import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const behavior = JSON.parse(readFileSync(${JSON.stringify(mockBehaviorPath)}, "utf8"));
const projectIdx = args.indexOf("--project");
const project = projectIdx >= 0 ? args[projectIdx + 1] : null;
const outputFileArg = args.find((a) => a.startsWith("--outputFile="));
const outputFile = outputFileArg ? outputFileArg.slice("--outputFile=".length) : null;
const outcomeFile = process.env[${JSON.stringify(CANARY_OUTCOME_FILE_ENV_VAR)}] ?? null;
const expectedTreeFp = process.env[${JSON.stringify(CANARY_EXPECTED_CLEAN_TREE_FINGERPRINT_ENV_VAR)}] ?? null;
const expectedEnvKey = process.env[${JSON.stringify(CANARY_EXPECTED_ENVIRONMENT_KEY_ENV_VAR)}] ?? null;

appendFileSync(
	${JSON.stringify(invocationsLogPath)},
	JSON.stringify({
		args,
		project,
		outputFile,
		outcomeFile,
		expectedTreeFp,
		expectedEnvKey,
		cwd: process.cwd(),
		poolOverride: process.env[${JSON.stringify(HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR)}] ?? null,
		priority: process.env[${JSON.stringify(HOST_TEST_RESOURCE_PRIORITY_ENV_VAR)}] ?? null,
	}) + "\\n",
);

const stageRule = project ? (behavior.projects?.[project] ?? {}) : (behavior.other ?? {});
const exitCode = stageRule.exitCode ?? 0;
if (stageRule.mutateDirtyFile) {
	writeFileSync(join(process.cwd(), "drifted-untracked.txt"), "dirty\\n");
}
if (stageRule.mutateLockfilePath && stageRule.mutateLockfileContent) {
	writeFileSync(stageRule.mutateLockfilePath, stageRule.mutateLockfileContent);
}
if (outputFile && !stageRule.skipVitestReport) {
	if (typeof stageRule.rawVitestReport === "string") {
		writeFileSync(outputFile, stageRule.rawVitestReport);
	} else {
		const vitestResults = stageRule.vitestResults ?? [];
		writeFileSync(
			outputFile,
			JSON.stringify({
				testResults: vitestResults.map((entry) => ({
					name: join(process.cwd(), entry.file),
					status: entry.status,
				})),
			}),
		);
	}
}
if (outcomeFile && !stageRule.skipCanaryOutcome) {
	const outcome = {
		exitCode,
		originalChildExitCode: exitCode,
		originalChildSignal: null,
		spawnError: false,
		canaryDrifted: false,
		postSlotBaselineMatched: expectedTreeFp ? true : null,
		postExecBaselineMatched: expectedTreeFp ? true : null,
		...(stageRule.canaryOutcome ?? {}),
	};
	writeFileSync(outcomeFile, JSON.stringify(outcome) + "\\n");
}
if (stageRule.stdout) process.stdout.write(stageRule.stdout);
if (stageRule.stderr) process.stderr.write(stageRule.stderr);
process.exit(exitCode);
`,
		);
		const fakeNpmPosix = join(fakeBinDir, "npm");
		writeFileSync(fakeNpmPosix, `#!/bin/sh\nexec "${process.execPath}" "${mockScriptPath}" "$@"\n`);
		chmodSync(fakeNpmPosix, 0o755);
		writeFileSync(join(fakeBinDir, "npm.cmd"), `@"${process.execPath}" "${mockScriptPath}" %*\r\n`);

		const fakeEnv: NodeJS.ProcessEnv = {
			...defaultTrainEnv(fixture),
			PATH: `${fakeBinDir}${delimiter}${process.env.PATH ?? ""}`,
			[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR]: "high",
		};
		const readInvocations = () =>
			existsSync(invocationsLogPath)
				? readFileSync(invocationsLogPath, "utf8")
						.trim()
						.split("\n")
						.filter(Boolean)
						.map(
							(line) =>
								JSON.parse(line) as {
									args: string[];
									project: string | null;
									outputFile: string | null;
									outcomeFile: string | null;
									expectedTreeFp: string | null;
									expectedEnvKey: string | null;
									cwd: string;
									poolOverride: string | null;
									priority: string | null;
								},
						)
				: [];

		// 1. 直接验证 defaultStageExecutor：三段顺序执行、每段独立报告路径并清理、合并多段 failingTestFiles、进程组严格起止配对
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": {
						exitCode: 1,
						stdout: "precommit failed\n",
						vitestResults: [
							{ file: "test/runtime/a.test.ts", status: "failed" },
							{ file: "test/runtime/ok.test.ts", status: "passed" },
						],
					},
					"runtime-integration-parallel": {
						exitCode: 1,
						stderr: "parallel failed\n",
						vitestResults: [{ file: "test/runtime/b.integration.test.ts", status: "failed" }],
					},
					"runtime-integration-serial": {
						exitCode: 0,
						stdout: "serial passed\n",
						vitestResults: [{ file: "test/runtime/c.integration.test.ts", status: "passed" }],
					},
				},
			}),
		);
		const lifecycleEvents: string[] = [];
		const mergedFailureResult = await defaultStageExecutor({
			stage: "root-tests",
			worktreePath: root,
			argv: ["npm", "run", "test:full"],
			env: fakeEnv,
			expectedCommitSha: commit1,
			onStageProcessStarted: (pid) => {
				expect(pid).toBeGreaterThan(0);
				lifecycleEvents.push("start");
			},
			onStageProcessExited: () => {
				lifecycleEvents.push("exit");
			},
		});
		expect(mergedFailureResult.exitCode).toBe(1);
		expect(mergedFailureResult.failingTestFiles).toEqual([
			"test/runtime/a.test.ts",
			"test/runtime/b.integration.test.ts",
		]);
		expect(mergedFailureResult.durationMs).toBeGreaterThanOrEqual(0);
		expect(lifecycleEvents).toEqual(["start", "exit", "start", "exit", "start", "exit"]);
		const mergedInvocations = readInvocations();
		expect(mergedInvocations.map((item) => item.project)).toEqual([...STAGED_FULL_ROOT_TEST_PROJECTS]);
		for (const item of mergedInvocations) {
			expect(item.args.slice(0, 5)).toEqual(["run", "test:full", "--", "--project", item.project]);
			expect(item.args).toContain("--reporter=default");
			expect(item.args).toContain("--reporter=json");
			expect(item.outputFile).toMatch(new RegExp(`${item.project}\\.json$`));
			expect(item.outcomeFile).toMatch(new RegExp(`canary-outcome-${item.project}\\.json$`));
			expect(item.expectedTreeFp).toContain(commit1);
			expect(item.expectedEnvKey).toMatch(/^[0-9a-f]{64}$/u);
			expect(item.poolOverride).toBe("heavy-test");
			expect(item.priority).toBeNull();
			expect(existsSync(item.outputFile ?? "")).toBe(false);
			expect(existsSync(item.outcomeFile ?? "")).toBe(false);
		}
		expect(new Set(mergedInvocations.map((item) => item.outputFile)).size).toBe(3);
		expect(existsSync(dirname(mergedInvocations[0]?.outputFile ?? ""))).toBe(false);

		// 2. 三段全部通过：通过 runMainlineTestTrain（不传自定义 stageExecutor）验证全绿签发整树共享收据并推进水位
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": { exitCode: 0, stdout: "seg1 ok\n", vitestResults: [] },
					"runtime-integration-parallel": { exitCode: 0, stdout: "seg2 ok\n", vitestResults: [] },
					"runtime-integration-serial": { exitCode: 0, stdout: "seg3 ok\n", vitestResults: [] },
				},
				other: { exitCode: 0, stdout: "stage ok\n" },
			}),
		);
		const greenRun = await runMainlineTestTrain({
			repositoryPath: root,
			baseRef: "main",
			stateRootDirectory: stateRoot,
			receiptStoreRootDirectory: receiptRoot,
			env: fakeEnv,
		});
		expect(
			greenRun.outcome,
			JSON.stringify("runRecord" in greenRun ? greenRun.runRecord.stages : greenRun, null, 2),
		).toBe("passed");
		if (greenRun.outcome !== "passed") return;
		expect(greenRun.runRecord.receiptPaths["root-tests"]).toBeTruthy();
		expect(greenRun.watermarks.watermarksByPlatform[greenRun.runRecord.platformKey]?.lastGreenCommitSha).toBe(
			commit1,
		);
		const rootTestInvocations = readInvocations().filter((item) => item.args[1] === "test:full");
		expect(rootTestInvocations.map((item) => item.project)).toEqual([...STAGED_FULL_ROOT_TEST_PROJECTS]);

		// 3. 三段期间工作树漂移：第 1 段污染工作树后立即中止第 2/3 段，不签发收据、不推进水位
		const driftFixture = createTrainRepoFixture();
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": { exitCode: 0, mutateDirtyFile: true, vitestResults: [] },
					"runtime-integration-parallel": { exitCode: 0, vitestResults: [] },
					"runtime-integration-serial": { exitCode: 0, vitestResults: [] },
				},
			}),
		);
		const driftRun = await runMainlineTestTrain({
			repositoryPath: driftFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: driftFixture.stateRoot,
			receiptStoreRootDirectory: driftFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(driftRun.outcome).toBe("aborted");
		if (driftRun.outcome === "aborted") {
			expect(driftRun.runRecord.receiptPaths["root-tests"]).toBeUndefined();
			expect(driftRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(driftRun.runRecord.stages[0]?.errorSummary).toContain("工作树漂移");
		}
		expect(readInvocations().map((item) => item.project)).toEqual(["precommit-safe"]);

		// 4. 三段期间 A->B->A 或跨段依赖环境漂移：第 1 段修改 lockfile 立即中止后续分段，并拒绝签发收据
		const envDriftFixture = createTrainRepoFixture();
		mkdirSync(join(envDriftFixture.root, "node_modules"), { recursive: true });
		const lockfilePath = join(envDriftFixture.root, "node_modules", ".package-lock.json");
		writeFileSync(lockfilePath, JSON.stringify({ env: "A" }));
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": {
						exitCode: 0,
						mutateLockfilePath: lockfilePath,
						mutateLockfileContent: JSON.stringify({ env: "B" }),
						vitestResults: [],
					},
					"runtime-integration-parallel": { exitCode: 0, vitestResults: [] },
					"runtime-integration-serial": { exitCode: 0, vitestResults: [] },
				},
			}),
		);
		const envDriftExec = await defaultStageExecutor({
			stage: "root-tests",
			worktreePath: envDriftFixture.root,
			argv: ["npm", "run", "test:full"],
			env: fakeEnv,
			expectedCommitSha: envDriftFixture.commit1,
		});
		expect(envDriftExec.exitCode).toBe(1);
		expect(envDriftExec.integrityDrifted).toBe(true);
		expect(readInvocations().map((item) => item.project)).toEqual(["precommit-safe"]);

		// 5. 信号/护栏中止退出码（>=126 或 2）立即中止后续分段，且不向收据池写入 failed 投毒
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": { exitCode: 143, stderr: "SIGTERM\n" },
					"runtime-integration-parallel": { exitCode: 0 },
					"runtime-integration-serial": { exitCode: 0 },
				},
			}),
		);
		const signalFixture = createTrainRepoFixture();
		const signalRun = await runMainlineTestTrain({
			repositoryPath: signalFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: signalFixture.stateRoot,
			receiptStoreRootDirectory: signalFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(signalRun.outcome).toBe("aborted");
		if (signalRun.outcome === "aborted") {
			expect(signalRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(signalRun.runRecord.receiptPaths["root-tests"]).toBeUndefined();
		}
		expect(readInvocations().map((item) => item.project)).toEqual(["precommit-safe"]);

		// 6. 排队期间 A->B->A 持槽基线核验失败（postSlotBaselineMatched=false）：立即中止后续段、不签收据、不推进水位
		const slotDriftFixture = createTrainRepoFixture();
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": {
						exitCode: 0,
						vitestResults: [],
						canaryOutcome: { postSlotBaselineMatched: false, postExecBaselineMatched: false },
					},
					"runtime-integration-parallel": { exitCode: 0, vitestResults: [] },
					"runtime-integration-serial": { exitCode: 0, vitestResults: [] },
				},
			}),
		);
		const slotDriftRun = await runMainlineTestTrain({
			repositoryPath: slotDriftFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: slotDriftFixture.stateRoot,
			receiptStoreRootDirectory: slotDriftFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(slotDriftRun.outcome).toBe("aborted");
		if (slotDriftRun.outcome === "aborted") {
			expect(slotDriftRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(slotDriftRun.runRecord.stages[0]?.errorSummary).toContain("持槽基线核验失败");
		}
		expect(readInvocations().map((item) => item.project)).toEqual(["precommit-safe"]);

		// 7. 分段退出 0 但缺失或损坏 Vitest JSON 报告：fail-closed 拒判绿、不签收据
		const missingReportFixture = createTrainRepoFixture();
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": { exitCode: 0, skipVitestReport: true },
					"runtime-integration-parallel": { exitCode: 0, skipVitestReport: true },
					"runtime-integration-serial": { exitCode: 0, skipVitestReport: true },
				},
			}),
		);
		const missingReportRun = await runMainlineTestTrain({
			repositoryPath: missingReportFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: missingReportFixture.stateRoot,
			receiptStoreRootDirectory: missingReportFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(missingReportRun.outcome).toBe("aborted");
		if (missingReportRun.outcome === "aborted") {
			expect(missingReportRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(missingReportRun.runRecord.stages[0]?.errorSummary).toContain("缺少或无法解析 Vitest JSON 报告");
		}
		expect(readInvocations().map((item) => item.project)).toEqual(["precommit-safe"]);

		// 8. 前段普通失败（exitCode=1）后第 2 段信号中断（143）：保留中断码 143 与首段失败文件，且绝不写入结论性 failed 收据
		const mixedAbortFixture = createTrainRepoFixture();
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": {
						exitCode: 1,
						stdout: "precommit assertion failed\n",
						vitestResults: [{ file: "test/runtime/a.test.ts", status: "failed" }],
					},
					"runtime-integration-parallel": { exitCode: 143, stderr: "SIGTERM\n", skipCanaryOutcome: true },
					"runtime-integration-serial": { exitCode: 0, vitestResults: [] },
				},
			}),
		);
		const mixedAbortRun = await runMainlineTestTrain({
			repositoryPath: mixedAbortFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: mixedAbortFixture.stateRoot,
			receiptStoreRootDirectory: mixedAbortFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(mixedAbortRun.outcome).toBe("failed");
		if (mixedAbortRun.outcome === "failed") {
			expect(mixedAbortRun.runRecord.stages[0]?.exitCode).toBe(143);
			expect(mixedAbortRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(mixedAbortRun.runRecord.failingTestFiles).toEqual(["test/runtime/a.test.ts"]);
		}
		expect(readInvocations().map((item) => item.project)).toEqual(["precommit-safe", "runtime-integration-parallel"]);

		// 9. 首段提取失败文件后第 2 段工作树漂移：拒签收据同时保留首段失败文件供归因诊断
		const driftPreserveFixture = createTrainRepoFixture();
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": {
						exitCode: 1,
						stdout: "first failed\n",
						vitestResults: [{ file: "test/runtime/a.test.ts", status: "failed" }],
					},
					"runtime-integration-parallel": { exitCode: 0, mutateDirtyFile: true, vitestResults: [] },
					"runtime-integration-serial": { exitCode: 0, vitestResults: [] },
				},
			}),
		);
		const driftPreserveRun = await runMainlineTestTrain({
			repositoryPath: driftPreserveFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: driftPreserveFixture.stateRoot,
			receiptStoreRootDirectory: driftPreserveFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(driftPreserveRun.outcome).toBe("failed");
		if (driftPreserveRun.outcome === "failed") {
			expect(driftPreserveRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(driftPreserveRun.runRecord.stages[0]?.failingTestFiles).toEqual(["test/runtime/a.test.ts"]);
			expect(driftPreserveRun.runRecord.failingTestFiles).toEqual(["test/runtime/a.test.ts"]);
		}
		expect(readInvocations().map((item) => item.project)).toEqual(["precommit-safe", "runtime-integration-parallel"]);

		// 10. 首段无 JSON 失败、后两段成功：errorSummary 聚焦首段失败信息，不被后段成功输出淹没
		const summaryFocusFixture = createTrainRepoFixture();
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": { exitCode: 1, stdout: "first-segment-init-boom\n", skipVitestReport: true },
					"runtime-integration-parallel": { exitCode: 0, stdout: "parallel all passed\n", vitestResults: [] },
					"runtime-integration-serial": { exitCode: 0, stdout: "serial all passed\n", vitestResults: [] },
				},
			}),
		);
		const summaryFocusRun = await runMainlineTestTrain({
			repositoryPath: summaryFocusFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: summaryFocusFixture.stateRoot,
			receiptStoreRootDirectory: summaryFocusFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(summaryFocusRun.outcome).toBe("failed");
		if (summaryFocusRun.outcome === "failed") {
			expect(summaryFocusRun.runRecord.stages[0]?.errorSummary).toContain("[root-tests:precommit-safe]");
			expect(summaryFocusRun.runRecord.stages[0]?.errorSummary).toContain("first-segment-init-boom");
		}

		// 11. 外层退出 0 但 Vitest JSON 报告存在顶层失败标记或无名失败条目：root-tests 与 web:test 均 fail-closed 拒判绿、不签收据
		const sneakyReportFixture = createTrainRepoFixture();
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": {
						exitCode: 0,
						rawVitestReport: JSON.stringify({
							success: false,
							numFailedTests: 1,
							testResults: [{ status: "failed" }],
						}),
					},
					"runtime-integration-parallel": { exitCode: 0, vitestResults: [] },
					"runtime-integration-serial": { exitCode: 0, vitestResults: [] },
				},
				other: {
					exitCode: 0,
					rawVitestReport: JSON.stringify({
						success: false,
						numFailedTests: 1,
						testResults: [{ status: "failed" }],
					}),
				},
			}),
		);
		const sneakyRootRun = await runMainlineTestTrain({
			repositoryPath: sneakyReportFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: sneakyReportFixture.stateRoot,
			receiptStoreRootDirectory: sneakyReportFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(sneakyRootRun.outcome).toBe("aborted");
		if (sneakyRootRun.outcome === "aborted") {
			expect(sneakyRootRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(sneakyRootRun.runRecord.stages[0]?.errorSummary).toContain("失败标记或异常条目");
		}
		const sneakyWebRun = await runMainlineTestTrain({
			repositoryPath: sneakyReportFixture.root,
			baseRef: "main",
			stages: ["web:test"],
			stateRootDirectory: sneakyReportFixture.stateRoot,
			receiptStoreRootDirectory: sneakyReportFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(sneakyWebRun.outcome).toBe("aborted");
		if (sneakyWebRun.outcome === "aborted") {
			expect(sneakyWebRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(sneakyWebRun.runRecord.stages[0]?.errorSummary).toContain("失败标记或异常条目");
		}

		// 12. 外层 npm 退出 0 但 canary 记录非零退出码：fail-closed 拒判绿、中止后续段、不签收据
		const canaryConflictFixture = createTrainRepoFixture();
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": {
						exitCode: 0,
						vitestResults: [],
						canaryOutcome: { exitCode: 1, originalChildExitCode: 1 },
					},
					"runtime-integration-parallel": { exitCode: 0, vitestResults: [] },
					"runtime-integration-serial": { exitCode: 0, vitestResults: [] },
				},
			}),
		);
		const canaryConflictRun = await runMainlineTestTrain({
			repositoryPath: canaryConflictFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: canaryConflictFixture.stateRoot,
			receiptStoreRootDirectory: canaryConflictFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(canaryConflictRun.outcome).toBe("aborted");
		if (canaryConflictRun.outcome === "aborted") {
			expect(canaryConflictRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(canaryConflictRun.runRecord.stages[0]?.errorSummary).toContain("canary 记录非零退出");
		}
		expect(readInvocations().map((item) => item.project)).toEqual(["precommit-safe"]);

		// 取证不可用仍拒签，但不得伪造篡改证据或业务红灯。
		const unavailable = createTrainRepoFixture();
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": {
						exitCode: 1,
						canaryOutcome: { canaryDrifted: true, mutationCategories: ["evidence-unavailable"] },
					},
				},
			}),
		);
		const missingEvidence = await runMainlineTestTrain({
			repositoryPath: unavailable.root,
			stateRootDirectory: unavailable.stateRoot,
			receiptStoreRootDirectory: unavailable.receiptRoot,
			env: fakeEnv,
			stages: ["root-tests"],
		});
		expect(missingEvidence.outcome).toBe("aborted");
		if ("runRecord" in missingEvidence) expect(missingEvidence.runRecord.receiptPaths).toEqual({});
		writeFileSync(invocationsLogPath, "");
		// 13. 进入 canary 前失败（如 test:policy 违规返回 1，未生成 canary 结果文件）：保留真实错误诊断输出
		const preCanaryFailFixture = createTrainRepoFixture();
		writeFileSync(invocationsLogPath, "");
		writeFileSync(
			mockBehaviorPath,
			JSON.stringify({
				projects: {
					"precommit-safe": {
						exitCode: 1,
						stderr: "policy-violation: test/foo.test.ts:42 forbidden git init\n",
						skipCanaryOutcome: true,
						skipVitestReport: true,
					},
					"runtime-integration-parallel": { exitCode: 0, vitestResults: [] },
					"runtime-integration-serial": { exitCode: 0, vitestResults: [] },
				},
			}),
		);
		const preCanaryFailRun = await runMainlineTestTrain({
			repositoryPath: preCanaryFailFixture.root,
			baseRef: "main",
			stages: ["root-tests"],
			stateRootDirectory: preCanaryFailFixture.stateRoot,
			receiptStoreRootDirectory: preCanaryFailFixture.receiptRoot,
			env: fakeEnv,
		});
		expect(preCanaryFailRun.outcome).toBe("failed");
		if (preCanaryFailRun.outcome === "failed") {
			expect(preCanaryFailRun.interrupted).toBe(false);
			expect(preCanaryFailRun.completeCoverage).toBe(false);
			expect(preCanaryFailRun.runRecord.stages[0]?.receiptPath).toBeNull();
			expect(preCanaryFailRun.runRecord.stages[0]?.errorSummary).toContain(
				"policy-violation: test/foo.test.ts:42 forbidden git init",
			);
		}
		expect(readInvocations().map((item) => item.project)).toEqual(["precommit-safe"]);
	});
});
