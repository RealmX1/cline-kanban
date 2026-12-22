import { execFileSync } from "node:child_process";
import { mkdir, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES,
	LOCAL_DEPLOYMENT_STAGES_IN_EXECUTION_ORDER,
} from "../../../src/deployment/local-deployment-execution-contract";
import {
	completeLocalDeploymentTargetStageAttempt,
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
	it.each(["finished", "replaced", "interrupted"])("并发后继及过期准备观察无法重复派发：%s", async (outcome) => {
		const sandbox = createTempDir("bootstrap-recovery-");
		onTestFinished(sandbox.cleanup);
		const root = await realpath(sandbox.path);
		const read = () => readLocalDeploymentTargetStageRecoveryBudget(first.binding, first.stage);
		const first = {
			binding: {
				executionId: "original",
				runtimeIdentity: { runtimeHomeDirectoryPath: root, runtimePort: 39884 },
				distributionDirectoryPath: join(root, "dist"),
			},
			stage: "candidate_bootstrap" as const,
			executionDirectory: join(root, "original"),
			attemptNumber: 1,
			recoveryEvidenceReady: false,
			recoveryEvidenceSha256: null,
			expectedBudget: null,
		};
		expect(await reserveLocalDeploymentTargetStageAttempt(first)).toBe(true);
		const failure = {
			classification: "unclassified_failure" as const,
			logicalResource: first.stage,
			originalErrorReference: join(root, "original", "failure.json"),
			recoveryCondition: "要求原件与修复证明",
		};
		await recordLocalDeploymentTargetStageFailure({ ...first, failure });
		const expectedBudget = await read();
		expect(await reserveLocalDeploymentTargetStageAttempt(first)).toBe(false);
		const successor = (id: string) => ({
			...first,
			binding: { ...first.binding, executionId: id },
			executionDirectory: join(root, id),
			attemptNumber: 2,
			recoveryEvidenceReady: true,
			recoveryEvidenceSha256: localRedeploymentSha256(id),
			expectedBudget,
		});
		const a = successor("a");
		const b = successor("b");
		expect(await reserveLocalDeploymentTargetStageAttempt({ ...a, revalidateEvidence: async () => false })).toBe(
			false,
		);
		expect(await read()).toEqual(expectedBudget);
		const wins = await Promise.all([a, b].map(reserveLocalDeploymentTargetStageAttempt));
		expect(wins.filter(Boolean)).toHaveLength(1);
		const winner = wins[0] ? a : b;
		if (outcome === "finished") await completeLocalDeploymentTargetStageAttempt(winner.binding, first.stage);
		if (outcome === "replaced")
			await recordLocalDeploymentTargetStageFailure({
				...winner,
				failure: { ...failure, originalErrorReference: join(winner.executionDirectory, "failure.json") },
			});
		const after = await read();
		expect(after?.attempts).toHaveLength(2);
		expect(after?.consumedRecoveryEvidence).toHaveLength(1);
		expect(after?.blockingFailure?.originalErrorReference).toBe(
			outcome === "finished"
				? undefined
				: outcome === "replaced"
					? join(winner.executionDirectory, "failure.json")
					: failure.originalErrorReference,
		);
		for (const stale of [a, b, successor("c")])
			expect(await reserveLocalDeploymentTargetStageAttempt(stale)).toBe(false);
		expect(await read()).toEqual(after);
	});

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

	it("已撤销且因信号超时中断源码检查的旧执行只为新执行解锁一次，复用证据/非C locale/原生监督/防软链与防重放均按规则生效", async () => {
		const temporary = createTempDir("local-deployment-interrupted-source-validation-");
		onTestFinished(temporary.cleanup);
		const root = await realpath(temporary.path);
		const runtimeHome = join(root, "runtime-home");
		const published = join(root, "published-distribution");
		const oldDirectory = join(root, "old-execution");
		const newDirectory = join(root, "new-execution");
		const attemptId = "8b273239-f71b-4cba-a7a9-59ad2d01d76c";
		const attemptDirectory = join(oldDirectory, "standard-command-originals", `source-validation-${attemptId}`);
		const reportDirectory = join(oldDirectory, "source-validation");
		const checkKey = "aae138fe";
		const launchToken = "52f54810-f6db-4f64-976e-21e6dc071c3f";
		const supervisionDir = join(reportDirectory, "source-validation-command-originals", checkKey, "1");
		const nativeSupervisionPath = join(supervisionDir, "native-supervision.json");
		const statePath = join(reportDirectory, "source-validation-execution-state.json");
		const ownerPath = join(reportDirectory, "source-validation-preparation-owner.json");
		const failureDirectory = join(oldDirectory, "stage-failure-originals", "candidate_bootstrap");
		await Promise.all([
			mkdir(runtimeHome, { recursive: true }),
			mkdir(published, { recursive: true }),
			mkdir(attemptDirectory, { recursive: true }),
			mkdir(supervisionDir, { recursive: true }),
			mkdir(failureDirectory, { recursive: true }),
			mkdir(newDirectory, { recursive: true }),
		]);
		const writeJson = (path: string, content: unknown) => writeFile(path, JSON.stringify(content));
		const executorSource = "// 隔离冻结执行器";
		const buildFrozen = (executionId: string) => {
			const request = localRedeploymentRequestSchema.parse({
				schemaVersion: 1,
				executionId,
				workspaceId: "test",
				taskId: "e9d09",
				originatingTaskWorktreePath: root,
				sourceCheckoutPath: root,
				candidateSourceCommit: "a".repeat(40),
				deploymentNodeBinaryPath: process.execPath,
				distributionDirectoryPath: published,
				runtimeIdentity: { runtimeHomeDirectoryPath: runtimeHome, runtimeHost: "127.0.0.1", runtimePort: 39885 },
				serviceLaunch: { command: [process.execPath] },
				authorization: { sourceReference: "test", userRequestQuote: "隔离测试" },
			});
			return {
				request,
				requestSha256: localRedeploymentSha256(JSON.stringify(request)),
				executorSha256: localRedeploymentSha256(executorSource),
				npmCliEntrypointPath: process.execPath,
				serviceExecutableSha256: "f".repeat(64),
				owner: null,
			};
		};
		const oldFrozen = buildFrozen("d6540695-feab-4729-9c5c-df2a115dee74");
		const newFrozen = buildFrozen("e7651706-0fbc-483a-ad6d-ef3b226eff85");
		await Promise.all([
			writeFile(join(oldDirectory, "frozen-local-redeployment-executor.mjs"), executorSource),
			writeFile(join(newDirectory, "frozen-local-redeployment-executor.mjs"), executorSource),
			writeJson(join(oldDirectory, "frozen-redeployment-request.json"), oldFrozen),
			writeJson(join(newDirectory, "frozen-redeployment-request.json"), newFrozen),
		]);
		const failureOriginalPath = join(failureDirectory, "c5ca1b59-ccf7-4028-9148-e5832cc6e888.json");
		const reportPath = join(reportDirectory, "source-validation-evidence-reuse-report.json");
		const psEnv = {
			PATH: process.env.PATH,
			LC_ALL: "C",
			LANG: "C",
			...(process.env.TZ !== undefined ? { TZ: process.env.TZ } : {}),
		};
		const currentProcessStartIdentity = execFileSync("ps", ["-p", String(process.pid), "-o", "lstart="], {
			encoding: "utf8",
			env: psEnv,
		}).trim();
		const currentProcessGroupId = Number.parseInt(
			execFileSync("ps", ["-p", String(process.pid), "-o", "pgid="], {
				encoding: "utf8",
				env: psEnv,
			}).trim(),
			10,
		);
		const boundCommand = [
			oldFrozen.request.deploymentNodeBinaryPath,
			join(oldDirectory, "local-redeployment-source-validation-preparer.mjs"),
			"--source-checkout-path",
			join(oldDirectory, "candidate-source-checkout"),
			"--candidate-source-commit",
			oldFrozen.request.candidateSourceCommit,
			"--runtime-home-directory",
			runtimeHome,
			"--output-directory",
			reportDirectory,
			"--validation-plan",
			join(reportDirectory, "validation-plan.json"),
		];
		const makeInterruptedEntry = (overrides: Record<string, unknown> = {}) => ({
			name: "release-protocol-integration-tests",
			checkKey,
			launchToken,
			status: "interrupted",
			interrupted: true,
			decision: "machine_evidence_pending",
			exitCode: null,
			signal: "SIGKILL",
			nativeSupervisionPath,
			supervisorProcessId: 999_999_999,
			supervisorProcessStartIdentity: "Sun Dec 13 04:03:45 2026",
			childProcessId: null,
			childProcessStartIdentity: null,
			...overrides,
		});
		const writeExecutionStateAndSupervision = async (options?: {
			attemptOverrides?: Record<string, unknown>;
			supervisionOverrides?: Record<string, unknown>;
			extraAttempts?: unknown[];
		}) => {
			const entry = makeInterruptedEntry(options?.attemptOverrides);
			await Promise.all([
				writeJson(nativeSupervisionPath, {
					schemaVersion: 1,
					launchToken: entry.launchToken,
					status: "running",
					supervisorProcessId: 999_999_999,
					supervisorProcessStartIdentity: "Sun Dec 13 04:03:45 2026",
					childProcessId: 999_999_998,
					childProcessStartIdentity: "Sun Dec 13 04:03:46 2026",
					processGroupId: 999_999_999,
					...options?.supervisionOverrides,
				}),
				writeJson(statePath, {
					schemaVersion: 1,
					attempts: [entry, ...(options?.extraAttempts ?? [])],
				}),
			]);
			return entry;
		};
		const initialEntry = await writeExecutionStateAndSupervision();
		await Promise.all([
			writeJson(failureOriginalPath, {
				stage: "candidate_bootstrap",
				error: `LocalRedeploymentStandardCommandFailure: 标准部署命令未成功：source-validation；原件 ${attemptDirectory}`,
				classification: "unclassified_failure",
				logicalResource: "candidate_bootstrap",
			}),
			writeJson(join(attemptDirectory, "result.json"), {
				requestSha256: oldFrozen.requestSha256,
				command: boundCommand,
				cwd: join(oldDirectory, "candidate-source-checkout"),
				exitCode: 2,
			}),
			writeJson(join(attemptDirectory, "stdout.txt"), {
				ok: false,
				status: "machine_evidence_pending",
				reportPath,
				candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
				treeOid: "b".repeat(40),
				unresolvedSourceValidationCheckCount: 1,
			}),
			writeJson(reportPath, {
				kind: "local-deployment-source-validation-evidence-reuse",
				status: "machine_evidence_pending",
				candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
				treeOid: "b".repeat(40),
				sourceCheckoutPath: join(oldDirectory, "candidate-source-checkout"),
				sourceValidationCheckResults: [
					{
						name: "runtime-typecheck",
						decision: "reused_source_evidence",
						evidencePath: join(root, "shared-receipt.json"),
						evidenceSha256: "1".repeat(64),
					},
					initialEntry,
				],
			}),
		]);
		const oldReserveInput = {
			binding: oldFrozen.request,
			stage: "candidate_bootstrap" as const,
			executionDirectory: oldDirectory,
			attemptNumber: 1,
			recoveryEvidenceSha256: null,
			recoveryEvidenceReady: false,
		};
		expect(await reserveLocalDeploymentTargetStageAttempt(oldReserveInput)).toBe(true);
		await recordLocalDeploymentTargetStageFailure({
			...oldReserveInput,
			failure: {
				classification: "unclassified_failure",
				logicalResource: "candidate_bootstrap",
				recoveryCondition: "等待与绑定失败相关的隔离验证或等价证据；旧错误码本身不证明源竞争",
				originalErrorReference: failureOriginalPath,
			},
		});

		// 1. 未撤销旧执行前，新旧执行均不解锁
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(oldDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);

		// 2. 撤销旧执行后：若含真实质量失败仍阻断
		await writeJson(join(oldDirectory, "redeployment-revocation.json"), {
			executionId: oldFrozen.request.executionId,
			source: "explicit_redeployment_cancel",
			revokedAtEpochMs: Date.now(),
		});
		await writeJson(reportPath, {
			kind: "local-deployment-source-validation-evidence-reuse",
			status: "machine_evidence_pending",
			candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
			treeOid: "b".repeat(40),
			sourceValidationCheckResults: [
				{ name: "runtime-typecheck", status: "failed", decision: "quality_validation_failed" },
				initialEntry,
			],
		});
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);

		// 3. 缺少 supervisorProcessId（null）时 fail-closed 阻断
		const nullSupervisorEntry = await writeExecutionStateAndSupervision({
			attemptOverrides: { supervisorProcessId: null, supervisorProcessStartIdentity: null },
		});
		await writeJson(reportPath, {
			kind: "local-deployment-source-validation-evidence-reuse",
			status: "machine_evidence_pending",
			candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
			treeOid: "b".repeat(40),
			sourceValidationCheckResults: [
				{ name: "runtime-typecheck", decision: "reused_source_evidence" },
				nullSupervisorEntry,
			],
		});
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);

		// 4. 报告 childProcessId 为 null，但 native-supervision.json 中子进程仍存活（且在非 C locale 下校验 ps lstart=）时阻断
		const liveChildEntry = await writeExecutionStateAndSupervision({
			supervisionOverrides: {
				childProcessId: process.pid,
				childProcessStartIdentity: currentProcessStartIdentity,
			},
		});
		await writeJson(reportPath, {
			kind: "local-deployment-source-validation-evidence-reuse",
			status: "machine_evidence_pending",
			candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
			treeOid: "b".repeat(40),
			sourceValidationCheckResults: [
				{ name: "runtime-typecheck", decision: "reused_source_evidence" },
				liveChildEntry,
			],
		});
		const previousLcAll = process.env.LC_ALL;
		const previousLang = process.env.LANG;
		process.env.LC_ALL = "zh_CN.UTF-8";
		process.env.LANG = "zh_CN.UTF-8";
		try {
			expect(
				(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
					.recoveryEvidenceReady,
			).toBe(false);
		} finally {
			if (previousLcAll === undefined) delete process.env.LC_ALL;
			else process.env.LC_ALL = previousLcAll;
			if (previousLang === undefined) delete process.env.LANG;
			else process.env.LANG = previousLang;
		}

		// 5. native-supervision.json 中进程组仍存活时阻断
		const liveGroupEntry = await writeExecutionStateAndSupervision({
			supervisionOverrides: {
				processGroupId: currentProcessGroupId,
			},
		});
		await writeJson(reportPath, {
			kind: "local-deployment-source-validation-evidence-reuse",
			status: "machine_evidence_pending",
			candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
			treeOid: "b".repeat(40),
			sourceValidationCheckResults: [
				{ name: "runtime-typecheck", decision: "reused_source_evidence" },
				liveGroupEntry,
			],
		});
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);

		// 6. source-validation-preparation-owner.json 存在存活准备器进程时阻断
		const cleanEntry = await writeExecutionStateAndSupervision();
		await writeJson(reportPath, {
			kind: "local-deployment-source-validation-evidence-reuse",
			status: "machine_evidence_pending",
			candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
			treeOid: "b".repeat(40),
			sourceValidationCheckResults: [{ name: "runtime-typecheck", decision: "reused_source_evidence" }, cleanEntry],
		});
		await writeJson(ownerPath, {
			processId: process.pid,
			processStartIdentity: currentProcessStartIdentity,
			ownershipToken: "owner-live",
		});
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);
		await rm(ownerPath);

		// 7. source-validation-execution-state.json 含较新 running 尝试时阻断
		await writeExecutionStateAndSupervision({
			extraAttempts: [{ name: "second-round", status: "running", checkKey: "other", launchToken: "other" }],
		});
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);

		// 8. reportPath 指向执行目录外软链接时阻断
		await writeExecutionStateAndSupervision();
		const outsideReportPath = join(root, "outside-report.json");
		await writeJson(outsideReportPath, {
			kind: "local-deployment-source-validation-evidence-reuse",
			status: "machine_evidence_pending",
			candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
			treeOid: "b".repeat(40),
			sourceValidationCheckResults: [{ name: "runtime-typecheck", decision: "reused_source_evidence" }, cleanEntry],
		});
		await rm(reportPath);
		await symlink(outsideReportPath, reportPath);
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);
		await rm(reportPath);

		// 8b. checkKey 路径穿越试图引用执行目录外 native-supervision.json 时阻断
		const externalSupervisionDir = join(root, "external-supervision", "1");
		await mkdir(externalSupervisionDir, { recursive: true });
		const externalSupervisionPath = join(externalSupervisionDir, "native-supervision.json");
		await writeJson(externalSupervisionPath, {
			schemaVersion: 1,
			launchToken,
			status: "completed",
			exitCode: null,
			signal: "SIGKILL",
			supervisorProcessId: 999_999_999,
			supervisorProcessStartIdentity: "Sun Dec 13 04:03:45 2026",
			processGroupId: 999_999_999,
		});
		const traversalEntry = makeInterruptedEntry({
			checkKey: "../../../external-supervision",
			nativeSupervisionPath: externalSupervisionPath,
		});
		await writeJson(statePath, { schemaVersion: 1, attempts: [traversalEntry] });
		await writeJson(reportPath, {
			kind: "local-deployment-source-validation-evidence-reuse",
			status: "machine_evidence_pending",
			candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
			treeOid: "b".repeat(40),
			sourceValidationCheckResults: [
				{ name: "runtime-typecheck", decision: "reused_source_evidence" },
				traversalEntry,
			],
		});
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);

		// 8c. supervision.status !== "completed" 且缺失 processGroupId（即使 childProcessId 非空）时阻断
		const missingGroupEntry = await writeExecutionStateAndSupervision({
			supervisionOverrides: {
				status: "running",
				childProcessId: 999_999_998,
				childProcessStartIdentity: "Sun Dec 13 04:03:46 2026",
				processGroupId: null,
			},
		});
		await writeJson(reportPath, {
			kind: "local-deployment-source-validation-evidence-reuse",
			status: "machine_evidence_pending",
			candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
			treeOid: "b".repeat(40),
			sourceValidationCheckResults: [
				{ name: "runtime-typecheck", decision: "reused_source_evidence" },
				missingGroupEntry,
			],
		});
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);

		// 9. PID 复用（同 PID 但不同 LC_ALL=C 启动时间）+ 复用证据（无 status 字段）+ 真实退出码 143（interrupted: false）：正常解锁
		const reusedPidEntry = await writeExecutionStateAndSupervision({
			attemptOverrides: {
				exitCode: 143,
				signal: null,
				interrupted: false,
				supervisorProcessId: process.pid,
				supervisorProcessStartIdentity: "Mon Jan 01 00:00:00 2020",
			},
			supervisionOverrides: {
				status: "completed",
				exitCode: 143,
				signal: null,
				interrupted: false,
				supervisorProcessId: process.pid,
				supervisorProcessStartIdentity: "Mon Jan 01 00:00:00 2020",
				childProcessId: 999_999_998,
				childProcessStartIdentity: "Mon Jan 01 00:00:01 2020",
				processGroupId: 999_999_999,
			},
		});
		await writeJson(reportPath, {
			kind: "local-deployment-source-validation-evidence-reuse",
			status: "machine_evidence_pending",
			candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
			treeOid: "b".repeat(40),
			sourceCheckoutPath: join(oldDirectory, "candidate-source-checkout"),
			sourceValidationCheckResults: [
				{
					name: "runtime-typecheck",
					decision: "reused_source_evidence",
					evidencePath: join(root, "shared-receipt.json"),
					evidenceSha256: "1".repeat(64),
				},
				reusedPidEntry,
			],
		});
		const evidence = await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap");
		expect(evidence.recoveryEvidenceReady).toBe(true);
		expect(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap")).toEqual(
			evidence,
		);
		expect(
			await reserveLocalDeploymentTargetStageAttempt({
				binding: newFrozen.request,
				stage: "candidate_bootstrap",
				executionDirectory: newDirectory,
				attemptNumber: 1,
				recoveryEvidenceSha256: evidence.evidenceSha256,
				recoveryEvidenceReady: evidence.recoveryEvidenceReady,
			}),
		).toBe(true);

		// 10. 篡改 report/state/supervision 中的 launchToken 或改写 result.json/stdout.txt 空白与时间戳，仍产生相同不可变摘要，不可二次重放
		const mutatedToken = "99999999-aaaa-4bbb-8ccc-dddddddddddd";
		const mutatedEntry = await writeExecutionStateAndSupervision({
			attemptOverrides: { launchToken: mutatedToken },
			supervisionOverrides: { launchToken: mutatedToken },
		});
		await Promise.all([
			writeJson(join(attemptDirectory, "result.json"), {
				requestSha256: oldFrozen.requestSha256,
				command: boundCommand,
				cwd: join(oldDirectory, "candidate-source-checkout"),
				exitCode: 2,
				finishedAtEpochMs: Date.now() + 999,
			}),
			writeFile(
				join(attemptDirectory, "stdout.txt"),
				`${JSON.stringify({
					ok: false,
					status: "machine_evidence_pending",
					reportPath,
					candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
					treeOid: "b".repeat(40),
					unresolvedSourceValidationCheckCount: 1,
				})}   \n`,
			),
			writeJson(reportPath, {
				kind: "local-deployment-source-validation-evidence-reuse",
				status: "machine_evidence_pending",
				candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
				treeOid: "b".repeat(40),
				sourceValidationCheckResults: [
					{ name: "runtime-typecheck", decision: "reused_source_evidence" },
					mutatedEntry,
				],
			}),
		]);
		const reobserved = await observeStandardLocalRedeploymentStageRecoveryEvidence(
			newDirectory,
			"candidate_bootstrap",
		);
		expect(reobserved).toEqual(evidence);
		expect(
			await reserveLocalDeploymentTargetStageAttempt({
				binding: { ...newFrozen.request, executionId: "f8762817-10cd-494b-be7e-f04c337f0096" },
				stage: "candidate_bootstrap",
				executionDirectory: join(root, "third-execution"),
				attemptNumber: 1,
				recoveryEvidenceSha256: reobserved.evidenceSha256,
				recoveryEvidenceReady: reobserved.recoveryEvidenceReady,
			}),
		).toBe(false);
	});

	it("已撤销且在源码验证中途被信号直接中止（exitCode=null、空 stdout）或 Stop 跳过后续检查时可安全解锁，且兼容发现预算前缀", async () => {
		const temporary = createTempDir("local-deployment-midrun-cancel-source-validation-");
		onTestFinished(temporary.cleanup);
		const root = await realpath(temporary.path);
		const runtimeHome = join(root, "runtime-home");
		const published = join(root, "published-distribution");
		const oldDirectory = join(root, "old-execution");
		const newDirectory = join(root, "new-execution");
		const attemptId = "7a162128-e60a-4ba9-9698-489c1c90c65b";
		const attemptDirectory = join(oldDirectory, "standard-command-originals", `source-validation-${attemptId}`);
		const reportDirectory = join(oldDirectory, "source-validation");
		const checkKey = "bb0249ef";
		const launchToken = "63e65921-e7ec-4e75-887f-32f7ed182d4a";
		const supervisionDir = join(reportDirectory, "source-validation-command-originals", checkKey, "1");
		const nativeSupervisionPath = join(supervisionDir, "native-supervision.json");
		const statePath = join(reportDirectory, "source-validation-execution-state.json");
		const failureDirectory = join(oldDirectory, "stage-failure-originals", "candidate_bootstrap");
		await Promise.all([
			mkdir(runtimeHome, { recursive: true }),
			mkdir(published, { recursive: true }),
			mkdir(attemptDirectory, { recursive: true }),
			mkdir(supervisionDir, { recursive: true }),
			mkdir(failureDirectory, { recursive: true }),
			mkdir(newDirectory, { recursive: true }),
		]);
		const writeJson = (path: string, content: unknown) => writeFile(path, JSON.stringify(content));
		const executorSource = "// 隔离冻结执行器";
		const buildFrozen = (executionId: string, sourceValidationPreparerSha256?: string) => {
			const request = localRedeploymentRequestSchema.parse({
				schemaVersion: 1,
				executionId,
				workspaceId: "test",
				taskId: "e9d09",
				originatingTaskWorktreePath: root,
				sourceCheckoutPath: root,
				candidateSourceCommit: "c".repeat(40),
				deploymentNodeBinaryPath: process.execPath,
				distributionDirectoryPath: published,
				runtimeIdentity: { runtimeHomeDirectoryPath: runtimeHome, runtimeHost: "127.0.0.1", runtimePort: 39886 },
				serviceLaunch: { command: [process.execPath] },
				authorization: { sourceReference: "test", userRequestQuote: "隔离测试" },
			});
			return {
				request,
				requestSha256: localRedeploymentSha256(JSON.stringify(request)),
				executorSha256: localRedeploymentSha256(executorSource),
				npmCliEntrypointPath: process.execPath,
				serviceExecutableSha256: "f".repeat(64),
				...(sourceValidationPreparerSha256 ? { sourceValidationPreparerSha256 } : {}),
				owner: null,
			};
		};
		const preparerStub =
			'process.stdout.write(JSON.stringify({ sourceValidationDiscoveryCompleted: true }) + "\\n");\n';
		const preparerSha256 = localRedeploymentSha256(preparerStub);
		const oldFrozen = buildFrozen("11111111-feab-4729-9c5c-df2a115dee74", preparerSha256);
		const newFrozen = buildFrozen("22222222-0fbc-483a-ad6d-ef3b226eff85", preparerSha256);
		await Promise.all([
			writeFile(join(oldDirectory, "frozen-local-redeployment-executor.mjs"), executorSource),
			writeFile(join(newDirectory, "frozen-local-redeployment-executor.mjs"), executorSource),
			writeFile(join(oldDirectory, "local-redeployment-source-validation-preparer.mjs"), preparerStub),
			writeFile(join(newDirectory, "local-redeployment-source-validation-preparer.mjs"), preparerStub),
			writeJson(join(oldDirectory, "frozen-redeployment-request.json"), oldFrozen),
			writeJson(join(newDirectory, "frozen-redeployment-request.json"), newFrozen),
			writeJson(join(oldDirectory, "redeployment-revocation.json"), {
				executionId: oldFrozen.request.executionId,
				source: "explicit_redeployment_cancel",
				revokedAtEpochMs: Date.now(),
			}),
		]);
		const failureOriginalPath = join(failureDirectory, "d6db2c6a-ddf8-4139-a259-f6943dd7f999.json");
		const boundCommand = [
			oldFrozen.request.deploymentNodeBinaryPath,
			join(oldDirectory, "local-redeployment-source-validation-preparer.mjs"),
			"--source-checkout-path",
			join(oldDirectory, "candidate-source-checkout"),
			"--candidate-source-commit",
			oldFrozen.request.candidateSourceCommit,
			"--runtime-home-directory",
			runtimeHome,
			"--output-directory",
			reportDirectory,
			"--validation-plan",
			join(reportDirectory, "validation-plan.json"),
		];
		await Promise.all([
			writeJson(failureOriginalPath, {
				stage: "candidate_bootstrap",
				error: `LocalRedeploymentStandardCommandFailure: 标准部署命令未成功：source-validation；原件 ${attemptDirectory}`,
				classification: "unclassified_failure",
				logicalResource: "candidate_bootstrap",
			}),
			writeJson(join(attemptDirectory, "result.json"), {
				requestSha256: oldFrozen.requestSha256,
				command: boundCommand,
				cwd: join(oldDirectory, "candidate-source-checkout"),
				exitCode: null,
			}),
			writeFile(join(attemptDirectory, "stdout.txt"), ""),
			writeJson(nativeSupervisionPath, {
				schemaVersion: 1,
				launchToken,
				status: "running",
				supervisorProcessId: 999_999_999,
				supervisorProcessStartIdentity: "Sun Dec 13 04:03:45 2026",
				childProcessId: null,
				childProcessStartIdentity: null,
				processGroupId: 999_999_999,
			}),
			writeJson(statePath, {
				schemaVersion: 1,
				attempts: [
					{
						name: "release-protocol-integration-tests",
						checkKey,
						launchToken,
						status: "running",
						nativeSupervisionPath,
					},
				],
			}),
		]);
		const oldReserveInput = {
			binding: oldFrozen.request,
			stage: "candidate_bootstrap" as const,
			executionDirectory: oldDirectory,
			attemptNumber: 1,
			recoveryEvidenceSha256: null,
			recoveryEvidenceReady: false,
		};
		expect(await reserveLocalDeploymentTargetStageAttempt(oldReserveInput)).toBe(true);
		await recordLocalDeploymentTargetStageFailure({
			...oldReserveInput,
			failure: {
				classification: "unclassified_failure",
				logicalResource: "candidate_bootstrap",
				recoveryCondition: "等待中断检查退出",
				originalErrorReference: failureOriginalPath,
			},
		});

		// 中途被信号杀死的 exitCode=null（空 stdout）：若 native-supervision.json 已落盘真实质量失败（exitCode=1）必须阻断
		await writeJson(nativeSupervisionPath, {
			schemaVersion: 1,
			launchToken,
			status: "completed",
			exitCode: 1,
			signal: null,
			interrupted: false,
			supervisorProcessId: 999_999_999,
			supervisorProcessStartIdentity: "Sun Dec 13 04:03:45 2026",
			childProcessId: 999_999_998,
			childProcessStartIdentity: "Sun Dec 13 04:03:46 2026",
			processGroupId: 999_999_999,
		});
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);

		// 还原为中断中未完成的 native-supervision.json 且进程组已退出：可解锁
		await writeJson(nativeSupervisionPath, {
			schemaVersion: 1,
			launchToken,
			status: "running",
			supervisorProcessId: 999_999_999,
			supervisorProcessStartIdentity: "Sun Dec 13 04:03:45 2026",
			childProcessId: null,
			childProcessStartIdentity: null,
			processGroupId: 999_999_999,
		});
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(true);

		// exitCode=null 时若 source-validation 目录本身被替换为指向外部目录的软链接：必须阻断
		const externalValidationDir = join(root, "external-empty-source-validation");
		await mkdir(externalValidationDir, { recursive: true });
		await rm(reportDirectory, { recursive: true });
		await symlink(externalValidationDir, reportDirectory);
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(false);
		await rm(reportDirectory);
		await mkdir(supervisionDir, { recursive: true });

		// Stop 落在两项检查之间写入「已收到 Stop，不启动后续检查」：可解锁
		const reportPath = join(reportDirectory, "source-validation-evidence-reuse-report.json");
		await Promise.all([
			writeJson(join(attemptDirectory, "result.json"), {
				requestSha256: oldFrozen.requestSha256,
				command: boundCommand,
				cwd: join(oldDirectory, "candidate-source-checkout"),
				exitCode: 2,
			}),
			writeJson(join(attemptDirectory, "stdout.txt"), {
				ok: false,
				status: "machine_evidence_pending",
				reportPath,
				candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
				unresolvedSourceValidationCheckCount: 1,
			}),
			writeJson(statePath, { schemaVersion: 1, attempts: [] }),
			writeJson(reportPath, {
				kind: "local-deployment-source-validation-evidence-reuse",
				status: "machine_evidence_pending",
				candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
				sourceValidationCheckResults: [
					{ name: "runtime-typecheck", decision: "reused_source_evidence" },
					{
						name: "release-protocol-integration-tests",
						decision: "machine_evidence_pending",
						reason: "已收到 Stop，不启动后续检查",
					},
				],
			}),
		]);
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(true);

		// Stop 在某项通过后直接 break（unresolvedSourceValidationCheckCount=0、仅含已通过/复用项）：可解锁
		await Promise.all([
			writeJson(join(attemptDirectory, "stdout.txt"), {
				ok: false,
				status: "machine_evidence_pending",
				reportPath,
				candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
				unresolvedSourceValidationCheckCount: 0,
			}),
			writeJson(reportPath, {
				kind: "local-deployment-source-validation-evidence-reuse",
				status: "machine_evidence_pending",
				candidateSourceCommit: oldFrozen.request.candidateSourceCommit,
				sourceValidationCheckResults: [{ name: "runtime-typecheck", decision: "reused_source_evidence" }],
			}),
		]);
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(newDirectory, "candidate_bootstrap"))
				.recoveryEvidenceReady,
		).toBe(true);

		// 回归验证：LocalRedeploymentStandardCommandFailure 前缀同样命中「证据目录发现预算已用完」分支
		await writeJson(join(attemptDirectory, "stdout.txt"), {
			ok: false,
			status: "machine_evidence_pending",
			reason: "证据目录发现预算已用完",
		});
		const discoveryEvidence = await observeStandardLocalRedeploymentStageRecoveryEvidence(
			newDirectory,
			"candidate_bootstrap",
		);
		expect(discoveryEvidence.recoveryEvidenceReady).toBe(true);
	});
});
