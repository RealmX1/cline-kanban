import { existsSync, rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { publicMainRef } from "../src/cross-device-sync/public-first";
import { readVerifiedRemoteTrainGreen } from "../src/cross-device-sync/train-integration";
import { describeTrainCoordination } from "../src/cross-device-sync/train-lease";
import { readMainlineTestTrainPolicyFromRepo } from "../src/mainline-test-train/base-branch-sync-validation-planner";
import { isDedicatedTrain, refreshAfterTrain } from "../src/mainline-test-train/dedicated-train";
import { effectiveTrainWatermark } from "../src/mainline-test-train/effective-train-watermark";
import { integrationSummary, readIntegrationResults } from "../src/mainline-test-train/integration-results";
import {
	readPersistedProvenanceSnapshotStrict,
	triageAndAttributeMainlineFailure,
} from "../src/mainline-test-train/mainline-failure-triage-and-attribution";
import {
	type DebouncedTriggerState,
	defaultVerifyWebReceiptEnvironmentMatches,
	isSnapshotAlreadyRecordedFailed,
	isWatermarkAlreadyGreenForSnapshot,
	type MainlineTrainAlertRecord,
	readMainlineTrainAlertRecord,
	readTriggerState,
	resolveCanonicalMainRepositoryRoot,
	resolveDebouncedTriggerPaths,
	wakeTrainAgent,
} from "../src/mainline-test-train/mainline-test-train-debounced-trigger";
import {
	type EvaluateMainlineTrainDispatchEligibilityOptions,
	evaluateMainlineTrainDispatchEligibility,
	type HostSystemIdleSnapshot,
	type LocalKanbanRunningTasksObservation,
	type MainlineTrainDispatchEligibilityResult,
} from "../src/mainline-test-train/mainline-test-train-dispatch-gate";
import {
	collectPendingFirstParentCoverage,
	computeReverifySnapshotKey,
	deriveMainlineHealthAssessment,
	evaluateStrongFixSignalSinceFailedRun,
	type MainlineHealthAssessment,
	readReverifyBudgetStoreDetailed,
	readTriageReportForRunStrict,
} from "../src/mainline-test-train/mainline-test-train-health-and-reverify";
import { prepareIsolatedTrainWorktree } from "../src/mainline-test-train/mainline-test-train-runner";
import {
	inspectLaunchdRuntimeMetadata,
	MAINLINE_TRAIN_TELEMETRY_SIDECAR_SCHEMA_VERSION,
	markOwnPendingTriageSkippedSync,
	readMainlineTrainRunTelemetrySidecar,
	writeMainlineTrainRunTelemetrySidecar,
} from "../src/mainline-test-train/mainline-test-train-telemetry-sidecar";
import { recordNativeProbe } from "../src/mainline-test-train/mainline-test-train-warning";
import {
	acquireMainlineTestTrainLock,
	type MainlineTrainRunRecord,
	type PlatformGreenWatermark,
	readMainlineTrainRunRecord,
	readMainlineTrainWatermarks,
	readPlatformMainlineTrainStateDetailed,
	reapOrphanTrainStageProcessGroupIfAlive,
	resolveMainlineTestTrainRepoStateDirectory,
	terminateOwnActiveTrainStageProcessGroupSync,
	writeMainlineTrainRunRecord,
} from "../src/mainline-test-train/mainline-test-train-watermark-store";
import type { MainlineTrainAlertRemediationDispatch } from "../src/mainline-test-train/mainline-train-alert-remediation-dispatcher";
import {
	formatNativeRuntimeAbiFailureMessage,
	probeNativeRuntimeAbiCompatibility,
} from "../src/mainline-test-train/native-runtime-abi-guard";
import {
	createReadOnlyLocalTaskContextResolver,
	readLocalPersistentKanbanInstanceId,
	resolveCanonicalKanbanWorkspace,
	runMainlineTestTrainWithAutoTriage,
} from "../src/mainline-test-train/run-mainline-test-train-with-auto-triage";
import { terminateOwnDescendantProcessesSync } from "../src/mainline-test-train/terminate-own-descendant-processes";
import { readTrainFailureAssessment } from "../src/mainline-test-train/train-failure-assessment";
import {
	pendingBatchSince,
	readDispatchHistory,
	readTrainSupervision,
} from "../src/mainline-test-train/train-supervision";
import {
	computeValidationRuntimeEnvironment,
	resolveGitCommonDirectory,
	validationPlatformKey,
} from "../src/validation-cache/shared-validation-receipt-store";
import { tryRunGit } from "../src/validation-cache/validation-cache-io";
import { isRvfReviewerSession } from "../test/utilities/host-test-resource-concurrency-gate";
import { mainControllerGitDirectory, readControllerHealth, startTrainCommand } from "./train-controller.mjs";

/** 宿主缺少测试必需工具，未形成质量结论；与测试失败的退出码 1 区分。 */
const MAINLINE_TRAIN_ENVIRONMENT_BLOCKED_EXIT_CODE = 3;

interface TrainCliArgs {
	subcommand: "run" | "status" | "triage";
	baseRef: string;
	targetCommit: string | null;
	deploymentCandidateCheckout: string | null;
	runId: string | null;
	workspaceId: string | null;
	autoTriage: boolean;
	rerunRootTests?: boolean;
}

/** 写错或漏写目标提交时必须报错退出，不能悄悄改为验证 baseRef 最新提交。 */
function requireFullCommitSha(raw: string | undefined): string {
	const value = raw?.trim() ?? "";
	if (!/^[a-f0-9]{40}$/u.test(value)) throw new Error("--target-commit 必须是 40 位小写提交 SHA");
	return value;
}

function requireAbsoluteCandidateCheckout(raw: string | undefined): string {
	const value = raw?.trim() ?? "";
	if (!isAbsolute(value)) throw new Error("--deployment-candidate-checkout 必须是绝对路径");
	return value;
}

function parseArgs(argv: readonly string[]): TrainCliArgs {
	const rawSub = argv[0];
	const subcommand: "run" | "status" | "triage" =
		rawSub === "status" || rawSub === "triage" || rawSub === "run" ? rawSub : "run";
	const startIndex = rawSub === "status" || rawSub === "triage" || rawSub === "run" ? 1 : 0;

	const parsed: TrainCliArgs = {
		subcommand,
		baseRef: "main",
		targetCommit: null,
		deploymentCandidateCheckout: null,
		runId: null,
		workspaceId: null,
		autoTriage: true,
	};

	for (let index = startIndex; index < argv.length; index++) {
		const token = argv[index];
		if (!token) continue;
		if (token === "--base-ref" && argv[index + 1]) {
			parsed.baseRef = argv[index + 1] ?? "main";
			index += 1;
		} else if (token.startsWith("--base-ref=")) {
			parsed.baseRef = token.slice("--base-ref=".length).trim() || "main";
		} else if (token === "--target-commit") {
			parsed.targetCommit = requireFullCommitSha(argv[index + 1]);
			index += 1;
		} else if (token.startsWith("--target-commit=")) {
			parsed.targetCommit = requireFullCommitSha(token.slice("--target-commit=".length));
		} else if (token === "--deployment-candidate-checkout") {
			parsed.deploymentCandidateCheckout = requireAbsoluteCandidateCheckout(argv[index + 1]);
			index += 1;
		} else if (token.startsWith("--deployment-candidate-checkout=")) {
			parsed.deploymentCandidateCheckout = requireAbsoluteCandidateCheckout(
				token.slice("--deployment-candidate-checkout=".length),
			);
		} else if (token === "--run-id" && argv[index + 1]) {
			parsed.runId = argv[index + 1] ?? null;
			index += 1;
		} else if (token.startsWith("--run-id=")) {
			parsed.runId = token.slice("--run-id=".length).trim() || null;
		} else if (token === "--workspace-id" && argv[index + 1]) {
			parsed.workspaceId = argv[index + 1] ?? null;
			index += 1;
		} else if (token.startsWith("--workspace-id=")) {
			parsed.workspaceId = token.slice("--workspace-id=".length).trim() || null;
		} else if (token === "--rerun-root-tests") {
			parsed.rerunRootTests = true;
		} else if (token === "--no-triage") {
			parsed.autoTriage = false;
		} else if (token === "--help" || token === "-h") {
			process.stdout.write(
				"用法：node --import tsx scripts/run-mainline-test-train.ts <run|status|triage> [--base-ref main] [--target-commit <40 位 SHA>] [--deployment-candidate-checkout <绝对路径>] [--run-id <id>] [--workspace-id <id>] [--no-triage] [--rerun-root-tests]\n",
			);
			process.exit(0);
		}
	}
	if (parsed.rerunRootTests && (parsed.subcommand !== "run" || !parsed.targetCommit))
		throw new Error("--rerun-root-tests 要求 run 和 --target-commit");
	return parsed;
}

export interface TrainStatusLatestAlertSummary {
	alertFilePath: string;
	status: MainlineTrainAlertRecord["status"];
	runId: string;
	targetCommitSha: string;
	failingTestFilesCount: number;
	failingTestFiles: string[];
	triageReportPath: string | null;
	remediationAction: string | null;
	remediationReason: string | null;
	remediationDispatch: MainlineTrainAlertRemediationDispatch | null;
	updatedAtIso: string;
	resolvedByRunId: string | null;
}

export interface TrainStatusDispatchReadiness {
	dedicated: boolean;
	maxConcurrentRuns: number;
	available: boolean;
	baseRefCommitSha: string | null;
	alreadyGreenForBaseRef: boolean;
	alreadyFailedForBaseRef: boolean;
	wouldDispatchNow: boolean;
	eligible: boolean;
	mode: MainlineTrainDispatchEligibilityResult["mode"];
	deferReason:
		| MainlineTrainDispatchEligibilityResult["deferReason"]
		| "already_green"
		| "already_failed_recorded"
		| "base_ref_unresolvable";
	triggerDeferOutcome: MainlineTrainDispatchEligibilityResult["triggerDeferOutcome"];
	deltaEvaluationReason: MainlineTrainDispatchEligibilityResult["deltaEvaluationReason"];
	urgentBacklogQualified: boolean;
	blockingReasons: string[];
	runningTasks: LocalKanbanRunningTasksObservation | null;
	hostIdle: HostSystemIdleSnapshot | null;
	delta: MainlineTrainDispatchEligibilityResult["delta"];
	appliedPolicy: MainlineTrainDispatchEligibilityResult["appliedPolicy"] | null;
}

export async function buildTrainStatusDispatchReadiness(input: {
	repositoryPath: string;
	baseRef: string;
	environmentKeySha256: string;
	watermark: PlatformGreenWatermark | null;
	latestRun: MainlineTrainRunRecord | null;
	latestAlert?: MainlineTrainAlertRecord | null;
	persistedTriggerState?: DebouncedTriggerState | null;
	history?: EvaluateMainlineTrainDispatchEligibilityOptions["history"];
	batchClock?: EvaluateMainlineTrainDispatchEligibilityOptions["batchClock"];
	mainlineHealth?: MainlineHealthAssessment | null;
	env?: NodeJS.ProcessEnv;
	deps?: {
		readBaseSnapshot?: () => { commitSha: string; treeOid: string } | null;
		readWebEnvironmentKeySha256?: () => string | null;
		evaluateDispatchEligibility?: typeof evaluateMainlineTrainDispatchEligibility;
	};
}): Promise<TrainStatusDispatchReadiness> {
	const policy = readMainlineTestTrainPolicyFromRepo(input.repositoryPath);
	const dedicated = isDedicatedTrain(input.repositoryPath, input.baseRef);
	const limits = { dedicated, maxConcurrentRuns: dedicated ? 1 : 2 };
	const snapshotRef = input.deps?.readBaseSnapshot
		? input.baseRef
		: ((await publicMainRef(input.repositoryPath, input.baseRef)) ?? input.baseRef);
	const resolvedSnapshot = input.deps?.readBaseSnapshot
		? input.deps.readBaseSnapshot()
		: (() => {
				const commitSha = tryRunGit(input.repositoryPath, ["rev-parse", "--verify", `${snapshotRef}^{commit}`]);
				const treeOid = commitSha
					? tryRunGit(input.repositoryPath, ["rev-parse", "--verify", `${commitSha}^{tree}`])
					: null;
				return commitSha && treeOid ? { commitSha, treeOid } : null;
			})();
	if (!resolvedSnapshot) {
		const runningTasks = null;
		const hostIdle = null;
		return {
			...limits,
			available: false,
			baseRefCommitSha: null,
			alreadyGreenForBaseRef: false,
			alreadyFailedForBaseRef: false,
			wouldDispatchNow: false,
			eligible: false,
			mode: null,
			deferReason: "base_ref_unresolvable",
			triggerDeferOutcome: null,
			deltaEvaluationReason: null,
			urgentBacklogQualified: false,
			blockingReasons: ["base_ref_unresolvable"],
			runningTasks,
			hostIdle,
			delta: null,
			appliedPolicy: null,
		};
	}

	const { commitSha, treeOid } = resolvedSnapshot;
	const webEnvironmentKeySha256 = input.deps?.readWebEnvironmentKeySha256
		? input.deps.readWebEnvironmentKeySha256()
		: existsSync(join(input.repositoryPath, "web-ui", "package.json"))
			? computeValidationRuntimeEnvironment(input.repositoryPath, { dependencyScope: "web" }).environmentKeySha256
			: null;
	const snapshot = { commitSha, treeOid };
	const alreadyGreenForBaseRef = Boolean(
		input.watermark &&
			isWatermarkAlreadyGreenForSnapshot({
				watermark: input.watermark,
				snapshot,
				environmentKeySha256: input.environmentKeySha256,
				webEnvironmentKeySha256,
				verifyWebReceipt: defaultVerifyWebReceiptEnvironmentMatches,
			}) &&
			input.latestRun?.status !== "failed",
	);
	const persistedState = input.persistedTriggerState ?? null;
	const hasUnconsumedPendingTrigger =
		persistedState !== null && persistedState.lastConsumedGeneration < persistedState.requestGeneration;
	const persistedUnconsumedIgnoreIdleGate =
		hasUnconsumedPendingTrigger && Boolean(persistedState?.ignoreIdleGateRequested);
	const persistedUnconsumedForceRerun = hasUnconsumedPendingTrigger && Boolean(persistedState?.forceRerunRequested);
	const sameTreeRedBlocked = Boolean(
		input.mainlineHealth &&
			input.latestRun?.status === "failed" &&
			input.latestRun.targetTreeOid === treeOid &&
			!input.mainlineHealth.recoveryEligibility.bypassAlreadyFailedRecorded,
	);
	const alreadyFailedMatch =
		alreadyGreenForBaseRef || persistedUnconsumedForceRerun
			? { matched: false, runId: null }
			: isSnapshotAlreadyRecordedFailed({
					snapshot,
					environmentKeySha256: input.environmentKeySha256,
					webEnvironmentKeySha256,
					alert: input.latestAlert ?? null,
					latestRun: input.latestRun,
					reverifyBudgetExhaustedForTree: sameTreeRedBlocked,
				});
	const alreadyFailedForBaseRef =
		alreadyFailedMatch.matched && !input.mainlineHealth?.recoveryEligibility.bypassAlreadyFailedRecorded;
	const environmentChangedSinceWatermark = Boolean(
		input.watermark &&
			(input.watermark.environmentKeySha256 !== input.environmentKeySha256 ||
				(Boolean(webEnvironmentKeySha256) &&
					!defaultVerifyWebReceiptEnvironmentMatches(input.watermark, webEnvironmentKeySha256 ?? ""))),
	);
	const recoveryFromFailedLatestRun = Boolean(
		((input.latestRun?.status === "failed" || persistedUnconsumedForceRerun) &&
			input.watermark &&
			(input.watermark.lastGreenCommitSha === commitSha || input.watermark.lastGreenTreeOid === treeOid)) ||
			input.mainlineHealth?.stateIntegrity === "corrupted" ||
			(input.latestRun?.status === "failed" &&
				(input.mainlineHealth?.recoveryEligibility.signalStrength === "strong_fix_landed" ||
					input.mainlineHealth?.recoveryEligibility.bypassMinimalDelta)),
	);
	const evaluateEligibility = input.deps?.evaluateDispatchEligibility ?? evaluateMainlineTrainDispatchEligibility;
	const eligibility = await evaluateEligibility({
		history: input.history,
		fixKey: input.mainlineHealth?.recoveryEligibility.fixKey,
		batchClock: input.batchClock,
		repositoryPath: input.repositoryPath,
		targetCommitSha: commitSha,
		watermark: input.watermark,
		latestRun: input.latestRun,
		policy,
		ignoreIdleGate: persistedUnconsumedIgnoreIdleGate || persistedUnconsumedForceRerun,
		environmentChangedSinceWatermark,
		recoveryFromFailedLatestRun,
		hasPendingCoverageDebt: Boolean(input.mainlineHealth?.recoveryEligibility.bypassMinimalDelta),
		strongFixLandedForRecoveryOverride:
			input.mainlineHealth?.recoveryEligibility.signalStrength === "strong_fix_landed",
		allowQueueWhenTestGateBusyForRecovery: Boolean(
			input.mainlineHealth?.recoveryEligibility.eligibleForPriorityReverify &&
				input.mainlineHealth?.recoveryEligibility.shouldUseTrainRecoveryPriority,
		),
		sampleHostEvenIfDeltaDeferred: true,
		includeTelemetryWhenBypassed: true,
		env: input.env,
	});

	const shortCircuitedByAlreadyGreenOrFailed = alreadyGreenForBaseRef || alreadyFailedForBaseRef;
	const effectiveDeferReason = alreadyGreenForBaseRef
		? "already_green"
		: alreadyFailedForBaseRef
			? "already_failed_recorded"
			: eligibility.deferReason;

	return {
		...limits,
		available: true,
		baseRefCommitSha: commitSha,
		alreadyGreenForBaseRef,
		alreadyFailedForBaseRef,
		wouldDispatchNow: !shortCircuitedByAlreadyGreenOrFailed && eligibility.eligible,
		eligible: eligibility.eligible,
		mode: shortCircuitedByAlreadyGreenOrFailed ? null : eligibility.mode,
		deferReason: effectiveDeferReason,
		triggerDeferOutcome: shortCircuitedByAlreadyGreenOrFailed ? null : eligibility.triggerDeferOutcome,
		deltaEvaluationReason: eligibility.deltaEvaluationReason,
		urgentBacklogQualified: eligibility.urgentBacklogQualified,
		blockingReasons: shortCircuitedByAlreadyGreenOrFailed ? [] : eligibility.blockingReasons,
		runningTasks: eligibility.runningTasks,
		hostIdle: eligibility.hostIdle,
		delta: eligibility.delta,
		appliedPolicy: eligibility.appliedPolicy,
	};
}

export function buildTrainStatusLatestAlertSummary(
	alert: MainlineTrainAlertRecord | null,
	alertFilePath: string,
): TrainStatusLatestAlertSummary | null {
	if (!alert) return null;
	return {
		alertFilePath,
		status: alert.status,
		runId: alert.runId,
		targetCommitSha: alert.targetCommitSha,
		failingTestFilesCount: alert.failingTestFiles.length,
		failingTestFiles: [...alert.failingTestFiles],
		triageReportPath: alert.triageReportPath,
		remediationAction: alert.remediationAction,
		remediationReason: alert.remediationReason,
		remediationDispatch: alert.remediationDispatch ?? null,
		updatedAtIso: alert.updatedAtIso,
		resolvedByRunId: alert.resolvedByRunId,
	};
}

export async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (args.subcommand !== "status" && isRvfReviewerSession(process.env)) {
		process.stderr.write(
			"[mainline-test-train] 已拦截：当前处于简化 RVF 审核席（KANBAN_RVF_REVIEWER_SESSION=1），禁止运行集中测试列车或全量排抖。\n",
		);
		process.exit(2);
	}

	const repoRoot = resolve(process.cwd());
	const gitCommonDirectory = resolveGitCommonDirectory(repoRoot);
	const abiProbe = probeNativeRuntimeAbiCompatibility();
	if (
		args.subcommand === "run" &&
		args.baseRef === "main" &&
		!args.targetCommit &&
		mainControllerGitDirectory(repoRoot) === gitCommonDirectory
	)
		await recordNativeProbe(
			{ gitCommonDirectory, baseRef: args.baseRef, platformKey: validationPlatformKey() },
			abiProbe.compatible,
		).catch(() => {});
	if (args.subcommand !== "status" && !abiProbe.compatible) {
		process.stderr.write(formatNativeRuntimeAbiFailureMessage(`train:${args.subcommand}`, abiProbe));
		process.exit(2);
	}

	// 与 trigger-mainline-test-train-debounced 一致，状态查询统一归口规范主仓库根，避免在任务 worktree 内读错锁文件或策略阈值
	const canonicalRepoRoot = resolveCanonicalMainRepositoryRoot(repoRoot, gitCommonDirectory);
	const runtimeEnv = computeValidationRuntimeEnvironment(canonicalRepoRoot, { dependencyScope: "root" });

	if (args.subcommand === "status") {
		const watermarks = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: args.baseRef,
		});
		const detailedState = await readPlatformMainlineTrainStateDetailed({
			gitCommonDirectory,
			baseRef: args.baseRef,
			platformKey: runtimeEnv.platformKey,
		});
		const fallbackLatestRunId = watermarks?.latestRunIdByPlatform[runtimeEnv.platformKey] ?? null;
		const latestRun =
			detailedState.latestRun?.kind === "valid"
				? detailedState.latestRun.value
				: fallbackLatestRunId
					? await readMainlineTrainRunRecord({ gitCommonDirectory, runId: fallbackLatestRunId })
					: null;
		const latestRunTelemetry = latestRun
			? await readMainlineTrainRunTelemetrySidecar({ gitCommonDirectory, runId: latestRun.runId })
			: null;
		const latestTriageReport = latestRun ? await readTriageReportForRunStrict(latestRun) : null;
		const triggerPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: args.baseRef,
			platformKey: runtimeEnv.platformKey,
		});
		const latestAlertRecord = await readMainlineTrainAlertRecord(triggerPaths.alertFilePath);
		const latestAlert = buildTrainStatusLatestAlertSummary(latestAlertRecord, triggerPaths.alertFilePath);
		const persistedTriggerState = await readTriggerState(triggerPaths.stateFilePath);
		const localWatermark =
			detailedState.slot.kind === "valid"
				? detailedState.slot.value.watermark
				: (watermarks?.watermarksByPlatform[runtimeEnv.platformKey] ?? null);
		const publicRef = await publicMainRef(canonicalRepoRoot, args.baseRef);
		const observedBaseCommitSha = publicRef
			? tryRunGit(canonicalRepoRoot, ["rev-parse", "--verify", `${publicRef}^{commit}`], process.env)
			: (tryRunGit(
					canonicalRepoRoot,
					["rev-parse", "--verify", `refs/heads/${args.baseRef}^{commit}`],
					process.env,
				) ?? tryRunGit(canonicalRepoRoot, ["rev-parse", "--verify", `${args.baseRef}^{commit}`], process.env));
		const currentPlatformWatermark =
			observedBaseCommitSha && !detailedState.corruptedReason
				? await effectiveTrainWatermark({
						repositoryPath: canonicalRepoRoot,
						baseRef: args.baseRef,
						platformKey: runtimeEnv.platformKey,
						targetCommitSha: observedBaseCommitSha,
						watermark: localWatermark,
						latestRun,
						cachedOnly: true,
					})
				: localWatermark;
		const observedBaseTreeOid = observedBaseCommitSha
			? tryRunGit(canonicalRepoRoot, ["rev-parse", "--verify", `${observedBaseCommitSha}^{tree}`], process.env)
			: null;
		const repoPolicy = readMainlineTestTrainPolicyFromRepo(canonicalRepoRoot);
		const pendingCoverage = collectPendingFirstParentCoverage({
			repositoryPath: canonicalRepoRoot,
			lastGreenCommitSha: currentPlatformWatermark?.lastGreenCommitSha ?? null,
			targetCommitSha: observedBaseCommitSha,
			env: process.env,
		});
		const fixSignalEvidence =
			latestRun?.status === "failed" && observedBaseCommitSha
				? evaluateStrongFixSignalSinceFailedRun({
						repositoryPath: canonicalRepoRoot,
						failedRun: latestRun,
						targetCommitSha: observedBaseCommitSha,
						currentRootEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
						latestRunTelemetry,
						currentLaunchdRuntime: inspectLaunchdRuntimeMetadata({ env: process.env }),
						env: process.env,
					})
				: null;
		const webRuntimeEnv = existsSync(join(canonicalRepoRoot, "web-ui", "package.json"))
			? computeValidationRuntimeEnvironment(canonicalRepoRoot, { dependencyScope: "web" })
			: null;
		const budgetRead = await readReverifyBudgetStoreDetailed({
			gitCommonDirectory,
			baseRef: args.baseRef,
			platformKey: runtimeEnv.platformKey,
			env: process.env,
		});
		const budgetKey =
			observedBaseTreeOid !== null
				? computeReverifySnapshotKey({
						gitCommonDirectory,
						baseRef: args.baseRef,
						platformKey: runtimeEnv.platformKey,
						targetTreeOid: observedBaseTreeOid,
						rootEnvironmentKeySha256: runtimeEnv.environmentKeySha256,
						webEnvironmentKeySha256: webRuntimeEnv?.environmentKeySha256 ?? null,
					})
				: null;
		const otherGreen =
			latestRun?.status === "failed" && latestRun.targetCommitSha === observedBaseCommitSha
				? await readVerifiedRemoteTrainGreen({
						repoPath: canonicalRepoRoot,
						baseRef: args.baseRef,
						platformKey: runtimeEnv.platformKey,
						targetCommitSha: observedBaseCommitSha,
						cachedOnly: true,
					}).catch(() => null)
				: null;
		const mainlineHealth = deriveMainlineHealthAssessment({
			verifiedRemoteForFailedTarget: Boolean(otherGreen && otherGreen.lastGreenCommitSha === observedBaseCommitSha),
			currentBaseCommitSha: observedBaseCommitSha,
			currentBaseTreeOid: observedBaseTreeOid,
			watermark: currentPlatformWatermark,
			latestRun,
			latestRunTelemetry,
			latestTriageReport,
			stateIntegrityCorruptedReason: detailedState.corruptedReason,
			pendingCoverage,
			fixSignalEvidence,
			reverifyBudgetEntry:
				budgetRead.kind === "valid" && budgetKey ? (budgetRead.value.entries[budgetKey] ?? null) : null,
			reverifyBudgetCorrupted: budgetRead.kind === "corrupted",
			redRecoveryPolicy: repoPolicy?.redRecoveryPolicy,
		});
		const coordination = await describeTrainCoordination(canonicalRepoRoot, args.baseRef, runtimeEnv.platformKey);
		const remote = coordination.devices?.find((item) => !item.differences.length);
		const localHistory = await readDispatchHistory({
			gitCommonDirectory,
			platformKey: runtimeEnv.platformKey,
			baseRef: args.baseRef,
		}).catch(() => ({ inFlight: true, lastOrdinaryStart: undefined }));
		const dispatchReadiness = await buildTrainStatusDispatchReadiness({
			history: {
				...localHistory,
				lastOrdinaryStart:
					Math.max(localHistory.lastOrdinaryStart ?? 0, remote?.lastOrdinaryStart ?? 0) || undefined,
				inFlight: localHistory.inFlight || Boolean(remote?.state === "running" && remote.expiresAt > Date.now()),
			},
			batchClock: (commits, at, baseline) =>
				pendingBatchSince(
					{ gitCommonDirectory, platformKey: runtimeEnv.platformKey, baseRef: args.baseRef },
					commits,
					at,
					baseline,
					false,
				),
			repositoryPath: canonicalRepoRoot,
			baseRef: args.baseRef,
			environmentKeySha256: runtimeEnv.environmentKeySha256,
			watermark: currentPlatformWatermark,
			latestRun,
			latestAlert: latestAlertRecord,
			persistedTriggerState,
			mainlineHealth,
			env: process.env,
		});
		const otherPlatformKeys = Object.keys(watermarks?.watermarksByPlatform ?? {}).filter(
			(key) => key !== runtimeEnv.platformKey,
		);
		process.stdout.write(
			`${JSON.stringify(
				{
					platformKey: runtimeEnv.platformKey,
					baseRef: args.baseRef,
					runtimeCompatibility: abiProbe,
					controller: readControllerHealth(gitCommonDirectory),
					coordination,
					reuseBlocker:
						latestRun?.status === "failed"
							? "本机存在失败记录"
							: currentPlatformWatermark?.lastGreenCommitSha === observedBaseCommitSha
								? null
								: !coordination.configured
									? "未配置私有协调仓"
									: coordination.error
										? coordination.error
										: !remote
											? "缺少同环境执行记录或环境指纹不一致"
											: "当前提交无可核验的完整绿证或快照已过期",
					supervision: await readTrainSupervision({
						gitCommonDirectory,
						platformKey: runtimeEnv.platformKey,
						baseRef: args.baseRef,
					}).catch(() => ({ outage: "integrity" })),
					assessment: latestRun ? await readTrainFailureAssessment({ runRecord: latestRun }) : null,
					watermark: currentPlatformWatermark,
					allPlatformWatermarks: watermarks?.watermarksByPlatform ?? {},
					...(otherPlatformKeys.length > 0 && !currentPlatformWatermark
						? {
								platformHint: `当前解释器平台桶 ${runtimeEnv.platformKey} 尚无水位，但已存在其他平台水位：${otherPlatformKeys.join(", ")}。`,
							}
						: {}),
					latestRun,
					latestRunTelemetry,
					integrationTests: latestRun
						? integrationSummary(
								await readIntegrationResults(
									resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory }),
									latestRun.runId,
								),
							)
						: null,
					mainlineHealth,
					latestAlert,
					dispatchReadiness,
				},
				null,
				2,
			)}\n`,
		);
		return;
	}

	if (args.subcommand === "triage") {
		const workspaceResolution = await resolveCanonicalKanbanWorkspace(repoRoot, gitCommonDirectory, args.workspaceId);
		const workspace = workspaceResolution.status === "found" ? workspaceResolution.workspace : null;
		const currentInstanceId = readLocalPersistentKanbanInstanceId();
		const provenanceResult = workspace
			? await readPersistedProvenanceSnapshotStrict(
					join(workspace.statePath, "task-commit-integration-provenance.json"),
				)
			: { status: "missing" as const };
		const provenance = provenanceResult.status === "loaded" ? provenanceResult.provenance : null;
		const workspaceStateUnavailableReason =
			workspaceResolution.status === "error"
				? workspaceResolution.errorMessage
				: provenanceResult.status === "corrupted"
					? provenanceResult.errorMessage
					: null;

		const watermarks = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: args.baseRef,
		});
		const targetRunId = args.runId ?? watermarks?.latestRunIdByPlatform[runtimeEnv.platformKey] ?? null;
		if (!targetRunId) {
			throw new Error("未找到可归因的列车运行记录，请通过 --run-id 指定");
		}
		const runRecord = await readMainlineTrainRunRecord({ gitCommonDirectory, runId: targetRunId });
		if (!runRecord) {
			throw new Error(`找不到列车运行记录：${targetRunId}`);
		}
		if (runRecord.status !== "failed") {
			throw new Error(`列车记录 ${targetRunId} 状态为 ${runRecord.status}，非失败运行无需排抖归因`);
		}

		// 手动排抖必须同样获取同平台单飞锁，防止与并发运行中的列车互相覆写同一隔离 worktree
		const triageLock = await acquireMainlineTestTrainLock({
			gitCommonDirectory,
			platformKey: runRecord.platformKey,
			runId: `triage-${targetRunId}`,
		});
		if (!triageLock.acquired) {
			throw new Error(
				`平台 ${runRecord.platformKey} 已有列车/排抖进程持有单飞锁（PID=${triageLock.holder?.pid ?? "unknown"}），请稍后重试`,
			);
		}
		try {
			// 在准备或切回同一隔离 worktree 前，先回收可能由 SIGKILL 遗留的孤儿阶段进程组
			const orphanReaped = await reapOrphanTrainStageProcessGroupIfAlive({
				gitCommonDirectory,
				platformKey: runRecord.platformKey,
			});
			if (!orphanReaped) {
				throw new Error(`平台 ${runRecord.platformKey} 存在无法终止的遗留阶段子进程组，拒绝覆写隔离工作树`);
			}
			const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory });
			const isolatedWorktreePath = join(repoStateDir, "worktrees", runRecord.platformKey);
			prepareIsolatedTrainWorktree({
				sourceRepositoryPath: repoRoot,
				gitCommonDirectory,
				worktreePath: isolatedWorktreePath,
				targetCommitSha: runRecord.targetCommitSha,
			});
			const triageResult = await triageAndAttributeMainlineFailure({
				repositoryPath: repoRoot,
				isolatedWorktreePath,
				runRecord,
				provenance,
				resolveLocalTaskContext: createReadOnlyLocalTaskContextResolver(workspaceResolution),
				currentInstanceId,
				currentWorkspaceId: workspace?.workspaceId ?? null,
				workspaceStateUnavailableReason,
			});
			await writeMainlineTrainRunRecord({
				gitCommonDirectory,
				record: { ...runRecord, triageReportPath: triageResult.reportPath },
			});
			// 同步更新 telemetry sidecar 的 triageStatus=completed，防止人工补跑归因后永久停留在 triage_pending
			const existingTelemetry = await readMainlineTrainRunTelemetrySidecar({
				gitCommonDirectory,
				runId: runRecord.runId,
			});
			const triageDoneAtIso = new Date().toISOString();
			await writeMainlineTrainRunTelemetrySidecar({
				gitCommonDirectory,
				sidecar: existingTelemetry
					? {
							...existingTelemetry,
							triageStatus: "completed",
							triageEndedAtIso: triageDoneAtIso,
							updatedAtIso: triageDoneAtIso,
						}
					: {
							schemaVersion: MAINLINE_TRAIN_TELEMETRY_SIDECAR_SCHEMA_VERSION,
							runId: runRecord.runId,
							baseRef: runRecord.baseRef,
							platformKey: runRecord.platformKey,
							targetCommitSha: runRecord.targetCommitSha,
							targetTreeOid: runRecord.targetTreeOid,
							triageStatus: "completed",
							trainStartedAtIso: runRecord.startedAtIso,
							trainStagesEndedAtIso: runRecord.concludedAtIso,
							failurePublishedAtIso: runRecord.concludedAtIso,
							triageStartedAtIso: triageDoneAtIso,
							triageEndedAtIso: triageDoneAtIso,
							launchdRuntime: inspectLaunchdRuntimeMetadata({ env: process.env }),
							hostGateWaitSummary: { totalWaitedMs: 0, eventCount: 0, byPool: {} },
							updatedAtIso: triageDoneAtIso,
						},
			}).catch(() => {});
			process.stdout.write(`${JSON.stringify(triageResult, null, 2)}\n`);
		} finally {
			await triageLock.release();
		}
		return;
	}

	// 列车阶段在各自的 detached 进程组内运行；被终止时先清掉自己的阶段与归因进程，不把测试进程留给下一趟回收。
	// 只在持有单飞锁期间注册：未持锁时登记的阶段进程组属于另一趟列车，绝不能误杀。
	let ownRunId: string | null = null;
	const terminateOwnStageThenExit = (signal: NodeJS.Signals): void => {
		if (ownRunId) {
			// 先按父子关系采集并终止全部后代：阶段进程先退出的话，独立进程组的孙进程会被系统接管而查不到来源
			terminateOwnDescendantProcessesSync();
			terminateOwnActiveTrainStageProcessGroupSync({
				gitCommonDirectory,
				platformKey: runtimeEnv.platformKey,
				runId: ownRunId,
			});
			terminateOwnActiveTrainStageProcessGroupSync({
				gitCommonDirectory,
				platformKey: `${runtimeEnv.platformKey}-overlap`,
				runId: ownRunId,
			});
			markOwnPendingTriageSkippedSync({ gitCommonDirectory, runId: ownRunId });
			rmSync(
				join(resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory }), "ephemeral-builds", ownRunId),
				{ recursive: true, force: true },
			);
		}
		process.exit(signal === "SIGINT" ? 130 : 143);
	};

	const { result, triage: triageOutput } = await runMainlineTestTrainWithAutoTriage({
		repositoryPath: repoRoot,
		baseRef: args.baseRef,
		targetCommitRef: args.targetCommit ?? undefined,
		rerunRootTests: args.rerunRootTests,
		deploymentCandidateCheckoutPath: args.deploymentCandidateCheckout ?? undefined,
		workspaceId: args.workspaceId,
		autoTriage: args.autoTriage,
		onLockAcquiredTargetResolved: ({ runId }) => {
			ownRunId = runId;
			process.once("SIGTERM", terminateOwnStageThenExit);
			process.once("SIGINT", terminateOwnStageThenExit);
			return undefined;
		},
	});
	process.off("SIGTERM", terminateOwnStageThenExit);
	process.off("SIGINT", terminateOwnStageThenExit);
	if (result.outcome === "already_running" || result.outcome === "not_eligible") {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		return;
	}

	if (result.outcome === "environment_blocked") {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		process.exit(MAINLINE_TRAIN_ENVIRONMENT_BLOCKED_EXIT_CODE);
	}

	const followup =
		result.outcome !== "aborted" &&
		!result.interrupted &&
		!result.superseded &&
		(args.autoTriage || result.outcome !== "failed") &&
		isDedicatedTrain(canonicalRepoRoot, args.baseRef);
	// 部署子进程只回传结论，由部署执行器在落盘、派修后唤醒，避免争抢派修锁。
	if (followup && !args.deploymentCandidateCheckout) {
		const warning = await refreshAfterTrain(canonicalRepoRoot, args.baseRef);
		if (warning) process.stderr.write(`${warning.message}\n`);
		if (!warning?.blocked && !wakeTrainAgent(canonicalRepoRoot, args.baseRef))
			process.stderr.write("未能唤醒专机 LaunchAgent，等待巡检。\n");
	}

	process.stdout.write(
		`${JSON.stringify(
			{
				outcome: result.outcome,
				revalidationConfirmed: result.revalidationConfirmed,
				...(followup && args.deploymentCandidateCheckout ? { requestDedicatedFollowup: true } : {}),
				runId: result.runRecord.runId,
				platformKey: result.runRecord.platformKey,
				targetCommitSha: result.runRecord.targetCommitSha,
				batchedCommitsCount: result.runRecord.batchedCommitShas.length,
				watermark: result.watermarks.watermarksByPlatform[result.runRecord.platformKey] ?? null,
				runRecordPath: result.runRecordPath,
				integrationTests: integrationSummary(result.integrationTests),
				triage: triageOutput,
			},
			null,
			2,
		)}\n`,
	);

	if (result.revalidationConfirmed === false && (result.outcome === "passed" || result.outcome === "already_green")) {
		process.stderr.write("复验过程完成，未能确认原验证环境的租约结论。\n");
		process.exit(3);
	}
	if (result.outcome === "failed" || result.outcome === "aborted") {
		process.exit(1);
	}
}

const currentFilePath = fileURLToPath(import.meta.url);
export const start = () => startTrainCommand(main, "mainline-test-train");
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFilePath)) {
	void start();
}
