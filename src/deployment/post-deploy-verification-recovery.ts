import { logDeploymentDiagnosticWarning } from "../diagnostics/deployment-diagnostics-logger";
import { listWorkspaceIndexEntries, subscribeToCommittedBoardChanges } from "../state/workspace-state";
import { boardColumnsChanged } from "./post-deploy-verification-board-history";
import { backfillDeferredNaturalUsageObservationRecordsMissingForClosedPostDeployVerificationTasks } from "./post-deploy-verification-closure-application";
import {
	findActiveDeploymentGroupOfWorkspace,
	type ReconcileGroupBoardTask,
	readPostDeployVerificationStateSnapshot,
	reconcileGroup,
	reconcileKanbanCliCompletionsAuthorizedButLeftInFlightAcrossWorkspaceDeploymentGroups,
} from "./post-deploy-verification-state";
import { computeTaskDeploymentAttributionsAgainstDeployment } from "./task-deployment-attribution-from-commit-integration-provenance";

type ReadBoard = (workspaceId: string) => Promise<ReconcileGroupBoardTask[]>;

function warn(error: unknown, workspaceId?: string) {
	logDeploymentDiagnosticWarning(
		`[post-deploy-verification-recovery] ${workspaceId ?? "扫描"}：${error instanceof Error ? error.message : String(error)}`,
	);
}

/** 周期扫描独立修补结案快照。列变更通知仅做成员对账，不触发 Git 查询。 */
export async function reconcilePostDeployVerification(
	readBoard: ReadBoard,
	nowIso: string,
	changedWorkspaces?: ReadonlySet<string>,
): Promise<void> {
	const state = await readPostDeployVerificationStateSnapshot(true);
	if (!state.deploymentGroups.length) return;
	if (!changedWorkspaces)
		await backfillDeferredNaturalUsageObservationRecordsMissingForClosedPostDeployVerificationTasks(
			state.deploymentGroups.map((group) => {
				const previous = state.supersededClosedTasks?.filter((entry) => entry.deploymentId === group.deploymentId);
				return previous?.length
					? { ...group, tasks: [...group.tasks, ...previous.map((entry) => entry.task)] }
					: group;
			}),
			nowIso,
		);
	const candidates = new Set(state.deploymentGroups.map((group) => group.workspaceId));
	let paths: Map<string, string> | undefined;
	for (const workspaceId of candidates) {
		if (changedWorkspaces && !changedWorkspaces.has(workspaceId)) continue;
		const active = findActiveDeploymentGroupOfWorkspace(state, workspaceId);
		const hasAuthorizations = state.deploymentGroups.some(
			(group) =>
				group.workspaceId === workspaceId &&
				group.tasks.some(
					(task) =>
						task.doneEntryClosureAuthorizationInFlight ||
						task.pendingConfirmation?.kanbanCliCompletionAuthorizedBeforeMoveIntoDone,
				),
		);
		if (!active && !hasAuthorizations) continue;
		const loadCurrentBoardTasks = () => readBoard(workspaceId);
		try {
			const currentBoardTasks = await loadCurrentBoardTasks();
			const input = { workspaceId, currentBoardTasks, loadCurrentBoardTasks, nowIso };
			if (hasAuthorizations)
				await reconcileKanbanCliCompletionsAuthorizedButLeftInFlightAcrossWorkspaceDeploymentGroups(input);
			if (!active) continue;
			await reconcileGroup({
				...input,
				deploymentId: active.deploymentId,
				computeTaskDeploymentAttributionsForDeploymentGroup: changedWorkspaces
					? undefined
					: async ({ targetDeploymentGroup, retainedEarlierDeploymentGroupsInAscendingOrder, taskIds }) => {
							paths ??= new Map(
								(await listWorkspaceIndexEntries({ requireCompleteRead: true })).map((entry) => [
									entry.workspaceId,
									entry.repoPath,
								]),
							);
							const repositoryPath = paths.get(workspaceId);
							if (!repositoryPath) return new Map();
							return await computeTaskDeploymentAttributionsAgainstDeployment({
								workspaceId,
								repositoryPath,
								targetDeployment: targetDeploymentGroup,
								retainedEarlierDeploymentsInAscendingOrder: retainedEarlierDeploymentGroupsInAscendingOrder,
								taskIds,
								nowIso,
							});
						},
			});
		} catch (error) {
			warn(error, workspaceId);
		}
	}
}

export function startPostDeployVerificationRecovery(readBoard: ReadBoard) {
	let stopped = false;
	let inFlight: Promise<void> | undefined;
	let changed = new Set<string>();
	let fullScan = false;
	function schedule(workspaceId?: string) {
		if (stopped) return;
		if (workspaceId) changed.add(workspaceId);
		else fullScan = true;
		if (inFlight) return;
		// 看板提交回调不等候此处的 PDV 写锁。扫描期间的新变更另跑一轮，不丢最后一批信号。
		inFlight = Promise.resolve().then(async () => {
			while (!stopped && (fullScan || changed.size)) {
				const targets = fullScan ? undefined : changed;
				fullScan = false;
				changed = new Set();
				await reconcilePostDeployVerification(readBoard, new Date().toISOString(), targets).catch((error) =>
					warn(error),
				);
			}
			inFlight = undefined;
		});
	}
	const unsubscribe = subscribeToCommittedBoardChanges((workspaceId, previous, current) => {
		if (boardColumnsChanged(previous, current)) schedule(workspaceId);
	});
	const interval = setInterval(schedule, 30_000);
	interval.unref();
	schedule();
	return {
		async stop() {
			stopped = true;
			unsubscribe();
			clearInterval(interval);
			await inFlight;
		},
	};
}
