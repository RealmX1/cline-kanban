import { existsSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
	type MainlineTrainStageName,
	mainlineTrainStageNameSchema,
	readMainlineTrainRunRecordDetailed,
	resolveMainlineTestTrainRepoStateDirectory,
} from "../mainline-test-train/mainline-test-train-watermark-store";
import {
	computeValidationRuntimeEnvironment,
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

// 旧提交的完整列车可能不会再推进水位。按实际运行记录关联收据，不能只看当前槽位。
// 列车记录用 root 依赖指纹，root-tests 收据的 root + web 指纹另由共享收据库核验。
export async function completedTrainChecks(
	repositoryPath: string,
	commit: string,
	treeOid: string,
	suite: MainlineTrainStageName = "root-tests",
	allowReusedReceipt = false,
	cancelledWait?: { commit: string; endedAt: number },
) {
	const gitCommonDirectory = resolveGitCommonDirectory(repositoryPath);
	const environment = computeValidationRuntimeEnvironment(repositoryPath, { dependencyScope: "root" });
	const directory = join(resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory }), "runs");
	const checks: Array<{ path: string; runId: string; reused: boolean; concludedAt: number }> = [];
	let blockedThrough = cancelledWait?.endedAt ?? Number.NEGATIVE_INFINITY;
	const files = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	for (const file of files) {
		if (!file.name.endsWith(".json") || file.name.endsWith(".telemetry.json")) continue;
		const record = file.isFile()
			? await readMainlineTrainRunRecordDetailed({
					gitCommonDirectory,
					runId: file.name.slice(0, -5),
				})
			: null;
		if (record?.kind !== "valid") {
			// 身份和结论都无法核验的记录不能默认为旧记录。
			blockedThrough = Math.max(blockedThrough, (await lstat(join(directory, file.name))).mtimeMs);
			continue;
		}
		const run = record.value;
		// 后继列车会推进水位。原提交另有实际红灯时，不再将其视为单纯排队超时。
		if (
			cancelledWait &&
			run.baseRef === "main" &&
			run.targetCommitSha === cancelledWait.commit &&
			run.status === "failed"
		)
			return () => false;
		if (
			run.baseRef !== "main" ||
			run.platformKey !== environment.platformKey ||
			run.targetCommitSha !== commit ||
			run.targetTreeOid !== treeOid ||
			run.environmentKeySha256 !== environment.environmentKeySha256
		)
			continue;
		const concludedAt = Date.parse(run.concludedAtIso);
		if (!Number.isFinite(concludedAt)) return () => false;
		// 浏览器验收等阶段也能让整趟列车失败，root-tests 桶中不一定有对应红灯。
		if (run.status === "failed") {
			blockedThrough = Math.max(blockedThrough, concludedAt);
			continue;
		}
		if (
			(run.status !== "passed" && run.status !== "already_green") ||
			run.stages.length !== mainlineTrainStageNameSchema.options.length ||
			!mainlineTrainStageNameSchema.options.every((name) =>
				run.stages.some(
					(entry) =>
						entry.stage === name &&
						(entry.status === "passed" || entry.status === "reused") &&
						entry.exitCode === 0,
				),
			)
		)
			continue;
		const checked = run.stages.find((entry) => entry.stage === suite);
		if (!checked?.receiptPath || checked.receiptPath !== run.receiptPaths[suite]) continue;
		const path = await realpath(checked.receiptPath).catch(() => null);
		if (!path) continue;
		checks.push({
			path,
			runId: run.runId,
			reused: checked.status === "reused",
			concludedAt,
		});
	}
	return ({ receiptPath, receipt }: VerifiedSharedValidationReceiptMatch) =>
		checks.some(
			(check) =>
				(receipt.commitSha === commit || (allowReusedReceipt && check.reused)) &&
				check.concludedAt > blockedThrough &&
				check.path === receiptPath &&
				check.concludedAt >= Date.parse(receipt.concludedAtIso) &&
				(check.reused || (receipt.producerKind === "mainline-test-train" && receipt.producerRunId === check.runId)),
		);
}

function recoveryBinding({ request }: FrozenLocalRedeploymentRequest) {
	return JSON.stringify({
		...request,
		// 旧快验失败后新执行必须升级为完整前验，其他授权和环境仍须相同。
		sourceValidationProfile: undefined,
		executionId: undefined,
		candidateSourceCommit: undefined,
		previousDeploymentExecution: undefined,
		sourceValidationEvidenceFilePaths: undefined,
	});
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
		recoveryBinding(prior) !== recoveryBinding(frozen)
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
	const latest = await lookupLatestConclusiveSharedValidationReceipt({
		repositoryPath,
		commitRef: commit,
		subtreeScope: "full-tree",
		suiteScope,
		acceptPassedReceipt: await completedTrainChecks(repositoryPath, commit, fast.treeOid),
	});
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
		failed.receiptPath !== (await realpath(receiptPath)) ||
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
