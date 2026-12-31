import { lstat, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { type RuntimeDeploymentMarker, runtimeDeploymentMarkerSchema } from "../core/api-contract";
import { assertDeployFollowAuthorization } from "../cross-device-sync/deploy-follow-state";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { readDeployMarker } from "./deploy-marker";
import {
	localDeploymentGlobalCliLinkMatchesPublishedEntrypoint,
	verifyLocalDeploymentPublishedFiles,
} from "./local-deployment-distribution-manifest";
import {
	LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER,
	type LocalDeploymentExecutionManifest,
	type LocalDeploymentExecutionRecord,
	localDeploymentCommandOriginalSchema,
	localDeploymentExecutionRecordSchema,
	stageSucceeded,
} from "./local-deployment-execution-contract";
import { commandOriginalProvesProcessWasNotStarted } from "./local-deployment-execution-process";
import { readLocalDeploymentNativeProcessIdentity } from "./local-deployment-process-identity";
import { localDeploymentActiveReleaseSchema, readLocalDeploymentActiveRelease } from "./local-deployment-release";
import type {
	LocalDeploymentBlockingFailure,
	LocalDeploymentTargetStageRecoveryBudget,
} from "./local-deployment-target-stage-recovery-budget";
import { DeploymentDecisionRefusal } from "./local-redeployment-decision-gate";
import {
	chooseBoundDeploymentValidationProfile,
	executeLocalRedeploymentFile,
	type FrozenLocalRedeploymentRequest,
	LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME,
	LocalRedeploymentIdentityMismatch,
	localRedeploymentSha256,
	readFrozenLocalRedeploymentRequest,
	readSingleDeploymentRuntimeListener,
	resolveLocalRedeploymentCurrentOwner,
} from "./local-redeployment-preparation";
import { queryLocalRedeploymentRuntime } from "./local-redeployment-state-preservation";
import { currentTrainRefusal, trainConflictFromPublicationError } from "./local-redeployment-train-gate";
import { verifySourceValidationForPublication } from "./local-redeployment-validation";

const stage = "build_publication";
export const deploymentIdentityAction =
	"保留命令和错误原件，核对目标、现网登记与授权来源。先查明身份冲突，不把这次失败当成源码质量失败，不自动重试。";
export const publicationPredecessorChanged = "发布前驱登记已变化，旧授权无法覆盖当前目标";
export const publicationPredecessorAction =
	"保留原件，核对当前登记、线上产物与新候选的部署授权。确认旧执行未发布后，用含修复的打包执行器和新执行 ID 发起标准 redeploy，勿重试旧执行。";

function matchesPublicationPredecessor(
	manifest: LocalDeploymentExecutionManifest,
	marker: RuntimeDeploymentMarker | null,
) {
	return (
		manifest.schemaVersion === 2 &&
		manifest.previousDeploymentId === (marker?.deploymentId ?? null) &&
		manifest.previousDeployedSourceCommit === (marker?.deployedSourceCommit ?? null)
	);
}

async function sameRuntimeHome(left: string, right: string) {
	return left === right || (await realpath(left)) === (await realpath(right));
}

export async function readPublicationMarkerForTarget(runtimeHomeDirectoryPath: string) {
	if (!(await sameRuntimeHome(getRuntimeHomePath(), runtimeHomeDirectoryPath)))
		throw new LocalRedeploymentIdentityMismatch("发布登记目录与目标不一致");
	return readDeployMarker({ requireValid: true });
}
export async function publicationPredecessorIsCurrent(manifest: LocalDeploymentExecutionManifest) {
	if (manifest.schemaVersion !== 2 || manifest.previousDeploymentId === undefined)
		throw new LocalRedeploymentIdentityMismatch("缺少发布前驱身份");
	return matchesPublicationPredecessor(
		manifest,
		await readPublicationMarkerForTarget(manifest.runtimeIdentity.runtimeHomeDirectoryPath),
	);
}

async function original(path: string): Promise<unknown> {
	if ((await realpath(path)) !== path || !(await lstat(path)).isFile()) throw new Error("部署原件路径不可信");
	return JSON.parse(await readFile(path, "utf8"));
}

async function readBoundRecord(directory: string, target?: FrozenLocalRedeploymentRequest["request"]) {
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	const { request } = frozen;
	const record = localDeploymentExecutionRecordSchema.parse(
		await original(join(directory, "local-deployment-execution.json")),
	);
	const { manifest } = record;
	if (
		manifest.schemaVersion !== 2 ||
		manifest.previousDeploymentId === undefined ||
		manifest.executionId !== request.executionId ||
		manifest.redeploymentRequestSha256 !== frozen.requestSha256 ||
		manifest.workspaceId !== request.workspaceId ||
		manifest.taskId !== request.taskId ||
		manifest.originatingTaskWorktreePath !== request.originatingTaskWorktreePath ||
		manifest.sourceCheckoutPath !== join(directory, "candidate-source-checkout") ||
		manifest.candidateDistributionDirectoryPath !== join(manifest.sourceCheckoutPath, "dist") ||
		manifest.candidateSourceCommit !== request.candidateSourceCommit ||
		!isDeepStrictEqual(manifest.authorization, request.authorization) ||
		!isDeepStrictEqual(manifest.runtimeIdentity, request.runtimeIdentity) ||
		manifest.distributionDirectoryPath !== request.distributionDirectoryPath ||
		manifest.deploymentNodeBinaryPath !== request.deploymentNodeBinaryPath ||
		request.versionedRelease ||
		(target &&
			(request.workspaceId !== target.workspaceId ||
				request.runtimeIdentity.runtimeHost !== target.runtimeIdentity.runtimeHost ||
				request.runtimeIdentity.runtimePort !== target.runtimeIdentity.runtimePort ||
				!(await sameRuntimeHome(
					request.runtimeIdentity.runtimeHomeDirectoryPath,
					target.runtimeIdentity.runtimeHomeDirectoryPath,
				)) ||
				request.distributionDirectoryPath !== target.distributionDirectoryPath ||
				request.deploymentNodeBinaryPath !== target.deploymentNodeBinaryPath ||
				request.sourceCheckoutPath !== target.sourceCheckoutPath))
	)
		throw new Error("部署记录、冻结请求或目标不匹配");
	return { record, frozen };
}

// staging、保全和发布前观测可以存在。真正写入正式产物前一定先创建独立的提升命令目录。
async function hasNoPublicationEffects(
	directory: string,
	record: LocalDeploymentExecutionRecord,
	releaseRoot?: string,
) {
	if (
		record.observations.some((item) =>
			["runtime_restart", "runtime_validation", "deployment_record"].includes(item.stage),
		)
	)
		return false;
	const files = await readdir(directory);
	if (
		[
			"runtime-restart-target-baseline.json",
			"runtime-restart-acceptance.json",
			"runtime-validation-receipt.json",
			"deployment-registration-intent.json",
			"deployment-record-receipt.json",
		].some((name) => files.includes(name))
	)
		return false;
	// 版本化发布先写意图再做最后授权核验。仅在本次失败且活动指针仍是预期旧代际时释放。
	if (files.includes("release-publish-intent.json")) {
		if (!releaseRoot) return false;
		const intent = z
			.object({
				operation: z.literal("publish"),
				releaseRootDirectoryPath: z.literal(await realpath(releaseRoot)),
				expected: localDeploymentActiveReleaseSchema,
			})
			.parse(await original(join(directory, "release-publish-intent.json")));
		if (!isDeepStrictEqual(intent.expected, await readLocalDeploymentActiveRelease(releaseRoot))) return false;
	}
	const commands = join(directory, "standard-command-originals");
	return (
		(await realpath(commands)) === commands &&
		!(await readdir(commands)).some((name) =>
			/^(?:promote-bound-candidate|preserve-global-cli-link|published-runtime-abi|handover-restart|start-bound-service-in-new-tmux-window|record-deployment)-/u.test(
				name,
			),
		)
	);
}

const validationFailure =
	/^LocalRedeploymentStandardCommandFailure: 标准部署命令未成功：source-validation；原件 (.*\/source-validation-[a-f0-9-]{36})$/u;
const budgetRefusal = { status: "machine_evidence_pending", reason: "证据摘要预算已用完，保留待补证状态" };
const validationReport = "source-validation-evidence-reuse-report.json";

interface EvidenceBudgetFailure {
	error: string;
	inner: string;
	failed: FrozenLocalRedeploymentRequest;
	nextDirectory: string;
	next: FrozenLocalRedeploymentRequest;
}

async function boundInspection(
	directory: string,
	manifest: LocalDeploymentExecutionManifest,
	failure: EvidenceBudgetFailure,
	start: number,
	end: number,
) {
	const { inner } = failure;
	if (manifest.schemaVersion !== 2 || dirname(inner) !== join(directory, "standard-command-originals")) return false;
	const intent = z.object({
		requestSha256: z.literal(manifest.redeploymentRequestSha256),
		cwd: z.literal(manifest.sourceCheckoutPath),
		command: z.array(z.string()),
		startedAtEpochMs: z.number().min(start),
	});
	const result = intent
		.extend({ exitCode: z.literal(2), finishedAtEpochMs: z.number().max(end) })
		.strict()
		.parse(await original(join(inner, "result.json")));
	const output = result.command[result.command.indexOf("--output-directory") + 1];
	return (
		result.finishedAtEpochMs >= result.startedAtEpochMs &&
		isDeepStrictEqual(intent.parse(result), await original(join(inner, "intent.json"))) &&
		dirname(output) === directory &&
		/^publication-validation-[a-zA-Z0-9]{6}$/u.test(basename(output)) &&
		isDeepStrictEqual(await original(join(inner, "stdout.txt")), { ok: false, ...budgetRefusal }) &&
		isDeepStrictEqual(await original(join(output, validationReport)), {
			schemaVersion: 1,
			kind: "local-deployment-source-validation-evidence-reuse",
			candidateSourceCommit: manifest.candidateSourceCommit,
			...budgetRefusal,
		}) &&
		(await recheckPublicationEvidence(directory, failure, result.command, output))
	);
}

// 只运行新执行冻结的检查器。旧命令用于对照，不能执行历史 argv 或在失败现场生成新报告。
async function recheckPublicationEvidence(
	directory: string,
	{ failed, nextDirectory, next }: EvidenceBudgetFailure,
	command: string[],
	output: string,
) {
	if (
		!next.sourceValidationPreparerSha256 ||
		!failed.sourceValidationPreparerSha256 ||
		chooseBoundDeploymentValidationProfile(failed.request).sourceValidationProfile !== "full_before_publication"
	)
		return false;

	const reportPath = join(directory, "source-validation", validationReport);
	const check = z.object({
		name: z.string(),
		decision: z.literal("reused_source_evidence"),
		evidencePath: z.string().min(1),
		evidenceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
	});
	const checks = z.array(check).min(1);
	const previous = z
		.object({
			frozenSourceValidationPreparerSha256: z.literal(failed.sourceValidationPreparerSha256),
			sourceValidationCheckResults: checks,
			sourceValidationEvidenceFilePaths: z.array(z.string().refine(isAbsolute)),
		})
		.parse(await original(reportPath));
	const scratch = await mkdtemp(join(tmpdir(), "publication-recheck-"));
	try {
		const node = next.request.deploymentNodeBinaryPath;
		await verifySourceValidationForPublication(
			directory,
			failed,
			{ fast: false },
			async (args) => {
				const expected = [node, ...args];
				expected[expected.indexOf("--output-directory") + 1] = output;
				if (!isDeepStrictEqual(command, expected)) throw new Error("原发布复查命令或证据来源已变化");
				await executeLocalRedeploymentFile(
					node,
					[
						join(nextDirectory, LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME),
						...args.slice(1),
						"--require-original-evidence",
					],
					{ cwd: join(directory, "candidate-source-checkout"), timeout: 15_000 },
				);
			},
			{ outputDirectory: scratch, evidencePaths: previous.sourceValidationEvidenceFilePaths },
		);
		const fresh = z
			.object({
				frozenSourceValidationPreparerSha256: z.literal(next.sourceValidationPreparerSha256),
				evidenceVerificationStatistics: z.object({ uniqueEvidenceBytes: z.number().positive() }),
				sourceValidationCheckResults: checks,
				availableSourceValidationChecks: z.array(
					z.object({
						boundEvidencePath: z.string(),
						environmentCompatible: z.boolean(),
						evidencePath: z.string(),
						evidenceSha256: z.string(),
						status: z.string(),
					}),
				),
			})
			.parse(await original(join(await realpath(scratch), validationReport)));
		// 五项都要同时从原件和失败执行的持久快照核出，防止一方损坏后由另一方兜底。
		return (
			isDeepStrictEqual(previous.sourceValidationCheckResults, fresh.sourceValidationCheckResults) &&
			fresh.sourceValidationCheckResults.every(({ evidencePath, evidenceSha256 }) => {
				const proofs = fresh.availableSourceValidationChecks.filter(
					(entry) =>
						entry.evidencePath === evidencePath &&
						entry.evidenceSha256 === evidenceSha256 &&
						entry.status === "passed",
				);
				// 操作清单可以指向内部记录。另一份部署报告里的快照不能替代原件。
				return (
					proofs.some((entry) => entry.boundEvidencePath === reportPath) &&
					proofs.some(
						(entry) =>
							entry.environmentCompatible &&
							basename(entry.boundEvidencePath) !== validationReport &&
							previous.sourceValidationEvidenceFilePaths.includes(entry.boundEvidencePath),
					)
				);
			})
		);
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

async function sameOnlineRuntime(
	directory: string,
	failed: LocalDeploymentExecutionManifest,
	frozen: FrozenLocalRedeploymentRequest,
) {
	const before = failed.runtimeBefore;
	if (
		failed.schemaVersion !== 2 ||
		failed.runtimeStartingState !== "verified_online" ||
		!before?.nativeIdentity ||
		!isDeepStrictEqual(await original(join(directory, "publication-runtime-baseline.json")), {
			state: "verified_online",
			runtimeBefore: before,
		})
	)
		return false;
	const { runtimeHomeDirectoryPath, runtimePort } = failed.runtimeIdentity;
	const cli = join(failed.distributionDirectoryPath, "cli.js");
	const digest = localRedeploymentSha256(await readFile(cli));
	z.object({ previousEntrypointSha256: z.literal(digest) }).parse(
		await original(join(directory, "previous-distribution-backup.json")),
	);
	z.object({
		runtimeIdentity: z.object({
			runtimeHomeDirectoryPath: z.literal(runtimeHomeDirectoryPath),
			runtimePort: z.literal(runtimePort),
		}),
		runtimeProcessStatus: z.literal("running"),
		runtimeProcessId: z.literal(before.processId),
		runtimeProcessStartTimeText: z.literal(before.processStartTimeText),
		runtimeLoadedEntrypointPath: z.literal(cli),
		runtimeLoadedEntrypointSha256: z.literal(digest),
	}).parse(await queryLocalRedeploymentRuntime(frozen.request, "runtime.getAgentSessionPtyHostDiagnostics"));
	return (
		(await readSingleDeploymentRuntimeListener(runtimePort)) === before.processId &&
		isDeepStrictEqual(await readLocalDeploymentNativeProcessIdentity(before.processId), before.nativeIdentity)
	);
}

export async function provesPublicationPredecessorFailure(
	directory: string,
	record: LocalDeploymentExecutionRecord,
	attemptNumber: number,
	failure: LocalDeploymentBlockingFailure,
	releaseRoot?: string,
	refusal?: string | EvidenceBudgetFailure,
) {
	const { manifest } = record;
	const reference = failure.originalErrorReference;
	const budgetFailure = typeof refusal === "object" ? refusal : undefined;
	const expectedStatus = budgetFailure ? "machine_evidence_pending" : "human_decision_required";
	const error =
		(typeof refusal === "string" ? refusal : refusal?.error) ??
		`LocalRedeploymentIdentityMismatch: ${publicationPredecessorChanged}`;
	const trainConflict = currentTrainRefusal(error) !== null;
	if (typeof refusal === "string" && !trainConflict && !refusal.startsWith(DeploymentDecisionRefusal.prefix))
		return false;
	const output = join(directory, "stage-command-originals", stage, `attempt-${attemptNumber}`);
	const publication = manifest.stages.find((entry) => entry.stage === stage);
	const events = record.observations.filter(
		(entry) => entry.stage === stage && entry.kind !== "effect_verification_failed",
	);
	if (!publication || events.length !== attemptNumber * 2) return false;
	// 未通过的效果探测不能证明进程未启动。更早的每次派发都须有对应的未启动原件。
	for (let index = 0; index < events.length - 2; index += 2) {
		const prior = events[index];
		const end = events[index + 1];
		if (
			prior.kind !== "command_execution_intent_persisted" ||
			prior.attemptNumber !== index / 2 + 1 ||
			end.kind !== "command_not_started" ||
			end.attemptNumber !== prior.attemptNumber ||
			end.commandOutputDirectory !== prior.commandOutputDirectory ||
			!(await commandOriginalProvesProcessWasNotStarted(directory, record, publication, prior))
		)
			return false;
	}
	const [intent, terminal] = events.slice(-2);
	if (
		intent.attemptNumber !== attemptNumber ||
		terminal.attemptNumber !== attemptNumber ||
		failure.logicalResource !== stage ||
		failure.sourcePath !== undefined ||
		dirname(reference) !== join(directory, "stage-failure-originals", stage) ||
		intent.kind !== "command_execution_intent_persisted" ||
		terminal.kind !== "command_failed" ||
		terminal.commandFailureKind !== expectedStatus ||
		intent.sequence >= terminal.sequence ||
		intent.recoveryEvidenceSha256 !== terminal.recoveryEvidenceSha256 ||
		intent.commandOutputDirectory !== output ||
		terminal.commandOutputDirectory !== output ||
		terminal.exitCode !== 2 ||
		record.finishedOutcome !== null ||
		!(await hasNoPublicationEffects(directory, record, trainConflict || budgetFailure ? undefined : releaseRoot))
	)
		return false;
	const command = localDeploymentCommandOriginalSchema
		.strict()
		.parse(await original(join(output, "command-result.json")));
	const argv = [
		manifest.deploymentNodeBinaryPath,
		join(directory, "frozen-local-redeployment-executor.mjs"),
		"redeployment-stage",
		"--execution-directory",
		directory,
		"--stage",
		stage,
	];
	// 列车检查在切版意图之前。即使版本指针尚未变化，发现意图也不能按列车拒绝释放。
	// 命令原件不含进程代际；旧 PID 仍在或无法探测时，不能断定原命令已退出。
	if (trainConflict || budgetFailure) {
		if (!command.processId || command.signal !== null || command.backupProgressTimedOut) return false;
		try {
			process.kill(command.processId, 0);
			return false;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
		}
	}
	const report = await original(join(output, "stdout.txt"));
	const cause = await original(reference);
	return (
		command.processWasStarted &&
		command.processId !== null &&
		!command.signal &&
		command.exitCode === 2 &&
		command.startedAtEpochMs >= intent.observedAtEpochMs &&
		command.startedAtEpochMs <= command.finishedAtEpochMs &&
		command.finishedAtEpochMs <= terminal.observedAtEpochMs &&
		command.cwd === manifest.sourceCheckoutPath &&
		isDeepStrictEqual(command.command, argv) &&
		isDeepStrictEqual(publication.command, argv) &&
		isDeepStrictEqual(command.attemptIdentity, {
			executionId: manifest.executionId,
			stage,
			attemptNumber,
			commandOutputDirectory: output,
		}) &&
		isDeepStrictEqual(report, { ok: false, status: expectedStatus, error, blockingFailure: failure }) &&
		z
			.strictObject({
				stage: z.literal(stage),
				error: z.literal(error),
				stack: z
					.string()
					.startsWith(error)
					.refine((stack) => (!trainConflict && !budgetFailure) || stack.split("\n", 1)[0] === error),
				code: z.null(),
				syscall: z.null(),
				sourcePath: z.null(),
				destination: z.null(),
				sourceObservation: z.null(),
				destinationObservation: z.null(),
				sourceFingerprintBeforeCapture: z.null(),
				sourceFingerprintAfterCapture: z.null(),
				classification: z.literal(failure.classification),
				logicalResource: z.literal(stage),
				recoveryCondition: z.literal(failure.recoveryCondition),
			})
			.safeParse(cause).success &&
		(!budgetFailure ||
			(await boundInspection(
				directory,
				manifest,
				budgetFailure,
				command.startedAtEpochMs,
				command.finishedAtEpochMs,
			)))
	);
}

function isPublicationFailureOriginal(budget: LocalDeploymentTargetStageRecoveryBudget) {
	const failure = budget.blockingFailure;
	return (
		budget.stage === stage &&
		(failure?.classification === "unclassified_failure" ||
			failure?.classification === "verification_evidence_pending") &&
		failure.logicalResource === stage &&
		!failure.sourcePath &&
		failure.originalErrorReference.includes("/stage-failure-originals/build_publication/")
	);
}

// 旧阻塞按目标找末次失败。previousDeploymentExecution 仅用于复用检查，可能属于另一条等待中的执行。
async function observe(
	directory: string,
	budget: LocalDeploymentTargetStageRecoveryBudget,
	refusal: string | undefined,
	expectedManifest?: LocalDeploymentExecutionManifest,
) {
	const attempt = budget.attempts.at(-1);
	const failure = budget.blockingFailure;
	if (!attempt || !failure || !isPublicationFailureOriginal(budget) || attempt.executionDirectory === directory)
		return null;
	const { record: next, frozen } = await readBoundRecord(directory);
	if (
		(expectedManifest && !isDeepStrictEqual(next.manifest, expectedManifest)) ||
		!(await sameRuntimeHome(frozen.request.runtimeIdentity.runtimeHomeDirectoryPath, getRuntimeHomePath()))
	)
		return null;
	const marker = await readDeployMarker({ requireValid: true });
	if (!marker || marker.deploymentId === attempt.executionId) return null;
	const { request } = frozen;
	if (
		request.executionId === attempt.executionId ||
		request.executionId === marker.deploymentId ||
		budget.target.runtimeHomeDirectoryPath !== (await realpath(request.runtimeIdentity.runtimeHomeDirectoryPath)) ||
		budget.target.runtimePort !== request.runtimeIdentity.runtimePort ||
		budget.target.distributionDirectoryPath !== request.distributionDirectoryPath ||
		!matchesPublicationPredecessor(next.manifest, marker) ||
		next.finishedOutcome !== null ||
		next.observations.some((entry) => entry.stage === stage) ||
		!frozen.owner ||
		!request.authorization.sourceReference.trim() ||
		!request.authorization.userRequestQuote.trim() ||
		chooseBoundDeploymentValidationProfile(request).sourceValidationProfile !== "full_before_publication"
	)
		return null;
	const old = attempt.executionDirectory;
	const { record: failed, frozen: failedRequest } = await readBoundRecord(old, request);
	const inner = refusal?.match(validationFailure)?.[1];
	const budgetFailure =
		inner && refusal
			? { error: refusal, inner, failed: failedRequest, nextDirectory: directory, next: frozen }
			: undefined;
	if (
		budgetFailure &&
		(!stageSucceeded(failed, "candidate_preparation") || !stageSucceeded(failed, "state_preservation"))
	)
		return null;
	const intent = failed.observations.find(
		(entry) =>
			entry.stage === stage &&
			entry.attemptNumber === attempt.attemptNumber &&
			entry.kind === "command_execution_intent_persisted",
	);
	if (
		!intent ||
		intent.observedAtEpochMs < attempt.reservedAtEpochMs ||
		intent.recoveryEvidenceSha256 !==
			localRedeploymentSha256(JSON.stringify([attempt.recoveryEvidenceSha256 ?? "unavailable"])) ||
		failed.manifest.executionId !== attempt.executionId ||
		// 旧前驱冲突必须已经换代；列车或证据预算拒绝必须仍是同一现网前驱。
		matchesPublicationPredecessor(failed.manifest, marker) !== (refusal !== undefined) ||
		!(await provesPublicationPredecessorFailure(
			old,
			failed,
			attempt.attemptNumber,
			failure,
			undefined,
			budgetFailure ?? refusal,
		))
	)
		return null;

	const liveDirectory = dirname(marker.sourceCheckoutPath);
	const { record: live } = await readBoundRecord(liveDirectory, request);
	const { manifest } = live;
	if (
		manifest.executionId !== marker.deploymentId ||
		manifest.sourceCheckoutPath !== marker.sourceCheckoutPath ||
		manifest.candidateSourceCommit !== marker.deployedSourceCommit ||
		live.finishedOutcome !== null ||
		!LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER.slice(0, 6).every((s) => stageSucceeded(live, s))
	)
		return null;
	const receiptRaw = await original(join(liveDirectory, "deployment-record-receipt.json"));
	const receipt = z
		.object({
			ok: z.literal(true),
			deploymentId: z.literal(marker.deploymentId),
			workspaceId: z.literal(manifest.workspaceId),
			deployedSourceCommit: z.literal(marker.deployedSourceCommit),
			sourceCheckoutPath: z.literal(marker.sourceCheckoutPath),
		})
		.parse(receiptRaw);
	if (
		budgetFailure &&
		(!isDeepStrictEqual(marker, runtimeDeploymentMarkerSchema.parse(receiptRaw)) ||
			!(await sameOnlineRuntime(old, failed.manifest, frozen)))
	)
		return null;
	if (
		!(await verifyLocalDeploymentPublishedFiles(manifest)) ||
		!(await localDeploymentGlobalCliLinkMatchesPublishedEntrypoint(
			manifest.deploymentNodeBinaryPath,
			manifest.distributionDirectoryPath,
		))
	)
		return null;
	await assertDeployFollowAuthorization({
		repoPath: request.sourceCheckoutPath,
		taskId: request.taskId,
		workspaceId: request.workspaceId,
		candidateOid: request.candidateSourceCommit,
		deployedOid: marker.deployedSourceCommit,
		...request.authorization,
	});
	if (
		!(await resolveLocalRedeploymentCurrentOwner(directory, frozen)) ||
		!isDeepStrictEqual(marker, await readDeployMarker({ requireValid: true }))
	)
		return null;
	return {
		evidenceSha256: localRedeploymentSha256(
			JSON.stringify({
				failedExecutionId: attempt.executionId,
				failedAttempt: attempt.attemptNumber,
				...(budgetFailure
					? { marker, refusal: "evidence_budget" }
					: refusal
						? { trainRefusal: refusal, marker }
						: {}),
				receipt,
				distribution: manifest.candidateDistributionSha256,
			}),
		),
		recoveryEvidenceReady: true,
		publicationPredecessorRecovery: true,
	};
}

export async function observePublicationPredecessorRecovery(
	directory: string,
	budget: LocalDeploymentTargetStageRecoveryBudget,
	expectedManifest?: LocalDeploymentExecutionManifest,
) {
	const failure = budget.blockingFailure;
	if (!failure || !isPublicationFailureOriginal(budget)) return null;
	// 旧版可能因其他阶段遗留的待证请求将身份冲突误记为通用待证。不能退回通用观察放行。
	const cause = await original(failure.originalErrorReference).catch(() => null);
	const parsed = z.object({ error: z.string() }).safeParse(cause);
	const error = parsed.success ? parsed.data.error : undefined;
	// 发布复查原件缺损时也要接管。否则其他阶段的待证请求可能让空的通用条件被判为已满足。
	const inspection = error?.startsWith(
		"LocalRedeploymentStandardCommandFailure: 标准部署命令未成功：source-validation",
	);
	if (error !== undefined && !inspection && !error.startsWith("LocalRedeploymentIdentityMismatch: ")) return null;
	const refusal = error && (inspection || trainConflictFromPublicationError(error) !== null) ? error : undefined;
	const recovery = await realpath(directory)
		.then((canonical) => observe(canonical, budget, refusal, expectedManifest))
		.catch(() => null);
	return (
		recovery ?? {
			evidenceSha256: localRedeploymentSha256("publication_identity_unverified"),
			recoveryEvidenceReady: false,
		}
	);
}
