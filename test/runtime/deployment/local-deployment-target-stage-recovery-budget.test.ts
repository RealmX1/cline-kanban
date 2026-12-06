import { mkdir, realpath, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES,
	LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER,
} from "../../../src/deployment/local-deployment-execution-contract";
import {
	isClosedLocalDeploymentPreservationCancellation,
	readLocalDeploymentTargetStageRecoveryBudget,
	recordLocalDeploymentTargetStageFailure,
	reserveLocalDeploymentTargetStageAttempt,
} from "../../../src/deployment/local-deployment-target-stage-recovery-budget";
import {
	localRedeploymentRequestSchema,
	localRedeploymentSha256,
} from "../../../src/deployment/local-redeployment-preparation";
import { observeStandardLocalRedeploymentStageRecoveryEvidence } from "../../../src/deployment/local-redeployment-standard-execution";
import { createTempDir } from "../../utilities/temp-dir";

describe("部署目标的持久阶段恢复预算", () => {
	it.each([
		["显式取消", "explicit_redeployment_cancel", "Error: 本次重部署已有持久撤销或执行限制", false],
		[
			"持久会话 Stop",
			"persistent_explicit_session_stop",
			"LocalRedeploymentOwnerInactive: 原会话持久 Stop 继续有效",
			false,
		],
		[
			"显式取消与所有者 Stop 同时发生",
			"explicit_redeployment_cancel",
			"LocalRedeploymentOwnerInactive: 原会话持久 Stop 继续有效",
			false,
		],
		["先保全超时再收到 Stop", "persistent_explicit_session_stop", null, false],
		["旧回执重复写入", "explicit_redeployment_cancel", "Error: 本次重部署已有持久撤销或执行限制", true],
	] as const)("只解除已撤销且未发布的旧保全占用（%s）", async (_scenario, source, guardError, lateRevocation) => {
		const temporary = createTempDir("local-deployment-revoked-preservation-");
		onTestFinished(temporary.cleanup);
		const root = await realpath(temporary.path);
		const executionDirectory = join(root, "revoked");
		const binding = {
			executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
			runtimeIdentity: {
				runtimeHomeDirectoryPath: join(root, "runtime"),
				runtimeHost: "127.0.0.1",
				runtimePort: 39884,
			},
			distributionDirectoryPath: join(root, "published"),
		};
		const stage = "state_preservation" as const;
		const input = {
			binding,
			stage,
			executionDirectory,
			attemptNumber: 1,
			recoveryEvidenceSha256: null,
			recoveryEvidenceReady: false,
		};
		const failureDirectory = join(executionDirectory, "stage-failure-originals", stage);
		const outputDirectory = join(executionDirectory, "stage-command-originals", stage, "attempt-1");
		await Promise.all([mkdir(failureDirectory, { recursive: true }), mkdir(outputDirectory, { recursive: true })]);
		expect(await reserveLocalDeploymentTargetStageAttempt(input)).toBe(true);
		const backupProgressTimedOut = guardError === null;
		const guardOriginal = join(failureDirectory, "cancelled.json");
		const originalErrorReference = backupProgressTimedOut ? outputDirectory : guardOriginal;
		const exitCode = backupProgressTimedOut ? null : 2;
		await recordLocalDeploymentTargetStageFailure({
			...input,
			failure: {
				classification: "unclassified_failure",
				logicalResource: stage,
				recoveryCondition: "旧绑定命令需要原件",
				originalErrorReference,
			},
		});
		const newer = {
			...input,
			binding: { ...binding, executionId: "cf2574ad-9e8a-496c-b842-9cab57aa815a" },
			executionDirectory: join(root, "new"),
		};
		expect(await reserveLocalDeploymentTargetStageAttempt(newer)).toBe(false);
		const write = (path: string, content: unknown) => writeFile(path, JSON.stringify(content));
		const manifest = {
			...binding,
			schemaVersion: 2,
			workspaceId: "test",
			taskId: "isolated-card",
			originatingTaskWorktreePath: root,
			sourceCheckoutPath: root,
			deploymentNodeBinaryPath: process.execPath,
			candidateSourceCommit: "a".repeat(40),
			previousDeployedSourceCommit: null,
			candidateDistributionSha256: "b".repeat(64),
			candidateDistributionDirectoryPath: root,
			runtimeBefore: null,
			runtimeStartingState: "verified_offline",
			runtimeStartingStateEvidenceFilePath: join(root, "offline.json"),
			redeploymentRequestSha256: "c".repeat(64),
			authorization: { sourceReference: "test", userRequestQuote: "隔离测试" },
			stages: LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER.map((current) => ({
				stage: current,
				command: ["test"],
				...(LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(current) ? { effectVerificationCommand: ["test"] } : {}),
			})),
		};
		const finishedAt = Date.now() + 60_000;
		const failed = {
			sequence: 1,
			stage,
			kind: "command_failed",
			observedAtEpochMs: finishedAt + 1,
			attemptNumber: 1,
			recoveryEvidenceSha256: "d".repeat(64),
			exitCode,
			commandOutputDirectory: outputDirectory,
			detail: "",
		};
		const recordPath = join(executionDirectory, "local-deployment-execution.json");
		const record = {
			schemaVersion: 1,
			manifest,
			createdAtEpochMs: 1,
			finishedOutcome: null,
			retrospective: { status: "not_requested", analysisFingerprint: null, independentFindingsFilePath: null },
		};
		await Promise.all([
			write(guardOriginal, { stage, sourcePath: null, error: guardError }),
			write(join(executionDirectory, "redeployment-revocation.json"), {
				executionId: binding.executionId,
				source,
				revokedAtEpochMs: finishedAt + (lateRevocation ? 500 : -500),
			}),
			write(join(outputDirectory, "command-result.json"), {
				command: ["test"],
				cwd: root,
				processWasStarted: true,
				processId: 100,
				exitCode,
				...(backupProgressTimedOut ? { signal: "SIGKILL", backupProgressTimedOut } : {}),
				startedAtEpochMs: 1,
				finishedAtEpochMs: finishedAt,
				attemptIdentity: {
					executionId: binding.executionId,
					stage,
					attemptNumber: 1,
					commandOutputDirectory: outputDirectory,
				},
			}),
			write(recordPath, {
				...record,
				observations: [
					failed,
					{ ...failed, sequence: 2, stage: "build_publication", kind: "command_execution_intent_persisted" },
				],
			}),
		]);
		expect(await reserveLocalDeploymentTargetStageAttempt(newer)).toBe(false);
		await write(recordPath, { ...record, observations: [failed] });
		if (backupProgressTimedOut) {
			expect(await reserveLocalDeploymentTargetStageAttempt(newer)).toBe(false);
			return;
		}
		if (lateRevocation) {
			const budget = await readLocalDeploymentTargetStageRecoveryBudget(binding, stage);
			expect(await reserveLocalDeploymentTargetStageAttempt(newer)).toBe(false);
			const requests = join(executionDirectory, "retrospective-analysis-requests");
			const fingerprint = "e".repeat(64);
			const request = {
				schemaVersion: 1,
				executionId: binding.executionId,
				analysisFingerprint: fingerprint,
				restriction: { kind: "permission_revoked", sourceReference: `local-redeployment:${binding.executionId}` },
				analysis: {
					deploymentOutcome: "permission_revoked",
					executionId: binding.executionId,
					recovery: { unfinishedStage: stage },
				},
			};
			await mkdir(requests);
			await writeFile(join(requests, `${"0".repeat(64)}.json`), "{坏文件");
			const requestPath = join(requests, `${fingerprint}.json`);
			await write(requestPath, { ...request, executionId: newer.binding.executionId });
			expect(await reserveLocalDeploymentTargetStageAttempt(newer)).toBe(false);
			await write(requestPath, request);
			await utimes(requestPath, new Date(finishedAt + 10), new Date(finishedAt + 10));
			expect(await reserveLocalDeploymentTargetStageAttempt(newer)).toBe(false);
			await utimes(requestPath, new Date(), new Date());
			expect(
				budget && (await isClosedLocalDeploymentPreservationCancellation(budget, newer.binding.executionId)),
			).toBe(true);
			const frozenRequest = localRedeploymentRequestSchema.parse({
				...newer.binding,
				schemaVersion: 1,
				workspaceId: manifest.workspaceId,
				taskId: manifest.taskId,
				originatingTaskWorktreePath: root,
				sourceCheckoutPath: root,
				candidateSourceCommit: manifest.candidateSourceCommit,
				deploymentNodeBinaryPath: process.execPath,
				serviceLaunch: { command: [process.execPath] },
				authorization: manifest.authorization,
			});
			const executor = "// 隔离部署执行器";
			await mkdir(newer.executionDirectory);
			await writeFile(join(newer.executionDirectory, "frozen-local-redeployment-executor.mjs"), executor);
			await write(join(newer.executionDirectory, "frozen-redeployment-request.json"), {
				request: frozenRequest,
				requestSha256: localRedeploymentSha256(JSON.stringify(frozenRequest)),
				executorSha256: localRedeploymentSha256(executor),
				npmCliEntrypointPath: process.execPath,
				serviceExecutableSha256: "f".repeat(64),
				owner: null,
			});
			const evidence = await observeStandardLocalRedeploymentStageRecoveryEvidence(newer.executionDirectory, stage);
			expect(evidence.recoveryEvidenceReady).toBe(true);
			expect(await observeStandardLocalRedeploymentStageRecoveryEvidence(newer.executionDirectory, stage)).toEqual(
				evidence,
			);
		}
		expect(await reserveLocalDeploymentTargetStageAttempt(newer)).toBe(true);
		expect((await readLocalDeploymentTargetStageRecoveryBudget(binding, stage))?.attempts.at(-1)?.executionId).toBe(
			newer.binding.executionId,
		);
	});

	it("同一目标跨执行、候选和重启共用门禁；每份相关恢复证据只消费一次", async () => {
		const temporary = createTempDir("local-deployment-target-recovery-budget-");
		onTestFinished(temporary.cleanup);
		const runtimeHome = join(temporary.path, "runtime-home");
		await mkdir(runtimeHome);
		const binding = {
			executionId: "032609d8-7508-4bdc-b202-1d7bd7da8a14",
			runtimeIdentity: { runtimeHomeDirectoryPath: runtimeHome, runtimePort: 39884 },
			distributionDirectoryPath: join(temporary.path, "published-distribution"),
		};
		const input = {
			binding,
			stage: "state_preservation" as const,
			executionDirectory: join(temporary.path, "first-execution"),
			attemptNumber: 1,
			recoveryEvidenceSha256: null,
			recoveryEvidenceReady: false,
		};
		expect(await reserveLocalDeploymentTargetStageAttempt(input)).toBe(true);
		await recordLocalDeploymentTargetStageFailure({
			...input,
			failure: {
				classification: "copy_identity_mismatch",
				logicalResource: join(runtimeHome, "LICENSE"),
				recoveryCondition: "实际冻结执行器的链接保真隔离回归通过",
				originalErrorReference: join(input.executionDirectory, "stderr.txt"),
			},
		});
		const newExecution = {
			...input,
			binding: { ...binding, executionId: "042609d8-7508-4bdc-b202-1d7bd7da8a14" },
			executionDirectory: join(temporary.path, "different-candidate-execution"),
		};
		expect(await reserveLocalDeploymentTargetStageAttempt(newExecution)).toBe(false);
		expect(
			await reserveLocalDeploymentTargetStageAttempt({ ...newExecution, recoveryEvidenceSha256: "a".repeat(64) }),
		).toBe(false);
		const recovered = { ...newExecution, recoveryEvidenceSha256: "b".repeat(64), recoveryEvidenceReady: true };
		expect(await reserveLocalDeploymentTargetStageAttempt(recovered)).toBe(true);
		expect(await reserveLocalDeploymentTargetStageAttempt({ ...recovered, attemptNumber: 2 })).toBe(false);
		expect(await reserveLocalDeploymentTargetStageAttempt({ ...recovered, recoveryEvidenceSha256: null })).toBe(
			false,
		);
		expect(
			await reserveLocalDeploymentTargetStageAttempt({ ...recovered, recoveryEvidenceSha256: "c".repeat(64) }),
		).toBe(true);
		expect(await reserveLocalDeploymentTargetStageAttempt(recovered)).toBe(false);
		const budget = await readLocalDeploymentTargetStageRecoveryBudget(binding, "state_preservation");
		expect(budget?.attempts).toHaveLength(3);
		expect(budget?.blockingFailure?.classification).toBe("copy_identity_mismatch");
	});
});
