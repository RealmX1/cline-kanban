import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	ASSERTED_INTER_WORK_UNIT_RELATION_KIND_REGISTRY,
	type AssertedInterWorkUnitReferenceRelationKind,
	listDecisionSourcesOfAssertedRelationIncludingSourceKanbanInstance,
} from "../core/inter-work-unit-asserted-relation-kind-registry-contract";
import {
	assertNeverWorkUnitReference,
	type KanbanBoardCardWorkUnitQualifiedReference,
	type KanbanWorkUnitOnOtherKanbanInstanceReference,
	type RecordedInterWorkUnitRelationEndpointWorkUnitReference,
} from "../core/inter-work-unit-relation-ledger-event-contract";
import type {
	DirectlyRelatedTaskRelationSummary,
	GetDirectlyRelatedTaskPreviewPageRequest,
	GetDirectlyRelatedTaskPreviewPageResponse,
} from "../core/work-unit-relation-read-api-contract";
import { buildInterWorkUnitRelationWorkUnitKey } from "./kanban-board-card-identity-projection-from-ledger-events";
import type { RecordedInterWorkUnitRelationProjectionReader } from "./recorded-inter-work-unit-relation-projection-kept-caught-up-with-ledger";
import {
	collectKanbanInstanceDisplayNameSnapshotsFromRecordedRelations,
	type KanbanInstanceDisplayNameLookupByPersistentKanbanInstanceId,
	type WorkspaceRepositoryPathLookupByWorkspaceId,
} from "./work-unit-relation-neighborhood-summary-assembly";

const previewCursorSchema = z.object({
	subjectKey: z.string(),
	revision: z.string(),
	offset: z.number().int().nonnegative(),
});

export async function assembleDirectlyRelatedTaskPreviewPage(
	reader: RecordedInterWorkUnitRelationProjectionReader,
	input: GetDirectlyRelatedTaskPreviewPageRequest,
	getWorkspacePathById: WorkspaceRepositoryPathLookupByWorkspaceId,
	lookupKanbanInstanceDisplayName?: KanbanInstanceDisplayNameLookupByPersistentKanbanInstanceId,
): Promise<GetDirectlyRelatedTaskPreviewPageResponse> {
	const state = reader.projectionState;
	const identities = state.kanbanBoardCardIdentityProjectionState;
	const subjectIdentity = identities.projectionsByKanbanBoardCardWorkUnitKey.get(
		buildInterWorkUnitRelationWorkUnitKey(input.task),
	);
	if (!subjectIdentity) {
		throw new TRPCError({ code: "NOT_FOUND", message: "账本尚未记录这张任务卡的身份，暂时无法查询关联。" });
	}
	// 迁移只改变卡片当前位置，关系邻接始终属于最初登记的不可变身份。
	const subjectKey = buildInterWorkUnitRelationWorkUnitKey(subjectIdentity.kanbanBoardCard);
	const neighbors = new Map<
		string,
		{ task: KanbanBoardCardWorkUnitQualifiedReference; relations: DirectlyRelatedTaskRelationSummary[] }
	>();
	const standaloneSessionKeys = new Set<string>();
	// 10d58：另一实例上的工作单元不做原地卡片预览（本机没有它的卡片内容），单列出来给界面渲染标签与「打开」。
	const otherKanbanInstanceNeighbors = new Map<
		string,
		{ workUnit: KanbanWorkUnitOnOtherKanbanInstanceReference; relations: DirectlyRelatedTaskRelationSummary[] }
	>();
	const addRelation = (
		subject: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
		anchor: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
		summary: DirectlyRelatedTaskRelationSummary,
	) => {
		const neighbor = buildInterWorkUnitRelationWorkUnitKey(subject) === subjectKey ? anchor : subject;
		const key = buildInterWorkUnitRelationWorkUnitKey(neighbor);
		if (key === subjectKey) return;
		switch (neighbor.workUnitType) {
			case "kanban_unmanaged_standalone_agent_conversation_session":
				standaloneSessionKeys.add(key);
				return;
			case "kanban_work_unit_on_other_kanban_instance": {
				const entry = otherKanbanInstanceNeighbors.get(key) ?? { workUnit: neighbor, relations: [] };
				entry.relations.push(summary);
				otherKanbanInstanceNeighbors.set(key, entry);
				return;
			}
			case "kanban_board_card": {
				const entry = neighbors.get(key) ?? { task: neighbor, relations: [] };
				entry.relations.push(summary);
				neighbors.set(key, entry);
				return;
			}
			default:
				assertNeverWorkUnitReference(neighbor);
		}
	};
	const recordedRelationsTouchingSubject = [...(state.recordedRelationIdsByWorkUnitKey.get(subjectKey) ?? [])]
		.map((id) => state.recordedRelationsByRelationId.get(id))
		.filter((relation) => relation !== undefined);
	// 只走主体邻接索引，不克隆整条关系的 rationale / evidence，也不扫描无关工作单元。
	for (const id of state.recordedRelationIdsByWorkUnitKey.get(subjectKey) ?? []) {
		const relation = state.recordedRelationsByRelationId.get(id);
		if (!relation) continue;
		addRelation(relation.relationStatementSubjectWorkUnitRef, relation.relationStatementAnchorWorkUnitRef, {
			relationId: id,
			relationKind: relation.relationKind,
			relationClass: "recorded",
			directionFromPreviewSubject:
				buildInterWorkUnitRelationWorkUnitKey(relation.relationStatementSubjectWorkUnitRef) === subjectKey
					? "outgoing"
					: "incoming",
			mutedInPresentation: state.presentationMuteStateByRelationId.get(id)?.mutedInPresentationAt != null,
			assertionActorKind: null,
			assertionAsserterWorkUnitRef: null,
			assertionDecisionSources: [],
			anchorIdentityDeclaredByOtherKanbanInstanceUnverified:
				relation.recordedRelationKindSpecificAttributes.anchorIdentityDeclaredByOriginKanbanInstanceUnverified ===
				true,
			importedFromSourceKanbanInstanceAtClaim:
				relation.recordedRelationKindSpecificAttributes.importedFromSourceKanbanInstanceAtClaim === true,
		});
	}
	const assertedState = state.assertedInterWorkUnitRelationProjectionState;
	for (const id of assertedState.assertedRelationIdsByWorkUnitKey.get(subjectKey) ?? []) {
		const relation = assertedState.assertedRelationsByRelationId.get(id);
		if (!relation || relation.assertionEffectivenessState !== "applied_and_effective") continue;
		const registryEntry =
			ASSERTED_INTER_WORK_UNIT_RELATION_KIND_REGISTRY[
				relation.relationKind as AssertedInterWorkUnitReferenceRelationKind
			];
		addRelation(relation.relationStatementSubjectWorkUnitRef, relation.relationStatementAnchorWorkUnitRef, {
			relationId: id,
			relationKind: relation.relationKind,
			relationClass: "asserted",
			directionFromPreviewSubject:
				registryEntry?.relationEndpointSymmetry === "symmetric_unordered_endpoint_pair"
					? "symmetric"
					: buildInterWorkUnitRelationWorkUnitKey(relation.relationStatementSubjectWorkUnitRef) === subjectKey
						? "outgoing"
						: "incoming",
			mutedInPresentation: false,
			assertionActorKind: relation.relationAsserterActorKind,
			assertionAsserterWorkUnitRef: relation.relationAsserterWorkUnitRef,
			// ad16b M9：认领导入的关系按来源上的决定呈现（与 Relations 面板、邻域文本同一判据），并标出是导入的。
			assertionDecisionSources: listDecisionSourcesOfAssertedRelationIncludingSourceKanbanInstance(relation),
			importedFromSourceKanbanInstanceAtClaim:
				relation.importedFromSourceKanbanInstanceAtPeerTaskClaim !== undefined,
		});
	}
	const entries = [...neighbors.entries()]
		.map(([key, neighbor]) => {
			const identity = identities.projectionsByKanbanBoardCardWorkUnitKey.get(key);
			return {
				key,
				...neighbor,
				identity,
				mutedOnly: neighbor.relations.every((relation) => relation.mutedInPresentation),
			};
		})
		.sort(
			(left, right) => Number(left.mutedOnly) - Number(right.mutedOnly) || left.key.localeCompare(right.key, "en"),
		);
	// 仅由这一跳的身份与可见摘要决定游标寿命，无关的全局账本事件不能让翻页失败。
	const neighborhoodRevision = createHash("sha256")
		.update(
			JSON.stringify([
				subjectKey,
				[...standaloneSessionKeys].sort(),
				[...otherKanbanInstanceNeighbors.keys()].sort(),
				entries.map((entry) => [
					entry.key,
					entry.relations.slice().sort((left, right) => left.relationId.localeCompare(right.relationId, "en")),
					entry.identity?.currentWorkspaceId ?? entry.task.workspaceId,
					entry.identity?.currentFieldValueSha256ByFieldName.title,
					entry.identity?.lastKnownBoardColumnId,
					entry.identity?.permanentlyRemovedFromBoardAt,
				]),
			]),
		)
		.digest("hex");
	let offset = 0;
	if (input.cursor) {
		let decoded: z.infer<typeof previewCursorSchema>;
		try {
			decoded = previewCursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")));
		} catch {
			throw new TRPCError({ code: "BAD_REQUEST", message: "关联任务分页游标无效。" });
		}
		if (
			decoded.subjectKey !== subjectKey ||
			decoded.revision !== neighborhoodRevision ||
			decoded.offset > entries.length
		) {
			throw new TRPCError({ code: "CONFLICT", message: "RELATED_TASK_PREVIEW_PAGE_EXPIRED" });
		}
		offset = decoded.offset;
	}
	const page = entries.slice(offset, offset + (input.pageSize ?? 20));
	const hashes = [
		...new Set(
			page
				.map((entry) => entry.identity?.currentFieldValueSha256ByFieldName.title)
				.filter((hash): hash is string => Boolean(hash)),
		),
	];
	const titleValues = hashes.length
		? await reader.readRetainedTaskCardFieldValuesBySha256(hashes)
		: new Map<string, unknown>();
	return {
		subjectTask: input.task,
		entries: page.map((entry) => {
			const titleHash = entry.identity?.currentFieldValueSha256ByFieldName.title;
			const title = titleHash ? titleValues.get(titleHash) : null;
			const task = { ...entry.task, workspaceId: entry.identity?.currentWorkspaceId ?? entry.task.workspaceId };
			return {
				task,
				title: typeof title === "string" ? title : null,
				workspaceRepositoryPath:
					getWorkspacePathById(task.workspaceId) ??
					identities.workspaceRepositoryPathByWorkspaceIdObservedAtBaseline.get(task.workspaceId) ??
					null,
				lastKnownBoardColumnId: entry.identity?.lastKnownBoardColumnId ?? null,
				permanentlyRemovedFromBoardAt: entry.identity?.permanentlyRemovedFromBoardAt ?? null,
				identityKnownToLedger: Boolean(entry.identity),
				mutedOnly: entry.mutedOnly,
				relations: entry.relations,
			};
		}),
		otherKanbanInstanceWorkUnits: (() => {
			const snapshots = collectKanbanInstanceDisplayNameSnapshotsFromRecordedRelations(
				recordedRelationsTouchingSubject,
			);
			return [...otherKanbanInstanceNeighbors.entries()]
				.sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey, "en"))
				.map(([, neighbor]) => {
					let resolvedDisplayName: string | null = null;
					try {
						resolvedDisplayName =
							lookupKanbanInstanceDisplayName?.(neighbor.workUnit.owningPersistentKanbanInstanceId) ?? null;
					} catch {
						resolvedDisplayName = null;
					}
					return {
						workUnit: neighbor.workUnit,
						owningKanbanInstanceDisplayName:
							resolvedDisplayName ?? snapshots.get(neighbor.workUnit.owningPersistentKanbanInstanceId) ?? null,
						relations: neighbor.relations,
					};
				});
		})(),
		totalTaskCount: entries.length,
		mutedOnlyTaskCount: entries.filter((entry) => entry.mutedOnly).length,
		standaloneSessionCount: standaloneSessionKeys.size,
		neighborhoodRevision,
		nextCursor:
			offset + page.length < entries.length
				? Buffer.from(
						JSON.stringify({ subjectKey, revision: neighborhoodRevision, offset: offset + page.length }),
					).toString("base64url")
				: null,
	};
}
