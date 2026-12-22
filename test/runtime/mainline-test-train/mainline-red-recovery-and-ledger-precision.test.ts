import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	buildIncrementalSubBatchInvocationEnv,
	evaluateIncrementalSubBatchCanaryIntegrity,
} from "../../../scripts/run-incremental-full-check";
import {
	type AffectedChecksJsonPlanInput,
	computeUnbudgetedSafetyImpactSet,
	type MainlineTestTrainPolicyFile,
	planBaseBranchSyncValidation,
} from "../../../src/mainline-test-train/base-branch-sync-validation-planner";
import type { MonitorAiTriageAndAttributionReport } from "../../../src/mainline-test-train/mainline-failure-triage-and-attribution";
import { runDebouncedMainlineTestTrainTrigger } from "../../../src/mainline-test-train/mainline-test-train-debounced-trigger";
import { evaluateMainlineTrainDispatchEligibility } from "../../../src/mainline-test-train/mainline-test-train-dispatch-gate";
import {
	collectPendingFirstParentCoverage,
	computeReverifySnapshotKey,
	concludeReverifyBudgetAttempt,
	deriveMainlineHealthAssessment,
	evaluateStrongFixSignalSinceFailedRun,
	markReverifyBudgetStarted,
	readReverifyBudgetStoreDetailed,
	reserveReverifyBudgetAttempt,
	resolveReverifyBudgetPaths,
} from "../../../src/mainline-test-train/mainline-test-train-health-and-reverify";
import { runMainlineTestTrain } from "../../../src/mainline-test-train/mainline-test-train-runner";
import {
	markOwnPendingTriageSkippedSync,
	parseLaunchdPlistRuntimeAttributes,
	readMainlineTrainRunTelemetrySidecar,
} from "../../../src/mainline-test-train/mainline-test-train-telemetry-sidecar";
import {
	getMainlineTrainRunRecordPath,
	getPlatformWatermarkSlotFilePath,
	MAINLINE_TEST_TRAIN_SCHEMA_VERSION,
	type MainlineTrainRunRecord,
	mainlineTrainRunRecordSchema,
	type PlatformGreenWatermark,
	platformWatermarkSlotFileSchema,
	readPlatformMainlineTrainStateDetailed,
	resolveMainlineTestTrainRepoStateDirectory,
	writeMainlineTrainRunRecord,
	writePlatformMainlineTrainWatermark,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	applyIncrementalBatchOutcomeToLedger,
	archiveIncrementalLedgerRounds,
	INCREMENTAL_LEDGER_SCHEMA_VERSION,
	type IncrementalFullSuiteLedger,
	incrementalFullSuiteLedgerSchema,
	planIncrementalFullSuiteResume,
	resolveIncrementalLedgerArchivePath,
	splitFilesIntoDeterministicSubBatches,
} from "../../../src/validation-cache/incremental-full-suite-ledger";
import { resolveGitCommonDirectory } from "../../../src/validation-cache/shared-validation-receipt-store";
import {
	createIsolatedGitTestWorkspaceFixture,
	type IsolatedGitTestWorkspaceFixture,
} from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import {
	acquireHostTestResourceSlot,
	HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR,
	HOST_TEST_RESOURCE_PRIORITY_ENV_VAR,
	readHostTestResourceWaitEvents,
} from "../../utilities/host-test-resource-concurrency-gate";
import { createTempDir } from "../../utilities/temp-dir";

const activeFixtures: IsolatedGitTestWorkspaceFixture[] = [];
const activeTempDirs: Array<{ path: string; cleanup: () => void }> = [];

function createTrackedTempDir(prefix: string) {
	const dir = createTempDir(prefix);
	activeTempDirs.push(dir);
	return dir;
}

function createMiniGitRepo(prefix: string) {
	const fixture = createIsolatedGitTestWorkspaceFixture({ fixtureRootDirectoryNamePrefix: prefix });
	activeFixtures.push(fixture);
	const repo = fixture.createNonBareRepository({ repositoryDirectoryName: "repo" });
	writeFileSync(join(repo.repositoryPath, "package.json"), JSON.stringify({ name: "mini", version: "1.0.0" }), "utf8");
	writeFileSync(
		join(repo.repositoryPath, "package-lock.json"),
		JSON.stringify({ lockfileVersion: 3, packages: {} }),
		"utf8",
	);
	repo.runGit(["add", "."]);
	repo.runGit(["commit", "-m", "initial commit"]);
	const stateDirPath = join(fixture.fixtureRootDirectoryPath, "train-state");
	const receiptDirPath = join(fixture.fixtureRootDirectoryPath, "receipts");
	mkdirSync(stateDirPath, { recursive: true });
	mkdirSync(receiptDirPath, { recursive: true });
	return { repo, stateDirPath, receiptDirPath };
}

function createSamplePolicy(): MainlineTestTrainPolicyFile {
	return {
		schemaVersion: 1,
		enabled: true,
		maxStaleTrainAgeHours: 24,
		supportedTrainPlatforms: ["darwin-arm64"],
		highBlastRadiusPathGlobs: [
			"package.json",
			"package-lock.json",
			"web-ui/package.json",
			"web-ui/package-lock.json",
			"biome.json",
			"test/runtime-integration-serial-files.ts",
			"test/affected-integration-test-mapping.ts",
		],
		contractFastGatePathGlobs: ["src/core/api-contract.ts"],
		contractFastGateRequiredTests: [],
		platformSpecificPathGlobs: ["packages/desktop/**"],
	};
}

function createSampleAffectedPlan(overrides: Partial<AffectedChecksJsonPlanInput> = {}): AffectedChecksJsonPlanInput {
	return {
		changedFiles: ["src/foo.ts"],
		runWebTypecheck: false,
		webSkipReason: null,
		webTestMode: "skip",
		webRelatedInputFiles: [],
		rootRelatedInputFiles: ["src/foo.ts"],
		explicitPrecommitTestFiles: [],
		precommitTestMode: "budgeted-explicit",
		selectedPrecommitTestFiles: ["test/runtime/foo.test.ts"],
		truncatedPrecommitOverflowFiles: [],
		totalAffectedPrecommitCount: 1,
		maxPrecommitFiles: 60,
		selectedIntegrationTestFiles: [],
		truncatedIntegrationOverflowFiles: [],
		highBlastRadiusMatches: [],
		platformSpecificMatches: [],
		policyEnabled: true,
		...overrides,
	};
}

function createSampleFailedRun(overrides: Partial<MainlineTrainRunRecord> = {}): MainlineTrainRunRecord {
	return {
		schemaVersion: MAINLINE_TEST_TRAIN_SCHEMA_VERSION,
		runId: "train-failed-1",
		gitCommonDirectory: "/tmp/repo/.git",
		baseRef: "main",
		platformKey: "darwin-arm64-node22",
		environmentKeySha256: "a".repeat(64),
		previousWatermarkCommitSha: "1".repeat(40),
		targetCommitSha: "2".repeat(40),
		targetTreeOid: "3".repeat(40),
		batchedCommitShas: ["2".repeat(40)],
		status: "failed",
		startedAtIso: "2026-12-15T10:00:00.000Z",
		concludedAtIso: "2026-12-15T10:25:00.000Z",
		stages: [
			{
				stage: "root-tests",
				status: "failed",
				durationMs: 120_000,
				exitCode: 1,
				receiptPath: null,
				failingTestFiles: ["test/runtime/a.test.ts"],
				errorSummary: "1 failed",
			},
		],
		failingTestFiles: ["test/runtime/a.test.ts"],
		receiptPaths: {},
		triageReportPath: null,
		...overrides,
	};
}

function createSampleTriageReport(
	run: MainlineTrainRunRecord,
	overrides: Partial<MonitorAiTriageAndAttributionReport> = {},
): MonitorAiTriageAndAttributionReport {
	return {
		schemaVersion: 1,
		runId: run.runId,
		targetCommitSha: run.targetCommitSha,
		previousWatermarkCommitSha: run.previousWatermarkCommitSha,
		batchedCommitShas: run.batchedCommitShas,
		isolationTriages: run.failingTestFiles.map((file) => ({
			testFile: file,
			wasParallelIntegrationTest: false,
			isolatedRunCount: 2,
			isolatedFailureCount: 0,
			verdict: "suspected_flake_or_cross_file_pollution",
			suggestMoveToSerialList: false,
			hadInfraOrSignalFailure: false,
			sampleErrorExcerpt: null,
		})),
		firstBadCommitSha: null,
		bisectSteps: [],
		attribution: null,
		failureCategory: "flake_or_cross_file_pollution",
		remediationAction: "escalate_to_user",
		remediationReason: "0/2 non-reproducible",
		taskMessageDispatchPlan: null,
		createdAtIso: "2026-12-15T10:30:00.000Z",
		...overrides,
	};
}

afterEach(() => {
	while (activeFixtures.length > 0) {
		activeFixtures.pop()?.cleanup();
	}
	while (activeTempDirs.length > 0) {
		activeTempDirs.pop()?.cleanup();
	}
});

describe("73fbe Phase 0–2：红灯恢复、四维健康、账本精确失活与安全子批次硬边界回归", () => {
	it("回归 1：跨工作树 v1 strict schema 兼容与状态损坏/悬挂引用 fail-closed（绝不滑入冷启动）", async () => {
		const { repo, stateDirPath, receiptDirPath } = createMiniGitRepo("train-v1-compat");
		const stateDir = { path: stateDirPath };
		const receiptDir = { path: receiptDirPath };
		const gitCommonDirectory = resolveGitCommonDirectory(repo.repositoryPath);

		const observedDuringTriage: {
			slot: Awaited<ReturnType<typeof readPlatformMainlineTrainStateDetailed>> | null;
			telemetry: Awaited<ReturnType<typeof readMainlineTrainRunTelemetrySidecar>> | null;
		} = { slot: null, telemetry: null };
		let observedPriorityInStage: string | undefined;

		const runResult = await runMainlineTestTrain({
			repositoryPath: repo.repositoryPath,
			baseRef: "main",
			stateRootDirectory: stateDir.path,
			receiptStoreRootDirectory: receiptDir.path,
			stages: ["root-tests"],
			resourcePriority: "train_recovery",
			stageExecutor: async (input) => {
				observedPriorityInStage = input.env[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR];
				return {
					exitCode: 1,
					stdout: "",
					stderr: "mock failure",
					durationMs: 120,
					failingTestFiles: ["test/runtime/a.test.ts"],
				};
			},
			onFailureInsideLock: async ({ runRecord }) => {
				observedDuringTriage.slot = await readPlatformMainlineTrainStateDetailed({
					gitCommonDirectory,
					baseRef: "main",
					platformKey: runRecord.platformKey,
					stateRootDirectory: stateDir.path,
				});
				const sidecarLocation = {
					gitCommonDirectory,
					runId: runRecord.runId,
					stateRootDirectory: stateDir.path,
				};
				observedDuringTriage.telemetry = await readMainlineTrainRunTelemetrySidecar(sidecarLocation);
				// 归因途中被终止：同步改记为 skipped，不留下永远 pending 的红灯
				markOwnPendingTriageSkippedSync(sidecarLocation);
				expect((await readMainlineTrainRunTelemetrySidecar(sidecarLocation))?.triageStatus).toBe("skipped");
				return null;
			},
		});

		expect(runResult.outcome).toBe("failed");
		expect(observedPriorityInStage).toBe("train_recovery");
		if (!("runRecord" in runResult)) throw new Error(`unexpected ${runResult.outcome}`);

		// 失败事实在进入锁内归因前已对外公布，telemetry sidecar 已置 triageStatus=pending
		expect(observedDuringTriage.slot?.corruptedReason).toBeNull();
		expect(observedDuringTriage.slot?.latestRun?.kind).toBe("valid");
		expect(observedDuringTriage.telemetry?.triageStatus).toBe("pending");
		expect(observedDuringTriage.telemetry?.failurePublishedAtIso).toBeTruthy();

		// 归因完成后 telemetry sidecar 升级为 completed，且全部 v1 strict JSON 仍 100% 兼容旧版解析器
		const postTelemetry = await readMainlineTrainRunTelemetrySidecar({
			gitCommonDirectory,
			runId: runResult.runRecord.runId,
			stateRootDirectory: stateDir.path,
		});
		expect(postTelemetry?.triageStatus).toBe("completed");
		expect(postTelemetry?.triageStartedAtIso).toBeTruthy();
		expect(postTelemetry?.triageEndedAtIso).toBeTruthy();

		const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({
			gitCommonDirectory,
			stateRootDirectory: stateDir.path,
		});
		const rawRunJson = JSON.parse(
			readFileSync(getMainlineTrainRunRecordPath(repoStateDir, runResult.runRecord.runId), "utf8"),
		);
		const rawSlotJson = JSON.parse(
			readFileSync(getPlatformWatermarkSlotFilePath(repoStateDir, "main", runResult.runRecord.platformKey), "utf8"),
		);
		expect(mainlineTrainRunRecordSchema.safeParse(rawRunJson).success).toBe(true);
		expect(platformWatermarkSlotFileSchema.safeParse(rawSlotJson).success).toBe(true);

		// 损坏运行记录或删掉被引用的 run 文件 → fail-closed 绝不误判为冷启动/绿灯
		rmSync(getMainlineTrainRunRecordPath(repoStateDir, runResult.runRecord.runId));
		const danglingState = await readPlatformMainlineTrainStateDetailed({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: runResult.runRecord.platformKey,
			stateRootDirectory: stateDir.path,
		});
		expect(danglingState.corruptedReason).toContain("缺失");

		const decision = planBaseBranchSyncValidation({
			policy: createSamplePolicy(),
			policySha256: "b".repeat(64),
			affectedPlan: createSampleAffectedPlan(),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: runResult.runRecord.targetCommitSha,
				candidateHeadSha: runResult.runRecord.targetCommitSha,
				candidateTreeOid: runResult.runRecord.targetTreeOid,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: {
				platformKey: runResult.runRecord.platformKey,
				osPlatform: "darwin",
				cpuArch: "arm64",
				watermark: null,
				latestRun: null,
				stateIntegrityCorruptedReason: danglingState.corruptedReason,
				activeTrainLockPresent: false,
				launchdAgentLoaded: true,
				allowBootstrapTrigger: false,
				allowDeferWhenTrainRed: false,
			},
			npmExecutablePath: "/usr/bin/npm",
		});
		expect(decision.route).toBe("inline_full_before_handback");
		expect(decision.dimensions.dimension1TrainOperational.status).toBe("state_corrupted");

		// 槽位 JSON 本身损坏同样 fail-closed
		writeFileSync(
			getPlatformWatermarkSlotFilePath(repoStateDir, "main", runResult.runRecord.platformKey),
			"{corrupted",
			"utf8",
		);
		const corruptedSlotState = await readPlatformMainlineTrainStateDetailed({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: runResult.runRecord.platformKey,
			stateRootDirectory: stateDir.path,
		});
		expect(corruptedSlotState.slot.kind).toBe("corrupted");
		expect(corruptedSlotState.corruptedReason).toBeTruthy();
	});

	it("回归 2 & 3：5f2b9 预算溢出反例拒绝假零交集，且 2/2 未修期禁止红灯降级（影子仅观测不改 route）", () => {
		const failedRun = createSampleFailedRun({
			failingTestFiles: [
				"test/runtime/peer-kanban-instance-access/peer-task-done-archive-and-tombstone-sync.test.ts",
				"test/runtime/other-flake.test.ts",
			],
		});
		const triageReport = createSampleTriageReport(failedRun, {
			isolationTriages: [
				{
					testFile: "test/runtime/peer-kanban-instance-access/peer-task-done-archive-and-tombstone-sync.test.ts",
					wasParallelIntegrationTest: false,
					isolatedRunCount: 2,
					isolatedFailureCount: 2,
					verdict: "deterministic_regression",
					suggestMoveToSerialList: false,
					hadInfraOrSignalFailure: false,
					sampleErrorExcerpt: "assertion failed",
				},
				{
					testFile: "test/runtime/other-flake.test.ts",
					wasParallelIntegrationTest: false,
					isolatedRunCount: 2,
					isolatedFailureCount: 0,
					verdict: "suspected_flake_or_cross_file_pollution",
					suggestMoveToSerialList: false,
					hadInfraOrSignalFailure: false,
					sampleErrorExcerpt: null,
				},
			],
			failureCategory: "deep_behavioral_regression",
		});

		const health = deriveMainlineHealthAssessment({
			currentBaseCommitSha: failedRun.targetCommitSha,
			currentBaseTreeOid: failedRun.targetTreeOid,
			watermark: null,
			latestRun: failedRun,
			latestTriageReport: triageReport,
		});
		expect(health.deterministicRegressionScope.kind).toBe("unfixed_deterministic");
		expect(health.unattributedOrInfraPending.verified0Of2Unattributed).toBe(false);

		// 模拟 5f2b9：selected(60+20) 与失败集交集为 0，但 truncatedPrecommitOverflowFiles 命中 2/2 确定性失败文件
		const affected5f2b9 = createSampleAffectedPlan({
			changedFiles: ["src/core/shared.ts"],
			selectedPrecommitTestFiles: ["test/runtime/unrelated-1.test.ts"],
			truncatedPrecommitOverflowFiles: [
				"test/runtime/peer-kanban-instance-access/peer-task-done-archive-and-tombstone-sync.test.ts",
			],
		});
		const safetySet = computeUnbudgetedSafetyImpactSet(affected5f2b9);
		expect(safetySet.allImpactedTestFiles).toContain(
			"test/runtime/peer-kanban-instance-access/peer-task-done-archive-and-tombstone-sync.test.ts",
		);

		const decision = planBaseBranchSyncValidation({
			policy: createSamplePolicy(),
			policySha256: "b".repeat(64),
			affectedPlan: affected5f2b9,
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: failedRun.targetCommitSha,
				candidateHeadSha: failedRun.targetCommitSha,
				candidateTreeOid: failedRun.targetTreeOid,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: {
				platformKey: failedRun.platformKey,
				osPlatform: "darwin",
				cpuArch: "arm64",
				watermark: null,
				latestRun: failedRun,
				mainlineHealth: health,
				activeTrainLockPresent: false,
				launchdAgentLoaded: true,
				allowBootstrapTrigger: false,
				allowDeferWhenTrainRed: false,
			},
			npmExecutablePath: "/usr/bin/npm",
		});
		expect(decision.route).toBe("inline_full_before_handback");
		expect(decision.redPeriodShadowAssessment?.shadowModeOnly).toBe(true);
		expect(decision.redPeriodShadowAssessment?.intersectsFailedRunFiles).toBe(true);
		expect(decision.redPeriodShadowAssessment?.deterministic2Of2Unfixed).toBe(true);
		expect(decision.redPeriodShadowAssessment?.candidateWouldQualifyForFutureShadowDefer).toBe(false);

		// 即使纯 UI 改动，在 2/2 确定性回归未修期也拒绝降级
		const pureUiDuring2Of2 = planBaseBranchSyncValidation({
			policy: createSamplePolicy(),
			policySha256: "b".repeat(64),
			affectedPlan: createSampleAffectedPlan({
				changedFiles: ["web-ui/src/App.tsx"],
				runWebTypecheck: true,
				webTestMode: "related",
				rootRelatedInputFiles: [],
				precommitTestMode: "skip",
				selectedPrecommitTestFiles: [],
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: failedRun.targetCommitSha,
				candidateHeadSha: failedRun.targetCommitSha,
				candidateTreeOid: failedRun.targetTreeOid,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: {
				platformKey: failedRun.platformKey,
				osPlatform: "darwin",
				cpuArch: "arm64",
				watermark: null,
				latestRun: failedRun,
				mainlineHealth: health,
				activeTrainLockPresent: false,
				launchdAgentLoaded: true,
				allowBootstrapTrigger: false,
				allowDeferWhenTrainRed: false,
			},
			npmExecutablePath: "/usr/bin/npm",
		});
		expect(pureUiDuring2Of2.route).toBe("inline_full_before_handback");
		expect(pureUiDuring2Of2.redPeriodShadowAssessment?.candidateWouldQualifyForFutureShadowDefer).toBe(false);
		expect(pureUiDuring2Of2.redPeriodShadowAssessment?.disqualifyingReasons).toContain(
			"deterministic_2_of_2_unfixed_or_triage_incomplete",
		);
	});

	it("回归 4：0/2 完整性严格校验（拒绝 08:02 同型含 2/2 或缺项或 infra 异常样本伪装成 0/2）", () => {
		const failedRun = createSampleFailedRun({
			failingTestFiles: ["test/runtime/a.test.ts", "test/runtime/b.test.ts"],
		});

		// 样本 A：顶层 failureCategory 虽为 flake_or_cross_file_pollution，但明细含 1 个 2/2（08:02 同型）
		const reportWith2Of2 = createSampleTriageReport(failedRun, {
			failureCategory: "flake_or_cross_file_pollution",
			isolationTriages: [
				{
					testFile: "test/runtime/a.test.ts",
					wasParallelIntegrationTest: false,
					isolatedRunCount: 2,
					isolatedFailureCount: 2,
					verdict: "deterministic_regression",
					suggestMoveToSerialList: false,
					hadInfraOrSignalFailure: false,
					sampleErrorExcerpt: "failed 2/2",
				},
				{
					testFile: "test/runtime/b.test.ts",
					wasParallelIntegrationTest: false,
					isolatedRunCount: 2,
					isolatedFailureCount: 0,
					verdict: "suspected_flake_or_cross_file_pollution",
					suggestMoveToSerialList: false,
					hadInfraOrSignalFailure: false,
					sampleErrorExcerpt: null,
				},
			],
		});
		const healthA = deriveMainlineHealthAssessment({
			currentBaseCommitSha: failedRun.targetCommitSha,
			currentBaseTreeOid: failedRun.targetTreeOid,
			watermark: null,
			latestRun: failedRun,
			latestTriageReport: reportWith2Of2,
			nowMs: Date.parse("2026-12-15T11:00:00.000Z"),
		});
		expect(healthA.unattributedOrInfraPending.verified0Of2Unattributed).toBe(false);
		expect(healthA.recoveryEligibility.eligibleForPriorityReverify).toBe(false);

		// 样本 B：isolationTriages 缺少 b.test.ts
		const reportMissingItem = createSampleTriageReport(failedRun, {
			isolationTriages: [
				{
					testFile: "test/runtime/a.test.ts",
					wasParallelIntegrationTest: false,
					isolatedRunCount: 2,
					isolatedFailureCount: 0,
					verdict: "suspected_flake_or_cross_file_pollution",
					suggestMoveToSerialList: false,
					hadInfraOrSignalFailure: false,
					sampleErrorExcerpt: null,
				},
			],
		});
		const healthB = deriveMainlineHealthAssessment({
			currentBaseCommitSha: failedRun.targetCommitSha,
			currentBaseTreeOid: failedRun.targetTreeOid,
			watermark: null,
			latestRun: failedRun,
			latestTriageReport: reportMissingItem,
			nowMs: Date.parse("2026-12-15T11:00:00.000Z"),
		});
		expect(healthB.unattributedOrInfraPending.verified0Of2Unattributed).toBe(false);
		expect(healthB.unattributedOrInfraPending.disqualifyingReasons).toContain(
			"isolation_triage_missing_failing_files",
		);

		// 样本 C：完整 2/2 跑完、全部 0/2 且无 infra 异常，冷却结束后才授予单次弱信号复验资格
		const reportClean0Of2 = createSampleTriageReport(failedRun);
		const healthCooling = deriveMainlineHealthAssessment({
			currentBaseCommitSha: failedRun.targetCommitSha,
			currentBaseTreeOid: failedRun.targetTreeOid,
			watermark: null,
			latestRun: failedRun,
			latestTriageReport: reportClean0Of2,
			nowMs: Date.parse("2026-12-15T10:28:00.000Z"), // 仅过 3 分钟 < 10 分钟冷却
		});
		expect(healthCooling.unattributedOrInfraPending.verified0Of2Unattributed).toBe(true);
		expect(healthCooling.recoveryEligibility.eligibleForPriorityReverify).toBe(false);
		expect(healthCooling.recoveryEligibility.cooldownRemainingSeconds).toBeGreaterThan(0);

		const healthReady = deriveMainlineHealthAssessment({
			currentBaseCommitSha: failedRun.targetCommitSha,
			currentBaseTreeOid: failedRun.targetTreeOid,
			watermark: null,
			latestRun: failedRun,
			latestTriageReport: reportClean0Of2,
			nowMs: Date.parse("2026-12-15T10:40:00.000Z"), // 已过 15 分钟 >= 10 分钟冷却
		});
		expect(healthReady.recoveryEligibility.signalStrength).toBe("weak_verified_0_of_2_same_tree");
		expect(healthReady.recoveryEligibility.eligibleForPriorityReverify).toBe(true);
		expect(healthReady.recoveryEligibility.bypassAlreadyFailedRecorded).toBe(true);
		expect(healthReady.recoveryEligibility.shouldUseTrainRecoveryPriority).toBe(true);
	});

	it("回归 5 & 6：非导入依赖映射防漏测（AGENTS.md / agent-guidance / .agents / deploy / web-ui 浏览器子集 / web-ui lockfile L1）", () => {
		const allFilesByProject = {
			"precommit-safe": [
				"test/runtime/agents-doc-size-budget.test.ts",
				"test/runtime/append-system-prompt.test.ts",
				"test/agent-skills/antigravity-skill-discovery-and-installer.test.ts",
				"test/runtime/deployment/local-redeployment-preparation.test.ts",
				"test/runtime/pure-backend-1.test.ts",
				"test/runtime/pure-backend-2.test.ts",
				"test/versioned-contracts/versioned-contract-shapes.test.ts",
			],
			"runtime-integration-parallel": [
				"test/integration/task-editor-creation-submission-real-browser.integration.test.ts",
				"test/integration/pure-backend-parallel.integration.test.ts",
			],
			"runtime-integration-serial": [
				"test/integration/codex-user-question-packaged-browser-restart.integration.test.ts",
				"test/integration/standard-local-redeployment-packaged-flow.integration.test.ts",
				"test/integration/pure-backend-serial.integration.test.ts",
			],
		} as const;
		const allLiveFiles = Object.values(allFilesByProject).flat();
		const ledger: IncrementalFullSuiteLedger = {
			schemaVersion: INCREMENTAL_LEDGER_SCHEMA_VERSION,
			ledgerId: "test-ledger",
			gitCommonDirectory: "/tmp/repo/.git",
			worktreePath: "/tmp/repo",
			environmentKeySha256: "env-v1",
			platformKey: "darwin-arm64-node22",
			createdAtIso: "2026-12-15T00:00:00.000Z",
			updatedAtIso: "2026-12-15T01:00:00.000Z",
			lastCandidateCommitSha: "1".repeat(40),
			lastCandidateTreeOid: "2".repeat(40),
			lastCandidateWorktreeFingerprintSha256: "fp-1",
			lastCandidateDirtyFileHashesByPath: {},
			fileRecordsByPath: Object.fromEntries(
				allLiveFiles.map((file) => [
					file,
					{
						testFile: file,
						project: allFilesByProject["precommit-safe"].includes(file as never)
							? "precommit-safe"
							: allFilesByProject["runtime-integration-parallel"].includes(file as never)
								? "runtime-integration-parallel"
								: "runtime-integration-serial",
						status: "passed" as const,
						durationMs: 100,
						verifiedCommitSha: "1".repeat(40),
						verifiedTreeOid: "2".repeat(40),
						verifiedWorktreeFingerprintSha256: "fp-1",
						observedAtIso: "2026-12-15T01:00:00.000Z",
					},
				]),
			),
			roundHistory: [],
		};

		const runPlan = (diffFiles: string[], reverseDependenciesByTarget = new Map<string, string[]>()) =>
			planIncrementalFullSuiteResume({
				previousLedger: ledger,
				currentEnvironmentKeySha256: "env-v1",
				currentAllTestFilesByProject: allFilesByProject,
				diffFilesSinceLastRound: diffFiles,
				reverseDependenciesByTarget,
				affectedIntegrationSelector: () => [],
			});

		// 1) AGENTS.md 精确命中预算单测，其余全部结转（修复旧 .md 漏测）
		const agentsPlan = runPlan(["AGENTS.md"]);
		expect(agentsPlan.remainingFilesToRunByProject["precommit-safe"]).toEqual([
			"test/runtime/agents-doc-size-budget.test.ts",
		]);
		expect(agentsPlan.carriedOverPassedFiles.length).toBe(allLiveFiles.length - 1);

		// 2) docs/agent-guidance/** 精确命中 append-system-prompt.test.ts
		const guidancePlan = runPlan(["docs/agent-guidance/guide.md"]);
		expect(guidancePlan.remainingFilesToRunByProject["precommit-safe"]).toEqual([
			"test/runtime/append-system-prompt.test.ts",
		]);

		// 3) .agents/skills/** 精确命中 skill 发现测试
		const agentsSkillPlan = runPlan([".agents/skills/cline-kanban-local-deploy"]);
		expect(agentsSkillPlan.remainingFilesToRunByProject["precommit-safe"]).toEqual([
			"test/agent-skills/antigravity-skill-discovery-and-installer.test.ts",
		]);

		// 4) web-ui/src/App.tsx 与 web-ui/vite.config.ts 仅精确失活浏览器集成子集（以及依赖图单测），完整保留纯后端单测与纯后端集成测试！
		const uiAppPlan = runPlan(["web-ui/src/App.tsx"]);
		expect(uiAppPlan.mode).toBe("incremental-resume");
		expect(uiAppPlan.remainingFilesToRunByProject["runtime-integration-parallel"]).toEqual([
			"test/integration/task-editor-creation-submission-real-browser.integration.test.ts",
		]);
		expect(uiAppPlan.remainingFilesToRunByProject["runtime-integration-serial"]).toEqual([
			"test/integration/codex-user-question-packaged-browser-restart.integration.test.ts",
		]);
		expect(uiAppPlan.carriedOverPassedFiles).toContain("test/runtime/pure-backend-1.test.ts");
		expect(uiAppPlan.carriedOverPassedFiles).toContain("test/integration/pure-backend-serial.integration.test.ts");

		const uiVitePlan = runPlan(["web-ui/vite.config.ts"]);
		expect(uiVitePlan.mode).toBe("incremental-resume");
		expect(uiVitePlan.remainingFilesToRunByProject["precommit-safe"]).toEqual([]);
		expect(uiVitePlan.remainingFilesToRunByProject["runtime-integration-parallel"]).toEqual([
			"test/integration/task-editor-creation-submission-real-browser.integration.test.ts",
		]);
		expect(uiVitePlan.carriedOverPassedFiles).toContain("test/runtime/pure-backend-1.test.ts");

		// 5) web-ui/package-lock.json 与 biome.json 均强制 L1 全量失活
		expect(runPlan(["web-ui/package-lock.json"]).mode).toBe("full-invalidated-by-config");
		expect(runPlan(["biome.json"]).mode).toBe("full-invalidated-by-config");

		// 6) 任何运行时源码改动都附带重跑版本守卫；但它不算覆盖证据，依赖图找不到消费者时仍全部重跑
		const versionGuard = "test/versioned-contracts/versioned-contract-shapes.test.ts";
		const mappedSourcePlan = runPlan(
			["src/daily/a.ts"],
			new Map([["src/daily/a.ts", ["test/runtime/pure-backend-1.test.ts"]]]),
		);
		expect(mappedSourcePlan.remainingFilesToRunByProject["precommit-safe"]).toEqual([
			"test/runtime/pure-backend-1.test.ts",
			versionGuard,
		]);
		expect(runPlan(["src/daily/unmapped.ts"]).carriedOverPassedFiles).toEqual([]);
	});

	it("回归 7：微增量 AST 闭包修复与同树 0/2 穿越前置短路 + Write-Ahead 崩溃预算不重跑 + 空提交不复活", async () => {
		const { repo, stateDirPath } = createMiniGitRepo("reverify-budget-ast");
		const stateDir = { path: stateDirPath };
		const gitCommonDirectory = resolveGitCommonDirectory(repo.repositoryPath);

		// 构造源码与测试 AST 导入链：test/runtime/demo.test.ts -> src/demo-helper.ts
		mkdirSync(join(repo.repositoryPath, "src"), { recursive: true });
		mkdirSync(join(repo.repositoryPath, "test", "runtime"), { recursive: true });
		writeFileSync(join(repo.repositoryPath, "src", "demo-helper.ts"), "export const answer = 41;\n", "utf8");
		writeFileSync(
			join(repo.repositoryPath, "test", "runtime", "demo.test.ts"),
			'import { answer } from "../../src/demo-helper";\nexport const check = answer;\n',
			"utf8",
		);
		repo.runGit(["add", "."]);
		repo.runGit(["commit", "-m", "add demo test"]);
		const failedCommitSha = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const failedTreeOid = repo.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim();

		const failedRun = createSampleFailedRun({
			runId: "train-fail-ast-1",
			gitCommonDirectory,
			targetCommitSha: failedCommitSha,
			targetTreeOid: failedTreeOid,
			failingTestFiles: ["test/runtime/demo.test.ts"],
			concludedAtIso: "2026-12-15T10:00:00.000Z",
		});
		const triage0Of2 = createSampleTriageReport(failedRun);

		// A) 同树 0/2 冷却后自动放行 1 次，且触发 train_recovery 优先级；再次失败（哪怕产生新 runId 或空提交）不再放行第 2 次
		let executedCount = 0;
		let observedResourcePriority: string | undefined;
		let fakeNowMs = Date.parse("2026-12-15T10:15:00.000Z"); // 冷却 15m > 10m

		const runTriggerOnce = async (commitSha: string, treeOid: string, latestRunObj: MainlineTrainRunRecord) =>
			runDebouncedMainlineTestTrainTrigger({
				repositoryPath: repo.repositoryPath,
				baseRef: "main",
				debounceSeconds: 0,
				maxDebounceSeconds: 0,
				stateRootDirectory: stateDir.path,
				idleDispatchPolicy: { enabled: false },
				deps: {
					now: () => fakeNowMs,
					sleep: async () => {},
					readBaseSnapshot: () => ({ commitSha, treeOid }),
					readRuntimeEnvironment: () => ({
						platformKey: failedRun.platformKey,
						environmentKeySha256: failedRun.environmentKeySha256,
						webEnvironmentKeySha256: null,
					}),
					readWatermark: async () => null,
					readLatestRun: async () => latestRunObj,
					readRunTelemetry: async () => null,
					readTriageReport: async () => createSampleTriageReport(latestRunObj),
					executeTrain: async (execInput) => {
						executedCount += 1;
						observedResourcePriority = execInput.resourcePriority;
						const newRunId = `train-reverify-fail-${executedCount}`;
						await execInput.onLockAcquiredTargetResolved?.({
							runId: newRunId,
							targetCommitSha: commitSha,
							targetTreeOid: treeOid,
							rootEnvironmentKeySha256: failedRun.environmentKeySha256,
							webEnvironmentKeySha256: "w".repeat(64),
						});
						const newFailedRun = createSampleFailedRun({
							...latestRunObj,
							runId: newRunId,
							concludedAtIso: new Date(fakeNowMs + 60_000).toISOString(),
						});
						return {
							result: {
								outcome: "failed",
								runRecord: newFailedRun,
								runRecordPath: "/tmp/fake-run.json",
								watermarksPath: "/tmp/fake-wm.json",
								watermarks: {
									schemaVersion: 1,
									gitCommonDirectory,
									baseRef: "main",
									updatedAtIso: newFailedRun.concludedAtIso,
									watermarksByPlatform: {},
									latestRunIdByPlatform: { [failedRun.platformKey]: newRunId },
								},
								isolatedWorktreePath: null,
							},
							triage: null,
						};
					},
				},
			});

		const firstReverify = await runTriggerOnce(failedCommitSha, failedTreeOid, failedRun);
		expect(firstReverify.evaluatedAtIso).toBeTruthy();
		expect(firstReverify.outcome).toBe("completed_failed");
		expect(executedCount).toBe(1);
		expect(observedResourcePriority).toBe("train_recovery");

		// 即使产生新 runId + 过了 1 小时 + 做了空提交（同 treeOid，且历史失败仍指向原失败提交 A），预算已耗尽，绝不复活！
		fakeNowMs = Date.parse("2026-12-15T11:30:00.000Z");
		repo.runGit(["commit", "--allow-empty", "-m", "empty commit"]);
		const emptyCommitSha = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const emptyTreeOid = repo.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim();
		expect(emptyTreeOid).toBe(failedTreeOid);

		// 注意：历史失败记录仍指向原 failedCommitSha（提交 A），验证空提交 B（新 SHA 同 treeOid）无法绕过已记录失败与耗尽预算
		const secondRunObj = createSampleFailedRun({
			...failedRun,
			runId: "train-reverify-fail-1",
			targetCommitSha: failedCommitSha,
			targetTreeOid: failedTreeOid,
			concludedAtIso: "2026-12-15T10:16:00.000Z",
		});
		const secondReverify = await runTriggerOnce(emptyCommitSha, emptyTreeOid, secondRunObj);
		expect(secondReverify.outcome).toBe("already_failed_recorded");
		expect(executedCount).toBe(1);

		// B) 1 提交 1 行修复命中 AST 被测源码闭包 → 强信号命中！
		writeFileSync(join(repo.repositoryPath, "src", "demo-helper.ts"), "export const answer = 42;\n", "utf8");
		repo.runGit(["add", "src/demo-helper.ts"]);
		repo.runGit(["commit", "-m", "fix answer"]);
		const fixCommitSha = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const strongSignal = evaluateStrongFixSignalSinceFailedRun({
			repositoryPath: repo.repositoryPath,
			failedRun,
			targetCommitSha: fixCommitSha,
			currentRootEnvironmentKeySha256: failedRun.environmentKeySha256,
		});
		expect(strongSignal.matched).toBe(true);
		expect(strongSignal.matchedViaAstClosure).toBe(true);
		expect(strongSignal.matchedFiles).toContain("src/demo-helper.ts");
		expect(strongSignal.fixLandedAtEpochMs).not.toBeNull();
		const fromTypecheck = (errorSummary: string, stage: "typecheck" | "web:typecheck" = "typecheck") =>
			evaluateStrongFixSignalSinceFailedRun({
				repositoryPath: repo.repositoryPath,
				failedRun: {
					...failedRun,
					failingTestFiles: [],
					stages: [
						{
							stage,
							status: "failed",
							exitCode: 2,
							receiptPath: null,
							durationMs: 1,
							failingTestFiles: [],
							errorSummary,
						},
					],
				},
				targetCommitSha: fixCommitSha,
				currentRootEnvironmentKeySha256: failedRun.environmentKeySha256,
			});
		expect(fromTypecheck("src/demo-helper.ts(2,3): error TS2322")).toMatchObject({
			matched: true,
			fixCommit: fixCommitSha,
		});
		expect(fromTypecheck("src/demo-helper.tsx(2,3): error TS2322").matched).toBe(false);
		expect(fromTypecheck("other/src/demo-helper.ts(2,3): error").matched).toBe(false);
		expect(fromTypecheck("src/demo-helper.ts(2,3): error", "web:typecheck").matched).toBe(false);
		expect(fromTypecheck("exitCode=2").matched).toBe(false);

		// C) Write-Ahead 崩溃不重跑：started 态持有人进程死亡后保守转为 interrupted 占预算，拒绝再次预约
		const crashStateDir = createTrackedTempDir("reverify-crash-");
		const res = await reserveReverifyBudgetAttempt({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			targetTreeOid: "e".repeat(40),
			rootEnvironmentKeySha256: "f".repeat(64),
			webEnvironmentKeySha256: null,
			originFailureEventId: "train-crash-origin",
			maxAttempts: 1,
			stateRootDirectory: crashStateDir.path,
		});
		expect(res.reserved).toBe(true);
		if (!res.reserved) throw new Error("expected reserved");
		await markReverifyBudgetStarted({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			snapshotKey: res.snapshotKey,
			reservationId: res.reservationId,
			runId: "train-crash-run",
			stateRootDirectory: crashStateDir.path,
		});
		const retryAfterCrash = await reserveReverifyBudgetAttempt({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			targetTreeOid: "e".repeat(40),
			rootEnvironmentKeySha256: "f".repeat(64),
			webEnvironmentKeySha256: null,
			originFailureEventId: "train-crash-origin",
			maxAttempts: 1,
			stateRootDirectory: crashStateDir.path,
			deps: { isProcessAlive: () => false },
		});
		expect(retryAfterCrash.reserved).toBe(false);
		if (retryAfterCrash.reserved) throw new Error("expected reservation refused after crash");
		expect(retryAfterCrash.reason).toBe("previous_reverify_interrupted_budget_consumed");
		expect(retryAfterCrash.entry?.status).toBe("interrupted");

		// 损坏预算 sidecar → fail-closed 拒绝预约
		const { filePath: budgetPath } = resolveReverifyBudgetPaths({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: crashStateDir.path,
		});
		writeFileSync(budgetPath, "{corrupt", "utf8");
		const corruptRead = await readReverifyBudgetStoreDetailed({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			stateRootDirectory: crashStateDir.path,
		});
		expect(corruptRead.kind).toBe("corrupted");
		const retryOnCorrupt = await reserveReverifyBudgetAttempt({
			gitCommonDirectory,
			baseRef: "main",
			platformKey: "darwin-arm64-node22",
			targetTreeOid: "9".repeat(40),
			rootEnvironmentKeySha256: "f".repeat(64),
			webEnvironmentKeySha256: null,
			originFailureEventId: "train-corrupt",
			maxAttempts: 1,
			stateRootDirectory: crashStateDir.path,
		});
		expect(retryOnCorrupt.reserved).toBe(false);
		expect(triage0Of2.isolationTriages.length).toBe(1);
		void computeReverifySnapshotKey;
		void concludeReverifyBudgetAttempt;
		void writeMainlineTrainRunRecord;
		void writePlatformMainlineTrainWatermark;
	});

	it("回归 8：子批次池锁死 heavy-test + normal、SIGTERM 不污染 priorityFailedFiles、canary 漂移 fail-closed 与历史归档", async () => {
		// 1) 切分策略：precommit 不切，serial 按 10 切，parallel >24 按 24 切
		const serial25 = Array.from(
			{ length: 25 },
			(_, i) => `test/integration/s${String(i).padStart(2, "0")}.integration.test.ts`,
		);
		expect(splitFilesIntoDeterministicSubBatches("precommit-safe", serial25)).toHaveLength(1);
		expect(
			splitFilesIntoDeterministicSubBatches("runtime-integration-serial", serial25).map((b) => b.length),
		).toEqual([10, 10, 5]);
		expect(
			splitFilesIntoDeterministicSubBatches("runtime-integration-parallel", serial25).map((b) => b.length),
		).toEqual([24, 1]);

		// 2) 子批次环境始终锁死 heavy-test + normal（哪怕 1..3 尾分片或 >12 文件）
		const env = buildIncrementalSubBatchInvocationEnv({
			canaryOutcomePath: "/tmp/outcome.json",
			expectedCleanTreeFingerprint: "fp",
			expectedEnvironmentKeySha256: "env-sha",
		});
		expect(env[HOST_TEST_RESOURCE_POOL_OVERRIDE_ENV_VAR]).toBe("heavy-test");
		expect(env[HOST_TEST_RESOURCE_PRIORITY_ENV_VAR]).toBe("normal");

		// 3) SIGTERM 中止：abortedBySignal=true，保留先前子批次通过记录且绝不污染 priorityFailedFiles
		const sigtermEval = evaluateIncrementalSubBatchCanaryIntegrity({
			exitCode: 143,
			signal: "SIGTERM",
			structuredOutcome: null,
			requireCleanBaselineMatch: true,
			vitestJsonParsedOk: false,
			vitestJsonReportIndicatesFailure: true,
			snapshotDriftedFromRoundBaseline: false,
			dependencyEnvDriftedFromRoundBaseline: false,
			stdout: "",
			stderr: "",
		});
		expect(sigtermEval.abortedBySignal).toBe(true);

		const snap = {
			commitSha: "1".repeat(40),
			treeOid: "2".repeat(40),
			isClean: true,
			dirtyFileHashesByPath: {},
			worktreeFingerprintSha256: "fp-1",
		};
		const baseLedger: IncrementalFullSuiteLedger = {
			schemaVersion: INCREMENTAL_LEDGER_SCHEMA_VERSION,
			ledgerId: "subbatch-test",
			gitCommonDirectory: "/tmp/repo/.git",
			worktreePath: "/tmp/repo",
			environmentKeySha256: "env-v1",
			platformKey: "darwin-arm64-node22",
			createdAtIso: "2026-12-15T00:00:00.000Z",
			updatedAtIso: "2026-12-15T00:00:00.000Z",
			lastCandidateCommitSha: snap.commitSha,
			lastCandidateTreeOid: snap.treeOid,
			lastCandidateWorktreeFingerprintSha256: snap.worktreeFingerprintSha256,
			lastCandidateDirtyFileHashesByPath: {},
			fileRecordsByPath: {
				"test/integration/s00.integration.test.ts": {
					testFile: "test/integration/s00.integration.test.ts",
					project: "runtime-integration-serial",
					status: "passed",
					durationMs: 1000,
					verifiedCommitSha: snap.commitSha,
					verifiedTreeOid: snap.treeOid,
					verifiedWorktreeFingerprintSha256: snap.worktreeFingerprintSha256,
					observedAtIso: "2026-12-15T00:05:00.000Z",
				},
			},
			roundHistory: [],
		};
		const afterSigterm = applyIncrementalBatchOutcomeToLedger({
			ledger: baseLedger,
			project: "runtime-integration-serial",
			expectedFiles: ["test/integration/s01.integration.test.ts"],
			parsedResults: [],
			exitCode: 143,
			abortedBySignal: true,
			currentSnapshot: snap,
			observedAtIso: "2026-12-15T00:06:00.000Z",
		});
		expect(afterSigterm.failedFiles).toEqual([]);
		expect(afterSigterm.ledger.fileRecordsByPath["test/integration/s00.integration.test.ts"]?.status).toBe("passed");
		expect(afterSigterm.ledger.fileRecordsByPath["test/integration/s01.integration.test.ts"]).toBeUndefined();

		// 4) 持槽 A->B->A 往返漂移（postSlotBaselineMatched=false）→ fail-closed
		const driftEval = evaluateIncrementalSubBatchCanaryIntegrity({
			exitCode: 0,
			signal: null,
			structuredOutcome: {
				exitCode: 0,
				originalChildExitCode: 0,
				originalChildSignal: null,
				spawnError: false,
				canaryDrifted: false,
				postSlotBaselineMatched: false,
				postExecBaselineMatched: true,
			},
			requireCleanBaselineMatch: true,
			vitestJsonParsedOk: true,
			vitestJsonReportIndicatesFailure: false,
			snapshotDriftedFromRoundBaseline: false,
			dependencyEnvDriftedFromRoundBaseline: false,
			stdout: "",
			stderr: "",
		});
		expect(driftEval.batchInvalidated).toBe(true);
		expect(driftEval.abortedBySignal).toBe(false);

		// 5) 历史归档写独立 archive.jsonl，不破坏活跃账本 v1 strict schema
		const ledgerDir = createTrackedTempDir("ledger-archive-");
		const ledgerPath = join(ledgerDir.path, "sync-test.json");
		const archivePath = await archiveIncrementalLedgerRounds({
			ledgerPath,
			ledgerId: "sync-test",
			resetReason: "env_changed",
			previousEnvironmentKeySha256: "env-old",
			newEnvironmentKeySha256: "env-new",
			rounds: [
				{
					roundNumber: 1,
					startedAtIso: "2026-12-15T00:00:00.000Z",
					concludedAtIso: "2026-12-15T00:10:00.000Z",
					diffFilesSincePreviousRound: [],
					executedFilesCount: 10,
					carriedOverFilesCount: 0,
					failedFiles: [],
					coverageMode: "direct-full-tree",
					allPassed: true,
				},
			],
		});
		expect(archivePath).toBe(resolveIncrementalLedgerArchivePath(ledgerPath));
		expect(readFileSync(archivePath as string, "utf8")).toContain("env_changed");
		expect(incrementalFullSuiteLedgerSchema.safeParse(baseLedger).success).toBe(true);
	});

	it("回归 10 & 11：宿主闸门 train_recovery 优先级与合并防饿死、wait-events 落盘、Git 第一父链债务与 繁忙时正常入队", async () => {
		const gateDir = createTrackedTempDir("gate-train-recovery-");
		const order: string[] = [];

		// 先占满 heavy-test 唯一槽位，然后按序入队 normal → train_recovery → high，验证优先级序为 high > train_recovery > normal
		const holder = await acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "initial-holder",
			priority: "normal",
			gateRootDirectoryPath: gateDir.path,
			slotLimit: 1,
			pollIntervalMs: 25,
			forceEnable: true,
			stderrWrite: () => {},
		});

		const waitNormal = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "normal-card",
			priority: "normal",
			gateRootDirectoryPath: gateDir.path,
			slotLimit: 1,
			pollIntervalMs: 25,
			maxConsecutiveHighAcquisitions: 2,
			forceEnable: true,
			stderrWrite: () => {},
		}).then((slot) => {
			order.push("normal");
			slot.release();
		});
		await new Promise((r) => setTimeout(r, 40));

		const waitRecovery = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "train-recovery",
			priority: "train_recovery",
			gateRootDirectoryPath: gateDir.path,
			slotLimit: 1,
			pollIntervalMs: 25,
			maxConsecutiveHighAcquisitions: 2,
			forceEnable: true,
			stderrWrite: () => {},
		}).then((slot) => {
			order.push("train_recovery");
			slot.release();
		});
		await new Promise((r) => setTimeout(r, 40));

		const waitHigh = acquireHostTestResourceSlot({
			pool: "heavy-test",
			commandLabel: "smoke-high",
			priority: "high",
			gateRootDirectoryPath: gateDir.path,
			slotLimit: 1,
			pollIntervalMs: 25,
			maxConsecutiveHighAcquisitions: 2,
			forceEnable: true,
			stderrWrite: () => {},
		}).then((slot) => {
			order.push("high");
			slot.release();
		});
		await new Promise((r) => setTimeout(r, 40));

		holder.release();
		await Promise.all([waitNormal, waitRecovery, waitHigh]);

		// high 与 train_recovery 均在 normal 之前获槽（且高优先 smoke 优先于 train_recovery）
		expect(order).toEqual(["high", "train_recovery", "normal"]);

		// 验证结构化 wait-events.jsonl 落盘（无需任何额外 KANBAN_* env var）
		const waitEvents = readHostTestResourceWaitEvents({ gateRootDirectoryPath: gateDir.path });
		expect(waitEvents.length).toBeGreaterThanOrEqual(4);
		expect(waitEvents.some((e) => e.priority === "train_recovery" && e.outcome === "released")).toBe(true);

		// 验证 launchd plist 关键调度属性解析（ProcessType / LowPriorityIO / Nice / sha256）
		const parsedPlist = parseLaunchdPlistRuntimeAttributes(`<?xml version="1.0"?>
<plist version="1.0"><dict>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
</dict></plist>`);
		expect(parsedPlist.processType).toBe("Background");
		expect(parsedPlist.lowPriorityIo).toBe(true);
		expect(parsedPlist.nice).toBe(10);
		expect(parsedPlist.plistSha256).toHaveLength(64);

		// Git 第一父链债务：推进 X 和 Y 后，仅核销 X 仍保留 Y 的待验债务，且债务存在时豁免 minimal_delta/docs_only
		const { repo } = createMiniGitRepo("git-first-parent-debt");
		const greenSha = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		writeFileSync(join(repo.repositoryPath, "docs-note.md"), "hello\n", "utf8");
		repo.runGit(["add", "docs-note.md"]);
		repo.runGit(["commit", "-m", "commit X"]);
		const shaX = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		writeFileSync(join(repo.repositoryPath, "docs-note.md"), "hello 2\n", "utf8");
		repo.runGit(["add", "docs-note.md"]);
		repo.runGit(["commit", "-m", "commit Y"]);
		const shaY = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();

		const debtAfterXVerified = collectPendingFirstParentCoverage({
			repositoryPath: repo.repositoryPath,
			lastGreenCommitSha: shaX,
			targetCommitSha: shaY,
		});
		expect(debtAfterXVerified.ancestryIntact).toBe(true);
		expect(debtAfterXVerified.pendingCommitCount).toBe(1);
		expect(debtAfterXVerified.pendingCommitShasPreview).toEqual([shaY]);

		const watermarkAtGreen: PlatformGreenWatermark = {
			platformKey: "darwin-arm64-node22",
			osPlatform: "darwin",
			cpuArch: "arm64",
			nodeVersion: "v22.23.4",
			environmentKeySha256: "a".repeat(64),
			lastGreenCommitSha: greenSha,
			lastGreenTreeOid: "1".repeat(40),
			lastGreenContentManifestSha256: "c".repeat(64),
			verifiedAtIso: "2026-12-15T10:00:00.000Z",
			trainRunId: "train-green-0",
			receiptPaths: {},
		};
		const busyRunningTasks = async () => ({
			status: "ok" as const,
			runtimeHome: tmpdir(),
			workspaceCount: 1,
			runningTaskCount: 5,
			runningSessions: [],
			excludedStalePidCount: 0,
			excludedTrashCount: 0,
			excludedShellTerminalCount: 0,
			unavailableReason: null,
		});
		const idleGateHost = async () => ({
			cpuCount: 10,
			load1m: 4,
			load5m: 4,
			load15m: 4,
			normalizedLoad1m: 0.4,
			normalizedLoad5m: 0.4,
			cpuIdlePercent: 75,
			cpuSampleDurationMs: 0,
			testGate: {
				gateRootDirectory: gateDir.path,
				busy: false,
				totalActiveSlots: 0,
				totalQueuedWaiters: 0,
				unreadablePools: [],
				inspectErrors: [],
				pools: {
					"heavy-test": {
						pool: "heavy-test" as const,
						limit: 1,
						activeSlots: 0,
						queuedWaiters: 0,
						activeCommands: [],
						queuedCommands: [],
					},
					"medium-test": {
						pool: "medium-test" as const,
						limit: 1,
						activeSlots: 0,
						queuedWaiters: 0,
						activeCommands: [],
						queuedCommands: [],
					},
					"light-test": {
						pool: "light-test" as const,
						limit: 3,
						activeSlots: 0,
						queuedWaiters: 0,
						activeCommands: [],
						queuedCommands: [],
					},
					typecheck: {
						pool: "typecheck" as const,
						limit: 2,
						activeSlots: 0,
						queuedWaiters: 0,
						activeCommands: [],
						queuedCommands: [],
					},
				},
			},
		});

		// 旧版忙时开关无论启用与否均不再阻塞入队
		const defaultBusy = await evaluateMainlineTrainDispatchEligibility({
			repositoryPath: repo.repositoryPath,
			targetCommitSha: shaY,
			watermark: watermarkAtGreen,
			latestRun: null,
			hasPendingCoverageDebt: true,
			strongFixLandedForRecoveryOverride: true,
			nowMs: Date.parse("2026-12-15T10:30:00.000Z"),
			deps: { observeRunningTasks: busyRunningTasks, sampleHostIdle: idleGateHost },
		});
		expect(defaultBusy.deltaEvaluationReason).toBe("docs_only_delta");
		expect(defaultBusy.eligible).toBe(false);
		expect(defaultBusy.deferReason).toBe("docs_only_delta");

		// 旧配置仍可读取
		const optInBusy = await evaluateMainlineTrainDispatchEligibility({
			repositoryPath: repo.repositoryPath,
			targetCommitSha: shaY,
			watermark: watermarkAtGreen,
			latestRun: null,
			hasPendingCoverageDebt: true,
			strongFixLandedForRecoveryOverride: true,
			redRecoveryPolicy: { allowBusyRecoveryOverride: true, busyRecoveryMaxNormalizedLoad1m: 0.85 },
			nowMs: Date.parse("2026-12-15T10:30:00.000Z"),
			deps: { observeRunningTasks: busyRunningTasks, sampleHostIdle: idleGateHost },
		});
		expect(optInBusy.eligible).toBe(false);
		expect(optInBusy.mode).toBeNull();
	});

	it("RVF 回归补全：stdout 含 canary 标题不误杀、闸门忙时恢复入队、--allow-defer-when-train-red 硬门禁、缺失运行记录不误判绿灯、畸形等待事件安全跳过", async () => {
		// 1) F-02：stdout 包含正常测试套件标题 "invoking repository mutation canary" 且结构化 canary 干净通过时，绝不误判漂移
		const cleanTitleEval = evaluateIncrementalSubBatchCanaryIntegrity({
			exitCode: 0,
			signal: null,
			structuredOutcome: {
				exitCode: 0,
				originalChildExitCode: 0,
				originalChildSignal: null,
				spawnError: false,
				canaryDrifted: false,
				postSlotBaselineMatched: true,
				postExecBaselineMatched: true,
			},
			requireCleanBaselineMatch: true,
			vitestJsonParsedOk: true,
			vitestJsonReportIndicatesFailure: false,
			snapshotDriftedFromRoundBaseline: false,
			dependencyEnvDriftedFromRoundBaseline: false,
			stdout: " ✓ invoking repository mutation canary > passes\n检测到时钟漂移日志\n",
			stderr: "",
		});
		expect(cleanTitleEval.batchInvalidated).toBe(false);
		expect(cleanTitleEval.abortedBySignal).toBe(false);

		// 2) F-12 & F-14：exitCode=2 按非结论中止；canary 漂移走 nonConclusiveInfraInvalidation 不污染 priorityFailedFiles
		const exit2Eval = evaluateIncrementalSubBatchCanaryIntegrity({
			exitCode: 2,
			signal: null,
			structuredOutcome: null,
			requireCleanBaselineMatch: true,
			vitestJsonParsedOk: false,
			vitestJsonReportIndicatesFailure: true,
			snapshotDriftedFromRoundBaseline: false,
			dependencyEnvDriftedFromRoundBaseline: false,
			stdout: "",
			stderr: "",
		});
		expect(exit2Eval.abortedBySignal).toBe(true);

		const snap = {
			commitSha: "1".repeat(40),
			treeOid: "2".repeat(40),
			isClean: true,
			dirtyFileHashesByPath: {},
			worktreeFingerprintSha256: "fp-rvf",
		};
		const emptyLedger: IncrementalFullSuiteLedger = {
			schemaVersion: INCREMENTAL_LEDGER_SCHEMA_VERSION,
			ledgerId: "rvf-drift",
			gitCommonDirectory: "/tmp/repo/.git",
			worktreePath: "/tmp/repo",
			environmentKeySha256: "env-v1",
			platformKey: "darwin-arm64-node22",
			createdAtIso: "2026-12-15T00:00:00.000Z",
			updatedAtIso: "2026-12-15T00:00:00.000Z",
			lastCandidateCommitSha: snap.commitSha,
			lastCandidateTreeOid: snap.treeOid,
			lastCandidateWorktreeFingerprintSha256: snap.worktreeFingerprintSha256,
			lastCandidateDirtyFileHashesByPath: {},
			fileRecordsByPath: {},
			roundHistory: [],
		};
		const afterInfraDrift = applyIncrementalBatchOutcomeToLedger({
			ledger: emptyLedger,
			project: "runtime-integration-serial",
			expectedFiles: ["test/integration/a.integration.test.ts"],
			parsedResults: [],
			exitCode: 1,
			batchInvalidated: true,
			nonConclusiveInfraInvalidation: true,
			currentSnapshot: snap,
			observedAtIso: "2026-12-15T00:01:00.000Z",
		});
		expect(afterInfraDrift.failedFiles).toEqual([]);
		expect(afterInfraDrift.ledger.fileRecordsByPath["test/integration/a.integration.test.ts"]).toBeUndefined();

		// 3) F-09：即使显式传 --allow-defer-when-train-red，在 triage_pending 或 2/2 未修期也硬禁止降级
		const failed2Of2Run = createSampleFailedRun();
		const healthPending = deriveMainlineHealthAssessment({
			currentBaseCommitSha: failed2Of2Run.targetCommitSha,
			currentBaseTreeOid: failed2Of2Run.targetTreeOid,
			watermark: null,
			latestRun: failed2Of2Run,
			latestRunTelemetry: {
				schemaVersion: 1,
				runId: failed2Of2Run.runId,
				baseRef: "main",
				platformKey: failed2Of2Run.platformKey,
				targetCommitSha: failed2Of2Run.targetCommitSha,
				targetTreeOid: failed2Of2Run.targetTreeOid,
				triageStatus: "pending",
				trainStartedAtIso: failed2Of2Run.startedAtIso,
				trainStagesEndedAtIso: failed2Of2Run.concludedAtIso,
				failurePublishedAtIso: failed2Of2Run.concludedAtIso,
				triageStartedAtIso: failed2Of2Run.concludedAtIso,
				triageEndedAtIso: null,
				launchdRuntime: {
					label: "test",
					detectedUnderLaunchd: false,
					plistPath: null,
					plistSha256: null,
					processType: null,
					lowPriorityIo: null,
					nice: null,
				},
				hostGateWaitSummary: { totalWaitedMs: 0, eventCount: 0, byPool: {} },
				updatedAtIso: failed2Of2Run.concludedAtIso,
			},
		});
		const blockedOverride = planBaseBranchSyncValidation({
			policy: createSamplePolicy(),
			policySha256: "b".repeat(64),
			affectedPlan: createSampleAffectedPlan({
				changedFiles: ["web-ui/src/App.tsx"],
				rootRelatedInputFiles: [],
				precommitTestMode: "skip",
				selectedPrecommitTestFiles: [],
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: failed2Of2Run.targetCommitSha,
				candidateHeadSha: failed2Of2Run.targetCommitSha,
				candidateTreeOid: failed2Of2Run.targetTreeOid,
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: {
				platformKey: failed2Of2Run.platformKey,
				osPlatform: "darwin",
				cpuArch: "arm64",
				watermark: null,
				latestRun: failed2Of2Run,
				mainlineHealth: healthPending,
				activeTrainLockPresent: false,
				launchdAgentLoaded: true,
				allowBootstrapTrigger: false,
				allowDeferWhenTrainRed: true,
			},
			npmExecutablePath: "/usr/bin/npm",
		});
		expect(blockedOverride.route).toBe("inline_full_before_handback");
		expect(blockedOverride.dimensions.dimension1TrainOperational.status).toBe("train_red");

		// 4) F-19：若已有合法匹配的归因报告，即使 telemetry 仍滞留 pending 也不压制已完成的归因结果
		const healthCompletedDespiteStaleTelemetry = deriveMainlineHealthAssessment({
			currentBaseCommitSha: failed2Of2Run.targetCommitSha,
			currentBaseTreeOid: failed2Of2Run.targetTreeOid,
			watermark: null,
			latestRun: failed2Of2Run,
			latestRunTelemetry: {
				schemaVersion: 1,
				runId: failed2Of2Run.runId,
				baseRef: "main",
				platformKey: failed2Of2Run.platformKey,
				targetCommitSha: failed2Of2Run.targetCommitSha,
				targetTreeOid: failed2Of2Run.targetTreeOid,
				triageStatus: "pending",
				trainStartedAtIso: failed2Of2Run.startedAtIso,
				trainStagesEndedAtIso: failed2Of2Run.concludedAtIso,
				failurePublishedAtIso: failed2Of2Run.concludedAtIso,
				triageStartedAtIso: failed2Of2Run.concludedAtIso,
				triageEndedAtIso: null,
				launchdRuntime: {
					label: "test",
					detectedUnderLaunchd: false,
					plistPath: null,
					plistSha256: null,
					processType: null,
					lowPriorityIo: null,
					nice: null,
				},
				hostGateWaitSummary: { totalWaitedMs: 0, eventCount: 0, byPool: {} },
				updatedAtIso: failed2Of2Run.concludedAtIso,
			},
			latestTriageReport: createSampleTriageReport(failed2Of2Run),
		});
		expect(healthCompletedDespiteStaleTelemetry.latestFailureFact.kind).toBe("failed_triaged");
		expect(healthCompletedDespiteStaleTelemetry.unattributedOrInfraPending.verified0Of2Unattributed).toBe(true);

		// 5) F-16：畸形 wait-events.jsonl（缺少 worktreePath）被读取器安全跳过，绝不抛 TypeError
		const malformedGateDir = createTrackedTempDir("malformed-wait-events-");
		mkdirSync(join(malformedGateDir.path, "telemetry"), { recursive: true });
		writeFileSync(
			join(malformedGateDir.path, "telemetry", "wait-events.jsonl"),
			`${JSON.stringify({ schemaVersion: 1, pool: "heavy-test", waitedMs: 100, enqueuedAtIso: "2026-12-15T00:00:00.000Z", releasedAtIso: "2026-12-15T00:01:00.000Z" })}\n`,
			"utf8",
		);
		expect(readHostTestResourceWaitEvents({ gateRootDirectoryPath: malformedGateDir.path })).toEqual([]);

		// 6) F-03：测试闸门繁忙但可读时，恢复列车允许以 allowQueueWhenTestGateBusyForRecovery 入队排队；不可读池仍 fail-closed
		const { repo } = createMiniGitRepo("rvf-busy-gate-queue");
		const baseSha = repo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const idleTasks = async () => ({
			status: "ok" as const,
			runtimeHome: tmpdir(),
			workspaceCount: 1,
			runningTaskCount: 1,
			runningSessions: [],
			excludedStalePidCount: 0,
			excludedTrashCount: 0,
			excludedShellTerminalCount: 0,
			unavailableReason: null,
		});
		const busyReadableGate = async () => ({
			cpuCount: 10,
			load1m: 2,
			load5m: 2,
			load15m: 2,
			normalizedLoad1m: 0.2,
			normalizedLoad5m: 0.2,
			cpuIdlePercent: 80,
			cpuSampleDurationMs: 0,
			testGate: {
				gateRootDirectory: malformedGateDir.path,
				busy: true,
				totalActiveSlots: 1,
				totalQueuedWaiters: 2,
				unreadablePools: [],
				inspectErrors: [],
				pools: {
					"heavy-test": {
						pool: "heavy-test" as const,
						limit: 1,
						activeSlots: 1,
						queuedWaiters: 2,
						activeCommands: ["card-1"],
						queuedCommands: ["card-2", "card-3"],
					},
					"medium-test": {
						pool: "medium-test" as const,
						limit: 1,
						activeSlots: 0,
						queuedWaiters: 0,
						activeCommands: [],
						queuedCommands: [],
					},
					"light-test": {
						pool: "light-test" as const,
						limit: 3,
						activeSlots: 0,
						queuedWaiters: 0,
						activeCommands: [],
						queuedCommands: [],
					},
					typecheck: {
						pool: "typecheck" as const,
						limit: 2,
						activeSlots: 0,
						queuedWaiters: 0,
						activeCommands: [],
						queuedCommands: [],
					},
				},
			},
		});
		const recoveryQueued = await evaluateMainlineTrainDispatchEligibility({
			repositoryPath: repo.repositoryPath,
			targetCommitSha: baseSha,
			watermark: null,
			latestRun: null,
			allowQueueWhenTestGateBusyForRecovery: true,
			deps: { observeRunningTasks: idleTasks, sampleHostIdle: busyReadableGate },
		});
		expect(recoveryQueued.eligible).toBe(true);

		// 7) F-08：平台槽位最新运行记录缺失（悬挂引用）时，触发器绝不返回 already_green
		const { repo: corruptRepo, stateDirPath: corruptStatePath } = createMiniGitRepo("rvf-dangling-run");
		const corruptCommonDir = resolveGitCommonDirectory(corruptRepo.repositoryPath);
		const corruptSha = corruptRepo.runGit(["rev-parse", "HEAD"]).stdout.trim();
		const corruptTree = corruptRepo.runGit(["rev-parse", "HEAD^{tree}"]).stdout.trim();
		const envInfo = { platformKey: "darwin-arm64-node22", environmentKeySha256: "a".repeat(64) };
		await writePlatformMainlineTrainWatermark({
			gitCommonDirectory: corruptCommonDir,
			baseRef: "main",
			platformKey: envInfo.platformKey,
			watermark: {
				platformKey: envInfo.platformKey,
				osPlatform: "darwin",
				cpuArch: "arm64",
				nodeVersion: "v22.23.4",
				environmentKeySha256: envInfo.environmentKeySha256,
				lastGreenCommitSha: corruptSha,
				lastGreenTreeOid: corruptTree,
				lastGreenContentManifestSha256: "c".repeat(64),
				verifiedAtIso: "2026-12-15T10:00:00.000Z",
				trainRunId: "train-old-green",
				receiptPaths: {},
			},
			latestRunId: "train-missing-failed-run",
			updatedAtIso: "2026-12-15T10:30:00.000Z",
			stateRootDirectory: corruptStatePath,
		});
		const corruptTriggerRes = await runDebouncedMainlineTestTrainTrigger({
			repositoryPath: corruptRepo.repositoryPath,
			baseRef: "main",
			dryRun: true,
			stateRootDirectory: corruptStatePath,
			deps: {
				readBaseSnapshot: () => ({ commitSha: corruptSha, treeOid: corruptTree }),
				readRuntimeEnvironment: () => ({ ...envInfo, webEnvironmentKeySha256: null }),
				evaluateDispatchEligibility: (evalOpts) =>
					evaluateMainlineTrainDispatchEligibility({
						...evalOpts,
						deps: {
							observeRunningTasks: idleTasks,
							sampleHostIdle: async () => ({
								cpuCount: 10,
								load1m: 1,
								load5m: 1,
								load15m: 1,
								normalizedLoad1m: 0.1,
								normalizedLoad5m: 0.1,
								cpuIdlePercent: 90,
								cpuSampleDurationMs: 0,
								testGate: {
									gateRootDirectory: malformedGateDir.path,
									busy: false,
									totalActiveSlots: 0,
									totalQueuedWaiters: 0,
									unreadablePools: [],
									inspectErrors: [],
									pools: {
										"heavy-test": {
											pool: "heavy-test" as const,
											limit: 1,
											activeSlots: 0,
											queuedWaiters: 0,
											activeCommands: [],
											queuedCommands: [],
										},
										"medium-test": {
											pool: "medium-test" as const,
											limit: 1,
											activeSlots: 0,
											queuedWaiters: 0,
											activeCommands: [],
											queuedCommands: [],
										},
										"light-test": {
											pool: "light-test" as const,
											limit: 3,
											activeSlots: 0,
											queuedWaiters: 0,
											activeCommands: [],
											queuedCommands: [],
										},
										typecheck: {
											pool: "typecheck" as const,
											limit: 2,
											activeSlots: 0,
											queuedWaiters: 0,
											activeCommands: [],
											queuedCommands: [],
										},
									},
								},
							}),
						},
					}),
			},
		});
		expect(corruptTriggerRes.outcome).toBe("dry_run_would_schedule");
		expect(corruptTriggerRes.mainlineHealth?.stateIntegrity).toBe("corrupted");

		// 8) FR-01 & FR-05：suspected_fixed_awaiting_reverify 仍硬拦 --allow-defer-when-train-red；非测试阶段失败（typecheck）改源码命中强修复信号
		const typecheckFailedRun = createSampleFailedRun({
			runId: "train-typecheck-fail",
			stages: [
				{
					stage: "typecheck",
					status: "failed",
					durationMs: 5_000,
					exitCode: 2,
					receiptPath: null,
					failingTestFiles: [],
					errorSummary: "TS2322",
				},
			],
			failingTestFiles: [],
		});
		const suspectedFixedHealth = deriveMainlineHealthAssessment({
			currentBaseCommitSha: "9".repeat(40),
			currentBaseTreeOid: "8".repeat(40),
			watermark: null,
			latestRun: typecheckFailedRun,
			latestTriageReport: createSampleTriageReport(typecheckFailedRun, { isolationTriages: [] }),
			fixSignalEvidence: {
				matched: true,
				reasons: ["changed_files_may_fix_non_test_or_empty_file_failure"],
				matchedFiles: ["src/core/foo.ts"],
				matchedViaAstClosure: true,
				matchedViaInfraOrEnv: false,
				matchedViaExplicitHint: false,
				fixLandedAtEpochMs: Date.now(),
			},
		});
		expect(suspectedFixedHealth.deterministicRegressionScope.kind).toBe("suspected_fixed_awaiting_reverify");
		const blockedSuspectedFixed = planBaseBranchSyncValidation({
			policy: createSamplePolicy(),
			policySha256: "b".repeat(64),
			affectedPlan: createSampleAffectedPlan({
				changedFiles: ["web-ui/src/App.tsx"],
				rootRelatedInputFiles: [],
				precommitTestMode: "skip",
				selectedPrecommitTestFiles: [],
			}),
			candidateBinding: {
				baseRef: "main",
				fixedBaseCommitSha: "9".repeat(40),
				candidateHeadSha: "9".repeat(40),
				candidateTreeOid: "8".repeat(40),
				worktreeDirty: false,
				dirtyPaths: [],
			},
			trainReadiness: {
				platformKey: typecheckFailedRun.platformKey,
				osPlatform: "darwin",
				cpuArch: "arm64",
				watermark: null,
				latestRun: typecheckFailedRun,
				mainlineHealth: suspectedFixedHealth,
				activeTrainLockPresent: false,
				launchdAgentLoaded: true,
				allowBootstrapTrigger: false,
				allowDeferWhenTrainRed: true,
			},
			npmExecutablePath: "/usr/bin/npm",
		});
		expect(blockedSuspectedFixed.route).toBe("inline_full_before_handback");
		expect(blockedSuspectedFixed.dimensions.dimension1TrainOperational.status).toBe("train_red");
	});
});
