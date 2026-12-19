import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { readPlatformMainlineTrainStateDetailed } from "../mainline-test-train/mainline-test-train-watermark-store";
import {
	evaluateSharedValidationReceiptSafetyGate,
	isSharedValidationReceiptsEnabled,
	lookupLatestConclusiveSharedValidationReceipt,
	resolveGitCommonDirectory,
	resolveSharedValidationReceiptStoreRoot,
	type VerifiedSharedValidationReceiptMatch,
	verifySharedValidationReceiptFile,
} from "../validation-cache/shared-validation-receipt-store";
import type { LocalDeploymentTargetStageRecoveryBudget } from "./local-deployment-target-stage-recovery-budget";
import {
	assertLocalRedeploymentNotRevoked,
	executeLocalRedeploymentFile,
	type FrozenLocalRedeploymentRequest,
	LocalRedeploymentQualityFailure,
	localRedeploymentSha256,
	readBoundPreviousLocalRedeployment,
	readLocalRedeploymentJson,
	resolveLocalRedeploymentCurrentOwner,
} from "./local-redeployment-preparation";

// 旧执行按 Error.toString() 留存原件，保持历史 name 和文案。仅构建前的失败走此接续。
export class LocalRedeploymentFullValidationFailure extends LocalRedeploymentQualityFailure {
	constructor(
		readonly stage: "candidate_bootstrap" | "build_publication",
		evidencePath?: string,
	) {
		super(`已有相同候选的完整验证失败证据 ${evidencePath ?? ""}`);
	}
}

async function readOriginal(path: string) {
	if ((await realpath(path)) !== path || !(await lstat(path)).isFile()) return null;
	return readLocalRedeploymentJson(path);
}

// 列车复用整树收据时不重新签发。只有同环境、同提交的成功列车明确消费了它才算复验。
async function trainReusedReceipt({ receipt, receiptPath }: VerifiedSharedValidationReceiptMatch) {
	const state = await readPlatformMainlineTrainStateDetailed({
		gitCommonDirectory: receipt.gitCommonDirectory,
		baseRef: "main",
		platformKey: receipt.environment.platformKey,
	});
	if (state.latestRun?.kind !== "valid") return false;
	const run = state.latestRun.value;
	const stage = run.stages.find((entry) => entry.stage === "root-tests");
	return (
		(run.status === "passed" || run.status === "already_green") &&
		run.targetCommitSha === receipt.commitSha &&
		run.targetTreeOid === receipt.treeOid &&
		run.environmentKeySha256 === receipt.environment.environmentKeySha256 &&
		Date.parse(run.concludedAtIso) >= Date.parse(receipt.concludedAtIso) &&
		stage?.status === "reused" &&
		stage.exitCode === 0 &&
		stage.receiptPath === receiptPath &&
		run.receiptPaths["root-tests"] === receiptPath
	);
}

// 快验通过后、构建之前，恰好收到列车整树失败收据。仅在同一提交重新跑绿时允许重新准备。
// 旧目录、报告和收据只读。新候选仍须独立通过所有部署门禁，隔离排抖不构成整树验证。
export async function observeReverifiedTrain(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	budget: LocalDeploymentTargetStageRecoveryBudget,
) {
	const previous = frozen.request.previousDeploymentExecution;
	const attempt = budget.attempts.at(-1);
	const failure = budget.blockingFailure;
	const stage = "candidate_bootstrap";
	if (
		!previous ||
		!attempt ||
		budget.stage !== stage ||
		attempt.executionId !== previous.executionId ||
		attempt.executionDirectory !== previous.executionDirectory ||
		failure?.classification !== "unclassified_failure" ||
		failure.logicalResource !== stage ||
		failure.sourcePath !== undefined ||
		dirname(failure.originalErrorReference) !== join(previous.executionDirectory, "stage-failure-originals", stage) ||
		!isSharedValidationReceiptsEnabled()
	)
		return null;
	const priorDirectory = previous.executionDirectory;
	if (existsSync(join(priorDirectory, "local-deployment-execution.json"))) return null;
	assertLocalRedeploymentNotRevoked(priorDirectory);
	const original = z
		.object({ stage: z.literal(stage), error: z.string(), sourcePath: z.null() })
		.parse(await readOriginal(failure.originalErrorReference));
	if (!original.error.startsWith(String(new LocalRedeploymentFullValidationFailure(stage)))) return null;
	const prior = await readBoundPreviousLocalRedeployment(directory, frozen);
	if (
		!prior ||
		!prior.owner ||
		!frozen.owner ||
		prior.owner.conversationSessionId !== frozen.owner.conversationSessionId ||
		prior.request.sourceValidationProfile !== "fast_then_background" ||
		prior.request.sourceCheckoutPath !== frozen.request.sourceCheckoutPath ||
		prior.request.deploymentNodeBinaryPath !== frozen.request.deploymentNodeBinaryPath
	)
		return null;
	const commit = prior.request.candidateSourceCommit;
	const repositoryPath = join(priorDirectory, "candidate-source-checkout");
	const suiteScope = "root-tests";
	// 仅为收据门禁剔除监督器的派发元数据，保留进程原环境中的撤销信号和所有测试开关。
	const env = { ...process.env };
	delete env.KANBAN_COMMAND_EXECUTION_ID;
	delete env.KANBAN_COMMAND_EXECUTION_REVOCATION_FILE;
	if (
		(await realpath(repositoryPath)) !== repositoryPath ||
		!evaluateSharedValidationReceiptSafetyGate({ repositoryPath, suiteScope, env }).allowed ||
		resolveGitCommonDirectory(repositoryPath) !== resolveGitCommonDirectory(prior.request.sourceCheckoutPath)
	)
		return null;
	const report = "source-validation-evidence-reuse-report.json";
	z.object({
		disposition: z.literal("agent_review_ready"),
		deploymentExecutionId: z.literal(previous.executionId),
		requestSha256: z.literal(prior.requestSha256),
		error: z.literal(original.error),
	}).parse(await readOriginal(join(priorDirectory, "owned-command-business-result.json")));
	const reportIdentity = z.object({
		candidateSourceCommit: z.literal(commit),
		sourceCheckoutPath: z.literal(repositoryPath),
		treeOid: z.string(),
		contentManifestSha256: z.string(),
	});
	const fast = reportIdentity
		.extend({ status: z.literal("passed") })
		.parse(await readOriginal(join(priorDirectory, "source-validation", report)));
	const full = reportIdentity
		.extend({
			status: z.literal("inspection_complete"),
			sourceValidationCheckResults: z.tuple([
				z.object({
					name: z.literal("runtime-tests"),
					decision: z.literal("quality_validation_failed"),
					evidencePath: z.string().min(1),
				}),
			]),
			availableSourceValidationChecks: z.array(
				z.object({
					status: z.string(),
					evidencePath: z.string(),
					evidenceSha256: z.string().nullable(),
				}),
			),
		})
		.parse(await readOriginal(join(priorDirectory, "full-runtime-validation", report)));
	const receiptPath = full.sourceValidationCheckResults[0].evidencePath;
	if (original.error !== String(new LocalRedeploymentFullValidationFailure(stage, receiptPath))) return null;
	const query = {
		repositoryPath,
		commitRef: commit,
		subtreeScope: "full-tree",
		suiteScope,
	} as const;
	let latest = await lookupLatestConclusiveSharedValidationReceipt(query);
	if (latest?.status !== "passed") return null;
	if (latest.match.receipt.producerKind !== "mainline-test-train" && !(await trainReusedReceipt(latest.match))) {
		// 后续未被列车采用的手动绿灯不遮蔽已有的列车绿灯，也绝不能越过更新的红灯。
		latest = await lookupLatestConclusiveSharedValidationReceipt({
			...query,
			requiredPassingProducer: "mainline-test-train",
		});
	}
	if (latest?.status !== "passed") return null;
	const green = latest.match.receipt;
	if (
		green.commitSha !== commit ||
		[fast, full].some(
			(row) => row.treeOid !== green.treeOid || row.contentManifestSha256 !== green.contentManifestSha256,
		)
	)
		return null;
	const failed = await verifySharedValidationReceiptFile({
		receiptPath,
		expectedSuiteScope: suiteScope,
		expectedGitCommonDirectory: green.gitCommonDirectory,
		expectedEnvironment: green.environment,
		expectedSubtreeFingerprint: green.subtreeFingerprint,
		storeRootDirectory: resolveSharedValidationReceiptStoreRoot(),
	});
	if (
		!failed ||
		failed.receiptPath !== receiptPath ||
		!full.availableSourceValidationChecks.some(
			(check) =>
				check.status === "failed" &&
				check.evidencePath === receiptPath &&
				check.evidenceSha256 === failed.receiptSha256,
		) ||
		failed.receipt.status !== "failed" ||
		failed.receipt.producerKind !== "mainline-test-train" ||
		failed.receipt.commitSha !== commit ||
		!(Date.parse(green.startedAtIso) > Date.parse(failed.receipt.concludedAtIso))
	)
		return null;
	await executeLocalRedeploymentFile("git", [
		"--no-optional-locks",
		"--no-replace-objects",
		"-C",
		repositoryPath,
		"merge-base",
		"--is-ancestor",
		commit,
		frozen.request.candidateSourceCommit,
	]);
	// 允许同一主会话在服务重启后以新运行时代际继续，仍按当前归属核对原会话的 Stop。
	if (!(await resolveLocalRedeploymentCurrentOwner(directory, frozen))) return null;
	return {
		evidenceSha256: localRedeploymentSha256(
			JSON.stringify({
				reverifiedTrain: prior.requestSha256,
				failed: failed.receiptSha256,
				passed: latest.match.receiptSha256,
			}),
		),
		recoveryEvidenceReady: true,
	};
}
