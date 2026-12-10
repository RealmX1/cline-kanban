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
	type IncrementalTestFileRecord,
	type IncrementalTestProject,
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
		while (activeFixtures.length > 0) activeFixtures.pop()?.cleanup();
	});

	const allFilesByProject: Record<IncrementalTestProject, string[]> = {
		"precommit-safe": ["test/runtime/a.test.ts", "test/runtime/b.test.ts", "test/runtime/c.test.ts"],
		"runtime-integration-parallel": [
			"test/integration/p1.integration.test.ts",
			"test/integration/p2.integration.test.ts",
		],
		"runtime-integration-serial": ["test/runtime/deployment/s1.integration.test.ts"],
	};

	function makeRecord(
		testFile: string,
		project: IncrementalTestProject,
		status: "passed" | "failed" = "passed",
	): IncrementalTestFileRecord {
		return {
			testFile,
			project,
			status,
			durationMs: 100,
			verifiedCommitSha: "a".repeat(40),
			verifiedTreeOid: "b".repeat(40),
			verifiedWorktreeFingerprintSha256: "fp-1",
			observedAtIso: "2026-12-10T01:05:00.000Z",
		};
	}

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
			lastCandidateCommitSha: "a".repeat(40),
			lastCandidateTreeOid: "b".repeat(40),
			lastCandidateWorktreeFingerprintSha256: "fp-1",
			lastCandidateDirtyFileHashesByPath: {},
			fileRecordsByPath: {
				"test/runtime/a.test.ts": makeRecord("test/runtime/a.test.ts", "precommit-safe"),
				"test/runtime/b.test.ts": makeRecord("test/runtime/b.test.ts", "precommit-safe"),
				"test/runtime/c.test.ts": makeRecord("test/runtime/c.test.ts", "precommit-safe"),
				"test/integration/p1.integration.test.ts": makeRecord(
					"test/integration/p1.integration.test.ts",
					"runtime-integration-parallel",
				),
				"test/integration/p2.integration.test.ts": makeRecord(
					"test/integration/p2.integration.test.ts",
					"runtime-integration-parallel",
				),
				"test/runtime/deployment/s1.integration.test.ts": makeRecord(
					"test/runtime/deployment/s1.integration.test.ts",
					"runtime-integration-serial",
					"failed",
				),
			},
			roundHistory: [],
			...overrides,
		};
	}

	it("修复仅改失败测试或普通源码时精确失活并标 incremental-composite；配置/环境/工作树变化重置全量且保留快败优先级", () => {
		const ledger = createSampleLedger();
		const reverseGraph = new Map<string, string[]>([["src/feature/foo.ts", ["test/runtime/b.test.ts"]]]);

		// 1. 仅改失败测试文件 → 仅跑 1 文件，结转 5 文件
		const testOnlyPlan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["test/runtime/deployment/s1.integration.test.ts"],
			reverseDependenciesByTarget: new Map(),
			affectedIntegrationSelector: () => [],
		});
		expect(testOnlyPlan.mode).toBe("incremental-resume");
		expect(testOnlyPlan.coverageMode).toBe("incremental-composite");
		expect(testOnlyPlan.priorityFailedFilesByProject["runtime-integration-serial"]).toEqual([
			"test/runtime/deployment/s1.integration.test.ts",
		]);
		expect(testOnlyPlan.carriedOverPassedFiles).toHaveLength(5);
		expect(testOnlyPlan.totalFilesToExecute).toBe(1);

		// 2. 改普通 src 源码 → 反向图 + 集成映射精确失活
		const srcPlan = planIncrementalFullSuiteResume({
			previousLedger: ledger,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["src/feature/foo.ts"],
			reverseDependenciesByTarget: reverseGraph,
			affectedIntegrationSelector: () => ["test/integration/p2.integration.test.ts"],
		});
		expect(srcPlan.remainingFilesToRunByProject["precommit-safe"]).toEqual(["test/runtime/b.test.ts"]);
		expect(srcPlan.remainingFilesToRunByProject["runtime-integration-parallel"]).toEqual([
			"test/integration/p2.integration.test.ts",
		]);
		expect(srcPlan.carriedOverPassedFiles).toEqual([
			"test/runtime/a.test.ts",
			"test/runtime/c.test.ts",
			"test/integration/p1.integration.test.ts",
		]);

		// 3. 全局配置失活（含将失败测试迁入 serial 清单）→ 0 结转 direct-full-tree，但保留上轮失败项快败优先
		const migratedLedger = createSampleLedger({
			fileRecordsByPath: {
				...ledger.fileRecordsByPath,
				"test/integration/p1.integration.test.ts": makeRecord(
					"test/integration/p1.integration.test.ts",
					"runtime-integration-parallel",
					"failed",
				),
			},
		});
		const configPlan = planIncrementalFullSuiteResume({
			previousLedger: migratedLedger,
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
		expect(configPlan.mode).toBe("full-invalidated-by-config");
		expect(configPlan.coverageMode).toBe("direct-full-tree");
		expect(configPlan.carriedOverPassedFiles).toEqual([]);
		expect(configPlan.priorityFailedFilesByProject["runtime-integration-serial"]).toEqual([
			"test/integration/p1.integration.test.ts",
			"test/runtime/deployment/s1.integration.test.ts",
		]);

		// 4. 环境变化或跨工作树 → 重置 full-initial
		expect(
			planIncrementalFullSuiteResume({
				previousLedger: ledger,
				currentEnvironmentKeySha256: "env-sha-v2",
				currentAllTestFilesByProject: allFilesByProject,
				diffFilesSinceLastRound: [],
				reverseDependenciesByTarget: reverseGraph,
				affectedIntegrationSelector: () => [],
			}).mode,
		).toBe("full-initial");
		expect(
			planIncrementalFullSuiteResume({
				previousLedger: createSampleLedger({ worktreePath: "/tmp/repo/wt-1" }),
				currentEnvironmentKeySha256: "env-sha-v1",
				currentGitCommonDirectory: "/tmp/repo/.git",
				currentWorktreePath: "/tmp/repo/wt-2",
				currentAllTestFilesByProject: allFilesByProject,
				diffFilesSinceLastRound: [],
				reverseDependenciesByTarget: new Map(),
				affectedIntegrationSelector: () => [],
			}).mode,
		).toBe("full-initial");
	});

	it("快败前预清除失活测试防复活，非零退出缺项/canary 整批标红，未知脚本与未映射核心模块逐文件保守兜底", () => {
		const round1Ledger = createSampleLedger({
			fileRecordsByPath: {
				...createSampleLedger().fileRecordsByPath,
				"test/runtime/deployment/s1.integration.test.ts": makeRecord(
					"test/runtime/deployment/s1.integration.test.ts",
					"runtime-integration-serial",
					"passed",
				),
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
		const round2Snap = {
			commitSha: "c".repeat(40),
			treeOid: "d".repeat(40),
			isClean: true,
			dirtyFileHashesByPath: {},
			worktreeFingerprintSha256: "fp-2",
		};
		const evicted = evictInvalidatedFilesBeforeIncrementalRound({
			ledger: round1Ledger,
			plan: round2Plan,
			allLiveTestFiles: Object.values(allFilesByProject).flat(),
			currentSnapshot: round2Snap,
			observedAtIso: "2026-12-10T02:00:00.000Z",
		});
		// a 快败导致 b 未跑，下轮无新 diff 时 b 仍在待跑清单不复活
		const afterFastFail = applyIncrementalBatchOutcomeToLedger({
			ledger: evicted,
			project: "precommit-safe",
			expectedFiles: ["test/runtime/a.test.ts"],
			parsedResults: [{ testFile: "test/runtime/a.test.ts", status: "failed", durationMs: 50 }],
			exitCode: 1,
			currentSnapshot: round2Snap,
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

		// 非零退出无单文件失败（canary）或缺失预期文件（crash）均整批标 failed
		for (const parsedResults of [
			[
				{ testFile: "test/runtime/a.test.ts", status: "passed" as const, durationMs: 20 },
				{ testFile: "test/runtime/b.test.ts", status: "passed" as const, durationMs: 20 },
			],
			[{ testFile: "test/runtime/a.test.ts", status: "passed" as const, durationMs: 20 }],
		]) {
			const res = applyIncrementalBatchOutcomeToLedger({
				ledger: evicted,
				project: "precommit-safe",
				expectedFiles: ["test/runtime/a.test.ts", "test/runtime/b.test.ts"],
				parsedResults,
				exitCode: 1,
				currentSnapshot: round2Snap,
				observedAtIso: "2026-12-10T02:01:00.000Z",
			});
			expect(res.failedFiles).toEqual(["test/runtime/a.test.ts", "test/runtime/b.test.ts"]);
		}

		// 驱逐失活 passed 时保留跨 project 的既有 failed 优先级
		const ledgerWithFail = createSampleLedger();
		const afterEvictKeepFail = evictInvalidatedFilesBeforeIncrementalRound({
			ledger: ledgerWithFail,
			plan: planIncrementalFullSuiteResume({
				previousLedger: ledgerWithFail,
				currentEnvironmentKeySha256: "env-sha-v1",
				currentAllTestFilesByProject: allFilesByProject,
				diffFilesSinceLastRound: ["src/shared.ts"],
				reverseDependenciesByTarget: reverseGraph,
				affectedIntegrationSelector: () => [],
			}),
			allLiveTestFiles: Object.values(allFilesByProject).flat(),
			currentSnapshot: round2Snap,
			observedAtIso: "2026-12-10T02:02:00.000Z",
		});
		expect(afterEvictKeepFail.fileRecordsByPath["test/runtime/a.test.ts"]).toBeUndefined();
		expect(afterEvictKeepFail.fileRecordsByPath["test/runtime/deployment/s1.integration.test.ts"]?.status).toBe(
			"failed",
		);

		// 脚本改动（.codex/**/*.mjs 或混合未知脚本）与未映射 src/core/** 均按逐文件保守失活
		expect(
			planIncrementalFullSuiteResume({
				previousLedger: ledgerWithFail,
				currentEnvironmentKeySha256: "env-sha-v1",
				currentAllTestFilesByProject: allFilesByProject,
				diffFilesSinceLastRound: ["src/shared.ts", ".codex/skills/cline-kanban-local-deploy/scripts/helper.mjs"],
				reverseDependenciesByTarget: reverseGraph,
				affectedIntegrationSelector: () => [],
			}).totalFilesToExecute,
		).toBe(6);
		const coreUnmapped = planIncrementalFullSuiteResume({
			previousLedger: ledgerWithFail,
			currentEnvironmentKeySha256: "env-sha-v1",
			currentAllTestFilesByProject: allFilesByProject,
			diffFilesSinceLastRound: ["src/core/unmapped.ts"],
			reverseDependenciesByTarget: new Map([["src/core/unmapped.ts", ["test/runtime/a.test.ts"]]]),
			affectedIntegrationSelector: () => [],
		});
		expect(coreUnmapped.remainingFilesToRunByProject["runtime-integration-parallel"]).toEqual([
			"test/integration/p1.integration.test.ts",
			"test/integration/p2.integration.test.ts",
		]);
	});

	it("隔离 Git 快照、Vitest JSON（含 macOS 软链路径）解析、账本读写与 SQLite 内核互斥锁", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture({
			fixtureRootDirectoryNamePrefix: "incremental-ledger-git",
		});
		activeFixtures.push(fixture);
		const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
		const root = repo.repositoryPath;
		mkdirSync(join(root, "test"), { recursive: true });
		writeFileSync(join(root, "test", "a.test.ts"), "export {};\n");
		repo.commitAllRepositoryFilesAtDate({ message: "base", authorAndCommitterIsoDate: "2026-12-10T01:00:00Z" });

		const snap1 = captureIncrementalCandidateSnapshot(root);
		expect(snap1.isClean).toBe(true);
		writeFileSync(join(root, "test", "a.test.ts"), "export const fixed = true;\n");
		const snap2 = captureIncrementalCandidateSnapshot(root);
		expect(
			computeChangedFilesBetweenIncrementalSnapshots({
				repositoryPath: root,
				previousCommitSha: snap1.commitSha,
				previousDirtyFileHashesByPath: snap1.dirtyFileHashesByPath,
				currentSnapshot: snap2,
			}),
		).toEqual(["test/a.test.ts"]);

		const ledgerPath = join(fixture.fixtureRootDirectoryPath, "ledgers", "l1.json");
		const lock1 = await acquireIncrementalFullSuiteLedgerLock(ledgerPath);
		expect(lock1.acquired).toBe(true);
		expect((await acquireIncrementalFullSuiteLedgerLock(ledgerPath)).acquired).toBe(false);
		if (lock1.acquired) await lock1.release();
		const lock2 = await acquireIncrementalFullSuiteLedgerLock(ledgerPath);
		expect(lock2.acquired).toBe(true);
		if (lock2.acquired) await lock2.release();

		await writeIncrementalFullSuiteLedger(ledgerPath, createSampleLedger());
		expect((await readIncrementalFullSuiteLedger(ledgerPath))?.ledgerId).toBe("test-ledger");

		const symlinkedRepo = join(fixture.fixtureRootDirectoryPath, "repo-symlink");
		symlinkSync(root, symlinkedRepo);
		const parsed = parseVitestJsonTestFileResults(
			JSON.stringify({
				testResults: [{ name: join(root, "test/a.test.ts"), status: "passed", startTime: 100, endTime: 250 }],
			}),
			symlinkedRepo,
		);
		expect(parsed).toEqual([{ testFile: "test/a.test.ts", status: "passed", durationMs: 150 }]);
	});
});
