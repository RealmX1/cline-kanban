import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
	readPersistedProvenanceSnapshotStrict,
	triageAndAttributeMainlineFailure,
} from "../src/mainline-test-train/mainline-failure-triage-and-attribution";
import {
	type MainlineTrainAlertRecord,
	readMainlineTrainAlertRecord,
	resolveDebouncedTriggerPaths,
} from "../src/mainline-test-train/mainline-test-train-debounced-trigger";
import { prepareIsolatedTrainWorktree } from "../src/mainline-test-train/mainline-test-train-runner";
import {
	acquireMainlineTestTrainLock,
	readMainlineTrainRunRecord,
	readMainlineTrainWatermarks,
	reapOrphanTrainStageProcessGroupIfAlive,
	resolveMainlineTestTrainRepoStateDirectory,
	writeMainlineTrainRunRecord,
} from "../src/mainline-test-train/mainline-test-train-watermark-store";
import type { MainlineTrainAlertRemediationDispatch } from "../src/mainline-test-train/mainline-train-alert-remediation-dispatcher";
import {
	formatNativeRuntimeAbiFailureMessage,
	probeNativeRuntimeAbiCompatibility,
} from "../src/mainline-test-train/native-runtime-abi-guard";
import {
	createReadOnlyLocalTaskContextResolver,
	readLocalPersistentKanbanInstanceId,
	resolveCanonicalKanbanWorkspace,
	runMainlineTestTrainWithAutoTriage,
} from "../src/mainline-test-train/run-mainline-test-train-with-auto-triage";
import {
	computeValidationRuntimeEnvironment,
	resolveGitCommonDirectory,
} from "../src/validation-cache/shared-validation-receipt-store";
import { isRvfReviewerSession } from "../test/utilities/host-test-resource-concurrency-gate";

interface TrainCliArgs {
	subcommand: "run" | "status" | "triage";
	baseRef: string;
	runId: string | null;
	workspaceId: string | null;
	autoTriage: boolean;
}

function parseArgs(argv: readonly string[]): TrainCliArgs {
	const rawSub = argv[0];
	const subcommand: "run" | "status" | "triage" =
		rawSub === "status" || rawSub === "triage" || rawSub === "run" ? rawSub : "run";
	const startIndex = rawSub === "status" || rawSub === "triage" || rawSub === "run" ? 1 : 0;

	const parsed: TrainCliArgs = {
		subcommand,
		baseRef: "main",
		runId: null,
		workspaceId: null,
		autoTriage: true,
	};

	for (let index = startIndex; index < argv.length; index++) {
		const token = argv[index];
		if (!token) continue;
		if (token === "--base-ref" && argv[index + 1]) {
			parsed.baseRef = argv[index + 1] ?? "main";
			index += 1;
		} else if (token.startsWith("--base-ref=")) {
			parsed.baseRef = token.slice("--base-ref=".length).trim() || "main";
		} else if (token === "--run-id" && argv[index + 1]) {
			parsed.runId = argv[index + 1] ?? null;
			index += 1;
		} else if (token.startsWith("--run-id=")) {
			parsed.runId = token.slice("--run-id=".length).trim() || null;
		} else if (token === "--workspace-id" && argv[index + 1]) {
			parsed.workspaceId = argv[index + 1] ?? null;
			index += 1;
		} else if (token.startsWith("--workspace-id=")) {
			parsed.workspaceId = token.slice("--workspace-id=".length).trim() || null;
		} else if (token === "--no-triage") {
			parsed.autoTriage = false;
		} else if (token === "--help" || token === "-h") {
			process.stdout.write(
				"用法：node --import tsx scripts/run-mainline-test-train.ts <run|status|triage> [--base-ref main] [--run-id <id>] [--workspace-id <id>] [--no-triage]\n",
			);
			process.exit(0);
		}
	}
	return parsed;
}

export interface TrainStatusLatestAlertSummary {
	alertFilePath: string;
	status: MainlineTrainAlertRecord["status"];
	runId: string;
	targetCommitSha: string;
	failingTestFilesCount: number;
	failingTestFiles: string[];
	triageReportPath: string | null;
	remediationAction: string | null;
	remediationReason: string | null;
	remediationDispatch: MainlineTrainAlertRemediationDispatch | null;
	updatedAtIso: string;
	resolvedByRunId: string | null;
}

export function buildTrainStatusLatestAlertSummary(
	alert: MainlineTrainAlertRecord | null,
	alertFilePath: string,
): TrainStatusLatestAlertSummary | null {
	if (!alert) return null;
	return {
		alertFilePath,
		status: alert.status,
		runId: alert.runId,
		targetCommitSha: alert.targetCommitSha,
		failingTestFilesCount: alert.failingTestFiles.length,
		failingTestFiles: [...alert.failingTestFiles],
		triageReportPath: alert.triageReportPath,
		remediationAction: alert.remediationAction,
		remediationReason: alert.remediationReason,
		remediationDispatch: alert.remediationDispatch ?? null,
		updatedAtIso: alert.updatedAtIso,
		resolvedByRunId: alert.resolvedByRunId,
	};
}

async function main(): Promise<void> {
	const args = parseArgs(process.argv.slice(2));
	if (args.subcommand !== "status" && isRvfReviewerSession(process.env)) {
		process.stderr.write(
			"[mainline-test-train] 已拦截：当前处于简化 RVF 审核席（KANBAN_RVF_REVIEWER_SESSION=1），禁止运行集中测试列车或全量排抖。\n",
		);
		process.exit(2);
	}

	const abiProbe = probeNativeRuntimeAbiCompatibility();
	if (args.subcommand !== "status" && !abiProbe.compatible) {
		process.stderr.write(formatNativeRuntimeAbiFailureMessage(`train:${args.subcommand}`, abiProbe));
		process.exit(2);
	}

	const repoRoot = resolve(process.cwd());
	const gitCommonDirectory = resolveGitCommonDirectory(repoRoot);
	const runtimeEnv = computeValidationRuntimeEnvironment(repoRoot, { dependencyScope: "root" });

	if (args.subcommand === "status") {
		const watermarks = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: args.baseRef,
		});
		const latestRunId = watermarks?.latestRunIdByPlatform[runtimeEnv.platformKey] ?? null;
		const latestRun = latestRunId
			? await readMainlineTrainRunRecord({ gitCommonDirectory, runId: latestRunId })
			: null;
		const triggerPaths = resolveDebouncedTriggerPaths({
			gitCommonDirectory,
			baseRef: args.baseRef,
			platformKey: runtimeEnv.platformKey,
		});
		const latestAlertRecord = await readMainlineTrainAlertRecord(triggerPaths.alertFilePath);
		const latestAlert = buildTrainStatusLatestAlertSummary(latestAlertRecord, triggerPaths.alertFilePath);
		const otherPlatformKeys = Object.keys(watermarks?.watermarksByPlatform ?? {}).filter(
			(key) => key !== runtimeEnv.platformKey,
		);
		process.stdout.write(
			`${JSON.stringify(
				{
					platformKey: runtimeEnv.platformKey,
					baseRef: args.baseRef,
					runtimeCompatibility: abiProbe,
					watermark: watermarks?.watermarksByPlatform[runtimeEnv.platformKey] ?? null,
					allPlatformWatermarks: watermarks?.watermarksByPlatform ?? {},
					...(otherPlatformKeys.length > 0 && !watermarks?.watermarksByPlatform[runtimeEnv.platformKey]
						? {
								platformHint: `当前解释器平台桶 ${runtimeEnv.platformKey} 尚无水位，但已存在其他平台水位：${otherPlatformKeys.join(", ")}。`,
							}
						: {}),
					latestRun,
					latestAlert,
				},
				null,
				2,
			)}\n`,
		);
		return;
	}

	if (args.subcommand === "triage") {
		const workspaceResolution = await resolveCanonicalKanbanWorkspace(repoRoot, gitCommonDirectory, args.workspaceId);
		const workspace = workspaceResolution.status === "found" ? workspaceResolution.workspace : null;
		const currentInstanceId = readLocalPersistentKanbanInstanceId();
		const provenanceResult = workspace
			? await readPersistedProvenanceSnapshotStrict(
					join(workspace.statePath, "task-commit-integration-provenance.json"),
				)
			: { status: "missing" as const };
		const provenance = provenanceResult.status === "loaded" ? provenanceResult.provenance : null;
		const workspaceStateUnavailableReason =
			workspaceResolution.status === "error"
				? workspaceResolution.errorMessage
				: provenanceResult.status === "corrupted"
					? provenanceResult.errorMessage
					: null;

		const watermarks = await readMainlineTrainWatermarks({
			gitCommonDirectory,
			baseRef: args.baseRef,
		});
		const targetRunId = args.runId ?? watermarks?.latestRunIdByPlatform[runtimeEnv.platformKey] ?? null;
		if (!targetRunId) {
			throw new Error("未找到可归因的列车运行记录，请通过 --run-id 指定");
		}
		const runRecord = await readMainlineTrainRunRecord({ gitCommonDirectory, runId: targetRunId });
		if (!runRecord) {
			throw new Error(`找不到列车运行记录：${targetRunId}`);
		}
		if (runRecord.status !== "failed") {
			throw new Error(`列车记录 ${targetRunId} 状态为 ${runRecord.status}，非失败运行无需排抖归因`);
		}

		// 手动排抖必须同样获取同平台单飞锁，防止与并发运行中的列车互相覆写同一隔离 worktree
		const triageLock = await acquireMainlineTestTrainLock({
			gitCommonDirectory,
			platformKey: runRecord.platformKey,
			runId: `triage-${targetRunId}`,
		});
		if (!triageLock.acquired) {
			throw new Error(
				`平台 ${runRecord.platformKey} 已有列车/排抖进程持有单飞锁（PID=${triageLock.holder?.pid ?? "unknown"}），请稍后重试`,
			);
		}
		try {
			// 在准备或切回同一隔离 worktree 前，先回收可能由 SIGKILL 遗留的孤儿阶段进程组
			const orphanReaped = await reapOrphanTrainStageProcessGroupIfAlive({
				gitCommonDirectory,
				platformKey: runRecord.platformKey,
			});
			if (!orphanReaped) {
				throw new Error(`平台 ${runRecord.platformKey} 存在无法终止的遗留阶段子进程组，拒绝覆写隔离工作树`);
			}
			const repoStateDir = resolveMainlineTestTrainRepoStateDirectory({ gitCommonDirectory });
			const isolatedWorktreePath = join(repoStateDir, "worktrees", runRecord.platformKey);
			prepareIsolatedTrainWorktree({
				sourceRepositoryPath: repoRoot,
				gitCommonDirectory,
				worktreePath: isolatedWorktreePath,
				targetCommitSha: runRecord.targetCommitSha,
			});
			const triageResult = await triageAndAttributeMainlineFailure({
				repositoryPath: repoRoot,
				isolatedWorktreePath,
				runRecord,
				provenance,
				resolveLocalTaskContext: createReadOnlyLocalTaskContextResolver(workspaceResolution),
				currentInstanceId,
				currentWorkspaceId: workspace?.workspaceId ?? null,
				workspaceStateUnavailableReason,
			});
			await writeMainlineTrainRunRecord({
				gitCommonDirectory,
				record: { ...runRecord, triageReportPath: triageResult.reportPath },
			});
			process.stdout.write(`${JSON.stringify(triageResult, null, 2)}\n`);
		} finally {
			await triageLock.release();
		}
		return;
	}

	const { result, triage: triageOutput } = await runMainlineTestTrainWithAutoTriage({
		repositoryPath: repoRoot,
		baseRef: args.baseRef,
		workspaceId: args.workspaceId,
		autoTriage: args.autoTriage,
	});
	if (result.outcome === "already_running") {
		process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
		return;
	}

	process.stdout.write(
		`${JSON.stringify(
			{
				outcome: result.outcome,
				runId: result.runRecord.runId,
				platformKey: result.runRecord.platformKey,
				targetCommitSha: result.runRecord.targetCommitSha,
				batchedCommitsCount: result.runRecord.batchedCommitShas.length,
				watermark: result.watermarks.watermarksByPlatform[result.runRecord.platformKey] ?? null,
				runRecordPath: result.runRecordPath,
				triage: triageOutput,
			},
			null,
			2,
		)}\n`,
	);

	if (result.outcome === "failed") {
		process.exit(1);
	}
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFilePath)) {
	void main().catch((error: unknown) => {
		process.stderr.write(`[mainline-test-train] 失败：${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	});
}
