import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { resolveMainTaskConversationSessionId } from "../src/core/task-main-conversation-session-binding";
import {
	readPersistedProvenanceSnapshotStrict,
	type TaskOwnershipExecutionContext,
	triageAndAttributeMainlineFailure,
} from "../src/mainline-test-train/mainline-failure-triage-and-attribution";
import {
	prepareIsolatedTrainWorktree,
	runMainlineTestTrain,
} from "../src/mainline-test-train/mainline-test-train-runner";
import {
	acquireMainlineTestTrainLock,
	readMainlineTrainRunRecord,
	readMainlineTrainWatermarks,
	reapOrphanTrainStageProcessGroupIfAlive,
	resolveMainlineTestTrainRepoStateDirectory,
	writeMainlineTrainRunRecord,
} from "../src/mainline-test-train/mainline-test-train-watermark-store";
import {
	getWorkspacesRootPath,
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	loadWorkspaceContextById,
} from "../src/state/workspace-state";
import { createTaskConversationSessionOperationStore } from "../src/task-conversation-sessions/task-conversation-session-operation-store";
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

function readLocalPersistentKanbanInstanceId(): string | null {
	const home = process.env.HOME?.trim() || homedir();
	const identityPath = join(
		resolve(home),
		".cline",
		"kanban",
		"peer-kanban-instance-access",
		"persistent-kanban-instance-identity.json",
	);
	if (!existsSync(identityPath)) return null;
	try {
		const parsed = JSON.parse(readFileSync(identityPath, "utf8")) as {
			identity?: { persistentKanbanInstanceId?: string };
		};
		const id = parsed?.identity?.persistentKanbanInstanceId;
		return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
	} catch {
		return null;
	}
}

type CanonicalWorkspaceResolution =
	| { status: "found"; workspace: { workspaceId: string; repoPath: string; statePath: string } }
	| { status: "not_registered" }
	| { status: "error"; errorMessage: string };

async function resolveCanonicalKanbanWorkspace(
	repoRoot: string,
	gitCommonDirectory: string,
	explicitWorkspaceId: string | null,
): Promise<CanonicalWorkspaceResolution> {
	try {
		// 先核验工作区索引文件（若存在）：防止正文为 `null` 或非对象时被底层宽松读取折成“未注册项目”从而绕过 fail-closed
		const indexPath = join(getWorkspacesRootPath(), "index.json");
		if (existsSync(indexPath)) {
			const parsedIndex = JSON.parse(readFileSync(indexPath, "utf8")) as unknown;
			if (!parsedIndex || typeof parsedIndex !== "object" || Array.isArray(parsedIndex)) {
				return {
					status: "error",
					errorMessage: `工作区索引文件 ${indexPath} 正文为 null 或结构损坏`,
				};
			}
		}

		if (explicitWorkspaceId) {
			const ctx = await loadWorkspaceContextById(explicitWorkspaceId);
			return ctx
				? {
						status: "found",
						workspace: { workspaceId: ctx.workspaceId, repoPath: ctx.repoPath, statePath: ctx.statePath },
					}
				: { status: "error", errorMessage: `无法读取或定位显式指定的工作区 ${explicitWorkspaceId}` };
		}
		const canonicalRepoPath = basename(gitCommonDirectory) === ".git" ? dirname(gitCommonDirectory) : repoRoot;
		const ctx = await loadWorkspaceContext(canonicalRepoPath, { autoCreateIfMissing: false });
		return {
			status: "found",
			workspace: { workspaceId: ctx.workspaceId, repoPath: ctx.repoPath, statePath: ctx.statePath },
		};
	} catch (error) {
		if (error instanceof Error && /is not added to Kanban yet\.$/u.test(error.message)) {
			return { status: "not_registered" };
		}
		return { status: "error", errorMessage: error instanceof Error ? error.message : String(error) };
	}
}

function createReadOnlyLocalTaskContextResolver(workspaceResolution: CanonicalWorkspaceResolution) {
	const operationStore = createTaskConversationSessionOperationStore();
	return async (taskId: string): Promise<TaskOwnershipExecutionContext | null> => {
		if (workspaceResolution.status === "error") {
			// 工作区索引读取异常时必须 fail-closed，绝不降级成“无本机活跃卡”而绕过 Stop 进入自动处置
			return {
				taskId,
				columnId: "unknown",
				hasExplicitUserStop: false,
				stopCheckUnavailable: true,
			};
		}
		if (workspaceResolution.status !== "found") return null;
		const workspace = workspaceResolution.workspace;
		try {
			const board = await loadWorkspaceBoardById(workspace.workspaceId);
			if (!board) return null;

			let matchedCard: (typeof board.columns)[number]["cards"][number] | null = null;
			let matchedColumnId: string | null = null;
			for (const column of board.columns) {
				for (const card of column.cards) {
					if (card.id === taskId) {
						matchedCard = card;
						matchedColumnId = column.id;
						break;
					}
				}
				if (matchedCard) break;
			}
			if (!matchedCard || !matchedColumnId) return null;

			// 与运行时 task-card-action-api.ts:2042 完全同口径：仅以权威 explicitlyStoppedSessionIds
			// 同时核验 card.id 与当前主会话 ID；历史 stop-observations 仅用于取证，不掩盖显式重启后的清停。
			// 若权威 Stop 存储读取失败，绝不静默降级为未 Stop，标记 stopCheckUnavailable=true 触发 fail-closed 上报。
			const scope = { workspaceId: workspace.workspaceId, workspacePath: workspace.repoPath };
			const mainSessionId = resolveMainTaskConversationSessionId(matchedCard);
			try {
				const operationRecord = await operationStore.read(scope);
				const stoppedSessionIds = new Set(operationRecord.explicitlyStoppedSessionIds);
				const hasExplicitUserStop = [matchedCard.id, mainSessionId].some((id) => stoppedSessionIds.has(id));
				return {
					taskId,
					columnId: matchedColumnId,
					isShelved: Boolean(matchedCard.taskShelvingState),
					hasExplicitUserStop,
					taskPeerInstanceOwnershipTransfer: matchedCard.taskPeerInstanceOwnershipTransfer,
				};
			} catch {
				return {
					taskId,
					columnId: matchedColumnId,
					isShelved: Boolean(matchedCard.taskShelvingState),
					hasExplicitUserStop: false,
					stopCheckUnavailable: true,
					taskPeerInstanceOwnershipTransfer: matchedCard.taskPeerInstanceOwnershipTransfer,
				};
			}
		} catch {
			// 工作区状态存在但读取异常时 fail-closed 上报，防止绕过 Stop 约束
			return {
				taskId,
				columnId: "unknown",
				hasExplicitUserStop: false,
				stopCheckUnavailable: true,
			};
		}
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
		process.stdout.write(
			`${JSON.stringify(
				{
					platformKey: runtimeEnv.platformKey,
					baseRef: args.baseRef,
					watermark: watermarks?.watermarksByPlatform[runtimeEnv.platformKey] ?? null,
					allPlatformWatermarks: watermarks?.watermarksByPlatform ?? {},
					latestRun,
				},
				null,
				2,
			)}\n`,
		);
		return;
	}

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

	if (args.subcommand === "triage") {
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

	let triageOutput: { reportPath: string; remediationAction: string; remediationReason: string } | null = null;
	const result = await runMainlineTestTrain({
		repositoryPath: repoRoot,
		baseRef: args.baseRef,
		onFailureInsideLock: args.autoTriage
			? async ({ runRecord, isolatedWorktreePath }) => {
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
					triageOutput = {
						reportPath: triageResult.reportPath,
						remediationAction: triageResult.report.remediationAction,
						remediationReason: triageResult.report.remediationReason,
					};
					return triageResult.reportPath;
				}
			: undefined,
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
