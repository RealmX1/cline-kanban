import type { RuntimePostDeployVerificationDeploymentGroup } from "../core/api-contract";
import type { LocalDeploymentExecutionManifest } from "./local-deployment-execution-contract";

type AcceptedDeploymentGroupIdentity = Pick<
	RuntimePostDeployVerificationDeploymentGroup,
	| "deploymentId"
	| "workspaceId"
	| "deployedSourceCommit"
	| "previousDeployedSourceCommit"
	| "previousDeploymentMarkerIdObservedAtGroupCreation"
	| "foldedAtIso"
>;

/** marker 是 runtime-home 全局状态；跨 workspace 的顺序只能由接受关系证明，不能由墙钟猜测。 */
export function verifyLocalDeploymentRegistrationEffectFromPersistedEvidence(input: {
	manifest: LocalDeploymentExecutionManifest;
	deploymentGroups: readonly AcceptedDeploymentGroupIdentity[];
	marker: { deploymentId: string; deployedSourceCommit: string };
}): boolean {
	const previousDeploymentId = input.manifest.schemaVersion === 2 ? input.manifest.previousDeploymentId : undefined;
	const registeredGroup = input.deploymentGroups.find(
		(group) =>
			group.deploymentId === input.manifest.executionId &&
			group.workspaceId === input.manifest.workspaceId &&
			group.deployedSourceCommit === input.manifest.candidateSourceCommit &&
			group.previousDeployedSourceCommit === input.manifest.previousDeployedSourceCommit &&
			(previousDeploymentId === undefined ||
				group.previousDeploymentMarkerIdObservedAtGroupCreation === previousDeploymentId),
	);
	if (!registeredGroup) return false;
	const markerGroup = input.deploymentGroups.find(
		(group) =>
			group.deploymentId === input.marker.deploymentId &&
			group.deployedSourceCommit === input.marker.deployedSourceCommit,
	);
	if (!markerGroup) return false;
	if (markerGroup.deploymentId === registeredGroup.deploymentId) return true;
	if (
		markerGroup.workspaceId === registeredGroup.workspaceId &&
		registeredGroup.foldedAtIso !== null &&
		markerGroup.foldedAtIso === null
	)
		return true;
	const visitedDeploymentIds = new Set([markerGroup.deploymentId]);
	let descendant = markerGroup;
	while (descendant.previousDeployedSourceCommit !== null) {
		const predecessors = input.deploymentGroups.filter(
			(group) =>
				group.deployedSourceCommit === descendant.previousDeployedSourceCommit &&
				(descendant.previousDeploymentMarkerIdObservedAtGroupCreation === undefined ||
					group.deploymentId === descendant.previousDeploymentMarkerIdObservedAtGroupCreation),
		);
		// 历史组缺少前驱 ID 时，仅接受唯一的源提交前驱。
		if (predecessors.length !== 1) return false;
		const predecessor = predecessors[0];
		if (predecessor.deploymentId === registeredGroup.deploymentId) return true;
		if (visitedDeploymentIds.has(predecessor.deploymentId)) return false;
		visitedDeploymentIds.add(predecessor.deploymentId);
		descendant = predecessor;
	}
	return false;
}
