import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES,
	LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER,
	localDeploymentCommandOriginalSchema,
	localDeploymentExecutionRecordSchema,
	localRedeploymentRevocationSchema,
} from "./local-deployment-execution-contract";

export const localDeploymentBlockingFailureSchema = z.strictObject({
	classification: z.enum([
		"source_contention",
		"atomic_temporary_path_disappeared",
		"copy_identity_mismatch",
		"filesystem_unavailable",
		"verification_evidence_pending",
		"unclassified_failure",
	]),
	logicalResource: z.string().min(1),
	recoveryCondition: z.string().min(1),
	originalErrorReference: z.string().min(1),
	sourcePath: z.string().optional(),
	sourceObservationBeforeFailure: z.unknown().optional(),
	sourceObservationAfterFailure: z.unknown().optional(),
});
export type LocalDeploymentBlockingFailure = z.infer<typeof localDeploymentBlockingFailureSchema>;
export type LocalDeploymentRecoveryBudgetStage =
	| (typeof LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER)[number]
	| "candidate_bootstrap";
export interface LocalDeploymentTargetStageBinding {
	executionId: string;
	runtimeIdentity: { runtimeHomeDirectoryPath: string; runtimePort: number };
	distributionDirectoryPath: string;
}

const localDeploymentTargetStageRecoveryBudgetSchema = z.strictObject({
	schemaVersion: z.literal(1),
	target: z.strictObject({
		runtimeHomeDirectoryPath: z.string(),
		runtimePort: z.number(),
		distributionDirectoryPath: z.string(),
	}),
	stage: z.enum([...LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER, "candidate_bootstrap"]),
	blockingFailure: localDeploymentBlockingFailureSchema.nullable(),
	consumedRecoveryEvidence: z.array(z.string()),
	attempts: z.array(
		z.strictObject({
			executionId: z.string(),
			executionDirectory: z.string(),
			attemptNumber: z.number().int().positive(),
			recoveryEvidenceSha256: z.string().nullable(),
			reservedAtEpochMs: z.number(),
		}),
	),
});
export type LocalDeploymentTargetStageRecoveryBudget = z.infer<typeof localDeploymentTargetStageRecoveryBudgetSchema>;

export async function resolveCanonicalDeploymentTargetPath(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const absolute = resolve(path);
		return join(
			await resolveCanonicalDeploymentTargetPath(dirname(absolute)),
			absolute.slice(dirname(absolute).length + 1),
		);
	}
}

async function resolveLocalDeploymentTargetStageRecoveryBudgetLocation(
	binding: LocalDeploymentTargetStageBinding,
	stage: LocalDeploymentRecoveryBudgetStage,
) {
	const target = {
		runtimeHomeDirectoryPath: await resolveCanonicalDeploymentTargetPath(
			binding.runtimeIdentity.runtimeHomeDirectoryPath,
		),
		runtimePort: binding.runtimeIdentity.runtimePort,
		distributionDirectoryPath: await resolveCanonicalDeploymentTargetPath(binding.distributionDirectoryPath),
	};
	const key = createHash("sha256").update(JSON.stringify({ target, stage })).digest("hex");
	return {
		target,
		path: join(target.runtimeHomeDirectoryPath, "local-deployment-target-stage-recovery-budgets", `${key}.json`),
	};
}

export async function readLocalDeploymentTargetStageRecoveryBudget(
	binding: LocalDeploymentTargetStageBinding,
	stage: LocalDeploymentRecoveryBudgetStage,
): Promise<LocalDeploymentTargetStageRecoveryBudget | null> {
	const { target, path } = await resolveLocalDeploymentTargetStageRecoveryBudgetLocation(binding, stage);
	try {
		const budget = localDeploymentTargetStageRecoveryBudgetSchema.parse(JSON.parse(await readFile(path, "utf8")));
		if (JSON.stringify(budget.target) !== JSON.stringify(target) || budget.stage !== stage)
			throw new Error("部署目标恢复预算归属不一致");
		return budget;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

interface LocalDeploymentTargetStageAttemptInput {
	binding: LocalDeploymentTargetStageBinding;
	stage: LocalDeploymentRecoveryBudgetStage;
	executionDirectory: string;
	attemptNumber: number;
}

async function hasEarlierPreservationCancellationRequest(
	directory: string,
	executionId: string,
	commandFinishedAtEpochMs: number,
): Promise<boolean> {
	const requestsDirectory = join(directory, "retrospective-analysis-requests");
	if ((await realpath(requestsDirectory)) !== requestsDirectory) return false;
	for (const entry of await readdir(requestsDirectory, { withFileTypes: true })) {
		const fingerprint = entry.name.slice(0, -5);
		if (!entry.isFile() || !/^[a-f0-9]{64}\.json$/u.test(entry.name)) continue;
		try {
			await using file = await open(join(requestsDirectory, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW);
			const stats = await file.stat();
			if (!stats.isFile() || Math.max(stats.birthtimeMs, stats.ctimeMs, stats.mtimeMs) >= commandFinishedAtEpochMs)
				continue;
			const request = z
				.object({
					schemaVersion: z.literal(1),
					executionId: z.literal(executionId),
					analysisFingerprint: z.literal(fingerprint),
					restriction: z.object({
						kind: z.literal("permission_revoked"),
						sourceReference: z.literal(`local-redeployment:${executionId}`),
					}),
					analysis: z.object({
						deploymentOutcome: z.literal("permission_revoked"),
						executionId: z.literal(executionId),
						recovery: z.object({ unfinishedStage: z.literal("state_preservation") }),
					}),
				})
				.safeParse(JSON.parse(await file.readFile("utf8")));
			if (request.success) return true;
		} catch {
			// 缺损原件不提供证据，其余独立请求仍可证明旧执行的撤销。
		}
	}
	return false;
}

export async function isClosedLocalDeploymentPreservationCancellation(
	budget: LocalDeploymentTargetStageRecoveryBudget,
	newExecutionId: string,
): Promise<boolean> {
	const attempt = budget.attempts.at(-1);
	const failure = budget.blockingFailure;
	if (
		budget.stage !== "state_preservation" ||
		!attempt ||
		attempt.executionId === newExecutionId ||
		failure?.classification !== "unclassified_failure" ||
		failure.logicalResource !== budget.stage ||
		failure.sourcePath !== undefined
	)
		return false;
	try {
		const directory = await realpath(attempt.executionDirectory);
		const outputDirectory = join(
			directory,
			"stage-command-originals",
			budget.stage,
			`attempt-${attempt.attemptNumber}`,
		);
		const referencedCommand = failure.originalErrorReference === outputDirectory;
		const referencedFailure =
			dirname(failure.originalErrorReference) === join(directory, "stage-failure-originals", budget.stage);
		if (
			directory !== attempt.executionDirectory ||
			(!referencedCommand && !referencedFailure) ||
			(await realpath(failure.originalErrorReference)) !== failure.originalErrorReference
		)
			return false;
		const readOriginal = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, "utf8"));
		const [originalFailure, revocation, record, result] = await Promise.all([
			referencedFailure
				? readOriginal(failure.originalErrorReference).then((value) =>
						z
							.object({ stage: z.literal("state_preservation"), error: z.string(), sourcePath: z.null() })
							.parse(value),
					)
				: null,
			readOriginal(join(directory, "redeployment-revocation.json")).then((value) =>
				localRedeploymentRevocationSchema.parse(value),
			),
			readOriginal(join(directory, "local-deployment-execution.json")).then((value) =>
				localDeploymentExecutionRecordSchema.parse(value),
			),
			readOriginal(join(outputDirectory, "command-result.json")).then((value) =>
				localDeploymentCommandOriginalSchema.parse(value),
			),
		]);
		const cancelledByGuard =
			(originalFailure?.error === "Error: 本次重部署已有持久撤销或执行限制" ||
				originalFailure?.error === "LocalRedeploymentOwnerInactive: 原会话持久 Stop 继续有效") &&
			result.exitCode !== null &&
			result.exitCode !== 0;
		const cancelledBySignal =
			referencedCommand &&
			result.exitCode === null &&
			!result.backupProgressTimedOut &&
			(result.signal === "SIGTERM" || result.signal === "SIGKILL");
		const terminalMatches =
			(cancelledByGuard || cancelledBySignal) &&
			revocation.executionId === attempt.executionId &&
			record.manifest.executionId === attempt.executionId &&
			(await resolveCanonicalDeploymentTargetPath(record.manifest.runtimeIdentity.runtimeHomeDirectoryPath)) ===
				budget.target.runtimeHomeDirectoryPath &&
			record.manifest.runtimeIdentity.runtimePort === budget.target.runtimePort &&
			(await resolveCanonicalDeploymentTargetPath(record.manifest.distributionDirectoryPath)) ===
				budget.target.distributionDirectoryPath &&
			!record.observations.some((item) => LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(item.stage)) &&
			record.observations.some(
				(item) =>
					item.stage === budget.stage &&
					item.kind === "command_failed" &&
					item.attemptNumber === attempt.attemptNumber &&
					item.commandOutputDirectory === outputDirectory &&
					item.exitCode === result.exitCode,
			) &&
			result.attemptIdentity?.executionId === attempt.executionId &&
			result.attemptIdentity.stage === budget.stage &&
			result.attemptIdentity.attemptNumber === attempt.attemptNumber &&
			result.attemptIdentity.commandOutputDirectory === outputDirectory &&
			result.processWasStarted;
		if (!terminalMatches) return false;
		if (result.finishedAtEpochMs >= revocation.revokedAtEpochMs) return true;
		// 旧版重复写入撤销回执会移动时间。只接受保全命令按撤销守卫退出前已持久化的同一执行撤销请求。
		const stageCommand = record.manifest.stages.find((stage) => stage.stage === budget.stage)?.command;
		return (
			cancelledByGuard &&
			record.manifest.schemaVersion === 2 &&
			result.cwd === record.manifest.sourceCheckoutPath &&
			JSON.stringify(result.command) === JSON.stringify(stageCommand) &&
			(await hasEarlierPreservationCancellationRequest(directory, attempt.executionId, result.finishedAtEpochMs))
		);
	} catch {
		return false;
	}
}

export async function reserveLocalDeploymentTargetStageAttempt(
	input: LocalDeploymentTargetStageAttemptInput & {
		recoveryEvidenceSha256: string | null;
		recoveryEvidenceReady: boolean;
		/** 准备阶段在锁外观察，须把同一快照带回锁内。null 表示当时预算尚不存在。 */
		expectedBudget?: LocalDeploymentTargetStageRecoveryBudget | null;
		revalidateEvidence?: () => Promise<boolean>;
	},
): Promise<boolean> {
	const { target, path } = await resolveLocalDeploymentTargetStageRecoveryBudgetLocation(input.binding, input.stage);
	return lockedFileSystem.withLock({ path }, async () => {
		const current = await readLocalDeploymentTargetStageRecoveryBudget(input.binding, input.stage);
		if (input.expectedBudget !== undefined && !isDeepStrictEqual(current, input.expectedBudget)) return false;
		const budget: LocalDeploymentTargetStageRecoveryBudget = current ?? {
			schemaVersion: 1 as const,
			target,
			stage: input.stage,
			blockingFailure: null,
			consumedRecoveryEvidence: [],
			attempts: [],
		};
		const predecessor = budget.attempts.at(-1);
		if (
			predecessor &&
			budget.blockingFailure &&
			(await isClosedLocalDeploymentPreservationCancellation(budget, input.binding.executionId))
		) {
			const archiveId = createHash("sha256").update(JSON.stringify(predecessor)).digest("hex");
			await lockedFileSystem.writeJsonFileAtomic(
				join(`${path}.revoked-preservation-failures`, `${archiveId}.json`),
				{
					attempt: predecessor,
					failure: budget.blockingFailure,
				},
				{ durable: true, fileMode: 0o600 },
			);
			budget.blockingFailure = null;
		}
		const failure = budget.blockingFailure;
		const evidenceKey = JSON.stringify([
			failure?.classification,
			failure?.logicalResource,
			input.recoveryEvidenceSha256,
		]);
		if (
			failure &&
			(!input.recoveryEvidenceReady ||
				!input.recoveryEvidenceSha256 ||
				budget.consumedRecoveryEvidence.includes(evidenceKey))
		)
			return false;
		if (input.revalidateEvidence && !(await input.revalidateEvidence())) return false;
		if (failure) budget.consumedRecoveryEvidence.push(evidenceKey);
		budget.attempts.push({
			executionId: input.binding.executionId,
			executionDirectory: resolve(input.executionDirectory),
			attemptNumber: input.attemptNumber,
			recoveryEvidenceSha256: input.recoveryEvidenceSha256,
			reservedAtEpochMs: Date.now(),
		});
		// 派发意图也占预算；中断后先补原件，不能因缺少失败回执再开一个候选。
		budget.blockingFailure ??= {
			classification: "unclassified_failure",
			logicalResource: input.stage,
			recoveryCondition: "等待绑定命令原件及相关隔离验证，不以候选、时间或目录变化取得新资格",
			originalErrorReference: resolve(input.executionDirectory),
		};
		await lockedFileSystem.writeJsonFileAtomic(path, localDeploymentTargetStageRecoveryBudgetSchema.parse(budget), {
			lock: null,
			durable: true,
			fileMode: 0o600,
		});
		return true;
	});
}

export async function recordLocalDeploymentTargetStageFailure(
	input: LocalDeploymentTargetStageAttemptInput & { failure: LocalDeploymentBlockingFailure },
): Promise<void> {
	const { path } = await resolveLocalDeploymentTargetStageRecoveryBudgetLocation(input.binding, input.stage);
	await lockedFileSystem.withLock({ path }, async () => {
		const budget = await readLocalDeploymentTargetStageRecoveryBudget(input.binding, input.stage);
		const attempt = budget?.attempts.at(-1);
		if (
			!budget ||
			attempt?.executionId !== input.binding.executionId ||
			attempt.attemptNumber !== input.attemptNumber ||
			attempt.executionDirectory !== resolve(input.executionDirectory)
		)
			throw new Error("失败事实不属于当前部署目标尝试");
		budget.blockingFailure = localDeploymentBlockingFailureSchema.parse(input.failure);
		if (attempt.recoveryEvidenceSha256) {
			const evidenceKey = JSON.stringify([
				input.failure.classification,
				input.failure.logicalResource,
				attempt.recoveryEvidenceSha256,
			]);
			if (!budget.consumedRecoveryEvidence.includes(evidenceKey)) budget.consumedRecoveryEvidence.push(evidenceKey);
		}
		await lockedFileSystem.writeJsonFileAtomic(path, budget, { lock: null, durable: true, fileMode: 0o600 });
	});
}

export async function completeLocalDeploymentTargetStageAttempt(
	binding: LocalDeploymentTargetStageBinding,
	stage: LocalDeploymentRecoveryBudgetStage,
	expectedAttempt?: Pick<LocalDeploymentTargetStageAttemptInput, "executionDirectory" | "attemptNumber">,
): Promise<void> {
	const { path } = await resolveLocalDeploymentTargetStageRecoveryBudgetLocation(binding, stage);
	await lockedFileSystem.withLock({ path }, async () => {
		const budget = await readLocalDeploymentTargetStageRecoveryBudget(binding, stage);
		const attempt = budget?.attempts.at(-1);
		if (!budget || attempt?.executionId !== binding.executionId) return;
		if (
			expectedAttempt &&
			(attempt.attemptNumber !== expectedAttempt.attemptNumber ||
				attempt.executionDirectory !== resolve(expectedAttempt.executionDirectory))
		)
			return;
		budget.blockingFailure = null;
		await lockedFileSystem.writeJsonFileAtomic(path, budget, { lock: null, durable: true, fileMode: 0o600 });
	});
}
