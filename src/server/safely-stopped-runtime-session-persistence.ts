import type { RuntimeTaskSessionSummary } from "../core/api-contract";
import {
	deriveSessionFacetsFromLegacyState,
	isNeverStartedPlaceholderWithoutRuntimeIdentity,
	mergeSummaryWithFacets,
	resolveSessionFacets,
} from "../core/session-activity";
import { loadPersistedWorkspaceStateById, savePersistedWorkspaceSessionsById } from "../state/workspace-state";

export interface SafelyStoppedRuntimeSessionPersistenceResult {
	persistedSessionCount: number;
	workspaceStateRevision: number;
}

export function projectStoppedRuntimeSessionForSafePersistence(
	summary: RuntimeTaskSessionSummary,
): RuntimeTaskSessionSummary {
	const facets = resolveSessionFacets(summary);
	if (
		facets.turnOwner === "agent" &&
		(facets.liveness === "starting" || facets.liveness === "live" || facets.liveness === "retrying")
	) {
		const interruptedFacets = deriveSessionFacetsFromLegacyState("interrupted", {
			reviewReason: "interrupted",
			pid: null,
			connectionRetryActive: summary.connectionRetry != null,
			agentId: summary.agentId,
		});
		return mergeSummaryWithFacets(summary, {
			reviewReason: "interrupted",
			pid: null,
			updatedAt: Date.now(),
			turnOwner: interruptedFacets.turnOwner,
			liveness: interruptedFacets.liveness,
			userTurnKind: interruptedFacets.userTurnKind,
		});
	}

	if (facets.turnOwner === "user" && facets.liveness === "live") {
		return mergeSummaryWithFacets(summary, {
			pid: null,
			updatedAt: Date.now(),
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: facets.userTurnKind,
		});
	}

	return summary;
}

export async function persistSafelyStoppedRuntimeSessionsByWorkspaceId(
	workspaceId: string,
	runtimeSessionSummariesForSafePersistence: RuntimeTaskSessionSummary[],
): Promise<SafelyStoppedRuntimeSessionPersistenceResult> {
	const workspaceState = await loadPersistedWorkspaceStateById(workspaceId);
	if (runtimeSessionSummariesForSafePersistence.length === 0) {
		return {
			persistedSessionCount: 0,
			workspaceStateRevision: workspaceState.revision,
		};
	}

	const nextSessions = { ...workspaceState.sessions };
	let persistedSessionCount = 0;
	for (const runtimeSessionSummary of runtimeSessionSummariesForSafePersistence) {
		const existingPersisted = nextSessions[runtimeSessionSummary.taskId];
		// 前端连接终端 WS 触发 `ensureEntry` 造出的未启动空白壳，不能在安全停机持久化时覆盖盘上真实会话或仅存的归属元数据，也不应凭空写盘。
		if (
			isNeverStartedPlaceholderWithoutRuntimeIdentity(runtimeSessionSummary) &&
			(!existingPersisted ||
				!isNeverStartedPlaceholderWithoutRuntimeIdentity(existingPersisted) ||
				(runtimeSessionSummary.taskConversationSessionMetadata == null &&
					existingPersisted.taskConversationSessionMetadata != null))
		) {
			continue;
		}
		const safelyProjectedSummary = projectStoppedRuntimeSessionForSafePersistence(runtimeSessionSummary);
		nextSessions[runtimeSessionSummary.taskId] = safelyProjectedSummary;
		persistedSessionCount += 1;
	}
	if (persistedSessionCount === 0) {
		return {
			persistedSessionCount: 0,
			workspaceStateRevision: workspaceState.revision,
		};
	}

	const workspaceStateRevision = await savePersistedWorkspaceSessionsById(
		workspaceId,
		nextSessions,
		workspaceState.revision,
	);
	return {
		persistedSessionCount,
		workspaceStateRevision,
	};
}
