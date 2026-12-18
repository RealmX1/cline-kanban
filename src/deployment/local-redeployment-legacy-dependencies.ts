import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
	LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES,
	localDeploymentCommandOriginalSchema,
	localDeploymentExecutionRecordSchema,
} from "./local-deployment-execution-contract";
import type { LocalDeploymentTargetStageRecoveryBudget } from "./local-deployment-target-stage-recovery-budget";
import {
	type FrozenLocalRedeploymentRequest,
	LocalRedeploymentIdentityMismatch,
	localRedeploymentSha256,
	readBoundPreviousLocalRedeployment,
	readLocalRedeploymentJson,
} from "./local-redeployment-preparation";

const mismatch = "旧入口实际主仓的安装依赖与已验证候选不匹配";
const npmLock = z.looseObject({
	lockfileVersion: z.literal(3),
	packages: z.record(z.string(), z.looseObject({ peer: z.boolean().optional() })),
});

// npm install 和 npm ci 可能对同一包标注不同的 peer，或只在一侧安装可选开发工具。
// 仅在受版本控制的锁文件也能证明包身份时容许这两种差异。运行时 optional 包仍要求两侧齐全。
function equivalentInstallations(lockfile: Buffer, installed: Buffer, candidate: Buffer) {
	if (installed.equals(candidate)) return true;
	const locked = npmLock.parse(JSON.parse(lockfile.toString())).packages;
	const { packages: actual, ...header } = npmLock.parse(JSON.parse(installed.toString()));
	const { packages: expected, ...otherHeader } = npmLock.parse(JSON.parse(candidate.toString()));
	if (!isDeepStrictEqual(header, otherHeader)) return false;
	for (const path of new Set([...Object.keys(actual), ...Object.keys(expected)])) {
		const left = actual[path];
		const right = expected[path];
		if (isDeepStrictEqual(left, right)) continue;
		const reference = locked[path];
		const entry = left ?? right;
		if (
			!path.startsWith("node_modules/") ||
			!reference ||
			!reference.version ||
			!reference.integrity ||
			reference.link ||
			entry.link ||
			entry.version !== reference.version ||
			entry.resolved !== reference.resolved ||
			entry.integrity !== reference.integrity
		)
			return false;
		if (!left || !right) {
			if (reference.dev !== true || reference.optional !== true || entry.dev !== true || entry.optional !== true)
				return false;
		} else if (!isDeepStrictEqual({ ...left, peer: undefined }, { ...right, peer: undefined })) return false;
	}
	return true;
}

export async function readVerifiedLegacyDependencies(directory: string, frozen: FrozenLocalRedeploymentRequest) {
	const { sourceCheckoutPath, distributionDirectoryPath } = frozen.request;
	if (
		(await realpath(sourceCheckoutPath)) !== sourceCheckoutPath ||
		distributionDirectoryPath !== join(sourceCheckoutPath, "dist")
	)
		throw new LocalRedeploymentIdentityMismatch("旧入口的发布路径与实际运行依赖根不匹配");
	const candidate = join(directory, "candidate-source-checkout");
	const [lock, candidateLock, installed, candidateInstalled] = await Promise.all([
		readFile(join(sourceCheckoutPath, "package-lock.json")),
		readFile(join(candidate, "package-lock.json")),
		readFile(join(sourceCheckoutPath, "node_modules", ".package-lock.json")),
		readFile(join(candidate, "node_modules", ".package-lock.json")),
	]);
	try {
		if (lock.equals(candidateLock) && equivalentInstallations(lock, installed, candidateInstalled))
			return {
				lockfileSha256: localRedeploymentSha256(lock),
				installedDependencyMetadataSha256: localRedeploymentSha256(installed),
				candidateInstalledDependencyMetadataSha256: localRedeploymentSha256(candidateInstalled),
			};
	} catch {
		// 无法解析的差异不构成等价证明。
	}
	throw new LocalRedeploymentIdentityMismatch(mismatch);
}

// 只读观察。旧执行仍为人工判断终态，新执行必须明确绑定旧请求、任务代际、失败原件与同一目标。
// 取得一次资格后，正常阶段还会重读原始摘要并用实际服务 Node 跑依赖探针和打包验收。
export async function observeLegacyDependencyRecovery(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	budget: LocalDeploymentTargetStageRecoveryBudget,
) {
	const { request } = frozen;
	const previous = request.previousDeploymentExecution;
	const failure = budget.blockingFailure;
	const attempt = budget.attempts.at(-1);
	const stage = "candidate_preparation";
	if (
		!previous ||
		!attempt ||
		request.versionedRelease ||
		request.sourceValidationProfile !== "fast_then_background" ||
		budget.stage !== stage ||
		failure?.classification !== "unclassified_failure" ||
		failure.logicalResource !== stage ||
		failure.sourcePath !== undefined ||
		previous.executionId !== attempt.executionId ||
		previous.executionDirectory !== attempt.executionDirectory ||
		dirname(failure.originalErrorReference) !== join(previous.executionDirectory, "stage-failure-originals", stage)
	)
		return null;
	const prior = await readBoundPreviousLocalRedeployment(directory, frozen);
	if (
		!prior ||
		prior.request.versionedRelease ||
		prior.request.sourceValidationProfile !== "fast_then_background" ||
		prior.request.sourceCheckoutPath !== request.sourceCheckoutPath ||
		prior.request.deploymentNodeBinaryPath !== request.deploymentNodeBinaryPath ||
		(await realpath(failure.originalErrorReference)) !== failure.originalErrorReference
	)
		return null;
	const output = join(
		previous.executionDirectory,
		"stage-command-originals",
		stage,
		`attempt-${attempt.attemptNumber}`,
	);
	const [record, command, report, original] = await Promise.all([
		readLocalRedeploymentJson(join(previous.executionDirectory, "local-deployment-execution.json")).then((value) =>
			localDeploymentExecutionRecordSchema.parse(value),
		),
		readLocalRedeploymentJson(join(output, "command-result.json")).then((value) =>
			localDeploymentCommandOriginalSchema.parse(value),
		),
		readLocalRedeploymentJson(join(output, "stdout.txt")),
		readLocalRedeploymentJson(failure.originalErrorReference),
	]);
	const identity = command.attemptIdentity;
	// 失败后仍执行 staging_cleanup，只有候选准备自己的末次记录能证明此次失败。
	const terminal = record.observations.filter((entry) => entry.stage === stage).at(-1);
	const error = `LocalRedeploymentIdentityMismatch: ${mismatch}`;
	if (
		record.manifest.schemaVersion !== 2 ||
		record.manifest.executionId !== attempt.executionId ||
		record.manifest.redeploymentRequestSha256 !== prior.requestSha256 ||
		record.manifest.candidateSourceCommit !== prior.request.candidateSourceCommit ||
		record.observations.some((entry) => LOCAL_DEPLOYMENT_IRREVERSIBLE_STAGES.has(entry.stage)) ||
		terminal?.stage !== stage ||
		terminal.kind !== "command_failed" ||
		terminal.commandFailureKind !== "human_decision_required" ||
		terminal.exitCode !== 2 ||
		terminal.attemptNumber !== attempt.attemptNumber ||
		terminal.commandOutputDirectory !== output ||
		!command.processWasStarted ||
		command.exitCode !== terminal.exitCode ||
		command.signal ||
		command.cwd !== record.manifest.sourceCheckoutPath ||
		!isDeepStrictEqual(command.command, record.manifest.stages.find((s) => s.stage === stage)?.command) ||
		identity?.executionId !== previous.executionId ||
		identity.stage !== stage ||
		identity.attemptNumber !== attempt.attemptNumber ||
		identity.commandOutputDirectory !== output ||
		!isDeepStrictEqual(report, { ok: false, blockingFailure: failure, status: "human_decision_required", error }) ||
		!z.object({ stage: z.literal(stage), error: z.literal(error), sourcePath: z.null() }).safeParse(original).success
	)
		return null;

	const dependencies = await readVerifiedLegacyDependencies(directory, frozen);
	return {
		evidenceSha256: localRedeploymentSha256(
			JSON.stringify({
				legacyDependenciesVerified: dependencies,
				failedExecutionId: previous.executionId,
				failedAttempt: attempt.attemptNumber,
			}),
		),
		recoveryEvidenceReady: true,
	};
}
