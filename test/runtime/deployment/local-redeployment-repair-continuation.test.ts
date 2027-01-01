import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, realpath, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { buildSignedPackagedBrowserAcceptanceReceipt } from "../../../src/core/packaged-browser-acceptance-receipt-contract";
import { enablePublicFirst, publicDestination } from "../../../src/cross-device-sync/public-first";
import {
	readLocalDeploymentTargetStageRecoveryBudget,
	recordLocalDeploymentTargetStageFailure,
	reserveLocalDeploymentTargetStageAttempt,
} from "../../../src/deployment/local-deployment-target-stage-recovery-budget";
import {
	matchesRecoveryRequest,
	readAutomaticTrainWait,
	readRemovedFollowTime,
} from "../../../src/deployment/local-redeployment-cancelled-quality-failure";
import * as preparation from "../../../src/deployment/local-redeployment-preparation";
import {
	LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME,
	LocalRedeploymentIdentityMismatch,
	localRedeploymentRequestSchema,
	localRedeploymentSha256,
	prepareLocalRedeployment,
	readFrozenLocalRedeploymentRequest,
} from "../../../src/deployment/local-redeployment-preparation";
import {
	observeLocalRedeploymentRepairValidationEligibility,
	prepareLocalRedeploymentRepairContinuation,
	readFailedAutomaticTrain,
} from "../../../src/deployment/local-redeployment-repair-continuation";
import {
	completedTrainChecks,
	LocalRedeploymentFullValidationFailure,
	observeReverifiedTrain,
} from "../../../src/deployment/local-redeployment-reverified-train";
import {
	LocalRedeploymentQualityFailure,
	localRedeploymentStageCommandStatus,
	observeStandardLocalRedeploymentRecoveryEvidence,
	observeStandardLocalRedeploymentStageRecoveryEvidence,
} from "../../../src/deployment/local-redeployment-standard-execution";
import * as preservation from "../../../src/deployment/local-redeployment-state-preservation";
import { createLocalRedeploymentValidationPlans } from "../../../src/deployment/local-redeployment-validation";
import {
	type MainlineTrainRunRecord,
	mainlineTrainStageNameSchema,
	writeMainlineTrainRunRecord,
} from "../../../src/mainline-test-train/mainline-test-train-watermark-store";
import { utteranceRecordSchema } from "../../../src/user-intent-records/utterance-index";
import { writePackagedBrowserAcceptanceReceipt } from "../../../src/validation-cache/packaged-browser-acceptance-receipt-store";
import {
	computeValidationRuntimeEnvironment,
	findActiveOptInRootTestEnvironmentVariables,
	recordSharedValidationReceipt,
} from "../../../src/validation-cache/shared-validation-receipt-store";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

async function createFailedDeploymentFixture(options?: { symlinkDistribution?: boolean; automatic?: boolean }) {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	onTestFinished(fixture.cleanup);
	const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "deployment-source" });
	await writeFile(join(repository.repositoryPath, "source.txt"), "原始候选\n");
	const originalCommit = repository.commitAllRepositoryFilesAtDate({
		message: "原始候选",
		authorAndCommitterIsoDate: "2026-11-16T00:00:00Z",
	});
	const executor = join(fixture.fixtureRootDirectoryPath, "executor.mjs");
	await writeFile(executor, "// 隔离执行器\n");
	await copyFile(
		resolve(".codex/skills/cline-kanban-local-deploy/scripts/prepare-source-validation-with-evidence-reuse.mjs"),
		join(fixture.fixtureRootDirectoryPath, LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME),
	);
	let distributionDirectoryPath = join(repository.repositoryPath, "dist");
	if (options?.symlinkDistribution) {
		const realParent = join(fixture.fixtureRootDirectoryPath, "real-distribution-parent");
		const linkParent = join(fixture.fixtureRootDirectoryPath, "linked-distribution-parent");
		await mkdir(realParent);
		await symlink(realParent, linkParent);
		distributionDirectoryPath = join(linkParent, "nested", "dist");
	}
	const parent = join(fixture.fixtureRootDirectoryPath, "failed-deployment");
	await prepareLocalRedeployment(
		parent,
		{
			schemaVersion: 1,
			executionId: randomUUID(),
			workspaceId: "isolated-repair-workspace",
			taskId: "isolated-repair",
			originatingTaskWorktreePath: repository.repositoryPath,
			sourceCheckoutPath: repository.repositoryPath,
			candidateSourceCommit: originalCommit,
			deploymentNodeBinaryPath: process.execPath,
			distributionDirectoryPath,
			runtimeIdentity: {
				runtimeHomeDirectoryPath: join(fixture.isolatedHomeDirectoryPath, ".cline/kanban"),
				runtimeHost: "127.0.0.1",
				runtimePort: 39884,
			},
			serviceLaunch: { command: [process.execPath] },
			authorization: {
				sourceReference: options?.automatic
					? "kanban.crossDeviceSync.autoDeployAuthorizationQuote"
					: "test:isolated-repair",
				userRequestQuote: "仅隔离部署修复回归",
			},
		},
		executor,
	);
	const frozen = await readFrozenLocalRedeploymentRequest(parent);
	const recordFailure = async (directory: string, executionId: string, candidateSourceCommit: string) => {
		await mkdir(join(directory, "source-validation"), { recursive: true });
		await writeFile(
			join(directory, "owned-command-business-result.json"),
			JSON.stringify({ disposition: "agent_review_ready", deploymentExecutionId: executionId }),
		);
		await writeFile(
			join(directory, "source-validation/source-validation-evidence-reuse-report.json"),
			JSON.stringify({ status: "quality_validation_failed", candidateSourceCommit }),
		);
	};
	await recordFailure(parent, frozen.request.executionId, originalCommit);
	const branch = "deployment-repair/isolated-repair-test";
	repository.runGit(["branch", branch]);
	repository.runGit(["switch", branch]);
	const commitRepair = async () => {
		await writeFile(join(repository.repositoryPath, "repair.txt"), randomUUID());
		return repository.commitAllRepositoryFilesAtDate({
			message: "修复隔离候选",
			authorAndCommitterIsoDate: "2026-11-16T00:01:00Z",
		});
	};
	return { fixture, repository, executor, parent, frozen, branch, commitRepair, recordFailure };
}

describe("部署修复分支接续", () => {
	it("跨任务恢复须核实失败后本卡主会话的本人原话，拒绝转投、撤回与错代", async () => {
		const { frozen } = await createFailedDeploymentFixture();
		const { request } = frozen;
		const owner = {
			taskIncarnationCreatedAtEpochMs: 1,
			conversationSessionId: request.taskId,
			nativeSessionId: randomUUID(),
			runtimeSessionIncarnationId: randomUUID(),
			worktreeIdentity: { realPath: request.originatingTaskWorktreePath, device: 1, inode: 1, createdAtEpochMs: 1 },
		};
		const text = request.authorization.userRequestQuote;
		const message = utteranceRecordSchema.parse({
			v: 1,
			recordType: "utterance",
			utteranceId: request.authorization.sourceReference,
			device: "fixture",
			agent: "codex",
			nativeSessionId: owner.nativeSessionId,
			messageId: "message",
			dedupKey: "key",
			utteredAt: new Date(2000).toISOString(),
			kind: "typed",
			channel: "kanban_task_creation",
			text,
			textSha256: localRedeploymentSha256(text),
			spans: [],
			question: null,
			kanbanTask: {
				workspaceId: request.workspaceId,
				taskId: request.taskId,
				taskCreatedAt: 1,
				conversationSessionId: request.taskId,
			},
			transcript: { path: "fixture", startLine: 1 },
			redactionPolicyVersion: "1",
			classifierVersion: 1,
			collectedAt: new Date().toISOString(),
		});
		const current = { ...frozen, owner };
		expect(matchesRecoveryRequest(current, message, 1000)).toBe(true);
		expect(matchesRecoveryRequest(current, message, 2000)).toBe(false);
		expect(matchesRecoveryRequest(current, { ...message, channel: "kanban_page_message" }, 1000)).toBe(true);
		const terminal = { ...message, channel: "terminal" as const };
		expect(matchesRecoveryRequest(current, terminal, 1000)).toBe(false);
		expect(matchesRecoveryRequest(current, terminal, 1000, "cancelled_train_wait")).toBe(true);
		const card = {
			workUnitType: "kanban_board_card",
			workspaceId: request.workspaceId,
			taskId: "abcde",
			taskIncarnationCreatedAtEpochMs: 1,
		};
		const previous = { ...current, request: { ...request, taskId: card.taskId } };
		const deleted = {
			kanbanBoardCard: card,
			canonicalKanbanBoardCard: card,
			workspaceIdsUsedByTaskIncarnation: [request.workspaceId],
			workspaceRepositoryPath: null,
			currentTitle: null,
			promptFirstParagraph: null,
			lastKnownBoardColumnId: null,
			movedToTrashColumnAt: null,
			permanentlyRemovedFromBoardAt: 1700,
			creationActorKind: null,
			kanbanBoardCardFirstObservationRoute: "task_card_created",
			continuedOnOtherKanbanInstanceAfterPeerTaskRelease: null,
		};
		const query = vi.spyOn(preservation, "queryLocalRedeploymentRuntime");
		onTestFinished(() => {
			query.mockRestore();
		});
		const listener = { processId: 123, processStartTimeText: "original" };
		const readListener = vi.fn(async () => listener);
		const removed = (...candidates: unknown[]) => {
			query.mockResolvedValue({ kanbanBoardCardIdentityCandidates: candidates });
			return readRemovedFollowTime(previous, 1500, 1600, readListener);
		};
		expect(await readRemovedFollowTime(previous, 1500, 1600, async () => null)).toBeNull();
		expect(query).not.toHaveBeenCalled();
		readListener
			.mockResolvedValueOnce(listener)
			.mockResolvedValueOnce({ ...listener, processStartTimeText: "restarted" });
		expect(await removed(deleted)).toBeNull();
		const after = await removed(deleted);
		expect(query).toHaveBeenCalledWith(
			previous.request,
			"workUnit.resolveKanbanBoardCardIdentityByBareTaskId",
			undefined,
			{ bareTaskId: card.taskId },
		);
		expect(after).toBe(1700);
		if (after === null) throw new Error("未读到原卡删除记录");
		expect(matchesRecoveryRequest(current, terminal, after, "cancelled_train_wait")).toBe(true);
		expect(
			matchesRecoveryRequest(
				current,
				{ ...terminal, utteredAt: new Date(1600).toISOString() },
				after,
				"cancelled_train_wait",
			),
		).toBe(false);
		expect(await removed()).toBeNull();
		expect(await removed(deleted, deleted)).toBeNull();
		const other = { ...card, workspaceId: "unrelated" };
		expect(
			await removed(deleted, {
				...deleted,
				kanbanBoardCard: other,
				workspaceIdsUsedByTaskIncarnation: undefined,
			}),
		).toBeNull();
		expect(
			await removed(deleted, {
				...deleted,
				kanbanBoardCard: other,
				canonicalKanbanBoardCard: other,
				workspaceIdsUsedByTaskIncarnation: [other.workspaceId],
			}),
		).toBe(1700);
		for (const change of [
			{ kanbanBoardCard: { ...card, taskIncarnationCreatedAtEpochMs: 2 } },
			{ canonicalKanbanBoardCard: { ...card, workspaceId: "elsewhere" } },
			{ workspaceIdsUsedByTaskIncarnation: [request.workspaceId, "elsewhere"] },
			{ continuedOnOtherKanbanInstanceAfterPeerTaskRelease: undefined },
			{ permanentlyRemovedFromBoardAt: null },
			{ permanentlyRemovedFromBoardAt: 1400 },
			{ permanentlyRemovedFromBoardAt: Date.now() + 60_000 },
		])
			expect(await removed({ ...deleted, ...change })).toBeNull();
		expect(
			matchesRecoveryRequest(
				current,
				{ ...terminal, spans: [{ kind: "program_delivered", start: 0, end: 1 }] },
				1000,
				"cancelled_train_wait",
			),
		).toBe(false);
		expect(
			matchesRecoveryRequest(current, { ...terminal, nativeSessionId: randomUUID() }, 1000, "cancelled_train_wait"),
		).toBe(false);
		expect(
			matchesRecoveryRequest(
				current,
				{ ...message, spans: [{ kind: "program_delivered", start: 0, end: 1 }] },
				1000,
			),
		).toBe(false);
		expect(matchesRecoveryRequest(current, { ...message, supersededBy: "later" }, 1000)).toBe(false);
		expect(matchesRecoveryRequest(current, { ...message, nativeSessionId: randomUUID() }, 1000)).toBe(false);
		expect(matchesRecoveryRequest(current, { ...message, kanbanTask: null }, 1000)).toBe(false);
	});
	it("自动跟进只承认绑定原请求且每次均未拿到列车的等待记录", async () => {
		const { parent, frozen, repository } = await createFailedDeploymentFixture({ automatic: true });
		const record = {
			schemaVersion: 1,
			requestSha256: frozen.requestSha256,
			candidateSourceCommit: frozen.request.candidateSourceCommit,
			status: "environment_blocked",
			reason: "列车正被其他运行占用，等待同一提交的完整验证结论",
			trainRunId: null,
			trainOutcome: null,
			remediation: null,
			updatedAtEpochMs: 1000,
		};
		const file = join(parent, "mainline-train-validation.json");
		const root = join(parent, "mainline-train-validation");
		await mkdir(root);
		await writeFile(file, JSON.stringify(record));
		const read = () => readAutomaticTrainWait(parent, frozen);
		expect(await read()).toBeNull();
		const attempt = async (name: string, outcome: string) => {
			const dir = join(root, name);
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, "stdout.txt"), JSON.stringify({ outcome }));
		};
		await attempt("train-100-12345678", "already_running");
		await attempt("train-200-12345678", "already_running");
		expect(await read()).toMatchObject({
			suite: "root-tests",
			finishedAtEpochMs: 1000,
			treeOid: repository.runGit(["rev-parse", `${record.candidateSourceCommit}^{tree}`]).stdout.trim(),
		});
		for (const change of [
			{ trainOutcome: "failed" },
			{ trainRunId: "train-actual" },
			{ requestSha256: "wrong" },
			{ candidateSourceCommit: "another" },
			{ reason: "other" },
		]) {
			await writeFile(file, JSON.stringify({ ...record, ...change }));
			expect(await read()).toBeNull();
		}
		await writeFile(file, JSON.stringify(record));
		await attempt("train-100-12345678", "failed");
		expect(await read()).toBeNull();
	});
	it.each(["root-tests", "typecheck", "packaged-browser-acceptance"] as const)(
		"完整前验 %s 先于源码报告失败，绑定原件且只解锁一次修复验证",
		async (failedStage) => {
			const f = await createFailedDeploymentFixture({ automatic: true });
			const parent = await realpath(f.parent);
			const directory = join(await realpath(f.fixture.fixtureRootDirectoryPath), "train-repair");
			const { request, requestSha256 } = f.frozen;
			const report = join(parent, "source-validation/source-validation-evidence-reuse-report.json");
			await unlink(report);
			vi.stubEnv("HOME", f.fixture.isolatedHomeDirectoryPath);
			vi.stubEnv("KANBAN_PACKAGED_BROWSER_ACCEPTANCE_RECEIPT_STORE_DIR", join(parent, "browser-receipts"));
			vi.stubEnv("KANBAN_SHARED_VALIDATION_RECEIPT_STORE_DIR", join(parent, "receipts"));
			vi.stubEnv("KANBAN_MAINLINE_TEST_TRAIN_STATE_DIR", join(parent, "trains"));
			onTestFinished(() => {
				vi.unstubAllEnvs();
			});
			const { worktreePath } = f.repository.createLinkedWorktree({
				branchName: "failed-train-candidate",
				worktreeDirectoryName: "candidate-source-checkout",
				isolatedWorktreeParentDirectoryPath: parent,
			});
			const runId = "train-12345-abcdef12";
			const stage = "candidate_bootstrap";
			const error = `LocalRedeploymentQualityFailure: 同一候选的完整列车 ${runId} 失败，禁止发布`;
			const originalErrorReference = join(parent, "stage-failure-originals", stage, "failure.json");
			await mkdir(dirname(originalErrorReference), { recursive: true });
			await writeFile(originalErrorReference, JSON.stringify({ stage, error, sourcePath: null }));
			const result = {
				disposition: "agent_review_ready",
				deploymentExecutionId: request.executionId,
				requestSha256,
				error,
			};
			await writeFile(join(parent, "owned-command-business-result.json"), JSON.stringify(result));
			const failure = {
				classification: "unclassified_failure" as const,
				logicalResource: stage,
				originalErrorReference,
				recoveryCondition: "修复后重新完整验证",
			};
			const attempt = { binding: request, stage, executionDirectory: parent, attemptNumber: 1 } as const;
			await reserveLocalDeploymentTargetStageAttempt({
				...attempt,
				recoveryEvidenceSha256: null,
				recoveryEvidenceReady: true,
			});
			await recordLocalDeploymentTargetStageFailure({ ...attempt, failure });
			const repair = { ...request, executionId: randomUUID(), candidateSourceCommit: await f.commitRepair() };
			const prepare = () =>
				prepareLocalRedeploymentRepairContinuation(directory, repair, f.executor, parent, f.branch);
			const observe = () => observeLocalRedeploymentRepairValidationEligibility(directory, failure);
			await expect(prepare()).rejects.toThrow("列车失败证据");
			const trainPath = join(parent, "mainline-train-validation.json");
			const train = {
				schemaVersion: 1,
				requestSha256,
				candidateSourceCommit: request.candidateSourceCommit,
				status: "concluded",
				trainOutcome: "failed",
				trainRunId: runId,
				reason: null,
				remediation: null,
				updatedAtEpochMs: Date.now(),
			};
			await writeFile(trainPath, JSON.stringify(train));
			await expect(prepare()).rejects.toThrow("列车失败证据");
			const { receipt, receiptPath } = await recordSharedValidationReceipt({
				repositoryPath: worktreePath,
				subtreeScope: "full-tree",
				suiteScope: failedStage === "packaged-browser-acceptance" ? "root-tests" : failedStage,
				argv: ["npm", "run", failedStage === "typecheck" ? "typecheck" : "test"],
				status: "failed",
				exitCode: 1,
				producerKind: "mainline-test-train",
				producerRunId: runId,
				startedAtIso: new Date(1000).toISOString(),
				concludedAtIso: new Date(2000).toISOString(),
				stdoutContent: "failed",
				stderrContent: "test failure",
			});
			const root = computeValidationRuntimeEnvironment(worktreePath);
			const { gitCommonDirectory, treeOid, commitSha, startedAtIso, concludedAtIso } = receipt;
			const record: MainlineTrainRunRecord = {
				gitCommonDirectory,
				runId,
				schemaVersion: 1,
				baseRef: "main",
				platformKey: root.platformKey,
				environmentKeySha256: root.environmentKeySha256,
				status: "failed",
				startedAtIso,
				concludedAtIso,
				targetCommitSha: commitSha,
				targetTreeOid: treeOid,
				previousWatermarkCommitSha: null,
				batchedCommitShas: [commitSha],
				stages: [
					{
						stage: failedStage,
						status: "failed",
						durationMs: 1000,
						exitCode: 1,
						receiptPath: failedStage === "packaged-browser-acceptance" ? null : receiptPath,
						failingTestFiles: ["test/sample.test.ts"],
						errorSummary:
							failedStage === "packaged-browser-acceptance"
								? "主线列车隔离构建生产包失败 (exitCode=1): build"
								: "test failure",
					},
				],
				failingTestFiles: ["test/sample.test.ts"],
				receiptPaths: failedStage === "packaged-browser-acceptance" ? {} : { [failedStage]: receiptPath },
				triageReportPath: null,
			};
			const storeRun = () => writeMainlineTrainRunRecord({ gitCommonDirectory, record });
			const primary = record.stages[0];
			const initial = { ...primary };
			primary.receiptPath = null;
			primary.exitCode = 143;
			primary.errorSummary = "阶段中断";
			const savedPaths = record.receiptPaths;
			record.receiptPaths = {};
			await storeRun();
			await expect(prepare()).rejects.toThrow("列车失败阶段");
			Object.assign(primary, initial);
			record.receiptPaths = savedPaths;
			await storeRun();
			const automatic = () => readFailedAutomaticTrain(parent, f.frozen, originalErrorReference);
			if (failedStage === "root-tests") {
				await expect(automatic()).resolves.toMatchObject({ suite: "root-tests", treeOid, finishedAtEpochMs: 2000 });
				await expect(
					readFailedAutomaticTrain(
						parent,
						{
							...f.frozen,
							request: { ...request, authorization: { ...request.authorization, sourceReference: "manual" } },
						},
						originalErrorReference,
					),
				).resolves.toBeNull();
			} else {
				await expect(automatic()).resolves.toBeNull();
			}
			if (failedStage === "root-tests") {
				record.stages.push({ ...initial, receiptPath: null, durationMs: 0, errorSummary: "整轮列车内容指纹漂移" });
				await storeRun();
				await expect(automatic()).resolves.toBeNull();
			}
			if (failedStage === "typecheck") {
				const digest = "1".repeat(64);
				const browser = buildSignedPackagedBrowserAcceptanceReceipt({
					kind: "cline-kanban-packaged-browser-acceptance-receipt",
					schemaVersion: 1,
					receiptId: randomUUID(),
					sourceIdentity: { commitSha, treeOid, contentManifestSha256: receipt.contentManifestSha256 },
					artifactIdentity: {
						distributionSha256: digest,
						runtimeDistributionSha256: digest,
						webUiRuntimeAssetsSha256: digest,
						cliEntrypointSha256: digest,
						appVersion: "1.0.0",
					},
					producer: {
						producerKind: "mainline-test-train",
						producerRunId: runId,
						machineId: null,
						osPlatform: process.platform,
						cpuArch: process.arch,
						nodeVersion: process.version,
						nodeModulesAbi: process.versions.modules,
						browserEngine: "chromium",
						browserVersion: null,
						playwrightVersion: "1.58.2",
					},
					checks: {
						mockPackagedE2e: {
							status: "environment_blocked",
							specFingerprintSha256: digest,
							passedCount: 0,
							failedCount: 0,
							durationMs: 1,
							diagnosticCode: "sandbox_blocked",
							reusedFromReceiptId: null,
						},
						isolatedRealRuntimeSmoke: {
							status: "not_run",
							specFingerprintSha256: digest,
							durationMs: 0,
							assertions: {
								assetsHealthy: false,
								zeroErrorBoundary: false,
								zeroPageErrors: false,
								initialSnapshotLoaded: false,
								liveDeltaUpdated: false,
								postReloadLiveDeltaUpdated: false,
							},
							diagnosticCode: null,
							reusedFromReceiptId: null,
						},
					},
					overallStatus: "environment_blocked",
					failureSummary: "sandbox",
					startedAtIso,
					concludedAtIso,
				});
				const { storeReceiptPath } = await writePackagedBrowserAcceptanceReceipt({ receipt: browser });
				record.receiptPaths["packaged-browser-acceptance"] = storeReceiptPath;
				record.stages.push({
					...initial,
					stage: "packaged-browser-acceptance",
					receiptPath: storeReceiptPath,
					exitCode: 2,
				});
				await storeRun();
				await writeFile(storeReceiptPath, JSON.stringify({ ...browser, receiptId: "changed" }));
				await expect(prepare()).rejects.toThrow("列车失败阶段");
				await writePackagedBrowserAcceptanceReceipt({ receipt: browser });
			}
			await storeRun();
			await writeFile(report, "{");
			await expect(prepare()).rejects.toThrow();
			await unlink(report);
			await expect(prepare()).resolves.toMatchObject({ repairContinuation: { repairAttemptNumber: 1 } });
			record.triageReportPath = join(parent, "later-triage.json");
			await storeRun();
			expect((await observe())?.recoveryEvidenceReady).toBe(true);
			await writeFile(trainPath, JSON.stringify({ ...train, trainRunId: "other" }));
			expect(await observe()).toBeNull();
			await writeFile(trainPath, JSON.stringify(train));

			const backup = join(parent, "train-copy.json");
			await copyFile(trainPath, backup);
			await unlink(trainPath);
			await symlink(backup, trainPath);
			expect(await observe()).toBeNull();
			await unlink(trainPath);
			await copyFile(backup, trainPath);
			if (failedStage !== "packaged-browser-acceptance") {
				await writeFile(receipt.stderrPath, "changed");
				expect(await observe()).toBeNull();
				await writeFile(receipt.stderrPath, "test failure");
			}
			const proof = await observeStandardLocalRedeploymentRecoveryEvidence(directory);
			expect(proof.recoveryEvidenceReady).toBe(true);
			const retry = {
				binding: repair,
				stage,
				executionDirectory: directory,
				attemptNumber: 2,
				recoveryEvidenceSha256: proof.evidenceSha256,
				recoveryEvidenceReady: proof.recoveryEvidenceReady === true,
			} as const;
			expect(await reserveLocalDeploymentTargetStageAttempt(retry)).toBe(true);
			await expect(prepare()).resolves.toMatchObject({ repairContinuation: { repairAttemptNumber: 1 } });
			expect(await reserveLocalDeploymentTargetStageAttempt({ ...retry, attemptNumber: 3 })).toBe(false);
			expect(await observe()).toBeNull();
		},
	);
	it("快验后列车红灯只接受已绑定前序同树更新的完整绿灯，后续红灯或证据损坏继续阻断", async () => {
		const f = await createFailedDeploymentFixture();
		const root = await realpath(f.fixture.fixtureRootDirectoryPath);
		const parent = await realpath(f.parent);
		for (const key of findActiveOptInRootTestEnvironmentVariables()) vi.stubEnv(key, undefined);
		vi.stubEnv("HOME", f.fixture.isolatedHomeDirectoryPath);
		vi.stubEnv("KANBAN_SHARED_VALIDATION_RECEIPTS", "1");
		await mkdir(join(root, "store"));
		await symlink(join(root, "store"), join(root, "store-alias"), "dir");
		vi.stubEnv("KANBAN_SHARED_VALIDATION_RECEIPT_STORE_DIR", join(root, "store-alias", "receipts"));
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const write = (file: string, value: unknown) => writeFile(file, JSON.stringify(value));
		const metadata = await stat(f.repository.repositoryPath);
		const task = {
			taskIncarnationCreatedAtEpochMs: 1,
			worktreeIdentity: {
				realPath: await realpath(f.repository.repositoryPath),
				device: metadata.dev,
				inode: metadata.ino,
				createdAtEpochMs: metadata.birthtimeMs,
			},
		};
		const owner = {
			...task,
			conversationSessionId: "isolated-repair",
			nativeSessionId: randomUUID(),
			runtimeSessionIncarnationId: randomUUID(),
		};
		const request = localRedeploymentRequestSchema.parse({
			...f.frozen.request,
			sourceValidationProfile: "fast_then_background",
		});
		const frozen = {
			...f.frozen,
			request,
			requestSha256: localRedeploymentSha256(JSON.stringify(request)),
			owner,
		};
		await write(join(parent, "frozen-redeployment-request.json"), frozen);
		const { worktreePath } = f.repository.createLinkedWorktree({
			branchName: "failed-candidate",
			worktreeDirectoryName: "candidate-source-checkout",
			isolatedWorktreeParentDirectoryPath: parent,
		});
		const sourceCheckoutPath = await realpath(worktreePath);
		const rootEnvironment = computeValidationRuntimeEnvironment(sourceCheckoutPath, { dependencyScope: "root" });
		const recordTrain = (
			result: Awaited<ReturnType<typeof recordSharedValidationReceipt>>,
			runId: string,
			{ partial = false, environmentKeySha256 = rootEnvironment.environmentKeySha256, failedAt = 0 } = {},
		) => {
			const { receipt, receiptPath } = result;
			const { gitCommonDirectory, treeOid, commitSha } = receipt;
			const stages = mainlineTrainStageNameSchema.options.filter((name) => !partial || name === "root-tests");
			return writeMainlineTrainRunRecord({
				gitCommonDirectory,
				record: {
					gitCommonDirectory,
					runId,
					schemaVersion: 1,
					baseRef: "main",
					platformKey: rootEnvironment.platformKey,
					environmentKeySha256,
					status: failedAt ? "failed" : "passed",
					startedAtIso: receipt.startedAtIso,
					concludedAtIso: failedAt ? new Date(failedAt).toISOString() : receipt.concludedAtIso,
					targetCommitSha: commitSha,
					targetTreeOid: treeOid,
					previousWatermarkCommitSha: null,
					batchedCommitShas: [commitSha],
					stages: stages.map((stage) => ({
						stage,
						status:
							failedAt && stage === "packaged-browser-acceptance"
								? "failed"
								: stage === "root-tests" && runId !== receipt.producerRunId
									? "reused"
									: "passed",
						durationMs: 0,
						exitCode: failedAt && stage === "packaged-browser-acceptance" ? 1 : 0,
						receiptPath: stage === "root-tests" ? receiptPath : null,
						failingTestFiles: [],
						errorSummary: null,
					})),
					failingTestFiles: [],
					receiptPaths: { "root-tests": receiptPath },
					triageReportPath: null,
				},
			});
		};
		const receipt = async (
			status: "failed" | "passed",
			n: number,
			producerKind: "mainline-test-train" | "manual-check" = "mainline-test-train",
		) => {
			const runId = `isolated-train-${n}`;
			const result = await recordSharedValidationReceipt({
				repositoryPath: sourceCheckoutPath,
				subtreeScope: "full-tree",
				suiteScope: "root-tests",
				argv: ["npm", "run", "test"],
				status,
				exitCode: status === "passed" ? 0 : 1,
				producerKind,
				producerRunId: runId,
				startedAtIso: new Date(1000 * n).toISOString(),
				concludedAtIso: new Date(1000 * n + 500).toISOString(),
				stdoutContent: "isolated output",
				stderrContent: "",
			});
			if (producerKind === "mainline-test-train" && status === "passed") await recordTrain(result, runId);
			return result;
		};
		const red = await receipt("failed", 1);
		const stage = "candidate_bootstrap" as const;
		const error = `LocalRedeploymentQualityFailure: 已有相同候选的完整验证失败证据 ${red.receiptPath}`;
		const failure = new LocalRedeploymentFullValidationFailure(stage, red.receiptPath);
		expect(String(failure)).toBe(error);
		expect(localRedeploymentStageCommandStatus(failure)).toBe("quality_validation_failed");
		const originalErrorReference = join(parent, "stage-failure-originals", stage, "failure.json");
		await mkdir(join(parent, "stage-failure-originals", stage), { recursive: true });
		await write(originalErrorReference, { stage, error, sourcePath: null });
		await write(join(parent, "owned-command-business-result.json"), {
			disposition: "agent_review_ready",
			deploymentExecutionId: request.executionId,
			requestSha256: frozen.requestSha256,
			error,
		});
		const original = {
			candidateSourceCommit: request.candidateSourceCommit,
			sourceCheckoutPath,
			treeOid: red.receipt.treeOid,
			contentManifestSha256: red.receipt.contentManifestSha256,
		};
		const filename = "source-validation-evidence-reuse-report.json";
		await write(join(parent, "source-validation", filename), { ...original, status: "passed" });
		await mkdir(join(parent, "full-runtime-validation"));
		const fullPath = join(parent, "full-runtime-validation", filename);
		const full = {
			...original,
			status: "inspection_complete",
			availableSourceValidationChecks: [
				{ status: "failed", evidencePath: red.receiptPath, evidenceSha256: red.receiptSha256 },
				{ status: "unproven", evidencePath: join(root, "unreadable-lint.json"), evidenceSha256: null },
			],
			sourceValidationCheckResults: [
				{ name: "runtime-tests", decision: "quality_validation_failed", evidencePath: red.receiptPath },
			],
		};
		await write(fullPath, full);
		const input = {
			stage,
			binding: request,
			executionDirectory: parent,
			attemptNumber: 1,
			recoveryEvidenceSha256: null,
			recoveryEvidenceReady: false,
		};
		expect(await reserveLocalDeploymentTargetStageAttempt(input)).toBe(true);
		await recordLocalDeploymentTargetStageFailure({
			...input,
			failure: {
				classification: "unclassified_failure",
				logicalResource: stage,
				recoveryCondition: "等最新整树收据",
				originalErrorReference,
			},
		});
		const directory = join(root, "fresh");
		const next = localRedeploymentRequestSchema.parse({
			...request,
			sourceValidationProfile: "full_before_publication",
			executionId: randomUUID(),
			candidateSourceCommit: await f.commitRepair(),
			previousDeploymentExecution: { executionId: request.executionId, executionDirectory: parent },
		});
		await prepareLocalRedeployment(directory, next, f.executor);
		const current = await readFrozenLocalRedeploymentRequest(directory);
		const currentOwner = { ...owner, runtimeSessionIncarnationId: randomUUID() };
		const resolveOwner = vi
			.spyOn(preparation, "resolveLocalRedeploymentCurrentOwner")
			.mockResolvedValue(currentOwner);
		onTestFinished(() => {
			resolveOwner.mockRestore();
		});
		await write(join(directory, "frozen-redeployment-request.json"), {
			...current,
			owner: currentOwner,
		});
		const observe = () => observeStandardLocalRedeploymentRecoveryEvidence(directory);
		const budget = await readLocalDeploymentTargetStageRecoveryBudget(current.request, stage);
		if (!budget) throw new Error("首次部署未登记准备阶段预算");
		const bound = await readFrozenLocalRedeploymentRequest(directory);
		expect(await observeReverifiedTrain(directory, bound, budget)).toBeNull();
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		await receipt("passed", 1.5);
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		await receipt("passed", 1.8, "manual-check");
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		const pass = await receipt("passed", 2);
		const verified = { ...pass, receiptPath: await realpath(pass.receiptPath) };
		const waitCheck = (at: number) =>
			completedTrainChecks(sourceCheckoutPath, pass.receipt.commitSha, pass.receipt.treeOid, "root-tests", true, {
				commit: f.frozen.request.candidateSourceCommit,
				endedAt: at,
			});
		// 2000 启动、2500 完成。排队期间已经在跑的列车可以在超时后完成。
		expect((await waitCheck(2200))(verified)).toBe(true);
		expect((await waitCheck(2500))(verified)).toBe(false);
		const proof = await observe();
		expect(proof.recoveryEvidenceReady).toBe(true);
		// 只读观察与监督器派发必须得到相同证据，测试范围覆盖开关仍然阻断。
		vi.stubEnv("KANBAN_COMMAND_EXECUTION_ID", randomUUID());
		vi.stubEnv("KANBAN_COMMAND_EXECUTION_REVOCATION_FILE", join(root, "revoke.json"));
		expect(await observe()).toEqual(proof);
		vi.stubEnv("RUN_PACKAGED_TESTS", "1");
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		vi.stubEnv("RUN_PACKAGED_TESTS", undefined);
		const withRequest = (overrides: Partial<typeof next>) =>
			observeReverifiedTrain(directory, { ...bound, request: { ...next, ...overrides } }, budget);

		// 完整前验引用旧红灯，执行记录须证明本次没有运行失败的测试。
		const rejected = join(parent, "standard-command-originals", `source-validation-${randomUUID()}`);
		const rejection = `LocalRedeploymentQualityFailure: 源码验证真实失败，读取 ${rejected}`;
		const fullRequest = { ...request, sourceValidationProfile: "full_before_publication" as const };
		const sha = localRedeploymentSha256(JSON.stringify(fullRequest));
		const output = join(parent, "source-validation");
		const path = join(output, filename);
		const planFile = join(parent, "frozen-source-validation-plan.json");
		const fullPlan = createLocalRedeploymentValidationPlans(frozen, { fast: false }).source;
		await write(planFile, fullPlan);
		const copied = join(output, `frozen-source-validation-preparer-${frozen.sourceValidationPreparerSha256}.mjs`);
		await copyFile(join(parent, LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME), copied);
		const report = {
			gitCommonDirectory: red.receipt.gitCommonDirectory,
			frozenSourceValidationPreparerSha256: frozen.sourceValidationPreparerSha256,
			...original,
			status: "quality_validation_failed",
			kind: "local-deployment-source-validation-evidence-reuse",
			availableSourceValidationChecks: full.availableSourceValidationChecks,
			sourceValidationCheckResults: [
				{ name: "runtime-typecheck", decision: "reused_source_evidence" },
				{ name: "web-typecheck", decision: "reused_source_evidence" },
				...full.sourceValidationCheckResults,
			],
		};
		const command = [
			request.deploymentNodeBinaryPath,
			join(parent, "local-redeployment-source-validation-preparer.mjs"),
			"--source-checkout-path",
			sourceCheckoutPath,
			"--candidate-source-commit",
			request.candidateSourceCommit,
			"--runtime-home-directory",
			request.runtimeIdentity.runtimeHomeDirectoryPath,
			"--output-directory",
			output,
			"--source-validation-evidence-file-path",
			red.receiptPath,
			"--validation-plan",
			join(parent, "frozen-source-validation-plan.json"),
		];
		const intent = { command, cwd: sourceCheckoutPath, requestSha256: sha, startedAtEpochMs: 1600 };
		await mkdir(rejected, { recursive: true });
		await write(join(rejected, "intent.json"), intent);
		const result = { ...intent, exitCode: 1, finishedAtEpochMs: 1700 };
		await write(join(rejected, "result.json"), result);
		await write(join(rejected, "stdout.txt"), {
			...original,
			status: "quality_validation_failed",
			ok: false,
			reportPath: path,
			executedMissingSourceValidationCheckCount: 0,
			unresolvedSourceValidationCheckCount: 1,
		});
		const state = join(output, "source-validation-execution-state.json");
		const business = join(parent, "owned-command-business-result.json");
		const evidence = {
			disposition: "agent_review_ready",
			deploymentExecutionId: request.executionId,
			requestSha256: sha,
			error: rejection,
		};
		await write(join(parent, "frozen-redeployment-request.json"), {
			...frozen,
			request: fullRequest,
			requestSha256: sha,
		});
		await write(originalErrorReference, { stage, error: rejection, sourcePath: null });
		await write(business, evidence);
		await write(path, report);
		await write(state, { attempts: [] });
		const scopedRequest = { ...next, candidateSourceCommit: request.candidateSourceCommit };
		const scopedFrozen = {
			...bound,
			request: scopedRequest,
			requestSha256: localRedeploymentSha256(JSON.stringify(scopedRequest)),
		};
		await write(join(directory, "frozen-redeployment-request.json"), scopedFrozen);
		const replay = () =>
			observeReverifiedTrain(directory, scopedFrozen, {
				...budget,
				attempts: budget.attempts.map((a) => ({ ...a, reservedAtEpochMs: 1500 })),
			});
		const freshProof = await replay();
		expect(freshProof).toMatchObject({ recoveryEvidenceReady: true });
		expect(await freshProof?.revalidateEvidence?.()).toBe(true);
		await write(planFile, { commands: [] });
		expect(await freshProof?.revalidateEvidence?.()).toBe(false);
		await write(planFile, fullPlan);
		const priorLink = join(parent, "deployment-repair-continuation.json");
		await write(priorLink, {});
		expect(await replay()).toBeNull();
		await unlink(priorLink);
		expect(await withRequest({})).toBeNull();
		await write(join(rejected, "result.json"), { ...result, finishedAtEpochMs: 2050 });
		expect(await replay()).toBeNull();
		await write(join(rejected, "result.json"), result);
		await write(state, { attempts: [{ status: "failed" }] });
		expect(await replay()).toBeNull();
		await write(state, { attempts: [] });
		await write(path, { ...report, availableSourceValidationChecks: [] });
		expect(await replay()).toBeNull();
		await write(join(directory, "frozen-redeployment-request.json"), bound);
		await write(join(parent, "frozen-redeployment-request.json"), frozen);
		await write(originalErrorReference, { stage, error, sourcePath: null });
		await write(business, { ...evidence, requestSha256: frozen.requestSha256, error });
		await write(path, { ...original, status: "passed" });
		expect(await withRequest({ previousDeploymentExecution: undefined })).toBeNull();
		expect(await withRequest({ serviceLaunch: { command: ["other"] } })).toBeNull();
		expect(await withRequest({ authorization: { ...next.authorization, sourceReference: "other" } })).toBeNull();
		expect(
			await withRequest({
				packagedBrowserAcceptancePolicy: { allowHeadlessProtocolFallbackWhenLayerAReused: true },
			}),
		).toBeNull();
		expect(await withRequest({ sourceValidationEvidenceFilePaths: [join(root, "new-proof")] })).toEqual(proof);
		expect(await withRequest({ candidateSourceCommit: request.candidateSourceCommit })).toEqual(proof);
		const unrelated = f.repository.runGit(["commit-tree", original.treeOid, "-m", "无关根提交"]).stdout.trim();
		await expect(withRequest({ candidateSourceCommit: unrelated })).rejects.toMatchObject({ code: 1 });
		expect(
			await observeReverifiedTrain(
				directory,
				{ ...bound, owner: null, previousDeploymentTaskIdentity: task },
				budget,
			),
		).toBeNull();
		expect(
			await observeReverifiedTrain(
				directory,
				{ ...bound, owner: { ...currentOwner, conversationSessionId: "other" } },
				budget,
			),
		).toBeNull();
		resolveOwner.mockRejectedValueOnce(new preparation.LocalRedeploymentOwnerInactive("持久 Stop"));
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		for (const file of ["redeployment-revocation.json", "local-deployment-execution.json"]) {
			await write(join(parent, file), {});
			expect((await observe()).recoveryEvidenceReady).toBe(false);
			await unlink(join(parent, file));
		}
		await write(fullPath, { ...full, treeOid: "0".repeat(40) });
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		await write(fullPath, { ...full, availableSourceValidationChecks: [] });
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		await write(join(root, "alias.json"), full);
		await unlink(fullPath);
		await symlink(join(root, "alias.json"), fullPath);
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		await unlink(fullPath);
		await write(fullPath, full);
		await write(originalErrorReference, { stage, error: "其他失败", sourcePath: null });
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		await write(originalErrorReference, { stage, error, sourcePath: null });
		await writeFile(pass.receipt.stdoutPath, "tampered");
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		await receipt("passed", 3);
		const retryProof = await observe();
		expect(retryProof.recoveryEvidenceReady).toBe(true);
		await receipt("passed", 3.25, "manual-check");
		expect(await observe()).toEqual(retryProof);
		await receipt("failed", 4);
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		const manual = await receipt("passed", 5, "manual-check");
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		const runId = randomUUID();
		await recordTrain(manual, runId, { partial: true });
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		expect(manual.receipt.environment.environmentKeySha256).not.toEqual(rootEnvironment.environmentKeySha256);
		await recordTrain(manual, runId, { environmentKeySha256: manual.receipt.environment.environmentKeySha256 });
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		const runPath = await recordTrain(manual, runId);
		await writeFile(runPath.replace(/\.json$/, ".telemetry.json"), "{");
		const reused = await observe();
		expect(reused.recoveryEvidenceReady).toBe(true);
		await receipt("passed", 5.25, "manual-check");
		expect(await observe()).toEqual(reused);
		const laterRun = await recordTrain(manual, randomUUID(), { failedAt: 5900 });
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		const laterPass = await receipt("passed", 6);
		const match = { ...laterPass, receiptPath: await realpath(laterPass.receiptPath) };
		// 普通复验可凭较新的完整绿灯解除旧红灯，但已有失败的提交不再是单纯的占用等待。
		expect(
			(await completedTrainChecks(sourceCheckoutPath, match.receipt.commitSha, match.receipt.treeOid))(match),
		).toBe(true);
		expect((await waitCheck(2200))(match)).toBe(false);
		await writeFile(laterRun, "{");
		expect((await observe()).recoveryEvidenceReady).toBe(false);
		await unlink(laterRun);
		const ready = await observe();
		expect(ready.recoveryEvidenceReady).toBe(true);
		const retry = {
			stage,
			binding: next,
			executionDirectory: directory,
			attemptNumber: 2,
			recoveryEvidenceSha256: ready.evidenceSha256,
			recoveryEvidenceReady: ready.recoveryEvidenceReady === true,
		};
		expect(await reserveLocalDeploymentTargetStageAttempt(retry)).toBe(true);
		expect(await reserveLocalDeploymentTargetStageAttempt({ ...retry, attemptNumber: 3 })).toBe(false);
		await receipt("passed", 7);
		expect((await observe()).recoveryEvidenceReady).toBe(false);
	}, 30000);

	it("Remote-first 未发布的修复不能占用尝试次数，远端接受后从首次开始", async () => {
		const f = await createFailedDeploymentFixture();
		const origin = f.fixture.createBareRepository({ repositoryDirectoryName: "public.git" });
		f.repository.runGit(["remote", "add", "origin", origin.repositoryPath]);
		f.repository.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		const path = f.repository.repositoryPath;
		await enablePublicFirst(path, (await publicDestination(path)).fingerprint);
		const candidateSourceCommit = await f.commitRepair();
		const directory = join(f.fixture.fixtureRootDirectoryPath, "public-repair");
		const prepare = () =>
			prepareLocalRedeploymentRepairContinuation(
				directory,
				{ ...f.frozen.request, executionId: randomUUID(), candidateSourceCommit },
				f.executor,
				f.parent,
				f.branch,
			);
		await expect(prepare()).rejects.toThrow(/origin\/main/);
		await expect(readFile(join(directory, "deployment-repair-continuation.json"))).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(
			(await readdir(join(f.parent, "deployment-repair-continuations"))).filter((name) => name.endsWith(".json")),
		).toHaveLength(0);
		f.repository.runGit(["push", "origin", "HEAD:refs/heads/main"]);
		expect((await prepare()).repairContinuation.repairAttemptNumber).toBe(1);
	}, 30000);

	it("绑定的实际修复只解锁一次源码重验，未相关机器失败、篡改报告和Stop不能取得资格", async () => {
		const f = await createFailedDeploymentFixture();
		const failurePath = join(f.parent, "stage-failure-originals/candidate_bootstrap/original.json");
		await mkdir(join(f.parent, "stage-failure-originals/candidate_bootstrap"), { recursive: true });
		await writeFile(failurePath, JSON.stringify({ stage: "candidate_bootstrap", error: "源码验证真实失败" }));
		const failure = {
			classification: "unclassified_failure" as const,
			logicalResource: "candidate_bootstrap",
			originalErrorReference: failurePath,
			recoveryCondition: "实际修复后重验",
		};
		const attempt = {
			binding: f.frozen.request,
			stage: "candidate_bootstrap" as const,
			executionDirectory: f.parent,
			attemptNumber: 1,
		};
		expect(
			await reserveLocalDeploymentTargetStageAttempt({
				...attempt,
				recoveryEvidenceSha256: null,
				recoveryEvidenceReady: true,
			}),
		).toBe(true);
		await recordLocalDeploymentTargetStageFailure({ ...attempt, failure });
		const request = { ...f.frozen.request, executionId: randomUUID(), candidateSourceCommit: await f.commitRepair() };
		const directory = join(f.fixture.fixtureRootDirectoryPath, "repaired-validation");
		await prepareLocalRedeploymentRepairContinuation(directory, request, f.executor, f.parent, f.branch);
		const proof = await observeStandardLocalRedeploymentRecoveryEvidence(directory);
		expect(proof.recoveryEvidenceReady).toBe(true);
		const retry = {
			binding: request,
			stage: "candidate_bootstrap" as const,
			executionDirectory: directory,
			attemptNumber: 2,
			recoveryEvidenceSha256: proof.evidenceSha256,
			recoveryEvidenceReady: proof.recoveryEvidenceReady === true,
		};
		expect(await reserveLocalDeploymentTargetStageAttempt(retry)).toBe(true);
		expect(await reserveLocalDeploymentTargetStageAttempt({ ...retry, attemptNumber: 3 })).toBe(false);
		expect(
			await observeLocalRedeploymentRepairValidationEligibility(directory, {
				...failure,
				logicalResource: "state_preservation",
			}),
		).toBeNull();
		await writeFile(
			join(f.parent, "source-validation/source-validation-evidence-reuse-report.json"),
			JSON.stringify({
				status: "quality_validation_failed",
				candidateSourceCommit: f.frozen.request.candidateSourceCommit,
				changed: true,
			}),
		);
		expect(await observeLocalRedeploymentRepairValidationEligibility(directory, failure)).toBeNull();
		await f.recordFailure(f.parent, f.frozen.request.executionId, f.frozen.request.candidateSourceCommit);
		await writeFile(join(f.parent, "redeployment-revocation.json"), "{}");
		expect(await observeLocalRedeploymentRepairValidationEligibility(directory, failure)).toBeNull();
	});
	it("固定修复分支并关联新旧执行，重试不增加预算，原失败和背景WIP保留", async () => {
		const f = await createFailedDeploymentFixture();
		const commit = await f.commitRepair();
		await writeFile(join(f.repository.repositoryPath, "background-wip.txt"), "不能带入候选或删除\n");
		const request = { ...f.frozen.request, executionId: randomUUID(), candidateSourceCommit: commit };
		const directory = join(f.fixture.fixtureRootDirectoryPath, "repaired-deployment");
		const originalFailure = await readFile(join(f.parent, "owned-command-business-result.json"), "utf8");
		const first = await prepareLocalRedeploymentRepairContinuation(
			directory,
			request,
			f.executor,
			f.parent,
			f.branch,
		);
		const repeated = await prepareLocalRedeploymentRepairContinuation(
			directory,
			request,
			f.executor,
			f.parent,
			f.branch,
		);
		expect(repeated).toEqual(first);
		expect(first.repairContinuation.repairAttemptNumber).toBe(1);
		expect(
			(await readdir(join(f.parent, "deployment-repair-continuations"))).filter((name) => name.endsWith(".json")),
		).toHaveLength(1);
		expect((await readFrozenLocalRedeploymentRequest(directory)).request).toEqual(request);
		expect(await readFile(join(f.parent, "owned-command-business-result.json"), "utf8")).toBe(originalFailure);
		expect(await readFile(join(f.repository.repositoryPath, "background-wip.txt"), "utf8")).toContain("不能带入候选");
		await expect(readFile(join(f.repository.repositoryPath, "dist/cli.js"))).rejects.toThrow();
	});
	it("拒绝改变目标、未变化候选、错误分支、错误失败原件及Stop", async () => {
		const f = await createFailedDeploymentFixture();
		f.repository.runGit(["commit", "--allow-empty", "--quiet", "-m", "只有新SHA的空提交"]);
		const emptyCommit = f.repository.runGit(["rev-parse", "HEAD"]).stdout.trim();
		await expect(
			prepareLocalRedeploymentRepairContinuation(
				join(f.fixture.fixtureRootDirectoryPath, "empty-repair"),
				{ ...f.frozen.request, executionId: randomUUID(), candidateSourceCommit: emptyCommit },
				f.executor,
				f.parent,
				f.branch,
			),
		).rejects.toThrow("空提交");
		const request = { ...f.frozen.request, executionId: randomUUID(), candidateSourceCommit: await f.commitRepair() };
		const directory = join(f.fixture.fixtureRootDirectoryPath, "repaired-deployment");
		const prepare = (raw = request, branch = f.branch) =>
			prepareLocalRedeploymentRepairContinuation(directory, raw, f.executor, f.parent, branch);
		await expect(
			prepare({ ...request, runtimeIdentity: { ...request.runtimeIdentity, runtimePort: 39885 } }),
		).rejects.toThrow("只能改变");
		await expect(
			prepare({ ...request, candidateSourceCommit: f.frozen.request.candidateSourceCommit }),
		).rejects.toThrow("只能改变");
		await expect(prepare(request, "main")).rejects.toThrow("deployment-repair");
		f.repository.runGit([
			"branch",
			"deployment-repair/isolated-repair-wrong",
			f.frozen.request.candidateSourceCommit,
		]);
		await expect(prepare(request, "deployment-repair/isolated-repair-wrong")).rejects.toThrow("分支与候选");
		await f.recordFailure(f.parent, randomUUID(), f.frozen.request.candidateSourceCommit);
		await expect(prepare()).rejects.toThrow("原件与来源");
		await f.recordFailure(f.parent, f.frozen.request.executionId, f.frozen.request.candidateSourceCommit);
		await writeFile(join(f.parent, "redeployment-revocation.json"), "{}");
		await expect(prepare()).rejects.toThrow("撤销");
	});
	it("修复不能丢失原任务归属，正常会话换代后重新核验当前owner", async () => {
		const f = await createFailedDeploymentFixture();
		const owner = {
			taskIncarnationCreatedAtEpochMs: 1,
			conversationSessionId: "original-conversation",
			nativeSessionId: "old-native",
			runtimeSessionIncarnationId: "old-generation",
			worktreeIdentity: {
				realPath: f.frozen.request.originatingTaskWorktreePath,
				device: 1,
				inode: 1,
				createdAtEpochMs: 1,
			},
		};
		await writeFile(join(f.parent, "frozen-redeployment-request.json"), JSON.stringify({ ...f.frozen, owner }));
		const currentOwner = vi.spyOn(preparation, "readCurrentBoundLocalRedeploymentOwner");
		const assertEligible = vi.spyOn(preparation, "assertLocalRedeploymentOwnerStillEligible");
		onTestFinished(() => {
			currentOwner.mockRestore();
			assertEligible.mockRestore();
		});
		const request = { ...f.frozen.request, executionId: randomUUID(), candidateSourceCommit: await f.commitRepair() };
		const prepare = () =>
			prepareLocalRedeploymentRepairContinuation(
				join(f.fixture.fixtureRootDirectoryPath, "repaired-owner"),
				request,
				f.executor,
				f.parent,
				f.branch,
			);
		currentOwner.mockResolvedValue(null);
		await expect(prepare()).rejects.toThrow("原任务与工作树归属");
		currentOwner.mockResolvedValue({ ...owner, taskIncarnationCreatedAtEpochMs: 2 });
		await expect(prepare()).rejects.toThrow("原任务与工作树归属");
		const resumedOwner = {
			...owner,
			runtimeSessionIncarnationId: "current-generation",
			nativeSessionId: "current-native",
		};
		currentOwner.mockResolvedValue(resumedOwner);
		assertEligible.mockResolvedValue(undefined);
		await expect(prepare()).resolves.toMatchObject({ ok: true });
		expect(assertEligible).toHaveBeenLastCalledWith(f.parent, expect.objectContaining({ owner: resumedOwner }));
	});
	it("三次预算跨新执行目录和修复链保存，第四次不准备候选", async () => {
		const f = await createFailedDeploymentFixture();
		let parent = f.parent;
		for (let attempt = 1; attempt <= 4; attempt += 1) {
			const previous = await readFrozenLocalRedeploymentRequest(parent);
			const request = {
				...previous.request,
				executionId: randomUUID(),
				candidateSourceCommit: await f.commitRepair(),
			};
			const directory = join(f.fixture.fixtureRootDirectoryPath, `repair-attempt-${attempt}`);
			const preparation = prepareLocalRedeploymentRepairContinuation(
				directory,
				request,
				f.executor,
				parent,
				f.branch,
			);
			if (attempt === 4) {
				await expect(preparation).rejects.toThrow("三次修复候选预算");
				await expect(readFile(join(directory, "frozen-redeployment-request.json"))).rejects.toThrow();
			} else {
				expect((await preparation).repairContinuation.repairAttemptNumber).toBe(attempt);
				await f.recordFailure(directory, request.executionId, request.candidateSourceCommit);
				parent = directory;
			}
		}
	});
	it("发布目录经符号链接祖先后被创建时，修复名额摘要与冻结请求一致", async () => {
		const f = await createFailedDeploymentFixture({ symlinkDistribution: true });
		await mkdir(f.frozen.request.distributionDirectoryPath, { recursive: true });
		expect(f.frozen.request.distributionDirectoryPath).not.toBe(
			await realpath(f.frozen.request.distributionDirectoryPath),
		);
		const failurePath = join(f.parent, "stage-failure-originals/candidate_bootstrap/original.json");
		await mkdir(join(f.parent, "stage-failure-originals/candidate_bootstrap"), { recursive: true });
		await writeFile(failurePath, JSON.stringify({ stage: "candidate_bootstrap", error: "源码验证真实失败" }));
		const failure = {
			classification: "unclassified_failure" as const,
			logicalResource: "candidate_bootstrap",
			originalErrorReference: failurePath,
			recoveryCondition: "实际修复后重验",
		};
		const attempt = {
			binding: f.frozen.request,
			stage: "candidate_bootstrap" as const,
			executionDirectory: f.parent,
			attemptNumber: 1,
		};
		expect(
			await reserveLocalDeploymentTargetStageAttempt({
				...attempt,
				recoveryEvidenceSha256: null,
				recoveryEvidenceReady: true,
			}),
		).toBe(true);
		await recordLocalDeploymentTargetStageFailure({ ...attempt, failure });
		const request = { ...f.frozen.request, executionId: randomUUID(), candidateSourceCommit: await f.commitRepair() };
		const directory = join(f.fixture.fixtureRootDirectoryPath, "symlink-repaired-validation");
		const prepared = await prepareLocalRedeploymentRepairContinuation(
			directory,
			request,
			f.executor,
			f.parent,
			f.branch,
		);
		const frozen = await readFrozenLocalRedeploymentRequest(directory);
		expect(prepared.repairContinuation.requestSha256).toBe(frozen.requestSha256);
		expect(frozen.request.distributionDirectoryPath).toBe(await realpath(f.frozen.request.distributionDirectoryPath));
		const repeated = await prepareLocalRedeploymentRepairContinuation(
			directory,
			request,
			f.executor,
			f.parent,
			f.branch,
		);
		expect(repeated.repairContinuation).toEqual(prepared.repairContinuation);
		expect(
			(await readdir(join(f.parent, "deployment-repair-continuations"))).filter((name) => name.endsWith(".json")),
		).toHaveLength(1);
		expect((await observeStandardLocalRedeploymentRecoveryEvidence(directory)).recoveryEvidenceReady).toBe(true);
	});
	it("源码验证已通过后的阶段质量失败可以接续并只解锁该阶段，身份不匹配不能占用修复名额", async () => {
		expect(String(new LocalRedeploymentQualityFailure("服务 PATH 丢失原有工具：rg"))).toMatch(
			/^LocalRedeploymentQualityFailure:/u,
		);
		expect(localRedeploymentStageCommandStatus(new LocalRedeploymentQualityFailure("两次服务启动均未成功"))).toBe(
			"quality_validation_failed",
		);
		expect(
			localRedeploymentStageCommandStatus(
				new LocalRedeploymentIdentityMismatch("当前源码 package 的 CLI 名称或链接目标与授权发布目录不一致"),
			),
		).toBe("human_decision_required");
		expect(localRedeploymentStageCommandStatus(new Error("绑定服务尚未就绪"))).toBe("machine_evidence_pending");
		const f = await createFailedDeploymentFixture();
		const failurePath = join(f.parent, "stage-failure-originals/runtime_validation/original.json");
		await mkdir(join(f.parent, "stage-failure-originals/runtime_validation"), { recursive: true });
		await writeFile(
			failurePath,
			JSON.stringify({
				stage: "runtime_validation",
				error: String(new LocalRedeploymentQualityFailure("部署后工作树路径缺失，保留原始快照供核对：/worktree")),
			}),
		);
		await writeFile(
			join(f.parent, "source-validation/source-validation-evidence-reuse-report.json"),
			JSON.stringify({ status: "passed", candidateSourceCommit: f.frozen.request.candidateSourceCommit }),
		);
		await writeFile(
			join(f.parent, "owned-command-business-result.json"),
			JSON.stringify({
				disposition: "agent_review_ready",
				deploymentExecutionId: f.frozen.request.executionId,
				analysis: { deploymentOutcome: "quality_validation_failed" },
			}),
		);
		const failure = {
			classification: "unclassified_failure" as const,
			logicalResource: "runtime_validation",
			originalErrorReference: failurePath,
			recoveryCondition: "实际修复后重跑该阶段",
		};
		const attempt = {
			binding: f.frozen.request,
			stage: "runtime_validation" as const,
			executionDirectory: f.parent,
			attemptNumber: 1,
		};
		expect(
			await reserveLocalDeploymentTargetStageAttempt({
				...attempt,
				recoveryEvidenceSha256: null,
				recoveryEvidenceReady: true,
			}),
		).toBe(true);
		await recordLocalDeploymentTargetStageFailure({ ...attempt, failure });
		const request = { ...f.frozen.request, executionId: randomUUID(), candidateSourceCommit: await f.commitRepair() };
		const directory = join(f.fixture.fixtureRootDirectoryPath, "post-source-repair");
		await prepareLocalRedeploymentRepairContinuation(directory, request, f.executor, f.parent, f.branch);
		expect(
			(await observeStandardLocalRedeploymentStageRecoveryEvidence(directory, "runtime_validation"))
				.recoveryEvidenceReady,
		).toBe(true);
		expect(
			await observeLocalRedeploymentRepairValidationEligibility(directory, {
				...failure,
				logicalResource: "candidate_bootstrap",
				originalErrorReference: join(f.parent, "stage-failure-originals/candidate_bootstrap/original.json"),
			}),
		).toBeNull();
		const identityDirectory = join(f.fixture.fixtureRootDirectoryPath, "identity-mismatch-repair");
		await writeFile(
			failurePath,
			JSON.stringify({
				stage: "runtime_validation",
				error: String(new LocalRedeploymentIdentityMismatch("部署阶段原件与本次冻结执行不匹配")),
			}),
		);
		await expect(
			prepareLocalRedeploymentRepairContinuation(
				identityDirectory,
				{ ...request, executionId: randomUUID() },
				f.executor,
				f.parent,
				f.branch,
			),
		).rejects.toThrow("质量失败原件");
		await expect(readFile(join(identityDirectory, "frozen-redeployment-request.json"))).rejects.toThrow();
		expect(
			(await readdir(join(f.parent, "deployment-repair-continuations"))).filter((name) => name.endsWith(".json")),
		).toHaveLength(1);
	});
});
