import { spawn } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { getPriority, setPriority } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import packageJson from "../../package.json";
import {
	collectKanbanCliInvocationEnvironmentActorClaims,
	encodeKanbanCliInvocationEnvironmentActorClaimsRequestHeaderValue,
	KANBAN_CLI_INVOCATION_ENVIRONMENT_ACTOR_CLAIMS_REQUEST_HEADER_NAME,
} from "../core/kanban-cli-invocation-environment-actor-claims";
import {
	type PackagedBrowserAcceptanceSourceIdentity,
	verifyPackagedBrowserAcceptanceReceiptIntegrity,
} from "../core/packaged-browser-acceptance-receipt-contract";
import { getRuntimeFetch } from "../core/runtime-endpoint";
import {
	taskCommandExecutionResponseSchema,
	taskCommandExecutionSpecificationSchema,
} from "../core/task-command-execution-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { readTaskCommandExecutions } from "../task-command-execution/task-command-execution-store";
import { resolvePackagedBrowserHarnessRepositoryRoot } from "../validation-cache/core-commit-validation-suite-catalog";
import { findMissingFullTestSuiteHostTools } from "../validation-cache/full-test-suite-host-tool-preflight";
import {
	computePackagedBrowserSpecFingerprintSha256,
	discoverAndEvaluatePackagedBrowserAcceptanceReuse,
	fingerprintPackagedDistributionForBrowserAcceptance,
	resolveCleanGitSourceIdentity,
} from "../validation-cache/packaged-browser-acceptance-receipt-store";
import { fingerprintLocalDeploymentDistribution } from "./local-deployment-distribution-manifest";
import { readLocalDeploymentNativeProcessIdentity } from "./local-deployment-process-identity";
import { type LocalDeploymentRelease, probeLocalDeploymentRuntimeDependencies } from "./local-deployment-release";
import { hasConfirmedLocalRedeploymentProcessExit } from "./local-redeployment-failed-attempt-artifact-cleanup";
import { readVerifiedLegacyDependencies } from "./local-redeployment-legacy-dependencies";
import {
	type ConcludedMainlineTrainValidation,
	describeMainlineTrainFailureForNotice,
	readMainlineTrainValidationRecord,
	resolveRecordedMainlineTrainFailure,
	runMainlineTrainForDeploymentCandidate,
} from "./local-redeployment-mainline-train-validation";
import {
	assertLocalRedeploymentNotRevoked,
	assertLocalRedeploymentOwnerStillEligible,
	createBoundLocalRedeploymentSourceValidationArguments,
	executeLocalRedeploymentFile,
	type FrozenLocalRedeploymentRequest,
	LocalRedeploymentIdentityMismatch,
	LocalRedeploymentOwnerInactive,
	LocalRedeploymentQualityFailure,
	localRedeploymentSha256,
	readFrozenLocalRedeploymentRequest,
	readLocalRedeploymentJson,
	resolveLocalRedeploymentCurrentOwner,
	sourceValidationArguments,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";
import { cleanupLocalRedeploymentPostSuccessCandidateNodeModules } from "./local-redeployment-storage-governance";
import {
	buildIsolatedPackagedRuntimeEnvironment,
	type RunPackagedBrowserAcceptanceOptions,
	type RunPackagedBrowserAcceptanceResult,
	runOrReusePackagedBrowserAcceptance,
} from "./packaged-browser-acceptance-runner";

const hourMs = 3_600_000;
const fullRuntimeValidationDirectoryName = "full-runtime-validation";
const fullRuntimeValidationPlanFilename = "frozen-full-runtime-validation-plan.json";
const sourceValidationReportFilename = "source-validation-evidence-reuse-report.json";
const smokeReceiptFilename = "packaged-release-smoke-receipt.json";
const backgroundValidationIntentFilename = "background-validation-intent.json";
const backgroundValidationStatusFilename = "background-validation-status.json";
const backgroundValidationResultFilename = "background-validation-result.json";
const backgroundValidationNoticesFilename = "background-validation-notices.json";
const backgroundDispatchBackoffMs = [0, 1_000, 5_000, 15_000, 30_000, 60_000] as const;
const backgroundValidationStatusSchema = z.enum([
	"pending",
	"running",
	"passed",
	"failed",
	"environment_failed",
	"uncertain",
	"cancelled",
	"superseded",
]);
const releaseCriticalTests = [
	"test/runtime/server/runtime-handover-restart-preserving-hosted-agent-sessions.test.ts",
	"test/runtime/server/authorized-unretainable-session-handover.test.ts",
	"test/runtime/deployment/local-redeployment-preparation.test.ts",
	"test/runtime/deployment/local-redeployment-owner-eligibility.test.ts",
	"test/runtime/deployment/local-redeployment-owned-execution.test.ts",
	"test/runtime/deployment/local-redeployment-state-and-recovery.test.ts",
	"test/runtime/deployment/local-redeployment-incremental-backup.test.ts",
	"test/runtime/deployment/local-deployment-distribution-manifest.test.ts",
	"test/runtime/deployment/local-deployment-record-idempotency.test.ts",
	"test/runtime/deployment/local-deployment-release.test.ts",
	"test/runtime/deployment/local-redeployment-storage-compatibility.test.ts",
	"test/runtime/deployment/local-redeployment-storage-governance.test.ts",
	"test/runtime/deployment/local-redeployment-validation.test.ts",
	"test/runtime/deployment/local-deployment-target-stage-recovery-budget.test.ts",
] as const;
const releaseProtocolTests = [
	"test/integration/standard-local-redeployment-packaged-flow.integration.test.ts",
	"test/integration/agent-session-pty-host-persistent-preference-packaged-runtime.integration.test.ts",
] as const;

function runtimeTestsCommand(frozen: FrozenLocalRedeploymentRequest) {
	return {
		name: "runtime-tests",
		argv: [frozen.request.deploymentNodeBinaryPath, frozen.npmCliEntrypointPath, "run", "test"],
		timeoutMs: hourMs,
	};
}

export function createLocalRedeploymentValidationPlans(
	frozen: FrozenLocalRedeploymentRequest,
	options: { fast: boolean; extended?: boolean },
) {
	const npm = [frozen.request.deploymentNodeBinaryPath, frozen.npmCliEntrypointPath, "run"];
	const fullRuntimeTests = runtimeTestsCommand(frozen);
	const sourceCommands: Array<{ name: string; argv: string[]; timeoutMs?: number }> = [
		{ name: "runtime-typecheck", argv: [...npm, "typecheck"] },
		{ name: "web-typecheck", argv: [...npm, "web:typecheck"] },
	];
	if (options.fast) {
		sourceCommands.push({
			name: "release-critical-runtime-tests",
			argv: [...npm, "test:guarded", "--", "--project", "precommit-safe", ...releaseCriticalTests],
		});
		if (options.extended)
			sourceCommands.push({
				name: "release-protocol-integration-tests",
				argv: [...npm, "test:guarded", "--", "--project", "runtime-integration", ...releaseProtocolTests],
				timeoutMs: hourMs,
			});
	} else {
		sourceCommands.push(fullRuntimeTests);
	}
	sourceCommands.push(
		{ name: "web-tests", argv: [...npm, "web:test"] },
		{ name: "source-lint", argv: [...npm, "lint"] },
	);
	return {
		source: { schemaVersion: 1, commands: sourceCommands },
		fullRuntime: { schemaVersion: 1, commands: [fullRuntimeTests] },
	};
}

export async function writeLocalRedeploymentValidationPlans(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	options: { fast: boolean; extended?: boolean },
) {
	if (options.fast && !frozen.owner) throw new Error("快验发布需要可接续完整验证的原所属会话");
	const sourceValidationPlanPath = join(directory, "frozen-source-validation-plan.json");
	const fullRuntimeValidationPlanPath = join(directory, fullRuntimeValidationPlanFilename);
	const plans = createLocalRedeploymentValidationPlans(frozen, options);
	await lockedFileSystem.withLock({ path: join(directory, "source-validation-plan-freeze") }, async () => {
		const expected = [{ path: sourceValidationPlanPath, plan: plans.source }];
		if (options.fast) expected.push({ path: fullRuntimeValidationPlanPath, plan: plans.fullRuntime });
		for (const { path, plan } of expected) {
			const existing = await readLocalRedeploymentJson(path);
			if (existing !== null && JSON.stringify(existing) !== JSON.stringify(plan))
				throw new LocalRedeploymentIdentityMismatch("已冻结的部署验证命令发生变化");
			if (existing === null) await writeLocalRedeploymentJson(path, plan);
		}
	});
	return {
		sourceValidationPlanPath,
		fullRuntimeValidationPlanPath: options.fast ? fullRuntimeValidationPlanPath : null,
	};
}

const sourceValidationReportSchema = z.object({
	candidateSourceCommit: z.string(),
	status: z.enum(["passed", "inspection_complete", "quality_validation_failed", "machine_evidence_pending"]),
	sourceValidationCheckResults: z.array(
		z.object({
			name: z.string(),
			decision: z.string(),
			evidencePath: z.string().optional(),
			status: z.string().optional(),
		}),
	),
});

/** 切版前独立重读原报告及其命令原件，不能用绿色退出码或空检查清单代替。 */
export async function verifySourceValidationForPublication(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	options: { fast: boolean; extended?: boolean },
	inspect: (args: string[]) => Promise<unknown>,
	recheck?: { outputDirectory: string; evidencePaths: string[] },
) {
	const planPath = join(directory, "frozen-source-validation-plan.json");
	const expected = createLocalRedeploymentValidationPlans(frozen, options).source;
	if (JSON.stringify(await readLocalRedeploymentJson(planPath)) !== JSON.stringify(expected))
		throw new LocalRedeploymentIdentityMismatch("发布前源码验证计划缺失或已变化");
	const original = join(directory, "source-validation", sourceValidationReportFilename);
	const report = sourceValidationReportSchema.parse(await readLocalRedeploymentJson(original));
	if (report.candidateSourceCommit !== frozen.request.candidateSourceCommit || report.status !== "passed")
		throw new LocalRedeploymentIdentityMismatch("缺少当前候选的源码验证通过结论");
	const output = recheck?.outputDirectory ?? (await mkdtemp(join(directory, "publication-validation-")));
	await inspect([
		...(recheck
			? sourceValidationArguments(directory, frozen, output, recheck.evidencePaths)
			: await createBoundLocalRedeploymentSourceValidationArguments(directory, frozen, output)),
		"--validation-plan",
		planPath,
		"--source-validation-evidence-file-path",
		original,
		"--inspect-only",
	]);
	const fresh = sourceValidationReportSchema.parse(
		await readLocalRedeploymentJson(join(output, sourceValidationReportFilename)),
	);
	if (fresh.sourceValidationCheckResults.some((result) => result.decision === "quality_validation_failed"))
		throw new LocalRedeploymentQualityFailure("发布前重新核验发现当前候选的适用失败");
	if (
		fresh.status !== "inspection_complete" ||
		fresh.candidateSourceCommit !== frozen.request.candidateSourceCommit ||
		fresh.sourceValidationCheckResults.length !== expected.commands.length ||
		expected.commands.some(({ name }, i) => {
			const result = fresh.sourceValidationCheckResults[i];
			return result?.name !== name || result.decision !== "reused_source_evidence" || !result.evidencePath;
		})
	)
		throw new LocalRedeploymentIdentityMismatch("发布前完整证据缺项、损坏或环境已变化");
}

async function readBoundRuntimeValidationPlanDigest(directory: string, frozen: FrozenLocalRedeploymentRequest) {
	const path = join(directory, fullRuntimeValidationPlanFilename);
	if ((await realpath(path)) !== path) throw new LocalRedeploymentIdentityMismatch("完整验证计划位置变化");
	const bytes = await readFile(path);
	if (
		JSON.stringify(JSON.parse(bytes.toString("utf8"))) !==
		JSON.stringify({ schemaVersion: 1, commands: [runtimeTestsCommand(frozen)] })
	)
		throw new LocalRedeploymentIdentityMismatch("完整验证计划与实际服务的 Node 或原生命令不匹配");
	return localRedeploymentSha256(bytes);
}

function fullRuntimeValidationOutput(directory: string) {
	return join(directory, fullRuntimeValidationDirectoryName);
}

/**
 * 上线前是否还缺根测试结论。前序部署或共享收据已覆盖时无需再跑列车；
 * 已有真实失败时也不跑，由随后的源码验证直接阻断发布。
 */
async function lacksRuntimeTestsConclusionBeforePublication(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	sourceValidationPlanPath: string,
): Promise<boolean> {
	const output = join(directory, "source-validation-inspection");
	const exitError = await executeLocalRedeploymentFile(
		frozen.request.deploymentNodeBinaryPath,
		[
			...(await createBoundLocalRedeploymentSourceValidationArguments(directory, frozen, output)),
			"--validation-plan",
			sourceValidationPlanPath,
			"--inspect-only",
		],
		{ cwd: join(directory, "candidate-source-checkout"), timeout: 60_000 },
	).then(
		() => null,
		(error: unknown) => error,
	);
	const report = sourceValidationReportSchema.safeParse(
		await readLocalRedeploymentJson(join(output, sourceValidationReportFilename)),
	);
	if (
		exitError ||
		!report.success ||
		report.data.status !== "inspection_complete" ||
		report.data.candidateSourceCommit !== frozen.request.candidateSourceCommit
	)
		throw exitError ?? new LocalRedeploymentIdentityMismatch("上线前的既有验证结论缺少与本次候选绑定的原件");
	return report.data.sourceValidationCheckResults.some(
		({ name, decision }) => name === "runtime-tests" && decision === "missing_check",
	);
}

/**
 * 全量前验部署：先让主线列车验证候选，随后的源码验证直接采用其收据。
 * 列车用不上时静默返回，由源码验证照常自行执行；真实失败由源码验证读取失败收据后阻断发布。
 */
export async function runMainlineTrainBeforePublication(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	sourceValidationPlanPath: string,
): Promise<void> {
	const revocationFile = process.env.KANBAN_COMMAND_EXECUTION_REVOCATION_FILE;
	const shouldStop = async () => {
		if (revocationFile && existsSync(revocationFile)) return true;
		try {
			assertLocalRedeploymentNotRevoked(directory);
			return false;
		} catch {
			return true;
		}
	};
	// 停止信号可能只来自命令撤销文件，后续步骤不检查它，须在此阻断。
	const assertNotStopped = async (alreadyStopped = false) => {
		if (alreadyStopped || (await shouldStop())) throw new Error("本次重部署已被停止，不再继续上线前验证");
	};
	await assertNotStopped();
	if (!(await lacksRuntimeTestsConclusionBeforePublication(directory, frozen, sourceValidationPlanPath))) return;
	// 已改由部署自行验证的，恢复执行后沿用该决定：自行验证的结果在本次执行目录内复用，再跑列车只会重复一遍全量。
	const previous = await readMainlineTrainValidationRecord(directory, frozen);
	const result =
		previous?.status === "private_validation"
			? previous
			: await runMainlineTrainForDeploymentCandidate({
					directory,
					frozen,
					phase: "before_publication",
					shouldStop,
					hasExistingConclusion: async () =>
						!(await lacksRuntimeTestsConclusionBeforePublication(directory, frozen, sourceValidationPlanPath)),
				});
	// 缺工具时继续自行执行必然失败，还会把环境故障记成该提交的质量失败，所以在此停下等待补齐。
	const missingToolReason =
		result.status === "environment_blocked"
			? result.reason
			: result.status === "private_validation"
				? describeMissingHostToolsForPrivateValidation(directory)
				: null;
	await assertNotStopped(result.status === "stopped");
	if (missingToolReason) throw new Error(`上线前全量验证受阻：${missingToolReason}`);
	if (result.status === "concluded" && result.trainOutcome === "failed")
		throw new LocalRedeploymentQualityFailure(`同一候选的完整列车 ${result.trainRunId} 失败，禁止发布`);
}

/** 部署自己执行全量前的同一份工具检查；返回 null 表示齐备。 */
function describeMissingHostToolsForPrivateValidation(directory: string): string | null {
	const missing = findMissingFullTestSuiteHostTools({
		repositoryPath: join(directory, "candidate-source-checkout"),
	});
	return missing.length > 0 ? missing.map(({ reason }) => reason).join("；") : null;
}

async function runFullRuntimeValidationPreparer(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	inspectOnly: boolean,
) {
	const output = fullRuntimeValidationOutput(directory);
	const result = await executeLocalRedeploymentFile(
		frozen.request.deploymentNodeBinaryPath,
		[
			...(await createBoundLocalRedeploymentSourceValidationArguments(directory, frozen, output)),
			"--validation-plan",
			join(directory, fullRuntimeValidationPlanFilename),
			"--isolate-test-pty-lifetime",
			...(inspectOnly ? ["--inspect-only"] : []),
		],
		{
			cwd: join(directory, "candidate-source-checkout"),
			timeout: inspectOnly ? 60_000 : hourMs + 60_000,
			env: {
				...process.env,
				PATH: [...new Set((process.env.PATH ?? "").split(delimiter))].join(delimiter),
				KANBAN_RUNTIME_RELEASE_LAUNCHER_PATH: undefined,
				KANBAN_PREVIOUS_RELEASE_WEB_ROOT: undefined,
				KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID: frozen.request.executionId,
				KANBAN_LOCAL_DEPLOYMENT_STAGE_ATTEMPT_NUMBER: undefined,
				KANBAN_COMMAND_EXECUTION_EXIT_CONFIRMATION_FILE: undefined,
			},
		},
	)
		.then(() => ({ exited: true as const }))
		.catch((error: unknown) => ({ exited: false as const, error }));
	const report = sourceValidationReportSchema.safeParse(
		await readLocalRedeploymentJson(join(output, sourceValidationReportFilename)),
	);
	if (!report.success || report.data.candidateSourceCommit !== frozen.request.candidateSourceCommit)
		throw !result.exited
			? result.error
			: new LocalRedeploymentIdentityMismatch("完整验证缺少与本次源码候选绑定的原件");
	if (!result.exited && (inspectOnly || report.data.status === "passed")) throw result.error;
	return report.data;
}

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const backgroundValidationIntentSchema = z.strictObject({
	schemaVersion: z.literal(1),
	deploymentExecutionId: z.uuid(),
	candidateSourceCommit: z.string().regex(/^[a-f0-9]{40}$/u),
	candidateDistributionSha256: digest,
	candidateEntrypointSha256: digest,
	requestSha256: digest,
	planSha256: digest,
});
type BackgroundValidationIntent = z.infer<typeof backgroundValidationIntentSchema>;
type BackgroundValidationStatus = z.infer<typeof backgroundValidationStatusSchema>;

function backgroundValidationIdentity(intent: BackgroundValidationIntent) {
	const materialSha256 = localRedeploymentSha256(JSON.stringify(intent));
	return {
		materialSha256,
		idempotencyKey: `local-redeployment-background-validation:${intent.deploymentExecutionId}:${materialSha256}`,
	};
}

export async function readLocalRedeploymentBackgroundValidationStatus(directory: string) {
	if (!existsSync(join(directory, backgroundValidationIntentFilename))) return null;
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	const intent = await readBackgroundValidationIntent(directory, frozen);
	const status = backgroundValidationIntentSchema
		.extend({
			status: backgroundValidationStatusSchema,
			childExecutionId: z.string().optional(),
			error: z.string().optional(),
			evidencePath: z.string().optional(),
			updatedAtEpochMs: z.number(),
		})
		.parse(await readLocalRedeploymentJson(join(directory, backgroundValidationStatusFilename)));
	if (
		!Object.keys(intent).every(
			(key) => status[key as keyof BackgroundValidationIntent] === intent[key as keyof BackgroundValidationIntent],
		)
	)
		throw new LocalRedeploymentIdentityMismatch("后台完整验证状态与本执行意图不匹配");
	if (status.status !== "pending" && status.status !== "running") return status;
	const identity = backgroundValidationIdentity(intent);
	const child = (await readTaskCommandExecutions(frozen.request.workspaceId)).find(
		(record) =>
			record.idempotencyKey === identity.idempotencyKey &&
			record.taskId === frozen.request.taskId &&
			record.specification.materialSha256 === identity.materialSha256,
	);
	const revokedAtEpochMs = child?.revokedAtEpochMs ?? null;
	return {
		...status,
		childExecutionId: child?.executionId ?? status.childExecutionId,
		status:
			revokedAtEpochMs !== null || existsSync(join(directory, "redeployment-revocation.json"))
				? ("cancelled" as const)
				: status.status,
		updatedAtEpochMs: revokedAtEpochMs ?? status.updatedAtEpochMs,
	};
}

/** 供 `deployment analyze` 只读展示：全量由谁执行、对应哪趟列车、为何改由部署自行执行，以及结果通知是否送达。 */
export async function readLocalRedeploymentFullValidationObservation(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
) {
	const train = await readMainlineTrainValidationRecord(directory, frozen);
	const hasBackgroundIntent = existsSync(join(directory, backgroundValidationIntentFilename));
	if (!train && !hasBackgroundIntent) return null;
	const idempotencyKey = hasBackgroundIntent
		? backgroundValidationIdentity(await readBackgroundValidationIntent(directory, frozen)).idempotencyKey
		: null;
	const delivery = idempotencyKey
		? (await readTaskCommandExecutions(frozen.request.workspaceId)).find(
				(record) => record.idempotencyKey === idempotencyKey && record.taskId === frozen.request.taskId,
			)?.resultDelivery
		: null;
	return {
		mainlineTrain: train
			? {
					status: train.status,
					reason: train.reason,
					trainRunId: train.trainRunId,
					trainOutcome: train.trainOutcome,
					remediation: train.remediation,
					updatedAtEpochMs: train.updatedAtEpochMs,
				}
			: null,
		resultNoticeDelivery: delivery ? { state: delivery.state, attemptCount: delivery.attemptCount } : null,
	};
}

async function readBackgroundValidationIntent(directory: string, frozen: FrozenLocalRedeploymentRequest) {
	const intent = backgroundValidationIntentSchema.parse(
		await readLocalRedeploymentJson(join(directory, backgroundValidationIntentFilename)),
	);
	if (
		intent.requestSha256 !== frozen.requestSha256 ||
		intent.deploymentExecutionId !== frozen.request.executionId ||
		intent.candidateSourceCommit !== frozen.request.candidateSourceCommit ||
		intent.planSha256 !== (await readBoundRuntimeValidationPlanDigest(directory, frozen))
	)
		throw new LocalRedeploymentIdentityMismatch("后台完整验证意图与冻结候选或计划不匹配");
	return intent;
}

async function writeBackgroundValidationStatus(
	directory: string,
	intent: BackgroundValidationIntent,
	status: BackgroundValidationStatus,
	fields: { childExecutionId?: string; error?: string; evidencePath?: string } = {},
) {
	await writeLocalRedeploymentJson(join(directory, backgroundValidationStatusFilename), {
		...intent,
		status,
		...fields,
		updatedAtEpochMs: Date.now(),
	});
}

export async function writeLocalRedeploymentBackgroundValidationIntent(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	candidateDistributionSha256: string,
) {
	if (!frozen.owner) throw new Error("后台完整验证必须有可信所属任务会话");
	await assertLocalRedeploymentOwnerStillEligible(directory, frozen);
	const intent = backgroundValidationIntentSchema.parse({
		schemaVersion: 1,
		deploymentExecutionId: frozen.request.executionId,
		candidateSourceCommit: frozen.request.candidateSourceCommit,
		candidateDistributionSha256,
		candidateEntrypointSha256: localRedeploymentSha256(
			await readFile(join(directory, "candidate-source-checkout", "dist", "cli.js")),
		),
		requestSha256: frozen.requestSha256,
		planSha256: await readBoundRuntimeValidationPlanDigest(directory, frozen),
	});
	const path = join(directory, backgroundValidationIntentFilename);
	await lockedFileSystem.withLock({ path: join(directory, "background-validation-intent-freeze") }, async () => {
		const existing = await readLocalRedeploymentJson(path);
		if (
			existing !== null &&
			JSON.stringify(backgroundValidationIntentSchema.parse(existing)) !== JSON.stringify(intent)
		)
			throw new LocalRedeploymentIdentityMismatch("后台完整验证已经绑定其他材料");
		if (existing !== null) return;
		await writeBackgroundValidationStatus(directory, intent, "pending");
		await writeLocalRedeploymentJson(join(directory, backgroundValidationNoticesFilename), {
			notices: [],
			backgroundPresentation: { materialSha256: backgroundValidationIdentity(intent).materialSha256 },
		});
		await writeLocalRedeploymentJson(path, intent);
	});
}

const deploymentReceiptSchema = z.object({
	deploymentId: z.string(),
	deployedSourceCommit: z.string(),
});

async function observeBackgroundValidationCurrentRelease(
	frozen: FrozenLocalRedeploymentRequest,
	intent: BackgroundValidationIntent,
) {
	const target = frozen.request.runtimeIdentity;
	const markerPath = join(target.runtimeHomeDirectoryPath, "last-deployed-source-commit.json");
	const readMarker = async () => deploymentReceiptSchema.safeParse(await readLocalRedeploymentJson(markerPath));
	const marker = await readMarker();
	if (!marker.success) return { state: "unknown" as const };
	if (
		marker.data.deploymentId !== intent.deploymentExecutionId ||
		marker.data.deployedSourceCommit !== intent.candidateSourceCommit
	)
		return { state: "superseded" as const };
	const host = target.runtimeHost === "::1" ? "[::1]" : target.runtimeHost;
	const diagnosis = z.object({
		result: z.object({
			data: z.object({
				runtimeIdentity: z.object({ runtimeHomeDirectoryPath: z.string(), runtimePort: z.number() }),
				runtimeProcessId: z.number().int().positive(),
				runtimeLoadedEntrypointSha256: digest,
				supportsBackgroundTaskCommandPresentation: z.literal(true),
			}),
		}),
	});
	try {
		const response = await (await getRuntimeFetch())(
			`http://${host}:${target.runtimePort}/api/trpc/runtime.getAgentSessionPtyHostDiagnostics`,
			{ signal: AbortSignal.timeout(2_000) },
		);
		if (!response.ok) return { state: "unknown" as const };
		const live = diagnosis.parse(await response.json()).result.data;
		if (
			live.runtimeIdentity.runtimeHomeDirectoryPath !== target.runtimeHomeDirectoryPath ||
			live.runtimeIdentity.runtimePort !== target.runtimePort
		)
			return { state: "unknown" as const };
		const nativeIdentity = await readLocalDeploymentNativeProcessIdentity(live.runtimeProcessId);
		if (!nativeIdentity) return { state: "unknown" as const };
		const after = await readMarker();
		if (!after.success) return { state: "unknown" as const };
		if (
			live.runtimeLoadedEntrypointSha256 !== intent.candidateEntrypointSha256 ||
			after.data.deploymentId !== intent.deploymentExecutionId ||
			after.data.deployedSourceCommit !== intent.candidateSourceCommit
		)
			return { state: "superseded" as const };
		return { state: "current" as const, nativeIdentity, processId: live.runtimeProcessId };
	} catch {
		return { state: "unknown" as const };
	}
}

export async function assertLocalRedeploymentBackgroundNotificationCurrent(directory: string) {
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	const intent = await readBackgroundValidationIntent(directory, frozen);
	const parent = await readBackgroundValidationParent(frozen);
	const owner = await resolveLocalRedeploymentCurrentOwner(directory, frozen);
	if (!owner || localDeploymentBackgroundValidationRevoked(directory, parent))
		throw new Error("后台通知的任务或原执行已经失去资格");
	const observation = await observeBackgroundValidationCurrentRelease(frozen, intent);
	if (observation.state !== "current") throw new Error("后台通知的已上线候选或活体代际已失去资格");
	const evidenceSha256 = localRedeploymentSha256(JSON.stringify({ intent, observation }));
	const result = z
		.object({ releaseGenerationSha256: digest })
		.safeParse(await readLocalRedeploymentJson(join(directory, backgroundValidationResultFilename)));
	if (!result.success || result.data.releaseGenerationSha256 !== evidenceSha256)
		throw new Error("后台通知的结果代际已经退出");
	return { evidenceSha256 };
}

function backgroundValidationSpecification(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	intent: BackgroundValidationIntent,
) {
	const command = [
		frozen.request.deploymentNodeBinaryPath,
		join(directory, "frozen-local-redeployment-executor.mjs"),
		"run-redeployment-background-validation",
		"--execution-directory",
		directory,
	];
	return taskCommandExecutionSpecificationSchema.parse({
		command,
		resumeCommand: command,
		resumeCommandPreservesBusinessSingleFlight: true,
		continuationNoticesFile: join(directory, backgroundValidationNoticesFilename),
		readOnlyRecoveryEvidenceObservationCommand: [
			frozen.request.deploymentNodeBinaryPath,
			join(directory, "frozen-local-redeployment-executor.mjs"),
			"validate-redeployment-background-notification",
			"--execution-directory",
			directory,
		],
		ownerSessionInterruptPolicy: "preserve_execution",
		workingDirectory: frozen.request.originatingTaskWorktreePath,
		producerExecutionRevocationFile: join(directory, "redeployment-revocation.json"),
		resultFile: join(directory, backgroundValidationResultFilename),
		materialSha256: backgroundValidationIdentity(intent).materialSha256,
		label: "部署后完整运行时验证",
	});
}

async function readBackgroundValidationParent(frozen: FrozenLocalRedeploymentRequest) {
	const parent = (await readTaskCommandExecutions(frozen.request.workspaceId)).find(
		(record) =>
			record.taskId === frozen.request.taskId &&
			record.idempotencyKey === `local-redeployment:${frozen.request.executionId}`,
	);
	if (!parent || parent.specification.materialSha256 !== localRedeploymentSha256(JSON.stringify(frozen)))
		throw new LocalRedeploymentIdentityMismatch("后台完整验证缺少匹配的部署所属执行");
	return parent;
}

function localDeploymentBackgroundValidationRevoked(
	directory: string,
	parent: Awaited<ReturnType<typeof readBackgroundValidationParent>>,
) {
	return (
		parent.revokedAtEpochMs !== null ||
		existsSync(parent.revocationFile) ||
		existsSync(join(directory, "redeployment-revocation.json")) ||
		existsSync(join(directory, "local-deployment-execution-restriction.json"))
	);
}

export async function dispatchLocalRedeploymentBackgroundValidation(directory: string) {
	if (!existsSync(join(directory, backgroundValidationIntentFilename))) return;
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	if (!frozen.owner) throw new LocalRedeploymentIdentityMismatch("后台完整验证缺少冻结所属身份");
	const intent = await readBackgroundValidationIntent(directory, frozen);
	if (!process.env.KANBAN_COMMAND_EXECUTION_EXIT_CONFIRMATION_FILE) return;
	await lockedFileSystem.withLock({ path: join(directory, "background-validation-dispatch") }, async () => {
		const receipt = deploymentReceiptSchema.safeParse(
			await readLocalRedeploymentJson(join(directory, "deployment-record-receipt.json")),
		);
		if (
			!receipt.success ||
			receipt.data.deploymentId !== intent.deploymentExecutionId ||
			receipt.data.deployedSourceCommit !== intent.candidateSourceCommit
		)
			return;
		const identity = backgroundValidationIdentity(intent);
		const specification = backgroundValidationSpecification(directory, frozen, intent);
		const existing = (await readTaskCommandExecutions(frozen.request.workspaceId)).find(
			(record) => record.idempotencyKey === identity.idempotencyKey && record.taskId === frozen.request.taskId,
		);
		if (existing) {
			if (
				existing.specification.materialSha256 !== specification.materialSha256 ||
				JSON.stringify(existing.specification) !== JSON.stringify(specification)
			)
				throw new LocalRedeploymentIdentityMismatch("已登记的后台验证绑定了其他材料");
			return;
		}
		const retryPath = join(directory, "background-validation-dispatch-attempts.json");
		const retry = z
			.strictObject({ attempts: z.number().int().nonnegative() })
			.nullish()
			.parse(await readLocalRedeploymentJson(retryPath));
		const attempts = retry?.attempts ?? 0;
		const backoff = backgroundDispatchBackoffMs[attempts];
		if (backoff === undefined) return;
		if (backoff > 0) await delay(backoff);
		await writeLocalRedeploymentJson(retryPath, { attempts: attempts + 1 });
		try {
			if (!(await hasConfirmedLocalRedeploymentProcessExit(directory, frozen)))
				throw new Error("部署命令及其子进程尚未确认退出，完整验证继续等待");
			const parent = await readBackgroundValidationParent(frozen);
			if (localDeploymentBackgroundValidationRevoked(directory, parent)) {
				await writeBackgroundValidationStatus(directory, intent, "cancelled");
				return;
			}
			const owner = await resolveLocalRedeploymentCurrentOwner(directory, frozen, { recordObservedStop: true });
			if (!owner) throw new Error("等待合法恢复后的原任务会话");
			const observed = await observeBackgroundValidationCurrentRelease(frozen, intent);
			if (observed.state === "superseded") {
				await writeBackgroundValidationStatus(directory, intent, "superseded");
				return;
			}
			if (observed.state === "unknown") throw new Error("后台完整验证等待支持该呈现协议的已上线实例");
			const target = frozen.request.runtimeIdentity;
			const host = target.runtimeHost === "::1" ? "[::1]" : target.runtimeHost;
			const runtimeFetch = await getRuntimeFetch();
			const response = await runtimeFetch(
				`http://${host}:${target.runtimePort}/api/trpc/taskCommandExecution.start`,
				{
					method: "POST",
					headers: {
						"content-type": "application/json",
						"x-kanban-workspace-id": frozen.request.workspaceId,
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
						taskId: frozen.request.taskId,
						idempotencyKey: identity.idempotencyKey,
						specification,
						expectedOwner: owner,
					}),
					signal: AbortSignal.timeout(20_000),
				},
			);
			if (!response.ok) throw new Error(`后台完整验证登记尚未确认：HTTP ${response.status}`);
			const envelope = z
				.object({ result: z.object({ data: taskCommandExecutionResponseSchema }) })
				.parse(await response.json());
			const accepted = envelope.result.data.execution;
			if (
				accepted.idempotencyKey !== identity.idempotencyKey ||
				accepted.taskId !== frozen.request.taskId ||
				accepted.workspaceId !== frozen.request.workspaceId ||
				accepted.specification.materialSha256 !== specification.materialSha256
			)
				throw new LocalRedeploymentIdentityMismatch("后台完整验证受理回执身份不匹配");
			await writeLocalRedeploymentJson(join(directory, "background-validation-registration-receipt.json"), {
				...identity,
				childExecutionId: accepted.executionId,
			});
		} catch (error) {
			if (error instanceof LocalRedeploymentOwnerInactive) {
				await writeBackgroundValidationStatus(directory, intent, "cancelled", { error: error.message });
				return;
			}
			if (attempts + 1 < backgroundDispatchBackoffMs.length) throw error;
			await writeBackgroundValidationStatus(directory, intent, "environment_failed", {
				error: `后台登记已用完有限重试预算：${String(error)}`,
			});
		}
	});
}

const candidateBuildIdentitySchema = z.object({
	requestSha256: digest,
	candidateDistributionSha256: digest,
	distributionDirectoryPath: z.string(),
});

async function assertBackgroundValidationCandidate(directory: string, intent: BackgroundValidationIntent) {
	const build = candidateBuildIdentitySchema.parse(
		await readLocalRedeploymentJson(join(directory, "candidate-build-receipt.json")),
	);
	const candidateDistribution = join(directory, "candidate-source-checkout", "dist");
	if (
		build.requestSha256 !== intent.requestSha256 ||
		build.candidateDistributionSha256 !== intent.candidateDistributionSha256 ||
		build.distributionDirectoryPath !== candidateDistribution ||
		(await realpath(candidateDistribution)) !== candidateDistribution ||
		(await fingerprintLocalDeploymentDistribution(candidateDistribution)).candidateDistributionSha256 !==
			intent.candidateDistributionSha256
	)
		throw new LocalRedeploymentIdentityMismatch("后台完整验证的已验收构建产物有变化");
}

export async function runLocalRedeploymentBackgroundValidation(directory: string) {
	const frozen = await readFrozenLocalRedeploymentRequest(directory);
	const intent = await readBackgroundValidationIntent(directory, frozen);
	const identity = backgroundValidationIdentity(intent);
	const childExecutionId = process.env.KANBAN_COMMAND_EXECUTION_ID;
	const record = (await readTaskCommandExecutions(frozen.request.workspaceId)).find(
		(item) =>
			item.executionId === childExecutionId &&
			item.idempotencyKey === identity.idempotencyKey &&
			item.taskId === frozen.request.taskId,
	);
	const specification = backgroundValidationSpecification(directory, frozen, intent);
	if (
		!record ||
		record.specification.materialSha256 !== specification.materialSha256 ||
		JSON.stringify(record.specification) !== JSON.stringify(specification) ||
		record.revocationFile !== process.env.KANBAN_COMMAND_EXECUTION_REVOCATION_FILE
	)
		throw new LocalRedeploymentIdentityMismatch("完整运行时验证必须经本次实际登记的所属监督执行");
	const parent = await readBackgroundValidationParent(frozen);
	const cancelled = () =>
		record.revokedAtEpochMs !== null ||
		existsSync(record.revocationFile) ||
		localDeploymentBackgroundValidationRevoked(directory, parent);
	const markerPath = join(frozen.request.runtimeIdentity.runtimeHomeDirectoryPath, "last-deployed-source-commit.json");
	const supersededByNewerDeployment = async () => {
		const marker = deploymentReceiptSchema.safeParse(await readLocalRedeploymentJson(markerPath));
		return (
			marker.success &&
			(marker.data.deploymentId !== intent.deploymentExecutionId ||
				marker.data.deployedSourceCommit !== intent.candidateSourceCommit)
		);
	};
	let trainFailure: ConcludedMainlineTrainValidation | null = null;
	const resultFile = specification.resultFile;
	const statusFile = join(directory, backgroundValidationStatusFilename);
	const finish = async (
		status: BackgroundValidationStatus,
		fields: { evidencePath?: string; error?: string } = {},
		failureConcludedByTrain = false,
	) => {
		await writeBackgroundValidationStatus(directory, intent, status, { childExecutionId, ...fields });
		const observed =
			status === "failed" ||
			status === "environment_failed" ||
			status === "uncertain" ||
			(status === "passed" && trainFailure)
				? await observeBackgroundValidationCurrentRelease(frozen, intent)
				: null;
		// 旧 runtime 按旧协议保留结果，只由支持资格护栏的新 runtime 读取扩展通知。
		const eligibleForNotification =
			observed?.state === "current" &&
			(await resolveLocalRedeploymentCurrentOwner(directory, frozen).catch(() => null)) !== null;
		const notice = eligibleForNotification
			? {
					noticeId: `deployment-full-validation:${intent.deploymentExecutionId}:${status}`,
					stage: "deployment_full_validation",
					text: `部署 ${intent.deploymentExecutionId} 的完整运行时验证结束，状态 ${status}。候选 ${intent.candidateSourceCommit}。原件 ${fields.evidencePath ?? statusFile}。${
						trainFailure && (failureConcludedByTrain || status === "passed")
							? `${status === "passed" ? "根测试已通过，但列车的其他阶段失败。" : ""}${describeMainlineTrainFailureForNotice(trainFailure)}`
							: `核对当前线上部署身份后处理本候选。${
									trainFailure
										? `另外，列车在根测试以外的阶段也有失败：${describeMainlineTrainFailureForNotice(trainFailure)}`
										: ""
								}`
					}`,
					requiresCurrentResultNoticeMatch: true,
				}
			: undefined;
		await writeLocalRedeploymentJson(join(directory, backgroundValidationNoticesFilename), {
			notices: [],
			backgroundPresentation: { materialSha256: identity.materialSha256, ...(notice ? { notice } : {}) },
		});
		await writeLocalRedeploymentJson(resultFile, {
			disposition: status === "cancelled" ? "cancelled" : notice ? "agent_judgment_required" : "agent_review_ready",
			status,
			deploymentExecutionId: intent.deploymentExecutionId,
			candidateSourceCommit: intent.candidateSourceCommit,
			candidateDistributionSha256: intent.candidateDistributionSha256,
			statusFile,
			...fields,
			...(notice
				? {
						agentContinuationNotice: notice,
						releaseGenerationSha256: localRedeploymentSha256(JSON.stringify({ intent, observation: observed })),
					}
				: {}),
		});
		if (status === "passed") {
			await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(directory, {
				trigger: "background_validation_terminal",
			}).catch((error: unknown) => {
				process.stderr.write(`部署后清理候选 node_modules 失败（不影响部署结果）：${String(error)}\n`);
			});
		}
	};
	const lockRetries = { retries: 360, minTimeout: 10_000, maxTimeout: 10_000, factor: 1 };
	await lockedFileSystem.withLock(
		{ path: join(directory, "background-validation-worker"), retries: lockRetries },
		async () => {
			if (existsSync(resultFile)) {
				const existingResult = (await readLocalRedeploymentJson(resultFile).catch(() => null)) as {
					status?: unknown;
				} | null;
				if (existingResult?.status === "passed") {
					await cleanupLocalRedeploymentPostSuccessCandidateNodeModules(directory, {
						trigger: "background_validation_terminal",
					}).catch((error: unknown) => {
						process.stderr.write(`部署后补清候选 node_modules 失败（不影响部署结果）：${String(error)}\n`);
					});
				}
				return;
			}
			try {
				if (cancelled()) return await finish("cancelled");
				if ((await observeBackgroundValidationCurrentRelease(frozen, intent)).state === "superseded")
					return await finish("superseded");
				// 不抬高已经处于更低调度优先级的进程。
				try {
					if (getPriority() < 10) setPriority(10);
				} catch (error) {
					process.stderr.write(`无法降低后台验证进程的调度优先级：${String(error)}\n`);
				}
				const targetLock = join(
					frozen.request.runtimeIdentity.runtimeHomeDirectoryPath,
					"background-full-runtime-validation",
				);
				const queueDeadline = Date.now() + hourMs;
				let releaseLock: (() => Promise<void>) | null = null;
				while (!releaseLock) {
					if (cancelled()) return await finish("cancelled");
					if (await supersededByNewerDeployment()) return await finish("superseded");
					try {
						releaseLock = await lockedFileSystem.acquireLock({ path: targetLock, retries: 0 });
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || Date.now() >= queueDeadline) throw error;
						await delay(10_000);
					}
				}
				try {
					if (cancelled()) return await finish("cancelled");
					if ((await observeBackgroundValidationCurrentRelease(frozen, intent)).state === "superseded")
						return await finish("superseded");
					await assertBackgroundValidationCandidate(directory, intent);
					await writeBackgroundValidationStatus(directory, intent, "running", { childExecutionId });
					const readConclusion = () => assertLocalRedeploymentFullValidationAllowsPublication(directory, frozen);
					let conclusion = await readConclusion();
					const shouldStop = async () => cancelled() || (await supersededByNewerDeployment());
					// 通常一次就够。再来一次的情形：等到的是别的列车的结论，或该提交跑红后从未归因、须重跑补上。
					for (let remainingTrainRuns = 2; ; remainingTrainRuns--) {
						if (conclusion.status !== "pending") {
							const recorded = await resolveRecordedMainlineTrainFailure({
								directory,
								frozen,
								shouldStop,
								conclusion,
							});
							if (recorded?.status === "stopped") return await finish(cancelled() ? "cancelled" : "superseded");
							if (recorded?.status === "concluded") trainFailure = recorded;
							if (recorded?.status !== "awaits_first_triage") break;
						}
						if (remainingTrainRuns === 0) break;
						const needsTriageOnly = conclusion.status !== "pending";
						const trainResult = await runMainlineTrainForDeploymentCandidate({
							directory,
							frozen,
							phase: "after_publication",
							shouldStop,
							hasExistingConclusion: async () =>
								!needsTriageOnly && (await readConclusion()).status !== "pending",
						});
						if (trainResult.status === "stopped") return await finish(cancelled() ? "cancelled" : "superseded");
						if (trainResult.status === "environment_blocked" && !needsTriageOnly)
							return await finish("environment_failed", { error: trainResult.reason });
						// 以收据为准，不以“列车跑完了”为准：列车可能停在更早的阶段，没有给出根测试结论。
						conclusion = await readConclusion();
						if (trainResult.status === "concluded" && trainResult.trainOutcome === "failed")
							trainFailure = trainResult;
						// 列车自己给出了结论，或仍无结论须由部署自行执行；其余情形（含列车留下失败收据后异常退出）回到循环开头查明处理方。
						if (trainResult.status === "concluded" || conclusion.status === "pending") break;
					}
					if (conclusion.status === "verified")
						return await finish("passed", { evidencePath: conclusion.evidencePath });
					if (conclusion.status === "quality_validation_failed")
						return await finish("failed", { evidencePath: conclusion.evidencePath }, true);
					const missingToolReason = describeMissingHostToolsForPrivateValidation(directory);
					if (missingToolReason) return await finish("environment_failed", { error: missingToolReason });
					const report = await runFullRuntimeValidationPreparer(directory, frozen, false);
					if (cancelled()) return await finish("cancelled");
					const evidencePath = join(fullRuntimeValidationOutput(directory), sourceValidationReportFilename);
					if (report.status === "passed") return await finish("passed", { evidencePath });
					if (report.status === "quality_validation_failed") return await finish("failed", { evidencePath });
					if (
						report.sourceValidationCheckResults.some(
							({ status }) => status === "validation_environment_unavailable",
						)
					)
						return await finish("environment_failed", { evidencePath });
					return await finish("uncertain", { evidencePath });
				} finally {
					await releaseLock();
				}
			} catch (error) {
				if (cancelled()) return await finish("cancelled");
				const environmentFailure = ["ENOENT", "EACCES", "EPERM", "ENOSPC"].includes(
					(error as { code?: string })?.code ?? "",
				);
				await finish(environmentFailure ? "environment_failed" : "uncertain", { error: String(error) });
			}
		},
	);
}

type PackagedSmokeTarget = Pick<
	LocalDeploymentRelease,
	"distributionSha256" | "entrypointSha256" | "nodeBinarySha256" | "nodeBinaryPath" | "distributionDirectoryPath"
> &
	(
		| { releaseId: string; dependencyTreeSha256: string }
		| { sourceCommit: string; installedDependencyMetadataSha256: string }
	);

export interface LocalRedeploymentBrowserAcceptanceGateOptions {
	repoRootPath: string;
	/** 当 `repoRootPath` 回退到宿主验收套件仓库时，指定候选自身的源码与依赖根。 */
	candidateRuntimeRootPath?: string;
	/** 显式绑定候选干净源码身份（使 versionedRelease 等仓外密封 dist 目录与列车/CI 回执和重入校验 100% 同构）。 */
	sourceIdentityOverride?: PackagedBrowserAcceptanceSourceIdentity | null;
	producerRunId?: string | null;
	trustedReceiptFilePaths?: readonly string[];
	allowHeadlessProtocolFallbackWhenLayerAReused?: boolean;
	receiptStoreDirectory?: string;
	/** 仅供单测注入隔离验收实现，真实部署路径不传。 */
	runner?: (options: RunPackagedBrowserAcceptanceOptions) => Promise<RunPackagedBrowserAcceptanceResult>;
}

export async function smokeLocalRedeploymentStagedCandidate(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
	candidateDistributionSha256: string,
	options: {
		requireBackgroundValidationSupport?: boolean;
		includeBrowserAcceptance?: boolean;
		harnessRepoRootPath?: string;
		browserAcceptanceRunner?: LocalRedeploymentBrowserAcceptanceGateOptions["runner"];
	} = {},
) {
	const candidate = join(directory, "candidate-source-checkout");
	const distributionDirectoryPath = join(candidate, "dist");
	if (
		(await realpath(distributionDirectoryPath)) !== distributionDirectoryPath ||
		(await fingerprintLocalDeploymentDistribution(distributionDirectoryPath)).candidateDistributionSha256 !==
			candidateDistributionSha256
	)
		throw new LocalRedeploymentIdentityMismatch("隔离冒烟的旧入口构建产物与候选摘要不符");
	const harnessRepoRootPath =
		options.harnessRepoRootPath ??
		resolvePackagedBrowserHarnessRepositoryRoot(candidate, frozen.request.sourceCheckoutPath);
	await smokeLocalRedeploymentPackagedRelease(
		directory,
		{
			sourceCommit: frozen.request.candidateSourceCommit,
			distributionSha256: candidateDistributionSha256,
			entrypointSha256: localRedeploymentSha256(await readFile(join(distributionDirectoryPath, "cli.js"))),
			nodeBinaryPath: frozen.request.deploymentNodeBinaryPath,
			nodeBinarySha256: localRedeploymentSha256(await readFile(frozen.request.deploymentNodeBinaryPath)),
			distributionDirectoryPath,
			installedDependencyMetadataSha256: localRedeploymentSha256(
				await readFile(join(candidate, "node_modules", ".package-lock.json")),
			),
		},
		{
			requireBackgroundValidationSupport: options.requireBackgroundValidationSupport === true,
			browserAcceptance:
				options.includeBrowserAcceptance === false
					? undefined
					: {
							repoRootPath: harnessRepoRootPath,
							candidateRuntimeRootPath: candidate,
							sourceIdentityOverride: resolveCleanGitSourceIdentity(candidate),
							producerRunId: frozen.request.executionId,
							trustedReceiptFilePaths: frozen.request.packagedBrowserAcceptanceEvidenceFilePaths,
							allowHeadlessProtocolFallbackWhenLayerAReused:
								frozen.request.packagedBrowserAcceptancePolicy
									?.allowHeadlessProtocolFallbackWhenLayerAReused === true,
							runner: options.browserAcceptanceRunner,
						},
		},
	);
}

export async function verifyLocalRedeploymentLegacyRuntimeDependencies(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
) {
	const { sourceCheckoutPath, distributionDirectoryPath, deploymentNodeBinaryPath } = frozen.request;
	const candidate = join(directory, "candidate-source-checkout");
	const actual = await readVerifiedLegacyDependencies(directory, frozen);
	const nodeBinarySha256 = localRedeploymentSha256(await readFile(deploymentNodeBinaryPath));
	const shadow = await mkdtemp(join(directory, "legacy-candidate-dependency-probe-"));
	let probe: Awaited<ReturnType<typeof probeLocalDeploymentRuntimeDependencies>>;
	const candidateDistribution = join(candidate, "dist");
	try {
		if ((await realpath(candidateDistribution)) !== candidateDistribution)
			throw new LocalRedeploymentIdentityMismatch("旧入口依赖探针必须使用候选私有 dist");
		await cp(candidateDistribution, join(shadow, "dist"), {
			recursive: true,
			force: false,
			errorOnExist: true,
			mode: constants.COPYFILE_FICLONE,
		});
		await Promise.all([
			copyFile(join(candidate, "package.json"), join(shadow, "package.json")),
			copyFile(join(candidate, "package-lock.json"), join(shadow, "package-lock.json")),
			symlink(await realpath(join(sourceCheckoutPath, "node_modules")), join(shadow, "node_modules"), "dir"),
		]);
		probe = await probeLocalDeploymentRuntimeDependencies(deploymentNodeBinaryPath, shadow, directory);
	} finally {
		await rm(shadow, { recursive: true, force: true });
	}
	if (
		JSON.stringify(await readVerifiedLegacyDependencies(directory, frozen)) !== JSON.stringify(actual) ||
		localRedeploymentSha256(await readFile(deploymentNodeBinaryPath)) !== nodeBinarySha256
	)
		throw new LocalRedeploymentIdentityMismatch("旧入口的实际 Node 或依赖在核验期间变化");
	await writeLocalRedeploymentJson(join(directory, "legacy-runtime-dependencies-preflight.json"), {
		requestSha256: frozen.requestSha256,
		sourceCheckoutPath,
		distributionDirectoryPath,
		deploymentNodeBinaryPath,
		nodeBinarySha256,
		...actual,
		...probe,
		checkedAtEpochMs: Date.now(),
	});
}

export async function smokeLocalRedeploymentPackagedRelease(
	directory: string,
	release: PackagedSmokeTarget,
	{
		requireBackgroundValidationSupport = false,
		browserAcceptance,
	}: {
		requireBackgroundValidationSupport?: boolean;
		browserAcceptance?: LocalRedeploymentBrowserAcceptanceGateOptions;
	} = {},
) {
	const receiptPath = join(directory, smokeReceiptFilename);
	const identity = {
		...("releaseId" in release
			? { releaseId: release.releaseId, dependencyTreeSha256: release.dependencyTreeSha256 }
			: {
					sourceCommit: release.sourceCommit,
					installedDependencyMetadataSha256: release.installedDependencyMetadataSha256,
				}),
		distributionSha256: release.distributionSha256,
		entrypointSha256: release.entrypointSha256,
		nodeBinarySha256: release.nodeBinarySha256,
	};
	await lockedFileSystem.withLock({ path: join(directory, "packaged-release-smoke") }, async () => {
		const resolvedBrowserSourceIdentity = browserAcceptance
			? browserAcceptance.sourceIdentityOverride !== undefined
				? browserAcceptance.sourceIdentityOverride
				: resolveCleanGitSourceIdentity(
						browserAcceptance.candidateRuntimeRootPath ?? browserAcceptance.repoRootPath,
					)
			: null;
		const receipt = (await readLocalRedeploymentJson(receiptPath)) as
			| (typeof identity & {
					supportsBackgroundTaskCommandPresentation?: unknown;
					browserAcceptanceStatus?: unknown;
					browserAcceptanceReceiptPath?: unknown;
			  })
			| null;
		if (receipt !== null) {
			if (!Object.entries(identity).every(([name, value]) => receipt[name as keyof typeof identity] === value))
				throw new LocalRedeploymentIdentityMismatch("部署冒烟回执已绑定其他发布单元");
			const backgroundSatisfied =
				!requireBackgroundValidationSupport || receipt.supportsBackgroundTaskCommandPresentation === true;
			let browserSatisfied = !browserAcceptance;
			if (
				browserAcceptance &&
				receipt.browserAcceptanceStatus === "passed" &&
				typeof receipt.browserAcceptanceReceiptPath === "string" &&
				existsSync(receipt.browserAcceptanceReceiptPath)
			) {
				try {
					const rawBrowserReceipt = JSON.parse(
						await readFile(receipt.browserAcceptanceReceiptPath, "utf8"),
					) as unknown;
					const integrity = verifyPackagedBrowserAcceptanceReceiptIntegrity(rawBrowserReceipt);
					if (
						integrity.ok &&
						integrity.receipt.overallStatus === "passed" &&
						integrity.receipt.artifactIdentity.distributionSha256 === release.distributionSha256 &&
						integrity.receipt.artifactIdentity.cliEntrypointSha256 === release.entrypointSha256
					) {
						const expectedSpec = browserAcceptance.runner
							? integrity.receipt.checks.mockPackagedE2e.specFingerprintSha256
							: await computePackagedBrowserSpecFingerprintSha256(browserAcceptance.repoRootPath);
						const targetArtifactIdentity = browserAcceptance.runner
							? integrity.receipt.artifactIdentity
							: await fingerprintPackagedDistributionForBrowserAcceptance(
									release.distributionDirectoryPath,
									integrity.receipt.artifactIdentity.appVersion,
								);
						const reuseCheck = await discoverAndEvaluatePackagedBrowserAcceptanceReuse({
							artifactIdentity: targetArtifactIdentity,
							sourceIdentity: resolvedBrowserSourceIdentity,
							expectedSpecFingerprintSha256: expectedSpec,
							additionalReceiptFilePaths: [
								receipt.browserAcceptanceReceiptPath,
								...(browserAcceptance.trustedReceiptFilePaths ?? []),
							],
							storeDirectory: browserAcceptance.receiptStoreDirectory,
						});
						const specMatches =
							integrity.receipt.checks.mockPackagedE2e.specFingerprintSha256 === expectedSpec &&
							integrity.receipt.checks.isolatedRealRuntimeSmoke.specFingerprintSha256 === expectedSpec;
						const allowFallbackReuse =
							browserAcceptance.allowHeadlessProtocolFallbackWhenLayerAReused === true &&
							integrity.receipt.checks.isolatedRealRuntimeSmoke.status === "headless_protocol_fallback" &&
							reuseCheck.reusableLayerA !== null;
						browserSatisfied =
							specMatches &&
							!reuseCheck.blockedLayerAByNewerFailure &&
							!reuseCheck.blockedLayerBByNewerFailure &&
							!reuseCheck.hasUnresolvedBrowserFailureForArtifact &&
							((reuseCheck.reusableLayerA !== null && reuseCheck.reusableLayerB !== null) || allowFallbackReuse);
					}
				} catch {
					browserSatisfied = false;
				}
			}
			if (backgroundSatisfied && browserSatisfied) return;
		}
		const startedAtEpochMs = Date.now();
		const smokeRoot = await mkdtemp(join(directory, "packaged-release-smoke-"));
		const scratch = join(smokeRoot, "home");
		const temporary = join(smokeRoot, "tmp");
		await Promise.all([scratch, temporary].map((path) => mkdir(path, { mode: 0o700 })));
		const environment = buildIsolatedPackagedRuntimeEnvironment({
			scratchRootDirectory: smokeRoot,
			nodeBinaryPath: release.nodeBinaryPath,
		});
		const options = { cwd: smokeRoot, env: environment, timeout: 10_000 };
		await executeLocalRedeploymentFile(
			release.nodeBinaryPath,
			[join(release.distributionDirectoryPath, "local-deployment-execution.js"), "--help"],
			options,
		);
		await executeLocalRedeploymentFile(
			release.nodeBinaryPath,
			["--check", join(release.distributionDirectoryPath, "local-redeployment-source-validation-preparer.mjs")],
			options,
		);
		const child = spawn(
			release.nodeBinaryPath,
			[
				join(release.distributionDirectoryPath, "cli.js"),
				"--host",
				"127.0.0.1",
				"--port",
				"auto",
				"--no-open",
				"--skip-shutdown-cleanup",
			],
			{ cwd: smokeRoot, env: environment, stdio: ["ignore", "pipe", "pipe"] },
		);
		let stdout = "";
		let stderr = "";
		const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
		const ready = new Promise<string>((resolve, reject) => {
			child.stdout.on("data", (bytes: Buffer) => {
				stdout = (stdout + bytes.toString("utf8")).slice(-262_144);
				const address = stdout.match(/Cline Kanban running at (http:\/\/127\.0\.0\.1:\d+)\b/u)?.[1];
				if (address) resolve(address);
			});
			child.stderr.on("data", (bytes: Buffer) => {
				stderr = (stderr + bytes.toString("utf8")).slice(-262_144);
			});
			child.once("error", reject);
			child.once("exit", (code, signal) => reject(new Error(`隔离版本未就绪即退出 ${String(code ?? signal)}`)));
		});
		let observedRuntimePid: number;
		let observedBackgroundValidationSupport: boolean;
		let childExited: boolean;
		try {
			const origin = await Promise.race([
				ready,
				delay(30_000, null, { ref: false }).then(() => {
					throw new Error("隔离版本启动冒烟超时");
				}),
			]);
			const [homepage, diagnostics, config] = await Promise.all([
				fetch(origin, { signal: AbortSignal.timeout(5_000) }),
				fetch(`${origin}/api/trpc/runtime.getAgentSessionPtyHostDiagnostics`, {
					signal: AbortSignal.timeout(5_000),
				}),
				fetch(`${origin}/api/trpc/runtime.getConfig`, { signal: AbortSignal.timeout(5_000) }),
			]);
			const diagnosticSchema = z.object({
				result: z.object({
					data: z.object({
						runtimeProcessId: z.number(),
						runtimeLoadedEntrypointSha256: z.string(),
						runtimeIdentity: z.object({ runtimeHomeDirectoryPath: z.string(), runtimePort: z.number() }),
						supportsBackgroundTaskCommandPresentation: z.unknown().optional(),
					}),
				}),
			});
			const configSchema = z.object({
				result: z.object({ data: z.object({ detectedCommands: z.array(z.string()) }) }),
			});
			if (!homepage.ok || !/<html[\s>]/iu.test(await homepage.text()) || !diagnostics.ok || !config.ok)
				throw new Error("隔离版本未提供首页或基础 RPC");
			const {
				runtimeProcessId,
				runtimeLoadedEntrypointSha256,
				runtimeIdentity,
				supportsBackgroundTaskCommandPresentation,
			} = diagnosticSchema.parse(await diagnostics.json()).result.data;
			configSchema.parse(await config.json());
			if (
				runtimeProcessId !== child.pid ||
				runtimeLoadedEntrypointSha256 !== release.entrypointSha256 ||
				runtimeIdentity.runtimeHomeDirectoryPath !== join(scratch, ".cline", "kanban") ||
				runtimeIdentity.runtimePort !== Number(new URL(origin).port)
			)
				throw new LocalRedeploymentIdentityMismatch("隔离冒烟收到其他进程、运行目录或发布入口的响应");
			observedRuntimePid = runtimeProcessId;
			observedBackgroundValidationSupport = supportsBackgroundTaskCommandPresentation === true;
			if (requireBackgroundValidationSupport && !observedBackgroundValidationSupport)
				throw new LocalRedeploymentIdentityMismatch(
					'候选实际运行实例未声明支持后台完整验证。请在新的部署请求中显式设置 sourceValidationProfile: "full_before_publication"，在发布前完成全量验证。',
				);
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
			childExited = await Promise.race([closed.then(() => true), delay(5_000, false, { ref: false })]);
			if (!childExited) {
				child.kill("SIGKILL");
				childExited = await Promise.race([closed.then(() => true), delay(5_000, false, { ref: false })]);
			}
			await Promise.all([
				writeFile(join(smokeRoot, "stdout.txt"), stdout, { mode: 0o600 }),
				writeFile(join(smokeRoot, "stderr.txt"), stderr, { mode: 0o600 }),
				writeLocalRedeploymentJson(join(smokeRoot, "exit.json"), { childExited, pid: child.pid }),
			]);
		}
		if (!childExited) throw new Error("隔离冒烟子进程退出尚未核实");

		let browserAcceptanceReceiptPath: string | null = null;
		let browserAcceptanceStatus: string | null = null;
		let browserAcceptanceRuntimeSmokeStatus: string | null = null;
		if (browserAcceptance) {
			const runner = browserAcceptance.runner ?? runOrReusePackagedBrowserAcceptance;
			const explicitBrowserReceiptPath = join(directory, "packaged-browser-acceptance-receipt.json");
			let browserResult: RunPackagedBrowserAcceptanceResult;
			try {
				browserResult = await runner({
					distributionDirectoryPath: release.distributionDirectoryPath,
					repoRootPath: browserAcceptance.repoRootPath,
					candidateRuntimeRootPath: browserAcceptance.candidateRuntimeRootPath ?? browserAcceptance.repoRootPath,
					sourceIdentityOverride: resolvedBrowserSourceIdentity,
					nodeBinaryPath: release.nodeBinaryPath,
					producerKind: "local-redeployment",
					producerRunId: browserAcceptance.producerRunId ?? null,
					trustedReceiptFilePaths: browserAcceptance.trustedReceiptFilePaths,
					receiptStoreDirectory: browserAcceptance.receiptStoreDirectory,
					explicitReceiptOutputPath: explicitBrowserReceiptPath,
					allowReuse: true,
					allowHeadlessProtocolFallbackWhenLayerAReused:
						browserAcceptance.allowHeadlessProtocolFallbackWhenLayerAReused === true,
					diagnosticsRootDirectory: directory,
				});
			} catch (error) {
				if (
					error instanceof LocalRedeploymentIdentityMismatch ||
					error instanceof LocalRedeploymentQualityFailure
				) {
					throw error;
				}
				throw new LocalRedeploymentQualityFailure(
					`生产包真实浏览器验收准备或执行失败，已阻断发布切换：${error instanceof Error ? error.message : String(error)}`,
				);
			}
			browserAcceptanceReceiptPath = browserResult.explicitOutputPath ?? browserResult.storeReceiptPath;
			browserAcceptanceStatus = browserResult.receipt.overallStatus;
			browserAcceptanceRuntimeSmokeStatus = browserResult.receipt.checks.isolatedRealRuntimeSmoke.status;
			if (browserResult.receipt.artifactIdentity.distributionSha256 !== release.distributionSha256) {
				throw new LocalRedeploymentIdentityMismatch("生产包浏览器验收回执绑定的产物摘要与待发布单元不一致");
			}
			if (browserResult.receipt.overallStatus !== "passed") {
				const diagnostic =
					browserResult.receipt.checks.mockPackagedE2e.diagnosticCode ??
					browserResult.receipt.checks.isolatedRealRuntimeSmoke.diagnosticCode ??
					"unknown_failure";
				throw new LocalRedeploymentQualityFailure(
					`生产包真实浏览器验收未通过（status=${browserResult.receipt.overallStatus}, diagnostic=${diagnostic}），已阻断发布切换：${browserResult.receipt.failureSummary ?? "见浏览器验收回执"}`,
				);
			}
		}

		await writeLocalRedeploymentJson(receiptPath, {
			...identity,
			startedAtEpochMs,
			completedAtEpochMs: Date.now(),
			observedRuntimePid,
			...(observedBackgroundValidationSupport ? { supportsBackgroundTaskCommandPresentation: true } : {}),
			...(browserAcceptanceStatus
				? {
						browserAcceptanceStatus,
						browserAcceptanceRuntimeSmokeStatus,
						browserAcceptanceReceiptPath,
					}
				: {}),
			originalOutputDirectoryPath: smokeRoot,
		});
	});
}

export async function assertLocalRedeploymentFullValidationAllowsPublication(
	directory: string,
	frozen: FrozenLocalRedeploymentRequest,
) {
	await readBoundRuntimeValidationPlanDigest(directory, frozen);
	const report = await runFullRuntimeValidationPreparer(directory, frozen, true);
	const fullRuntimeTest = report.sourceValidationCheckResults.find(({ name }) => name === "runtime-tests");
	if (report.status !== "inspection_complete" || !fullRuntimeTest) throw new Error("完整运行时验证的既有结论尚未核实");
	if (fullRuntimeTest.decision === "quality_validation_failed")
		return { status: "quality_validation_failed" as const, evidencePath: fullRuntimeTest.evidencePath };
	if (fullRuntimeTest.decision === "reused_source_evidence")
		return { status: "verified" as const, evidencePath: fullRuntimeTest.evidencePath };
	return { status: "pending" as const };
}
