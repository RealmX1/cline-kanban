import {
	assertWorkspaceHasNotBeenConsolidated,
	findConsolidatedRepositoryPath,
} from "../state/duplicate-project-consolidation-status";
import { createParsedPersistedJsonFileReadCache } from "../state/parsed-persisted-json-file-read-cache";
import { removeTaskSessionSummariesOwnedByOtherWorkspaces } from "../state/task-session-summaries-owned-by-other-workspaces-removal";
import {
	getPersistedWorkspaceBoardFilePathById,
	getTaskWorktreesHomePath,
	getWorkspaceStateSnapshotReadFingerprintById,
	loadPersistedWorkspaceStateById,
	type PersistedWorkspaceStateById,
} from "../state/workspace-state";

const observations = createParsedPersistedJsonFileReadCache<PersistedWorkspaceStateById>();

// 只按登记的原项目读取。合并围栏与快照独立，即使快照命中也不能沿别名跨项目接回。
export async function readOwnedCommandWorkspaceState(
	workspaceId: string,
	workspacePath: string,
	observationOnly = false,
) {
	await assertWorkspaceHasNotBeenConsolidated(workspaceId);
	if (await findConsolidatedRepositoryPath(workspacePath)) throw new Error("原项目正在合并或已合并，禁止接回所属命令");
	const load = async () => {
		const state = await loadPersistedWorkspaceStateById(workspaceId);
		const { sessionsWithoutSummariesOwnedByOtherWorkspaces: sessions } =
			removeTaskSessionSummariesOwnedByOtherWorkspaces({
				workspaceId,
				workspaceRepositoryPath: workspacePath,
				taskWorktreesHomePath: getTaskWorktreesHomePath(),
				sessions: state.sessions,
			});
		return { ...state, sessions };
	};
	if (!observationOnly) return load();
	return observations.read(getPersistedWorkspaceBoardFilePathById(workspaceId), load, async () =>
		JSON.stringify([workspacePath, await getWorkspaceStateSnapshotReadFingerprintById(workspaceId)]),
	);
}
