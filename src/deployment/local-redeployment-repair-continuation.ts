import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { verifyPackagedBrowserAcceptanceReceiptIntegrity } from "../core/packaged-browser-acceptance-receipt-contract";
import { followAuthorizationSource } from "../cross-device-sync/deploy-follow-state";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	type MainlineTrainRunRecord,
	readMainlineTrainRunRecordDetailed,
	resolveMainlineTestTrainRepoStateDirectory,
} from "../mainline-test-train/mainline-test-train-watermark-store";
import { resolvePackagedBrowserAcceptanceReceiptStoreDir } from "../validation-cache/packaged-browser-acceptance-receipt-store";
import {
	captureCleanCandidateTreeSnapshot,
	computeValidationRuntimeEnvironment,
	computeValidationSubtreeFingerprint,
	resolveDependencyScopeForSuite,
	resolveGitCommonDirectory,
	resolveSharedValidationReceiptStoreRoot,
	sharedValidationReceiptSchema,
	verifySharedValidationReceiptFile,
} from "../validation-cache/shared-validation-receipt-store";
import {
	type LocalDeploymentBlockingFailure,
	readLocalDeploymentTargetStageRecoveryBudget,
} from "./local-deployment-target-stage-recovery-budget";
import {
	MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME,
	readMainlineTrainValidationRecord,
} from "./local-redeployment-mainline-train-validation";
import {
	assertLocalRedeploymentNotRevoked,
	assertLocalRedeploymentOwnerStillEligible,
	canonicalizeLocalRedeploymentRequest,
	chooseBoundDeploymentValidationProfile,
	executeLocalRedeploymentFile,
	type FrozenLocalRedeploymentRequest,
	localRedeploymentRequestSchema,
	localRedeploymentSha256,
	prepareLocalRedeployment,
	readCurrentBoundLocalRedeploymentOwner,
	readFrozenLocalRedeploymentRequest,
	readLocalRedeploymentJson,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";

const repairContinuationSchema = z.strictObject({
	rootExecutionDirectory: z.string(),
	rootExecutionId: z.uuid(),
	failedExecutionDirectory: z.string(),
	failedExecutionId: z.uuid(),
	executionDirectory: z.string(),
	executionId: z.uuid(),
	requestSha256: z.string(),
	failedValidationReportSha256: z.string(),
	failedTrainErrorReference: z.string().optional(),
	executorSha256: z.string(),
	deploymentBranchName: z.string(),
	candidateSourceCommit: z.string(),
	repairAttemptNumber: z.number().int().positive(),
});

const sourceValidationReportSchema = z.object({
	status: z.enum(["quality_validation_failed", "passed", "inspection_complete"]),
	candidateSourceCommit: z.string(),
});

async function hasEntry(path: string) {
	return lstat(path).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);
}

async function assertOriginal(path: string, store?: string) {
	const canonical = await realpath(path);
	if (
		!(await lstat(path)).isFile() ||
		(store ? !canonical.startsWith(`${await realpath(store)}${sep}`) : canonical !== path)
	)
		throw new Error("部署失败原件必须是原路径的普通文件");
}

/** 只有列车最终确认失败才可申请重验。构建或测试策略失败可能没有收据，有收据则必须逐张验证。 */
async function verifyFailedStages(checkout: string, run: MainlineTrainRunRecord) {
	const snapshot = captureCleanCandidateTreeSnapshot(checkout);
	const failed = run.stages.filter((item) => item.status === "failed");
	const invalid = new Error("列车失败阶段或收据与候选不一致");
	if (snapshot.commitSha !== run.targetCommitSha || snapshot.treeOid !== run.targetTreeOid || !failed.length)
		throw invalid;
	const receipts: string[] = [];
	let hasQualityFailure = false;
	for (const item of failed) {
		const { stage, exitCode, receiptPath, errorSummary } = item;
		if (receiptPath === null) {
			// 收尾漂移可追加同名阶段，但不能冲掉先前登记的收据，也不能独立证明质量失败。
			if (run.receiptPaths[stage] !== undefined) {
				if (
					item !== run.stages.at(-1) ||
					item.durationMs !== 0 ||
					!run.stages.some((s) => s.stage === stage && s.receiptPath === run.receiptPaths[stage])
				)
					throw invalid;
				continue;
			}
			if (exitCode !== 1 || !errorSummary) continue;
			if (stage === "packaged-browser-acceptance") {
				const code = /^主线列车隔离构建生产包失败 \(exitCode=(\d+)\):/u.exec(errorSummary)?.[1];
				hasQualityFailure ||= Number(code) > 0 && Number(code) < 126;
			} else if (stage === "root-tests") {
				hasQualityFailure ||=
					errorSummary === "Git 测试安全策略违规" ||
					/^root-tests 分段 \S+ 在进入 canary 前失败（exitCode=1，未生成 canary 结果文件）/u.test(errorSummary);
			}
			continue;
		}
		if (exitCode <= 0 || exitCode >= 126 || run.receiptPaths[stage] !== receiptPath) throw invalid;
		if (stage === "packaged-browser-acceptance") {
			await assertOriginal(receiptPath, resolvePackagedBrowserAcceptanceReceiptStoreDir());
			const result = verifyPackagedBrowserAcceptanceReceiptIntegrity(await readLocalRedeploymentJson(receiptPath));
			if (!result.ok) throw invalid;
			const { sourceIdentity, producer, overallStatus, receiptContentSha256 } = result.receipt;
			if (
				!(
					(overallStatus === "failed" && exitCode === 1) ||
					(overallStatus === "environment_blocked" && exitCode === 2)
				) ||
				sourceIdentity?.commitSha !== snapshot.commitSha ||
				sourceIdentity.treeOid !== snapshot.treeOid ||
				sourceIdentity.contentManifestSha256 !== snapshot.contentManifestSha256 ||
				producer.producerKind !== "mainline-test-train" ||
				producer.osPlatform !== process.platform ||
				producer.cpuArch !== process.arch ||
				producer.nodeVersion !== process.version ||
				producer.nodeModulesAbi !== process.versions.modules ||
				producer.producerRunId !== run.runId
			)
				throw invalid;
			receipts.push(receiptContentSha256);
			hasQualityFailure ||= overallStatus === "failed";
			continue;
		}
		await assertOriginal(receiptPath, resolveSharedValidationReceiptStoreRoot());
		const { subtreeScope } = sharedValidationReceiptSchema.parse(await readLocalRedeploymentJson(receiptPath));
		if (subtreeScope !== "full-tree" && !(subtreeScope === "web-ui-subtree" && stage === "web:test")) throw invalid;
		const { fingerprint } = computeValidationSubtreeFingerprint(
			checkout,
			subtreeScope,
			snapshot.commitSha,
			undefined,
			snapshot,
		);
		const match = await verifySharedValidationReceiptFile({
			receiptPath,
			expectedSuiteScope: stage,
			expectedGitCommonDirectory: run.gitCommonDirectory,
			expectedSubtreeFingerprint: fingerprint,
			expectedEnvironment: computeValidationRuntimeEnvironment(checkout, {
				dependencyScope: resolveDependencyScopeForSuite(stage),
			}),
			storeRootDirectory: resolveSharedValidationReceiptStoreRoot(),
		});
		if (
			!match ||
			match.receipt.commitSha !== snapshot.commitSha ||
			match.receipt.treeOid !== snapshot.treeOid ||
			match.receipt.contentManifestSha256 !== snapshot.contentManifestSha256 ||
			match.receipt.status !== "failed" ||
			match.receipt.exitCode !== exitCode ||
			match.receipt.producerKind !== "mainline-test-train" ||
			match.receipt.producerRunId !== run.runId
		)
			throw invalid;
		receipts.push(match.receiptSha256);
		hasQualityFailure = true;
	}
	if (!hasQualityFailure) throw invalid;
	return receipts;
}

/** 发布前列车先于正式源码报告。仅当列车原件确证这一轮失败时，允许新树申请修复验证。 */
async function readRepairEvidence(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	options: { blockingFailure?: LocalDeploymentBlockingFailure; reservedErrorReference?: string } = {},
) {
	directory = await realpath(directory);
	const reportPath = join(directory, "source-validation/source-validation-evidence-reuse-report.json");
	const { request } = frozen;
	const commit = request.candidateSourceCommit;
	if (await hasEntry(reportPath)) {
		await assertOriginal(reportPath);
		const bytes = await readFile(reportPath);
		const report = sourceValidationReportSchema.parse(JSON.parse(bytes.toString("utf8")));
		if (report.candidateSourceCommit !== commit) throw new Error("质量失败原件与来源执行不匹配");
		return { status: report.status, digest: localRedeploymentSha256(bytes) };
	}
	const mismatch = new Error("未找到与原部署、候选和失败阶段一致的列车失败证据");
	const stage = "candidate_bootstrap";
	if ((await realpath(request.deploymentNodeBinaryPath)) !== (await realpath(process.execPath)))
		throw new Error("必须使用本次服务绑定的实际 Node 准备重部署");
	// 只有相同执行重入准备时沿用已锁定的原件。实际消耗资格仍重新核对当前目标预算。
	let reference = options.reservedErrorReference;
	if (!reference) {
		const budget = await readLocalDeploymentTargetStageRecoveryBudget(request, stage);
		const attempt = budget?.attempts.at(-1);
		const failure = budget?.blockingFailure;
		if (
			attempt?.executionId !== request.executionId ||
			(await realpath(attempt.executionDirectory)) !== directory ||
			failure?.logicalResource !== stage ||
			failure.classification !== "unclassified_failure" ||
			failure.sourcePath !== undefined ||
			(options.blockingFailure && options.blockingFailure.originalErrorReference !== failure.originalErrorReference)
		)
			throw mismatch;
		reference = failure.originalErrorReference;
	}
	if (
		request.sourceValidationProfile !== "full_before_publication" ||
		(await hasEntry(join(directory, "local-deployment-execution.json"))) ||
		dirname(reference) !== join(directory, "stage-failure-originals", stage) ||
		!(await hasEntry(join(directory, MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME)))
	)
		throw mismatch;
	await assertOriginal(reference);
	await assertOriginal(join(directory, MAINLINE_TRAIN_VALIDATION_RECORD_FILENAME));
	await assertOriginal(join(directory, "owned-command-business-result.json"));
	const train = await readMainlineTrainValidationRecord(directory, frozen);
	if (
		train?.candidateSourceCommit !== commit ||
		train.status !== "concluded" ||
		train.trainOutcome !== "failed" ||
		!train.trainRunId
	)
		throw mismatch;
	const error = `LocalRedeploymentQualityFailure: 同一候选的完整列车 ${train.trainRunId} 失败，禁止发布`;
	const original = z
		.object({
			stage: z.literal(stage),
			error: z.literal(error),
			sourcePath: z.null(),
		})
		.parse(await readLocalRedeploymentJson(reference));
	const result = z
		.object({
			disposition: z.literal("agent_review_ready"),
			deploymentExecutionId: z.literal(request.executionId),
			requestSha256: z.literal(frozen.requestSha256),
			error: z.literal(error),
		})
		.parse(await readLocalRedeploymentJson(join(directory, "owned-command-business-result.json")));
	const checkout = join(directory, "candidate-source-checkout");
	const gitCommonDirectory = resolveGitCommonDirectory(request.sourceCheckoutPath);
	if ((await realpath(checkout)) !== checkout || resolveGitCommonDirectory(checkout) !== gitCommonDirectory)
		throw mismatch;
	const root = computeValidationRuntimeEnvironment(checkout);
	const record = await readMainlineTrainRunRecordDetailed({
		gitCommonDirectory,
		expectedBaseRef: "main",
		expectedPlatformKey: root.platformKey,
		runId: train.trainRunId,
	});
	if (record.kind !== "valid") throw mismatch;
	await assertOriginal(record.filePath, resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory }));
	const run = record.value;
	if (
		run.status !== "failed" ||
		run.targetCommitSha !== commit ||
		run.environmentKeySha256 !== root.environmentKeySha256
	)
		throw mismatch;
	const receipts = await verifyFailedStages(checkout, run);
	const failures = run.stages.filter((item) => item.status === "failed");
	const rootFailure = failures.length === 1 && failures[0].stage === "root-tests" && failures[0].receiptPath;
	let confirmedRootFailure = false;
	if (rootFailure) {
		const receipt = sharedValidationReceiptSchema.parse(await readLocalRedeploymentJson(rootFailure));
		confirmedRootFailure =
			Date.parse(run.startedAtIso) <= Date.parse(receipt.startedAtIso) &&
			Date.parse(receipt.startedAtIso) <= Date.parse(receipt.concludedAtIso) &&
			Date.parse(receipt.concludedAtIso) <= Date.parse(run.concludedAtIso);
	}
	return {
		status: "quality_validation_failed" as const,
		rootFailure: confirmedRootFailure
			? {
					suite: "root-tests" as const,
					treeOid: run.targetTreeOid,
					finishedAtEpochMs: Date.parse(run.concludedAtIso),
				}
			: null,
		failedTrainErrorReference: reference,
		// triage 可在预约后补写，只绑定验证本身。
		digest: localRedeploymentSha256(
			JSON.stringify({ train, original, result, run: { ...run, triageReportPath: null }, receipts }),
		),
	};
}

/** 独立授权只接续自动跟进的实际失败的根测试。仍由调用方核验退出、后继整树和新授权。 */
export async function readFailedAutomaticTrain(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	reference: string,
) {
	if (frozen.request.authorization.sourceReference !== followAuthorizationSource) return null;
	const report = await readRepairEvidence(directory, frozen, { reservedErrorReference: reference });
	if (!report.rootFailure || !Number.isFinite(report.rootFailure.finishedAtEpochMs)) return null;
	return { ...report.rootFailure, digest: report.digest };
}

function isPostSourceRedeploymentQualityFailure(error: string): boolean {
	return error.startsWith("LocalRedeploymentQualityFailure:");
}

async function readRecordedRedeploymentFailureError(path: string): Promise<string | null> {
	const body = await readLocalRedeploymentJson(path);
	return body && typeof body === "object" && "error" in body && typeof body.error === "string" ? body.error : null;
}

async function hasPostSourceRedeploymentQualityFailure(directory: string): Promise<boolean> {
	const root = join(directory, "stage-failure-originals");
	const stages = await readdir(root).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	});
	for (const stage of stages) {
		if (stage === "candidate_bootstrap") continue;
		const names = await readdir(join(root, stage)).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		});
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			const error = await readRecordedRedeploymentFailureError(join(root, stage, name));
			if (error && isPostSourceRedeploymentQualityFailure(error)) return true;
		}
	}
	return false;
}

export async function prepareLocalRedeploymentRepairContinuation(
	directory: string,
	raw: unknown,
	executorPath: string,
	failedExecutionDirectory: string,
	deploymentBranchName: string,
) {
	directory = resolve(directory);
	failedExecutionDirectory = resolve(failedExecutionDirectory);
	const failed = await readFrozenLocalRedeploymentRequest(failedExecutionDirectory);
	assertLocalRedeploymentNotRevoked(failedExecutionDirectory);
	const request = chooseBoundDeploymentValidationProfile(localRedeploymentRequestSchema.parse(raw));
	if (
		directory === failedExecutionDirectory ||
		request.executionId === failed.request.executionId ||
		request.candidateSourceCommit === failed.request.candidateSourceCommit ||
		JSON.stringify({
			...request,
			executionId: failed.request.executionId,
			candidateSourceCommit: failed.request.candidateSourceCommit,
		}) !== JSON.stringify(failed.request)
	)
		throw new Error("修复接续只能改变执行身份与候选提交，部署目标和原授权必须保留");
	const owner = await readCurrentBoundLocalRedeploymentOwner(request);
	if (
		failed.owner &&
		(!owner ||
			owner.taskIncarnationCreatedAtEpochMs !== failed.owner.taskIncarnationCreatedAtEpochMs ||
			owner.conversationSessionId !== failed.owner.conversationSessionId ||
			JSON.stringify(owner.worktreeIdentity) !== JSON.stringify(failed.owner.worktreeIdentity))
	)
		throw new Error("修复接续必须保留原任务与工作树归属");
	await assertLocalRedeploymentOwnerStillEligible(failedExecutionDirectory, { ...failed, owner });
	await assertOriginal(join(await realpath(failedExecutionDirectory), "owned-command-business-result.json"));
	const result = z
		.object({
			disposition: z.literal("agent_review_ready"),
			deploymentExecutionId: z.uuid(),
			analysis: z.object({ deploymentOutcome: z.string() }).optional(),
		})
		.parse(await readLocalRedeploymentJson(join(failedExecutionDirectory, "owned-command-business-result.json")));
	const git = async (args: string[]) =>
		(
			await executeLocalRedeploymentFile("git", ["--no-optional-locks", "-C", request.sourceCheckoutPath, ...args])
		).stdout.trim();
	if (!deploymentBranchName.startsWith(`deployment-repair/${request.taskId}-`))
		throw new Error("修复候选必须来自本任务的 deployment-repair 分支");
	await git(["check-ref-format", "--branch", deploymentBranchName]);
	if ((await git(["rev-parse", `refs/heads/${deploymentBranchName}`])) !== request.candidateSourceCommit)
		throw new Error("部署修复分支与候选提交不一致");
	await git(["merge-base", "--is-ancestor", failed.request.candidateSourceCommit, request.candidateSourceCommit]);
	if (
		(await git(["rev-parse", `${request.candidateSourceCommit}^{tree}`])) ===
		(await git(["rev-parse", `${failed.request.candidateSourceCommit}^{tree}`]))
	)
		throw new Error("修复候选必须改变源码树，空提交不能重置失败资格");
	const parentContinuation = repairContinuationSchema
		.nullable()
		.parse(await readLocalRedeploymentJson(join(failedExecutionDirectory, "deployment-repair-continuation.json")));
	const rootDirectory = parentContinuation?.rootExecutionDirectory ?? failedExecutionDirectory;
	const root = await readFrozenLocalRedeploymentRequest(rootDirectory);
	if (
		parentContinuation &&
		(parentContinuation.rootExecutionId !== root.request.executionId ||
			parentContinuation.executionId !== failed.request.executionId ||
			parentContinuation.executionDirectory !== failedExecutionDirectory ||
			parentContinuation.candidateSourceCommit !== failed.request.candidateSourceCommit ||
			JSON.stringify({
				...failed.request,
				executionId: root.request.executionId,
				candidateSourceCommit: root.request.candidateSourceCommit,
			}) !== JSON.stringify(root.request))
	)
		throw new Error("修复链来源身份不匹配");
	const reservationsDirectory = join(rootDirectory, "deployment-repair-continuations");
	await mkdir(reservationsDirectory, { recursive: true });
	return lockedFileSystem.withLock({ path: reservationsDirectory }, async () => {
		assertLocalRedeploymentNotRevoked(rootDirectory);
		assertLocalRedeploymentNotRevoked(failedExecutionDirectory);
		const reservationPath = join(reservationsDirectory, `${request.executionId}.json`);
		const existing = repairContinuationSchema.nullable().parse(await readLocalRedeploymentJson(reservationPath));
		const report = await readRepairEvidence(failedExecutionDirectory, failed, {
			reservedErrorReference: existing?.failedTrainErrorReference,
		});
		const postSourceQualityFailure =
			report.status !== "quality_validation_failed" &&
			result.analysis?.deploymentOutcome === "quality_validation_failed" &&
			(await hasPostSourceRedeploymentQualityFailure(failedExecutionDirectory));
		if (
			result.deploymentExecutionId !== failed.request.executionId ||
			(report.status !== "quality_validation_failed" && !postSourceQualityFailure)
		)
			throw new Error("质量失败原件与来源执行不匹配");
		const repairAttemptNumber =
			existing?.repairAttemptNumber ??
			(await readdir(reservationsDirectory)).filter((name) => name.endsWith(".json")).length + 1;
		const canonicalRequest = await canonicalizeLocalRedeploymentRequest(request);
		const continuation = {
			rootExecutionDirectory: rootDirectory,
			rootExecutionId: root.request.executionId,
			failedExecutionDirectory,
			failedExecutionId: failed.request.executionId,
			executionDirectory: directory,
			executionId: request.executionId,
			requestSha256: localRedeploymentSha256(JSON.stringify(canonicalRequest)),
			failedValidationReportSha256: report.digest,
			failedTrainErrorReference: report.failedTrainErrorReference,
			executorSha256: localRedeploymentSha256(await readFile(executorPath)),
			deploymentBranchName,
			candidateSourceCommit: request.candidateSourceCommit,
			repairAttemptNumber,
		};
		if (existing && JSON.stringify(existing) !== JSON.stringify(continuation))
			throw new Error("同一修复执行已绑定不同材料");
		if (repairAttemptNumber > 3) throw new Error("同一部署授权的三次修复候选预算已用尽，保留原件供 Agent 处置");
		const prepared = await prepareLocalRedeployment(directory, canonicalRequest, executorPath, {
			// 仍在整条修复链的同一把锁内。先核对远端候选，未发布或无法核验时不占用三次名额。
			reserveRepairAttempt: async () => {
				assertLocalRedeploymentNotRevoked(rootDirectory);
				assertLocalRedeploymentNotRevoked(failedExecutionDirectory);
				await assertLocalRedeploymentOwnerStillEligible(failedExecutionDirectory, { ...failed, owner });
				const linkPath = join(directory, "deployment-repair-continuation.json");
				const previousLink = await readLocalRedeploymentJson(linkPath);
				if (previousLink && JSON.stringify(previousLink) !== JSON.stringify(continuation))
					throw new Error("目标目录已有不同的修复接续身份");
				await writeLocalRedeploymentJson(reservationPath, continuation);
				await writeLocalRedeploymentJson(linkPath, continuation);
			},
		});
		return { ...prepared, repairContinuation: continuation };
	});
}

export async function observeLocalRedeploymentRepairValidationEligibility(
	directory: string,
	failure: LocalDeploymentBlockingFailure,
): Promise<{ evidenceSha256: string; recoveryEvidenceReady: true } | null> {
	if (failure.classification !== "unclassified_failure" || failure.sourcePath) return null;
	try {
		const continuation = repairContinuationSchema.parse(
			await readLocalRedeploymentJson(join(directory, "deployment-repair-continuation.json")),
		);
		if (
			!resolve(failure.originalErrorReference).startsWith(
				`${join(continuation.failedExecutionDirectory, "stage-failure-originals", failure.logicalResource)}${sep}`,
			)
		)
			return null;
		await readFile(failure.originalErrorReference);
		const frozen = await readFrozenLocalRedeploymentRequest(directory);
		const failed = await readFrozenLocalRedeploymentRequest(continuation.failedExecutionDirectory);
		const reserved = await readLocalRedeploymentJson(
			join(
				continuation.rootExecutionDirectory,
				"deployment-repair-continuations",
				`${continuation.executionId}.json`,
			),
		);
		if (
			JSON.stringify(reserved) !== JSON.stringify(continuation) ||
			continuation.executionDirectory !== resolve(directory) ||
			continuation.executionId !== frozen.request.executionId ||
			continuation.requestSha256 !== frozen.requestSha256 ||
			continuation.executorSha256 !== frozen.executorSha256 ||
			continuation.candidateSourceCommit !== frozen.request.candidateSourceCommit ||
			continuation.failedExecutionId !== failed.request.executionId
		)
			return null;
		assertLocalRedeploymentNotRevoked(directory);
		assertLocalRedeploymentNotRevoked(continuation.rootExecutionDirectory);
		assertLocalRedeploymentNotRevoked(continuation.failedExecutionDirectory);
		await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
		const report = await readRepairEvidence(continuation.failedExecutionDirectory, failed, {
			blockingFailure: failure,
		});
		if (report.digest !== continuation.failedValidationReportSha256) return null;
		if (failure.logicalResource === "candidate_bootstrap") {
			if (report.status !== "quality_validation_failed") return null;
		} else if (
			report.status === "quality_validation_failed" ||
			!isPostSourceRedeploymentQualityFailure(
				(await readRecordedRedeploymentFailureError(failure.originalErrorReference)) ?? "",
			)
		)
			return null;
		const git = async (args: string[]) =>
			(
				await executeLocalRedeploymentFile("git", [
					"--no-optional-locks",
					"-C",
					frozen.request.sourceCheckoutPath,
					...args,
				])
			).stdout.trim();
		await git([
			"merge-base",
			"--is-ancestor",
			failed.request.candidateSourceCommit,
			frozen.request.candidateSourceCommit,
		]);
		const failedTree = await git(["rev-parse", `${failed.request.candidateSourceCommit}^{tree}`]);
		const repairedTree = await git(["rev-parse", `${frozen.request.candidateSourceCommit}^{tree}`]);
		if (failedTree === repairedTree) return null;
		return {
			evidenceSha256: localRedeploymentSha256(
				JSON.stringify({
					kind: "bound_repaired_source_validation",
					failedTree,
					repairedTree,
					failedValidationReportSha256: continuation.failedValidationReportSha256,
				}),
			),
			recoveryEvidenceReady: true,
		};
	} catch {
		return null;
	}
}
