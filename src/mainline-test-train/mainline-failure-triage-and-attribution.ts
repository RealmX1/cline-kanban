import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { trainHostRepositoryRoot } from "../../scripts/train-controller.mjs";
import { RUNTIME_INTEGRATION_SERIAL_FILES } from "../../test/runtime-integration-serial-files";
import {
	clearTestRunIdentity,
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_LOW_PRIORITY_ENV_VAR,
	normalizeTestColorEnvironment,
} from "../../test/utilities/host-test-resource-concurrency-gate";
import type { RuntimeTaskPeerInstanceOwnershipTransfer } from "../core/peer-task-claim-contract";
import { resolveTaskPeerInstanceOwnershipTransferExecutionBlock } from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { runOrReusePackagedBrowserAcceptance } from "../deployment/packaged-browser-acceptance-runner";
import { resolvePackagedBrowserHarnessRepositoryRoot } from "../validation-cache/core-commit-validation-suite-catalog";
import {
	resolveGitCommonDirectory,
	SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR,
} from "../validation-cache/shared-validation-receipt-store";
import { createCleanGitEnv, runGit, writeJsonAtomically } from "../validation-cache/validation-cache-io";
import {
	type MainlineTrainRunRecord,
	type MainlineTrainStageName,
	resolveMainlineTestTrainRepoStateDirectory,
} from "./mainline-test-train-watermark-store";
import { runPackagedIntegration } from "./packaged-integration";
import {
	attributeCommitByDeployImpactEvidence,
	collectDeployImpactEvidenceIntroducedByCommit,
	writeTriageDeployImpactEvidence,
} from "./triage-deploy-impact-evidence";

const SERIAL_INTEGRATION_SET = new Set<string>(RUNTIME_INTEGRATION_SERIAL_FILES);
const ACTIVE_DISPATCHABLE_COLUMNS = new Set(["in_progress", "review", "validation"]);

export const isolatedFlakeVerdictSchema = z.enum([
	"deterministic_regression",
	"intermittent_flake",
	"suspected_flake_or_cross_file_pollution",
]);
export type IsolatedFlakeVerdict = z.infer<typeof isolatedFlakeVerdictSchema>;

export const failingTestIsolationTriageSchema = z.strictObject({
	testFile: z.string().min(1),
	wasParallelIntegrationTest: z.boolean(),
	isolatedRunCount: z.number().int().positive(),
	isolatedFailureCount: z.number().int().nonnegative(),
	verdict: isolatedFlakeVerdictSchema,
	suggestMoveToSerialList: z.boolean(),
	hadInfraOrSignalFailure: z.boolean().default(false),
	sampleErrorExcerpt: z.string().nullable(),
});
export type FailingTestIsolationTriage = z.infer<typeof failingTestIsolationTriageSchema>;

export const crossMachineKanbanOriginTrailerSchema = z.strictObject({
	originInstanceId: z.string().min(1).nullable(),
	originWorkspaceId: z.string().min(1).nullable(),
	originTaskId: z.string().min(1).nullable(),
});
export type CrossMachineKanbanOriginTrailer = z.infer<typeof crossMachineKanbanOriginTrailerSchema>;

export const commitOwnerAttributionSchema = z.strictObject({
	commitSha: z.string().min(1),
	subject: z.string(),
	authorName: z.string(),
	authorEmail: z.string(),
	source: z.enum(["kanban_origin_trailer", "local_task_provenance", "commit_only"]),
	attributedTaskId: z.string().nullable(),
	attributedInstanceId: z.string().nullable(),
	attributedWorkspaceId: z.string().nullable(),
	matchedBy: z.enum(["trailer", "exact_commit_sha", "stable_patch_id"]).nullable(),
});
export type CommitOwnerAttribution = z.infer<typeof commitOwnerAttributionSchema>;

export const monitorAiFailureCategorySchema = z.enum([
	"typecheck_error",
	"biome_lint_or_format",
	"missing_or_renamed_import",
	"small_cross_task_fixture_drift",
	"deep_behavioral_regression",
	"flake_or_cross_file_pollution",
]);
export type MonitorAiFailureCategory = z.infer<typeof monitorAiFailureCategorySchema>;

export const monitorAiRemediationActionSchema = z.enum([
	"auto_fix_in_isolated_worktree",
	"dispatch_back_to_active_task",
	"escalate_to_user",
]);
export type MonitorAiRemediationAction = z.infer<typeof monitorAiRemediationActionSchema>;

export const taskMessageDispatchPlanSchema = z.strictObject({
	taskId: z.string().min(1),
	idempotencyKey: z.string().min(1),
	prompt: z.string().min(1),
});
export type TaskMessageDispatchPlan = z.infer<typeof taskMessageDispatchPlanSchema>;

export const monitorAiTriageAndAttributionReportSchema = z.strictObject({
	schemaVersion: z.literal(1),
	runId: z.string().min(1),
	targetCommitSha: z.string().min(1),
	previousWatermarkCommitSha: z.string().nullable(),
	batchedCommitShas: z.array(z.string()),
	isolationTriages: z.array(failingTestIsolationTriageSchema),
	firstBadCommitSha: z.string().nullable(),
	bisectSteps: z.array(z.strictObject({ commitSha: z.string(), passed: z.boolean() })),
	attribution: commitOwnerAttributionSchema.nullable(),
	failureCategory: monitorAiFailureCategorySchema,
	remediationAction: monitorAiRemediationActionSchema,
	remediationReason: z.string().min(1),
	taskMessageDispatchPlan: taskMessageDispatchPlanSchema.nullable(),
	createdAtIso: z.string().min(1),
});
export type MonitorAiTriageAndAttributionReport = z.infer<typeof monitorAiTriageAndAttributionReportSchema>;

export interface TaskOwnershipExecutionContext {
	taskId: string;
	columnId: "backlog" | "in_progress" | "review" | "validation" | "trash" | string;
	isShelved?: boolean;
	hasExplicitUserStop?: boolean;
	stopCheckUnavailable?: boolean;
	taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
}

export interface PersistedTaskProvenanceSnapshotForAttribution {
	tasks: Record<
		string,
		{
			taskId: string;
			incarnations?: Array<{
				observedTaskCommits?: Array<{ commitSha: string; stablePatchId: string | null }>;
			}>;
			lastWorkspaceGitSnapshot?: {
				headCommit?: string;
				taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead?: Array<{
					commitSha: string;
					stablePatchId: string | null;
				}>;
			} | null;
		}
	>;
}

export type ProbeOutcome = { passed: boolean; errorExcerpt: string | null; infraOrSignalFailure?: boolean };

export type IsolatedTestFileRunner = (input: {
	worktreePath: string;
	testFile: string;
	attemptNumber: number;
	commitSha?: string;
}) => Promise<ProbeOutcome>;

export type StageBisectProbeRunner = (input: {
	worktreePath: string;
	stage: MainlineTrainStageName;
	commitSha: string;
}) => Promise<ProbeOutcome>;

function resetIsolatedWorktreeToCommit(isolatedWorktreePath: string, commitSha: string, env?: NodeJS.ProcessEnv): void {
	runGit(isolatedWorktreePath, ["checkout", "--detach", "--force", commitSha], env);
	runGit(
		isolatedWorktreePath,
		["clean", "-fdx", "-e", "node_modules", "-e", "web-ui/node_modules", "-e", "packages/desktop/node_modules"],
		env,
	);
}

function checkCommitAncestry(
	repositoryPath: string,
	ancestorSha: string,
	descendantSha: string,
	env?: NodeJS.ProcessEnv,
): "ancestor" | "not_ancestor" | "unreadable" {
	const res = spawnSync("git", ["merge-base", "--is-ancestor", ancestorSha, descendantSha], {
		cwd: repositoryPath,
		encoding: "utf8",
		env: createCleanGitEnv(env),
	});
	if (res.status === 0) return "ancestor";
	if (res.status === 1) return "not_ancestor";
	return "unreadable";
}

export function parseKanbanOriginTrailersFromCommitMessage(commitMessage: string): CrossMachineKanbanOriginTrailer {
	let originInstanceId: string | null = null;
	let originWorkspaceId: string | null = null;
	let originTaskId: string | null = null;
	for (const rawLine of commitMessage.split(/\r?\n/u)) {
		const match = /^Kanban-Origin-(Instance-Id|Workspace-Id|Task-Id)\s*:\s*(.+)$/iu.exec(rawLine.trim());
		if (!match) continue;
		const key = match[1]?.toLowerCase();
		const value = match[2]?.trim() || null;
		if (!value) continue;
		if (key === "instance-id") originInstanceId = value;
		else if (key === "workspace-id") originWorkspaceId = value;
		else if (key === "task-id") originTaskId = value;
	}
	return { originInstanceId, originWorkspaceId, originTaskId };
}

export function computeCommitStablePatchId(
	repositoryPath: string,
	commitSha: string,
	env?: NodeJS.ProcessEnv,
): string | null {
	try {
		const diffText = runGit(repositoryPath, ["show", "--format=", "--no-ext-diff", "--no-renames", commitSha], env);
		if (!diffText.trim()) return null;
		const res = spawnSync("git", ["patch-id", "--stable"], {
			input: diffText,
			encoding: "utf8",
			env: createCleanGitEnv(env),
		});
		if (res.status !== 0) return null;
		const firstToken = res.stdout.trim().split(/\s+/u)[0];
		return firstToken && /^[a-f0-9]{40}$/u.test(firstToken) ? firstToken : null;
	} catch {
		return null;
	}
}

export function attributeCommitToKanbanTask(options: {
	repositoryPath: string;
	commitSha: string;
	provenance?: PersistedTaskProvenanceSnapshotForAttribution | null;
	env?: NodeJS.ProcessEnv;
}): CommitOwnerAttribution {
	const metadataRaw = runGit(
		options.repositoryPath,
		["show", "-s", "--format=%s%x1f%an%x1f%ae%x1f%B", options.commitSha],
		options.env,
	);
	const [subject = "", authorName = "", authorEmail = "", fullBody = ""] = metadataRaw.split("\x1f");
	const base = {
		commitSha: options.commitSha,
		subject: subject.trim(),
		authorName: authorName.trim(),
		authorEmail: authorEmail.trim(),
	};

	const trailers = parseKanbanOriginTrailersFromCommitMessage(fullBody);
	if (trailers.originTaskId) {
		return {
			...base,
			source: "kanban_origin_trailer",
			attributedTaskId: trailers.originTaskId,
			attributedInstanceId: trailers.originInstanceId,
			attributedWorkspaceId: trailers.originWorkspaceId,
			matchedBy: "trailer",
		};
	}

	const tasksRecord = options.provenance?.tasks;
	if (tasksRecord && typeof tasksRecord === "object") {
		// 仅匹配任务自有提交集合（不按 lastWorkspaceGitSnapshot.headCommit 匹配，防止误伤吸收 main 的任务）
		const entriesWithOwned = Object.entries(tasksRecord)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([taskId, entry]) => ({
				taskId: entry.taskId || taskId,
				ownedCommits: [
					...(entry.incarnations ?? []).flatMap((inc) => inc.observedTaskCommits ?? []),
					...(entry.lastWorkspaceGitSnapshot?.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead ?? []),
				],
			}));
		for (const item of entriesWithOwned) {
			if (item.ownedCommits.some((c) => c.commitSha === options.commitSha)) {
				return {
					...base,
					source: "local_task_provenance",
					attributedTaskId: item.taskId,
					attributedInstanceId: null,
					attributedWorkspaceId: null,
					matchedBy: "exact_commit_sha",
				};
			}
		}
		const targetPatchId = computeCommitStablePatchId(options.repositoryPath, options.commitSha, options.env);
		if (targetPatchId) {
			for (const item of entriesWithOwned) {
				if (item.ownedCommits.some((c) => c.stablePatchId === targetPatchId)) {
					return {
						...base,
						source: "local_task_provenance",
						attributedTaskId: item.taskId,
						attributedInstanceId: null,
						attributedWorkspaceId: null,
						matchedBy: "stable_patch_id",
					};
				}
			}
		}
	}

	return {
		...base,
		source: "commit_only",
		attributedTaskId: null,
		attributedInstanceId: null,
		attributedWorkspaceId: null,
		matchedBy: null,
	};
}

function isParallelIntegrationTestFile(testFile: string): boolean {
	const normalized = testFile.replaceAll("\\", "/");
	return /\.integration\.test\.ts$/u.test(normalized) && !SERIAL_INTEGRATION_SET.has(normalized);
}

async function runProcessCollectingOutput(
	command: string,
	args: readonly string[],
	cwd: string,
	envOverrides?: NodeJS.ProcessEnv,
	isolatedEnvironment = false,
): Promise<{ passed: boolean; errorExcerpt: string | null; infraOrSignalFailure: boolean }> {
	return await new Promise((resolvePromise) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (outcome: { passed: boolean; errorExcerpt: string | null; infraOrSignalFailure: boolean }) => {
			if (settled) return;
			settled = true;
			resolvePromise(outcome);
		};
		const env = isolatedEnvironment ? {} : { ...process.env };
		clearTestRunIdentity(env);
		Object.assign(env, envOverrides);
		normalizeTestColorEnvironment(env);
		const child = spawn(command, args, {
			cwd,
			env,
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			finish({
				passed: false,
				errorExcerpt: error instanceof Error ? error.message : String(error),
				infraOrSignalFailure: true,
			});
		});
		child.on("close", (code, signal) => {
			const passed = code === 0 && !signal;
			const combined = `${stderr}\n${stdout}`.trim();
			const excerpt = passed ? null : combined.split(/\r?\n/u).slice(-12).join("\n") || `exitCode=${code}`;
			const infraOrSignalFailure =
				!passed &&
				(Boolean(signal) ||
					code === null ||
					code < 0 ||
					code >= 128 ||
					/invoking repository|mutation canary|检测到.*漂移|ERR_DLOPEN_FAILED|NODE_MODULE_VERSION|spawn .* ENOENT/iu.test(
						combined,
					));
			finish({ passed, errorExcerpt: excerpt, infraOrSignalFailure });
		});
	});
}

const TRAIN_CHILD_ENV: NodeJS.ProcessEnv = {
	[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1",
	[HOST_TEST_LOW_PRIORITY_ENV_VAR]: "1",
	[SHARED_VALIDATION_RECEIPTS_MODE_ENV_VAR]: "off",
};

async function defaultIsolatedTestRunner(
	input: { worktreePath: string; testFile: string },
	env = TRAIN_CHILD_ENV,
): Promise<ProbeOutcome> {
	const normalized = input.testFile.replaceAll("\\", "/");
	if (normalized.startsWith("web-ui/")) {
		return runProcessCollectingOutput(
			"npm",
			["run", "web:test", "--", normalized.slice("web-ui/".length)],
			input.worktreePath,
			env,
		);
	}
	const project = /\.integration\.test\.ts$/u.test(normalized)
		? SERIAL_INTEGRATION_SET.has(normalized)
			? "runtime-integration-serial"
			: "runtime-integration-parallel"
		: "precommit-safe";
	return runProcessCollectingOutput(
		"npm",
		["run", "test:guarded", "--", "--project", project, normalized],
		input.worktreePath,
		env,
	);
}

/** 打包文件裸跑可能全跳过。两次复验、前序基线及二分都随当前检出的提交重新构建。 */
export function isolatedRunnerForTrain(record: MainlineTrainRunRecord, env = TRAIN_CHILD_ENV): IsolatedTestFileRunner {
	const packaged = new Set(
		record.stages.find((stage) => stage.stage === "packaged-browser-acceptance")?.failingTestFiles,
	);
	return async (input) => {
		if (!packaged.has(input.testFile)) return defaultIsolatedTestRunner(input, env);
		const root = await mkdtemp(join(tmpdir(), "kanban-packaged-probe-"));
		try {
			const build = await runProcessCollectingOutput("npm", ["run", "build"], input.worktreePath, {
				...TRAIN_CHILD_ENV,
				KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY: join(root, "web-ui-dist"),
				KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY: join(root, "dist"),
			});
			if (!build.passed) return { ...build, infraOrSignalFailure: true };
			const stats = await runPackagedIntegration({
				root,
				worktreePath: input.worktreePath,
				testFile: input.testFile,
				env,
				execute: async ({ argv, env }) => {
					const result = await runProcessCollectingOutput(argv[0], argv.slice(1), input.worktreePath, env, true);
					return {
						exitCode: result.passed ? 0 : result.infraOrSignalFailure ? 2 : 1,
						stderr: result.errorExcerpt ?? "",
					};
				},
			});
			const problem = stats.problems[0] ?? stats.missing[0];
			return {
				passed: !problem && !stats.failingTestFiles.length,
				infraOrSignalFailure: Boolean(problem),
				errorExcerpt: problem ?? stats.failures[0]?.message ?? stats.failingTestFiles[0] ?? null,
			};
		} catch (error) {
			return { passed: false, infraOrSignalFailure: true, errorExcerpt: String(error).slice(0, 800) };
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	};
}

async function defaultStageBisectProbeRunner(
	input: {
		worktreePath: string;
		stage: MainlineTrainStageName;
	},
	env = TRAIN_CHILD_ENV,
): Promise<ProbeOutcome> {
	if (input.stage === "packaged-browser-acceptance") {
		// 构建与浏览器验收不经测试闸门，不能把观测标识注入打包产物或收据环境。
		const tempRoot = await mkdtemp(join(tmpdir(), "kanban-train-bisect-pba-"));
		const webUiDistDir = join(tempRoot, "web-ui-dist");
		const distDir = join(tempRoot, "dist");
		const tempReceiptStore = join(tempRoot, "receipt-store");
		try {
			const buildEnv: NodeJS.ProcessEnv = {
				...TRAIN_CHILD_ENV,
				KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY: webUiDistDir,
				KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY: distDir,
			};
			// 历史基线提交可能早于 KANBAN_WEB_UI_BUILD_OUTPUT_DIRECTORY 改造；若构建未写入 distDir，则兼容读取工作树 dist。
			const buildOutcome = await runProcessCollectingOutput("npm", ["run", "build"], input.worktreePath, buildEnv);
			if (!buildOutcome.passed) {
				return {
					passed: false,
					infraOrSignalFailure: buildOutcome.infraOrSignalFailure,
					errorExcerpt: `bisect 隔离构建失败：${buildOutcome.errorExcerpt ?? ""}`.slice(0, 800),
				};
			}
			const actualDistDir = existsSync(join(distDir, "cli.js")) ? distDir : join(input.worktreePath, "dist");
			const harnessRepoRoot = resolvePackagedBrowserHarnessRepositoryRoot(
				input.worktreePath,
				trainHostRepositoryRoot(import.meta.url),
			);
			const browserResult = await runOrReusePackagedBrowserAcceptance({
				distributionDirectoryPath: actualDistDir,
				repoRootPath: harnessRepoRoot,
				candidateRuntimeRootPath: input.worktreePath,
				producerKind: "mainline-test-train",
				producerRunId: "bisect-probe",
				receiptStoreDirectory: tempReceiptStore,
				allowReuse: false,
				env: TRAIN_CHILD_ENV,
			});
			const blocked = browserResult.receipt.overallStatus === "environment_blocked";
			const passed = browserResult.receipt.overallStatus === "passed";
			return {
				passed,
				infraOrSignalFailure: blocked,
				errorExcerpt: passed ? null : (browserResult.receipt.failureSummary ?? browserResult.receipt.overallStatus),
			};
		} catch (error) {
			return {
				passed: false,
				infraOrSignalFailure: true,
				errorExcerpt: error instanceof Error ? error.message : String(error),
			};
		} finally {
			await rm(tempRoot, { recursive: true, force: true });
			await rm(join(input.worktreePath, "dist"), { recursive: true, force: true });
			await rm(join(input.worktreePath, "web-ui", "dist"), { recursive: true, force: true });
		}
	}
	const scriptName =
		input.stage === "web:test" ? "web:test:full" : input.stage === "root-tests" ? "test:full" : input.stage;
	return runProcessCollectingOutput("npm", ["run", scriptName], input.worktreePath, env);
}

export async function triageFailingTestFilesTwoOfTwo(options: {
	worktreePath: string;
	failingTestFiles: readonly string[];
	isolatedRunner?: IsolatedTestFileRunner;
}): Promise<FailingTestIsolationTriage[]> {
	const runner = options.isolatedRunner ?? defaultIsolatedTestRunner;
	const results: FailingTestIsolationTriage[] = [];

	for (const testFile of [...new Set(options.failingTestFiles)].sort()) {
		let failureCount = 0;
		let hadInfraOrSignalFailure = false;
		let sampleErrorExcerpt: string | null = null;
		for (let attemptNumber = 1; attemptNumber <= 2; attemptNumber++) {
			const outcome = await runner({ worktreePath: options.worktreePath, testFile, attemptNumber });
			if (outcome.infraOrSignalFailure) hadInfraOrSignalFailure = true;
			if (!outcome.passed) {
				failureCount += 1;
				sampleErrorExcerpt ??= outcome.errorExcerpt;
			}
		}
		const verdict: IsolatedFlakeVerdict = hadInfraOrSignalFailure
			? "intermittent_flake"
			: failureCount === 2
				? "deterministic_regression"
				: failureCount === 1
					? "intermittent_flake"
					: "suspected_flake_or_cross_file_pollution";
		const wasParallel = isParallelIntegrationTestFile(testFile);
		results.push({
			testFile,
			wasParallelIntegrationTest: wasParallel,
			isolatedRunCount: 2,
			isolatedFailureCount: failureCount,
			verdict,
			suggestMoveToSerialList:
				!hadInfraOrSignalFailure && verdict === "suspected_flake_or_cross_file_pollution" && wasParallel,
			hadInfraOrSignalFailure,
			sampleErrorExcerpt,
		});
	}
	return results;
}

async function bisectCommitsInIsolatedWorktree(options: {
	isolatedWorktreePath: string;
	batchedCommitShas: readonly string[];
	env?: NodeJS.ProcessEnv;
	probeCommit: (commitSha: string) => Promise<ProbeOutcome>;
}): Promise<{
	firstBadCommitSha: string | null;
	steps: Array<{ commitSha: string; passed: boolean }>;
	abortedByInfraOrSignal: boolean;
}> {
	const commits = options.batchedCommitShas;
	if (commits.length === 0) return { firstBadCommitSha: null, steps: [], abortedByInfraOrSignal: false };
	if (commits.length === 1) return { firstBadCommitSha: commits[0] ?? null, steps: [], abortedByInfraOrSignal: false };

	const steps: Array<{ commitSha: string; passed: boolean }> = [];
	const originalHead = runGit(options.isolatedWorktreePath, ["rev-parse", "HEAD"], options.env).trim();
	let low = 0;
	let high = commits.length - 1;
	try {
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			const candidateSha = commits[mid];
			if (!candidateSha) break;
			resetIsolatedWorktreeToCommit(options.isolatedWorktreePath, candidateSha, options.env);
			const outcome = await options.probeCommit(candidateSha);
			if (outcome.infraOrSignalFailure) {
				steps.push({ commitSha: candidateSha, passed: false });
				return { firstBadCommitSha: null, steps, abortedByInfraOrSignal: true };
			}
			steps.push({ commitSha: candidateSha, passed: outcome.passed });
			if (outcome.passed) low = mid + 1;
			else high = mid;
		}
		return { firstBadCommitSha: commits[low] ?? null, steps, abortedByInfraOrSignal: false };
	} finally {
		resetIsolatedWorktreeToCommit(options.isolatedWorktreePath, originalHead, options.env);
	}
}

export async function bisectFirstBadCommitInIsolatedWorktree(options: {
	isolatedWorktreePath: string;
	batchedCommitShas: readonly string[];
	failingTestFile: string;
	isolatedRunner?: IsolatedTestFileRunner;
	requireExistingTestFileOnDisk?: boolean;
	env?: NodeJS.ProcessEnv;
}): Promise<{
	firstBadCommitSha: string | null;
	steps: Array<{ commitSha: string; passed: boolean }>;
	abortedByInfraOrSignal: boolean;
}> {
	const runner = options.isolatedRunner ?? defaultIsolatedTestRunner;
	const checkDiskExistence = options.requireExistingTestFileOnDisk ?? true;
	return bisectCommitsInIsolatedWorktree({
		isolatedWorktreePath: options.isolatedWorktreePath,
		batchedCommitShas: options.batchedCommitShas,
		env: options.env,
		probeCommit: async (commitSha) => {
			if (checkDiskExistence && !existsSync(join(options.isolatedWorktreePath, options.failingTestFile))) {
				return { passed: true, errorExcerpt: null };
			}
			return runner({
				worktreePath: options.isolatedWorktreePath,
				testFile: options.failingTestFile,
				attemptNumber: 1,
				commitSha,
			});
		},
	});
}

export async function bisectFirstBadCommitByStageCommand(options: {
	isolatedWorktreePath: string;
	batchedCommitShas: readonly string[];
	stage: MainlineTrainStageName;
	stageProbeRunner?: StageBisectProbeRunner;
	env?: NodeJS.ProcessEnv;
}): Promise<{
	firstBadCommitSha: string | null;
	steps: Array<{ commitSha: string; passed: boolean }>;
	abortedByInfraOrSignal: boolean;
}> {
	const runner = options.stageProbeRunner ?? defaultStageBisectProbeRunner;
	return bisectCommitsInIsolatedWorktree({
		isolatedWorktreePath: options.isolatedWorktreePath,
		batchedCommitShas: options.batchedCommitShas,
		env: options.env,
		probeCommit: (commitSha) =>
			runner({ worktreePath: options.isolatedWorktreePath, stage: options.stage, commitSha }),
	});
}

export function classifyMonitorAiFailureCategory(options: {
	failedStage: string | null;
	errorExcerpt: string | null;
	isolationTriages: readonly FailingTestIsolationTriage[];
	badCommitChangedFiles?: readonly string[];
}): MonitorAiFailureCategory {
	if (
		options.isolationTriages.length > 0 &&
		options.isolationTriages.every((item) => item.verdict !== "deterministic_regression")
	) {
		return "flake_or_cross_file_pollution";
	}
	if (options.failedStage === "typecheck" || options.failedStage === "web:typecheck") return "typecheck_error";
	if (options.failedStage === "lint") return "biome_lint_or_format";
	const excerpt = options.errorExcerpt ?? "";
	if (
		/Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve import|has no exported member|does not provide an export named/iu.test(
			excerpt,
		)
	) {
		return "missing_or_renamed_import";
	}
	if (/error TS\d{4}:/u.test(excerpt)) return "typecheck_error";
	const changedFiles = options.badCommitChangedFiles ?? [];
	if (
		changedFiles.length > 0 &&
		changedFiles.every(
			(f) => f.startsWith("test/") || f.includes(".test.") || f.includes(".spec.") || f.includes("__snapshots__"),
		)
	) {
		return "small_cross_task_fixture_drift";
	}
	return "deep_behavioral_regression";
}

function isShallowDeterministicFailureCategory(category: MonitorAiFailureCategory): boolean {
	return (
		category === "typecheck_error" ||
		category === "biome_lint_or_format" ||
		category === "missing_or_renamed_import" ||
		category === "small_cross_task_fixture_drift"
	);
}

/**
 * 选项 A 边界裁决（Stop/不可读状态优先上报；浅层故障独立 worktree 自修；活跃非 Stop 原卡深层回归回派修复）。
 */
export function classifyMonitorAiRemediationAction(options: {
	runId: string;
	targetCommitSha: string;
	firstBadCommitSha: string | null;
	failureCategory: MonitorAiFailureCategory;
	isolationTriages: readonly FailingTestIsolationTriage[];
	attribution: CommitOwnerAttribution | null;
	localTaskContext: TaskOwnershipExecutionContext | null;
	currentInstanceId?: string | null;
	unreproducedOrInfraReason?: string | null;
	workspaceStateUnavailableReason?: string | null;
}): {
	remediationAction: MonitorAiRemediationAction;
	remediationReason: string;
	taskMessageDispatchPlan: TaskMessageDispatchPlan | null;
} {
	const escalate = (remediationReason: string) => ({
		remediationAction: "escalate_to_user" as const,
		remediationReason,
		taskMessageDispatchPlan: null,
	});
	const autoFix = (remediationReason: string) => ({
		remediationAction: "auto_fix_in_isolated_worktree" as const,
		remediationReason,
		taskMessageDispatchPlan: null,
	});

	if (options.unreproducedOrInfraReason) return escalate(options.unreproducedOrInfraReason);
	if (options.workspaceStateUnavailableReason) {
		return escalate(
			`无法可靠读取本机工作区索引/归因/Stop 状态（${options.workspaceStateUnavailableReason}），按 fail-closed 暂停自动处置并上报用户`,
		);
	}
	if (options.failureCategory === "flake_or_cross_file_pollution") {
		const serialCandidates = options.isolationTriages
			.filter((item) => item.suggestMoveToSerialList)
			.map((item) => item.testFile);
		return escalate(
			serialCandidates.length > 0
				? `隔离复跑 0/2 失败，高度疑似并行跨文件污染；建议先将 ${serialCandidates.join(", ")} 移入 test/runtime-integration-serial-files.ts，不归咎原业务提交`
				: "隔离复跑未呈现 2/2 确定性失败（疑似环境抖动或偶发 flake），暂停归因并上报核查",
		);
	}

	const attributedTaskId = options.attribution?.attributedTaskId ?? null;
	const isCrossMachineRemoteOrigin =
		Boolean(options.attribution?.attributedInstanceId) &&
		(!options.currentInstanceId || options.attribution?.attributedInstanceId !== options.currentInstanceId);
	const effectiveLocalTask = isCrossMachineRemoteOrigin ? null : options.localTaskContext;

	if (effectiveLocalTask?.stopCheckUnavailable) {
		return escalate(
			`无法读取责任任务 ${effectiveLocalTask.taskId} 的权威 Stop 状态，按 fail-closed 暂停自动处置并上报用户`,
		);
	}
	if (effectiveLocalTask?.hasExplicitUserStop) {
		return escalate(`责任任务 ${effectiveLocalTask.taskId} 存在用户显式 Stop 约束，禁止自动绕过或回派，上报用户裁决`);
	}
	if (isShallowDeterministicFailureCategory(options.failureCategory)) {
		return autoFix(
			`命中选项 A 浅层确定性故障类别（${options.failureCategory}），由 Monitor AI 在独立修复 worktree 自修并复验推进水位`,
		);
	}
	if (isCrossMachineRemoteOrigin) {
		return escalate(
			`跨机来源任务（instance=${options.attribution?.attributedInstanceId}, task=${attributedTaskId}）引入深层回归且非本机实例拥有，上报用户决定跨机回派或接管修复`,
		);
	}
	if (!effectiveLocalTask) {
		return autoFix(
			attributedTaskId
				? `责任任务 ${attributedTaskId} 在本机无活跃卡片，按选项 A 由 Monitor AI 在独立修复 worktree 承接修复`
				: "未能关联到本机活跃任务卡，按选项 A 由 Monitor AI 在独立修复 worktree 承接调查与修复",
		);
	}
	const ownershipFence = resolveTaskPeerInstanceOwnershipTransferExecutionBlock(
		effectiveLocalTask.taskPeerInstanceOwnershipTransfer,
	);
	if (ownershipFence || effectiveLocalTask.columnId === "trash") {
		return autoFix(
			ownershipFence
				? `责任任务 ${effectiveLocalTask.taskId} 已受跨实例迁出/围栏约束（${ownershipFence.reasonCode}），按选项 A 由 Monitor AI 在独立修复 worktree 接手修复`
				: `责任任务 ${effectiveLocalTask.taskId} 已结案（Done），按选项 A 由 Monitor AI 在独立修复 worktree 接手修复`,
		);
	}
	if (effectiveLocalTask.isShelved || !ACTIVE_DISPATCHABLE_COLUMNS.has(effectiveLocalTask.columnId)) {
		return escalate(
			effectiveLocalTask.isShelved
				? `责任任务 ${effectiveLocalTask.taskId} 当前处于搁置（Shelved）状态，不自动唤醒回派，上报用户裁决`
				: `责任任务 ${effectiveLocalTask.taskId} 位于非活跃执行列（${effectiveLocalTask.columnId}），不自动回派，上报用户裁决`,
		);
	}

	const deterministicFiles = options.isolationTriages
		.filter((item) => item.verdict === "deterministic_regression")
		.map((item) => item.testFile);
	const reproCommand =
		deterministicFiles.length > 0
			? deterministicFiles[0]?.startsWith("web-ui/")
				? `npm run web:test -- ${deterministicFiles.map((f) => f.replace(/^web-ui\//u, "")).join(" ")}`
				: `npm run test:guarded -- ${deterministicFiles.join(" ")}`
			: "npm run check:task";
	const sampleExcerpt =
		options.isolationTriages.find((item) => item.verdict === "deterministic_regression" && item.sampleErrorExcerpt)
			?.sampleErrorExcerpt ??
		options.isolationTriages.find((item) => item.sampleErrorExcerpt)?.sampleErrorExcerpt ??
		"见列车运行日志";
	const prompt = [
		`【来自 Mainline Test Train Monitor AI 的深层回归回派（run=${options.runId}）】`,
		`- 失败主干提交：${options.targetCommitSha}`,
		`- 二分定位首坏提交：${options.firstBadCommitSha ?? "待确认"}（归因来源：${options.attribution?.source ?? "unknown"} / ${options.attribution?.matchedBy ?? (options.attribution?.source === "local_task_provenance" ? "部署影响声明" : "n/a")}）`,
		`- 2/2 确定性失败测试：${deterministicFiles.join(", ") || "见失败阶段日志"}`,
		`- 最小复现命令：\`${reproCommand}\``,
		"- 失败摘要：",
		"```",
		sampleExcerpt,
		"```",
		"请在当前任务 worktree 中修复上述回归并通过定向测试 + `npm run check:task` 后，按既有授权推进提交与同步。",
	].join("\n");

	return {
		remediationAction: "dispatch_back_to_active_task",
		remediationReason: `责任任务 ${effectiveLocalTask.taskId}（列=${effectiveLocalTask.columnId}）为本机活跃非 Stop 任务且属于深层业务回归，按选项 A 经 task message 回派原任务修复`,
		taskMessageDispatchPlan: {
			taskId: effectiveLocalTask.taskId,
			idempotencyKey: `mainline-train-regression-${options.runId}-${effectiveLocalTask.taskId}`,
			prompt,
		},
	};
}

export type PersistedProvenanceSnapshotReadResult =
	| { status: "loaded"; provenance: PersistedTaskProvenanceSnapshotForAttribution }
	| { status: "missing" }
	| { status: "corrupted"; errorMessage: string };

const persistedObservedCommitSchema = z.object({ commitSha: z.string(), stablePatchId: z.string().nullable() });
const persistedTaskProvenanceSnapshotSchema = z.object({
	tasks: z.record(
		z.string(),
		z.object({
			taskId: z.string().min(1),
			incarnations: z
				.array(z.object({ observedTaskCommits: z.array(persistedObservedCommitSchema).optional() }))
				.optional(),
			lastWorkspaceGitSnapshot: z
				.object({
					headCommit: z.string().optional(),
					taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead: z
						.array(persistedObservedCommitSchema)
						.optional(),
				})
				.nullable()
				.optional(),
		}),
	),
});

export async function readPersistedProvenanceSnapshotStrict(
	provenanceFilePath: string,
): Promise<PersistedProvenanceSnapshotReadResult> {
	if (!existsSync(provenanceFilePath)) return { status: "missing" };
	try {
		const parsed = persistedTaskProvenanceSnapshotSchema.safeParse(
			JSON.parse(await readFile(provenanceFilePath, "utf8")),
		);
		return parsed.success
			? { status: "loaded", provenance: parsed.data }
			: {
					status: "corrupted",
					errorMessage: `归因文件 ${provenanceFilePath} 结构校验失败：${parsed.error.issues[0]?.message ?? "invalid schema"}`,
				};
	} catch (error) {
		return {
			status: "corrupted",
			errorMessage: `归因文件 ${provenanceFilePath} 读取/解析失败：${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

export async function readPersistedProvenanceSnapshotFromPath(
	provenanceFilePath: string,
): Promise<PersistedTaskProvenanceSnapshotForAttribution | null> {
	const result = await readPersistedProvenanceSnapshotStrict(provenanceFilePath);
	return result.status === "loaded" ? result.provenance : null;
}

export async function triageAndAttributeMainlineFailure(options: {
	/** 仅随车自动归因传入，手动分析历史失败不占用原车身份。 */
	observedTrainId?: string;
	repositoryPath: string;
	isolatedWorktreePath: string;
	runRecord: MainlineTrainRunRecord;
	provenance?: PersistedTaskProvenanceSnapshotForAttribution | null;
	resolveLocalTaskContext?: (taskId: string) => Promise<TaskOwnershipExecutionContext | null>;
	currentInstanceId?: string | null;
	currentWorkspaceId?: string | null;
	workspaceStateUnavailableReason?: string | null;
	isolatedRunner?: IsolatedTestFileRunner;
	stageBisectRunner?: StageBisectProbeRunner;
	stateRootDirectory?: string;
	env?: NodeJS.ProcessEnv;
}): Promise<{ report: MonitorAiTriageAndAttributionReport; reportPath: string }> {
	if (options.runRecord.status !== "failed") {
		throw new Error(`列车记录 ${options.runRecord.runId} 状态为 ${options.runRecord.status}，非失败运行无需排抖归因`);
	}

	const repositoryPath = resolve(options.repositoryPath);
	resetIsolatedWorktreeToCommit(options.isolatedWorktreePath, options.runRecord.targetCommitSha, options.env);

	const failedStageOutcome = options.runRecord.stages.find((stage) => stage.status === "failed") ?? null;
	const probeEnv = options.observedTrainId
		? { ...TRAIN_CHILD_ENV, KANBAN_OBSERVED_TRAIN_ID: options.observedTrainId, KANBAN_TEST_STAGE: "triage" }
		: TRAIN_CHILD_ENV;
	const isolatedRunner = options.isolatedRunner ?? isolatedRunnerForTrain(options.runRecord, probeEnv);
	const isolationTriages =
		options.runRecord.failingTestFiles.length > 0
			? await triageFailingTestFilesTwoOfTwo({
					worktreePath: options.isolatedWorktreePath,
					failingTestFiles: options.runRecord.failingTestFiles,
					isolatedRunner,
				})
			: [];

	const allIsolatedNonDeterministic =
		isolationTriages.length > 0 && isolationTriages.every((item) => item.verdict !== "deterministic_regression");
	const deterministicTests = isolationTriages
		.filter((item) => item.verdict === "deterministic_regression")
		.map((item) => item.testFile);
	const firstDeterministicTest = deterministicTests[0] ?? null;

	let firstBadCommitSha: string | null = null;
	let bisectSteps: Array<{ commitSha: string; passed: boolean }> = [];
	let unreproducedOrInfraReason: string | null = null;
	let attributionTestFile: string | null = null;
	const baselineExcludedTestFiles = new Set<string>();

	const stageExitedBySignal =
		failedStageOutcome !== null && (failedStageOutcome.exitCode < 0 || failedStageOutcome.exitCode >= 128);
	const stageHasNoFileLevelEvidence =
		failedStageOutcome !== null &&
		(failedStageOutcome.stage === "root-tests" || failedStageOutcome.stage === "web:test") &&
		options.runRecord.failingTestFiles.length === 0;

	if (stageExitedBySignal) {
		unreproducedOrInfraReason = `失败阶段 ${failedStageOutcome.stage} 因信号/异常终止（exitCode=${failedStageOutcome.exitCode}），保留归因未知并上报用户`;
	} else if (stageHasNoFileLevelEvidence) {
		unreproducedOrInfraReason = `测试阶段 ${failedStageOutcome.stage} 未产出文件级失败报告（疑似 canary、依赖启动失败或 worker 崩溃），保留归因未知并暂停自动处置`;
	} else if (isolationTriages.some((item) => item.hadInfraOrSignalFailure) && !firstDeterministicTest) {
		unreproducedOrInfraReason = "隔离复跑遇到信号终止或基础设施故障，保留归因未知并暂停自动处置";
	} else if (!allIsolatedNonDeterministic) {
		if (deterministicTests.length > 0) {
			const baselineSha = options.runRecord.previousWatermarkCommitSha;

			// 与静态阶段失败对称：缺少独立且位于目标提交祖先链上的前序绿基线时，无法证明失败由本次提交引入，直接保留未知。
			if (!baselineSha || baselineSha === options.runRecord.targetCommitSha) {
				unreproducedOrInfraReason =
					"测试阶段缺少独立于目标提交的可比较前序绿基线，无法确认该失败由本次提交引入，保留归因未知并暂停自动处置";
			} else {
				const ancestry = checkCommitAncestry(
					repositoryPath,
					baselineSha,
					options.runRecord.targetCommitSha,
					options.env,
				);
				if (ancestry === "not_ancestor") {
					unreproducedOrInfraReason = `前序绿基线 ${baselineSha.slice(0, 7)} 已不是目标提交 ${options.runRecord.targetCommitSha.slice(0, 7)} 的祖先（疑似历史改写或分支分叉），无法可靠归因单提交，保留归因未知并暂停自动处置`;
				} else if (ancestry === "unreadable") {
					unreproducedOrInfraReason = `前序绿基线 ${baselineSha.slice(0, 7)} 在当前仓库不可检出（疑似历史重写或对象清理），无法完成基线复核，保留归因未知并暂停自动处置`;
				} else {
					const baselineVerifiedRegressionTests: string[] = [];
					const baselineFailedFiles: string[] = [];
					let baselineHitInfra = false;
					let baselineCheckoutFailedReason: string | null = null;
					try {
						try {
							resetIsolatedWorktreeToCommit(options.isolatedWorktreePath, baselineSha, options.env);
						} catch (error) {
							baselineCheckoutFailedReason = error instanceof Error ? error.message : String(error);
						}
						if (!baselineCheckoutFailedReason) {
							for (const candidateTestFile of deterministicTests) {
								if (!existsSync(join(options.isolatedWorktreePath, candidateTestFile))) {
									baselineVerifiedRegressionTests.push(candidateTestFile);
									continue;
								}
								const baselineOutcome = await isolatedRunner({
									worktreePath: options.isolatedWorktreePath,
									testFile: candidateTestFile,
									attemptNumber: 1,
									commitSha: baselineSha,
								});
								if (baselineOutcome.infraOrSignalFailure) {
									// 任一基线探针遇到信号或基础设施异常即刻 fail-closed 中止，绝不绕过继续归因或派单。
									baselineHitInfra = true;
									baselineFailedFiles.push(candidateTestFile);
									break;
								}
								if (baselineOutcome.passed) {
									baselineVerifiedRegressionTests.push(candidateTestFile);
								} else {
									baselineFailedFiles.push(candidateTestFile);
									baselineExcludedTestFiles.add(candidateTestFile);
								}
							}
						}
					} finally {
						resetIsolatedWorktreeToCommit(
							options.isolatedWorktreePath,
							options.runRecord.targetCommitSha,
							options.env,
						);
					}

					if (baselineCheckoutFailedReason) {
						unreproducedOrInfraReason = `前序绿基线 ${baselineSha.slice(0, 7)} 在当前仓库不可检出（疑似历史重写或对象清理：${baselineCheckoutFailedReason.split("\n")[0]}），无法完成基线复核，保留归因未知并暂停自动处置`;
					} else if (baselineHitInfra) {
						unreproducedOrInfraReason = `前序绿基线 ${baselineSha.slice(0, 7)} 复核测试探针时命中信号或基础设施异常（${baselineFailedFiles.join(", ")}），保留归因未知并暂停自动处置`;
					} else if (baselineVerifiedRegressionTests.length === 0) {
						unreproducedOrInfraReason = `前序绿基线 ${baselineSha.slice(0, 7)} 同样无法通过确定性失败测试（${baselineFailedFiles.join(", ")}；疑似宿主环境/QoS/依赖变化或既有问题），保留归因未知并暂停自动处置`;
					} else {
						attributionTestFile = baselineVerifiedRegressionTests[0] ?? null;
					}
				}
			}

			if (attributionTestFile) {
				if (options.runRecord.batchedCommitShas.length > 1) {
					const bisectResult = await bisectFirstBadCommitInIsolatedWorktree({
						isolatedWorktreePath: options.isolatedWorktreePath,
						batchedCommitShas: options.runRecord.batchedCommitShas,
						failingTestFile: attributionTestFile,
						isolatedRunner,
						env: options.env,
					});
					bisectSteps = bisectResult.steps;
					if (bisectResult.abortedByInfraOrSignal) {
						unreproducedOrInfraReason =
							"测试文件多提交二分过程中遇到信号终止或基础设施故障，保留归因未知并暂停自动处置";
					} else {
						firstBadCommitSha = bisectResult.firstBadCommitSha;
					}
				} else {
					firstBadCommitSha = options.runRecord.batchedCommitShas[0] ?? options.runRecord.targetCommitSha;
				}
			}
		} else if (failedStageOutcome) {
			const stageProbeRunner: StageBisectProbeRunner =
				options.stageBisectRunner ?? ((input) => defaultStageBisectProbeRunner(input, probeEnv));
			const targetRepro = await stageProbeRunner({
				worktreePath: options.isolatedWorktreePath,
				stage: failedStageOutcome.stage,
				commitSha: options.runRecord.targetCommitSha,
			});
			if (targetRepro.passed) {
				unreproducedOrInfraReason = `阶段 ${failedStageOutcome.stage} 在目标提交 ${options.runRecord.targetCommitSha.slice(0, 7)} 上未能复现失败（疑似瞬时抖动或环境中断），保留归因未知并上报核查`;
			} else if (targetRepro.infraOrSignalFailure) {
				unreproducedOrInfraReason = `阶段 ${failedStageOutcome.stage} 复现时命中信号或基础设施异常，保留归因未知并暂停自动处置`;
			} else if (
				!options.runRecord.previousWatermarkCommitSha ||
				options.runRecord.previousWatermarkCommitSha === options.runRecord.targetCommitSha
			) {
				unreproducedOrInfraReason = `阶段 ${failedStageOutcome.stage} 缺少独立于目标提交的可比较前序绿基线，无法确认该失败由本次提交引入，保留归因未知并暂停自动处置`;
			} else {
				const stageBaselineSha = options.runRecord.previousWatermarkCommitSha;
				const stageAncestry = checkCommitAncestry(
					repositoryPath,
					stageBaselineSha,
					options.runRecord.targetCommitSha,
					options.env,
				);
				let baselineGreen = true;
				if (stageAncestry === "not_ancestor") {
					baselineGreen = false;
					unreproducedOrInfraReason = `前序绿基线 ${stageBaselineSha.slice(0, 7)} 已不是目标提交 ${options.runRecord.targetCommitSha.slice(0, 7)} 的祖先（疑似历史改写或分支分叉），无法可靠归因 ${failedStageOutcome.stage} 单提交，保留归因未知并暂停自动处置`;
				} else if (stageAncestry === "unreadable") {
					baselineGreen = false;
					unreproducedOrInfraReason = `前序绿基线 ${stageBaselineSha.slice(0, 7)} 在当前仓库不可检出（疑似历史重写或对象清理），无法完成 ${failedStageOutcome.stage} 基线复核，保留归因未知并暂停自动处置`;
				} else {
					try {
						let baselineCheckoutFailedReason: string | null = null;
						try {
							resetIsolatedWorktreeToCommit(options.isolatedWorktreePath, stageBaselineSha, options.env);
						} catch (error) {
							baselineCheckoutFailedReason = error instanceof Error ? error.message : String(error);
						}
						if (baselineCheckoutFailedReason) {
							baselineGreen = false;
							unreproducedOrInfraReason = `前序绿基线 ${stageBaselineSha.slice(0, 7)} 在当前仓库不可检出（疑似历史重写或对象清理：${baselineCheckoutFailedReason.split("\n")[0]}），无法完成 ${failedStageOutcome.stage} 基线复核，保留归因未知并暂停自动处置`;
						} else {
							const baselineProbe = await stageProbeRunner({
								worktreePath: options.isolatedWorktreePath,
								stage: failedStageOutcome.stage,
								commitSha: stageBaselineSha,
							});
							if (!baselineProbe.passed || baselineProbe.infraOrSignalFailure) {
								baselineGreen = false;
								unreproducedOrInfraReason = `前序绿基线 ${stageBaselineSha.slice(0, 7)} 同样无法通过 ${failedStageOutcome.stage} 探针（疑似环境变化或已有问题），保留归因未知并暂停自动处置`;
							}
						}
					} finally {
						resetIsolatedWorktreeToCommit(
							options.isolatedWorktreePath,
							options.runRecord.targetCommitSha,
							options.env,
						);
					}
				}
				if (baselineGreen) {
					if (options.runRecord.batchedCommitShas.length > 1) {
						const stageBisect = await bisectFirstBadCommitByStageCommand({
							isolatedWorktreePath: options.isolatedWorktreePath,
							batchedCommitShas: options.runRecord.batchedCommitShas,
							stage: failedStageOutcome.stage,
							stageProbeRunner,
							env: options.env,
						});
						bisectSteps = stageBisect.steps;
						if (stageBisect.abortedByInfraOrSignal) {
							unreproducedOrInfraReason = `阶段 ${failedStageOutcome.stage} 多提交二分探针遇到信号或基础设施异常，保留归因未知并暂停自动处置`;
						} else {
							firstBadCommitSha = stageBisect.firstBadCommitSha;
						}
					} else {
						firstBadCommitSha = options.runRecord.batchedCommitShas[0] ?? options.runRecord.targetCommitSha;
					}
				}
			}
		}
	}

	const deployImpactEvidence = firstBadCommitSha
		? await collectDeployImpactEvidenceIntroducedByCommit({
				repositoryPath,
				commitSha: firstBadCommitSha,
				env: options.env,
			})
		: null;
	const attribution =
		firstBadCommitSha && deployImpactEvidence
			? attributeCommitByDeployImpactEvidence(
					attributeCommitToKanbanTask({
						repositoryPath,
						commitSha: firstBadCommitSha,
						provenance: options.provenance,
						env: options.env,
					}),
					deployImpactEvidence,
					{ instanceId: options.currentInstanceId, workspaceId: options.currentWorkspaceId },
				)
			: null;
	const badCommitChangedFiles = firstBadCommitSha
		? runGit(
				repositoryPath,
				[
					"diff-tree",
					"--no-commit-id",
					"--name-only",
					"-r",
					"-z",
					"-m",
					"--first-parent",
					"--root",
					firstBadCommitSha,
				],
				options.env,
			)
				.split("\0")
				.map((entry) => entry.trim())
				.filter(Boolean)
		: [];
	// 被基线复核排除的既有/环境失败仅保留在报告原始排抖列表中供审计，不参与本次归因的故障分类与任务回派。
	const attributionIsolationTriages =
		baselineExcludedTestFiles.size > 0
			? isolationTriages.filter((item) => !baselineExcludedTestFiles.has(item.testFile))
			: isolationTriages;
	const primaryAttributionErrorExcerpt =
		(attributionTestFile
			? attributionIsolationTriages.find((item) => item.testFile === attributionTestFile)?.sampleErrorExcerpt
			: null) ??
		attributionIsolationTriages.find((item) => item.verdict === "deterministic_regression" && item.sampleErrorExcerpt)
			?.sampleErrorExcerpt ??
		attributionIsolationTriages.find((item) => item.sampleErrorExcerpt)?.sampleErrorExcerpt ??
		failedStageOutcome?.errorSummary ??
		null;
	const failureCategory = unreproducedOrInfraReason
		? "flake_or_cross_file_pollution"
		: classifyMonitorAiFailureCategory({
				failedStage: failedStageOutcome?.stage ?? null,
				errorExcerpt: primaryAttributionErrorExcerpt,
				isolationTriages: attributionIsolationTriages,
				badCommitChangedFiles,
			});

	const belongsToDifferentInstance =
		Boolean(attribution?.attributedInstanceId) &&
		(!options.currentInstanceId || attribution?.attributedInstanceId !== options.currentInstanceId);
	const belongsToDifferentWorkspace =
		Boolean(attribution?.attributedWorkspaceId) &&
		Boolean(options.currentWorkspaceId) &&
		attribution?.attributedWorkspaceId !== options.currentWorkspaceId;
	const localTaskContext =
		attribution?.attributedTaskId &&
		!belongsToDifferentInstance &&
		!belongsToDifferentWorkspace &&
		options.resolveLocalTaskContext
			? await options.resolveLocalTaskContext(attribution.attributedTaskId)
			: null;

	const decision = classifyMonitorAiRemediationAction({
		runId: options.runRecord.runId,
		targetCommitSha: options.runRecord.targetCommitSha,
		firstBadCommitSha,
		failureCategory,
		isolationTriages: attributionIsolationTriages,
		attribution,
		localTaskContext,
		currentInstanceId: options.currentInstanceId,
		unreproducedOrInfraReason,
		workspaceStateUnavailableReason: options.workspaceStateUnavailableReason,
	});

	const report = monitorAiTriageAndAttributionReportSchema.parse({
		schemaVersion: 1,
		runId: options.runRecord.runId,
		targetCommitSha: options.runRecord.targetCommitSha,
		previousWatermarkCommitSha: options.runRecord.previousWatermarkCommitSha,
		batchedCommitShas: options.runRecord.batchedCommitShas,
		isolationTriages,
		firstBadCommitSha,
		bisectSteps,
		attribution,
		failureCategory,
		remediationAction: decision.remediationAction,
		remediationReason: decision.remediationReason,
		taskMessageDispatchPlan: decision.taskMessageDispatchPlan,
		createdAtIso: new Date().toISOString(),
	});

	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({
		gitCommonDirectory: resolveGitCommonDirectory(repositoryPath, options.env),
		stateRootDirectory: options.stateRootDirectory,
		env: options.env,
	});
	const reportPath = join(
		repoStateDir,
		"triage",
		`${options.runRecord.runId.replace(/[^a-zA-Z0-9._-]/gu, "_")}.triage.json`,
	);
	await writeJsonAtomically(reportPath, report);
	// v1 严格报告只有整趟的首坏提交。另存真正参与基线核对和二分的文件，避免将同趟的
	// 其他 2/2 文件也算作该提交引入的独立回归。观察缺失不能改变归因或派修。
	if (isolationTriages.length) {
		await writeJsonAtomically(`${reportPath}.selection.json`, {
			schemaVersion: 1,
			runId: report.runId,
			target: report.targetCommitSha,
			createdAtIso: report.createdAtIso,
			firstBadCommitSha,
			attributionTestFile: firstBadCommitSha ? attributionTestFile : null,
			baselineExcludedTestFiles: [...baselineExcludedTestFiles],
		}).catch(() => {});
	}
	if (deployImpactEvidence) await writeTriageDeployImpactEvidence(reportPath, deployImpactEvidence);
	return { report, reportPath };
}
