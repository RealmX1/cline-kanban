import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	acquireIncrementalFullSuiteLedgerLock,
	applyIncrementalBatchOutcomeToLedger,
	captureIncrementalCandidateSnapshot,
	computeChangedFilesBetweenIncrementalSnapshots,
	evictInvalidatedFilesBeforeIncrementalRound,
	INCREMENTAL_LEDGER_SCHEMA_VERSION,
	type IncrementalFullSuiteLedger,
	parseVitestJsonTestFileResults,
	planIncrementalFullSuiteResume,
	readIncrementalFullSuiteLedger,
	writeIncrementalFullSuiteLedger,
} from "../../../src/validation-cache/incremental-full-suite-ledger";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

describe("incremental-full-suite-ledger", () => {
	const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];

	afterEach(() => {
		while (activeFixtures.length > 0) {
			activeFixtures.pop()?.cleanup();
		}
	});

	const allFilesByProject = {
		"precommit-safe": ["test/runtime/a.test.ts", "test/runtime/b.test.ts", "test/runtime/c.test.ts"],
		"runtime-integration-parallel": [
			"test/integration/p1.integration.test.ts",
			"test/integration/p2.integration.test.ts",
		],
		"runtime-integration-serial": ["test/runtime/deployment/s1.integration.test.ts"],
	};

	function createSampleLedger(overrides?: Partial<IncrementalFullSuiteLedger>): IncrementalFullSuiteLedger {
		return {
			schemaVersion: INCREMENTAL_LEDGER_SCHEMA_VERSION,
			ledgerId: "test-ledger",
			gitCommonDirectory: "/tmp/repo/.git",
			worktreePath: "/tmp/repo",
			environmentKeySha256: "env-sha-v1",
			platformKey: "darwin-arm64-node22",
			createdAtIso: "2026-12-10T01:00:00.000Z",
			updatedAtIso: "2026-12-10T01:10:00.000Z",
			lastCandidateCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			lastCandidateTreeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
			lastCandidateWorktreeFingerprintSha256: "fp-1",
			lastCandidateDirtyFileHashesByPath: {},
			fileRecordsByPath: {
				"test/runtime/a.test.ts": {
					testFile: "test/runtime/a.test.ts",
					project: "precommit-safe",
					status: "passed",
					durationMs: 100,
					verifiedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					verifiedTreeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					verifiedWorktreeFingerprintSha256: "fp-1",
					observedAtIso: "2026-12-10T01:05:00.000Z",
				},
				"test/runtime/b.test.ts": {
					testFile: "test/runtime/b.test.ts",
					project: "precommit-safe",
					status: "passed",
					durationMs: 120,
					verifiedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					verifiedTreeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					verifiedWorktreeFingerprintSha256: "fp-1",
					observedAtIso: "2026-12-10T01:05:00.000Z",
				},
				"test/runtime/c.test.ts": {
					testFile: "test/runtime/c.test.ts",
					project: "precommit-safe",
					status: "passed",
					durationMs: 90,
					verifiedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					verifiedTreeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					verifiedWorktreeFingerprintSha256: "fp-1",
					observedAtIso: "2026-12-10T01:05:00.000Z",
				},
				"test/integration/p1.integration.test.ts": {
					testFile: "test/integration/p1.integration.test.ts",
					project: "runtime-integration-parallel",
					status: "passed",
					durationMs: 500,
					verifiedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					verifiedTreeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					verifiedWorktreeFingerprintSha256: "fp-1",
					observedAtIso: "2026-12-10T01:06:00.000Z",
				},
				"test/integration/p2.integration.test.ts": {
					testFile: "test/integration/p2.integration.test.ts",
					project: "runtime-integration-parallel",
					status: "passed",
					durationMs: 450,
					verifiedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					verifiedTreeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					verifiedWorktreeFingerprintSha256: "fp-1",
					observedAtIso: "2026-12-10T01:06:00.000Z",
				},
				"test/runtime/deployment/s1.integration.test.ts": {
					testFile: "test/runtime/deployment/s1.integration.test.ts",
					project: "runtime-integration-serial",
					status: "failed",
					durationMs: 800,
					verifiedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					verifiedTreeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					verifiedWorktreeFingerprintSha256: "fp-1",
					observedAtIso: "2026-12-10T01:08:00.000Z",
				},
			},
			roundHistory: [],
			...overrides,
		};
	}

	it("修复循环仅修改失败测试文件时，仅优先复测该失败文件，其余已通过测试零重跑且口径标为 incremental-composite", () => {
		const ledger = createSampleLedger();
		const plan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["test/runtime/deployment/s1.integration.test.ts"],
			reverseDependenciesByTarget: new Map(),
			affectedIntegrationSelector: () => [],
		});

		expect(plan.mode).toBe("incremental-resume");
		expect(plan.coverageMode).toBe("incremental-composite");
		expect(plan.priorityFailedFilesByProject["runtime-integration-serial"]).toEqual([
			"test/runtime/deployment/s1.integration.test.ts",
		]);
		expect(plan.remainingFilesToRunByProject["precommit-safe"]).toEqual([]);
		expect(plan.remainingFilesToRunByProject["runtime-integration-parallel"]).toEqual([]);
		expect(plan.carriedOverPassedFiles).toHaveLength(5);
		expect(plan.totalFilesToExecute).toBe(1);
	});

	it("修复涉及普通 src 源码时按反向图与领域映射精确失活；命中全局配置或环境变化时保守重置全量", () => {
		const ledger = createSampleLedger();
		const reverseGraph = new Map<string, string[]>([["src/feature/foo.ts", ["test/runtime/b.test.ts"]]]);
		const srcFixPlan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["src/feature/foo.ts"],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => ["test/integration/p2.integration.test.ts"],
		});
		expect(srcFixPlan.mode).toBe("incremental-resume");
		expect(srcFixPlan.priorityFailedFilesByProject["runtime-integration-serial"]).toEqual([
			"test/runtime/deployment/s1.integration.test.ts",
		]);
		expect(srcFixPlan.remainingFilesToRunByProject["precommit-safe"]).toEqual(["test/runtime/b.test.ts"]);
		expect(srcFixPlan.remainingFilesToRunByProject["runtime-integration-parallel"]).toEqual([
			"test/integration/p2.integration.test.ts",
		]);
		expect(srcFixPlan.carriedOverPassedFiles).toEqual([
			"test/runtime/a.test.ts",
			"test/runtime/c.test.ts",
			"test/integration/p1.integration.test.ts",
		]);

		// 修改 vitest.config.ts → 保守全量重置且口径回归 direct-full-tree
		const configPlan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["vitest.config.ts"],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => [],
		});
		expect(configPlan.mode).toBe("full-invalidated-by-config");
		expect(configPlan.coverageMode).toBe("direct-full-tree");
		expect(configPlan.totalFilesToExecute).toBe(6);
		expect(configPlan.carriedOverPassedFiles).toEqual([]);
		// 全局配置失活仍保留上轮失败文件的快败优先级（先于全量 web:test 复测）
		expect(configPlan.priorityFailedFilesByProject["runtime-integration-serial"]).toEqual([
			"test/runtime/deployment/s1.integration.test.ts",
		]);

		// 修改串行清单把上轮失败的 parallel 集成测试迁移到 serial 时，仍必须落入 serial 优先批次（早于 web:test:full）
		const ledgerWithParallelFail = createSampleLedger({
			fileRecordsByPath: {
				...ledger.fileRecordsByPath,
				"test/integration/p1.integration.test.ts": {
					testFile: "test/integration/p1.integration.test.ts",
					project: "runtime-integration-parallel",
					status: "failed",
					durationMs: 200,
					verifiedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					verifiedTreeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					verifiedWorktreeFingerprintSha256: "fp-1",
					observedAtIso: "2026-12-10T01:09:00.000Z",
				},
			},
		});
		const migratedSerialPlan = planIncrementalFullSuiteResume({
			previousLedger: ledgerWithParallelFail,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: {
				"precommit-safe": allFilesByProject["precommit-safe"],
				"runtime-integration-parallel": ["test/integration/p2.integration.test.ts"],
				"runtime-integration-serial": [
					"test/integration/p1.integration.test.ts",
					"test/runtime/deployment/s1.integration.test.ts",
				],
			},
			diffFilesSinceLastRound: ["test/runtime-integration-serial-files.ts"],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => [],
		});
		expect(migratedSerialPlan.mode).toBe("full-invalidated-by-config");
		expect(migratedSerialPlan.priorityFailedFilesByProject["runtime-integration-serial"]).toEqual([
			"test/integration/p1.integration.test.ts",
			"test/runtime/deployment/s1.integration.test.ts",
		]);

		// 环境指纹变更 → 保守重置全量
		const envChangedPlan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v2",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: [],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => [],
		});
		expect(envChangedPlan.mode).toBe("full-initial");
		expect(envChangedPlan.totalFilesToExecute).toBe(6);
	});

	it("在真实隔离 Git 仓库中准确追踪跨提交与脏 WIP 变更集、读写账本并解析 Vitest JSON 结果", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "incremental-ledger-git",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "src"), { recursive: true });
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
		writeFileSync(join(root, "test", "a.test.ts"), "export {};\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "base",
			authorAndCommitterIsoDate: "2026-12-10T01:00:00Z",
		});

		const snap1 = captureIncrementalCandidateSnapshot(root);
		expect(snap1.isClean).toBe(true);

		writeFileSync(join(root, "test", "a.test.ts"), "export const fixed = true;\n");
		const snap2 = captureIncrementalCandidateSnapshot(root);
		expect(snap2.isClean).toBe(false);
		expect(
			computeChangedFilesBetweenIncrementalSnapshots({
				repositoryPath: root,
				previousCommitSha: snap1.commitSha,
				previousDirtyFileHashesByPath: snap1.dirtyFileHashesByPath,
				currentSnapshot: snap2,
			}),
		).toEqual(["test/a.test.ts"]);

		const ledgerPath = join(fixture.fixtureRootDirectoryPath, "ledgers", "l1.json");
		const sample = createSampleLedger();
		await writeIncrementalFullSuiteLedger(ledgerPath, sample);
		const reloaded = await readIncrementalFullSuiteLedger(ledgerPath);
		expect(reloaded?.ledgerId).toBe("test-ledger");

		const parsedResults = parseVitestJsonTestFileResults(
			JSON.stringify({
				testResults: [
					{ name: join(root, "test/a.test.ts"), status: "passed", startTime: 1000, endTime: 1450 },
					{ name: join(root, "test/b.test.ts"), status: "failed", startTime: 2000, endTime: 2300 },
				],
			}),
			root,
		);
		expect(parsedResults).toEqual([
			{ testFile: "test/a.test.ts", status: "passed", durationMs: 450 },
			{ testFile: "test/b.test.ts", status: "failed", durationMs: 300 },
		]);

		// macOS /tmp -> /private/tmp 符号链接路径归一化测试
		const symlinkedRepoPath = join(fixture.fixtureRootDirectoryPath, "repo-symlink");
		symlinkSync(root, symlinkedRepoPath);
		const symlinkParsed = parseVitestJsonTestFileResults(
			JSON.stringify({
				testResults: [{ name: join(root, "test/a.test.ts"), status: "passed", startTime: 100, endTime: 250 }],
			}),
			symlinkedRepoPath,
		);
		expect(symlinkParsed).toEqual([{ testFile: "test/a.test.ts", status: "passed", durationMs: 150 }]);
	});

	it("快败前预清除失活测试防复活，且非零退出无单文件失败（如 canary 失败）整批 fail-closed 标为 failed", () => {
		// 1. 场景：Round 1 全过；Round 2 改共享模块同时失活 a 与 b，a 快败早退导致 b 未跑；
		//    Round 3 无新 diff 时，b 必须仍在待跑清单中，绝不能从旧 passed 记录复活！
		const round1Ledger = createSampleLedger({
			fileRecordsByPath: {
				...createSampleLedger().fileRecordsByPath,
				"test/runtime/deployment/s1.integration.test.ts": {
					testFile: "test/runtime/deployment/s1.integration.test.ts",
					project: "runtime-integration-serial",
					status: "passed",
					durationMs: 300,
					verifiedCommitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
					verifiedTreeOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
					verifiedWorktreeFingerprintSha256: "fp-1",
					observedAtIso: "2026-12-10T01:08:00.000Z",
				},
			},
		});
		const reverseGraph = new Map<string, string[]>([
			["src/shared.ts", ["test/runtime/a.test.ts", "test/runtime/b.test.ts"]],
		]);
		const round2Plan = planIncrementalFullSuiteResume({
			previousLedger: round1Ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["src/shared.ts"],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => [],
		});
		expect(round2Plan.remainingFilesToRunByProject["precommit-safe"]).toEqual([
			"test/runtime/a.test.ts",
			"test/runtime/b.test.ts",
		]);

		const round2Snapshot = {
			commitSha: "cccccccccccccccccccccccccccccccccccccccc",
			treeOid: "dddddddddddddddddddddddddddddddddddddddd",
			isClean: true,
			dirtyFileHashesByPath: {},
			worktreeFingerprintSha256: "fp-2",
		};
		const evictedLedger = evictInvalidatedFilesBeforeIncrementalRound({
			ledger: round1Ledger,
			plan: round2Plan,
			allLiveTestFiles: Object.values(allFilesByProject).flat(),
			currentSnapshot: round2Snapshot,
			observedAtIso: "2026-12-10T02:00:00.000Z",
		});
		// a 跑了并失败，b 因快败根本没跑
		const afterFastFail = applyIncrementalBatchOutcomeToLedger({
			ledger: evictedLedger,
			project: "precommit-safe",
			expectedFiles: ["test/runtime/a.test.ts"],
			parsedResults: [{ testFile: "test/runtime/a.test.ts", status: "failed", durationMs: 50 }],
			exitCode: 1,
			currentSnapshot: round2Snapshot,
			observedAtIso: "2026-12-10T02:00:05.000Z",
		});

		const round3Plan = planIncrementalFullSuiteResume({
			previousLedger: afterFastFail.ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: [],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => [],
		});
		expect(round3Plan.priorityFailedFilesByProject["precommit-safe"]).toEqual(["test/runtime/a.test.ts"]);
		expect(round3Plan.remainingFilesToRunByProject["precommit-safe"]).toEqual(["test/runtime/b.test.ts"]);
		expect(round3Plan.carriedOverPassedFiles).not.toContain("test/runtime/b.test.ts");

		// 2. 非零退出（如 mutation canary 失败）但 JSON 中全部测试为 passed → 必须 fail-closed 整批标 failed
		const canaryFailure = applyIncrementalBatchOutcomeToLedger({
			ledger: evictedLedger,
			project: "precommit-safe",
			expectedFiles: ["test/runtime/a.test.ts", "test/runtime/b.test.ts"],
			parsedResults: [
				{ testFile: "test/runtime/a.test.ts", status: "passed", durationMs: 30 },
				{ testFile: "test/runtime/b.test.ts", status: "passed", durationMs: 40 },
			],
			exitCode: 1,
			currentSnapshot: round2Snapshot,
			observedAtIso: "2026-12-10T02:01:00.000Z",
		});
		expect(canaryFailure.failedFiles).toEqual(["test/runtime/a.test.ts", "test/runtime/b.test.ts"]);
		expect(canaryFailure.ledger.fileRecordsByPath["test/runtime/a.test.ts"]?.status).toBe("failed");
		expect(canaryFailure.ledger.fileRecordsByPath["test/runtime/b.test.ts"]?.status).toBe("failed");

		// 3. 非零退出且 JSON 缺失预期文件 b（疑似 worker 崩溃/截断）→ 绝不保留 a 为 passed，整批标 failed！
		const truncatedBatch = applyIncrementalBatchOutcomeToLedger({
			ledger: evictedLedger,
			project: "precommit-safe",
			expectedFiles: ["test/runtime/a.test.ts", "test/runtime/b.test.ts"],
			parsedResults: [{ testFile: "test/runtime/a.test.ts", status: "passed", durationMs: 25 }],
			exitCode: 1,
			currentSnapshot: round2Snapshot,
			observedAtIso: "2026-12-10T02:02:00.000Z",
		});
		expect(truncatedBatch.failedFiles).toEqual(["test/runtime/a.test.ts", "test/runtime/b.test.ts"]);
		expect(truncatedBatch.ledger.fileRecordsByPath["test/runtime/a.test.ts"]?.status).toBe("failed");
		expect(truncatedBatch.ledger.fileRecordsByPath["test/runtime/b.test.ts"]?.status).toBe("failed");

		// 4. 驱逐失活 passed 时必须保留其他 project 存活文件的既有 failed 优先标记（静态检查失败或前序快败后不丢优先级）
		const ledgerWithPendingFail = createSampleLedger();
		const planWithFail = planIncrementalFullSuiteResume({
			previousLedger: ledgerWithPendingFail,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["src/shared.ts"],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => [],
		});
		const afterEvict = evictInvalidatedFilesBeforeIncrementalRound({
			ledger: ledgerWithPendingFail,
			plan: planWithFail,
			allLiveTestFiles: Object.values(allFilesByProject).flat(),
			currentSnapshot: round2Snapshot,
			observedAtIso: "2026-12-10T02:03:00.000Z",
		});
		// 失活的 passed (a, b) 已驱逐，但既有 failed (s1) 仍保留 failed 优先级
		expect(afterEvict.fileRecordsByPath["test/runtime/a.test.ts"]).toBeUndefined();
		expect(afterEvict.fileRecordsByPath["test/runtime/deployment/s1.integration.test.ts"]?.status).toBe("failed");
	});

	it("账本内核互斥锁阻止并发写冲突，且跨仓库或跨工作树复用账本自动重置全量", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "incremental-ledger-lock",
		});
		activeFixtures.push(fixture);
		const ledgerPath = join(fixture.fixtureRootDirectoryPath, "ledgers", "shared.json");

		const lock1 = await acquireIncrementalFullSuiteLedgerLock(ledgerPath);
		expect(lock1.acquired).toBe(true);
		const lock2 = await acquireIncrementalFullSuiteLedgerLock(ledgerPath);
		expect(lock2.acquired).toBe(false);
		if (lock1.acquired) {
			await lock1.release();
		}
		const lock3 = await acquireIncrementalFullSuiteLedgerLock(ledgerPath);
		expect(lock3.acquired).toBe(true);
		if (lock3.acquired) {
			await lock3.release();
		}

		const ledger = createSampleLedger({
			gitCommonDirectory: "/tmp/repo-a/.git",
			worktreePath: "/tmp/repo-a/wt-1",
		});
		const wrongWorktreePlan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentGitCommonDirectory: "/tmp/repo-a/.git",
			currentWorktreePath: "/tmp/repo-a/wt-2",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: [],
			reverseDependenciesByTarget: new Map(),
			affectedIntegrationSelector: () => [],
		});
		expect(wrongWorktreePlan.mode).toBe("full-initial");
		expect(wrongWorktreePlan.totalFilesToExecute).toBe(6);
	});

	it("脚本改动不被当作纯文档，未知影响面按逐文件兜底，且不被既有失败集成测试掩盖", () => {
		const ledger = createSampleLedger();
		const reverseGraph = new Map<string, string[]>([["src/feature/foo.ts", ["test/runtime/b.test.ts"]]]);

		// 1. .codex/skills 下的可执行脚本绝不视为 docs-only，必须保守失活
		const scriptChangePlan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: [".codex/skills/cline-kanban-local-deploy/scripts/helper.mjs"],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => [],
		});
		expect(scriptChangePlan.totalFilesToExecute).toBe(6);

		// 2. 既有已知影响的 src/feature/foo.ts，又有无映射的未知脚本 scripts/custom.ts → 按文件独立兜底，不漏测！
		const mixedPlan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["src/feature/foo.ts", "scripts/custom.ts"],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => [],
		});
		expect(mixedPlan.totalFilesToExecute).toBe(6);

		// 3. src/core/new-unmapped.ts 未命中集成映射，即便账本已有上轮失败的 s1.integration.test.ts，
		//    本轮仍必须保守失活全部集成测试（不得被旧失败项掩盖）
		const unmappedCorePlan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["src/core/new-unmapped.ts"],
			reverseDependenciesByTarget: new Map([["src/core/new-unmapped.ts", ["test/runtime/a.test.ts"]]]),
			affectedIntegrationSelector: () => [],
		});
		expect(unmappedCorePlan.remainingFilesToRunByProject["runtime-integration-parallel"]).toEqual([
			"test/integration/p1.integration.test.ts",
			"test/integration/p2.integration.test.ts",
		]);
		expect(unmappedCorePlan.priorityFailedFilesByProject["runtime-integration-serial"]).toEqual([
			"test/runtime/deployment/s1.integration.test.ts",
		]);
	});
});
