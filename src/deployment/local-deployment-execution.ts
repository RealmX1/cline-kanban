import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { runtimePtySessionProcessOwnershipSchema } from "../core/agent-session-pty-host-diagnostics-contract";
import { getRuntimeFetch } from "../core/runtime-endpoint";
import { lockedFileSystem } from "../fs/locked-file-system";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { readTaskCommandExecutions } from "../task-command-execution/task-command-execution-store";
import {
	inspectOwnedCommandSupervisor,
	readProcessIdentity,
} from "../task-command-execution/task-command-execution-supervisor";
import {
	LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES,
	LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER,
	type LocalDeploymentExecutionManifest,
	type LocalDeploymentExecutionRecord,
	type LocalDeploymentExecutionRestriction,
	type LocalDeploymentIndependentFindings,
	type LocalDeploymentObservation,
	type LocalDeploymentStage,
	type LocalDeploymentStageCommand,
	localDeploymentCommandOriginalSchema,
	localDeploymentEffectProofSchema,
	localDeploymentExecutionManifestSchema,
	localDeploymentExecutionRecordSchema,
	localDeploymentExecutionRestrictionSchema,
	localDeploymentIndependentFindingsSchema,
	stageSucceeded,
} from "./local-deployment-execution-contract";
import { commandOriginalProvesProcessWasNotStarted } from "./local-deployment-execution-process";
import { analyzeLegacyLocalDeploymentExecution } from "./local-deployment-legacy-execution-analysis";
import { assertLegacyDeploymentRollbackRestored } from "./local-deployment-registration-runtime";
import {
	completeLocalDeploymentTargetStageAttempt,
	type LocalDeploymentRecoveryBudgetStage,
	type LocalDeploymentTargetStageBinding,
	localDeploymentBlockingFailureSchema,
	readLocalDeploymentTargetStageRecoveryBudget,
	recordLocalDeploymentTargetStageFailure,
	reserveLocalDeploymentTargetStageAttempt,
} from "./local-deployment-target-stage-recovery-budget";
import { assertDeploymentDecisions, DeploymentDecisionRefusal } from "./local-redeployment-decision-gate";
import {
	type FrozenLocalRedeploymentRequest,
	LOCAL_REDEPLOYMENT_SESSION_CONTINUITY_PREFLIGHT_FILENAME,
	LocalRedeploymentIdentityMismatch,
	readFrozenLocalRedeploymentRequest,
} from "./local-redeployment-preparation";
import {
	deploymentIdentityAction,
	observePublicationPredecessorRecovery,
	provesPublicationPredecessorFailure,
	publicationPredecessorAction,
	publicationPredecessorChanged,
	publicationPredecessorIsCurrent,
} from "./local-redeployment-publication-predecessor";
import {
	assertNoDeploymentTrainConflict,
	currentTrainRefusal,
	trainRefusalAction,
} from "./local-redeployment-train-gate";
import {
	readLocalRedeploymentBackgroundValidationStatus,
	readLocalRedeploymentFullValidationObservation,
} from "./local-redeployment-validation";
import { readBoundVersionedRelease } from "./local-redeployment-versioned-release";
import { readVersionedRollbackReceiptForDeployment } from "./local-redeployment-versioned-rollback";

export const LOCAL_DEPLOYMENT_EXECUTION_RECORD_FILENAME = "local-deployment-execution.json";
const MAXIMUM_COMMAND_ATTEMPTS_PER_RECOVERY_EVIDENCE = 2;
const READ_ONLY_RECOVERY_CHECK_INTERVAL_MS = 30_000;
const EXECUTION_RESTRICTION_FILENAME = "local-deployment-execution-restriction.json";

export interface LocalDeploymentCommandResult {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	processWasStarted?: boolean;
}

export type LocalDeploymentCommandRunner = (
	command: string[],
	context: {
		cwd: string;
		commandOutputDirectory: string;
		executionId: string;
		stage: LocalDeploymentStage;
		attemptNumber: number;
		assertCommandMayStart: () => void;
	},
) => Promise<LocalDeploymentCommandResult>;

function sha256(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function recordPath(directory: string): string {
	return join(resolve(directory), LOCAL_DEPLOYMENT_EXECUTION_RECORD_FILENAME);
}

function isMissingFile(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

async function readJsonIfPresent(path: string): Promise<unknown | null> {
	try {
		return JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		if (isMissingFile(error)) return null;
		throw error;
	}
}

export async function readLocalDeploymentExecutionRestriction(
	directory: string,
): Promise<LocalDeploymentExecutionRestriction | null> {
	const restriction = await readJsonIfPresent(join(resolve(directory), EXECUTION_RESTRICTION_FILENAME));
	return restriction === null ? null : localDeploymentExecutionRestrictionSchema.parse(restriction);
}

async function withExecutionLock<T>(
	directory: string,
	operation: (assertLockHeld: () => void) => Promise<T>,
): Promise<T> {
	let compromisedError: Error | null = null;
	return await lockedFileSystem.withLock(
		{
			type: "directory",
			path: resolve(directory),
			lockfileName: ".local-deployment-execution.lock",
			onCompromised: (error) => {
				compromisedError = error;
			},
		},
		async () =>
			await operation(() => {
				if (compromisedError) throw compromisedError;
			}),
	);
}

async function persistRecord(
	directory: string,
	record: LocalDeploymentExecutionRecord,
	assertLockHeld: () => void,
): Promise<void> {
	assertLockHeld();
	await lockedFileSystem.writeJsonFileAtomic(
		recordPath(directory),
		localDeploymentExecutionRecordSchema.parse(record),
		{
			lock: null,
			durable: true,
			fileMode: 0o600,
		},
	);
}

export async function readLocalDeploymentExecution(directory: string): Promise<LocalDeploymentExecutionRecord> {
	return localDeploymentExecutionRecordSchema.parse(JSON.parse(await readFile(recordPath(directory), "utf8")));
}

export async function initializeLocalDeploymentExecution(
	directory: string,
	input: LocalDeploymentExecutionManifest,
): Promise<LocalDeploymentExecutionRecord> {
	const manifest = localDeploymentExecutionManifestSchema.parse(input);
	return await withExecutionLock(directory, async (assertLockHeld) => {
		const existing = await readJsonIfPresent(recordPath(directory));
		if (existing !== null) {
			const record = localDeploymentExecutionRecordSchema.parse(existing);
			if (JSON.stringify(record.manifest) !== JSON.stringify(manifest))
				throw new Error("该执行目录已绑定不同候选、授权或命令，不能改写原件");
			return record;
		}
		const record: LocalDeploymentExecutionRecord = {
			schemaVersion: 1,
			manifest,
			createdAtEpochMs: Date.now(),
			observations: [],
			finishedOutcome: null,
			retrospective: { status: "not_requested", analysisFingerprint: null, independentFindingsFilePath: null },
		};
		await persistRecord(directory, record, assertLockHeld);
		return record;
	});
}

function analysisFingerprint(
	record: LocalDeploymentExecutionRecord,
	restriction: LocalDeploymentExecutionRestriction | null = null,
): string {
	// 只把真实执行与已证实效果作为分析版本；没有新证据的核验轮询不重新触发语义分析。
	const canonicalRecord = localDeploymentExecutionRecordSchema.parse(record);
	return sha256(
		JSON.stringify({
			manifest: canonicalRecord.manifest,
			...(restriction ? { restriction } : {}),
			outcome: canonicalRecord.finishedOutcome,
			observations: canonicalRecord.observations.filter((item) => item.kind !== "effect_verification_failed"),
			currentEffectEligibility: [...LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES].map((stage) => [
				stage,
				canonicalRecord.observations
					.filter(
						(item) =>
							item.stage === stage &&
							(item.kind === "effect_verified" || item.kind === "effect_verification_failed"),
					)
					.at(-1)?.kind ?? "not_observed",
			]),
		}),
	);
}

export interface LocalDeploymentExecutionAnalysis {
	executionDirectory: string;
	executionId: string;
	executionIdentityEvidenceKind:
		| "bound_redeployment_request"
		| "bound_execution_manifest"
		| "deployment_registration_receipt"
		| "unknown";
	candidateSourceCommit: string;
	candidateDistributionSha256: string;
	deploymentOutcome:
		| "succeeded"
		| "prepared"
		| "candidate_preparing"
		| "machine_evidence_pending"
		| "quality_validation_failed"
		| "failed"
		| "rolled_back"
		| "abandoned"
		| "permission_revoked"
		| "human_decision_required";
	ancillaryFailures: LocalDeploymentStage[];
	analysisFingerprint: string;
	retrospective: LocalDeploymentExecutionRecord["retrospective"];
	recovery: {
		unfinishedStage: LocalDeploymentRecoveryBudgetStage | null;
		nextCheckAtEpochMs: number | null;
		condition: string | null;
	};
	operationalProgress?: {
		targetStageBudget: {
			stage: string;
			attemptsUsed: number;
			recoveryEvidenceConsumed: number;
			blockingFailure: unknown;
			latestAttemptExecutionId?: string | null;
			latestAttemptExecutionDirectory?: string | null;
			latestAttemptReservedAtEpochMs?: number | null;
		} | null;
		executionOwnedBlockingFailure?: unknown;
		activeAction?: { kind: string; stage: string | null; resource: string | null; observedAtEpochMs: number } | null;
		blockingResources?: Array<{ resource: string; reason: string; source: string }>;
		lastObservationAtEpochMs?: number | null;
		supervisorNextEvidenceObservationAtEpochMs?: number | null;
		continuedIndependentWork?: { completedBackupCount: number; reusedBackupCount: number } | null;
		acceptedEffects?: Partial<Record<LocalDeploymentStage, { observedAtEpochMs: number; evidenceReference: string }>>;
		currentRuntime?: {
			state: "verified_online" | "unknown";
			sampledAtEpochMs: number;
			processId: number | null;
			processStartTimeText: string | null;
			loadedEntrypointSha256: string | null;
			ptySessionOwnershipCounts: { independentHost: number; runtimeProcess: number; unknown: number } | null;
		};
		verifiedCheckpointFilePaths: string[];
		failedAttemptCleanup: unknown;
		backgroundValidation?: Awaited<ReturnType<typeof readLocalRedeploymentBackgroundValidationStatus>>;
		fullValidation?: Awaited<ReturnType<typeof readLocalRedeploymentFullValidationObservation>>;
		sessionContinuityPreflight?: {
			requestSha256: string;
			status: string;
			blockingReasons: string[];
			blockingSessions: unknown[];
			checkedAtEpochMs: number;
			nextCheckAtEpochMs: number | null;
			recoveryCondition: string | null;
		} | null;
		sourceValidation?: {
			evidenceReferenceCount: number;
			status: string;
			reusedSourceValidationCheckCount: number | null;
			executedMissingSourceValidationCheckCount: number | null;
			reusedPreviousExecutionCheckCount: number | null;
			blockingReason: string | null;
			reportPath: string | null;
		};
		runtimeStateBackupProgress?: {
			requestExecutionId?: string;
			observedAtEpochMs?: number;
			activeEntryName?: string | null;
			pendingEntries?: Array<{ entryName: string; resource?: string; reason: string }>;
			backupMeasurements?: { reusedCheckpointCount?: number };
		} | null;
	};
	metrics: {
		commandAttempts: number | null;
		failedCommandAttempts: number | null;
		recoveredEffects: number | null;
		commandElapsedByStageMs: Partial<Record<LocalDeploymentStage, number>>;
		verifiedStageEffects: number | null;
		httpDowntimeMs: null;
		nativeModelUsage: null;
		unknownMetricReasons: Record<string, string>;
	};
	deepAnalysisReasons: string[];
	observedStageFailures: Array<{ stage: LocalDeploymentStage; evidenceReference: string; detail: string }>;
}

export function summarizeLocalDeploymentExecution(
	record: LocalDeploymentExecutionRecord,
	restriction: LocalDeploymentExecutionRestriction | null = null,
): LocalDeploymentExecutionAnalysis {
	const criticalStages = LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER.slice(0, 6);
	const deploymentSucceeded = criticalStages.every((stage) => stageSucceeded(record, stage));
	const hasAcceptedRuntimeValidation =
		record.manifest.schemaVersion === 2 && stageSucceeded(record, "runtime_validation");
	const unfinishedStage =
		criticalStages.find((stage) => {
			if (!stageSucceeded(record, stage)) return true;
			if (hasAcceptedRuntimeValidation && stage !== "deployment_record") return false;
			const latestVerified = record.observations
				.filter((item) => item.stage === stage && item.kind === "effect_verified")
				.at(-1);
			const latestRejected = record.observations
				.filter((item) => item.stage === stage && item.kind === "effect_verification_failed")
				.at(-1);
			return !!latestRejected && (!latestVerified || latestRejected.sequence > latestVerified.sequence);
		}) ?? null;
	const ancillaryFailures = record.manifest.stages
		.filter(
			(stage) =>
				!criticalStages.includes(stage.stage) &&
				!stageSucceeded(record, stage.stage) &&
				record.observations.some(
					(item) =>
						item.stage === stage.stage && (item.kind === "command_failed" || item.kind === "command_not_started"),
				),
		)
		.map((stage) => stage.stage);
	const latestUnfinishedCommandResult = record.observations
		.filter((item) => item.stage === unfinishedStage && ["command_failed", "command_succeeded"].includes(item.kind))
		.at(-1);
	const hasQualityValidationFailure =
		latestUnfinishedCommandResult?.kind === "command_failed" &&
		latestUnfinishedCommandResult.commandFailureKind === "quality_validation_failed";
	const hasHumanDecision =
		latestUnfinishedCommandResult?.kind === "command_failed" &&
		latestUnfinishedCommandResult.commandFailureKind === "human_decision_required";
	const deploymentOutcome =
		record.finishedOutcome ??
		(deploymentSucceeded
			? "succeeded"
			: (restriction?.kind ??
				(hasQualityValidationFailure
					? "quality_validation_failed"
					: hasHumanDecision
						? "human_decision_required"
						: "machine_evidence_pending")));
	const started = record.observations.filter((item) => item.kind === "command_execution_intent_persisted");
	const failures = record.observations.filter(
		(item) => item.kind === "command_failed" || item.kind === "command_not_started",
	);
	const commandElapsedByStageMs: Partial<Record<LocalDeploymentStage, number>> = {};
	for (const beginning of started) {
		const ending = record.observations.find(
			(item) =>
				item.stage === beginning.stage &&
				item.attemptNumber === beginning.attemptNumber &&
				(item.kind === "command_succeeded" ||
					item.kind === "command_failed" ||
					item.kind === "command_not_started"),
		);
		if (ending)
			commandElapsedByStageMs[beginning.stage] =
				(commandElapsedByStageMs[beginning.stage] ?? 0) +
				Math.max(0, ending.observedAtEpochMs - beginning.observedAtEpochMs);
	}
	return {
		executionDirectory: "",
		executionId: record.manifest.executionId,
		executionIdentityEvidenceKind: "bound_execution_manifest",
		candidateSourceCommit: record.manifest.candidateSourceCommit,
		candidateDistributionSha256: record.manifest.candidateDistributionSha256,
		deploymentOutcome,
		ancillaryFailures,
		analysisFingerprint: analysisFingerprint(record, restriction),
		retrospective: record.retrospective,
		recovery: {
			unfinishedStage,
			nextCheckAtEpochMs:
				deploymentOutcome === "machine_evidence_pending" ? Date.now() + READ_ONLY_RECOVERY_CHECK_INTERVAL_MS : null,
			condition: restriction
				? restriction.kind === "permission_revoked"
					? `${restriction.reason}（${restriction.sourceReference}）；不自动恢复权限`
					: `${restriction.reason}（${restriction.sourceReference}）`
				: hasQualityValidationFailure
					? unfinishedStage === "candidate_preparation"
						? "源码验证真实失败；读取绑定报告和原件，由 Agent 修复或处置，不按机器缺证自动重试"
						: "后续阶段质量失败已交回；在 deployment-repair 分支修复并提交后，用失败原目录准备新候选。阶段检查会重跑，不按机器缺证自动重试"
					: hasHumanDecision
						? unfinishedStage === "build_publication"
							? `${deploymentIdentityAction}若仅发布前驱已变化，${publicationPredecessorAction}`
							: deploymentIdentityAction
						: unfinishedStage
							? "先核验原动作效果；非重复动作不重发；普通动作只在补证文件或阶段只读语义证据变化后取得新重试预算"
							: null,
		},
		metrics: {
			commandAttempts: started.length,
			failedCommandAttempts: failures.length,
			verifiedStageEffects: new Set(
				record.observations.filter((item) => item.kind === "effect_verified").map((item) => item.stage),
			).size,
			recoveredEffects: new Set(
				record.observations
					.filter(
						(item) =>
							item.kind === "effect_verified" &&
							!record.observations.some(
								(outcome) =>
									outcome.stage === item.stage &&
									outcome.attemptNumber === item.attemptNumber &&
									outcome.kind === "command_succeeded",
							),
					)
					.map((item) => `${item.stage}:${item.attemptNumber}`),
			).size,
			commandElapsedByStageMs,
			httpDowntimeMs: null,
			nativeModelUsage: null,
			unknownMetricReasons: {
				httpDowntimeMs: "未记录连续 HTTP 可用性采样",
				nativeModelUsage: "未记录绑定本次执行的原生模型 usage",
			},
		},
		deepAnalysisReasons: [
			...new Set([
				...failures
					.filter((item) => LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(item.stage))
					.map((item) => `不可重复阶段结果异常：${item.stage}`),
				...LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER.filter(
					(stage) => started.filter((item) => item.stage === stage).length > 1,
				).map((stage) => `同阶段重复执行：${stage}`),
			]),
		],
		observedStageFailures: failures.map((item) => ({
			stage: item.stage,
			evidenceReference: item.commandOutputDirectory,
			detail: item.detail,
		})),
	};
}

async function readLocalDeploymentOperationalProgress(
	directory: string,
	binding: LocalDeploymentTargetStageBinding,
	stage: LocalDeploymentRecoveryBudgetStage | null,
	frozen?: FrozenLocalRedeploymentRequest,
	record?: LocalDeploymentExecutionRecord,
): Promise<NonNullable<LocalDeploymentExecutionAnalysis["operationalProgress"]>> {
	const standardProgress = frozen ? await readFrozenLocalRedeploymentOperationalProgress(directory, frozen) : {};
	try {
		const budget = stage ? await readLocalDeploymentTargetStageRecoveryBudget(binding, stage) : null;
		const latestAttempt = budget?.attempts.at(-1);
		const originalFailure = budget?.blockingFailure;
		const currentExecutionBlockingFailure =
			latestAttempt?.executionId === binding.executionId &&
			latestAttempt.executionDirectory === directory &&
			originalFailure &&
			(originalFailure.originalErrorReference === directory ||
				originalFailure.originalErrorReference.startsWith(`${directory}${sep}`))
				? originalFailure
				: null;
		const executionOwnedBlockingFailure =
			currentExecutionBlockingFailure ??
			(stage ? await readExecutionOwnedStageFailure(directory, stage, record) : null);
		const verifiedCheckpointFilePaths: string[] = [];
		for (const root of ["verification-checkpoints", "runtime-backup-checkpoints"]) {
			for (const name of await readdir(join(directory, root)).catch((error: unknown) => {
				if (isMissingFile(error)) return [];
				throw error;
			}))
				if (name.endsWith(".json")) verifiedCheckpointFilePaths.push(join(directory, root, name));
		}
		return {
			...standardProgress,
			targetStageBudget: budget
				? {
						stage: budget.stage,
						attemptsUsed: budget.attempts.length,
						recoveryEvidenceConsumed: budget.consumedRecoveryEvidence.length,
						blockingFailure: budget.blockingFailure,
						latestAttemptExecutionId: latestAttempt?.executionId ?? null,
						latestAttemptExecutionDirectory: latestAttempt?.executionDirectory ?? null,
						latestAttemptReservedAtEpochMs: latestAttempt?.reservedAtEpochMs ?? null,
					}
				: null,
			executionOwnedBlockingFailure,
			blockingResources: [
				...(executionOwnedBlockingFailure && executionOwnedBlockingFailure.originalErrorReference !== directory
					? [
							{
								resource: executionOwnedBlockingFailure.logicalResource,
								reason: executionOwnedBlockingFailure.recoveryCondition,
								source: "execution_failure_original",
							},
						]
					: []),
				...(
					(standardProgress as Partial<NonNullable<LocalDeploymentExecutionAnalysis["operationalProgress"]>>)
						.runtimeStateBackupProgress?.pendingEntries ?? []
				).map((item) => ({
					resource: item.resource ?? item.entryName,
					reason: item.reason,
					source: "backup_checkpoint_progress",
				})),
			],
			continuedIndependentWork: {
				completedBackupCount: verifiedCheckpointFilePaths.filter(
					(path) => dirname(path) === join(directory, "runtime-backup-checkpoints"),
				).length,
				reusedBackupCount:
					(standardProgress as Partial<NonNullable<LocalDeploymentExecutionAnalysis["operationalProgress"]>>)
						.runtimeStateBackupProgress?.backupMeasurements?.reusedCheckpointCount ?? 0,
			},
			verifiedCheckpointFilePaths,
			failedAttemptCleanup: await readJsonIfPresent(join(directory, "failed-attempt-artifact-cleanup.json")),
		};
	} catch (error) {
		return {
			...standardProgress,
			targetStageBudget: null,
			verifiedCheckpointFilePaths: [],
			failedAttemptCleanup: { status: "unknown", reason: String(error) },
		};
	}
}

async function readExecutionOwnedStageFailure(
	directory: string,
	stage: LocalDeploymentRecoveryBudgetStage,
	record?: LocalDeploymentExecutionRecord,
) {
	const originalRoot = join(directory, "stage-failure-originals", stage);
	if (record) {
		const observation = record.observations
			.filter(
				(item) =>
					item.stage === stage && ["command_failed", "command_succeeded", "effect_verified"].includes(item.kind),
			)
			.at(-1);
		if (observation?.kind !== "command_failed") return null;
		const commandDirectory = join(
			directory,
			"stage-command-originals",
			stage,
			`attempt-${observation.attemptNumber}`,
		);
		if (observation.commandOutputDirectory !== commandDirectory) return null;
		try {
			const original = localDeploymentCommandOriginalSchema.parse(
				await readJsonIfPresent(join(commandDirectory, "command-result.json")),
			);
			const identity = original.attemptIdentity;
			const command = record.manifest.stages.find((entry) => entry.stage === stage)?.command;
			const stdoutPath = join(commandDirectory, "stdout.txt");
			if (
				!original.processWasStarted ||
				original.exitCode !== observation.exitCode ||
				original.cwd !== record.manifest.sourceCheckoutPath ||
				JSON.stringify(original.command) !== JSON.stringify(command) ||
				(identity &&
					(identity.executionId !== record.manifest.executionId ||
						identity.stage !== stage ||
						identity.attemptNumber !== observation.attemptNumber ||
						identity.commandOutputDirectory !== commandDirectory)) ||
				(await realpath(stdoutPath)) !== stdoutPath
			)
				return null;
			const report = (await readJsonIfPresent(stdoutPath)) as { blockingFailure?: unknown } | null;
			const failure = localDeploymentBlockingFailureSchema.parse(report?.blockingFailure);
			const originalPath = failure.originalErrorReference;
			if (dirname(originalPath) === originalRoot && (await realpath(originalPath)) === originalPath) return failure;
		} catch {
			return null;
		}
		return null;
	}
	if (stage !== "candidate_bootstrap") return null;
	const entries = await readdir(originalRoot).catch(() => []);
	const originals = await Promise.all(
		entries
			.filter((name) => name.endsWith(".json"))
			.map(async (name) => {
				const path = join(originalRoot, name);
				try {
					const metadata = await lstat(path);
					if (!metadata.isFile() || (await realpath(path)) !== path) return null;
					const original = (await readJsonIfPresent(path)) as Record<string, unknown> | null;
					if (original?.stage !== stage) return null;
					const failure = localDeploymentBlockingFailureSchema.parse({
						classification: original.classification,
						logicalResource: original.logicalResource,
						recoveryCondition: original.recoveryCondition,
						originalErrorReference: path,
						...(typeof original.sourcePath === "string"
							? {
									sourcePath: original.sourcePath,
									sourceObservationAfterFailure: original.sourceObservation,
								}
							: {}),
					});
					return { failure, recordedAt: metadata.mtimeMs };
				} catch {
					return null;
				}
			}),
	);
	return (
		originals.filter((original) => original !== null).sort((a, b) => b.recordedAt - a.recordedAt)[0]?.failure ?? null
	);
}

async function readBoundRedeploymentSupervisorProgress(directory: string, frozen: FrozenLocalRedeploymentRequest) {
	const { request } = frozen;
	const reference = (await readJsonIfPresent(
		join(directory, "independent-redeployment-supervisor-reference.json"),
	)) as {
		workspaceId?: string;
		executionId?: string;
		launchNonce?: string;
	} | null;
	const registered =
		getRuntimeHomePath() === request.runtimeIdentity.runtimeHomeDirectoryPath
			? (await readTaskCommandExecutions(request.workspaceId)).find(
					(item) =>
						item.taskId === request.taskId &&
						item.idempotencyKey === `local-redeployment:${request.executionId}` &&
						item.specification.resultFile === join(directory, "owned-command-business-result.json"),
				)
			: null;
	const owner = registered ?? reference;
	if (
		owner?.workspaceId !== request.workspaceId ||
		!owner.executionId ||
		!owner.launchNonce ||
		!/^[a-f0-9-]{36}$/u.test(owner.executionId) ||
		!/^[a-f0-9-]{36}$/u.test(owner.launchNonce)
	)
		return null;
	const supervisorDirectory = join(
		request.runtimeIdentity.runtimeHomeDirectoryPath,
		"workspaces",
		request.workspaceId,
		"task-command-executions",
		owner.executionId,
	);
	const [materials, progress] = await Promise.all([
		readJsonIfPresent(join(supervisorDirectory, `launch-materials-${owner.launchNonce}.json`)) as Promise<{
			semanticRecovery?: { resultFile?: string; materialSha256?: string };
		} | null>,
		readJsonIfPresent(join(supervisorDirectory, `supervisor-progress-${owner.launchNonce}.json`)) as Promise<{
			launchNonce?: string;
			status?: string;
			updatedAtEpochMs?: number;
			nextSemanticEvidenceObservationAtEpochMs?: number;
		} | null>,
	]);
	if (
		progress?.launchNonce !== owner.launchNonce ||
		materials?.semanticRecovery?.resultFile !== join(directory, "owned-command-business-result.json") ||
		materials.semanticRecovery.materialSha256 !== sha256(JSON.stringify(frozen))
	)
		return null;
	const live = await inspectOwnedCommandSupervisor(
		{ workspaceId: owner.workspaceId, executionId: owner.executionId, launchNonce: owner.launchNonce },
		{ artifactDirectory: supervisorDirectory },
	);
	return { ...progress, live: live === "running" };
}

async function observeLocalDeploymentAnalysisRuntime(binding: LocalDeploymentExecutionManifest["runtimeIdentity"]) {
	const sampledAtEpochMs = Date.now();
	try {
		const host = binding.runtimeHost === "::1" ? "[::1]" : binding.runtimeHost;
		const fetch = await getRuntimeFetch();
		const response = await fetch(
			`http://${host}:${binding.runtimePort}/api/trpc/runtime.getAgentSessionPtyHostDiagnostics`,
			{ signal: AbortSignal.timeout(2_000) },
		);
		const receipt = (
			(await response.json()) as {
				result?: {
					data?: {
						runtimeIdentity?: { runtimeHomeDirectoryPath?: string; runtimePort?: number };
						runtimeProcessId?: number;
						runtimeProcessStartTimeText?: string;
						runtimeLoadedEntrypointSha256?: string;
						runtimePtySessions?: unknown;
					};
				};
			}
		).result?.data;
		if (
			!response.ok ||
			receipt?.runtimeIdentity?.runtimeHomeDirectoryPath !== binding.runtimeHomeDirectoryPath ||
			receipt.runtimeIdentity.runtimePort !== binding.runtimePort ||
			typeof receipt.runtimeProcessId !== "number" ||
			!Number.isSafeInteger(receipt.runtimeProcessId) ||
			typeof receipt.runtimeProcessStartTimeText !== "string"
		)
			throw new Error("监听身份未核验");
		const processIdentity = await readProcessIdentity(receipt.runtimeProcessId);
		const startText = receipt.runtimeProcessStartTimeText.trim().replace(/\s+/gu, " ");
		if (!processIdentity?.startAndCommand.trim().replace(/\s+/gu, " ").startsWith(`${startText} `))
			throw new Error("监听进程代际未核验");
		const sessions = runtimePtySessionProcessOwnershipSchema.array().safeParse(receipt.runtimePtySessions);
		const ptySessionOwnershipCounts = sessions.success
			? {
					independentHost: sessions.data.filter(({ ownership }) => ownership === "independent_host").length,
					runtimeProcess: sessions.data.filter(({ ownership }) => ownership === "runtime_process").length,
					unknown: sessions.data.filter(({ ownership }) => ownership === "ownership_unknown").length,
				}
			: null;
		return {
			state: "verified_online" as const,
			sampledAtEpochMs,
			processId: receipt.runtimeProcessId,
			processStartTimeText: startText,
			ptySessionOwnershipCounts,
			loadedEntrypointSha256: /^[a-f0-9]{64}$/u.test(receipt.runtimeLoadedEntrypointSha256 ?? "")
				? (receipt.runtimeLoadedEntrypointSha256 ?? null)
				: null,
		};
	} catch {
		return {
			state: "unknown" as const,
			sampledAtEpochMs,
			processId: null,
			processStartTimeText: null,
			loadedEntrypointSha256: null,
			ptySessionOwnershipCounts: null,
		};
	}
}

async function readFrozenLocalRedeploymentOperationalProgress(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
) {
	const reportPath = join(directory, "source-validation", "source-validation-evidence-reuse-report.json");
	const [continuity, report, backupProgress, supervisorProgress, backgroundValidation, fullValidation] =
		await Promise.allSettled([
			readJsonIfPresent(join(directory, LOCAL_REDEPLOYMENT_SESSION_CONTINUITY_PREFLIGHT_FILENAME)),
			readJsonIfPresent(reportPath),
			readJsonIfPresent(join(directory, "runtime-state-backup-progress.json")) as Promise<
				NonNullable<LocalDeploymentExecutionAnalysis["operationalProgress"]>["runtimeStateBackupProgress"]
			>,
			readBoundRedeploymentSupervisorProgress(directory, frozen),
			readLocalRedeploymentBackgroundValidationStatus(directory),
			readLocalRedeploymentFullValidationObservation(directory, frozen),
		]);
	const sessionContinuityPreflight =
		continuity.status === "fulfilled"
			? (continuity.value as NonNullable<
					LocalDeploymentExecutionAnalysis["operationalProgress"]
				>["sessionContinuityPreflight"])
			: null;
	const sourceReport =
		report.status === "fulfilled"
			? (report.value as {
					candidateSourceCommit?: string;
					status?: string;
					reason?: string;
					sourceValidationCheckResults?: Array<{ decision: string }>;
				} | null)
			: null;
	const boundReport =
		sourceReport?.candidateSourceCommit === frozen.request.candidateSourceCommit ? sourceReport : null;
	const checkResults = Array.isArray(boundReport?.sourceValidationCheckResults)
		? boundReport.sourceValidationCheckResults
		: null;
	const backup = backupProgress.status === "fulfilled" ? backupProgress.value : null;
	const boundBackup =
		backup?.requestExecutionId && backup.requestExecutionId !== frozen.request.executionId ? null : backup;
	const supervisor = supervisorProgress.status === "fulfilled" ? supervisorProgress.value : null;
	const observedAt = supervisor?.updatedAtEpochMs;
	return {
		lastObservationAtEpochMs:
			Math.max(
				observedAt ?? 0,
				boundBackup?.observedAtEpochMs ?? 0,
				sessionContinuityPreflight?.requestSha256 === frozen.requestSha256
					? sessionContinuityPreflight.checkedAtEpochMs
					: 0,
			) || null,
		activeAction:
			supervisor?.live &&
			observedAt &&
			["running", "dispatch_committed", "machine_evidence_pending"].includes(supervisor?.status ?? "")
				? {
						kind:
							supervisor?.status === "machine_evidence_pending"
								? "supervisor_observing"
								: boundBackup?.activeEntryName
									? "runtime_state_backup"
									: "supervisor_executing",
						stage: boundBackup?.activeEntryName ? "state_preservation" : null,
						resource: boundBackup?.activeEntryName ?? null,
						observedAtEpochMs: observedAt,
					}
				: null,
		supervisorNextEvidenceObservationAtEpochMs:
			supervisor?.live &&
			supervisor.status === "machine_evidence_pending" &&
			(supervisor.nextSemanticEvidenceObservationAtEpochMs ?? 0) >= Date.now()
				? (supervisor.nextSemanticEvidenceObservationAtEpochMs ?? null)
				: null,
		sessionContinuityPreflight:
			sessionContinuityPreflight?.requestSha256 === frozen.requestSha256 ? sessionContinuityPreflight : null,
		sourceValidation: {
			evidenceReferenceCount:
				(frozen.request.sourceValidationEvidenceFilePaths?.length ?? 0) +
				Number(!!frozen.request.previousDeploymentExecution),
			status: boundReport?.status ?? (report.status === "rejected" ? "unavailable" : "pending"),
			reusedSourceValidationCheckCount:
				checkResults?.filter((check) => check.decision === "reused_source_evidence").length ?? null,
			executedMissingSourceValidationCheckCount:
				checkResults?.filter((check) => check.decision === "executed_missing_check").length ?? null,
			reusedPreviousExecutionCheckCount:
				checkResults?.filter((check) => check.decision === "reused_previous_execution").length ?? null,
			blockingReason: boundReport?.reason ?? null,
			reportPath: boundReport ? reportPath : null,
		},
		runtimeStateBackupProgress: boundBackup,
		backgroundValidation: backgroundValidation.status === "fulfilled" ? backgroundValidation.value : null,
		fullValidation: fullValidation.status === "fulfilled" ? fullValidation.value : null,
	};
}

async function readPreparedLocalRedeploymentAnalysis(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
): Promise<LocalDeploymentExecutionAnalysis> {
	const [operationalProgress, businessResult, revocation, bootstrap] = await Promise.all([
		readLocalDeploymentOperationalProgress(directory, frozen.request, "candidate_bootstrap", frozen),
		readJsonIfPresent(join(directory, "owned-command-business-result.json")) as Promise<{
			disposition?: string;
			error?: string;
		} | null>,
		readJsonIfPresent(join(directory, "redeployment-revocation.json")),
		readJsonIfPresent(join(directory, "runtime-starting-state-evidence.json")),
	]);
	operationalProgress.currentRuntime = await observeLocalDeploymentAnalysisRuntime(frozen.request.runtimeIdentity);
	const deploymentOutcome =
		revocation || businessResult?.disposition === "cancelled"
			? "permission_revoked"
			: businessResult?.disposition === "agent_review_ready"
				? "quality_validation_failed"
				: businessResult?.disposition === "agent_judgment_required"
					? "human_decision_required"
					: businessResult?.disposition === "machine_evidence_pending"
						? "machine_evidence_pending"
						: bootstrap
							? "candidate_preparing"
							: "prepared";
	const preflight = operationalProgress.sessionContinuityPreflight;
	const blockingFailure = localDeploymentBlockingFailureSchema.safeParse(
		operationalProgress.executionOwnedBlockingFailure,
	);
	return {
		executionDirectory: directory,
		executionId: frozen.request.executionId,
		executionIdentityEvidenceKind: "bound_redeployment_request",
		candidateSourceCommit: frozen.request.candidateSourceCommit,
		candidateDistributionSha256: "unknown",
		deploymentOutcome,
		ancillaryFailures: [],
		analysisFingerprint: frozen.requestSha256,
		retrospective: { status: "not_requested", analysisFingerprint: null, independentFindingsFilePath: null },
		recovery: {
			unfinishedStage: "candidate_bootstrap",
			nextCheckAtEpochMs:
				deploymentOutcome === "permission_revoked"
					? null
					: (operationalProgress.supervisorNextEvidenceObservationAtEpochMs ?? null),
			condition:
				deploymentOutcome === "permission_revoked"
					? "本次执行已有持久撤销"
					: deploymentOutcome === "human_decision_required"
						? (trainRefusalAction(businessResult?.error) ?? deploymentIdentityAction)
						: (preflight?.recoveryCondition ??
							(blockingFailure.success ? blockingFailure.data.recoveryCondition : null) ??
							businessResult?.error ??
							(deploymentOutcome === "prepared" ? "冻结请求已就绪，等待标准入口启动" : null)),
		},
		operationalProgress,
		metrics: {
			commandAttempts: null,
			failedCommandAttempts: null,
			verifiedStageEffects: null,
			recoveredEffects: null,
			commandElapsedByStageMs: {},
			httpDowntimeMs: null,
			nativeModelUsage: null,
			unknownMetricReasons: { commandAttempts: "构建前执行尚未生成部署阶段清单" },
		},
		deepAnalysisReasons: [],
		observedStageFailures: [],
	};
}

async function materializeRetrospectiveRequest(
	directory: string,
	record: LocalDeploymentExecutionRecord,
): Promise<boolean> {
	const restriction = await readLocalDeploymentExecutionRestriction(directory);
	const fingerprint = analysisFingerprint(record, restriction);
	if (
		record.retrospective.analysisFingerprint === fingerprint &&
		record.retrospective.status !== "request_material_pending"
	)
		return false;
	const requestDirectory = join(resolve(directory), "retrospective-analysis-requests");
	const requestPath = join(requestDirectory, `${fingerprint}.json`);
	try {
		await mkdir(requestDirectory, { recursive: true });
		const existing = await readJsonIfPresent(requestPath);
		if (
			existing !== null &&
			(typeof existing !== "object" ||
				!("executionId" in existing) ||
				existing.executionId !== record.manifest.executionId ||
				!("analysisFingerprint" in existing) ||
				existing.analysisFingerprint !== fingerprint)
		)
			throw new Error("已有复盘请求与本次执行或分析版本不符，保留原件等待补证");
		if (existing === null)
			await lockedFileSystem.writeJsonFileAtomic(
				requestPath,
				{
					schemaVersion: 1,
					executionId: record.manifest.executionId,
					analysisFingerprint: fingerprint,
					restriction,
					analysis: {
						...summarizeLocalDeploymentExecution(record, restriction),
						executionDirectory: resolve(directory),
					},
					instructions:
						"每次轻量复盘成功经验、重复工作、成本与风险；单次严重事件或跨次复发即深入分析。先固化独立发现，再查询 Issues；看目录后产生的补证另记来源。发现性质、修复仓库、证据状态与采用状态分别记录。不得把重复投递算独立支持，也不据支持次数自动采纳。",
				},
				{ lock: null, durable: true, fileMode: 0o600 },
			);
		record.retrospective = { status: "pending", analysisFingerprint: fingerprint, independentFindingsFilePath: null };
	} catch (error) {
		record.retrospective = {
			status: "request_material_pending",
			analysisFingerprint: fingerprint,
			independentFindingsFilePath: null,
			requestPreparationError: String(error),
		};
	}
	return true;
}

async function requestRetrospective(
	directory: string,
	record: LocalDeploymentExecutionRecord,
	assertLockHeld: () => void,
): Promise<void> {
	if (await materializeRetrospectiveRequest(directory, record)) await persistRecord(directory, record, assertLockHeld);
}

async function recoveryEvidenceSha256(
	stage: LocalDeploymentStageCommand,
	readOnlyRecoveryEvidenceSha256: string | null,
): Promise<string> {
	const evidence = await Promise.all(
		(stage.recoveryEvidenceObservationMode === "semantic_observation_only"
			? []
			: (stage.recoveryEvidenceFilePaths ?? [])
		).map(async (path) => {
			try {
				return [
					path,
					createHash("sha256")
						.update(await readFile(path))
						.digest("hex"),
				];
			} catch (error) {
				return [path, isMissingFile(error) ? "absent" : "unreadable"];
			}
		}),
	);
	return sha256(
		JSON.stringify(
			readOnlyRecoveryEvidenceSha256 === null ? evidence : [...evidence, readOnlyRecoveryEvidenceSha256],
		),
	);
}

function effectMatchesExecution(stdout: string, manifest: LocalDeploymentExecutionManifest): boolean {
	try {
		const result = localDeploymentEffectProofSchema.parse(JSON.parse(stdout));
		return (
			result.executionId === manifest.executionId &&
			result.candidateSourceCommit === manifest.candidateSourceCommit &&
			result.candidateDistributionSha256 === manifest.candidateDistributionSha256
		);
	} catch {
		return false;
	}
}

async function stopForPublicationIdentityMismatch(
	directory: string,
	reason = `${publicationPredecessorChanged}。${publicationPredecessorAction}`,
) {
	const path = join(resolve(directory), EXECUTION_RESTRICTION_FILENAME);
	await lockedFileSystem.withLock({ path }, async () => {
		if (await readLocalDeploymentExecutionRestriction(directory)) return;
		await lockedFileSystem.writeJsonFileAtomic(
			path,
			{
				kind: "human_decision_required",
				reason,
				sourceReference: recordPath(directory),
			},
			{ lock: null, durable: true, fileMode: 0o600 },
		);
	});
}

async function executeOneStage(
	directory: string,
	record: LocalDeploymentExecutionRecord,
	stage: LocalDeploymentStageCommand,
	deps: {
		runCommand: LocalDeploymentCommandRunner;
		readNowEpochMs: () => number;
		readRuntimeLockCompromise: () => Error | null;
		releaseRoot?: string;
		frozen?: FrozenLocalRedeploymentRequest | null;
	},
	assertLockHeld: () => void,
): Promise<boolean> {
	const previouslySucceeded = stageSucceeded(record, stage.stage);
	const hasUnfinishedCriticalStage = summarizeLocalDeploymentExecution(record).recovery.unfinishedStage !== null;
	const hasAcceptedRuntimeValidation =
		record.manifest.schemaVersion === 2 && stageSucceeded(record, "runtime_validation");
	if (
		previouslySucceeded &&
		(!LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(stage.stage) ||
			!hasUnfinishedCriticalStage ||
			(hasAcceptedRuntimeValidation && stage.stage !== "deployment_record"))
	)
		return true;
	let previousAttempts = record.observations.filter(
		(item) => item.stage === stage.stage && item.kind === "command_execution_intent_persisted",
	);
	function assertCommandMayStart(): void {
		// 最后一道同步门禁在 runner 打开输出文件之后执行，核验与 spawn 之间不再穿过异步 I/O。
		try {
			const restriction = localDeploymentExecutionRestrictionSchema.parse(
				JSON.parse(readFileSync(join(resolve(directory), EXECUTION_RESTRICTION_FILENAME), "utf8")),
			);
			throw new Error(`执行资格已撤销：${restriction.reason}（${restriction.sourceReference}）`);
		} catch (error) {
			if (!isMissingFile(error)) throw error;
		}
		assertLockHeld();
		const runtimeLockError = deps.readRuntimeLockCompromise();
		if (runtimeLockError && LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(stage.stage)) throw runtimeLockError;
	}
	if (await readLocalDeploymentExecutionRestriction(directory)) return false;
	let readOnlyRecoveryEvidenceSha256: string | null = null;
	let recoveryEvidenceReady = false;
	const publication =
		stage.stage === "build_publication" &&
		record.manifest.schemaVersion === 2 &&
		record.manifest.previousDeploymentId !== undefined &&
		stage.recoveryEvidenceObservationMode === "semantic_observation_only";
	const publicationBudget = publication
		? await readLocalDeploymentTargetStageRecoveryBudget(record.manifest, stage.stage)
		: undefined;
	let recoveringPublicationRefusal = false;
	if (stage.readOnlyRecoveryEvidenceObservationCommand) {
		readOnlyRecoveryEvidenceSha256 = "unavailable";
		const outputDirectory = join(
			resolve(directory),
			"stage-command-originals",
			stage.stage,
			`recovery-evidence-observation-${randomUUID()}`,
		);
		await mkdir(outputDirectory, { recursive: true });
		try {
			const result = await deps.runCommand(stage.readOnlyRecoveryEvidenceObservationCommand, {
				cwd: record.manifest.sourceCheckoutPath,
				commandOutputDirectory: outputDirectory,
				executionId: record.manifest.executionId,
				stage: stage.stage,
				attemptNumber: previousAttempts.length,
				assertCommandMayStart,
			});
			const observation: unknown = JSON.parse(result.stdout);
			if (
				result.exitCode === 0 &&
				observation !== null &&
				typeof observation === "object" &&
				"evidenceSha256" in observation &&
				typeof observation.evidenceSha256 === "string" &&
				/^[a-f0-9]{64}$/u.test(observation.evidenceSha256)
			) {
				readOnlyRecoveryEvidenceSha256 = observation.evidenceSha256;
				recoveringPublicationRefusal =
					publication &&
					"publicationPredecessorRecovery" in observation &&
					observation.publicationPredecessorRecovery === true;
				recoveryEvidenceReady =
					"recoveryEvidenceReady" in observation && observation.recoveryEvidenceReady === true;
			}
		} catch {
			// 不可读取保持同一未知指纹；原始输出与异常不会制造新的动作预算。
		}
	}
	const recoveryFingerprint = await recoveryEvidenceSha256(stage, readOnlyRecoveryEvidenceSha256);
	async function observe(
		kind: LocalDeploymentObservation["kind"],
		attempt: number,
		commandOutputDirectory: string,
		exitCode: number | null,
		detail: string,
		commandFailureKind?: LocalDeploymentObservation["commandFailureKind"],
	): Promise<LocalDeploymentObservation> {
		const observation: LocalDeploymentObservation = {
			sequence: record.observations.length + 1,
			stage: stage.stage,
			kind,
			observedAtEpochMs: deps.readNowEpochMs(),
			attemptNumber: attempt,
			recoveryEvidenceSha256: recoveryFingerprint,
			commandOutputDirectory,
			exitCode,
			detail,
			...(commandFailureKind ? { commandFailureKind } : {}),
		};
		record.observations.push(observation);
		await persistRecord(directory, record, assertLockHeld);
		return observation;
	}
	async function verifyPreviousEffect(afterEffectAction = false): Promise<boolean> {
		if (!stage.effectVerificationCommand) return false;
		if (await readLocalDeploymentExecutionRestriction(directory)) return false;
		const previousProbe = record.observations
			.filter(
				(item) =>
					item.stage === stage.stage &&
					(item.kind === "effect_verification_failed" || item.kind === "effect_verified"),
			)
			.at(-1);
		if (
			!afterEffectAction &&
			previousProbe?.kind === "effect_verification_failed" &&
			previousProbe.recoveryEvidenceSha256 === recoveryFingerprint &&
			deps.readNowEpochMs() < previousProbe.observedAtEpochMs + READ_ONLY_RECOVERY_CHECK_INTERVAL_MS
		)
			return false;
		const outputDirectory = join(
			resolve(directory),
			"stage-command-originals",
			stage.stage,
			`effect-verification-${randomUUID()}`,
		);
		await mkdir(outputDirectory, { recursive: true });
		if (await readLocalDeploymentExecutionRestriction(directory)) return false;
		assertLockHeld();
		try {
			const result = await deps.runCommand(stage.effectVerificationCommand, {
				cwd: record.manifest.sourceCheckoutPath,
				commandOutputDirectory: outputDirectory,
				executionId: record.manifest.executionId,
				stage: stage.stage,
				attemptNumber: previousAttempts.length,
				assertCommandMayStart,
			});
			if (result.exitCode === 0 && effectMatchesExecution(result.stdout, record.manifest)) {
				if (!previouslySucceeded || previousProbe?.kind === "effect_verification_failed") {
					await observe(
						"effect_verified",
						previousAttempts.length,
						outputDirectory,
						result.exitCode,
						"已核对同一执行、候选及产物摘要，历史接受与当前执行资格分开核验",
					);
				}
				if (stage.recoveryEvidenceObservationMode === "semantic_observation_only")
					await completeLocalDeploymentTargetStageAttempt(record.manifest, stage.stage);
				return true;
			}
			await observe(
				"effect_verification_failed",
				previousAttempts.length,
				outputDirectory,
				result.exitCode,
				"效果证据缺失或与绑定不一致，保留未知",
			);
		} catch (error) {
			await observe("effect_verification_failed", previousAttempts.length, outputDirectory, null, String(error));
		}
		return false;
	}
	for (const attempt of previousAttempts) {
		const settled = record.observations.some(
			(item) =>
				item.stage === stage.stage &&
				item.attemptNumber === attempt.attemptNumber &&
				(item.kind === "command_not_started" ||
					item.kind === "command_succeeded" ||
					item.kind === "command_failed"),
		);
		if (settled) continue;
		if (await commandOriginalProvesProcessWasNotStarted(directory, record, stage, attempt)) {
			await observe(
				"command_not_started",
				attempt.attemptNumber,
				attempt.commandOutputDirectory,
				null,
				"持久原件确证进程未创建，恢复有界重试",
			);
		}
	}
	previousAttempts = record.observations.filter(
		(item) => item.stage === stage.stage && item.kind === "command_execution_intent_persisted",
	);
	const hasPossiblySubmittedAttempt = previousAttempts.some(
		(attempt) =>
			!record.observations.some(
				(item) =>
					item.stage === stage.stage &&
					item.attemptNumber === attempt.attemptNumber &&
					item.kind === "command_not_started",
			),
	);
	if (hasPossiblySubmittedAttempt && LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(stage.stage)) {
		if (await verifyPreviousEffect()) return true;
		if (record.manifest.schemaVersion !== 2 || !stage.idempotentEffectRecoveryCommand) return false;
	}
	if (
		record.observations.some(
			(item) =>
				item.stage === stage.stage &&
				item.commandFailureKind === "machine_evidence_pending" &&
				item.recoveryEvidenceSha256 === recoveryFingerprint,
		)
	)
		return false;
	while (
		previousAttempts.filter((item) => item.recoveryEvidenceSha256 === recoveryFingerprint).length <
		MAXIMUM_COMMAND_ATTEMPTS_PER_RECOVERY_EVIDENCE
	) {
		if (await readLocalDeploymentExecutionRestriction(directory)) return false;
		if (deps.readRuntimeLockCompromise() && LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(stage.stage)) return false;
		const attempt = previousAttempts.length + 1;
		// 先保留可能已提交动作的效果核验。新派发必须在占用共享预算前重新读取登记。
		if (publication) {
			let current: boolean;
			try {
				current = await publicationPredecessorIsCurrent(record.manifest);
			} catch (error) {
				// 登记损坏保持待证，宿主身份冲突直接交回。两者均不占预算。
				if (error instanceof LocalRedeploymentIdentityMismatch)
					await stopForPublicationIdentityMismatch(directory, `${error.message}。${deploymentIdentityAction}`);
				return false;
			}
			if (!current) {
				await stopForPublicationIdentityMismatch(directory);
				return false;
			}
			// 拦截不占目标共享恢复预算。已发生的效果在上面优先对账。
			if (deps.frozen) {
				try {
					const frozen = deps.frozen;
					const previous = deps.releaseRoot
						? async () =>
								(await readBoundVersionedRelease(directory, frozen, record.manifest)).previous.sourceCommit
						: record.manifest.previousDeployedSourceCommit;
					await assertDeploymentDecisions(frozen.request, previous);
					await assertNoDeploymentTrainConflict(frozen.request, record.manifest.previousDeployedSourceCommit);
				} catch (error) {
					// 暂时读不到派发或前驱记录时保持待证，不把读错当成持久授权失配。
					if (error instanceof LocalRedeploymentIdentityMismatch)
						await stopForPublicationIdentityMismatch(
							directory,
							trainRefusalAction(String(error)) ?? error.message,
						);
					return false;
				}
			}
		}
		if (
			stage.recoveryEvidenceObservationMode === "semantic_observation_only" &&
			!(await reserveLocalDeploymentTargetStageAttempt({
				binding: record.manifest,
				stage: stage.stage,
				executionDirectory: directory,
				attemptNumber: attempt,
				recoveryEvidenceSha256:
					readOnlyRecoveryEvidenceSha256 === "unavailable" ? null : readOnlyRecoveryEvidenceSha256,
				recoveryEvidenceReady,
				expectedBudget: publicationBudget,
				// 观察来自冻结子进程。只在相同预算快照下复读原件、现网及归属，不能只信传回的 ready。
				revalidateEvidence:
					publication &&
					(recoveringPublicationRefusal || (publicationBudget?.blockingFailure && recoveryEvidenceReady))
						? async () => {
								if (!publicationBudget) return false;
								const evidence = await observePublicationPredecessorRecovery(
									directory,
									publicationBudget,
									record.manifest,
								);
								return evidence === null
									? !recoveringPublicationRefusal
									: recoveringPublicationRefusal &&
											evidence.recoveryEvidenceReady === true &&
											evidence.evidenceSha256 === readOnlyRecoveryEvidenceSha256;
							}
						: undefined,
			}))
		)
			return false;
		const outputDirectory = join(resolve(directory), "stage-command-originals", stage.stage, `attempt-${attempt}`);
		await mkdir(outputDirectory, { recursive: true });
		// 意图先于子进程落盘；即使正好重启，下一次也会先核验效果。
		const intent = await observe(
			"command_execution_intent_persisted",
			attempt,
			outputDirectory,
			null,
			"命令即将开始；退出码与副作用接受事实分开记录",
		);
		if (await readLocalDeploymentExecutionRestriction(directory)) {
			await observe("command_not_started", attempt, outputDirectory, null, "撤销已持久化，未启动命令");
			return false;
		}
		const runtimeLockError = deps.readRuntimeLockCompromise();
		if (runtimeLockError && LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(stage.stage)) {
			await observe(
				"command_not_started",
				attempt,
				outputDirectory,
				null,
				`运行时锁已失效，未启动命令：${runtimeLockError.message}`,
			);
			return false;
		}
		assertLockHeld();
		let result: LocalDeploymentCommandResult;
		try {
			result = await deps.runCommand(
				hasPossiblySubmittedAttempt && stage.idempotentEffectRecoveryCommand
					? stage.idempotentEffectRecoveryCommand
					: stage.command,
				{
					cwd: record.manifest.sourceCheckoutPath,
					commandOutputDirectory: outputDirectory,
					executionId: record.manifest.executionId,
					stage: stage.stage,
					attemptNumber: attempt,
					assertCommandMayStart,
				},
			);
		} catch (error) {
			const provenNotStarted = await commandOriginalProvesProcessWasNotStarted(directory, record, stage, intent);
			result = {
				exitCode: null,
				stdout: "",
				stderr: String(error),
				...(provenNotStarted ? { processWasStarted: false } : {}),
			};
		}
		let reportedFailure = false;
		let qualityValidationFailed = false;
		let humanDecisionRequired = false;
		let machineEvidencePending = false;
		let blockingFailure: unknown;
		let publicationRefusal: string | undefined;
		try {
			const reported: unknown = JSON.parse(result.stdout);
			if (reported !== null && typeof reported === "object") {
				reportedFailure = "ok" in reported && reported.ok === false;
				machineEvidencePending =
					reportedFailure && "status" in reported && reported.status === "machine_evidence_pending";
				if ("blockingFailure" in reported) blockingFailure = reported.blockingFailure;
				if (
					"error" in reported &&
					typeof reported.error === "string" &&
					(reported.error.startsWith(DeploymentDecisionRefusal.prefix) ||
						currentTrainRefusal(reported.error) !== null)
				)
					publicationRefusal = reported.error;
				qualityValidationFailed =
					result.processWasStarted === true &&
					reportedFailure &&
					"status" in reported &&
					reported.status === "quality_validation_failed";
				humanDecisionRequired =
					result.processWasStarted === true &&
					reportedFailure &&
					"status" in reported &&
					reported.status === "human_decision_required";
			}
		} catch {
			/* 普通构建命令可以只输出文本。 */
		}
		const commandSucceeded = result.processWasStarted !== false && result.exitCode === 0 && !reportedFailure;
		await observe(
			result.processWasStarted === false
				? "command_not_started"
				: commandSucceeded
					? "command_succeeded"
					: "command_failed",
			attempt,
			outputDirectory,
			result.exitCode,
			result.stderr.slice(-2_000),
			qualityValidationFailed
				? "quality_validation_failed"
				: humanDecisionRequired
					? "human_decision_required"
					: machineEvidencePending
						? "machine_evidence_pending"
						: undefined,
		);
		previousAttempts = record.observations.filter(
			(item) => item.stage === stage.stage && item.kind === "command_execution_intent_persisted",
		);
		if (stage.recoveryEvidenceObservationMode === "semantic_observation_only") {
			if (commandSucceeded && !LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(stage.stage))
				await completeLocalDeploymentTargetStageAttempt(record.manifest, stage.stage);
			else {
				const classified = localDeploymentBlockingFailureSchema.safeParse(blockingFailure);
				if (
					publication &&
					humanDecisionRequired &&
					classified.success &&
					(await provesPublicationPredecessorFailure(
						directory,
						record,
						attempt,
						classified.data,
						deps.releaseRoot,
						publicationRefusal,
					).catch(() => false))
				) {
					// 预留会保留先前的阻塞。未验证发布效果时，不能顺带解除其他恢复路径的失败。
					if (!publicationBudget?.blockingFailure || recoveringPublicationRefusal)
						await completeLocalDeploymentTargetStageAttempt(record.manifest, stage.stage, {
							executionDirectory: directory,
							attemptNumber: attempt,
						});
					await stopForPublicationIdentityMismatch(
						directory,
						publicationRefusal &&
							(trainRefusalAction(publicationRefusal) ??
								publicationRefusal.slice(DeploymentDecisionRefusal.prefix.length)),
					);
					return false;
				}
				await recordLocalDeploymentTargetStageFailure({
					binding: record.manifest,
					stage: stage.stage,
					executionDirectory: directory,
					attemptNumber: attempt,
					failure: classified.success
						? classified.data
						: {
								classification: "unclassified_failure",
								logicalResource: stage.stage,
								recoveryCondition: "等待绑定命令原件及相关隔离验证，错误码本身不证明源竞争",
								originalErrorReference: outputDirectory,
							},
				});
			}
		}
		if (result.processWasStarted === false) continue;
		if (qualityValidationFailed || humanDecisionRequired) return false;
		if (LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(stage.stage)) return await verifyPreviousEffect(true);
		if (machineEvidencePending) return false;
		if (stage.recoveryEvidenceObservationMode === "semantic_observation_only" && !commandSucceeded) return false;
		if (commandSucceeded) return true;
	}
	return false;
}

export async function executeLocalDeploymentStages(
	directory: string,
	deps: { runCommand: LocalDeploymentCommandRunner; readNowEpochMs?: () => number },
): Promise<LocalDeploymentExecutionAnalysis> {
	const initialRecord = await readLocalDeploymentExecution(directory);
	const manifest = initialRecord.manifest;
	// 标准入口只在规范目录冻结发布命令；历史清单仍以当时的原始路径匹配命令原件。
	if (manifest.schemaVersion === 2 && manifest.previousDeploymentId !== undefined)
		directory = await realpath(directory);
	const frozen =
		manifest.schemaVersion === 2 &&
		(manifest.previousDeploymentId !== undefined || existsSync(join(directory, "frozen-redeployment-request.json")))
			? await readFrozenLocalRedeploymentRequest(directory)
			: null;
	const { runtimeHomeDirectoryPath, runtimePort } = manifest.runtimeIdentity;
	const dist = manifest.distributionDirectoryPath;
	const releaseRoot = frozen?.request.versionedRelease?.releaseRootDirectoryPath;
	const dependencyRootPath = frozen && !releaseRoot ? join(frozen.request.sourceCheckoutPath, "node_modules") : null;
	const dependencyRoot = dependencyRootPath
		? await realpath(dependencyRootPath).catch((error: unknown) => {
				if (isMissingFile(error)) return dependencyRootPath;
				throw error;
			})
		: null;
	const nodeBinary = await realpath(manifest.deploymentNodeBinaryPath).catch((error: unknown) => {
		if (isMissingFile(error) && !frozen) return manifest.deploymentNodeBinaryPath;
		throw error;
	});
	let runtimeLockCompromised: Error | null = null;
	return await lockedFileSystem.withLocks(
		[
			{
				type: "directory",
				path: runtimeHomeDirectoryPath,
				lockfileName: `.local-deployment-runtime-${runtimePort}.lock`,
				onCompromised: (error) => {
					runtimeLockCompromised = error;
				},
			},
			{ path: join(runtimeHomeDirectoryPath, ".local-deployment-shared-state-publication") },
			{ path: join(dirname(dist), `.${basename(dist)}.kanban-local-publication`) },
			// CLI 是可替换的软链，锁绑定原槽位和实际 Node 的规范槽位。
			{ path: join(dirname(manifest.deploymentNodeBinaryPath), ".kanban-local-cli-publication") },
			{ path: join(dirname(nodeBinary), ".kanban-local-cli-publication") },
			...(releaseRoot ? [{ path: join(releaseRoot, ".kanban-local-release-publication") }] : []),
			...(dependencyRoot
				? [
						{
							path: join(
								dirname(dependencyRoot),
								`.${basename(dependencyRoot)}.kanban-local-dependency-publication`,
							),
						},
					]
				: []),
		],
		async () =>
			await withExecutionLock(directory, async (assertExecutionLockHeld) => {
				const record = await readLocalDeploymentExecution(directory);
				const stageDeps = {
					runCommand: deps.runCommand,
					readNowEpochMs: deps.readNowEpochMs ?? Date.now,
					readRuntimeLockCompromise: () => runtimeLockCompromised,
					frozen,
					releaseRoot,
				};
				let restriction = await readLocalDeploymentExecutionRestriction(directory);
				if (!record.finishedOutcome && !restriction) {
					for (const stage of record.manifest.stages.slice(0, 6)) {
						restriction = await readLocalDeploymentExecutionRestriction(directory);
						if (
							restriction ||
							!(await executeOneStage(directory, record, stage, stageDeps, assertExecutionLockHeld))
						)
							break;
					}
					// 清理独立于剩余部署步骤；评论需要服务，部署尚未核验时不发布完成评论。
					restriction = await readLocalDeploymentExecutionRestriction(directory);
					if (!restriction)
						await executeOneStage(
							directory,
							record,
							record.manifest.stages[6],
							stageDeps,
							assertExecutionLockHeld,
						);
					restriction = await readLocalDeploymentExecutionRestriction(directory);
					if (!restriction && summarizeLocalDeploymentExecution(record).deploymentOutcome === "succeeded") {
						await executeOneStage(
							directory,
							record,
							record.manifest.stages[7],
							stageDeps,
							assertExecutionLockHeld,
						);
					}
				}
				await requestRetrospective(directory, record, assertExecutionLockHeld);
				restriction = await readLocalDeploymentExecutionRestriction(directory);
				const summary = summarizeLocalDeploymentExecution(record, restriction);
				return {
					...summary,
					operationalProgress: await readLocalDeploymentOperationalProgress(
						directory,
						record.manifest,
						summary.recovery.unfinishedStage,
						await readFrozenLocalRedeploymentRequest(directory).catch(() => undefined),
					),
					executionDirectory: resolve(directory),
				};
			}),
	);
}

export async function restrictLocalDeploymentExecution(
	directory: string,
	restriction: LocalDeploymentExecutionRestriction,
): Promise<void> {
	await readLocalDeploymentExecution(directory);
	// 独立锁使 Stop 能在长命令执行期间落盘；下一动作前重新读，不覆盖原命令的接受事实。
	await lockedFileSystem.writeJsonFileAtomic(
		join(resolve(directory), EXECUTION_RESTRICTION_FILENAME),
		localDeploymentExecutionRestrictionSchema.parse(restriction),
		{ durable: true, fileMode: 0o600 },
	);
	const resolvedDirectory = resolve(directory);
	try {
		await lockedFileSystem.withLock(
			{
				type: "directory",
				path: resolvedDirectory,
				lockfileName: ".local-deployment-execution.lock",
				retries: 0,
			},
			async () => {
				const record = await readLocalDeploymentExecution(resolvedDirectory);
				await requestRetrospective(resolvedDirectory, record, () => undefined);
			},
		);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ELOCKED")) throw error;
		// 执行器正持有执行锁。复盘请求文件仍要留下：Stop 随后会终止执行器，run 末尾的复盘不会发生。
		const record = await readLocalDeploymentExecution(resolvedDirectory);
		await materializeRetrospectiveRequest(resolvedDirectory, record);
	}
}

export async function finishLocalDeploymentExecution(
	directory: string,
	outcome: "failed" | "rolled_back" | "abandoned",
	rollbackExecutionDirectory?: string,
): Promise<LocalDeploymentExecutionAnalysis> {
	return await withExecutionLock(directory, async (assertLockHeld) => {
		const record = await readLocalDeploymentExecution(directory);
		const requiresRollbackEvidence =
			outcome === "rolled_back" &&
			record.manifest.schemaVersion === 2 &&
			record.manifest.previousDeploymentId !== undefined;
		if (requiresRollbackEvidence) {
			if (!stageSucceeded(record, "build_publication")) throw new Error("尚无本次发布的已核验事实");
			const frozen = await readFrozenLocalRedeploymentRequest(directory);
			if (frozen.request.versionedRelease) {
				if (!rollbackExecutionDirectory) throw new Error("登记回退需要独立的实际版本恢复回执");
				await readVersionedRollbackReceiptForDeployment(rollbackExecutionDirectory, record.manifest);
			} else {
				await assertLegacyDeploymentRollbackRestored(directory, record.manifest);
			}
		}
		if (record.finishedOutcome && record.finishedOutcome !== outcome)
			throw new Error("已有结束事实，不能覆盖；更正应另存证据");
		if (summarizeLocalDeploymentExecution(record).deploymentOutcome === "succeeded" && outcome !== "rolled_back")
			throw new Error("部署成功事实不能被收尾失败或放弃覆盖");
		record.finishedOutcome = outcome;
		await persistRecord(directory, record, assertLockHeld);
		await requestRetrospective(directory, record, assertLockHeld);
		return { ...summarizeLocalDeploymentExecution(record), executionDirectory: resolve(directory) };
	});
}

export async function freezeLocalDeploymentIndependentFindings(
	directory: string,
	input: LocalDeploymentIndependentFindings,
): Promise<string> {
	const report = localDeploymentIndependentFindingsSchema.parse(input);
	return await withExecutionLock(directory, async (assertLockHeld) => {
		const record = await readLocalDeploymentExecution(directory);
		if (
			report.analysisFingerprint !==
			analysisFingerprint(record, await readLocalDeploymentExecutionRestriction(directory))
		)
			throw new Error("发现未绑定当前分析版本，请读取对应原件");
		const filePath = join(
			resolve(directory),
			"independent-retrospective-findings",
			`${report.analysisFingerprint}.json`,
		);
		const existing = await readJsonIfPresent(filePath);
		if (existing !== null && JSON.stringify(existing) !== JSON.stringify(report))
			throw new Error("同一分析版本已有不同的独立发现原件，不能覆盖");
		if (existing === null)
			await lockedFileSystem.writeJsonFileAtomic(filePath, report, { lock: null, durable: true, fileMode: 0o600 });
		await lockedFileSystem.writeJsonFileAtomic(
			join(
				resolve(directory),
				"independent-findings-awaiting-shared-issue-feedback",
				`${report.analysisFingerprint}.json`,
			),
			{
				schemaVersion: 1,
				status: "awaiting_shared_feedback_consumer",
				deploymentExecutionId: record.manifest.executionId,
				workspaceId: record.manifest.workspaceId,
				taskId: record.manifest.taskId,
				independentFindingsFilePath: filePath,
				analysisFingerprint: report.analysisFingerprint,
				feedbackPolicy: {
					matchingIssue: "append_new_evidence",
					unmatchedFinding: "create_when_evidence_sufficient",
					endorsementDoesNotImplyAdoption: true,
				},
			},
			{ lock: null, durable: true, fileMode: 0o600 },
		);
		record.retrospective = {
			status: "independent_findings_frozen",
			analysisFingerprint: report.analysisFingerprint,
			independentFindingsFilePath: filePath,
		};
		await persistRecord(directory, record, assertLockHeld);
		return filePath;
	});
}

export async function analyzeLocalDeploymentExecutions(directories: string[]) {
	const uniqueDirectories = [...new Set(directories.map((directory) => resolve(directory)))];
	const results = await Promise.allSettled(
		uniqueDirectories.map(async (directory) => {
			const original = await readJsonIfPresent(recordPath(directory));
			if (original === null) {
				if (await readJsonIfPresent(join(directory, "frozen-redeployment-request.json")))
					return readPreparedLocalRedeploymentAnalysis(
						directory,
						await readFrozenLocalRedeploymentRequest(directory),
					);
				return analyzeLegacyLocalDeploymentExecution(directory);
			}
			const record = localDeploymentExecutionRecordSchema.parse(original);
			const frozen = await readFrozenLocalRedeploymentRequest(directory).catch(() => undefined);
			const summary = summarizeLocalDeploymentExecution(
				record,
				await readLocalDeploymentExecutionRestriction(directory),
			);
			const operationalProgress = await readLocalDeploymentOperationalProgress(
				directory,
				record.manifest,
				summary.recovery.unfinishedStage,
				record.manifest.schemaVersion === 2 && record.manifest.redeploymentRequestSha256 === frozen?.requestSha256
					? frozen
					: undefined,
				record,
			);
			const preflight = operationalProgress.sessionContinuityPreflight;
			const failure = localDeploymentBlockingFailureSchema.safeParse(
				operationalProgress.executionOwnedBlockingFailure,
			);
			operationalProgress.acceptedEffects = Object.fromEntries(
				record.observations
					.filter(
						(item) =>
							item.kind === "effect_verified" ||
							(item.stage === "runtime_validation" && item.kind === "command_succeeded"),
					)
					.map((item) => [
						item.stage,
						{ observedAtEpochMs: item.observedAtEpochMs, evidenceReference: item.commandOutputDirectory },
					]),
			);
			operationalProgress.lastObservationAtEpochMs =
				Math.max(
					operationalProgress.lastObservationAtEpochMs ?? 0,
					record.observations.at(-1)?.observedAtEpochMs ?? 0,
				) || null;
			if (frozen)
				operationalProgress.currentRuntime = await observeLocalDeploymentAnalysisRuntime(
					record.manifest.runtimeIdentity,
				);
			if (operationalProgress.activeAction && !operationalProgress.activeAction.stage)
				operationalProgress.activeAction.stage = summary.recovery.unfinishedStage;
			if (summary.deploymentOutcome === "machine_evidence_pending") {
				summary.recovery.nextCheckAtEpochMs =
					operationalProgress.supervisorNextEvidenceObservationAtEpochMs ?? null;
				if (failure.success && failure.data.logicalResource !== "session-readiness")
					summary.recovery.condition = failure.data.recoveryCondition;
				else if (preflight?.recoveryCondition) {
					summary.recovery.condition = preflight.recoveryCondition;
				}
			}
			return {
				...summary,
				executionDirectory: directory,
				operationalProgress,
			};
		}),
	);
	const executions: LocalDeploymentExecutionAnalysis[] = [];
	const unavailableExecutions: Array<{ executionDirectory: string; reason: string }> = [];
	for (const [index, result] of results.entries()) {
		if (result.status === "fulfilled") executions.push(result.value);
		else unavailableExecutions.push({ executionDirectory: uniqueDirectories[index], reason: String(result.reason) });
	}
	const stageFailureExecutionIds = new Map<string, Set<string>>();
	for (const execution of executions) {
		if (execution.executionIdentityEvidenceKind === "unknown") continue;
		for (const { stage } of execution.observedStageFailures) {
			const ids = stageFailureExecutionIds.get(stage) ?? new Set();
			ids.add(execution.executionId);
			stageFailureExecutionIds.set(stage, ids);
		}
	}
	return {
		schemaVersion: 1,
		coverage: unavailableExecutions.length > 0 ? "partial" : "complete",
		executions,
		unavailableExecutions,
		repeatedStageFailures: [...stageFailureExecutionIds]
			.filter(([, ids]) => ids.size > 1)
			.map(([stage, ids]) => ({ stage, independentExecutionIds: [...ids] })),
	};
}
