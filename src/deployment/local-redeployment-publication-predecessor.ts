import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { RuntimeDeploymentMarker } from "../core/api-contract";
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
import { localDeploymentActiveReleaseSchema, readLocalDeploymentActiveRelease } from "./local-deployment-release";
import type {
	LocalDeploymentBlockingFailure,
	LocalDeploymentTargetStageRecoveryBudget,
} from "./local-deployment-target-stage-recovery-budget";
import { DeploymentDecisionRefusal } from "./local-redeployment-decision-gate";
import {
	chooseBoundDeploymentValidationProfile,
	type FrozenLocalRedeploymentRequest,
	LocalRedeploymentIdentityMismatch,
	localRedeploymentSha256,
	readFrozenLocalRedeploymentRequest,
	resolveLocalRedeploymentCurrentOwner,
} from "./local-redeployment-preparation";
import { currentTrainRefusal, trainConflictFromPublicationError } from "./local-redeployment-train-gate";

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

export async function provesPublicationPredecessorFailure(
	directory: string,
	record: LocalDeploymentExecutionRecord,
	attemptNumber: number,
	failure: LocalDeploymentBlockingFailure,
	releaseRoot?: string,
	refusal?: string,
) {
	const { manifest } = record;
	const reference = failure.originalErrorReference;
	const error = refusal ?? `LocalRedeploymentIdentityMismatch: ${publicationPredecessorChanged}`;
	const trainConflict = currentTrainRefusal(error) !== null;
	if (refusal !== undefined && !trainConflict && !refusal.startsWith(DeploymentDecisionRefusal.prefix)) return false;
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
		terminal.commandFailureKind !== "human_decision_required" ||
		intent.sequence >= terminal.sequence ||
		intent.recoveryEvidenceSha256 !== terminal.recoveryEvidenceSha256 ||
		intent.commandOutputDirectory !== output ||
		terminal.commandOutputDirectory !== output ||
		terminal.exitCode !== 2 ||
		record.finishedOutcome !== null ||
		!(await hasNoPublicationEffects(directory, record, trainConflict ? undefined : releaseRoot))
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
	if (trainConflict) {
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
		isDeepStrictEqual(report, { ok: false, status: "human_decision_required", error, blockingFailure: failure }) &&
		z
			.strictObject({
				stage: z.literal(stage),
				error: z.literal(error),
				stack: z
					.string()
					.startsWith(error)
					.refine((stack) => !trainConflict || stack.split("\n", 1)[0] === error),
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
			.safeParse(cause).success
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
	trainRefusal: string | undefined,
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
	const { record: failed } = await readBoundRecord(old, request);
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
		// 旧前驱冲突必须已经换代；列车冲突必须仍是同一现网前驱。
		matchesPublicationPredecessor(failed.manifest, marker) !== (trainRefusal !== undefined) ||
		!(await provesPublicationPredecessorFailure(old, failed, attempt.attemptNumber, failure, undefined, trainRefusal))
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
	const receipt = z
		.object({
			ok: z.literal(true),
			deploymentId: z.literal(marker.deploymentId),
			workspaceId: z.literal(manifest.workspaceId),
			deployedSourceCommit: z.literal(marker.deployedSourceCommit),
			sourceCheckoutPath: z.literal(marker.sourceCheckoutPath),
		})
		.parse(await original(join(liveDirectory, "deployment-record-receipt.json")));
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
				...(trainRefusal ? { trainRefusal, marker } : {}),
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
	if (parsed.success && !parsed.data.error.startsWith("LocalRedeploymentIdentityMismatch: ")) return null;
	const trainRefusal =
		parsed.success && trainConflictFromPublicationError(parsed.data.error) !== null ? parsed.data.error : undefined;
	const recovery = await realpath(directory)
		.then((canonical) => observe(canonical, budget, trainRefusal, expectedManifest))
		.catch(() => null);
	return (
		recovery ?? {
			evidenceSha256: localRedeploymentSha256("publication_identity_unverified"),
			recoveryEvidenceReady: false,
		}
	);
}
