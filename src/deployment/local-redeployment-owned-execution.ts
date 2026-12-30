import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import packageJson from "../../package.json";
import {
	collectKanbanCliInvocationEnvironmentActorClaims,
	encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME,
} from "../core/kanban-cli-invocation-environment-actor-claims";
import { getRuntimeFetch } from "../core/runtime-endpoint";
import {
	taskCommandExecutionAdoptExistingSupervisorRequestSchema,
	taskCommandExecutionSpecificationSchema,
} from "../core/task-command-execution-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { readRuntimeProcessInstanceLiveness } from "../state/runtime-process-instance-heartbeat-registry";
import { recoverOwnedCommandPostProcessExitCleanup } from "../task-command-execution/task-command-execution-post-process-exit-cleanup";
import {
	mutateTaskCommandExecutions,
	readTaskCommandExecutions,
	taskCommandExecutionArtifactDirectory,
} from "../task-command-execution/task-command-execution-store";
import {
	cancelOwnedCommandProcesses,
	inspectOwnedCommandSupervisor,
	launchOwnedCommandSupervisor,
	readProcessIdentity,
	readSystemBootIdentity,
} from "../task-command-execution/task-command-execution-supervisor";
import {
	executeLocalDeploymentStages,
	readLocalDeploymentExecution,
	restrictLocalDeploymentExecution,
	summarizeLocalDeploymentExecution,
} from "./local-deployment-execution";
import { runLocalDeploymentCommandPreservingOriginalOutput } from "./local-deployment-execution-process";
import {
	proveLocalDeploymentProcessChanged,
	readLocalDeploymentNativeProcessIdentity,
} from "./local-deployment-process-identity";
import { verifyEmergencyDeploymentAuthorization } from "./local-redeployment-emergency-authorization";
import { emergencyPublicationAlreadyApplied } from "./local-redeployment-emergency-recovery";
import {
	assertLocalRedeploymentNotRevoked,
	assertLocalRedeploymentOwnerStillEligible,
	chooseBoundDeploymentValidationProfile,
	createLocalRedeploymentOwnedCommandSpecification,
	type FrozenLocalRedeploymentRequest,
	LocalRedeploymentIdentityMismatch,
	localRedeploymentRuntimeBaselineSchema,
	localRedeploymentSha256,
	readFrozenLocalRedeploymentRequest,
	readLocalRedeploymentJson,
	recordFirstLocalRedeploymentRevocation,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";
import {
	observeLocalRedeploymentRuntimeBaseline,
	observeStandardLocalRedeploymentRecoveryEvidence,
} from "./local-redeployment-standard-execution";

/** 老执行器可能从省略档位的版本化请求隐式选择快验。切版后的登记和补验仍须允许。 */
export async function assertRedeploymentResumePolicy(directory: string, frozen: FrozenLocalRedeploymentRequest) {
	const request = frozen.request;
	if (existsSync(join(directory, "local-deployment-execution.json"))) {
		const { manifest, observations } = await readLocalDeploymentExecution(directory);
		if (manifest.schemaVersion !== 2 || manifest.redeploymentRequestSha256 !== frozen.requestSha256)
			throw new LocalRedeploymentIdentityMismatch("部署恢复缺少绑定的标准请求");
		if (observations.some((item) => item.stage === "build_publication" && item.kind === "effect_verified")) return;
		if (await emergencyPublicationAlreadyApplied(directory, frozen, manifest)) return;
	}
	if (request.versionedRelease && !request.sourceValidationProfile)
		throw new LocalRedeploymentIdentityMismatch("历史版本化请求未冻结完整前验，须重新准备普通发布");
	chooseBoundDeploymentValidationProfile(request);
	await verifyEmergencyDeploymentAuthorization(request);
}

export async function startPreparedLocalRedeployment(directory: string) {
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	await assertRedeploymentResumePolicy(directory, frozen);
	const { request } = frozen;
	const specification = taskCommandExecutionSpecificationSchema.parse(
		await readLocalRedeploymentJson(join(directory, "owned-command-specification.json")),
	);
	if (
		JSON.stringify(specification) !==
		JSON.stringify(createLocalRedeploymentOwnedCommandSpecification(directory, frozen))
	)
		throw new LocalRedeploymentIdentityMismatch("所属命令规格与冻结请求不匹配");
	const cleanupReference = (await readLocalRedeploymentJson(
		join(directory, "independent-redeployment-supervisor-reference.json"),
	)) as {
		workspaceId?: string;
		executionId?: string;
		launchNonce?: string;
		revocationFile?: string;
		launchAttemptCount?: number;
	} | null;
	if (
		specification.postProcessExitCleanupCommand &&
		cleanupReference?.workspaceId === request.workspaceId &&
		cleanupReference.executionId &&
		cleanupReference.launchNonce &&
		cleanupReference.revocationFile &&
		cleanupReference.launchAttemptCount
	) {
		await recoverOwnedCommandPostProcessExitCleanup({
			workspaceId: request.workspaceId,
			executionId: cleanupReference.executionId,
			launchNonce: cleanupReference.launchNonce,
			revocationFile: cleanupReference.revocationFile,
			launchAttemptCount: cleanupReference.launchAttemptCount,
			specification,
		});
	}
	await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
	const idempotencyKey = `local-redeployment:${request.executionId}`;
	const legacyCleanupCompatibilityPath = join(directory, "online-registration-optional-cleanup-compatibility.json");
	return lockedFileSystem.withLock({ path: join(directory, "redeployment-start-single-flight") }, async () => {
		const readExistingRegistration = async () => {
			const registered = (await readTaskCommandExecutions(request.workspaceId)).find(
				(record) => record.idempotencyKey === idempotencyKey && record.taskId === request.taskId,
			);
			if (!registered) return null;
			if (registered.specification.materialSha256 !== specification.materialSha256)
				throw new Error("已有所属执行绑定不同材料");
			if (
				frozen.owner &&
				(registered.taskIncarnationCreatedAtEpochMs !== frozen.owner.taskIncarnationCreatedAtEpochMs ||
					registered.originatingConversationSessionId !== frozen.owner.conversationSessionId ||
					registered.originatingNativeSessionId !== frozen.owner.nativeSessionId ||
					registered.originatingRuntimeSessionIncarnationId !== frozen.owner.runtimeSessionIncarnationId ||
					JSON.stringify(registered.worktreeIdentity) !== JSON.stringify(frozen.owner.worktreeIdentity))
			)
				throw new LocalRedeploymentIdentityMismatch("已有所属执行与冻结 owner 不匹配");
			return registered;
		};
		const registered = await readExistingRegistration();
		const registeredReceipt = () => ({
			ok: true,
			mode: "registered_owned_execution",
			executionId: registered?.executionId,
			resultFile: specification.resultFile,
		});
		if (
			registered &&
			!registered.specification.postProcessExitCleanupCommand &&
			specification.postProcessExitCleanupCommand
		) {
			const compatibility = (await readLocalRedeploymentJson(legacyCleanupCompatibilityPath)) as {
				requestSha256?: string;
				idempotencyKey?: string;
				deferredCleanupCommand?: string[];
			} | null;
			if (
				compatibility?.requestSha256 === frozen.requestSha256 &&
				compatibility.idempotencyKey === idempotencyKey &&
				JSON.stringify(compatibility.deferredCleanupCommand) ===
					JSON.stringify(specification.postProcessExitCleanupCommand)
			) {
				try {
					await recoverOwnedCommandPostProcessExitCleanup(registered, specification.postProcessExitCleanupCommand);
				} catch (error) {
					await writeLocalRedeploymentJson(join(directory, "deferred-cleanup-recovery-failure.json"), {
						executionId: request.executionId,
						error: String(error),
					}).catch(() => undefined);
				}
			}
		}
		const businessResult = (await readLocalRedeploymentJson(specification.resultFile)) as {
			disposition?: string;
			analysis?: { deploymentOutcome?: string; ancillaryFailures?: string[] };
		} | null;
		if (
			businessResult?.analysis?.deploymentOutcome === "succeeded" &&
			businessResult.analysis.ancillaryFailures?.includes("task_comment") &&
			(!registered || registered.revokedAtEpochMs === null)
		) {
			try {
				const execution = await readLocalDeploymentExecution(directory);
				const analysis = summarizeLocalDeploymentExecution(execution);
				if (
					execution.manifest.schemaVersion === 2 &&
					execution.manifest.redeploymentRequestSha256 === frozen.requestSha256 &&
					analysis.deploymentOutcome === "succeeded" &&
					analysis.ancillaryFailures.includes("task_comment")
				)
					await executeLocalDeploymentStages(directory, {
						runCommand: runLocalDeploymentCommandPreservingOriginalOutput,
					});
			} catch (error) {
				await writeLocalRedeploymentJson(join(directory, "task-comment-recovery-failure.json"), {
					executionId: request.executionId,
					error: String(error),
				}).catch(() => undefined);
			}
		}
		const terminalResult = ["agent_review_ready", "agent_judgment_required", "cancelled"].includes(
			businessResult?.disposition ?? "",
		);
		if (registered && (registered.revokedAtEpochMs !== null || terminalResult)) return registeredReceipt();
		const referencePath = join(directory, "independent-redeployment-supervisor-reference.json");
		let reference = (await readLocalRedeploymentJson(referencePath)) as {
			workspaceId: string;
			executionId: string;
			launchNonce: string;
			revocationFile: string;
			launchAttemptCount: number;
			previousLaunchNonces?: string[];
		} | null;
		const baseline = await observeLocalRedeploymentRuntimeBaseline(frozen, undefined, (message) => {
			process.stderr.write(`[kanban] ${message}\n`);
		});
		if (registered && baseline.state === "verified_online") return registeredReceipt();
		if (registered) {
			const worker = await inspectOwnedCommandSupervisor(registered);
			if (worker === "running") return registeredReceipt();
			if (
				baseline.state !== "verified_offline" ||
				(worker !== "exited" && worker !== "not_started") ||
				(await readRuntimeProcessInstanceLiveness(registered.custodianRuntimeProcessInstanceId)) !== "dead"
			)
				return {
					ok: true,
					mode: "machine_evidence_pending",
					resultFile: specification.resultFile,
					recoveryCondition: "等待原 runtime 与原监督执行者退出的原生证据",
				};
			if (reference && reference.executionId !== registered.executionId)
				throw new LocalRedeploymentIdentityMismatch("已有独立监督引用与所属执行身份不匹配");
			reference = {
				workspaceId: registered.workspaceId,
				executionId: registered.executionId,
				launchNonce: registered.launchNonce,
				revocationFile: registered.revocationFile,
				launchAttemptCount: registered.launchAttemptCount,
				previousLaunchNonces: registered.previousLaunchNonces,
			};
		}
		const onlineRegistrationIntentPath = join(directory, "online-registration-intent.json");
		if (!reference && frozen.owner && baseline.state === "verified_online") {
			const url = new URL(
				`/api/trpc/taskCommandExecution.start`,
				`http://${request.runtimeIdentity.runtimeHost === "::1" ? "[::1]" : request.runtimeIdentity.runtimeHost}:${request.runtimeIdentity.runtimePort}`,
			);
			// 超时后仍只使用同一幂等键；不把未知的在线受理改为第二次离线派发。
			await writeLocalRedeploymentJson(onlineRegistrationIntentPath, {
				idempotencyKey,
				requestSha256: frozen.requestSha256,
				runtimeBaseline: baseline,
				systemBootIdentity: await readSystemBootIdentity(),
			});
			const sendRegistration = async (submittedSpecification: typeof specification) =>
				(await getRuntimeFetch())(url, {
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-kanban-workspace-id": request.workspaceId,
						[KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME]:
							encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue(
								collectKanbanCliInvocationEnvironmentActorClaims({
									environment: process.env,
									invokingKanbanCliCodeVersion: packageJson.version,
									invokingProcessWorkingDirectory: process.cwd(),
								}),
							),
					},
					body: JSON.stringify({
						taskId: request.taskId,
						idempotencyKey,
						specification: submittedSpecification,
						expectedOwner: frozen.owner,
					}),
					signal: AbortSignal.timeout(20_000),
				});
			let response = await sendRegistration(specification);
			if (response.status === 400 && specification.postProcessExitCleanupCommand) {
				const rejection = await response.json();
				let rejectsOnlyOptionalCleanup = false;
				try {
					const envelope = z.object({ error: z.object({ message: z.string() }) }).parse(rejection);
					rejectsOnlyOptionalCleanup = z
						.array(
							z.object({
								code: z.literal("unrecognized_keys"),
								keys: z.tuple([z.literal("postProcessExitCleanupCommand")]),
							}),
						)
						.length(1)
						.safeParse(JSON.parse(envelope.error.message)).success;
				} catch {
					// 只有明确的 schema 拒绝才允许兼容重试，结果未知不另派发。
				}
				if (rejectsOnlyOptionalCleanup) {
					const { postProcessExitCleanupCommand, ...compatibleSpecification } = specification;
					await writeLocalRedeploymentJson(legacyCleanupCompatibilityPath, {
						requestSha256: frozen.requestSha256,
						idempotencyKey,
						rejection,
						deferredCleanupCommand: postProcessExitCleanupCommand,
					});
					await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
					assertLocalRedeploymentNotRevoked(directory);
					response = await sendRegistration(compatibleSpecification);
				}
			}
			if (!response.ok) throw new Error(`在线所属执行登记未确认：HTTP ${response.status}`);
			return {
				ok: true,
				mode: "online_owned_execution",
				receipt: await response.json(),
				resultFile: specification.resultFile,
			};
		}
		if (baseline.state === "unknown") throw new Error("实例在线/离线身份未知，暂不派发第二个执行者");
		const onlineIntent = (await readLocalRedeploymentJson(onlineRegistrationIntentPath)) as {
			idempotencyKey?: string;
			requestSha256?: string;
			runtimeBaseline?: unknown;
			systemBootIdentity?: string | null;
		} | null;
		if (!reference && onlineIntent) {
			if (onlineIntent.idempotencyKey !== idempotencyKey || onlineIntent.requestSha256 !== frozen.requestSha256)
				throw new LocalRedeploymentIdentityMismatch("在线登记意图与冻结请求不匹配");
			const original = localRedeploymentRuntimeBaselineSchema.safeParse(onlineIntent.runtimeBaseline);
			let originatingRuntimeHasExited =
				baseline.state === "verified_offline" &&
				!!onlineIntent.systemBootIdentity &&
				onlineIntent.systemBootIdentity !== baseline.systemBootIdentity;
			if (!originatingRuntimeHasExited && original.success && original.data.state === "verified_online") {
				try {
					const expected = original.data.runtimeBefore;
					const current = await readProcessIdentity(expected.processId);
					if (current) {
						// 旧 lstart 展示随时区变化。PID 仍存在时，只能由 boot/原生代际证明旧接受者已退出。
						const nativeIdentity = expected.nativeIdentity
							? await readLocalDeploymentNativeProcessIdentity(current.pid)
							: null;
						originatingRuntimeHasExited = proveLocalDeploymentProcessChanged(expected, {
							processId: current.pid,
							nativeIdentity: nativeIdentity ?? undefined,
						});
					} else {
						// ps 不可用也可能返回 null，须用原生 PID 不存在补证，不能据此重复派发。
						try {
							process.kill(expected.processId, 0);
						} catch (error) {
							originatingRuntimeHasExited = (error as NodeJS.ErrnoException).code === "ESRCH";
						}
					}
				} catch {
					/* 原生身份缺证时保留在线受理未知状态。 */
				}
			}
			if (!originatingRuntimeHasExited)
				return {
					ok: true,
					mode: "machine_evidence_pending",
					resultFile: specification.resultFile,
					recoveryCondition: "等待在线受理回执或原 runtime 原生退出证据；恢复后复用同一入口",
				};
			const completedRegistration = await readExistingRegistration();
			if (completedRegistration)
				return {
					ok: true,
					mode: "machine_evidence_pending",
					executionId: completedRegistration.executionId,
					resultFile: specification.resultFile,
					recoveryCondition: "在线登记已出现；同一入口下次核验既有执行者，不另建执行身份",
				};
		}
		if (!reference) {
			reference = {
				workspaceId: request.workspaceId,
				executionId: request.executionId,
				launchNonce: randomUUID(),
				launchAttemptCount: 1,
				revocationFile: join(
					taskCommandExecutionArtifactDirectory(request.workspaceId, request.executionId),
					"execution-revocation.json",
				),
			};
			await writeLocalRedeploymentJson(referencePath, reference);
		}
		if (
			reference.workspaceId !== request.workspaceId ||
			reference.executionId !== (registered?.executionId ?? request.executionId) ||
			existsSync(reference.revocationFile)
		)
			throw new Error("独立监督引用身份变化或已撤销");
		const inspection = await inspectOwnedCommandSupervisor(reference);
		if (inspection === "exited" && !terminalResult) {
			const evidence = await observeStandardLocalRedeploymentRecoveryEvidence(directory);
			const budgetPath = join(directory, "independent-supervisor-resume-attempt-budgets.json");
			const budgets = ((await readLocalRedeploymentJson(budgetPath)) ?? {}) as Record<string, number>;
			if ((budgets[evidence.evidenceSha256] ?? 0) >= 2)
				return {
					ok: true,
					mode: "machine_evidence_pending",
					resultFile: specification.resultFile,
					recoveryCondition: "相同语义证据恢复预算已用尽，等待证据变化",
				};
			budgets[evidence.evidenceSha256] = (budgets[evidence.evidenceSha256] ?? 0) + 1;
			await writeLocalRedeploymentJson(budgetPath, budgets);
			reference = {
				...reference,
				previousLaunchNonces: [...(reference.previousLaunchNonces ?? []), reference.launchNonce],
				launchNonce: randomUUID(),
				launchAttemptCount: reference.launchAttemptCount + 1,
			};
			await writeLocalRedeploymentJson(referencePath, reference);
		}
		const record = { ...reference, specification };
		const supervisorArtifactDirectory = taskCommandExecutionArtifactDirectory(record.workspaceId, record.executionId);
		await mkdir(supervisorArtifactDirectory, { recursive: true });
		return lockedFileSystem.withLock({ path: join(supervisorArtifactDirectory, "execution-dispatch") }, async () => {
			if (registered) {
				await mutateTaskCommandExecutions(request.workspaceId, async (records) => {
					const current = records.find((value) => value.executionId === registered.executionId);
					if (
						!current ||
						current.launchNonce !== registered.launchNonce ||
						current.revokedAtEpochMs !== null ||
						current.custodianRuntimeProcessInstanceId !== registered.custodianRuntimeProcessInstanceId ||
						(await readRuntimeProcessInstanceLiveness(current.custodianRuntimeProcessInstanceId)) !== "dead"
					)
						throw new Error("离线恢复期间原托管权、撤销或监督代际已变化");
					return {
						records: records.map((value) =>
							value !== current
								? value
								: {
										...value,
										launchNonce: record.launchNonce,
										launchAttemptCount: record.launchAttemptCount,
										previousLaunchNonces: record.previousLaunchNonces ?? [],
										launchState: "launching" as const,
										updatedAtEpochMs: Date.now(),
									},
						),
						result: undefined,
					};
				});
			}
			await launchOwnedCommandSupervisor(
				record,
				async () => {
					await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
					assertLocalRedeploymentNotRevoked(directory);
					if (existsSync(record.revocationFile)) throw new Error("既有独立执行已被 Stop");
					const materialsPath = join(supervisorArtifactDirectory, `launch-materials-${record.launchNonce}.json`);
					if (!registered && frozen.owner && existsSync(materialsPath)) {
						await writeLocalRedeploymentJson(
							join(supervisorArtifactDirectory, "pending-existing-supervisor-adoption.json"),
							taskCommandExecutionAdoptExistingSupervisorRequestSchema.parse({
								taskId: request.taskId,
								idempotencyKey,
								specification,
								executionId: record.executionId,
								launchNonce: record.launchNonce,
								expectedOwner: frozen.owner,
								launchMaterialsSha256: localRedeploymentSha256(await readFile(materialsPath)),
							}),
						);
					}
					await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
					assertLocalRedeploymentNotRevoked(directory);
					if (existsSync(record.revocationFile)) throw new Error("既有独立执行已被 Stop");
				},
				{ preventRedispatch: true },
			);
			return {
				ok: true,
				mode: frozen.owner ? "independent_execution_pending_runtime_adoption" : "external_caller_persistent_result",
				...reference,
				supervisorState: await inspectOwnedCommandSupervisor(record),
				resultFile: specification.resultFile,
			};
		});
	});
}

export async function cancelPreparedLocalRedeployment(directory: string): Promise<void> {
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	const localArtifactFailures: unknown[] = [];
	const retainArtifactFailure = (error: unknown) => {
		localArtifactFailures.push(error);
	};
	await recordFirstLocalRedeploymentRevocation(
		directory,
		frozen.request.executionId,
		"explicit_redeployment_cancel",
	).catch(retainArtifactFailure);
	if (existsSync(join(directory, "local-deployment-execution.json")))
		await restrictLocalDeploymentExecution(directory, {
			kind: "permission_revoked",
			reason: "本次重部署收到持久取消",
			sourceReference: `local-redeployment:${frozen.request.executionId}`,
		}).catch(retainArtifactFailure);
	const reference = (await readLocalRedeploymentJson(
		join(directory, "independent-redeployment-supervisor-reference.json"),
	)) as {
		workspaceId: string;
		executionId: string;
		launchNonce: string;
		revocationFile: string;
		launchAttemptCount: number;
		previousLaunchNonces?: string[];
	} | null;
	if (reference) {
		// 在线命令可能已经写入包含撤销来源和范围的原件。独立监督器沿用首份撤销，不覆盖它。
		await lockedFileSystem
			.withLock({ path: reference.revocationFile }, async () => {
				const existing = await readFile(reference.revocationFile, "utf8").catch((error: NodeJS.ErrnoException) => {
					if (error.code === "ENOENT") return null;
					throw error;
				});
				if (existing !== null) {
					z.object({
						executionId: z.literal(reference.executionId),
						revokedAtEpochMs: z.number().int().nonnegative(),
					}).parse(JSON.parse(existing));
					return;
				}
				await lockedFileSystem.writeJsonFileAtomic(
					reference.revocationFile,
					{
						executionId: reference.executionId,
						revokedAtEpochMs: Date.now(),
					},
					{ lock: null, durable: true, fileMode: 0o600 },
				);
			})
			.catch(retainArtifactFailure);
		await cancelOwnedCommandProcesses({
			...reference,
			previousLaunchNonces: reference.previousLaunchNonces ?? [],
			specification: { workingDirectory: frozen.request.originatingTaskWorktreePath },
		});
	}
	if (localArtifactFailures.length) {
		throw new AggregateError(localArtifactFailures, "已继续部署取消流程，原撤销材料保留待核对");
	}
}
