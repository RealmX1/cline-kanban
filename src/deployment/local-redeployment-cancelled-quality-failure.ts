import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
	taskCommandExecutionOwnedProcessesExitConfirmationSchema,
	taskCommandExecutionSpecificationSchema,
} from "../core/task-command-execution-contract";
import { resolveKanbanBoardCardIdentityByBareTaskIdResponseSchema } from "../core/work-unit-relation-read-api-contract";
import { followAuthorizationSource, readDeployFollowState } from "../cross-device-sync/deploy-follow-state";
import { digest as followDigest, publicDestination, publicMainRef } from "../cross-device-sync/public-first";
import { observedTrainConflict } from "../cross-device-sync/train-lease";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { loadPersistedWorkspaceStateById } from "../state/workspace-state";
import {
	readTaskCommandExecutions,
	taskCommandExecutionArtifactDirectory,
} from "../task-command-execution/task-command-execution-store";
import { inspectOwnedCommandSupervisor } from "../task-command-execution/task-command-execution-supervisor";
import { createRecordsStorage, resolveUserIntentRecordsRootDirectory } from "../user-intent-records/records-storage";
import { loadUtteranceIndex, type UtteranceRecord } from "../user-intent-records/utterance-index";
import {
	captureCleanCandidateTreeSnapshot,
	evaluateSharedValidationReceiptSafetyGate,
	isSharedValidationReceiptsEnabled,
	lookupLatestConclusiveSharedValidationReceipt,
	resolveGitCommonDirectory,
	rootTestExecutionEnvironment,
	type SharedValidationReceipt,
	type ValidationSubtreeScope,
} from "../validation-cache/shared-validation-receipt-store";
import { createCleanGitEnv } from "../validation-cache/validation-cache-io";
import { localRedeploymentRevocationSchema } from "./local-deployment-execution-contract";
import type { LocalDeploymentTargetStageRecoveryBudget } from "./local-deployment-target-stage-recovery-budget";
import {
	isBoundSourceValidationCommandOriginal,
	isRecordedProcessDefinitelyExited,
	isRecordedProcessGroupDefinitelyExited,
	isSourceValidationPreparationOwnerDefinitelyExited,
} from "./local-redeployment-failure-recovery-evidence";
import {
	MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME,
	readMainlineTrainValidationRecord,
} from "./local-redeployment-mainline-train-validation";
import {
	createLocalRedeploymentOwnedCommandSpecification,
	excludeCancelledAuthorizationSources,
	executeLocalRedeploymentFile,
	type FrozenLocalRedeploymentRequest,
	LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME,
	localRedeploymentSha256,
	readFrozenLocalRedeploymentRequest,
	readLocalRedeploymentSessionInterruptionAuthorization,
	resolveLocalRedeploymentCurrentOwner,
	sessionInterruptionAuthorizationFilename,
} from "./local-redeployment-preparation";
import { readPublicationMarkerForTarget } from "./local-redeployment-publication-predecessor";
import { readFailedAutomaticTrain } from "./local-redeployment-repair-continuation";
import { completedTrainChecks } from "./local-redeployment-reverified-train";
import { queryLocalRedeploymentRuntime } from "./local-redeployment-state-preservation";
import { createLocalRedeploymentValidationPlans } from "./local-redeployment-validation";

const stage = "candidate_bootstrap";
const suiteForCheck = {
	"runtime-typecheck": "typecheck",
	"web-typecheck": "web:typecheck",
	"runtime-tests": "root-tests",
	"web-tests": "web:test",
	"source-lint": "lint",
} as const;

async function assertOriginal(path: string) {
	if ((await realpath(path)) !== path || !(await lstat(path)).isFile()) throw new Error("原件路径不可信");
}

async function hashOriginal(path: string) {
	await assertOriginal(path);
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

async function original(path: string): Promise<unknown> {
	await assertOriginal(path);
	return JSON.parse(await readFile(path, "utf8"));
}

async function absent(path: string) {
	try {
		await lstat(path);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

// 按原命令最后一次业务派发查证，不能使用当前命令环境中的退出凭证，也不需要旧卡仍在运行。
async function confirmedExit(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	finishedAt: number,
	cancellation?: "command" | { producerRevokedAt: number },
) {
	const { workspaceId, executionId, taskId } = frozen.request;
	const spec = createLocalRedeploymentOwnedCommandSpecification(directory, frozen);
	const stored = taskCommandExecutionSpecificationSchema.parse(
		await original(join(directory, "owned-command-specification.json")),
	);
	if (
		stored.materialSha256 !== spec.materialSha256 ||
		stored.resultFile !== spec.resultFile ||
		stored.workingDirectory !== spec.workingDirectory ||
		!isDeepStrictEqual(stored.command, spec.command) ||
		!isDeepStrictEqual(stored.resumeCommand, spec.resumeCommand)
	)
		return false;
	const registered = (await readTaskCommandExecutions(workspaceId)).filter(
		(record) => record.idempotencyKey === `local-redeployment:${executionId}`,
	);
	const record = registered[0];
	if (cancellation) {
		if (
			!record?.revokedAtEpochMs ||
			record.revokedAtEpochMs < finishedAt ||
			record.businessDisposition !== "cancelled" ||
			record.revokedLaunchAttemptCount !== record.launchAttemptCount
		)
			return false;
		const stopped = cancellation !== "command";
		if (
			stopped &&
			(!frozen.owner ||
				record.revokedAtEpochMs > cancellation.producerRevokedAt ||
				record.taskIncarnationCreatedAtEpochMs !== frozen.owner.taskIncarnationCreatedAtEpochMs ||
				record.originatingConversationSessionId !== frozen.owner.conversationSessionId ||
				record.originatingNativeSessionId !== frozen.owner.nativeSessionId ||
				record.originatingRuntimeSessionIncarnationId !== frozen.owner.runtimeSessionIncarnationId ||
				!isDeepStrictEqual(record.worktreeIdentity, frozen.owner.worktreeIdentity) ||
				record.revocationFile !==
					join(
						taskCommandExecutionArtifactDirectory(workspaceId, record.executionId),
						"execution-revocation.json",
					))
		)
			return false;
		z.object({
			executionId: z.literal(record.executionId),
			source: z.literal(stopped ? "explicit_task_session_stop" : "explicit_command_execution_cancel"),
			scope: z.literal(stopped ? "task_owned_command_executions" : "command_execution"),
			revokedAtEpochMs: z.literal(record.revokedAtEpochMs),
		}).parse(await original(record.revocationFile));
	}
	if (
		registered.length > 1 ||
		(record &&
			(record.taskId !== taskId ||
				record.workspaceId !== workspaceId ||
				!isDeepStrictEqual(record.specification.command, spec.command) ||
				record.specification.workingDirectory !== spec.workingDirectory ||
				record.specification.resultFile !== spec.resultFile ||
				record.specification.materialSha256 !== spec.materialSha256))
	)
		return false;
	const path = join(directory, "independent-redeployment-supervisor-reference.json");
	const independent = (await absent(path))
		? null
		: z
				.object({
					workspaceId: z.literal(workspaceId),
					executionId: z.uuid(),
					launchNonce: z.uuid(),
					previousLaunchNonces: z.array(z.uuid()).default([]),
					launchAttemptCount: z.number().int().positive(),
				})
				.parse(await original(path));
	if (
		independent &&
		(independent.executionId !== (record?.executionId ?? executionId) ||
			(record &&
				independent.launchNonce !== record.launchNonce &&
				!record.previousLaunchNonces.includes(independent.launchNonce)))
	)
		return false;
	const reference = record ?? independent;
	if (!reference) return false;
	const history = new Set<string>();
	for (const source of [record, independent]) {
		if (!source) continue;
		if (
			new Set(source.previousLaunchNonces).size !== source.previousLaunchNonces.length ||
			source.previousLaunchNonces.length + 1 !== source.launchAttemptCount
		)
			return false;
		for (const nonce of source.previousLaunchNonces) history.add(nonce);
		if (source.launchNonce !== reference.launchNonce) history.add(source.launchNonce);
	}
	for (const launchNonce of history) {
		if (
			launchNonce === reference.launchNonce ||
			(await inspectOwnedCommandSupervisor({ ...reference, launchNonce })) !== "exited"
		)
			return false;
	}
	const root = taskCommandExecutionArtifactDirectory(workspaceId, reference.executionId);
	const nonce = reference.launchNonce;
	const launch = z
		.object({
			executionId: z.literal(reference.executionId),
			launchNonce: z.literal(nonce),
			materialSha256: z.literal(spec.materialSha256),
			command: z.array(z.string()),
		})
		.parse(await original(join(root, `launch-materials-${nonce}.json`)));
	const progress = z
		.object({
			launchNonce: z.literal(nonce),
			status: z.enum(["exited", "cancelled"]),
			businessDispatchSequenceNumber: z.number().int().positive(),
			nativeOwnershipUnproven: z.literal(false).optional(),
			timedOut: z.literal(false),
		})
		.parse(await original(join(root, `supervisor-progress-${nonce}.json`)));
	const sequence = progress.businessDispatchSequenceNumber;
	if (typeof cancellation === "object" && progress.status !== "cancelled") return false;
	const proof = taskCommandExecutionOwnedProcessesExitConfirmationSchema.parse(
		await original(join(root, `post-process-exit-cleanup-confirmation-${nonce}-dispatch-${sequence}.json`)),
	);
	return (
		proof.executionId === reference.executionId &&
		proof.launchNonce === nonce &&
		proof.businessDispatchSequenceNumber === sequence &&
		proof.confirmedAtEpochMs >= finishedAt &&
		proof.materialSha256 === spec.materialSha256 &&
		isDeepStrictEqual(proof.command, spec.command) &&
		isDeepStrictEqual(launch.command, spec.command) &&
		(await inspectOwnedCommandSupervisor(reference)) === "exited"
	);
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const nativeFailure = z.object({
	launchToken: z.uuid(),
	argv: z.array(z.string()),
	supervisorProcessId: z.number().int().positive(),
	supervisorProcessStartIdentity: z.string().min(1),
	childProcessId: z.number().int().positive(),
	childProcessStartIdentity: z.string().min(1),
	processGroupId: z.number().int().positive(),
	exitCode: z
		.number()
		.int()
		.positive()
		.refine((code) => code !== 126 && code !== 127 && (code < 129 || code > 192)),
	signal: z.null(),
	interrupted: z.literal(false),
	spawnError: z.never().optional(),
	concludedAt: z.string(),
});
const failedCheck = nativeFailure.extend({
	name: z.enum(Object.keys(suiteForCheck) as (keyof typeof suiteForCheck)[]),
	status: z.literal("failed"),
	checkKey: digest,
	contextFingerprintSha256: digest,
	commandEnvironmentFingerprintSha256: digest,
	sourceValidationCommandIdentityKey: z.string().min(1),
	cwd: z.string(),
	nativeSupervisionPath: z.string(),
	stdoutPath: z.string(),
	stderrPath: z.string(),
	stdoutSha256: digest,
	stderrSha256: digest,
});

async function readFailedCheck(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	gitCommonDirectory: string,
	commandDir: string,
	reservedAt: number,
	revokedAt: number,
) {
	const { request } = frozen;
	const checkout = join(directory, "candidate-source-checkout");
	const output = join(directory, "source-validation");
	const reportPath = join(output, "source-validation-evidence-reuse-report.json");
	const planPath = join(directory, "frozen-source-validation-plan.json");
	const plan = createLocalRedeploymentValidationPlans(frozen, { fast: false }).source;
	if (!isDeepStrictEqual(await original(planPath), plan)) return null;
	const intent = z.object({
		requestSha256: z.literal(frozen.requestSha256),
		cwd: z.literal(checkout),
		command: z.array(z.string()),
		startedAtEpochMs: z.number().min(reservedAt),
	});
	const result = intent
		.extend({ exitCode: z.literal(1), finishedAtEpochMs: z.number().max(revokedAt) })
		.strict()
		.parse(await original(join(commandDir, "result.json")));
	const { finishedAtEpochMs, command } = result;
	if (
		!isDeepStrictEqual(intent.parse(result), await original(join(commandDir, "intent.json"))) ||
		finishedAtEpochMs < result.startedAtEpochMs ||
		!isBoundSourceValidationCommandOriginal(result, directory, directory, frozen) ||
		command.at(-2) !== "--validation-plan" ||
		command.at(-1) !== planPath ||
		!isDeepStrictEqual(command.slice(2, 10), [
			"--source-checkout-path",
			checkout,
			"--candidate-source-commit",
			request.candidateSourceCommit,
			"--runtime-home-directory",
			request.runtimeIdentity.runtimeHomeDirectoryPath,
			"--output-directory",
			output,
		]) ||
		command.length % 2 !== 0 ||
		command
			.slice(10, -2)
			.some((word, i) => (i % 2 === 0 ? word !== "--source-validation-evidence-file-path" : !word.startsWith("/")))
	)
		return null;
	const stdout = z
		.object({
			ok: z.literal(false),
			status: z.literal("quality_validation_failed"),
			reportPath: z.literal(reportPath),
			candidateSourceCommit: z.literal(request.candidateSourceCommit),
			treeOid: z.string(),
			unresolvedSourceValidationCheckCount: z.literal(1),
		})
		.parse(await original(join(commandDir, "stdout.txt")));
	const hash = frozen.sourceValidationPreparerSha256;
	if (!hash || (await hashOriginal(join(output, `frozen-source-validation-preparer-${hash}.mjs`))) !== hash)
		return null;
	const report = z
		.object({
			schemaVersion: z.literal(1),
			kind: z.literal("local-deployment-source-validation-evidence-reuse"),
			frozenSourceValidationPreparerSha256: z.literal(hash),
			candidateSourceCommit: z.literal(request.candidateSourceCommit),
			sourceCheckoutPath: z.literal(checkout),
			gitCommonDirectory: z.literal(gitCommonDirectory),
			treeOid: z.literal(stdout.treeOid),
			contentManifestSha256: digest,
			status: z.literal("quality_validation_failed"),
			inputFingerprintSha256: digest,
			validationEnvironmentIdentity: z.record(z.string(), z.unknown()),
			sourceValidationCheckResults: z.array(z.looseObject({ name: z.string(), decision: z.string() })).min(1),
		})
		.parse(await original(reportPath));
	const checks = report.sourceValidationCheckResults;
	if (
		!checks.every(
			(entry, index) =>
				entry.name === plan.commands[index]?.name &&
				(index === checks.length - 1
					? entry.decision === "quality_validation_failed"
					: ["executed_missing_check", "reused_source_evidence", "reused_previous_execution"].includes(
							entry.decision,
						)),
		)
	)
		return null;
	const check = failedCheck.parse(checks.at(-1));
	if (check.sourceValidationCommandIdentityKey !== JSON.stringify([[], ["npm", ...check.argv.slice(2)]])) return null;
	const state = z
		.object({ schemaVersion: z.literal(1), attempts: z.array(z.looseObject({ status: z.string() })) })
		.parse(await original(join(output, "source-validation-execution-state.json")));
	const attempt = state.attempts.at(-1);
	if (
		!attempt ||
		state.attempts.some((entry) => entry.status === "running") ||
		!isDeepStrictEqual(failedCheck.parse(attempt), check) ||
		check.cwd !== checkout ||
		!isDeepStrictEqual(check.argv, plan.commands[checks.length - 1].argv)
	)
		return null;
	const context = localRedeploymentSha256(
		JSON.stringify({
			sourceCheckoutPath: checkout,
			gitCommonDirectory: report.gitCommonDirectory,
			treeOid: report.treeOid,
			contentManifestSha256: report.contentManifestSha256,
			validationEnvironmentIdentity: report.validationEnvironmentIdentity,
		}),
	);
	if (
		context !== check.contextFingerprintSha256 ||
		check.checkKey !==
			localRedeploymentSha256(
				[
					report.inputFingerprintSha256,
					check.sourceValidationCommandIdentityKey,
					check.commandEnvironmentFingerprintSha256,
				].join(":"),
			)
	)
		return null;
	const number = state.attempts.filter((entry) => entry.checkKey === check.checkKey).length;
	const root = join(output, "source-validation-command-originals", check.checkKey, String(number));
	if (
		check.nativeSupervisionPath !== join(root, "native-supervision.json") ||
		check.stdoutPath !== join(root, "stdout") ||
		check.stderrPath !== join(root, "stderr") ||
		(await hashOriginal(check.stdoutPath)) !== check.stdoutSha256 ||
		(await hashOriginal(check.stderrPath)) !== check.stderrSha256
	)
		return null;
	const native = nativeFailure
		.extend({ schemaVersion: z.literal(1), status: z.literal("completed") })
		.parse(await original(check.nativeSupervisionPath));
	if (
		!isDeepStrictEqual(nativeFailure.parse(native), nativeFailure.parse(check)) ||
		!(
			Date.parse(check.concludedAt) >= result.startedAtEpochMs && Date.parse(check.concludedAt) <= finishedAtEpochMs
		) ||
		!(await isSourceValidationPreparationOwnerDefinitelyExited(output)) ||
		!(await isRecordedProcessDefinitelyExited(check.supervisorProcessId, check.supervisorProcessStartIdentity)) ||
		!(await isRecordedProcessDefinitelyExited(check.childProcessId, check.childProcessStartIdentity)) ||
		check.processGroupId !== check.supervisorProcessId ||
		!isRecordedProcessGroupDefinitelyExited(check.processGroupId) ||
		!(await confirmedExit(directory, frozen, finishedAtEpochMs))
	)
		return null;
	return { suite: suiteForCheck[check.name], treeOid: report.treeOid, finishedAtEpochMs };
}

const waitReason = "列车正被其他运行占用，等待同一提交的完整验证结论";
const waitError = `Error: 上线前全量验证受阻：${waitReason}`;

/** 前验排队超时归入未分类。仅识别从未取得执行权的自动跟进。 */
export async function readAutomaticTrainWait(directory: string, frozen: FrozenLocalRedeploymentRequest) {
	if (
		frozen.request.authorization.sourceReference !== followAuthorizationSource ||
		frozen.request.sourceValidationProfile !== "full_before_publication"
	)
		return null;
	await assertOriginal(join(directory, MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME));
	const record = await readMainlineTrainValidationRecord(directory, frozen);
	if (
		!record ||
		record.candidateSourceCommit !== frozen.request.candidateSourceCommit ||
		record.reason !== waitReason ||
		record.status !== "environment_blocked" ||
		record.trainRunId !== null ||
		record.trainOutcome !== null ||
		record.remediation !== null
	)
		return null;
	const root = join(directory, "mainline-train-validation");
	const attempts = (await readdir(root)).sort();
	if (!attempts.length) return null;
	for (const name of attempts) {
		if (!/^train-[0-9]+-[0-9a-f]{8}$/u.test(name)) return null;
		const output = await original(join(root, name, "stdout.txt"));
		if (!z.object({ outcome: z.literal("already_running") }).safeParse(output).success) return null;
	}
	const treeOid = (
		await executeLocalRedeploymentFile(
			"git",
			[
				"--no-optional-locks",
				"--no-replace-objects",
				"-C",
				frozen.request.sourceCheckoutPath,
				"rev-parse",
				`${record.candidateSourceCommit}^{tree}`,
			],
			{ env: createCleanGitEnv() },
		)
	).stdout.trim();
	return {
		suite: "root-tests" as const,
		treeOid,
		finishedAtEpochMs: record.updatedAtEpochMs,
		digest: localRedeploymentSha256(JSON.stringify({ record, attempts })),
	};
}

/** 这里只核验来源和时序。发布范围仍由发起方按用户原话核实。 */
export function matchesRecoveryRequest(
	frozen: FrozenLocalRedeploymentRequest,
	message: UtteranceRecord,
	after: number,
	cause: "quality" | "cancelled_train_wait" = "quality",
) {
	const { owner, request } = frozen;
	const at = Date.parse(message.utteredAt ?? "");
	return (
		!!owner &&
		message.utteranceId === request.authorization.sourceReference &&
		message.kind === "typed" &&
		!message.supersededBy &&
		!message.spans.length &&
		(message.channel === "kanban_task_creation" ||
			message.channel === "kanban_page_message" ||
			(cause === "cancelled_train_wait" && message.channel === "terminal")) &&
		message.kanbanTask?.taskId === request.taskId &&
		message.kanbanTask.workspaceId === request.workspaceId &&
		message.kanbanTask.taskCreatedAt === owner.taskIncarnationCreatedAtEpochMs &&
		message.kanbanTask.conversationSessionId === owner.conversationSessionId &&
		message.nativeSessionId === owner.nativeSessionId &&
		at > after &&
		at <= Date.now() &&
		message.text === request.authorization.userRequestQuote &&
		message.textSha256 === localRedeploymentSha256(message.text)
	);
}

type ReadListener = () => Promise<{ processId: number; processStartTimeText: string } | null>;

/** 仅 missing 的自动跟进使用。任务号可复用，必须核对原来的创建时间和迁移状态。 */
export async function readRemovedFollowTime(
	failed: FrozenLocalRedeploymentRequest,
	producerRevokedAt: number,
	firstMissingAt: number,
	readListener: ReadListener,
) {
	const { workspaceId, taskId } = failed.request;
	const before = await readListener();
	if (!before) return null;
	const identity = await queryLocalRedeploymentRuntime(
		failed.request,
		"workUnit.resolveKanbanBoardCardIdentityByBareTaskId",
		undefined,
		{ bareTaskId: taskId },
	);
	if (!isDeepStrictEqual(before, await readListener())) return null;
	const candidates = resolveKanbanBoardCardIdentityByBareTaskIdResponseSchema
		.parse(identity)
		.kanbanBoardCardIdentityCandidates.filter(
			(entry) =>
				entry.kanbanBoardCard.workspaceId === workspaceId ||
				entry.canonicalKanbanBoardCard?.workspaceId === workspaceId ||
				entry.workspaceIdsUsedByTaskIncarnation?.includes(workspaceId),
		);
	const old = candidates[0];
	if (
		!failed.owner ||
		candidates.length !== 1 ||
		!old ||
		old.kanbanBoardCard.workspaceId !== workspaceId ||
		old.kanbanBoardCard.taskId !== taskId ||
		old.kanbanBoardCard.taskIncarnationCreatedAtEpochMs !== failed.owner.taskIncarnationCreatedAtEpochMs ||
		!isDeepStrictEqual(old.canonicalKanbanBoardCard, old.kanbanBoardCard) ||
		!isDeepStrictEqual(old.workspaceIdsUsedByTaskIncarnation, [workspaceId]) ||
		old.continuedOnOtherKanbanInstanceAfterPeerTaskRelease !== null ||
		!old.permanentlyRemovedFromBoardAt ||
		old.permanentlyRemovedFromBoardAt < producerRevokedAt ||
		// 首次缺卡巡检在异步读看板之前取时，不能把它当成永久删除的时间上界。
		old.permanentlyRemovedFromBoardAt > Date.now() ||
		firstMissingAt > Date.now()
	)
		return null;
	return old.permanentlyRemovedFromBoardAt;
}

async function observe(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	budget: LocalDeploymentTargetStageRecoveryBudget,
	readListener: ReadListener,
) {
	const { request } = frozen;
	const prior = budget.attempts.at(-1);
	const failure = budget.blockingFailure;
	if (
		!prior ||
		budget.stage !== stage ||
		failure?.classification !== "unclassified_failure" ||
		failure.logicalResource !== stage ||
		failure.sourcePath !== undefined ||
		!frozen.owner ||
		getRuntimeHomePath() !== request.runtimeIdentity.runtimeHomeDirectoryPath ||
		request.sourceValidationProfile === "fast_then_background" ||
		request.previousDeploymentExecution ||
		prior.executionId === request.executionId ||
		dirname(failure.originalErrorReference) !== join(prior.executionDirectory, "stage-failure-originals", stage) ||
		!isSharedValidationReceiptsEnabled()
	)
		return null;
	const old = prior.executionDirectory;
	if (
		old === (await realpath(directory)) ||
		old !== (await realpath(old)) ||
		!(await absent(join(directory, "local-deployment-execution.json"))) ||
		!(await absent(join(directory, "deployment-repair-continuation.json")))
	)
		return null;
	const originalFailure = z
		.object({
			stage: z.literal(stage),
			classification: z.literal(failure.classification),
			logicalResource: z.literal(stage),
			recoveryCondition: z.literal(failure.recoveryCondition),
			sourcePath: z.null(),
			error: z.string(),
		})
		.parse(await original(failure.originalErrorReference));
	const commandDir =
		/^LocalRedeploymentQualityFailure: 源码验证真实失败，读取 (.+\/source-validation-[a-f0-9-]{36})$/u.exec(
			originalFailure.error,
		)?.[1];
	const revocationPath = join(old, "redeployment-revocation.json");
	const revocation = !(await absent(revocationPath))
		? localRedeploymentRevocationSchema.parse(await original(revocationPath))
		: null;
	const waited = originalFailure.error === waitError;
	if (commandDir) {
		if (
			dirname(commandDir) !== join(old, "standard-command-originals") ||
			revocation?.executionId !== prior.executionId ||
			revocation.source !== "explicit_redeployment_cancel"
		)
			return null;
	} else if (
		(waited
			? !revocation
			: !/^LocalRedeploymentQualityFailure: 同一候选的完整列车 \S+ 失败，禁止发布$/u.test(originalFailure.error)) ||
		request.sourceValidationProfile !== "full_before_publication" ||
		(revocation &&
			(revocation.executionId !== prior.executionId || revocation.source !== "explicit_redeployment_cancel")) ||
		!(await absent(join(old, "local-deployment-execution-restriction.json"))) ||
		!(await absent(join(old, "deployment-repair-continuations")))
	)
		return null;
	if (
		(await readdir(join(old, "standard-command-originals"))).some((name) =>
			/^(?:production-build|promote-bound-candidate|handover-restart|published-runtime-abi)-/u.test(name),
		)
	)
		return null;
	for (const name of [
		"local-deployment-execution.json",
		"candidate-build-receipt.json",
		"publication-runtime-baseline.json",
		"stage-command-originals",
		"runtime-restart-acceptance.json",
		"before-publication",
	]) {
		if (!(await absent(join(old, name)))) return null;
	}
	for (const file of [
		"frozen-redeployment-request.json",
		"frozen-local-redeployment-executor.mjs",
		LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME,
	]) {
		await assertOriginal(join(old, file));
	}
	const failed = await readFrozenLocalRedeploymentRequest(old);
	const previous = failed.request;
	const permissionPath = join(old, sessionInterruptionAuthorizationFilename);
	if (!(await absent(permissionPath))) await assertOriginal(permissionPath);
	const oldPermission = await readLocalRedeploymentSessionInterruptionAuthorization(old, failed);
	const excluded = [
		previous.authorization.sourceReference.trim(),
		...(oldPermission ? [oldPermission.sourceReference] : []),
	];
	const interruption = await readLocalRedeploymentSessionInterruptionAuthorization(directory, frozen);
	if (interruption && excluded.includes(interruption.sourceReference)) return null;
	if (
		previous.executionId !== prior.executionId ||
		previous.workspaceId !== request.workspaceId ||
		previous.sourceValidationProfile === "fast_then_background" ||
		!isDeepStrictEqual(request.runtimeIdentity, previous.runtimeIdentity) ||
		request.distributionDirectoryPath !== previous.distributionDirectoryPath ||
		request.versionedRelease?.releaseRootDirectoryPath !== previous.versionedRelease?.releaseRootDirectoryPath ||
		!isDeepStrictEqual(request.serviceLaunch, previous.serviceLaunch) ||
		request.deploymentNodeBinaryPath !== previous.deploymentNodeBinaryPath ||
		!request.authorization.sourceReference.trim() ||
		!request.authorization.userRequestQuote.trim() ||
		excluded.includes(request.authorization.sourceReference.trim()) ||
		previous.candidateSourceCommit === request.candidateSourceCommit
	)
		return null;
	z.object({
		disposition: z.literal(waited ? "machine_evidence_pending" : "agent_review_ready"),
		deploymentExecutionId: z.literal(previous.executionId),
		requestSha256: z.literal(failed.requestSha256),
		error: z.literal(originalFailure.error),
	}).parse(await original(join(old, "owned-command-business-result.json")));
	const checkout = request.recoveryEvidenceCheckoutPath ?? request.sourceCheckoutPath;
	const common = resolveGitCommonDirectory(request.sourceCheckoutPath);
	if (
		(await realpath(checkout)) !== checkout ||
		resolveGitCommonDirectory(checkout) !== common ||
		(!(await absent(previous.sourceCheckoutPath)) &&
			resolveGitCommonDirectory(previous.sourceCheckoutPath) !== common)
	)
		return null;
	let check: Awaited<ReturnType<typeof readFailedCheck>>;
	let trainDigest: string | undefined;
	let removedFollow: { removedAt: number; producerRevokedAt: number; requestId: string } | undefined;
	if (commandDir && revocation) {
		check = await readFailedCheck(
			old,
			failed,
			common,
			commandDir,
			prior.reservedAtEpochMs,
			revocation.revokedAtEpochMs,
		);
	} else {
		if (!failed.owner || request.taskId === previous.taskId || (await absent(previous.sourceCheckoutPath)))
			return null;
		if (waited && (await observedTrainConflict(request.sourceCheckoutPath, "main", previous.candidateSourceCommit)))
			return null;
		const train = waited
			? await readAutomaticTrainWait(old, failed)
			: await readFailedAutomaticTrain(old, failed, failure.originalErrorReference);
		if (
			!train ||
			train.finishedAtEpochMs < prior.reservedAtEpochMs ||
			(revocation && revocation.revokedAtEpochMs < train.finishedAtEpochMs)
		)
			return null;
		const follow = (await readDeployFollowState(request.sourceCheckoutPath))?.lastRequest;
		const marker = await readPublicationMarkerForTarget(request.runtimeIdentity.runtimeHomeDirectoryPath);
		if (
			!marker ||
			!follow ||
			!follow.startedAt ||
			follow.taskId !== previous.taskId ||
			follow.workspaceId !== previous.workspaceId ||
			follow.target !== previous.candidateSourceCommit ||
			follow.predecessor !== marker.deployedSourceCommit ||
			follow.authorizationDigest !== followDigest(previous.authorization.userRequestQuote)
		)
			return null;
		if (waited && follow.outcome === "missing") {
			if (
				!revocation ||
				!follow.requestId ||
				!follow.firstMissingAt ||
				follow.firstMissingAt < follow.startedAt ||
				follow.requestedAt > failed.owner.taskIncarnationCreatedAtEpochMs ||
				follow.startedAt < failed.owner.taskIncarnationCreatedAtEpochMs ||
				follow.startedAt > prior.reservedAtEpochMs ||
				frozen.owner.nativeSessionId === failed.owner.nativeSessionId
			)
				return null;
			const { board } = await loadPersistedWorkspaceStateById(previous.workspaceId);
			if (board.columns.some((column) => column.cards.some((card) => card.id === previous.taskId))) return null;
			const removedAt = await readRemovedFollowTime(
				failed,
				revocation.revokedAtEpochMs,
				follow.firstMissingAt,
				readListener,
			);
			if (!removedAt) return null;
			removedFollow = { removedAt, producerRevokedAt: revocation.revokedAtEpochMs, requestId: follow.requestId };
		} else if (
			waited ? follow.outcome !== "paused" && follow.outcome !== "started" : follow.outcome !== "execution_failed"
		) {
			return null;
		}
		if (
			!(await confirmedExit(old, failed, train.finishedAtEpochMs, removedFollow ?? (waited ? "command" : undefined)))
		)
			return null;
		const index = await loadUtteranceIndex(createRecordsStorage(resolveUserIntentRecordsRootDirectory()));
		if (
			index.unreadableLineCount ||
			!index.utterances.some((message) =>
				matchesRecoveryRequest(
					frozen,
					message,
					removedFollow?.removedAt ?? train.finishedAtEpochMs,
					waited ? "cancelled_train_wait" : "quality",
				),
			)
		)
			return null;
		trainDigest = train.digest;
		check = train;
	}
	if (!check) return null;
	const commit = request.candidateSourceCommit;
	const git = async (...args: string[]) =>
		(
			await executeLocalRedeploymentFile(
				"git",
				["--no-optional-locks", "--no-replace-objects", "-C", checkout, ...args],
				{ env: createCleanGitEnv() },
			)
		).stdout.trim();
	if (
		(await git("rev-parse", "HEAD")) !== commit ||
		(await git("rev-parse", `${previous.candidateSourceCommit}^{tree}`)) !== check.treeOid
	)
		return null;
	await git("merge-base", "--is-ancestor", previous.candidateSourceCommit, commit);
	// 准备入口已刷新远端引用。独立观察只读该证明，正式派发另在锁外刷新。
	const ref = await publicMainRef(request.sourceCheckoutPath);
	if (ref) {
		await publicDestination(request.sourceCheckoutPath, ref);
		await git("merge-base", "--is-ancestor", commit, ref);
	}
	if (trainDigest && !ref) return null;
	// 监督者会继承旧服务的发布目录和启动参数。按根测试实际运行环境核验，保留未知测试开关。
	const env = rootTestExecutionEnvironment();
	const snapshot = captureCleanCandidateTreeSnapshot(checkout, commit, env);
	if (snapshot.treeOid === check.treeOid || snapshot.treeOid !== (await git("rev-parse", `${commit}^{tree}`)))
		return null;
	const options = {
		repositoryPath: checkout,
		commitRef: commit,
		env,
		precomputedSnapshot: snapshot,
		suiteScope: check.suite,
	};
	if (!evaluateSharedValidationReceiptSafetyGate(options).allowed) return null;
	// 只跳过已核验但不属于完整列车的绿灯。跨作用域的更新红灯、同刻红灯和损坏记录仍阻断。
	// 占用等待没有任何质量结论。允许后继列车在等待期间已经启动，但整趟必须在阻塞后通过。
	const acceptedByTrain = await completedTrainChecks(
		checkout,
		commit,
		snapshot.treeOid,
		check.suite,
		true,
		waited ? { commit: previous.candidateSourceCommit, endedAt: check.finishedAtEpochMs } : undefined,
	);
	const scopes: ValidationSubtreeScope[] =
		check.suite === "web:test" ? ["web-ui-subtree", "full-tree"] : ["full-tree"];
	let receipt: SharedValidationReceipt | undefined;
	let failedThrough = Number.NEGATIVE_INFINITY;
	for (const subtreeScope of scopes) {
		const latest = await lookupLatestConclusiveSharedValidationReceipt({
			...options,
			subtreeScope,
			acceptPassedReceipt: (match) => {
				const { receipt } = match;
				// 失败后重新验证，列车签发或明确复用。合入时可能重写 SHA，按对应检查的内容指纹核验。
				return (
					acceptedByTrain(match) &&
					(waited || Date.parse(receipt.startedAtIso) > check.finishedAtEpochMs) &&
					Date.parse(receipt.startedAtIso) <= Date.parse(receipt.concludedAtIso) &&
					receipt.commitSha !== previous.candidateSourceCommit &&
					receipt.treeOid !== check.treeOid &&
					receipt.treeOid === receipt.subtreeFingerprint.treeOid &&
					receipt.contentManifestSha256 === receipt.subtreeFingerprint.contentManifestSha256 &&
					(receipt.commitSha !== commit ||
						(receipt.treeOid === snapshot.treeOid &&
							receipt.contentManifestSha256 === snapshot.contentManifestSha256))
				);
			},
		});
		if (!latest) continue;
		if (latest.status === "corrupted") return null;
		if (latest.status === "failed") {
			if (latest.hasCorruptedNewerRecord) return null;
			failedThrough = Math.max(failedThrough, Date.parse(latest.receipt.concludedAtIso));
		} else if (!receipt || Date.parse(latest.match.receipt.concludedAtIso) > Date.parse(receipt.concludedAtIso)) {
			receipt = latest.match.receipt;
		}
	}
	if (!receipt || Date.parse(receipt.concludedAtIso) <= failedThrough) return null;
	if (!(await resolveLocalRedeploymentCurrentOwner(directory, frozen))) return null;
	return {
		excluded: excluded.map(localRedeploymentSha256),
		evidenceSha256: localRedeploymentSha256(
			JSON.stringify({
				...(trainDigest
					? { failedAutomaticTrain: failed.requestSha256, trainDigest }
					: { cancelledSourceFailure: failed.requestSha256 }),
				attempt: prior.attemptNumber,
				removedFollow,
				original: originalFailure.error,
				tree: snapshot.treeOid,
			}),
		),
	};
}

export async function observeCancelledQualityFailure(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	budget: LocalDeploymentTargetStageRecoveryBudget,
	readListener: ReadListener,
) {
	const observed = await observe(directory, frozen, budget, readListener).catch(() => null);
	if (!observed) return null;
	return {
		evidenceSha256: observed.evidenceSha256,
		recoveryEvidenceReady: true,
		// 观察命令仅序列化摘要和就绪状态。派发者在预算快照匹配后再次核实磁盘原件和归属。
		async revalidateEvidence() {
			const current = await readFrozenLocalRedeploymentRequest(directory);
			if (
				!isDeepStrictEqual(current, frozen) ||
				!isDeepStrictEqual(await observe(directory, current, budget, readListener).catch(() => null), observed)
			)
				return false;
			return excludeCancelledAuthorizationSources(directory, current, observed.excluded);
		},
	};
}
