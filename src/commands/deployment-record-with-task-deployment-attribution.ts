import { randomUUID } from "node:crypto";
import packageJson from "../../package.json" with { type: "json" };
import type {
	RuntimeBoardColumnId,
	RuntimePostDeployVerificationDeploymentGroup,
	RuntimePostDeployVerificationInclusionReason,
	RuntimePostDeployVerificationState,
	RuntimePostDeployVerificationTask,
	RuntimePostDeployVerificationTaskDeploymentAttributionZone,
} from "../core/api-contract";
import { recordConfigurationDeployment } from "../cross-device-sync/configuration-delivery";
import { materializeAuthoredVerificationItemsForWorkspaceTasks } from "../deployment/authored-verification-definitions";
import { readDeployMarker } from "../deployment/deploy-marker";
import { readLocalDeploymentExecution } from "../deployment/local-deployment-execution";
import type { LocalDeploymentExecutionManifest } from "../deployment/local-deployment-execution-contract";
import { recordBoundLocalDeploymentExecutionOnce } from "../deployment/local-deployment-execution-registration";
import { assertRecordedDeploymentRuntimeGeneration } from "../deployment/local-deployment-registration-runtime";
import {
	assemblePostDeployVerificationTaskForDeploymentGroup,
	isPostDeployVerificationTaskAwaitingVerification,
} from "../deployment/post-deploy-verification-deployment-group-task-assembly";
import {
	createDeploymentGroup,
	findActiveDeploymentGroupOfWorkspace,
	verificationTaskIncarnationChanged,
} from "../deployment/post-deploy-verification-state";
import {
	computeTaskDeploymentAttributionsAgainstDeployment,
	type DeploymentForTaskDeploymentAttribution,
	findTaskIdsWhoseCommitsAreIncludedInDeploymentDelta,
} from "../deployment/task-deployment-attribution-from-commit-integration-provenance";
import { resolveProjectInputPath } from "../projects/project-path";
import {
	getRuntimeHomePath,
	loadWorkspaceBoardById,
	loadWorkspaceContext,
	resolveRegisteredWorkspaceScopeByIdWithoutGitProbe,
} from "../state/workspace-state";
import { runGit } from "../workspace/git-utils";

// `kanban deployment record`：写部署标记、建本次部署的 Post-Deploy Verification 组。
//
// 2026-10-11 起纳入规则（取代「Validation 列全量 + 每次清零」）：
//  - Validation 列的卡；
//  - 上一活跃组里仍在等核对、且还在看板（非 Done / backlog）上的任务——连同勾选进度一起延续（跨部署保留）；
//  - 其他列里提交命中本次部署区间的任务（review / in_progress 纳入核对；Done 只作「本次部署还包含」的只读展示）。
// 每个任务按提交来历算出归属三区（本次上线 / 早先已上线待核对 / 未上线或无从归属），面板据此分区。

type JsonRecord = Record<string, unknown>;

const KANBAN_PACKAGE_VERSION = typeof packageJson.version === "string" ? packageJson.version : "0.0.0";

interface DeploymentGroupCandidateTask {
	taskId: string;
	columnIdAtMatch: RuntimeBoardColumnId;
	inclusionReason: RuntimePostDeployVerificationInclusionReason;
	unclosedTaskCarriedForwardFromPreviousActiveGroup: RuntimePostDeployVerificationTask | null;
	includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded: boolean;
}

function listRetainedDeploymentGroupsOfWorkspaceInAscendingOrder(
	state: RuntimePostDeployVerificationState,
	workspaceId: string,
): RuntimePostDeployVerificationDeploymentGroup[] {
	return state.deploymentGroups
		.filter((group) => group.workspaceId === workspaceId)
		.sort((left, right) => Date.parse(left.deployedAtIso) - Date.parse(right.deployedAtIso));
}

interface RecordDeploymentWithTaskDeploymentAttributionInput {
	cwd: string;
	sourceCheckoutPath?: string;
	newCommit?: string;
	projectPath?: string;
	executionDirectory?: string;
	readPostDeployVerificationStateReadOnly: () => Promise<RuntimePostDeployVerificationState>;
}

export async function recordDeploymentWithTaskDeploymentAttribution(
	input: RecordDeploymentWithTaskDeploymentAttributionInput,
): Promise<JsonRecord> {
	const executionDirectory = input.executionDirectory;
	if (!executionDirectory) return await recordDeploymentFromValidatedSource(input);
	const { manifest } = await readLocalDeploymentExecution(executionDirectory);
	if (getRuntimeHomePath() !== manifest.runtimeIdentity.runtimeHomeDirectoryPath)
		throw new Error("登记 runtime home 与本次执行绑定不一致");
	// 私有候选只提供源码；缺省项目归属来自冻结的 workspaceId。
	const target = input.projectPath
		? await loadWorkspaceContext(resolveProjectInputPath(input.projectPath, input.cwd), {
				autoCreateIfMissing: false,
			})
		: await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(manifest.workspaceId);
	if (!target || target.workspaceId !== manifest.workspaceId) throw new Error("已注册项目与部署执行绑定不一致");
	const receipt = await recordBoundLocalDeploymentExecutionOnce({
		executionDirectory,
		sourceCheckoutPath: input.sourceCheckoutPath
			? resolveProjectInputPath(input.sourceCheckoutPath, input.cwd)
			: undefined,
		newCommit: input.newCommit,
		record: async (manifest, requestedAtIso) =>
			await recordDeploymentFromValidatedSource(
				{
					...input,
					projectPath: target.repoPath,
					sourceCheckoutPath: manifest.sourceCheckoutPath,
					newCommit: manifest.candidateSourceCommit,
				},
				{ manifest, requestedAtIso },
			),
	});
	const existing = (await input.readPostDeployVerificationStateReadOnly()).deploymentGroups.find(
		(group) => group.deploymentId === manifest.executionId,
	);
	if (existing) {
		await createDeploymentGroup(
			{
				deploymentId: manifest.executionId,
				workspaceId: manifest.workspaceId,
				deployedSourceCommit: manifest.candidateSourceCommit,
				previousDeployedSourceCommit: manifest.previousDeployedSourceCommit,
				expectedCurrentDeploymentId: manifest.schemaVersion === 2 ? manifest.previousDeploymentId : undefined,
				assertDeploymentRuntimeStillCurrent: () =>
					assertRecordedDeploymentRuntimeGeneration(executionDirectory, manifest),
				sourceCheckoutPath: manifest.sourceCheckoutPath,
				packageVersion: KANBAN_PACKAGE_VERSION,
				tasks: existing.tasks,
			},
			existing.deployedAtIso,
		);
	}
	if (manifest.schemaVersion === 2 && manifest.previousDeploymentId !== undefined) {
		await recordConfigurationDeployment(
			target.repoPath,
			manifest.workspaceId,
			manifest.executionId,
			manifest.candidateSourceCommit,
			executionDirectory,
		).catch(() => {
			process.stderr.write("配置核验登记待重试，部署结果保留。\n");
		});
	}
	return receipt;
}

async function recordDeploymentFromValidatedSource(
	input: RecordDeploymentWithTaskDeploymentAttributionInput,
	boundExecution?: { manifest: LocalDeploymentExecutionManifest; requestedAtIso: string },
): Promise<JsonRecord> {
	const sourceCheckoutPath = input.sourceCheckoutPath
		? resolveProjectInputPath(input.sourceCheckoutPath, input.cwd)
		: input.cwd;
	// 关联任务的 workspace：显式 --project-path 优先，否则按 sourceCheckoutPath 定位（0 匹配即未注册 → 报错提示 --project-path）。
	const workspaceResolutionPath = input.projectPath
		? resolveProjectInputPath(input.projectPath, input.cwd)
		: sourceCheckoutPath;
	let workspace: Awaited<ReturnType<typeof loadWorkspaceContext>>;
	try {
		workspace = await loadWorkspaceContext(workspaceResolutionPath, { autoCreateIfMissing: false });
	} catch (error) {
		throw new Error(
			`Could not resolve a Kanban workspace for ${workspaceResolutionPath}: ${error instanceof Error ? error.message : String(error)}. Pass --project-path to select a registered project.`,
		);
	}

	const revParse = await runGit(sourceCheckoutPath, ["rev-parse", input.newCommit ?? "HEAD"]);
	if (!revParse.ok || revParse.stdout.trim().length === 0) {
		throw new Error(
			`Could not resolve deploy commit "${input.newCommit ?? "HEAD"}" in ${sourceCheckoutPath}: ${revParse.error ?? revParse.stderr}`,
		);
	}
	const newSha = revParse.stdout.trim();
	if (
		boundExecution &&
		(workspace.workspaceId !== boundExecution.manifest.workspaceId ||
			newSha !== boundExecution.manifest.candidateSourceCommit)
	) {
		throw new Error("workspace 或候选与本次部署执行绑定不一致");
	}
	const previousMarker = await readDeployMarker();
	const oldSha = boundExecution
		? boundExecution.manifest.previousDeployedSourceCommit
		: (previousMarker?.deployedSourceCommit ?? null);
	const expectedCurrentDeploymentId =
		boundExecution?.manifest.schemaVersion === 2 ? boundExecution.manifest.previousDeploymentId : undefined;
	const executionDirectory = input.executionDirectory;
	const deploymentId = boundExecution?.manifest.executionId ?? randomUUID();
	const nowIso = boundExecution?.requestedAtIso ?? new Date().toISOString();

	// 先读 PDV 状态、再读看板（RVF-002）：两次读之间若有任务经门禁结案移入 Done，看板读到的是 Done、不会再按「等核对」延续；
	// 反过来先读看板，就会拿已结案的旧状态配上过期的列，把它当新任务重新纳入。读之后才发生的结案由 createDeploymentGroup 锁内协调。
	const state = await input.readPostDeployVerificationStateReadOnly();
	if (boundExecution) {
		const existing = state.deploymentGroups.find((group) => group.deploymentId === deploymentId);
		if (existing) {
			if (
				existing.workspaceId !== workspace.workspaceId ||
				existing.deployedSourceCommit !== newSha ||
				existing.previousDeployedSourceCommit !== oldSha ||
				(expectedCurrentDeploymentId !== undefined &&
					existing.previousDeploymentMarkerIdObservedAtGroupCreation !== expectedCurrentDeploymentId)
			) {
				throw new Error("原部署登记身份已绑定不同事实");
			}
			// 登记已接受、原 CLI 响应丢失时仅恢复可证明事实；原统计快照缺失不能重算成历史原值。
			return {
				ok: true,
				deploymentId,
				workspaceId: workspace.workspaceId,
				workspacePath: workspace.repoPath,
				sourceCheckoutPath,
				deployedSourceCommit: existing.deployedSourceCommit,
				previousDeployedSourceCommit: existing.previousDeployedSourceCommit,
				deployedAtIso: existing.deployedAtIso,
				packageVersion: KANBAN_PACKAGE_VERSION,
				registrationReceiptRecoveredFromPersistedGroup: true,
				originalRegistrationStatistics: null,
			};
		}
		if (
			(previousMarker?.deployedSourceCommit ?? null) !== oldSha ||
			(expectedCurrentDeploymentId !== undefined &&
				(previousMarker?.deploymentId ?? null) !== expectedCurrentDeploymentId)
		) {
			throw new Error("部署前驱已变化且原登记未查得；保留未知，不覆盖他人部署或另建一组");
		}
	}
	const board = await loadWorkspaceBoardById(workspace.workspaceId, { requireCompleteRead: true });
	const createdAtByTaskId = new Map<string, number>();
	const columnIdByTaskId = new Map<string, RuntimeBoardColumnId>();
	for (const column of board.columns) {
		for (const card of column.cards) {
			columnIdByTaskId.set(card.id, column.id);
			createdAtByTaskId.set(card.id, card.createdAt);
		}
	}
	const previousActiveGroup = findActiveDeploymentGroupOfWorkspace(state, workspace.workspaceId);
	const targetDeployment: DeploymentForTaskDeploymentAttribution = {
		deploymentId,
		deployedSourceCommit: newSha,
		previousDeployedSourceCommit: oldSha,
		deployedAtIso: nowIso,
	};

	const candidatesByTaskId = new Map<string, DeploymentGroupCandidateTask>();
	for (const [taskId, columnId] of columnIdByTaskId) {
		if (columnId === "validation") {
			candidatesByTaskId.set(taskId, {
				taskId,
				columnIdAtMatch: columnId,
				inclusionReason: "validation_column",
				unclosedTaskCarriedForwardFromPreviousActiveGroup: null,
				includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded: false,
			});
		}
	}
	for (const previousTask of previousActiveGroup?.tasks ?? []) {
		const currentColumnId = columnIdByTaskId.get(previousTask.taskId);
		if (
			!isPostDeployVerificationTaskAwaitingVerification(previousTask) ||
			(previousActiveGroup &&
				verificationTaskIncarnationChanged(
					previousTask,
					createdAtByTaskId.get(previousTask.taskId),
					previousActiveGroup,
				)) ||
			currentColumnId === undefined ||
			currentColumnId === "trash" ||
			currentColumnId === "backlog"
		) {
			continue;
		}
		candidatesByTaskId.set(previousTask.taskId, {
			taskId: previousTask.taskId,
			columnIdAtMatch: currentColumnId,
			inclusionReason: candidatesByTaskId.get(previousTask.taskId)?.inclusionReason ?? previousTask.inclusionReason,
			unclosedTaskCarriedForwardFromPreviousActiveGroup: previousTask,
			includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded: false,
		});
	}
	const taskIdsOutsideValidationAndCarriedForward = [...columnIdByTaskId.keys()].filter(
		(taskId) => !candidatesByTaskId.has(taskId) && columnIdByTaskId.get(taskId) !== "backlog",
	);
	const matchedDeployedCommitsByTaskIdOutsideValidation =
		(await findTaskIdsWhoseCommitsAreIncludedInDeploymentDelta({
			workspaceId: workspace.workspaceId,
			repositoryPath: sourceCheckoutPath,
			targetDeployment,
			taskIds: taskIdsOutsideValidationAndCarriedForward,
		})) ?? new Map();
	for (const taskId of matchedDeployedCommitsByTaskIdOutsideValidation.keys()) {
		const columnId = columnIdByTaskId.get(taskId);
		if (!columnId) {
			continue;
		}
		candidatesByTaskId.set(taskId, {
			taskId,
			columnIdAtMatch: columnId,
			inclusionReason: "commit_correlation",
			unclosedTaskCarriedForwardFromPreviousActiveGroup: null,
			includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded: columnId === "trash",
		});
	}

	const candidates = [...candidatesByTaskId.values()];
	const attributionComputationsByTaskId = await computeTaskDeploymentAttributionsAgainstDeployment({
		workspaceId: workspace.workspaceId,
		repositoryPath: sourceCheckoutPath,
		targetDeployment,
		retainedEarlierDeploymentsInAscendingOrder: listRetainedDeploymentGroupsOfWorkspaceInAscendingOrder(
			state,
			workspace.workspaceId,
		),
		taskIds: candidates.map((candidate) => candidate.taskId),
		nowIso,
	});
	// 只读展示的 Done 任务不 materialize authored 项：它们已结案，不再核对，也不该把定义 seed 进新组（会阻止 automatic 清理判断）。
	const authoredItemsByTaskId = await materializeAuthoredVerificationItemsForWorkspaceTasks(
		workspace.workspaceId,
		candidates
			.filter((candidate) => !candidate.includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded)
			.map((candidate) => candidate.taskId),
		nowIso,
	);

	let authoredItemCount = 0;
	const groupTasks: RuntimePostDeployVerificationTask[] = candidates.map((candidate) => {
		const assembled = assemblePostDeployVerificationTaskForDeploymentGroup({
			...candidate,
			taskIncarnationCreatedAtEpochMs: createdAtByTaskId.get(candidate.taskId),
			deploymentId,
			authoredChecklistItems: authoredItemsByTaskId.get(candidate.taskId) ?? [],
			taskDeploymentAttributionComputation: attributionComputationsByTaskId.get(candidate.taskId) ?? null,
		});
		authoredItemCount += assembled.appendedAuthoredItemCount;
		return assembled.task;
	});

	// 上面全程无锁：延续来的任务交给 createDeploymentGroup 在 state 锁内按旧副本的当前状态重新落定（RVF-002）。
	const previousActiveGroupDeploymentIdObservedByUnlockedPreReadByCarriedForwardTaskId = new Map<string, string>();
	if (previousActiveGroup) {
		for (const candidate of candidates) {
			if (candidate.unclosedTaskCarriedForwardFromPreviousActiveGroup !== null) {
				previousActiveGroupDeploymentIdObservedByUnlockedPreReadByCarriedForwardTaskId.set(
					candidate.taskId,
					previousActiveGroup.deploymentId,
				);
			}
		}
	}
	const { group, marker } = await createDeploymentGroup(
		{
			deploymentId,
			workspaceId: workspace.workspaceId,
			deployedSourceCommit: newSha,
			previousDeployedSourceCommit: oldSha,
			sourceCheckoutPath,
			packageVersion: KANBAN_PACKAGE_VERSION,
			...(boundExecution ? { expectedCurrentDeployedSourceCommit: oldSha } : {}),
			expectedCurrentDeploymentId,
			assertDeploymentRuntimeStillCurrent:
				executionDirectory && boundExecution
					? () => assertRecordedDeploymentRuntimeGeneration(executionDirectory, boundExecution.manifest)
					: undefined,
			tasks: groupTasks,
			loadCurrentBoardTasks: async () => {
				const latest = await loadWorkspaceBoardById(workspace.workspaceId, {
					requireCompleteRead: true,
					requireExistingBoard: true,
				});
				return latest.columns.flatMap((column) =>
					column.cards.map((card) => ({
						taskId: card.id,
						columnId: column.id,
						taskIncarnationCreatedAtEpochMs: card.createdAt,
					})),
				);
			},
			previousActiveGroupDeploymentIdObservedByUnlockedPreReadByCarriedForwardTaskId,
		},
		nowIso,
	);
	// 以锁内落盘的组为准汇报（延续任务可能在锁内改成只读展示或不再纳入）。
	const persistedGroupTasks = group.tasks;

	// 三区计数与「本次上线」明细共用同一过滤，保证明细长度恒等于计数：建组时已在 Done 的只读条目不归任何一区，
	// 只计入 tasksAlreadyInDoneShownReadOnlyCount（面板同样把它们单列为「本次部署还包含（已在 Done）」）。
	// 以锁内落盘的组为准（延续任务可能在锁内改成只读展示或不再纳入）。
	const listGroupTasksInZoneExcludingTasksAlreadyInDoneShownReadOnly = (
		zone: RuntimePostDeployVerificationTaskDeploymentAttributionZone,
	): RuntimePostDeployVerificationTask[] =>
		persistedGroupTasks.filter(
			(task) =>
				!task.includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded &&
				(task.taskDeploymentAttribution?.taskDeploymentAttributionZone ??
					"task_commits_not_yet_deployed_or_task_unattributable") === zone,
		);
	const tasksShippedInThisDeployment = listGroupTasksInZoneExcludingTasksAlreadyInDoneShownReadOnly(
		"task_commits_included_in_this_deployment_delta",
	);
	return {
		ok: true,
		deploymentId: group.deploymentId,
		workspaceId: group.workspaceId,
		workspacePath: workspace.repoPath,
		sourceCheckoutPath,
		deployedSourceCommit: group.deployedSourceCommit,
		previousDeployedSourceCommit: group.previousDeployedSourceCommit,
		deployedAtIso: group.deployedAtIso,
		packageVersion: marker.packageVersion,
		totalVerificationTaskCount: persistedGroupTasks.length,
		tasksShippedInThisDeploymentCount: tasksShippedInThisDeployment.length,
		tasksDeployedOnlyInEarlierDeploymentsAwaitingVerificationCount:
			listGroupTasksInZoneExcludingTasksAlreadyInDoneShownReadOnly(
				"task_commits_deployed_only_in_earlier_deployments_awaiting_verification",
			).length,
		tasksNotYetDeployedOrUnattributableCount: listGroupTasksInZoneExcludingTasksAlreadyInDoneShownReadOnly(
			"task_commits_not_yet_deployed_or_task_unattributable",
		).length,
		tasksCarriedForwardWithVerificationProgressCount: persistedGroupTasks.filter(
			(task) =>
				previousActiveGroupDeploymentIdObservedByUnlockedPreReadByCarriedForwardTaskId.has(task.taskId) &&
				!task.includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded,
		).length,
		tasksAlreadyInDoneShownReadOnlyCount: persistedGroupTasks.filter(
			(task) => task.includedAsReadOnlyBecauseTaskAlreadyInDoneColumnWhenDeploymentRecorded,
		).length,
		authoredVerificationItemCount: authoredItemCount,
		tasksShippedInThisDeployment: tasksShippedInThisDeployment.map((task) => ({
			taskId: task.taskId,
			columnIdAtMatch: task.columnIdAtMatch,
			matchedCommits: task.matchedCommits,
			checklistItemCount: task.checklist.length,
		})),
	};
}
