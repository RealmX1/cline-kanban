import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type {
	InjectionLedgerTerminalDeliveryReceipt,
	RuntimeTaskChatSendResponse,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { isAgentAwaitingModalUserDecision, resolveSessionFacets } from "../core/session-activity";
import type { TaskChatDeliveryWriteValidator } from "../core/task-chat-delivery-write-validation";
import {
	type TaskCommandExecutionAdoptExistingSupervisorRequest,
	type TaskCommandExecutionIdentityRequest,
	type TaskCommandExecutionRecord,
	type TaskCommandExecutionRecoveryObservationRegistrationRequest,
	type TaskCommandExecutionSpecification,
	type TaskCommandExecutionStartRequest,
	taskCommandExecutionAdoptExistingSupervisorRequestSchema,
	taskCommandExecutionRecoveryObservationRegistrationRequestSchema,
	taskCommandExecutionStartRequestSchema,
} from "../core/task-command-execution-contract";
import {
	KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV,
	KANBAN_TASK_INBOX_DIR_ENV,
	KANBAN_TASK_OUTBOX_DIR_ENV,
} from "../file-exchange/file-exchange-contract";
import { ensureTaskFileExchangeDirectories } from "../file-exchange/file-exchange-storage-paths";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	getThisRuntimeProcessInstanceId,
	readRuntimeProcessInstanceLiveness,
} from "../state/runtime-process-instance-heartbeat-registry";
import { ensureTaskScratchDirectory, KANBAN_TASK_SCRATCH_DIR_ENV } from "../workspace/task-scratch-directory";
import { readOnlyTaskCommandExecutionRecoveryEvidenceObservation } from "./read-only-task-command-execution-recovery-evidence-observation";
import {
	assertTaskCommandContinuationNoticeStillEligible,
	formatTaskCommandContinuationNotice,
	hasBackgroundTaskCommandPresentation,
	readEligibleTaskCommandContinuationNotices,
} from "./task-command-execution-continuation-notices";
import { recoverOwnedCommandPostProcessExitCleanup } from "./task-command-execution-post-process-exit-cleanup";
import {
	mutateTaskCommandExecutions,
	readTaskCommandExecutions,
	readTaskCommandExecutionsForObservation,
	taskCommandExecutionArtifactDirectory,
} from "./task-command-execution-store";
import {
	cancelOwnedCommandProcesses,
	inspectOwnedCommandSupervisor,
	launchOwnedCommandSupervisor,
	readOwnedCommandCancellationEvidenceFingerprint,
} from "./task-command-execution-supervisor";

export interface TaskCommandExecutionOwner {
	isNativeInputSubmissionBusy?: boolean;
	taskId: string;
	taskIncarnationCreatedAtEpochMs: number;
	conversationSessionId: string;
	nativeSessionId: string | null;
	worktreePath: string;
	summary: RuntimeTaskSessionSummary | null;
}
export interface TaskCommandExecutionDependencies {
	readOwner: (
		workspaceId: string,
		taskId: string,
		execution?: TaskCommandExecutionRecord,
		observationOnly?: boolean,
	) => Promise<TaskCommandExecutionOwner | null>;
	park: (record: TaskCommandExecutionRecord) => Promise<boolean>;
	onOwnedBackgroundWorkWaitingProjectionChanged?: (workspaceId: string, taskId: string) => void;
	unpark: (record: TaskCommandExecutionRecord) => Promise<void>;
	deliver: (
		record: TaskCommandExecutionRecord,
		validate: TaskChatDeliveryWriteValidator,
		settled: (receipt: InjectionLedgerTerminalDeliveryReceipt) => Promise<boolean>,
	) => Promise<RuntimeTaskChatSendResponse>;
	reconcileDelivery: (
		record: TaskCommandExecutionRecord,
	) => Promise<"native_accepted" | "known_not_submitted" | "unknown">;
	readReadinessTimeoutObservedAtEpochMs?: (record: TaskCommandExecutionRecord) => Promise<number | null>;
	readDeliveryRecoveryEvidenceSha256?: (
		record: TaskCommandExecutionRecord,
		purpose: "reconcile_submission" | "retry_before_write",
	) => Promise<string>;
	readCancellationRecoveryEvidenceSha256?: (record: TaskCommandExecutionRecord) => Promise<string>;
	listWorkspaceIds: () => Promise<string[]>;
	warn: (message: string) => void;
	launch?: (record: TaskCommandExecutionRecord, validate: () => Promise<void>) => Promise<void>;
	cancel?: (record: TaskCommandExecutionRecord) => Promise<Record<string, unknown>>;
	inspectWorker?: (record: TaskCommandExecutionRecord) => Promise<"running" | "exited" | "not_started" | "unknown">;
}
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function clampedMaximumUnchangedRetries(recovery: Record<string, unknown> | null): number {
	const declared = recovery?.maximum_unchanged_retries;
	return typeof declared === "number" ? Math.max(0, Math.min(3, Math.floor(declared))) : 1;
}

function semanticResumeAttemptLimit(
	includesEvidenceTransitionLaunch: boolean,
	maximumUnchangedRetries: number,
): number {
	// 证据变化本身占一次派发；基线锚定只计随后的未变化重试。两者都随当前上限重算，并受三次总上限约束。
	return includesEvidenceTransitionLaunch ? Math.min(3, 1 + maximumUnchangedRetries) : maximumUnchangedRetries;
}

function recoveryObservationConfigurationToken(record: TaskCommandExecutionRecord): string {
	const registration = record.recoveryEvidenceObservationRegistration;
	return JSON.stringify({
		registrationId: registration?.registrationId ?? null,
		command: registration?.command ?? record.specification.readOnlyRecoveryEvidenceObservationCommand ?? null,
		mode: registration?.mode ?? record.specification.recoveryEvidenceObservationMode ?? null,
	});
}

function canonicalTaskCommandExecutionMaterialJson(specification: TaskCommandExecutionSpecification): string {
	const material: Record<string, unknown> = {
		command: specification.command,
		resumeCommand: specification.resumeCommand,
		resumeCommandPreservesBusinessSingleFlight: specification.resumeCommandPreservesBusinessSingleFlight,
	};
	if (specification.supervisorMaintainsSemanticRecovery !== undefined)
		material.supervisorMaintainsSemanticRecovery = specification.supervisorMaintainsSemanticRecovery;
	if (specification.beforeSupervisorRecoveryDispatchValidationCommand !== undefined)
		material.beforeSupervisorRecoveryDispatchValidationCommand =
			specification.beforeSupervisorRecoveryDispatchValidationCommand;
	if (specification.ownerSessionInterruptPolicy !== "cancel_execution")
		material.ownerSessionInterruptPolicy = specification.ownerSessionInterruptPolicy;
	if (specification.continuationNoticesFile !== undefined)
		material.continuationNoticesFile = specification.continuationNoticesFile;
	if (specification.producerExecutionRevocationFile !== undefined)
		material.producerExecutionRevocationFile = specification.producerExecutionRevocationFile;
	if (specification.cancelCommand !== undefined) material.cancelCommand = specification.cancelCommand;
	if (specification.postProcessExitCleanupCommand !== undefined)
		material.postProcessExitCleanupCommand = specification.postProcessExitCleanupCommand;
	material.workingDirectory = specification.workingDirectory;
	material.resultFile = specification.resultFile;
	material.materialSha256 = specification.materialSha256;
	material.label = specification.label;
	material.recoveryEvidencePaths = specification.recoveryEvidencePaths;
	if (specification.readOnlyRecoveryEvidenceObservationCommand !== undefined)
		material.readOnlyRecoveryEvidenceObservationCommand = specification.readOnlyRecoveryEvidenceObservationCommand;
	if (specification.recoveryEvidenceObservationMode !== undefined)
		material.recoveryEvidenceObservationMode = specification.recoveryEvidenceObservationMode;
	return JSON.stringify(material);
}
interface TaskCommandExecutionRevocationRequest {
	source: string;
	scope: string;
	requestBasis: string;
}

async function producerExecutionRevocationExists(record: TaskCommandExecutionRecord): Promise<boolean> {
	if (!record.specification.producerExecutionRevocationFile) return false;
	try {
		await stat(record.specification.producerExecutionRevocationFile);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function readExecutionRevocationIntent(
	record: TaskCommandExecutionRecord,
): Promise<{ executionId: string; revokedAtEpochMs: number } | null> {
	try {
		const intent: unknown = JSON.parse(await readFile(record.revocationFile, "utf8"));
		if (
			!intent ||
			typeof intent !== "object" ||
			!("executionId" in intent) ||
			intent.executionId !== record.executionId ||
			!("revokedAtEpochMs" in intent) ||
			typeof intent.revokedAtEpochMs !== "number"
		)
			throw new Error("所属执行撤销原件身份不匹配");
		return { executionId: record.executionId, revokedAtEpochMs: intent.revokedAtEpochMs };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

async function resolveCanonicalResultFilePath(resultFile: string): Promise<string> {
	try {
		return await realpath(resultFile);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		const parent = dirname(resultFile);
		if (parent === resultFile) throw error;
		return join(await resolveCanonicalResultFilePath(parent), basename(resultFile));
	}
}

export function createTaskCommandExecutionService(deps: TaskCommandExecutionDependencies) {
	let stopped = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const activeSweeps = new Set<string>();
	const cancellationPassiveObservationNotBeforeBySweepKey = new Map<string, number>();
	const activeReadOnlyRecoveryEvidenceObservationControllers = new Map<string, AbortController>();
	const executionIdsWithInitialDispatchInProgress = new Set<string>();
	const originatingSessionKeysWithExecutionSweepInProgress = new Set<string>();
	const update = async (
		workspaceId: string,
		executionId: string,
		change: (record: TaskCommandExecutionRecord) => TaskCommandExecutionRecord,
	) => {
		const result = await mutateTaskCommandExecutions(workspaceId, (records) => {
			const current = records.find((record) => record.executionId === executionId);
			if (!current) throw new Error("所属执行记录不存在");
			const changed = change(current);
			if (isDeepStrictEqual(current, changed))
				return { records: null, result: { record: current, projectionChanged: false } };
			const next = { ...changed, updatedAtEpochMs: Date.now() };
			const projectionChanged =
				current.parkOwned !== next.parkOwned ||
				(current.parkOwned &&
					(current.launchState !== next.launchState ||
						current.businessDisposition !== next.businessDisposition)) ||
				current.revokedAtEpochMs !== next.revokedAtEpochMs ||
				(current.businessDisposition !== "cancelled" && next.businessDisposition === "cancelled") ||
				(current.resultDelivery?.state !== "native_accepted" && next.resultDelivery?.state === "native_accepted");
			return {
				records: records.map((record) => (record === current ? next : record)),
				result: { record: next, projectionChanged },
			};
		});
		if (result.projectionChanged)
			deps.onOwnedBackgroundWorkWaitingProjectionChanged?.(workspaceId, result.record.taskId);
		return result.record;
	};
	const inspect = async (
		workspaceId: string,
		identity: TaskCommandExecutionIdentityRequest,
		observationOnly = false,
	) => {
		const record = (
			await (observationOnly ? readTaskCommandExecutionsForObservation : readTaskCommandExecutions)(workspaceId)
		).find((item) => item.executionId === identity.executionId && item.taskId === identity.taskId);
		if (!record) throw new Error("所属执行与任务身份不匹配");
		return record;
	};
	const assertOwnership = async (record: TaskCommandExecutionRecord, forDelivery = false, observationOnly = false) => {
		const current = await inspect(record.workspaceId, record, observationOnly);
		if ((await readExecutionRevocationIntent(current)) || (await producerExecutionRevocationExists(current)))
			throw new Error("所属执行已有持久撤销意图");
		if (
			current.revokedAtEpochMs !== null ||
			current.custodianRuntimeProcessInstanceId !== getThisRuntimeProcessInstanceId()
		)
			throw new Error("所属执行已撤销或托管者已变化");
		const owner = await deps.readOwner(record.workspaceId, record.taskId, record, observationOnly);
		if (!owner || owner.taskIncarnationCreatedAtEpochMs !== record.taskIncarnationCreatedAtEpochMs)
			throw new Error("原任务 incarnation 尚未核实");
		const metadata = await stat(owner.worktreePath);
		if (
			(await realpath(owner.worktreePath)) !== record.worktreeIdentity.realPath ||
			metadata.birthtimeMs !== record.worktreeIdentity.createdAtEpochMs ||
			metadata.ino !== record.worktreeIdentity.inode ||
			metadata.dev !== record.worktreeIdentity.device
		)
			throw new Error("所属工作树实体已变化");
		if (
			(forDelivery || record.requiresOriginatingSessionBinding) &&
			(!owner.summary ||
				owner.conversationSessionId !== record.originatingConversationSessionId ||
				owner.nativeSessionId !== record.originatingNativeSessionId ||
				(record.requiresOriginatingSessionBinding &&
					(owner.summary.runtimeSessionIncarnationId ?? null) !== record.originatingRuntimeSessionIncarnationId))
		)
			throw new Error("原主会话身份尚未核实");
		if (forDelivery && owner.isNativeInputSubmissionBusy)
			throw new Error("原生会话仍有在途输入请求，等待实际可写状态");
		if (
			forDelivery &&
			owner.summary &&
			(isAgentAwaitingModalUserDecision(resolveSessionFacets(owner.summary)) ||
				owner.summary.taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover)
		)
			throw new Error("原主会话正在等待用户决策");
		if (forDelivery && owner.summary) {
			const park = owner.summary.awaitingDispatchedBackgroundWork;
			// 结果归属由执行记录核验；其他所属等待不能互相阻挡，自身等待也可能已被接受回执解除。
			if (park && (park.hasUnownedBackgroundWorkWait || !park.owningCommandExecutionIds))
				throw new Error("人工后台等待尚未解除");
		}
		const latest = await inspect(record.workspaceId, record, observationOnly);
		if (
			latest.revokedAtEpochMs !== null ||
			latest.custodianRuntimeProcessInstanceId !== getThisRuntimeProcessInstanceId() ||
			(await readExecutionRevocationIntent(latest)) ||
			(await producerExecutionRevocationExists(latest))
		)
			throw new Error("异步核验期间所属执行已撤销或托管权变化");
		return latest;
	};
	const registerRecoveryEvidenceObservation = async (
		workspaceId: string,
		raw: TaskCommandExecutionRecoveryObservationRegistrationRequest,
	) => {
		const input = taskCommandExecutionRecoveryObservationRegistrationRequestSchema.parse(raw);
		const registered = await inspect(workspaceId, input);
		return lockedFileSystem.withLock({ path: registered.revocationFile }, async () => {
			const record = await assertOwnership(registered);
			if (record.materialSha256 !== input.expectedMaterialSha256)
				throw new Error("观察器登记必须绑定原执行材料摘要");
			const registrationId = sha256(JSON.stringify(input));
			if (record.recoveryEvidenceObservationRegistration) {
				if (record.recoveryEvidenceObservationRegistration.registrationId !== registrationId)
					throw new Error("已追加的观察器不能替换；保留原登记与撤销历史");
				return record;
			}
			if (record.specification.readOnlyRecoveryEvidenceObservationCommand)
				throw new Error("原执行已冻结观察器；不能借追加登记替换");
			await assertOwnership(record);
			return update(workspaceId, record.executionId, (value) => ({
				...value,
				recoveryEvidenceObservationRegistration: {
					registrationId,
					boundMaterialSha256: input.expectedMaterialSha256,
					command: input.command,
					mode: input.mode,
					registeredAtEpochMs: Date.now(),
					previousRecoveryEvidenceSha256: value.lastRecoveryEvidenceSha256,
					previousContinuationRequestId:
						typeof value.recovery?.continuation_request_id === "string"
							? value.recovery.continuation_request_id
							: null,
				},
				lastRecoveryEvidenceSha256: null,
				recoveryEvidenceObservationStatus: "unknown",
			}));
		});
	};
	const releaseOwnedWait = async (record: TaskCommandExecutionRecord) => {
		await deps.unpark(record);
		return update(record.workspaceId, record.executionId, (value) => ({ ...value, parkOwned: false }));
	};
	const readDeliveryRecoveryEvidenceSha256 = async (
		record: TaskCommandExecutionRecord,
		purpose: "reconcile_submission" | "retry_before_write",
		owner: TaskCommandExecutionOwner | null,
	) => {
		const park = owner?.summary?.awaitingDispatchedBackgroundWork;
		return sha256(
			JSON.stringify({
				nativeEvidence:
					(await deps.readDeliveryRecoveryEvidenceSha256?.(record, purpose)) ?? record.originatingNativeSessionId,
				// 自身 park 的重建、时间戳与标签不代表可写状态改变，不能补发已消耗的预算。
				otherOwningCommandExecutionIds: (park?.owningCommandExecutionIds ?? [])
					.filter((id) => id !== record.executionId)
					.sort(),
				hasUnownedBackgroundWorkWait: Boolean(
					park && (park.hasUnownedBackgroundWorkWait || !park.owningCommandExecutionIds),
				),
				isNativeInputSubmissionBusy: owner?.isNativeInputSubmissionBusy ?? false,
			}),
		);
	};
	const retainOwnedWait = async (record: TaskCommandExecutionRecord) => {
		if (await hasBackgroundTaskCommandPresentation(record)) return;
		const current = await inspect(record.workspaceId, record);
		if (
			stopped ||
			current.revokedAtEpochMs !== null ||
			current.resultDelivery?.state === "native_accepted" ||
			current.custodianRuntimeProcessInstanceId !== getThisRuntimeProcessInstanceId() ||
			(await readExecutionRevocationIntent(current)) ||
			(await producerExecutionRevocationExists(current))
		)
			return;
		const parkOwned = await deps.park(current);
		const latest = await update(record.workspaceId, record.executionId, (value) =>
			value.revokedAtEpochMs !== null ? value : { ...value, parkOwned: parkOwned || value.parkOwned },
		);
		if (
			latest.revokedAtEpochMs !== null ||
			(await readExecutionRevocationIntent(latest)) ||
			(await producerExecutionRevocationExists(latest))
		)
			await releaseOwnedWait(latest);
	};
	const launch = async (
		record: TaskCommandExecutionRecord,
		recoveryAuthorization?: "producer_single_flight",
		recoveryEvidenceSha256?: string,
	) => {
		const expectedLaunchAttemptCount = record.launchAttemptCount;
		await lockedFileSystem.withLock(
			{
				path: join(
					taskCommandExecutionArtifactDirectory(record.workspaceId, record.executionId),
					"execution-dispatch",
				),
			},
			async () => {
				record = await assertOwnership(record);
				if (record.launchAttemptCount !== expectedLaunchAttemptCount) return;
				let unprovenSupervisorResume = false;
				if (record.launchState !== "registered") {
					const worker = await (deps.inspectWorker ?? inspectOwnedCommandSupervisor)(record);
					if (worker === "running") return;
					if (worker === "unknown") {
						if (
							recoveryAuthorization !== "producer_single_flight" ||
							!record.specification.resumeCommandPreservesBusinessSingleFlight ||
							record.launchAttemptCount === 0 ||
							(record.unprovenSupervisorRecoveryObservation?.unprovenSingleFlightResumeAttemptCount ?? 0) >= 1
						)
							return;
						unprovenSupervisorResume = true;
					}
				}
				const current = await update(record.workspaceId, record.executionId, (value) => {
					if (
						value.revokedAtEpochMs !== null ||
						value.custodianRuntimeProcessInstanceId !== getThisRuntimeProcessInstanceId()
					)
						throw new Error("派发前已撤销或托管权变化");
					return {
						...value,
						...(recoveryEvidenceSha256 === undefined
							? {}
							: {
									lastRecoveryEvidenceSha256: recoveryEvidenceSha256,
									unchangedRecoveryAttemptCount:
										value.lastRecoveryEvidenceSha256 !== recoveryEvidenceSha256
											? 0
											: value.unchangedRecoveryAttemptCount + 1,
									nextRecoveryAtEpochMs: Date.now() + 30_000,
									...(value.recoveryEvidenceAttemptBudgets?.[recoveryEvidenceSha256]
										? {
												recoveryEvidenceAttemptBudgets: {
													...value.recoveryEvidenceAttemptBudgets,
													[recoveryEvidenceSha256]: {
														...value.recoveryEvidenceAttemptBudgets[recoveryEvidenceSha256],
														resumeAttemptsUsed:
															value.recoveryEvidenceAttemptBudgets[recoveryEvidenceSha256]
																.resumeAttemptsUsed + 1,
													},
												},
											}
										: {}),
								}),
						launchState: "launching",
						launchAttemptCount: value.launchAttemptCount + 1,
						previousLaunchNonces:
							value.launchAttemptCount > 0
								? [...value.previousLaunchNonces, value.launchNonce]
								: value.previousLaunchNonces,
						launchNonce: value.launchAttemptCount > 0 ? randomUUID() : value.launchNonce,
						unprovenSupervisorRecoveryObservation:
							unprovenSupervisorResume && value.unprovenSupervisorRecoveryObservation
								? {
										...value.unprovenSupervisorRecoveryObservation,
										unprovenSingleFlightResumeAttemptCount:
											value.unprovenSupervisorRecoveryObservation.unprovenSingleFlightResumeAttemptCount + 1,
										recoveryAction: "await_process_or_native_evidence",
									}
								: value.unprovenSupervisorRecoveryObservation,
					};
				});
				try {
					if (deps.launch) {
						await deps.launch(current, async () => {
							await assertOwnership(current);
						});
					} else {
						const scratchDirectoryPath = await ensureTaskScratchDirectory({
							workspaceId: current.workspaceId,
							taskId: current.taskId,
						}).catch(() => null);
						const fileExchangeDirs = await ensureTaskFileExchangeDirectories({
							workspaceId: current.workspaceId,
							taskId: current.taskId,
						}).catch(() => null);
						const commandEnv: Record<string, string> = {
							...(scratchDirectoryPath ? { [KANBAN_TASK_SCRATCH_DIR_ENV]: scratchDirectoryPath } : {}),
							...(fileExchangeDirs
								? {
										[KANBAN_TASK_INBOX_DIR_ENV]: fileExchangeDirs.inboxDir,
										[KANBAN_TASK_OUTBOX_DIR_ENV]: fileExchangeDirs.outboxDir,
										[KANBAN_TASK_CROSS_TASK_HANDOFF_ARTIFACT_DIRECTORY_ENV]: fileExchangeDirs.outboxDir,
									}
								: {}),
						};
						await launchOwnedCommandSupervisor(
							current,
							async () => {
								await assertOwnership(current);
							},
							Object.keys(commandEnv).length > 0 ? { environment: commandEnv } : undefined,
						);
					}
				} catch (error) {
					await update(record.workspaceId, record.executionId, (value) =>
						value.launchNonce === current.launchNonce && value.revokedAtEpochMs === null
							? { ...value, launchState: "unknown" }
							: value,
					);
					throw error;
				}
				await update(record.workspaceId, record.executionId, (value) =>
					value.revokedAtEpochMs === null ? { ...value, launchState: "running" } : value,
				);
			},
		);
	};
	const registerAndStartOrAdopt = async (
		workspaceId: string,
		raw: TaskCommandExecutionStartRequest,
		adoption?: TaskCommandExecutionAdoptExistingSupervisorRequest,
	) => {
		const input = taskCommandExecutionStartRequestSchema.parse(raw);
		const owner = await deps.readOwner(workspaceId, input.taskId);
		if (!owner?.summary || !owner.nativeSessionId) throw new Error("无法取得任务及原主会话身份");
		const originatingNativeSessionId = input.expectedOwner?.nativeSessionId ?? owner.nativeSessionId;
		const originatingRuntimeSessionIncarnationId = input.expectedOwner
			? input.expectedOwner.runtimeSessionIncarnationId
			: (owner.summary.runtimeSessionIncarnationId ?? null);
		const originatingConversationSessionId =
			input.expectedOwner?.conversationSessionId ?? owner.conversationSessionId;
		const taskIncarnationCreatedAtEpochMs =
			input.expectedOwner?.taskIncarnationCreatedAtEpochMs ?? owner.taskIncarnationCreatedAtEpochMs;
		if (
			!isAbsolute(input.specification.workingDirectory) ||
			!isAbsolute(input.specification.resultFile) ||
			(input.specification.continuationNoticesFile !== undefined &&
				!isAbsolute(input.specification.continuationNoticesFile)) ||
			(input.specification.producerExecutionRevocationFile !== undefined &&
				!isAbsolute(input.specification.producerExecutionRevocationFile)) ||
			(await realpath(input.specification.workingDirectory)) !== (await realpath(owner.worktreePath))
		)
			throw new Error("命令工作目录必须是所属任务工作树，结果路径须为绝对路径");
		const metadata = await stat(owner.worktreePath);
		const worktreeRealPath = await realpath(owner.worktreePath);
		let adoptedWorkerState: "running" | "exited" | null = null;
		const assertExpectedOwner = async () => {
			const expected = input.expectedOwner;
			if (!expected) return;
			const currentOwner = await deps.readOwner(workspaceId, input.taskId);
			if (!currentOwner?.summary) throw new Error("冻结所属会话身份尚未核实");
			const currentMetadata = await stat(currentOwner.worktreePath);
			if (
				expected.taskIncarnationCreatedAtEpochMs !== currentOwner.taskIncarnationCreatedAtEpochMs ||
				expected.conversationSessionId !== currentOwner.conversationSessionId ||
				expected.nativeSessionId !== currentOwner.nativeSessionId ||
				expected.runtimeSessionIncarnationId !== (currentOwner.summary.runtimeSessionIncarnationId ?? null) ||
				expected.worktreeIdentity.realPath !== (await realpath(currentOwner.worktreePath)) ||
				expected.worktreeIdentity.device !== currentMetadata.dev ||
				expected.worktreeIdentity.inode !== currentMetadata.ino ||
				expected.worktreeIdentity.createdAtEpochMs !== currentMetadata.birthtimeMs
			)
				throw new Error("冻结执行的原任务、会话或工作树实体不匹配");
		};
		await assertExpectedOwner();
		if (adoption) {
			const directory = taskCommandExecutionArtifactDirectory(workspaceId, adoption.executionId);
			const materials = await readFile(join(directory, `launch-materials-${adoption.launchNonce}.json`), "utf8");
			const launch = JSON.parse(materials) as {
				executionId?: string;
				launchNonce?: string;
				command?: string[];
				workingDirectory?: string;
				revocationFile?: string;
			};
			if (
				sha256(materials) !== adoption.launchMaterialsSha256 ||
				launch.executionId !== adoption.executionId ||
				launch.launchNonce !== adoption.launchNonce ||
				JSON.stringify(launch.command) !== JSON.stringify(input.specification.command) ||
				launch.workingDirectory !== input.specification.workingDirectory ||
				launch.revocationFile !== join(directory, "execution-revocation.json") ||
				existsSync(launch.revocationFile) ||
				(input.specification.producerExecutionRevocationFile &&
					existsSync(input.specification.producerExecutionRevocationFile))
			)
				throw new Error("既有监督启动材料、命令或撤销身份不匹配");
			const state = await inspectOwnedCommandSupervisor({ workspaceId, ...adoption });
			if (state !== "running" && state !== "exited") throw new Error("既有监督进程原生身份尚未核实，保留待接回");
			adoptedWorkerState = state;
		}
		const canonicalMaterialSha256 = sha256(canonicalTaskCommandExecutionMaterialJson(input.specification));
		const parsedMaterialSha256 = sha256(JSON.stringify(input.specification));
		const registered = await mutateTaskCommandExecutions(workspaceId, async (records) => {
			await assertExpectedOwner();
			const existing = records.find(
				(item) => item.taskId === input.taskId && item.idempotencyKey === input.idempotencyKey,
			);
			if (existing) {
				const sameMaterial =
					existing.materialSha256 === canonicalMaterialSha256 || existing.materialSha256 === parsedMaterialSha256;
				if (
					!sameMaterial ||
					(adoption &&
						(existing.executionId !== adoption.executionId ||
							existing.launchNonce !== adoption.launchNonce ||
							existing.revokedAtEpochMs !== null)) ||
					existing.taskIncarnationCreatedAtEpochMs !== taskIncarnationCreatedAtEpochMs ||
					existing.originatingNativeSessionId !== originatingNativeSessionId ||
					(input.expectedOwner &&
						(existing.originatingConversationSessionId !== originatingConversationSessionId ||
							existing.originatingRuntimeSessionIncarnationId !== originatingRuntimeSessionIncarnationId))
				)
					throw new Error("幂等键已用于不同材料或任务 incarnation");
				return { records, result: { record: existing, newlyRegistered: false } };
			}
			const executionId = adoption?.executionId ?? randomUUID();
			if (records.some((record) => record.executionId === executionId))
				throw new Error("监督执行身份已被其他归属登记");
			const canonicalResultFilePath = await resolveCanonicalResultFilePath(input.specification.resultFile);
			const registeredResultFilePaths = await Promise.all(
				records.map((value) => resolveCanonicalResultFilePath(value.specification.resultFile)),
			);
			if (
				(!adoption && existsSync(canonicalResultFilePath)) ||
				registeredResultFilePaths.includes(canonicalResultFilePath)
			)
				throw new Error("新执行必须使用尚未存在且未被其他执行使用的唯一结果路径");
			const record: TaskCommandExecutionRecord = {
				executionId,
				workspaceId,
				taskId: input.taskId,
				taskIncarnationCreatedAtEpochMs,
				originatingConversationSessionId,
				originatingNativeSessionId,
				originatingRuntimeSessionIncarnationId,
				requiresOriginatingSessionBinding: !!input.expectedOwner,
				worktreeIdentity: input.expectedOwner?.worktreeIdentity ?? {
					realPath: worktreeRealPath,
					device: metadata.dev,
					inode: metadata.ino,
					createdAtEpochMs: metadata.birthtimeMs,
				},
				idempotencyKey: input.idempotencyKey,
				materialSha256: canonicalMaterialSha256,
				specification: { ...input.specification, resultFile: canonicalResultFilePath },
				custodianRuntimeProcessInstanceId: getThisRuntimeProcessInstanceId(),
				createdAtEpochMs: Date.now(),
				updatedAtEpochMs: Date.now(),
				launchState: adoptedWorkerState ?? "registered",
				launchAttemptCount: adoption ? 1 : 0,
				launchNonce: adoption?.launchNonce ?? randomUUID(),
				previousLaunchNonces: [],
				unprovenSupervisorRecoveryObservation: null,
				revocationFile: join(
					taskCommandExecutionArtifactDirectory(workspaceId, executionId),
					"execution-revocation.json",
				),
				revokedAtEpochMs: null,
				revokedLaunchAttemptCount: null,
				revokedResultWriteAttemptCount: null,
				businessDisposition: null,
				progress: null,
				recovery: null,
				lastRecoveryEvidenceSha256: null,
				unchangedRecoveryAttemptCount: 0,
				nextRecoveryAtEpochMs: null,
				parkOwned: false,
				logicalResultCount: 0,
				resultDelivery: null,
				resultDeliveryHistory: [],
				cancellationObservation: null,
			};
			return { records: [...records, record], result: { record, newlyRegistered: true } };
		});
		if (registered.newlyRegistered) {
			executionIdsWithInitialDispatchInProgress.add(registered.record.executionId);
			try {
				await mkdir(taskCommandExecutionArtifactDirectory(workspaceId, registered.record.executionId), {
					recursive: true,
				});
				await retainOwnedWait(registered.record);
				if (!adoption) await launch(registered.record);
			} catch (error) {
				await update(workspaceId, registered.record.executionId, (record) =>
					record.revokedAtEpochMs === null ? { ...record, launchState: "unknown" } : record,
				);
				throw error;
			} finally {
				executionIdsWithInitialDispatchInProgress.delete(registered.record.executionId);
			}
		}
		return inspect(workspaceId, registered.record);
	};
	const start = (workspaceId: string, input: TaskCommandExecutionStartRequest) =>
		registerAndStartOrAdopt(workspaceId, input);
	const adoptExistingSupervisor = (workspaceId: string, raw: TaskCommandExecutionAdoptExistingSupervisorRequest) => {
		const input = taskCommandExecutionAdoptExistingSupervisorRequestSchema.parse(raw);
		return lockedFileSystem.withLock(
			{
				path: join(
					taskCommandExecutionArtifactDirectory(workspaceId, input.executionId),
					"execution-revocation.json",
				),
			},
			async () => registerAndStartOrAdopt(workspaceId, input, input),
		);
	};
	const cancel = async (
		workspaceId: string,
		identity: TaskCommandExecutionIdentityRequest,
		request: TaskCommandExecutionRevocationRequest = {
			source: "explicit_command_execution_cancel",
			scope: "command_execution",
			requestBasis: "显式 command-execution cancel 请求",
		},
	) => {
		let record = await inspect(workspaceId, identity);
		const intent = await lockedFileSystem.withLock({ path: record.revocationFile }, async () => {
			const priorIntent = await readExecutionRevocationIntent(record);
			const intent = priorIntent ?? {
				executionId: record.executionId,
				revokedAtEpochMs: record.revokedAtEpochMs ?? Date.now(),
				...request,
			};
			if (!priorIntent)
				await lockedFileSystem.writeJsonFileAtomic(record.revocationFile, intent, { durable: true, lock: null });
			return intent;
		});
		if (!intent) return record;
		activeReadOnlyRecoveryEvidenceObservationControllers.get(`${workspaceId}/${record.executionId}`)?.abort();
		record = await update(workspaceId, record.executionId, (value) => ({
			...value,
			revokedAtEpochMs: value.revokedAtEpochMs ?? intent.revokedAtEpochMs,
			revokedLaunchAttemptCount: value.revokedLaunchAttemptCount ?? value.launchAttemptCount,
			revokedResultWriteAttemptCount:
				value.revokedResultWriteAttemptCount ?? value.resultDelivery?.attemptCount ?? 0,
			businessDisposition: "cancelled",
		}));
		const observation = await (deps.cancel ?? cancelOwnedCommandProcesses)(record);
		await releaseOwnedWait(record);
		return update(workspaceId, record.executionId, (value) =>
			value.launchNonce !== record.launchNonce ||
			!isDeepStrictEqual(value.cancellationObservation, record.cancellationObservation)
				? value
				: { ...value, cancellationObservation: observation },
		);
	};
	const cancelForTask = async (workspaceId: string, taskId: string, ownerSessionInterrupt = false) => {
		const root = dirname(taskCommandExecutionArtifactDirectory(workspaceId, "directory-sentinel"));
		const pendingDirectories = await readdir(root).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		});
		for (const executionId of pendingDirectories) {
			if (!/^[a-f0-9-]{36}$/u.test(executionId)) continue;
			try {
				const pending = taskCommandExecutionAdoptExistingSupervisorRequestSchema.parse(
					JSON.parse(await readFile(join(root, executionId, "pending-existing-supervisor-adoption.json"), "utf8")),
				);
				if (
					pending.executionId !== executionId ||
					(pending.taskId !== taskId && pending.expectedOwner.conversationSessionId !== taskId) ||
					(ownerSessionInterrupt && pending.specification.ownerSessionInterruptPolicy === "preserve_execution")
				)
					continue;
				const revocationFile = join(root, executionId, "execution-revocation.json");
				await lockedFileSystem.writeJsonFileAtomic(
					revocationFile,
					{ executionId, revokedAtEpochMs: Date.now(), source: "explicit_stop_of_pending_independent_supervisor" },
					{ durable: true },
				);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT")
					deps.warn(`待接回监督取消待证 executionId=${executionId} reason=${String(error)}`);
			}
		}
		const records = (await readTaskCommandExecutions(workspaceId)).filter(
			(record) =>
				record.revokedAtEpochMs === null &&
				(record.taskId === taskId || record.originatingConversationSessionId === taskId) &&
				(!ownerSessionInterrupt || record.specification.ownerSessionInterruptPolicy === "cancel_execution"),
		);
		const request = ownerSessionInterrupt
			? {
					source: "owner_session_current_turn_interrupt",
					scope: "command_execution",
					requestBasis: "所属执行声明主会话回合打断时取消后台工作",
				}
			: {
					source: "explicit_task_session_stop",
					scope: "task_owned_command_executions",
					requestBasis: "明确的任务会话停止操作，覆盖其所属执行",
				};
		await Promise.all(
			records.map(async (record) => {
				await lockedFileSystem.withLock({ path: record.revocationFile }, async () => {
					if (!(await readExecutionRevocationIntent(record)))
						await lockedFileSystem.writeJsonFileAtomic(
							record.revocationFile,
							{ executionId: record.executionId, revokedAtEpochMs: Date.now(), ...request },
							{ durable: true, lock: null },
						);
				});
			}),
		);
		await Promise.all(records.map((record) => cancel(workspaceId, record, request)));
	};
	const sweepExecution = async (workspaceId: string, executionId: string) => {
		const sweepKey = `${workspaceId}/${executionId}`;
		if (stopped || activeSweeps.has(sweepKey)) return;
		activeSweeps.add(sweepKey);
		let acquiredOriginatingSessionSweepKey: string | null = null;
		try {
			const initialRecord = (await readTaskCommandExecutionsForObservation(workspaceId)).find(
				(item) => item.executionId === executionId,
			);
			if (!initialRecord) return;
			let record: TaskCommandExecutionRecord = initialRecord;
			if (record.specification.postProcessExitCleanupCommand) {
				try {
					await recoverOwnedCommandPostProcessExitCleanup(record);
				} catch (error) {
					deps.warn(`退出后清理待证 executionId=${executionId} reason=${String(error)}`);
				}
			}
			const originatingConversationSessionSweepKey = `${workspaceId}/${record.originatingConversationSessionId}`;
			if (
				executionIdsWithInitialDispatchInProgress.has(executionId) ||
				originatingSessionKeysWithExecutionSweepInProgress.has(originatingConversationSessionSweepKey)
			)
				return;
			originatingSessionKeysWithExecutionSweepInProgress.add(originatingConversationSessionSweepKey);
			acquiredOriginatingSessionSweepKey = originatingConversationSessionSweepKey;
			if (record.revokedAtEpochMs === null && (await producerExecutionRevocationExists(record))) {
				await cancel(workspaceId, record, {
					source: "producer_execution_revocation_evidence_file",
					scope: "command_execution",
					requestBasis: `生产方声明的持久撤销原件已出现：${record.specification.producerExecutionRevocationFile}`,
				});
				return;
			}
			if (record.revokedAtEpochMs === null && (await readExecutionRevocationIntent(record))) {
				await cancel(workspaceId, record);
				return;
			}
			if (record.revokedAtEpochMs !== null) {
				if (record.parkOwned) record = await releaseOwnedWait(record);
				const previous = record.cancellationObservation;
				if (previous && previous.nativeCancellationStatus !== "unknown") {
					cancellationPassiveObservationNotBeforeBySweepKey.delete(sweepKey);
					return;
				}
				const now = Date.now();
				const nextActiveProbeAtEpochMs =
					typeof previous?.nextActiveProbeAtEpochMs === "number" ? previous.nextActiveProbeAtEpochMs : 0;
				if (
					now <
					Math.max(nextActiveProbeAtEpochMs, cancellationPassiveObservationNotBeforeBySweepKey.get(sweepKey) ?? 0)
				)
					return;
				cancellationPassiveObservationNotBeforeBySweepKey.set(sweepKey, now + 15_000);
				const fingerprint = await (
					deps.readCancellationRecoveryEvidenceSha256 ?? readOwnedCommandCancellationEvidenceFingerprint
				)(record);
				const unchangedCount =
					previous?.evidenceFingerprint === fingerprint && typeof previous.unchangedEvidenceProbeCount === "number"
						? previous.unchangedEvidenceProbeCount
						: 0;
				if (unchangedCount >= 3) return;
				const budget = {
					evidenceFingerprint: fingerprint,
					unchangedEvidenceProbeCount: unchangedCount + 1,
					nextActiveProbeAtEpochMs: now + 15_000,
				};
				let probeReserved = false;
				let producerCancelCommandDispatchMayBeNeeded = false;
				const launchNonce = record.launchNonce;
				// 补查资格先持久化；崩溃不能重置预算，也不能重新派发业务命令。
				record = await update(workspaceId, executionId, (value) => {
					const latest = value.cancellationObservation;
					if (
						value.launchNonce !== launchNonce ||
						value.revokedAtEpochMs === null ||
						(latest && latest.nativeCancellationStatus !== "unknown") ||
						(typeof latest?.nextActiveProbeAtEpochMs === "number" && latest.nextActiveProbeAtEpochMs > now)
					)
						return value;
					const latestCount =
						latest?.evidenceFingerprint === fingerprint && typeof latest.unchangedEvidenceProbeCount === "number"
							? latest.unchangedEvidenceProbeCount
							: 0;
					if (latestCount >= 3) return value;
					budget.unchangedEvidenceProbeCount = latestCount + 1;
					producerCancelCommandDispatchMayBeNeeded =
						latest === null || latest.producerCancelCommandDispatchMayBeNeeded === true;
					probeReserved = true;
					return {
						...value,
						cancellationObservation: {
							...latest,
							nativeCancellationStatus: "unknown",
							producerCancelCommandDispatchMayBeNeeded,
							...budget,
							recoveryTrigger: "native_cancellation_evidence_changed",
						},
					};
				});
				if (!probeReserved) return;
				const observation = deps.cancel
					? await deps.cancel(record)
					: await cancelOwnedCommandProcesses(record, {
							skipProducerCancelCommand: !producerCancelCommandDispatchMayBeNeeded,
						});
				await update(workspaceId, executionId, (value) =>
					value.launchNonce !== launchNonce ||
					value.cancellationObservation?.evidenceFingerprint !== fingerprint ||
					value.cancellationObservation?.unchangedEvidenceProbeCount !== budget.unchangedEvidenceProbeCount ||
					value.cancellationObservation?.nextActiveProbeAtEpochMs !== budget.nextActiveProbeAtEpochMs
						? value
						: {
								...value,
								cancellationObservation: {
									...observation,
									producerCancelCommandDispatchMayBeNeeded: false,
									...budget,
									recoveryTrigger: "native_cancellation_evidence_changed",
								},
							},
				);
				return;
			}
			if (record.custodianRuntimeProcessInstanceId !== getThisRuntimeProcessInstanceId()) {
				const priorCustodian = record.custodianRuntimeProcessInstanceId;
				if ((await readRuntimeProcessInstanceLiveness(priorCustodian)) !== "dead") return;
				record = await update(workspaceId, executionId, (value) =>
					value.custodianRuntimeProcessInstanceId !== priorCustodian
						? value
						: {
								...value,
								custodianRuntimeProcessInstanceId: getThisRuntimeProcessInstanceId(),
								launchState:
									value.launchState === "registered" || value.launchState === "launching"
										? "unknown"
										: value.launchState,
								resultDelivery: value.resultDelivery && {
									...value.resultDelivery,
									awaitingTransportReceipt: false,
								},
							},
				);
			}
			let result: Record<string, unknown> | null = null;
			try {
				result = JSON.parse(await readFile(record.specification.resultFile, "utf8")) as Record<string, unknown>;
			} catch {
				/* 原件未出现或写入未完成，继续等待机器证据。 */
			}
			const disposition = result?.disposition ?? record.businessDisposition;
			const background = result !== null && (await hasBackgroundTaskCommandPresentation(record));
			if (background && (disposition === "agent_review_ready" || disposition === "agent_judgment_required")) {
				if (record.launchState !== "exited") {
					if ((await (deps.inspectWorker ?? inspectOwnedCommandSupervisor)(record)) !== "exited") return;
					record = await update(workspaceId, executionId, (value) =>
						value.revokedAtEpochMs !== null || value.launchNonce !== record.launchNonce
							? value
							: {
									...value,
									launchState: "exited",
									businessDisposition: disposition,
									progress: result,
									recovery: null,
								},
					);
				}
				if (!(await readEligibleTaskCommandContinuationNotices(record, result)).length) return;
			}
			try {
				await assertOwnership(record, false, true);
			} catch {
				return;
			}
			if (result?.disposition === "cancelled") {
				await cancel(workspaceId, record, {
					source: "producer_cancellation_result",
					scope: "command_execution",
					requestBasis: "生产方发布已取消结果；不推断为真人指令",
				});
				return;
			}
			const notices = await readEligibleTaskCommandContinuationNotices(record, result);

			for (const notice of notices) {
				const prior = [
					...record.resultDeliveryHistory,
					...(record.resultDelivery ? [record.resultDelivery] : []),
				].find((delivery) => delivery.producerNoticeId === notice.noticeId);
				if (prior && prior.textSha256 !== sha256(formatTaskCommandContinuationNotice(record, notice)))
					throw new Error("同一后台事件 ID 的正文已变化；保留原投递历史，生产方应登记新修订 ID");
			}
			const eligibleNoticeIds = new Set(notices.map((notice) => notice.noticeId));
			const acceptedNoticeIds = new Set(
				[
					...record.resultDeliveryHistory,
					...(record.resultDelivery?.state === "native_accepted" ? [record.resultDelivery] : []),
				]
					.filter((delivery) => delivery.state === "native_accepted")
					.map((delivery) => delivery.producerNoticeId),
			);
			const currentDelivery = record.resultDelivery;
			const hasUnacceptedNotice = notices.some((notice) => !acceptedNoticeIds.has(notice.noticeId));
			if (
				currentDelivery &&
				(currentDelivery.state === "native_accepted" ||
					(currentDelivery.state === "known_not_submitted" && !currentDelivery.awaitingTransportReceipt)) &&
				((currentDelivery.producerNoticeId !== null && !eligibleNoticeIds.has(currentDelivery.producerNoticeId)) ||
					(currentDelivery.producerNoticeId === null && hasUnacceptedNotice) ||
					(currentDelivery.state === "native_accepted" && hasUnacceptedNotice))
			) {
				record = await update(workspaceId, executionId, (value) => ({
					...value,
					resultDeliveryHistory: value.resultDelivery
						? [...value.resultDeliveryHistory, value.resultDelivery]
						: value.resultDeliveryHistory,
					resultDelivery: null,
				}));
			}
			const nextNotice = notices.find((notice) => !acceptedNoticeIds.has(notice.noticeId));
			if (disposition !== "agent_review_ready" && disposition !== "agent_judgment_required") {
				await (async () => {
					const recoveryReportedByProducer =
						typeof result?.recovery === "object" && result.recovery !== null
							? (result.recovery as Record<string, unknown>)
							: null;
					if (
						result &&
						disposition === "machine_evidence_pending" &&
						(!isDeepStrictEqual(record.progress, result) ||
							record.businessDisposition !== disposition ||
							!isDeepStrictEqual(record.recovery, recoveryReportedByProducer))
					) {
						record = await update(workspaceId, executionId, (value) => ({
							...value,
							businessDisposition: disposition,
							progress: result,
							recovery: recoveryReportedByProducer,
						}));
					}
					const worker = await (deps.inspectWorker ?? inspectOwnedCommandSupervisor)(record);
					if (worker === "running") return;
					if (worker === "unknown") {
						const attempts =
							record.unprovenSupervisorRecoveryObservation?.unprovenSingleFlightResumeAttemptCount ?? 0;
						const mayResumeBusinessSingleFlight =
							record.specification.resumeCommandPreservesBusinessSingleFlight &&
							record.launchAttemptCount > 0 &&
							attempts < 1;
						const unprovenSupervisorRecoveryObservation: NonNullable<
							TaskCommandExecutionRecord["unprovenSupervisorRecoveryObservation"]
						> = {
							launchNonce: record.launchNonce,
							missingEvidence: "supervisor_or_owned_process_exit",
							equivalentEvidenceSources: [
								"supervisor_terminal_progress",
								"native_business_result",
								"boot_identity",
								"producer_registered_business_single_flight",
							],
							recoveryAction: mayResumeBusinessSingleFlight
								? "resume_registered_business_single_flight"
								: "await_process_or_native_evidence",
							unprovenSingleFlightResumeAttemptCount: attempts,
							maximumUnprovenSingleFlightResumeAttempts: 1,
						};
						if (
							!isDeepStrictEqual(
								record.unprovenSupervisorRecoveryObservation,
								unprovenSupervisorRecoveryObservation,
							)
						)
							record = await update(workspaceId, executionId, (value) => ({
								...value,
								unprovenSupervisorRecoveryObservation: {
									...unprovenSupervisorRecoveryObservation,
									launchNonce: value.launchNonce,
								},
							}));
						if (!mayResumeBusinessSingleFlight) return;
					}
					const recovery = record.recovery;
					if (recovery && recovery.action !== "resume_same_run") return;
					if (record.launchAttemptCount === 0) {
						// 首次派发前只探测 park 依赖，不消耗尚未执行的业务恢复预算。
						if ((record.nextRecoveryAtEpochMs ?? 0) > Date.now()) return;
						record = await update(workspaceId, executionId, (value) => ({
							...value,
							nextRecoveryAtEpochMs: Date.now() + 30_000,
						}));
						await retainOwnedWait(record);
						await launch(record);
						return;
					}
					const observationRegistration = record.recoveryEvidenceObservationRegistration;
					const observationCommand =
						observationRegistration?.command ?? record.specification.readOnlyRecoveryEvidenceObservationCommand;
					const semanticObservationOnly =
						(observationRegistration?.mode ?? record.specification.recoveryEvidenceObservationMode) ===
						"semantic_observation_only";
					if (
						observationCommand &&
						(record.lastRecoveryEvidenceSha256 !== null || semanticObservationOnly) &&
						Math.max(
							record.nextRecoveryAtEpochMs ?? 0,
							typeof recovery?.retry_not_before_epoch_ms === "number" ? recovery.retry_not_before_epoch_ms : 0,
						) > Date.now()
					)
						return;
					const evidence = [
						JSON.stringify({
							disposition,
							trigger: recovery?.trigger,
							missingEvidence: recovery?.missing_evidence,
							equivalentSources: recovery?.equivalent_evidence_sources,
							...(typeof recovery?.continuation_request_id === "string"
								? { continuationRequestId: recovery.continuation_request_id }
								: {}),
						}),
					];
					const producerPaths = Array.isArray(record.recovery?.evidence_paths)
						? record.recovery.evidence_paths.filter((path): path is string => typeof path === "string")
						: [];
					for (const path of semanticObservationOnly
						? []
						: [...record.specification.recoveryEvidencePaths, ...producerPaths]) {
						try {
							evidence.push(sha256(await readFile(path, "utf8")));
						} catch {
							try {
								evidence.push(JSON.stringify(await readdir(path)));
							} catch {
								evidence.push("unavailable");
							}
						}
					}
					if (observationCommand) {
						await assertOwnership(record);
						if (stopped) return;
						const controller = new AbortController();
						activeReadOnlyRecoveryEvidenceObservationControllers.set(sweepKey, controller);
						let semanticObservation: string;
						try {
							semanticObservation = await readOnlyTaskCommandExecutionRecoveryEvidenceObservation({
								command: observationCommand,
								workingDirectory: record.specification.workingDirectory,
								signal: controller.signal,
							});
						} finally {
							activeReadOnlyRecoveryEvidenceObservationControllers.delete(sweepKey);
						}
						await assertOwnership(record);
						if (stopped) return;
						if (semanticObservationOnly) {
							if (!/^[a-f0-9]{64}$/u.test(semanticObservation)) {
								await update(workspaceId, executionId, (value) => ({
									...value,
									recoveryEvidenceObservationStatus: "unknown",
									nextRecoveryAtEpochMs: Date.now() + 30_000,
								}));
								return;
							}
							// 诊断及进度不属于恢复输入；生产方摘要独立覆盖真实语义。
							evidence.length = 0;
							if (record.recoveryEvidenceObservationStatus !== "known")
								await update(workspaceId, executionId, (value) => ({
									...value,
									recoveryEvidenceObservationStatus: "known",
								}));
						}
						evidence.push(semanticObservation);
					}
					const fingerprint = sha256(JSON.stringify(evidence));
					const changed = record.lastRecoveryEvidenceSha256 !== fingerprint;
					const maximumUnchangedRetries = clampedMaximumUnchangedRetries(recovery);
					const notBefore =
						typeof record.recovery?.retry_not_before_epoch_ms === "number"
							? record.recovery.retry_not_before_epoch_ms
							: null;
					const continuationRequestId =
						typeof recovery?.continuation_request_id === "string" ? recovery.continuation_request_id : null;
					const continuationIdentityChangedSinceRegistration =
						observationRegistration?.previousContinuationRequestId !== undefined &&
						observationRegistration.previousContinuationRequestId !== continuationRequestId;
					// 登记会清空指纹以改走语义观察。同一 continuation 已消费时，首次观察只继承剩余次数。
					const rebindConsumedContinuation =
						semanticObservationOnly &&
						observationRegistration?.previousRecoveryEvidenceSha256 != null &&
						record.lastRecoveryEvidenceSha256 === null &&
						continuationRequestId !== null &&
						!continuationIdentityChangedSinceRegistration;
					if (
						result &&
						record.lastRecoveryEvidenceSha256 === null &&
						(continuationRequestId === null || rebindConsumedContinuation)
					) {
						await update(workspaceId, executionId, (value) => ({
							...value,
							lastRecoveryEvidenceSha256: fingerprint,
							...(semanticObservationOnly
								? {
										recoveryEvidenceAttemptBudgets: {
											...value.recoveryEvidenceAttemptBudgets,
											[fingerprint]: value.recoveryEvidenceAttemptBudgets?.[fingerprint] ?? {
												resumeAttemptsUsed: value.unchangedRecoveryAttemptCount,
												maximumResumeAttempts: maximumUnchangedRetries,
												includesEvidenceTransitionLaunch: false,
											},
										},
									}
								: {}),
							nextRecoveryAtEpochMs: notBefore ?? Date.now() + 30_000,
						}));
						return;
					}
					if ((notBefore ?? record.nextRecoveryAtEpochMs ?? 0) > Date.now()) return;
					let semanticBudget = record.recoveryEvidenceAttemptBudgets?.[fingerprint];
					if (semanticObservationOnly && semanticBudget) {
						const effectiveMaximum = semanticResumeAttemptLimit(
							semanticBudget.includesEvidenceTransitionLaunch,
							maximumUnchangedRetries,
						);
						if (semanticBudget.maximumResumeAttempts !== effectiveMaximum) {
							record = await update(workspaceId, executionId, (value) => {
								const current = value.recoveryEvidenceAttemptBudgets?.[fingerprint];
								if (!current || current.maximumResumeAttempts === effectiveMaximum) return value;
								return {
									...value,
									recoveryEvidenceAttemptBudgets: {
										...value.recoveryEvidenceAttemptBudgets,
										[fingerprint]: { ...current, maximumResumeAttempts: effectiveMaximum },
									},
								};
							});
							semanticBudget = record.recoveryEvidenceAttemptBudgets?.[fingerprint];
						}
					}
					if (
						semanticObservationOnly
							? semanticBudget && semanticBudget.resumeAttemptsUsed >= semanticBudget.maximumResumeAttempts
							: !changed && record.unchangedRecoveryAttemptCount >= maximumUnchangedRetries
					) {
						if (observationCommand)
							await update(workspaceId, executionId, (value) => ({
								...value,
								nextRecoveryAtEpochMs: Date.now() + 30_000,
							}));
						return;
					}
					if (semanticObservationOnly && !semanticBudget)
						await update(workspaceId, executionId, (value) => ({
							...value,
							recoveryEvidenceAttemptBudgets: {
								...value.recoveryEvidenceAttemptBudgets,
								[fingerprint]: {
									resumeAttemptsUsed: 0,
									maximumResumeAttempts: semanticResumeAttemptLimit(true, maximumUnchangedRetries),
									includesEvidenceTransitionLaunch: true,
								},
							},
						}));
					const observationConfigurationToken = recoveryObservationConfigurationToken(record);
					// 旧扫描可能在观察器登记前就读过记录。派发前核对配置，避免诊断心跳绕过语义门禁。
					const dispatched = await lockedFileSystem.withLock({ path: record.revocationFile }, async () => {
						const latest = (await readTaskCommandExecutions(workspaceId)).find(
							(item) => item.executionId === executionId,
						);
						if (!latest || recoveryObservationConfigurationToken(latest) !== observationConfigurationToken)
							return false;
						await launch(record, worker === "unknown" ? "producer_single_flight" : undefined, fingerprint);
						return true;
					});
					if (!dispatched) return;
					return;
				})();
				if (!nextNotice && !record.resultDelivery) return;
			}
			if (!record.resultDelivery) {
				if (!nextNotice && record.specification.continuationNoticesFile) return;
				if (!nextNotice && record.logicalResultCount > 0) return;
				const text = formatTaskCommandContinuationNotice(
					{
						...record,
						businessDisposition:
							disposition === "agent_review_ready" || disposition === "agent_judgment_required"
								? disposition
								: record.businessDisposition,
					},
					nextNotice,
				);
				record = await update(workspaceId, executionId, (value) => {
					if (value.resultDelivery) return value;
					const restoredNoticeDelivery = nextNotice
						? [...value.resultDeliveryHistory]
								.reverse()
								.find((delivery) => delivery.producerNoticeId === nextNotice.noticeId && delivery.text === text)
						: undefined;
					// 同一冻结通知重获资格时，沿用原回执、退避和已经消耗的预算。
					return {
						...value,
						businessDisposition:
							disposition === "agent_review_ready" || disposition === "agent_judgment_required"
								? disposition
								: value.businessDisposition,
						progress: result,
						logicalResultCount: value.logicalResultCount + (restoredNoticeDelivery ? 0 : 1),
						resultDelivery: restoredNoticeDelivery ?? {
							resultId: nextNotice
								? `command-execution-result-${executionId}-${sha256(nextNotice.noticeId)}`
								: `command-execution-result-${executionId}`,
							producerNoticeId: nextNotice?.noticeId ?? null,
							stage: nextNotice?.stage ?? "final_agent_review",
							text,
							textSha256: sha256(text),
							state: "known_not_submitted",
							attemptCount: 0,
							attemptId: null,
							nativeReceipt: null,
							awaitingTransportReceipt: false,
							lastPreflightFailureEvidenceSha256: null,
							unchangedPreflightRetryCount: 0,
							retryPreflightNotBeforeEpochMs: null,
							reconciliationAttemptCount: 0,
							lastReconciliationEvidenceSha256: null,
							nextReconciliationAtEpochMs: null,
						},
					};
				});
			}
			if (
				record.resultDelivery?.producerNoticeId === null &&
				record.resultDelivery.state === "known_not_submitted" &&
				!record.resultDelivery.awaitingTransportReceipt &&
				!nextNotice
			) {
				const notifiableDisposition =
					disposition === "agent_review_ready" || disposition === "agent_judgment_required" ? disposition : null;
				if (!result || !notifiableDisposition) return;
				const refreshedText = formatTaskCommandContinuationNotice({
					...record,
					businessDisposition: notifiableDisposition,
				});
				if (refreshedText !== record.resultDelivery.text || record.businessDisposition !== notifiableDisposition) {
					record = await update(workspaceId, executionId, (value) => {
						const current = value.resultDelivery;
						if (
							!current ||
							current.producerNoticeId !== null ||
							current.state !== "known_not_submitted" ||
							current.awaitingTransportReceipt
						)
							return value;
						const textChanged = refreshedText !== current.text;
						// 投递尝试一开始就会按 resultId 冻结 prompt_sha256。确证尚未提交只说明原生 prompt
						// 未登记，不能改写该身份上的正文。尚未调用 deliver 时仍就地更新同一结果。
						const frozenLedgerIdentityAlreadyRegistered =
							textChanged &&
							(current.attemptId !== null || current.attemptCount > 0 || current.nativeReceipt !== null);
						if (!frozenLedgerIdentityAlreadyRegistered) {
							return {
								...value,
								businessDisposition: notifiableDisposition,
								resultDelivery: {
									...current,
									text: refreshedText,
									textSha256: sha256(refreshedText),
									lastPreflightFailureEvidenceSha256: null,
									unchangedPreflightRetryCount: 0,
									retryPreflightNotBeforeEpochMs: null,
								},
							};
						}
						return {
							...value,
							businessDisposition: notifiableDisposition,
							logicalResultCount: value.logicalResultCount + 1,
							resultDeliveryHistory: [...value.resultDeliveryHistory, current],
							resultDelivery: {
								resultId: `command-execution-result-${executionId}-fallback-${value.logicalResultCount}`,
								producerNoticeId: null,
								stage: current.stage,
								text: refreshedText,
								textSha256: sha256(refreshedText),
								state: "known_not_submitted",
								attemptCount: 0,
								attemptId: null,
								nativeReceipt: null,
								awaitingTransportReceipt: false,
								lastPreflightFailureEvidenceSha256: null,
								unchangedPreflightRetryCount: 0,
								retryPreflightNotBeforeEpochMs: null,
								reconciliationAttemptCount: 0,
								lastReconciliationEvidenceSha256: null,
								nextReconciliationAtEpochMs: null,
							},
						};
					});
				}
			}
			if (record.resultDelivery?.state === "native_accepted") {
				if (record.parkOwned) await releaseOwnedWait(record);
				return;
			}
			if (record.resultDelivery?.awaitingTransportReceipt) return;
			let deliveryOwner = await deps.readOwner(record.workspaceId, record.taskId, record, true);
			if (record.resultDelivery?.state === "known_not_submitted" && deliveryOwner?.isNativeInputSubmissionBusy) {
				if (
					!record.parkOwned ||
					!deliveryOwner.summary?.awaitingDispatchedBackgroundWork?.owningCommandExecutionIds?.includes(
						executionId,
					)
				)
					await retainOwnedWait(record);
				return;
			}
			if (record.resultDelivery?.state === "submission_unknown") {
				const fingerprint = await readDeliveryRecoveryEvidenceSha256(record, "reconcile_submission", deliveryOwner);
				const changed = fingerprint !== record.resultDelivery.lastReconciliationEvidenceSha256;
				if (
					!changed &&
					(record.resultDelivery.reconciliationAttemptCount >= 2 ||
						(record.resultDelivery.nextReconciliationAtEpochMs ?? 0) > Date.now())
				)
					return;
				// 指纹只筛选候选。重新对账、登记投递尝试及实际写入均绕过观察缓存。
				const current = await assertOwnership(record).catch(() => null);
				if (
					current?.resultDelivery?.state !== "submission_unknown" ||
					current.resultDelivery.resultId !== record.resultDelivery.resultId ||
					current.resultDelivery.attemptId !== record.resultDelivery.attemptId
				)
					return;
				record = await update(workspaceId, executionId, (value) => ({
					...value,
					resultDelivery: value.resultDelivery && {
						...value.resultDelivery,
						reconciliationAttemptCount: changed ? 1 : value.resultDelivery.reconciliationAttemptCount + 1,
						lastReconciliationEvidenceSha256: fingerprint,
						nextReconciliationAtEpochMs: Date.now() + 30_000,
					},
				}));
				const recovered = await deps.reconcileDelivery(record);
				if (recovered === "unknown") return;
				record = await update(workspaceId, executionId, (value) =>
					!stopped &&
					value.revokedAtEpochMs === null &&
					value.custodianRuntimeProcessInstanceId === getThisRuntimeProcessInstanceId() &&
					value.resultDelivery?.resultId === record.resultDelivery?.resultId &&
					value.resultDelivery?.attemptId === record.resultDelivery?.attemptId &&
					value.resultDelivery?.state === "submission_unknown"
						? { ...value, resultDelivery: { ...value.resultDelivery, state: recovered } }
						: value,
				);
				if (record.resultDelivery?.state === "native_accepted") {
					await releaseOwnedWait(record);
					return;
				}
				if (record.resultDelivery?.state !== "known_not_submitted") return;
				deliveryOwner = await deps.readOwner(record.workspaceId, record.taskId, record, true);
			}
			try {
				await assertOwnership(record, true, true);
			} catch {
				return;
			}
			const preflightEvidence = await readDeliveryRecoveryEvidenceSha256(
				record,
				"retry_before_write",
				deliveryOwner,
			);
			const requiresCodexReadinessTimeoutProof = deliveryOwner?.summary?.agentId === "codex";
			const readinessTimeoutRecoveryEvidence =
				record.resultDelivery?.readinessTimeoutRecoveryAttemptedEvidenceSha256s;
			const hasRecordedReadinessTimeout =
				(requiresCodexReadinessTimeoutProof &&
					record.resultDelivery?.nativeReceipt?.reason === "terminal_prompt_readiness_timeout") ||
				readinessTimeoutRecoveryEvidence !== undefined;
			const journalReadinessTimeoutObservedAtEpochMs =
				!hasRecordedReadinessTimeout && record.resultDelivery?.attemptId != null
					? await deps.readReadinessTimeoutObservedAtEpochMs?.(record)
					: null;
			const recoveringReadinessTimeout =
				hasRecordedReadinessTimeout || journalReadinessTimeoutObservedAtEpochMs != null;
			const unchangedPreflightFailure =
				record.resultDelivery?.lastPreflightFailureEvidenceSha256 === preflightEvidence;
			if (
				readinessTimeoutRecoveryEvidence?.includes(preflightEvidence) ||
				(journalReadinessTimeoutObservedAtEpochMs != null &&
					journalReadinessTimeoutObservedAtEpochMs + 30_000 > Date.now()) ||
				(unchangedPreflightFailure &&
					((record.resultDelivery?.unchangedPreflightRetryCount ?? 0) >= 1 ||
						(record.resultDelivery?.retryPreflightNotBeforeEpochMs ?? 0) > Date.now()))
			)
				return;
			try {
				await assertOwnership(record, true);
			} catch {
				return;
			}
			const attemptId = randomUUID();
			record = await update(workspaceId, executionId, (value) => {
				const delivery = value.resultDelivery;
				if (
					stopped ||
					value.revokedAtEpochMs !== null ||
					value.custodianRuntimeProcessInstanceId !== getThisRuntimeProcessInstanceId() ||
					delivery?.state !== "known_not_submitted" ||
					delivery.awaitingTransportReceipt ||
					delivery.resultId !== record.resultDelivery?.resultId ||
					delivery.attemptId !== record.resultDelivery?.attemptId
				)
					return value;
				return {
					...value,
					resultDelivery: {
						...delivery,
						attemptId,
						awaitingTransportReceipt: true,
						reconciliationAttemptCount: 0,
						lastReconciliationEvidenceSha256: null,
						nextReconciliationAtEpochMs: null,
						unchangedPreflightRetryCount: unchangedPreflightFailure
							? delivery.unchangedPreflightRetryCount + 1
							: 0,
						...(recoveringReadinessTimeout
							? {
									readinessTimeoutRecoveryAttemptedEvidenceSha256s: [
										...(readinessTimeoutRecoveryEvidence ?? []),
										preflightEvidence,
									],
								}
							: {}),
					},
				};
			});
			if (record.resultDelivery?.attemptId !== attemptId) return;
			const revertUnwrittenSubmissionAttempt = async (incrementedAttempt: boolean) => {
				await update(workspaceId, executionId, (value) => {
					if (value.resultDelivery?.attemptId !== attemptId || value.resultDelivery.state !== "submission_unknown")
						return value;
					return {
						...value,
						resultDelivery: {
							...value.resultDelivery,
							state: "known_not_submitted",
							awaitingTransportReceipt: false,
							attemptCount: incrementedAttempt
								? Math.max(0, value.resultDelivery.attemptCount - 1)
								: value.resultDelivery.attemptCount,
						},
					};
				});
			};
			const validate: TaskChatDeliveryWriteValidator = async (phase) => {
				let current = await assertOwnership(record, true);
				await assertTaskCommandContinuationNoticeStillEligible(current);
				current = await assertOwnership(record, true);
				if (stopped || current.resultDelivery?.attemptId !== attemptId) throw new Error("旧投递尝试已失去归属");
				if (phase !== "before_first_transport_write") return;
				let incrementedAttempt = false;
				await update(workspaceId, executionId, (value) => {
					if (
						value.revokedAtEpochMs !== null ||
						value.resultDelivery?.attemptId !== attemptId ||
						value.custodianRuntimeProcessInstanceId !== getThisRuntimeProcessInstanceId()
					)
						throw new Error("写前登记时执行已撤销或尝试已变化");
					incrementedAttempt = value.resultDelivery?.state === "known_not_submitted";
					return {
						...value,
						resultDelivery: value.resultDelivery && {
							...value.resultDelivery,
							state: "submission_unknown",
							attemptCount:
								value.resultDelivery.attemptCount +
								(value.resultDelivery.state === "known_not_submitted" ? 1 : 0),
						},
					};
				});
				try {
					await assertTaskCommandContinuationNoticeStillEligible(await assertOwnership(record, true));
					await assertOwnership(record, true);
				} catch (error) {
					await revertUnwrittenSubmissionAttempt(incrementedAttempt);
					throw error;
				}
			};
			const settled = async (receipt: InjectionLedgerTerminalDeliveryReceipt) => {
				if (stopped || (await readExecutionRevocationIntent(record))) return false;
				let matchedCurrentAttempt = false;
				const current = await update(workspaceId, executionId, (value) => {
					if (
						stopped ||
						value.revokedAtEpochMs !== null ||
						value.resultDelivery?.attemptId !== attemptId ||
						value.custodianRuntimeProcessInstanceId !== getThisRuntimeProcessInstanceId()
					)
						return value;
					if (
						value.resultDelivery.state === "native_accepted" ||
						(receipt.status === "accepted_pending_submit_confirmation" &&
							value.resultDelivery.nativeReceipt?.status &&
							value.resultDelivery.nativeReceipt.status !== "accepted_pending_submit_confirmation")
					)
						return value;
					const notStarted = receipt.nativePromptSubmissionNotStartedEvidence;
					const provenNotStarted =
						notStarted?.clientUserMessageId === value.resultDelivery.resultId &&
						notStarted.submissionAttemptId === attemptId &&
						notStarted.nativeSessionId === value.originatingNativeSessionId;
					// Codex 需回读原生账本。其他 PTY 保留本次写前门禁记录的提交状态。
					const requiresReadinessTimeoutReconciliation =
						requiresCodexReadinessTimeoutProof &&
						receipt.status === "delivery_failed" &&
						receipt.reason === "terminal_prompt_readiness_timeout";
					matchedCurrentAttempt = true;
					return {
						...value,
						resultDelivery: {
							...value.resultDelivery,
							nativeReceipt: receipt,
							awaitingTransportReceipt: receipt.status === "accepted_pending_submit_confirmation",
							...(receipt.status === "delivery_failed" &&
							(value.resultDelivery.state === "known_not_submitted" ||
								requiresReadinessTimeoutReconciliation ||
								provenNotStarted)
								? {
										lastPreflightFailureEvidenceSha256: preflightEvidence,
										retryPreflightNotBeforeEpochMs: Date.now() + 30_000,
									}
								: {}),
							state:
								receipt.status === "delivered_and_submit_confirmed" ||
								receipt.status === "delivered_queued_behind_active_agent_turn"
									? "native_accepted"
									: requiresReadinessTimeoutReconciliation
										? "submission_unknown"
										: provenNotStarted
											? "known_not_submitted"
											: value.resultDelivery.state,
						},
					};
				});
				if (
					current.resultDelivery?.attemptId !== attemptId ||
					current.custodianRuntimeProcessInstanceId !== getThisRuntimeProcessInstanceId() ||
					current.revokedAtEpochMs !== null
				)
					return false;
				if (current.resultDelivery?.state === "native_accepted") await releaseOwnedWait(current);
				else await retainOwnedWait(current);
				return matchedCurrentAttempt;
			};
			try {
				await validate();
				const response = await deps.deliver(record, validate, settled);
				if (response.terminalDelivery) await settled(response.terminalDelivery);
				else if (!response.ok) throw new Error(response.error ?? "投递失败，尚无提交事实");
			} catch (error) {
				await update(workspaceId, executionId, (value) =>
					value.resultDelivery?.attemptId === attemptId
						? {
								...value,
								resultDelivery: {
									...value.resultDelivery,
									awaitingTransportReceipt: false,
									lastPreflightFailureEvidenceSha256: preflightEvidence,
									retryPreflightNotBeforeEpochMs: Date.now() + 30_000,
								},
							}
						: value,
				);
				await retainOwnedWait(record);
				deps.warn(`所属执行结果等待补证 executionId=${executionId} reason=${String(error)}`);
			}
		} finally {
			activeSweeps.delete(sweepKey);
			if (acquiredOriginatingSessionSweepKey)
				originatingSessionKeysWithExecutionSweepInProgress.delete(acquiredOriginatingSessionSweepKey);
		}
	};
	let nextIndependentSupervisorDiscoveryAtEpochMs = 0;
	const discoverIndependentSupervisors = async (workspaceId: string) => {
		const root = dirname(taskCommandExecutionArtifactDirectory(workspaceId, "directory-sentinel"));
		let entries: string[];
		try {
			entries = await readdir(root);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		const registered = await readTaskCommandExecutionsForObservation(workspaceId);
		for (const executionId of entries) {
			if (!/^[a-f0-9-]{36}$/u.test(executionId) || registered.some((record) => record.executionId === executionId))
				continue;
			try {
				const path = join(root, executionId, "pending-existing-supervisor-adoption.json");
				const request = taskCommandExecutionAdoptExistingSupervisorRequestSchema.parse(
					JSON.parse(await readFile(path, "utf8")),
				);
				if (request.executionId !== executionId) throw new Error("独立监督待接回目录与执行身份不匹配");
				await adoptExistingSupervisor(workspaceId, request);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT")
					deps.warn(`独立监督接回待证 executionId=${executionId} reason=${String(error)}`);
			}
		}
	};
	const sweep = async () => {
		const discover = Date.now() >= nextIndependentSupervisorDiscoveryAtEpochMs;
		if (discover) nextIndependentSupervisorDiscoveryAtEpochMs = Date.now() + 30_000;
		for (const workspaceId of await deps.listWorkspaceIds()) {
			if (discover) await discoverIndependentSupervisors(workspaceId);
			for (const record of await readTaskCommandExecutionsForObservation(workspaceId)) {
				try {
					await sweepExecution(workspaceId, record.executionId);
				} catch (error) {
					deps.warn(`所属执行恢复待证 executionId=${record.executionId} reason=${String(error)}`);
				}
			}
		}
	};
	return {
		start,
		adoptExistingSupervisor,
		inspect,
		registerRecoveryEvidenceObservation,
		cancel,
		sweepExecution,
		cancelForTask: (workspaceId: string, taskId: string) => cancelForTask(workspaceId, taskId),
		handleOwnerSessionInterrupt: (workspaceId: string, conversationSessionId: string) =>
			cancelForTask(workspaceId, conversationSessionId, true),
		startRecovery: () => {
			stopped = false;
			const tick = async () => {
				try {
					await sweep();
				} catch (error) {
					deps.warn(String(error));
				} finally {
					if (!stopped) {
						timer = setTimeout(tick, 1_000);
						timer.unref();
					}
				}
			};
			void tick();
		},
		stop: () => {
			stopped = true;
			if (timer) clearTimeout(timer);
			cancellationPassiveObservationNotBeforeBySweepKey.clear();
			for (const controller of activeReadOnlyRecoveryEvidenceObservationControllers.values()) controller.abort();
		},
	};
}
export type TaskCommandExecutionService = ReturnType<typeof createTaskCommandExecutionService>;
