import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { RUNTIME_INTEGRATION_SERIAL_FILES } from "../../test/runtime-integration-serial-files";
import {
	HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR,
	HOST_TEST_LOW_PRIORITY_ENV_VAR,
} from "../../test/utilities/host-test-resource-concurrency-gate";
import type { RuntimeTaskPeerInstanceOwnershipTransfer } from "../core/peer-task-claim-contract";
import { resolveTaskPeerInstanceOwnershipTransferExecutionBlock } from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { resolveGitCommonDirectory } from "../validation-cache/shared-validation-receipt-store";
import {
	type MainlineTrainRunRecord,
	type MainlineTrainStageName,
	resolveMainlineTestTrainRepoStateDirectory,
} from "./mainline-test-train-watermark-store";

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
	/** 当无法读取权威 Stop 账本或工作区状态时为 true，必须 fail-closed 上报用户 */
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

export type IsolatedTestFileRunner = (input: {
	worktreePath: string;
	testFile: string;
	attemptNumber: number;
	commitSha?: string;
}) => Promise<{ passed: boolean; errorExcerpt: string | null; infraOrSignalFailure?: boolean }>;

export type StageBisectProbeRunner = (input: {
	worktreePath: string;
	stage: MainlineTrainStageName;
	commitSha: string;
}) => Promise<{ passed: boolean; errorExcerpt: string | null; infraOrSignalFailure?: boolean }>;

function createCleanGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const sourceEnv = env ?? process.env;
	const clean: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(sourceEnv)) {
		if (!key.toUpperCase().startsWith("GIT_")) {
			clean[key] = value;
		}
	}
	clean.GIT_OPTIONAL_LOCKS = "0";
	clean.GIT_CONFIG_NOSYSTEM = "1";
	clean.GIT_TERMINAL_PROMPT = "0";
	return clean;
}

function runGit(repositoryPath: string, args: readonly string[], env?: NodeJS.ProcessEnv): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repositoryPath, ...args], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		env: createCleanGitEnv(env),
	});
}

function resetIsolatedWorktreeToCommit(isolatedWorktreePath: string, commitSha: string, env?: NodeJS.ProcessEnv): void {
	runGit(isolatedWorktreePath, ["checkout", "--detach", "--force", commitSha], env);
	runGit(
		isolatedWorktreePath,
		["clean", "-fdx", "-e", "node_modules", "-e", "web-ui/node_modules", "-e", "packages/desktop/node_modules"],
		env,
	);
}

export function parseKanbanOriginTrailersFromCommitMessage(commitMessage: string): CrossMachineKanbanOriginTrailer {
	let originInstanceId: string | null = null;
	let originWorkspaceId: string | null = null;
	let originTaskId: string | null = null;

	for (const rawLine of commitMessage.split(/\r?\n/u)) {
		const line = rawLine.trim();
		const match = /^Kanban-Origin-(Instance-Id|Workspace-Id|Task-Id)\s*:\s*(.+)$/iu.exec(line);
		if (!match) continue;
		const key = match[1]?.toLowerCase();
		const value = match[2]?.trim() || null;
		if (!value) continue;
		if (key === "instance-id") originInstanceId = value;
		else if (key === "workspace-id") originWorkspaceId = value;
		else if (key === "task-id") originTaskId = value;
	}

	return {
		originInstanceId,
		originWorkspaceId,
		originTaskId,
	};
}

export function computeCommitStablePatchId(
	repositoryPath: string,
	commitSha: string,
	env?: NodeJS.ProcessEnv,
): string | null {
	try {
		const diffText = runGit(repositoryPath, ["show", "--format=", "--no-ext-diff", "--no-renames", commitSha], env);
		if (!diffText.trim()) return null;
		const patchIdResult = spawnSync("git", ["patch-id", "--stable"], {
			input: diffText,
			encoding: "utf8",
			env: createCleanGitEnv(env),
		});
		if (patchIdResult.status !== 0) return null;
		const firstToken = patchIdResult.stdout.trim().split(/\s+/u)[0];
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

	// 1. 最高优先级：跨机/跨实例显式 Kanban-Origin-* commit trailer
	const trailers = parseKanbanOriginTrailersFromCommitMessage(fullBody);
	if (trailers.originTaskId) {
		return {
			commitSha: options.commitSha,
			subject: subject.trim(),
			authorName: authorName.trim(),
			authorEmail: authorEmail.trim(),
			source: "kanban_origin_trailer",
			attributedTaskId: trailers.originTaskId,
			attributedInstanceId: trailers.originInstanceId,
			attributedWorkspaceId: trailers.originWorkspaceId,
			matchedBy: "trailer",
		};
	}

	// 2. 其次：本机 task-commit-integration-provenance（仅匹配任务自有提交集合：先精确 SHA，再 stablePatchId；
	// 严禁按 lastWorkspaceGitSnapshot.headCommit 匹配，避免把刚吸收 main 的无辜任务误当提交作者）
	const tasksRecord = options.provenance?.tasks;
	if (tasksRecord && typeof tasksRecord === "object") {
		const sortedEntries = Object.entries(tasksRecord).sort(([left], [right]) => left.localeCompare(right));
		for (const [taskId, entry] of sortedEntries) {
			const ownedCommits = [
				...(entry.incarnations ?? []).flatMap((inc) => inc.observedTaskCommits ?? []),
				...(entry.lastWorkspaceGitSnapshot?.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead ?? []),
			];
			if (ownedCommits.some((item) => item.commitSha === options.commitSha)) {
				return {
					commitSha: options.commitSha,
					subject: subject.trim(),
					authorName: authorName.trim(),
					authorEmail: authorEmail.trim(),
					source: "local_task_provenance",
					attributedTaskId: entry.taskId || taskId,
					attributedInstanceId: null,
					attributedWorkspaceId: null,
					matchedBy: "exact_commit_sha",
				};
			}
		}

		const targetPatchId = computeCommitStablePatchId(options.repositoryPath, options.commitSha, options.env);
		if (targetPatchId) {
			for (const [taskId, entry] of sortedEntries) {
				const ownedCommits = [
					...(entry.incarnations ?? []).flatMap((inc) => inc.observedTaskCommits ?? []),
					...(entry.lastWorkspaceGitSnapshot?.taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead ?? []),
				];
				if (ownedCommits.some((item) => item.stablePatchId && item.stablePatchId === targetPatchId)) {
					return {
						commitSha: options.commitSha,
						subject: subject.trim(),
						authorName: authorName.trim(),
						authorEmail: authorEmail.trim(),
						source: "local_task_provenance",
						attributedTaskId: entry.taskId || taskId,
						attributedInstanceId: null,
						attributedWorkspaceId: null,
						matchedBy: "stable_patch_id",
					};
				}
			}
		}
	}

	return {
		commitSha: options.commitSha,
		subject: subject.trim(),
		authorName: authorName.trim(),
		authorEmail: authorEmail.trim(),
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
		const child = spawn(command, args, {
			cwd,
			env: {
				...process.env,
				...envOverrides,
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", (error) => {
			// spawn 级异常（如 ENOENT）不抛未捕获错误，按基础设施故障返回以便生成结构化上报报告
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

async function defaultIsolatedTestRunner(input: {
	worktreePath: string;
	testFile: string;
	attemptNumber: number;
}): Promise<{ passed: boolean; errorExcerpt: string | null; infraOrSignalFailure?: boolean }> {
	const normalized = input.testFile.replaceAll("\\", "/");
	const envOverrides: NodeJS.ProcessEnv = {
		[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1",
		[HOST_TEST_LOW_PRIORITY_ENV_VAR]: "1",
	};
	if (normalized.startsWith("web-ui/")) {
		return runProcessCollectingOutput(
			"npm",
			["run", "web:test", "--", normalized.slice("web-ui/".length)],
			input.worktreePath,
			envOverrides,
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
		envOverrides,
	);
}

async function defaultStageBisectProbeRunner(input: {
	worktreePath: string;
	stage: MainlineTrainStageName;
	commitSha: string;
}): Promise<{ passed: boolean; errorExcerpt: string | null; infraOrSignalFailure?: boolean }> {
	const envOverrides: NodeJS.ProcessEnv = {
		[HOST_TEST_ALLOW_FULL_SUITE_ENV_VAR]: "1",
		[HOST_TEST_LOW_PRIORITY_ENV_VAR]: "1",
	};
	const scriptName =
		input.stage === "typecheck"
			? "typecheck"
			: input.stage === "web:typecheck"
				? "web:typecheck"
				: input.stage === "lint"
					? "lint"
					: input.stage === "web:test"
						? "web:test:full"
						: "test:full";
	return runProcessCollectingOutput("npm", ["run", scriptName], input.worktreePath, envOverrides);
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
			const outcome = await runner({
				worktreePath: options.worktreePath,
				testFile,
				attemptNumber,
			});
			if (outcome.infraOrSignalFailure) {
				hadInfraOrSignalFailure = true;
			}
			if (!outcome.passed) {
				failureCount += 1;
				if (!sampleErrorExcerpt && outcome.errorExcerpt) {
					sampleErrorExcerpt = outcome.errorExcerpt;
				}
			}
		}

		// 隔离复跑遇到信号终止或基础设施故障，严禁按 2/2 确定性回归归因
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

/**
 * 在隔离只读 worktree 上对合批主干提交序列做确定性二分定位（oldest -> newest），找出首个引入确定性失败的提交。
 * 若待测文件在历史中点尚不存在（批次后段新增的测试文件），视为该提交上未触发此回归（passed）并向右收敛，避免错怪早期无辜提交。
 */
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
	const commits = options.batchedCommitShas;
	if (commits.length === 0) {
		return { firstBadCommitSha: null, steps: [], abortedByInfraOrSignal: false };
	}
	if (commits.length === 1) {
		return { firstBadCommitSha: commits[0] ?? null, steps: [], abortedByInfraOrSignal: false };
	}

	const runner = options.isolatedRunner ?? defaultIsolatedTestRunner;
	const checkDiskExistence = options.requireExistingTestFileOnDisk ?? true;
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
			if (checkDiskExistence && !existsSync(join(options.isolatedWorktreePath, options.failingTestFile))) {
				steps.push({ commitSha: candidateSha, passed: true });
				low = mid + 1;
				continue;
			}
			const runOutcome = await runner({
				worktreePath: options.isolatedWorktreePath,
				testFile: options.failingTestFile,
				attemptNumber: 1,
				commitSha: candidateSha,
			});
			if (runOutcome.infraOrSignalFailure) {
				steps.push({ commitSha: candidateSha, passed: false });
				return { firstBadCommitSha: null, steps, abortedByInfraOrSignal: true };
			}
			steps.push({ commitSha: candidateSha, passed: runOutcome.passed });
			if (runOutcome.passed) {
				low = mid + 1;
			} else {
				high = mid;
			}
		}
		return {
			firstBadCommitSha: commits[low] ?? null,
			steps,
			abortedByInfraOrSignal: false,
		};
	} finally {
		resetIsolatedWorktreeToCommit(options.isolatedWorktreePath, originalHead, options.env);
	}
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
	const commits = options.batchedCommitShas;
	if (commits.length === 0) return { firstBadCommitSha: null, steps: [], abortedByInfraOrSignal: false };
	if (commits.length === 1) return { firstBadCommitSha: commits[0] ?? null, steps: [], abortedByInfraOrSignal: false };

	const runner = options.stageProbeRunner ?? defaultStageBisectProbeRunner;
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
			const outcome = await runner({
				worktreePath: options.isolatedWorktreePath,
				stage: options.stage,
				commitSha: candidateSha,
			});
			if (outcome.infraOrSignalFailure) {
				steps.push({ commitSha: candidateSha, passed: false });
				return { firstBadCommitSha: null, steps, abortedByInfraOrSignal: true };
			}
			steps.push({ commitSha: candidateSha, passed: outcome.passed });
			if (outcome.passed) {
				low = mid + 1;
			} else {
				high = mid;
			}
		}
		return { firstBadCommitSha: commits[low] ?? null, steps, abortedByInfraOrSignal: false };
	} finally {
		resetIsolatedWorktreeToCommit(options.isolatedWorktreePath, originalHead, options.env);
	}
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
	if (options.failedStage === "typecheck" || options.failedStage === "web:typecheck") {
		return "typecheck_error";
	}
	if (options.failedStage === "lint") {
		return "biome_lint_or_format";
	}
	const excerpt = options.errorExcerpt ?? "";
	if (
		/Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve import|has no exported member|does not provide an export named/iu.test(
			excerpt,
		)
	) {
		return "missing_or_renamed_import";
	}
	if (/error TS\d{4}:/u.test(excerpt)) {
		return "typecheck_error";
	}
	const changedFiles = options.badCommitChangedFiles ?? [];
	const allChangedAreTestsOrFixtures =
		changedFiles.length > 0 &&
		changedFiles.every(
			(file) =>
				file.startsWith("test/") ||
				file.includes(".test.") ||
				file.includes(".spec.") ||
				file.includes("__snapshots__"),
		);
	if (allChangedAreTestsOrFixtures) {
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
 * 选项 A 边界裁决：
 * - 0/2 或 1/2 疑似抖动/跨文件污染 → 上报用户（附迁入 serial 清单建议，绝不误伤无辜原卡）；
 * - 显式 Stop 的责任卡（无论浅层或深层）→ 优先上报用户，严禁绕过 Stop；
 * - 浅层确定性冲突（类型/格式/导入/小测试 fixture 漂移）→ Monitor AI 在独立修复 worktree 自修；
 * - 跨机远端深层回归无本机活跃副本 → 上报用户；
 * - 责任原卡已 Done、已跨机迁出围栏或无本机活跃卡 → Monitor AI 在独立修复 worktree 自修；
 * - 责任原卡处于 Shelved 或 backlog → 上报用户（不向未启动或已搁置卡投递）；
 * - 本机活跃非 Stop、非 Shelved 原卡（in_progress/review/validation）的深层业务回归 → 回派原任务修复。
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
	if (options.unreproducedOrInfraReason) {
		return {
			remediationAction: "escalate_to_user",
			remediationReason: options.unreproducedOrInfraReason,
			taskMessageDispatchPlan: null,
		};
	}
	if (options.workspaceStateUnavailableReason) {
		return {
			remediationAction: "escalate_to_user",
			remediationReason: `无法可靠读取本机工作区索引/归因/Stop 状态（${options.workspaceStateUnavailableReason}），按 fail-closed 暂停自动处置并上报用户`,
			taskMessageDispatchPlan: null,
		};
	}

	if (options.failureCategory === "flake_or_cross_file_pollution") {
		const serialCandidates = options.isolationTriages
			.filter((item) => item.suggestMoveToSerialList)
			.map((item) => item.testFile);
		return {
			remediationAction: "escalate_to_user",
			remediationReason:
				serialCandidates.length > 0
					? `隔离复跑 0/2 失败，高度疑似并行跨文件污染；建议先将 ${serialCandidates.join(", ")} 移入 test/runtime-integration-serial-files.ts，不归咎原业务提交`
					: "隔离复跑未呈现 2/2 确定性失败（疑似环境抖动或偶发 flake），暂停归因并上报核查",
			taskMessageDispatchPlan: null,
		};
	}

	const attributedTaskId = options.attribution?.attributedTaskId ?? null;
	const hasExplicitRemoteInstanceId = Boolean(options.attribution?.attributedInstanceId);
	const isCrossMachineRemoteOrigin =
		hasExplicitRemoteInstanceId &&
		(!options.currentInstanceId || options.attribution?.attributedInstanceId !== options.currentInstanceId);

	// 跨机来源不匹配本机实例时，忽略可能同号的 localTaskContext，防跨机任务 ID 碰撞误派
	const effectiveLocalTask = isCrossMachineRemoteOrigin ? null : options.localTaskContext;

	if (effectiveLocalTask?.stopCheckUnavailable) {
		return {
			remediationAction: "escalate_to_user",
			remediationReason: `无法读取责任任务 ${effectiveLocalTask.taskId} 的权威 Stop 状态，按 fail-closed 暂停自动处置并上报用户`,
			taskMessageDispatchPlan: null,
		};
	}

	if (effectiveLocalTask?.hasExplicitUserStop) {
		return {
			remediationAction: "escalate_to_user",
			remediationReason: `责任任务 ${effectiveLocalTask.taskId} 存在用户显式 Stop 约束，禁止自动绕过或回派，上报用户裁决`,
			taskMessageDispatchPlan: null,
		};
	}

	if (isShallowDeterministicFailureCategory(options.failureCategory)) {
		return {
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: `命中选项 A 浅层确定性故障类别（${options.failureCategory}），由 Monitor AI 在独立修复 worktree 自修并复验推进水位`,
			taskMessageDispatchPlan: null,
		};
	}

	if (isCrossMachineRemoteOrigin) {
		return {
			remediationAction: "escalate_to_user",
			remediationReason: `跨机来源任务（instance=${options.attribution?.attributedInstanceId}, task=${attributedTaskId}）引入深层回归且非本机实例拥有，上报用户决定跨机回派或接管修复`,
			taskMessageDispatchPlan: null,
		};
	}

	if (!effectiveLocalTask) {
		return {
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: attributedTaskId
				? `责任任务 ${attributedTaskId} 在本机无活跃卡片，按选项 A 由 Monitor AI 在独立修复 worktree 承接修复`
				: "未能关联到本机活跃任务卡，按选项 A 由 Monitor AI 在独立修复 worktree 承接调查与修复",
			taskMessageDispatchPlan: null,
		};
	}

	const ownershipFence = resolveTaskPeerInstanceOwnershipTransferExecutionBlock(
		effectiveLocalTask.taskPeerInstanceOwnershipTransfer,
	);
	if (ownershipFence || effectiveLocalTask.columnId === "trash") {
		return {
			remediationAction: "auto_fix_in_isolated_worktree",
			remediationReason: ownershipFence
				? `责任任务 ${effectiveLocalTask.taskId} 已受跨实例迁出/围栏约束（${ownershipFence.reasonCode}），按选项 A 由 Monitor AI 在独立修复 worktree 接手修复`
				: `责任任务 ${effectiveLocalTask.taskId} 已结案（Done），按选项 A 由 Monitor AI 在独立修复 worktree 接手修复`,
			taskMessageDispatchPlan: null,
		};
	}

	if (effectiveLocalTask.isShelved || !ACTIVE_DISPATCHABLE_COLUMNS.has(effectiveLocalTask.columnId)) {
		return {
			remediationAction: "escalate_to_user",
			remediationReason: effectiveLocalTask.isShelved
				? `责任任务 ${effectiveLocalTask.taskId} 当前处于搁置（Shelved）状态，不自动唤醒回派，上报用户裁决`
				: `责任任务 ${effectiveLocalTask.taskId} 位于非活跃执行列（${effectiveLocalTask.columnId}），不自动回派，上报用户裁决`,
			taskMessageDispatchPlan: null,
		};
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
		options.isolationTriages.find((item) => item.sampleErrorExcerpt)?.sampleErrorExcerpt ?? "见列车运行日志";
	const prompt = [
		`【来自 Mainline Test Train Monitor AI 的深层回归回派（run=${options.runId}）】`,
		`- 失败主干提交：${options.targetCommitSha}`,
		`- 二分定位首坏提交：${options.firstBadCommitSha ?? "待确认"}（归因来源：${options.attribution?.source ?? "unknown"} / ${options.attribution?.matchedBy ?? "n/a"}）`,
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

async function writeReportAtomically(filePath: string, payload: unknown): Promise<void> {
	await mkdir(dirname(filePath), { recursive: true });
	const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	const handle = await open(tempPath, "wx", 0o600);
	try {
		await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`);
		await handle.sync();
	} finally {
		await handle.close();
	}
	await rename(tempPath, filePath);
	await chmod(filePath, 0o600);
}

export type PersistedProvenanceSnapshotReadResult =
	| { status: "loaded"; provenance: PersistedTaskProvenanceSnapshotForAttribution }
	| { status: "missing" }
	| { status: "corrupted"; errorMessage: string };

const persistedObservedCommitSchema = z.object({
	commitSha: z.string(),
	stablePatchId: z.string().nullable(),
});

const persistedTaskProvenanceEntrySchema = z.object({
	taskId: z.string().min(1),
	incarnations: z
		.array(
			z.object({
				observedTaskCommits: z.array(persistedObservedCommitSchema).optional(),
			}),
		)
		.optional(),
	lastWorkspaceGitSnapshot: z
		.object({
			headCommit: z.string().optional(),
			taskOwnedNonMergeCommitsReachableFromLastKnownTaskHead: z.array(persistedObservedCommitSchema).optional(),
		})
		.nullable()
		.optional(),
});

const persistedTaskProvenanceSnapshotSchema = z.object({
	tasks: z.record(z.string(), persistedTaskProvenanceEntrySchema),
});

export async function readPersistedProvenanceSnapshotStrict(
	provenanceFilePath: string,
): Promise<PersistedProvenanceSnapshotReadResult> {
	if (!existsSync(provenanceFilePath)) return { status: "missing" };
	try {
		const raw = JSON.parse(await readFile(provenanceFilePath, "utf8")) as unknown;
		const parsed = persistedTaskProvenanceSnapshotSchema.safeParse(raw);
		if (parsed.success) {
			return { status: "loaded", provenance: parsed.data };
		}
		return {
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
}): Promise<{
	report: MonitorAiTriageAndAttributionReport;
	reportPath: string;
}> {
	if (options.runRecord.status !== "failed") {
		throw new Error(`列车记录 ${options.runRecord.runId} 状态为 ${options.runRecord.status}，非失败运行无需排抖归因`);
	}

	const repositoryPath = resolve(options.repositoryPath);
	// 强制先将隔离 worktree 精确切回该 Run 的 targetCommitSha 并清理脏文件，杜绝历史排抖跑在错误提交上
	resetIsolatedWorktreeToCommit(options.isolatedWorktreePath, options.runRecord.targetCommitSha, options.env);

	const failedStageOutcome = options.runRecord.stages.find((stage) => stage.status === "failed") ?? null;
	const isolationTriages =
		options.runRecord.failingTestFiles.length > 0
			? await triageFailingTestFilesTwoOfTwo({
					worktreePath: options.isolatedWorktreePath,
					failingTestFiles: options.runRecord.failingTestFiles,
					isolatedRunner: options.isolatedRunner,
				})
			: [];

	const allIsolatedWereNonDeterministic =
		isolationTriages.length > 0 && isolationTriages.every((item) => item.verdict !== "deterministic_regression");
	const firstDeterministicTest =
		isolationTriages.find((item) => item.verdict === "deterministic_regression")?.testFile ?? null;

	let firstBadCommitSha: string | null = null;
	let bisectSteps: Array<{ commitSha: string; passed: boolean }> = [];
	let unreproducedOrInfraReason: string | null = null;

	const stageExitedBySignal =
		failedStageOutcome !== null && (failedStageOutcome.exitCode < 0 || failedStageOutcome.exitCode >= 128);
	const stageHasNoFileLevelTestEvidence =
		failedStageOutcome !== null &&
		(failedStageOutcome.stage === "root-tests" || failedStageOutcome.stage === "web:test") &&
		options.runRecord.failingTestFiles.length === 0;

	const anyIsolationHitInfraOrSignal = isolationTriages.some((item) => item.hadInfraOrSignalFailure);
	if (stageExitedBySignal) {
		unreproducedOrInfraReason = `失败阶段 ${failedStageOutcome.stage} 因信号/异常终止（exitCode=${failedStageOutcome.exitCode}），保留归因未知并上报用户`;
	} else if (stageHasNoFileLevelTestEvidence) {
		unreproducedOrInfraReason = `测试阶段 ${failedStageOutcome.stage} 未产出文件级失败报告（疑似 canary、依赖启动失败或 worker 崩溃），保留归因未知并暂停自动处置`;
	} else if (anyIsolationHitInfraOrSignal && !firstDeterministicTest) {
		unreproducedOrInfraReason = "隔离复跑遇到信号终止或基础设施故障，保留归因未知并暂停自动处置";
	} else if (!allIsolatedWereNonDeterministic) {
		if (firstDeterministicTest) {
			if (options.runRecord.batchedCommitShas.length > 1) {
				const bisectResult = await bisectFirstBadCommitInIsolatedWorktree({
					isolatedWorktreePath: options.isolatedWorktreePath,
					batchedCommitShas: options.runRecord.batchedCommitShas,
					failingTestFile: firstDeterministicTest,
					isolatedRunner: options.isolatedRunner,
					env: options.env,
				});
				bisectSteps = bisectResult.steps;
				if (bisectResult.abortedByInfraOrSignal) {
					firstBadCommitSha = null;
					unreproducedOrInfraReason =
						"测试文件多提交二分过程中遇到信号终止或基础设施故障，保留归因未知并暂停自动处置";
				} else {
					firstBadCommitSha = bisectResult.firstBadCommitSha;
				}
			} else {
				firstBadCommitSha = options.runRecord.batchedCommitShas[0] ?? options.runRecord.targetCommitSha;
			}
		} else if (failedStageOutcome) {
			// 无文件级测试失败（如 typecheck / web:typecheck / lint）：必须先在 targetCommitSha 复现，
			// 且必须在可比较的前序绿基线（previousWatermarkCommitSha != targetCommitSha）上确认通过后，才允许归因或二分。
			const stageProbeRunner = options.stageBisectRunner ?? defaultStageBisectProbeRunner;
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
				let baselineConfirmedGreen = true;
				try {
					resetIsolatedWorktreeToCommit(
						options.isolatedWorktreePath,
						options.runRecord.previousWatermarkCommitSha,
						options.env,
					);
					const baselineProbe = await stageProbeRunner({
						worktreePath: options.isolatedWorktreePath,
						stage: failedStageOutcome.stage,
						commitSha: options.runRecord.previousWatermarkCommitSha,
					});
					if (!baselineProbe.passed || baselineProbe.infraOrSignalFailure) {
						baselineConfirmedGreen = false;
						unreproducedOrInfraReason = `前序绿基线 ${options.runRecord.previousWatermarkCommitSha.slice(0, 7)} 同样无法通过 ${failedStageOutcome.stage} 探针（疑似环境变化或已有问题），保留归因未知并暂停自动处置`;
					}
				} finally {
					resetIsolatedWorktreeToCommit(
						options.isolatedWorktreePath,
						options.runRecord.targetCommitSha,
						options.env,
					);
				}

				if (baselineConfirmedGreen) {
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
							firstBadCommitSha = null;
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

	const attribution = firstBadCommitSha
		? attributeCommitToKanbanTask({
				repositoryPath,
				commitSha: firstBadCommitSha,
				provenance: options.provenance,
				env: options.env,
			})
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

	const failureCategory = unreproducedOrInfraReason
		? "flake_or_cross_file_pollution"
		: classifyMonitorAiFailureCategory({
				failedStage: failedStageOutcome?.stage ?? null,
				errorExcerpt:
					isolationTriages.find((item) => item.sampleErrorExcerpt)?.sampleErrorExcerpt ??
					failedStageOutcome?.errorSummary ??
					null,
				isolationTriages,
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
		isolationTriages,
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

	const gitCommonDirectory = resolveGitCommonDirectory(repositoryPath, options.env);
	const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({
		gitCommonDirectory,
		stateRootDirectory: options.stateRootDirectory,
		env: options.env,
	});
	const safeRunId = options.runRecord.runId.replace(/[^a-zA-Z0-9._-]/gu, "_");
	const reportPath = join(repoStateDir, "triage", `${safeRunId}.triage.json`);
	await writeReportAtomically(reportPath, report);

	return { report, reportPath };
}
