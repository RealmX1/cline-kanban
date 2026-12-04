import { assertedInterWorkUnitRelationSchema } from "../core/inter-work-unit-asserted-relation-kind-registry-contract";
import type {
	InterWorkUnitRelationWorkUnitReference,
	RecordedInterWorkUnitRelationEndpointWorkUnitReference,
} from "../core/inter-work-unit-relation-ledger-event-contract";
import type {
	RelationModelingPreviewRequest,
	RelationModelingPreviewResponse,
} from "../core/work-unit-relation-modeling-api-contract";
import {
	buildInterWorkUnitRelationWorkUnitKey,
	resolveCanonicalWorkUnitReferenceAfterProjectTransfer,
} from "../inter-work-unit-relation-ledger/kanban-board-card-identity-projection-from-ledger-events";
import type { RecordedInterWorkUnitRelationProjectionReader } from "../inter-work-unit-relation-ledger/recorded-inter-work-unit-relation-projection-kept-caught-up-with-ledger";
import { collectBoundedRelationModelingNeighborhood } from "../inter-work-unit-relation-ledger/relation-modeling-multi-hop-preview";
import {
	buildWorkUnitDisplayEntries,
	collectKanbanInstanceDisplayNameSnapshotsFromRecordedRelations,
	type KanbanInstanceDisplayNameLookupByPersistentKanbanInstanceId,
	type WorkspaceRepositoryPathLookupByWorkspaceId,
} from "../inter-work-unit-relation-ledger/work-unit-relation-neighborhood-summary-assembly";

export async function buildRelationModelingPreview(
	reader: RecordedInterWorkUnitRelationProjectionReader,
	root: InterWorkUnitRelationWorkUnitReference | null,
	input: RelationModelingPreviewRequest,
	getWorkspacePathById: WorkspaceRepositoryPathLookupByWorkspaceId,
	lookupKanbanInstanceDisplayName?: KanbanInstanceDisplayNameLookupByPersistentKanbanInstanceId,
): Promise<RelationModelingPreviewResponse> {
	const state = reader.projectionState;
	input = {
		...input,
		referenceRelationDrafts: input.referenceRelationDrafts.map((draft) => ({
			...draft,
			counterpartWorkUnit: resolveCanonicalWorkUnitReferenceAfterProjectTransfer(
				state.kanbanBoardCardIdentityProjectionState,
				draft.counterpartWorkUnit,
			),
		})),
	};
	const rootWorkUnitKey = root ? buildInterWorkUnitRelationWorkUnitKey(root) : "pending-task-creation";
	// 记录型关系的端点可能是另一实例上的工作单元（10d58）；草稿对端只会是本机两型。
	const refsByKey = new Map<string, RecordedInterWorkUnitRelationEndpointWorkUnitReference>();
	if (root) refsByKey.set(rootWorkUnitKey, root);
	const revocations = new Set(input.relationRevocations.map((entry) => entry.relationId));
	const replacements = new Set(input.referenceRelationDrafts.map((entry) => entry.replacesRelationId));
	const relations: RelationModelingPreviewResponse["relations"] = [];
	for (const relation of [
		...state.recordedRelationsByRelationId.values(),
		...state.assertedInterWorkUnitRelationProjectionState.assertedRelationsByRelationId.values(),
	]) {
		const parsedAssertion = assertedInterWorkUnitRelationSchema.safeParse(relation);
		const asserted = parsedAssertion.success;
		if (asserted && relation.assertionEffectivenessState !== "applied_and_effective") continue;
		if (!asserted && "mutedInPresentationAt" in relation && relation.mutedInPresentationAt !== null) continue;
		const subjectKey = buildInterWorkUnitRelationWorkUnitKey(relation.relationStatementSubjectWorkUnitRef);
		const anchorKey = buildInterWorkUnitRelationWorkUnitKey(relation.relationStatementAnchorWorkUnitRef);
		refsByKey.set(subjectKey, relation.relationStatementSubjectWorkUnitRef);
		refsByKey.set(anchorKey, relation.relationStatementAnchorWorkUnitRef);
		relations.push({
			relationId: relation.relationId,
			subjectKey,
			anchorKey,
			relationKind: relation.relationKind,
			relationPresentationState:
				revocations.has(relation.relationId) || replacements.has(relation.relationId)
					? "pending_revocation"
					: "saved",
			assertedRelation: parsedAssertion.success ? parsedAssertion.data : null,
		});
	}
	for (const draft of input.referenceRelationDrafts) {
		const counterpartKey = buildInterWorkUnitRelationWorkUnitKey(draft.counterpartWorkUnit);
		refsByKey.set(counterpartKey, draft.counterpartWorkUnit);
		relations.push({
			relationId: `draft:${draft.draftId}`,
			subjectKey: draft.currentTaskIsStatementSubject ? rootWorkUnitKey : counterpartKey,
			anchorKey: draft.currentTaskIsStatementSubject ? counterpartKey : rootWorkUnitKey,
			relationKind: draft.relationKind,
			relationPresentationState: draft.replacesRelationId ? "pending_revision" : "pending_addition",
			assertedRelation: null,
			assertedRelationKindSpecificAttributes: draft.assertedRelationKindSpecificAttributes,
		});
	}
	// EXPERIMENT_NODE: 根据真实项目关系密度评估 150 节点与 300 条关系的预览上限。
	const neighborhood = collectBoundedRelationModelingNeighborhood(
		rootWorkUnitKey,
		relations,
		input.relationNeighborhoodDepth,
	);
	const selectedIds = new Set(neighborhood.relationIds);
	// 草稿资格使用完整对端身份；图仍仅按已裁剪的 relations 绘制，展示预算不能阻止保存。
	const displayWorkUnitKeys = new Set([
		...neighborhood.workUnitKeys,
		...input.referenceRelationDrafts.map((draft) => buildInterWorkUnitRelationWorkUnitKey(draft.counterpartWorkUnit)),
	]);
	const selectedRefs = [...displayWorkUnitKeys].flatMap((key) => {
		const ref = refsByKey.get(key);
		return ref ? [ref] : [];
	});
	return {
		rootWorkUnitKey,
		workUnits: await buildWorkUnitDisplayEntries(reader, selectedRefs, getWorkspacePathById, {
			lookupKanbanInstanceDisplayName,
			kanbanInstanceDisplayNameSnapshotsByPersistentKanbanInstanceId:
				collectKanbanInstanceDisplayNameSnapshotsFromRecordedRelations([
					...state.recordedRelationsByRelationId.values(),
				]),
		}),
		relations: relations.filter((relation) => selectedIds.has(relation.relationId)),
		truncated: neighborhood.truncated,
		projectedThroughGlobalCommittedEventSequence: state.lastAppliedGlobalCommittedEventSequence,
	};
}
