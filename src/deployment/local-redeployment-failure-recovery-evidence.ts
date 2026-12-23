import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import {
	access,
	lstat,
	mkdir,
	readdir,
	readFile,
	readlink,
	realpath,
	rm,
	statfs,
	symlink,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { setTimeout as waitBetweenSourceStabilitySamples } from "node:timers/promises";
import { readRegisteredWorkspaceIdsForRawSnapshot, readRegisteredWorkspaceRawSnapshot } from "../state/workspace-state";
import { WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME } from "../state/workspace-state-snapshot-storage";
import { LOCAL_DEPLOYMENT_EXECUTION_RECORD_FILENAME } from "./local-deployment-execution";
import {
	LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER,
	localDeploymentCommandOriginalSchema,
	localDeploymentExecutionRecordSchema,
	localRedeploymentRevocationSchema,
} from "./local-deployment-execution-contract";
import type {
	LocalDeploymentBlockingFailure,
	LocalDeploymentRecoveryBudgetStage,
} from "./local-deployment-target-stage-recovery-budget";
import {
	observeLocalRedeploymentFilesystemEvidence,
	readLocalRedeploymentMachineEvidenceRequests,
} from "./local-redeployment-persistent-checks";
import {
	createBoundLocalRedeploymentSourceValidationArguments,
	executeLocalRedeploymentFile,
	type FrozenLocalRedeploymentRequest,
	LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME,
	LocalRedeploymentIdentityMismatch,
	localRedeploymentSha256,
	readFrozenLocalRedeploymentRequest,
	readLocalRedeploymentJson,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";
import {
	deploymentIdentityAction,
	publicationPredecessorAction,
	publicationPredecessorChanged,
} from "./local-redeployment-publication-predecessor";
import { backupLocalRedeploymentRuntimeState } from "./local-redeployment-state-preservation";

const copyValidationReceiptName = "backup-copy-identity-isolated-validation.json";

export async function classifyLocalRedeploymentStageFailure(
	directory: string,
	error: unknown,
	stage: LocalDeploymentRecoveryBudgetStage,
): Promise<LocalDeploymentBlockingFailure> {
	const fields =
		error instanceof Error
			? (error as NodeJS.ErrnoException & {
					dest?: string;
					sourceFingerprintBeforeCapture?: string;
					sourceFingerprintAfterCapture?: string;
					verificationCheckKey?: string;
				})
			: null;
	const sourcePath = fields?.path && resolve(fields.path) === fields.path ? fields.path : undefined;
	const sourceObservation = sourcePath ? await observeLocalRedeploymentFilesystemEvidence(sourcePath) : null;
	let destination = fields?.dest;
	if (!destination && sourcePath) {
		const frozen = (await readLocalRedeploymentJson(
			join(directory, "frozen-redeployment-request.json"),
		)) as FrozenLocalRedeploymentRequest | null;
		if (frozen) {
			const relativePath = relative(frozen.request.runtimeIdentity.runtimeHomeDirectoryPath, sourcePath);
			if (relativePath && !relativePath.startsWith(`..${sep}`) && !relativePath.startsWith(sep)) {
				const captures = join(directory, "runtime-state-backup-capture-attempts");
				for (const child of await readdir(captures).catch(() => [])) {
					const path = join(captures, child, relativePath);
					if (await lstat(path).catch(() => null)) {
						destination = path;
						break;
					}
				}
			}
		}
	}
	const destinationObservation = destination ? await observeLocalRedeploymentFilesystemEvidence(destination) : null;
	const before = fields?.sourceFingerprintBeforeCapture;
	const after = fields?.sourceFingerprintAfterCapture;
	const logicalAtomicResource = sourcePath?.match(/^(.*)\.tmp\.\d+\.\d+\.[a-f0-9-]{36}$/iu)?.[1];
	let classification: LocalDeploymentBlockingFailure["classification"] = "unclassified_failure";
	let logicalResource = sourcePath ?? stage;
	let recoveryCondition = "等待与绑定失败相关的隔离验证或等价证据；旧错误码本身不证明源竞争";
	if (fields?.code === "ENOENT" && logicalAtomicResource) {
		classification = "atomic_temporary_path_disappeared";
		logicalResource = logicalAtomicResource;
		recoveryCondition = "所属正式逻辑资源恢复可读，不等待旧随机临时文件重现";
	} else if (before && after && before !== after) {
		classification = "source_contention";
		recoveryCondition = "已证明竞争的逻辑资源连续采样稳定，且实际冻结执行器的对应隔离验证通过";
	} else if (
		destinationObservation &&
		JSON.stringify(sourceObservation) !== JSON.stringify(destinationObservation) &&
		fields?.code === "SOURCE_CONTENT_CHANGED_DURING_CAPTURE"
	) {
		classification = "copy_identity_mismatch";
		recoveryCondition = "实际冻结执行器的复制身份隔离回归通过；源稳定不能证明复制语义已修复";
	} else if (
		sourcePath &&
		[
			"ENOENT",
			"EACCES",
			"EPERM",
			"ENOSPC",
			"EROFS",
			"WORKSPACE_SNAPSHOT_UNAVAILABLE",
			"WORKSPACE_INDEX_UNAVAILABLE",
		].includes(fields?.code ?? "")
	) {
		classification = "filesystem_unavailable";
		recoveryCondition =
			fields?.code === "WORKSPACE_SNAPSHOT_UNAVAILABLE"
				? "已登记工作区的当前日志或原始投影通过只读一致性核验"
				: "当前逻辑资源的访问或空间条件恢复，不使用文件内容、时间或 nonce 刷新预算";
	} else if (error instanceof LocalRedeploymentIdentityMismatch) {
		// 其他阶段遗留的机器请求不能把身份冲突降为通用待证。
		recoveryCondition =
			error.message === publicationPredecessorChanged ? publicationPredecessorAction : deploymentIdentityAction;
	} else if (
		!sourcePath &&
		(fields?.verificationCheckKey || (await readLocalRedeploymentMachineEvidenceRequests(directory)).length)
	) {
		classification = "verification_evidence_pending";
		logicalResource = fields?.verificationCheckKey ?? stage;
		recoveryCondition = "原失败登记的核验条件或等价权威快照恢复";
	}
	const originalErrorReference = join(directory, "stage-failure-originals", stage, `${randomUUID()}.json`);
	await writeLocalRedeploymentJson(originalErrorReference, {
		stage,
		error: String(error),
		stack: fields?.stack ?? null,
		code: fields?.code ?? null,
		syscall: fields?.syscall ?? null,
		sourcePath: sourcePath ?? null,
		destination: destination ?? null,
		sourceObservation,
		destinationObservation,
		sourceFingerprintBeforeCapture: before ?? null,
		sourceFingerprintAfterCapture: after ?? null,
		classification,
		logicalResource,
		recoveryCondition,
	});
	return {
		classification,
		logicalResource,
		recoveryCondition,
		originalErrorReference,
		...(sourcePath ? { sourcePath, sourceObservationAfterFailure: sourceObservation } : {}),
		...(before ? { sourceObservationBeforeFailure: before } : {}),
	};
}

/** 直接调用当前冻结执行器载入的复制实现；不把后来安装版本的测试结果借给旧执行。 */
export async function validateFrozenLocalRedeploymentBackupCopyIdentity(directory: string): Promise<void> {
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	if (!process.argv[1] || localRedeploymentSha256(await readFile(process.argv[1])) !== frozen.executorSha256)
		throw new Error("复制回归必须由实际冻结执行器执行，不能借用当前安装版本");
	const nodeSha256 = localRedeploymentSha256(await readFile(frozen.request.deploymentNodeBinaryPath));
	const previous = (await readLocalRedeploymentJson(join(directory, copyValidationReceiptName))) as {
		executorSha256?: string;
		nodeSha256?: string;
	} | null;
	if (previous?.executorSha256 === frozen.executorSha256 && previous.nodeSha256 === nodeSha256) return;
	const workspace = join(directory, "recovery-validation-workspaces", `backup-copy-identity-${randomUUID()}`);
	const home = join(workspace, "isolated-runtime-home");
	const distribution = join(workspace, "isolated-distribution");
	const artifacts = join(workspace, "isolated-backup-artifacts");
	await mkdir(home, { recursive: true });
	await mkdir(distribution);
	await mkdir(artifacts);
	await writeFile(join(home, "COPYING"), "隔离复制验证正文");
	await symlink("COPYING", join(home, "LICENSE"));
	await symlink("missing-target", join(home, "dangling-link"));
	await writeFile(join(distribution, "COPYING"), "隔离回滚正文");
	await symlink("COPYING", join(distribution, "LICENSE"));
	let failure: string | null = null;
	try {
		await backupLocalRedeploymentRuntimeState(
			{
				...frozen.request,
				runtimeIdentity: { ...frozen.request.runtimeIdentity, runtimeHomeDirectoryPath: home },
				distributionDirectoryPath: distribution,
			},
			artifacts,
		);
		if (
			(await readlink(join(artifacts, "preserved-runtime-state/LICENSE"))) !== "COPYING" ||
			(await readlink(join(artifacts, "preserved-runtime-state/dangling-link"))) !== "missing-target" ||
			(await readlink(join(artifacts, "preserved-previous-distribution/LICENSE"))) !== "COPYING"
		)
			throw new Error("相对或悬空链接文本不一致");
		await rm(join(home, "COPYING"));
		await rm(join(distribution, "COPYING"));
		if (
			(await readFile(join(artifacts, "preserved-runtime-state/LICENSE"), "utf8")) !== "隔离复制验证正文" ||
			(await readFile(join(artifacts, "preserved-previous-distribution/LICENSE"), "utf8")) !== "隔离回滚正文"
		)
			throw new Error("副本仍依赖原始文件");
	} catch (error) {
		failure = String(error);
	}
	await writeLocalRedeploymentJson(join(directory, copyValidationReceiptName), {
		regressionKey: "frozen_executor_backup_copy_identity",
		executorSha256: frozen.executorSha256,
		nodeSha256,
		status: failure === null ? "passed" : "failed",
		failure,
		workspace,
	});
}

async function observeBoundProcessNotStarted(
	directory: string,
	failure: LocalDeploymentBlockingFailure,
): Promise<{ kind: "bound_command_not_started"; stage: string } | null> {
	if (
		existsSync(join(directory, "redeployment-revocation.json")) ||
		existsSync(join(directory, "local-deployment-execution-restriction.json"))
	)
		return null;
	const stage = LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER.find((item) => item === failure.logicalResource);
	if (!stage) return null;
	let record: ReturnType<typeof localDeploymentExecutionRecordSchema.parse>;
	try {
		record = localDeploymentExecutionRecordSchema.parse(
			JSON.parse(await readFile(join(directory, LOCAL_DEPLOYMENT_EXECUTION_RECORD_FILENAME), "utf8")),
		);
	} catch {
		return null;
	}
	const latestIntent = record.observations
		.filter((item) => item.stage === stage && item.kind === "command_execution_intent_persisted")
		.at(-1);
	if (!latestIntent) return null;
	const terminal = record.observations.find(
		(item) =>
			item.stage === stage &&
			item.attemptNumber === latestIntent.attemptNumber &&
			(item.kind === "command_not_started" || item.kind === "command_failed" || item.kind === "command_succeeded"),
	);
	if (terminal?.kind !== "command_not_started") return null;
	const originalPath = join(latestIntent.commandOutputDirectory, "command-result.json");
	if (existsSync(originalPath)) {
		try {
			const parsed = localDeploymentCommandOriginalSchema.safeParse(
				JSON.parse(await readFile(originalPath, "utf8")),
			);
			if (!parsed.success) return null;
			const original = parsed.data;
			const identity = original.attemptIdentity;
			const identityMatches = identity
				? identity.executionId === record.manifest.executionId &&
					identity.stage === stage &&
					identity.attemptNumber === latestIntent.attemptNumber &&
					identity.commandOutputDirectory === latestIntent.commandOutputDirectory
				: true;
			if (
				!identityMatches ||
				original.processWasStarted !== false ||
				original.processId !== null ||
				original.exitCode !== null
			)
				return null;
		} catch {
			return null;
		}
	}
	return { kind: "bound_command_not_started", stage };
}

export async function observeInterruptedLocalRedeploymentBackup(
	frozen: FrozenLocalRedeploymentRequest,
	failure: LocalDeploymentBlockingFailure | null | undefined,
) {
	if (failure?.classification !== "unclassified_failure" || failure.logicalResource !== "state_preservation")
		return null;
	const original = failure.originalErrorReference;
	const directory = dirname(dirname(dirname(original)));
	try {
		const interrupted = await readFrozenLocalRedeploymentRequest(directory);
		const { request } = interrupted;
		if (
			JSON.stringify(request.runtimeIdentity) !== JSON.stringify(frozen.request.runtimeIdentity) ||
			request.distributionDirectoryPath !== frozen.request.distributionDirectoryPath
		)
			return null;
		const record = localDeploymentExecutionRecordSchema.parse(
			await readLocalRedeploymentJson(join(directory, LOCAL_DEPLOYMENT_EXECUTION_RECORD_FILENAME)),
		);
		if (
			record.manifest.schemaVersion !== 2 ||
			record.manifest.executionId !== request.executionId ||
			record.manifest.redeploymentRequestSha256 !== interrupted.requestSha256
		)
			return null;
		const stage = "state_preservation";
		const intent = record.observations
			.filter(
				(observation) => observation.stage === stage && observation.kind === "command_execution_intent_persisted",
			)
			.at(-1);
		if (
			!intent ||
			intent.commandOutputDirectory !== original ||
			original !== join(directory, "stage-command-originals", stage, `attempt-${intent.attemptNumber}`) ||
			!record.observations.some(
				(observation) =>
					observation.stage === stage &&
					observation.attemptNumber === intent.attemptNumber &&
					observation.kind === "command_failed" &&
					observation.commandOutputDirectory === original,
			)
		)
			return null;
		const command = localDeploymentCommandOriginalSchema.parse(
			await readLocalRedeploymentJson(join(original, "command-result.json")),
		);
		const identity = command.attemptIdentity;
		if (
			!command.processWasStarted ||
			!command.processId ||
			command.exitCode !== null ||
			(command.signal !== "SIGTERM" && command.signal !== "SIGKILL") ||
			identity?.executionId !== request.executionId ||
			identity.stage !== stage ||
			identity.attemptNumber !== intent.attemptNumber ||
			identity.commandOutputDirectory !== original ||
			command.cwd !== record.manifest.sourceCheckoutPath ||
			command.cwd !== join(directory, "candidate-source-checkout") ||
			JSON.stringify(command.command) !==
				JSON.stringify([
					request.deploymentNodeBinaryPath,
					join(directory, "frozen-local-redeployment-executor.mjs"),
					"redeployment-stage",
					"--execution-directory",
					directory,
					"--stage",
					stage,
				])
		)
			return null;
		const checkpoints = join(directory, "runtime-backup-checkpoints");
		const names = await readdir(checkpoints).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return [];
			throw error;
		});
		const completed: Array<[string, string]> = [];
		for (const name of names.sort()) {
			if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
			const receipt = await readLocalRedeploymentJson(join(checkpoints, name));
			if (
				receipt &&
				typeof receipt === "object" &&
				"preservedFingerprint" in receipt &&
				typeof receipt.preservedFingerprint === "string" &&
				/^[a-f0-9]{64}$/u.test(receipt.preservedFingerprint)
			)
				completed.push([name, receipt.preservedFingerprint]);
		}
		return { directory, completed };
	} catch {
		return null;
	}
}

const sourceValidationCommandFailurePattern =
	/^(?:Error|LocalRedeploymentStandardCommandFailure): 标准部署命令未成功：source-validation；原件 (.*\/source-validation-[a-f0-9-]{36})$/u;
const interruptedSourceValidationSignals = new Set(["SIGKILL", "SIGTERM", "SIGINT"]);
const interruptedSourceValidationExitCodes = new Set([130, 137, 143, -2]);
const sourceValidationCheckKeySegmentPattern = /^[A-Za-z0-9_-]+$/u;
const sourceValidationAttemptNumberSegmentPattern = /^[1-9]\d*$/u;
const sourceValidationStopSkippedReason = "已收到 Stop，不启动后续检查";

interface SourceValidationCheckResultEntry {
	name?: unknown;
	checkKey?: unknown;
	launchToken?: unknown;
	status?: unknown;
	decision?: unknown;
	reason?: unknown;
	interrupted?: unknown;
	exitCode?: unknown;
	signal?: unknown;
	nativeSupervisionPath?: unknown;
	supervisorProcessId?: unknown;
	supervisorProcessStartIdentity?: unknown;
	childProcessId?: unknown;
	childProcessStartIdentity?: unknown;
}

interface SourceValidationNativeSupervisionRecord {
	launchToken?: unknown;
	status?: unknown;
	exitCode?: unknown;
	signal?: unknown;
	interrupted?: unknown;
	spawnError?: unknown;
	supervisorProcessId?: unknown;
	supervisorProcessStartIdentity?: unknown;
	childProcessId?: unknown;
	childProcessStartIdentity?: unknown;
	processGroupId?: unknown;
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function normalizeProcessStartIdentity(value: string): string {
	return value.trim().replace(/\s+/gu, " ");
}

function isNonNullJsonObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function isRecordedProcessDefinitelyExited(
	processId: unknown,
	expectedStartIdentity: unknown,
): Promise<boolean> {
	if (!isPositiveInteger(processId)) return false;
	try {
		process.kill(processId, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
	}
	if (typeof expectedStartIdentity !== "string" || !normalizeProcessStartIdentity(expectedStartIdentity)) return false;
	try {
		const observed = await executeLocalRedeploymentFile("ps", ["-p", String(processId), "-o", "lstart="], {
			timeout: 3_000,
			maxBuffer: 64 * 1024,
			env: { ...process.env, LC_ALL: "C", LANG: "C" },
		});
		const observedStart = normalizeProcessStartIdentity(observed.stdout);
		if (!observedStart) return false;
		return observedStart !== normalizeProcessStartIdentity(expectedStartIdentity);
	} catch {
		try {
			process.kill(processId, 0);
			return false;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ESRCH";
		}
	}
}

async function isOptionalRecordedProcessDefinitelyExited(
	processId: unknown,
	expectedStartIdentity: unknown,
): Promise<boolean> {
	if (processId === null || processId === undefined) return true;
	return isRecordedProcessDefinitelyExited(processId, expectedStartIdentity);
}

export function isRecordedProcessGroupDefinitelyExited(processGroupId: unknown): boolean {
	if (!isPositiveInteger(processGroupId)) return false;
	try {
		process.kill(-processGroupId, 0);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ESRCH";
	}
}

export async function isSourceValidationPreparationOwnerDefinitelyExited(
	canonicalSourceValidationDir: string,
): Promise<boolean> {
	const expectedOwnerPath = join(canonicalSourceValidationDir, "source-validation-preparation-owner.json");
	let canonicalOwnerPath: string;
	try {
		canonicalOwnerPath = await realpath(expectedOwnerPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		return false;
	}
	if (canonicalOwnerPath !== expectedOwnerPath) return false;
	const owner = (await readLocalRedeploymentJson(canonicalOwnerPath)) as {
		processId?: unknown;
		processStartIdentity?: unknown;
	} | null;
	if (!isNonNullJsonObject(owner)) return false;
	return isRecordedProcessDefinitelyExited(owner.processId, owner.processStartIdentity);
}

function isCompletedSupervisionAcceptableForRecovery(
	supervision: SourceValidationNativeSupervisionRecord,
	allowCompletedPass: boolean,
): boolean {
	if (supervision.spawnError !== undefined && supervision.spawnError !== null && supervision.spawnError !== "")
		return false;
	const passedExit =
		allowCompletedPass &&
		supervision.exitCode === 0 &&
		(supervision.signal === null || supervision.signal === undefined);
	const signalInterrupted =
		supervision.exitCode === null &&
		typeof supervision.signal === "string" &&
		interruptedSourceValidationSignals.has(supervision.signal);
	const exitCodeInterrupted =
		(supervision.signal === null || supervision.signal === undefined) &&
		typeof supervision.exitCode === "number" &&
		interruptedSourceValidationExitCodes.has(supervision.exitCode);
	return passedExit || signalInterrupted || exitCodeInterrupted;
}

async function isSourceValidationAttemptDefinitelyExited(
	attempt: SourceValidationCheckResultEntry,
	canonicalCommandOriginalsDir: string,
	options: { requireAttemptSupervisorProcessId: boolean; allowCompletedPass: boolean },
): Promise<boolean> {
	if (typeof attempt.checkKey !== "string" || !sourceValidationCheckKeySegmentPattern.test(attempt.checkKey))
		return false;
	if (typeof attempt.launchToken !== "string" || attempt.launchToken.length === 0) return false;
	if (options.requireAttemptSupervisorProcessId) {
		if (
			!(await isRecordedProcessDefinitelyExited(attempt.supervisorProcessId, attempt.supervisorProcessStartIdentity))
		)
			return false;
	} else if (attempt.supervisorProcessId !== null && attempt.supervisorProcessId !== undefined) {
		if (
			!(await isRecordedProcessDefinitelyExited(attempt.supervisorProcessId, attempt.supervisorProcessStartIdentity))
		)
			return false;
	}
	if (!(await isOptionalRecordedProcessDefinitelyExited(attempt.childProcessId, attempt.childProcessStartIdentity)))
		return false;
	if (typeof attempt.nativeSupervisionPath !== "string" || attempt.nativeSupervisionPath.length === 0) return false;
	const canonicalSupervisionPath = await realpath(attempt.nativeSupervisionPath);
	const relativeToOriginals = relative(canonicalCommandOriginalsDir, canonicalSupervisionPath);
	const pathSegments = relativeToOriginals.split(sep);
	if (
		pathSegments.length !== 3 ||
		pathSegments[0] !== attempt.checkKey ||
		!sourceValidationAttemptNumberSegmentPattern.test(pathSegments[1]) ||
		pathSegments[2] !== "native-supervision.json"
	)
		return false;
	const supervision = (await readLocalRedeploymentJson(
		canonicalSupervisionPath,
	)) as SourceValidationNativeSupervisionRecord | null;
	if (!isNonNullJsonObject(supervision) || supervision.launchToken !== attempt.launchToken) return false;
	if (
		supervision.status === "completed" &&
		!isCompletedSupervisionAcceptableForRecovery(supervision, options.allowCompletedPass)
	)
		return false;
	if (
		!(await isRecordedProcessDefinitelyExited(
			supervision.supervisorProcessId,
			supervision.supervisorProcessStartIdentity,
		))
	)
		return false;
	if (
		!(await isOptionalRecordedProcessDefinitelyExited(
			supervision.childProcessId,
			supervision.childProcessStartIdentity,
		))
	)
		return false;
	if (supervision.processGroupId !== null && supervision.processGroupId !== undefined) {
		if (!isRecordedProcessGroupDefinitelyExited(supervision.processGroupId)) return false;
	}
	if (supervision.status !== "completed" && supervision.processGroupId !== supervision.supervisorProcessId)
		return false;
	return true;
}

function isPassedSourceValidationCheckResult(entry: SourceValidationCheckResultEntry): boolean {
	if (entry.status === "failed" || entry.decision === "quality_validation_failed") return false;
	return entry.status === "passed" || (entry.status === undefined && entry.decision === "reused_source_evidence");
}

function isStopSkippedSourceValidationCheckResult(entry: SourceValidationCheckResultEntry): boolean {
	return (
		entry.status === undefined &&
		entry.decision === "machine_evidence_pending" &&
		entry.reason === sourceValidationStopSkippedReason &&
		entry.supervisorProcessId === undefined &&
		entry.childProcessId === undefined
	);
}

function isInterruptedSourceValidationCheckResult(entry: SourceValidationCheckResultEntry): boolean {
	if (
		entry.status !== "interrupted" ||
		entry.decision !== "machine_evidence_pending" ||
		typeof entry.checkKey !== "string" ||
		!sourceValidationCheckKeySegmentPattern.test(entry.checkKey) ||
		typeof entry.launchToken !== "string" ||
		entry.launchToken.length === 0
	)
		return false;
	const signalInterrupted =
		entry.interrupted === true &&
		entry.exitCode === null &&
		typeof entry.signal === "string" &&
		interruptedSourceValidationSignals.has(entry.signal);
	const exitCodeInterrupted =
		(entry.signal === null || entry.signal === undefined) &&
		typeof entry.exitCode === "number" &&
		interruptedSourceValidationExitCodes.has(entry.exitCode) &&
		(entry.interrupted === true ||
			(entry.interrupted === false && (entry.exitCode === 137 || entry.exitCode === 143)));
	return signalInterrupted || exitCodeInterrupted;
}

function readSingleCommandFlagValue(command: unknown[], flag: string): string | null {
	let matchedIndex = -1;
	for (let index = 2; index < command.length; index += 1) {
		if (command[index] === flag) {
			if (matchedIndex !== -1) return null;
			matchedIndex = index;
		}
	}
	if (matchedIndex === -1 || matchedIndex + 1 >= command.length) return null;
	const value = command[matchedIndex + 1];
	return typeof value === "string" && value.length > 0 ? value : null;
}

export function isBoundSourceValidationCommandOriginal(
	originalResult: { requestSha256?: unknown; command?: unknown; cwd?: unknown } | null,
	originalDirectory: string,
	canonicalOriginalDirectory: string,
	originalFrozen: FrozenLocalRedeploymentRequest,
): boolean {
	if (originalResult?.requestSha256 !== originalFrozen.requestSha256) return false;
	if (typeof originalResult.cwd !== "string") return false;
	const resolvedCwd = resolve(originalResult.cwd);
	const allowedCwds = new Set([
		resolve(join(originalDirectory, "candidate-source-checkout")),
		resolve(join(canonicalOriginalDirectory, "candidate-source-checkout")),
	]);
	if (!allowedCwds.has(resolvedCwd)) return false;
	if (!Array.isArray(originalResult.command) || originalResult.command.length < 4) return false;
	const command = originalResult.command;
	if (command[0] !== originalFrozen.request.deploymentNodeBinaryPath || typeof command[1] !== "string") return false;
	const allowedPreparerPaths = new Set([
		resolve(join(originalDirectory, LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME)),
		resolve(join(canonicalOriginalDirectory, LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME)),
	]);
	if (!allowedPreparerPaths.has(resolve(command[1]))) return false;
	if (
		readSingleCommandFlagValue(command, "--candidate-source-commit") !== originalFrozen.request.candidateSourceCommit
	)
		return false;
	const outputDir = readSingleCommandFlagValue(command, "--output-directory");
	if (!outputDir) return false;
	const allowedOutputDirs = new Set([
		resolve(join(originalDirectory, "source-validation")),
		resolve(join(canonicalOriginalDirectory, "source-validation")),
	]);
	return allowedOutputDirs.has(resolve(outputDir));
}

async function observeSourceValidationBudgetRecovery(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	failure: LocalDeploymentBlockingFailure,
): Promise<
	| { sourceValidationPreparerSha256: string }
	| {
			kind: "closed_interrupted_source_validation";
			cancelledExecutionId: string;
			cancelledAttemptDirectoryName: string;
	  }
	| null
> {
	try {
		const originalDirectory = dirname(dirname(dirname(failure.originalErrorReference)));
		const canonicalOriginalDirectory = await realpath(originalDirectory);
		const canonicalFailureOriginalPath = await realpath(failure.originalErrorReference);
		if (
			dirname(canonicalFailureOriginalPath) !==
			join(canonicalOriginalDirectory, "stage-failure-originals", "candidate_bootstrap")
		)
			return null;
		const original = (await readLocalRedeploymentJson(canonicalFailureOriginalPath)) as {
			stage?: string;
			error?: string;
		} | null;
		const originalAttemptPath = original?.error?.match(sourceValidationCommandFailurePattern)?.[1];
		if (original?.stage !== "candidate_bootstrap" || !originalAttemptPath) return null;
		const canonicalAttemptPath = await realpath(originalAttemptPath);
		if (dirname(canonicalAttemptPath) !== join(canonicalOriginalDirectory, "standard-command-originals")) return null;
		const originalFrozen = await readFrozenLocalRedeploymentRequest(canonicalOriginalDirectory);
		if (
			JSON.stringify(originalFrozen.request.runtimeIdentity) !== JSON.stringify(frozen.request.runtimeIdentity) ||
			originalFrozen.request.distributionDirectoryPath !== frozen.request.distributionDirectoryPath
		)
			return null;
		const [originalResultBytes, originalStdoutBytes] = await Promise.all([
			readFile(join(canonicalAttemptPath, "result.json")),
			readFile(join(canonicalAttemptPath, "stdout.txt")),
		]);
		const originalResult = JSON.parse(originalResultBytes.toString("utf8")) as {
			requestSha256?: unknown;
			command?: unknown;
			cwd?: unknown;
			exitCode?: unknown;
		} | null;
		if (
			!isBoundSourceValidationCommandOriginal(
				originalResult,
				originalDirectory,
				canonicalOriginalDirectory,
				originalFrozen,
			)
		)
			return null;
		const originalStdoutText = originalStdoutBytes.toString("utf8");
		let originalOutput: {
			ok?: unknown;
			status?: unknown;
			reason?: unknown;
			reportPath?: unknown;
			candidateSourceCommit?: unknown;
			treeOid?: unknown;
			unresolvedSourceValidationCheckCount?: unknown;
		} | null = null;
		if (originalStdoutText.trim().length > 0) {
			const parsedStdout = JSON.parse(originalStdoutText);
			if (!isNonNullJsonObject(parsedStdout)) return null;
			originalOutput = parsedStdout;
		}
		if (
			originalResult?.exitCode === 2 &&
			originalOutput?.status === "machine_evidence_pending" &&
			originalOutput.reason === "证据目录发现预算已用完"
		) {
			if (!frozen.sourceValidationPreparerSha256) return null;
			const result = await executeLocalRedeploymentFile(
				frozen.request.deploymentNodeBinaryPath,
				[
					...(await createBoundLocalRedeploymentSourceValidationArguments(directory, frozen)),
					"--observe-recovery-evidence",
				],
				{ timeout: 7_000, maxBuffer: 1024 * 1024 },
			);
			if (JSON.parse(result.stdout).sourceValidationDiscoveryCompleted === true)
				return { sourceValidationPreparerSha256: frozen.sourceValidationPreparerSha256 };
			return null;
		}
		if (
			(await realpath(directory)) === canonicalOriginalDirectory ||
			frozen.request.executionId === originalFrozen.request.executionId
		)
			return null;
		const expectedRevocationPath = join(canonicalOriginalDirectory, "redeployment-revocation.json");
		if ((await realpath(expectedRevocationPath)) !== expectedRevocationPath) return null;
		const revocation = localRedeploymentRevocationSchema.safeParse(
			await readLocalRedeploymentJson(expectedRevocationPath),
		);
		if (!revocation.success || revocation.data.executionId !== originalFrozen.request.executionId) return null;
		const canonicalSourceValidationDir = join(canonicalOriginalDirectory, "source-validation");
		let sourceValidationDirExists = true;
		try {
			if ((await realpath(canonicalSourceValidationDir)) !== canonicalSourceValidationDir) return null;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") sourceValidationDirExists = false;
			else return null;
		}
		const canonicalCommandOriginalsDir = join(canonicalSourceValidationDir, "source-validation-command-originals");
		if (
			sourceValidationDirExists &&
			!(await isSourceValidationPreparationOwnerDefinitelyExited(canonicalSourceValidationDir))
		)
			return null;
		const expectedStatePath = join(canonicalSourceValidationDir, "source-validation-execution-state.json");
		const expectedReportPath = join(canonicalSourceValidationDir, "source-validation-evidence-reuse-report.json");
		const readExecutionState = async (required: boolean) => {
			if (!sourceValidationDirExists) return required ? undefined : null;
			let canonicalStatePath: string;
			try {
				canonicalStatePath = await realpath(expectedStatePath);
			} catch (error) {
				if (!required && (error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
			if (canonicalStatePath !== expectedStatePath) return undefined;
			const parsed = (await readLocalRedeploymentJson(canonicalStatePath)) as {
				schemaVersion?: unknown;
				attempts?: SourceValidationCheckResultEntry[];
			} | null;
			if (!isNonNullJsonObject(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.attempts))
				return undefined;
			return parsed.attempts;
		};
		const closedProof = {
			kind: "closed_interrupted_source_validation" as const,
			cancelledExecutionId: originalFrozen.request.executionId,
			cancelledAttemptDirectoryName: basename(canonicalAttemptPath),
		};
		if (originalResult?.exitCode === null) {
			if (originalStdoutText.trim().length > 0) return null;
			const stateAttempts = await readExecutionState(false);
			if (stateAttempts === undefined) return null;
			if (stateAttempts) {
				for (const attempt of stateAttempts) {
					if (!isNonNullJsonObject(attempt)) return null;
					if (attempt.status === "passed") continue;
					if (attempt.status !== "running" && attempt.status !== "interrupted") return null;
					if (
						!(await isSourceValidationAttemptDefinitelyExited(attempt, canonicalCommandOriginalsDir, {
							requireAttemptSupervisorProcessId: false,
							allowCompletedPass: attempt.status === "running",
						}))
					)
						return null;
				}
			}
			if (sourceValidationDirExists) {
				try {
					const canonicalReportPath = await realpath(expectedReportPath);
					if (canonicalReportPath !== expectedReportPath) return null;
					const report = (await readLocalRedeploymentJson(canonicalReportPath)) as {
						status?: unknown;
						sourceValidationCheckResults?: SourceValidationCheckResultEntry[];
					} | null;
					if (!isNonNullJsonObject(report)) return null;
					if (
						report.status === "quality_validation_failed" ||
						(Array.isArray(report.sourceValidationCheckResults) &&
							report.sourceValidationCheckResults.some(
								(entry) =>
									!isNonNullJsonObject(entry) ||
									entry.status === "failed" ||
									entry.decision === "quality_validation_failed",
							))
					)
						return null;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
				}
			}
			return closedProof;
		}
		if (
			!sourceValidationDirExists ||
			originalResult?.exitCode !== 2 ||
			originalOutput?.ok !== false ||
			originalOutput.status !== "machine_evidence_pending" ||
			typeof originalOutput.reportPath !== "string" ||
			(originalOutput.candidateSourceCommit !== undefined &&
				originalOutput.candidateSourceCommit !== originalFrozen.request.candidateSourceCommit)
		)
			return null;
		if (
			(await realpath(originalOutput.reportPath)) !== expectedReportPath ||
			(await realpath(
				join(originalDirectory, "source-validation", "source-validation-evidence-reuse-report.json"),
			)) !== expectedReportPath
		)
			return null;
		const stateAttempts = await readExecutionState(true);
		if (!stateAttempts) return null;
		for (const attempt of stateAttempts) {
			if (!isNonNullJsonObject(attempt)) return null;
			if (attempt.status === "passed") continue;
			if (attempt.status !== "interrupted") return null;
			if (
				!(await isSourceValidationAttemptDefinitelyExited(attempt, canonicalCommandOriginalsDir, {
					requireAttemptSupervisorProcessId: false,
					allowCompletedPass: false,
				}))
			)
				return null;
		}
		const report = (await readLocalRedeploymentJson(expectedReportPath)) as {
			kind?: unknown;
			status?: unknown;
			candidateSourceCommit?: unknown;
			treeOid?: unknown;
			sourceCheckoutPath?: unknown;
			sourceValidationCheckResults?: SourceValidationCheckResultEntry[];
		} | null;
		if (
			!isNonNullJsonObject(report) ||
			report.kind !== "local-deployment-source-validation-evidence-reuse" ||
			report.status !== "machine_evidence_pending" ||
			report.candidateSourceCommit !== originalFrozen.request.candidateSourceCommit ||
			(typeof originalOutput.treeOid === "string" && report.treeOid !== originalOutput.treeOid) ||
			(typeof report.sourceCheckoutPath === "string" &&
				resolve(report.sourceCheckoutPath) !==
					resolve(join(canonicalOriginalDirectory, "candidate-source-checkout")) &&
				resolve(report.sourceCheckoutPath) !== resolve(originalResult.cwd as string)) ||
			!Array.isArray(report.sourceValidationCheckResults)
		)
			return null;
		if (
			report.sourceValidationCheckResults.some(
				(entry) =>
					!isNonNullJsonObject(entry) ||
					entry.status === "failed" ||
					entry.decision === "quality_validation_failed",
			)
		)
			return null;
		const unresolved = report.sourceValidationCheckResults.filter(
			(entry) => !isPassedSourceValidationCheckResult(entry),
		);
		if (
			typeof originalOutput.unresolvedSourceValidationCheckCount === "number" &&
			unresolved.length !== originalOutput.unresolvedSourceValidationCheckCount
		)
			return null;
		if (unresolved.length === 0) {
			const hasValidationPlan = readSingleCommandFlagValue(originalResult.command as unknown[], "--validation-plan");
			if (!hasValidationPlan || originalOutput.unresolvedSourceValidationCheckCount !== 0) return null;
			return closedProof;
		}
		for (const entry of unresolved) {
			if (isStopSkippedSourceValidationCheckResult(entry)) continue;
			if (!isInterruptedSourceValidationCheckResult(entry)) return null;
			const matchingStateAttempt = stateAttempts.find(
				(attempt) =>
					attempt.checkKey === entry.checkKey &&
					attempt.launchToken === entry.launchToken &&
					attempt.status === "interrupted",
			);
			if (!matchingStateAttempt) return null;
			if (
				!(await isSourceValidationAttemptDefinitelyExited(entry, canonicalCommandOriginalsDir, {
					requireAttemptSupervisorProcessId: true,
					allowCompletedPass: false,
				}))
			)
				return null;
		}
		return closedProof;
	} catch {
		/* 缺少原件、校验失败或旧中断进程仍存活时不消费重试资格。 */
	}
	return null;
}

export async function observeLocalRedeploymentBlockingFailureRecovery(
	directory: string,
	failure: LocalDeploymentBlockingFailure,
): Promise<{ evidenceSha256: string; recoveryEvidenceReady: boolean }> {
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	let proof: unknown = null;
	if (
		["copy_identity_mismatch", "source_contention", "unclassified_failure"].includes(failure.classification) &&
		failure.sourcePath
	) {
		const validation = (await readLocalRedeploymentJson(join(directory, copyValidationReceiptName))) as {
			status?: string;
			executorSha256?: string;
			nodeSha256?: string;
			regressionKey?: string;
		} | null;
		if (
			validation?.status === "passed" &&
			validation.executorSha256 === frozen.executorSha256 &&
			validation.nodeSha256 === localRedeploymentSha256(await readFile(frozen.request.deploymentNodeBinaryPath)) &&
			validation.regressionKey === "frozen_executor_backup_copy_identity"
		) {
			if (failure.classification === "source_contention") {
				const first = await observeLocalRedeploymentFilesystemEvidence(failure.sourcePath);
				await waitBetweenSourceStabilitySamples(500);
				const second = await observeLocalRedeploymentFilesystemEvidence(failure.sourcePath);
				if (
					JSON.stringify(first) === JSON.stringify(second) &&
					first &&
					typeof first === "object" &&
					"kind" in first &&
					first.kind !== "unavailable" &&
					!("sha256" in first && first.sha256 === "content_exceeds_observation_budget")
				)
					proof = { regression: validation.regressionKey, executorSha256: frozen.executorSha256, source: first };
			} else proof = { regression: validation.regressionKey, executorSha256: frozen.executorSha256 };
		}
	} else if (
		failure.classification === "atomic_temporary_path_disappeared" ||
		failure.classification === "filesystem_unavailable"
	) {
		try {
			const path = failure.logicalResource;
			const original = (await readLocalRedeploymentJson(failure.originalErrorReference)) as {
				stage?: LocalDeploymentRecoveryBudgetStage;
				code?: string;
				syscall?: string;
				sourcePath?: string;
			} | null;
			if (failure.classification === "filesystem_unavailable" && original?.code === "ENOSPC") {
				const filesystem = await statfs(dirname(path));
				if (filesystem.bavail * filesystem.bsize < 16 * 1024 * 1024) throw new Error("相关文件系统空间仍不足");
				await access(dirname(path), constants.W_OK);
				proof = { logicalResource: dirname(path), sufficientSpaceAvailable: true };
			}
			if (
				failure.classification === "filesystem_unavailable" &&
				(original?.code === "EROFS" || /write|mkdir|rename|unlink/iu.test(original?.syscall ?? ""))
			) {
				await access(dirname(path), constants.W_OK);
				proof = { logicalResource: dirname(path), writable: true };
			}
			if (!proof) {
				const runtimeHome = resolve(frozen.request.runtimeIdentity.runtimeHomeDirectoryPath);
				const [workspaceRoot, workspaceId, filename, ...extraPath] = relative(runtimeHome, path).split(sep);
				if (
					original?.stage === "state_preservation" &&
					original.code === "WORKSPACE_INDEX_UNAVAILABLE" &&
					path === join(runtimeHome, "workspaces", "index.json")
				) {
					await readRegisteredWorkspaceIdsForRawSnapshot(runtimeHome, { requireExistingIndex: true });
					proof = { logicalResource: path, workspaceRegistrationInventoryReadable: true };
				} else if (
					original?.stage === "state_preservation" &&
					original.syscall === "lstat_workspace_directory" &&
					workspaceRoot === "workspaces" &&
					workspaceId &&
					filename === undefined
				) {
					const snapshot = await readRegisteredWorkspaceRawSnapshot(runtimeHome, workspaceId);
					if (snapshot.kind !== "uninitialized")
						proof = { logicalResource: path, currentWorkspaceSnapshotVerified: true };
				} else if (
					original?.stage === "state_preservation" &&
					original.sourcePath === path &&
					workspaceRoot === "workspaces" &&
					filename === WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME &&
					extraPath.length === 0
				) {
					const snapshot = await readRegisteredWorkspaceRawSnapshot(runtimeHome, workspaceId);
					if (
						snapshot.commitId !== null ||
						(snapshot.kind === "legacy" && original.code === "WORKSPACE_SNAPSHOT_UNAVAILABLE")
					)
						proof = { logicalResource: path, currentWorkspaceSnapshotVerified: true };
				} else if (
					original?.stage === "state_preservation" &&
					original?.code === "ENOENT" &&
					original.sourcePath === path &&
					dirname(resolve(path)) === runtimeHome &&
					!(await readdir(runtimeHome)).includes(relative(runtimeHome, resolve(path)))
				) {
					proof = { logicalResource: path, absentFromRuntimeHomeInventory: true };
				} else {
					const metadata = await lstat(path);
					if (metadata.isFile() || metadata.isDirectory()) await access(path, constants.R_OK);
					else if (metadata.isSymbolicLink()) await readlink(path);
					proof = {
						logicalResource: path,
						kind: metadata.isFile() ? "file" : metadata.isDirectory() ? "directory" : "symbolic_link",
						readable: true,
					};
				}
			}
		} catch {
			/* 观察失败保持未知，不消费预算。 */
		}
	}
	if (!proof && failure.classification === "unclassified_failure" && !failure.sourcePath)
		proof =
			failure.logicalResource === "candidate_bootstrap"
				? await observeSourceValidationBudgetRecovery(directory, frozen, failure)
				: await observeBoundProcessNotStarted(directory, failure);
	if (!proof) {
		const interrupted = await observeInterruptedLocalRedeploymentBackup(frozen, failure);
		if (interrupted) proof = { kind: "bound_interrupted_backup", completed: interrupted.completed };
	}
	const originalFailureDirectory = dirname(dirname(dirname(failure.originalErrorReference)));
	const backupProgress = failure.originalErrorReference.startsWith(
		join(originalFailureDirectory, "stage-failure-originals", "state_preservation") + sep,
	)
		? ((await readLocalRedeploymentJson(join(originalFailureDirectory, "runtime-state-backup-progress.json")).catch(
				() => null,
			)) as {
				pendingEntries?: Array<{ resource?: string; code?: string }>;
			} | null)
		: null;
	const runtimeHome = resolve(frozen.request.runtimeIdentity.runtimeHomeDirectoryPath);
	const recoveryResources = await Promise.all(
		(backupProgress?.pendingEntries ?? []).map(async ({ resource, code }) => {
			if (
				!resource ||
				resource === failure.logicalResource ||
				resolve(resource) !== resource ||
				!resource.startsWith(runtimeHome + sep)
			)
				return null;
			try {
				const [root, workspaceId, filename, ...extra] = relative(runtimeHome, resource).split(sep);
				if (code === "WORKSPACE_INDEX_UNAVAILABLE" && resource === join(runtimeHome, "workspaces", "index.json")) {
					await readRegisteredWorkspaceIdsForRawSnapshot(runtimeHome, { requireExistingIndex: true });
					return resource;
				}
				if (
					code === "WORKSPACE_SNAPSHOT_UNAVAILABLE" &&
					root === "workspaces" &&
					(filename === WORKSPACE_STATE_SNAPSHOT_COMMIT_FILENAME || filename === undefined) &&
					extra.length === 0
				) {
					const snapshot = await readRegisteredWorkspaceRawSnapshot(runtimeHome, workspaceId);
					return snapshot.kind !== "uninitialized" ? resource : null;
				}
				if ((code === "ENOENT" || code === "EACCES" || code === "EPERM") && (await lstat(resource)).isFile()) {
					await access(resource, constants.R_OK);
					return resource;
				}
			} catch {
				/* 其余未恢复资源继续等待。 */
			}
			return null;
		}),
	);
	const recoveredIndependentResources = [...new Set(recoveryResources.filter((path) => path !== null))].sort();
	return {
		evidenceSha256: localRedeploymentSha256(
			JSON.stringify({
				classification: failure.classification,
				logicalResource: failure.logicalResource,
				proof,
				...(recoveredIndependentResources.length ? { recoveredIndependentResources } : {}),
			}),
		),
		recoveryEvidenceReady: proof !== null || recoveredIndependentResources.length > 0,
	};
}
