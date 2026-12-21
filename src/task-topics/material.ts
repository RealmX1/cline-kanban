import { createHash } from "node:crypto";
import pLimit from "p-limit";
import {
	ASSERTED_INTER_WORK_UNIT_RELATION_KIND_REGISTRY,
	type AssertedInterWorkUnitReferenceRelationKind,
} from "../core/inter-work-unit-asserted-relation-kind-registry-contract";
import {
	RECORDED_INTER_WORK_UNIT_RELATION_KINDS,
	type RecordedInterWorkUnitRelationKind,
} from "../core/inter-work-unit-recorded-relation-projection-contract";
import type { RecordedInterWorkUnitRelationEndpointWorkUnitReference } from "../core/inter-work-unit-relation-ledger-event-contract";
import type { TopicAddress, TopicEdge, TopicMaterial, TopicSource } from "../core/task-topics-contract";
import {
	buildInterWorkUnitRelationWorkUnitKey,
	resolveCanonicalWorkUnitReferenceAfterProjectTransfer,
} from "../inter-work-unit-relation-ledger/kanban-board-card-identity-projection-from-ledger-events";
import { readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture } from "../inter-work-unit-relation-ledger/kanban-runtime-inter-work-unit-relation-ledger-live-capture-activation";
import { deriveProjectDisplayNameFromRepoPath } from "../projects/project-display-name";
import { listWorkspaceIndexEntries, loadWorkspaceBoardById } from "../state/workspace-state";

export function digest(value: unknown) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}
export function keyOf({ instanceId, workspaceId, taskId, createdAt }: TopicAddress) {
	return digest([instanceId, workspaceId, taskId, createdAt]);
}
const limit = pLimit(4);
export async function readLocalTopics(instanceId: string): Promise<TopicSource> {
	const projects = await listWorkspaceIndexEntries({ requireCompleteRead: true });
	const unavailableWorkspaces: string[] = [];
	const rows = (
		await Promise.all(
			projects.map(({ workspaceId, repoPath }) =>
				limit(async () => {
					const board = await loadWorkspaceBoardById(workspaceId, { requireCompleteRead: true }).catch(() => null);
					if (!board) {
						unavailableWorkspaces.push(workspaceId);
						return [];
					}
					const project = deriveProjectDisplayNameFromRepoPath(repoPath).slice(0, 128);
					return board.columns.flatMap((column) =>
						column.cards.map((card) => {
							const transfer = card.taskPeerInstanceOwnershipTransfer;
							const claim = (
								peer: string,
								ref: { workspaceId: string; taskId: string; taskIncarnationCreatedAtEpochMs: number },
								side: "released" | "active",
							) => ({
								id: transfer?.claimId ?? "",
								side,
								other: {
									instanceId: peer,
									workspaceId: ref.workspaceId,
									taskId: ref.taskId,
									createdAt: ref.taskIncarnationCreatedAtEpochMs,
								},
							});
							return {
								instanceId,
								workspaceId,
								taskId: card.id,
								createdAt: card.createdAt,
								title: card.title.slice(0, 256),
								summary: (card.taskDescription ?? "").slice(0, 120),
								project,
								claim:
									transfer?.role === "releasing_to_peer_instance" &&
									transfer.phase === "released" &&
									transfer.claimedTaskOnPeerInstance
										? claim(
												transfer.claimingPeerInstance.persistentKanbanInstanceId,
												transfer.claimedTaskOnPeerInstance,
												"released",
											)
										: transfer?.role === "claimed_from_peer_instance" && transfer.phase === "active"
											? claim(
													transfer.sourcePeerInstance.persistentKanbanInstanceId,
													transfer.sourceTask,
													"active",
												)
											: undefined,
							};
						}),
					);
				}),
			),
		)
	).flat();
	return readRecordedInterWorkUnitRelationProjectionOfActiveKanbanRuntimeLiveCapture(({ projectionState: state }) => {
		const identities = state.kanbanBoardCardIdentityProjectionState;
		const cards = rows.map((row) => {
			const ref = {
				workUnitType: "kanban_board_card" as const,
				workspaceId: row.workspaceId,
				taskId: row.taskId,
				taskIncarnationCreatedAtEpochMs: row.createdAt,
			};
			const identity = identities.projectionsByKanbanBoardCardWorkUnitKey.get(
				buildInterWorkUnitRelationWorkUnitKey(ref),
			);
			return {
				...row,
				originalWorkspaceId: identity?.kanbanBoardCard.workspaceId ?? row.workspaceId,
				aliases: identity?.workspaceIdsUsedByCard,
			};
		});
		function endpoint(ref: RecordedInterWorkUnitRelationEndpointWorkUnitReference) {
			const other = ref.workUnitType === "kanban_work_unit_on_other_kanban_instance";
			const card = other
				? ref.workUnitInOwningKanbanInstanceNamespace
				: resolveCanonicalWorkUnitReferenceAfterProjectTransfer(identities, ref);
			return card.workUnitType === "kanban_board_card"
				? keyOf({
						instanceId: other ? ref.owningPersistentKanbanInstanceId : instanceId,
						workspaceId: card.workspaceId,
						taskId: card.taskId,
						createdAt: card.taskIncarnationCreatedAtEpochMs,
					})
				: null;
		}
		const edges: TopicEdge[] = [];
		const add = (
			id: string,
			subject: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
			anchor: RecordedInterWorkUnitRelationEndpointWorkUnitReference,
			kind: TopicEdge["kind"],
			symmetric: boolean,
		) => {
			if (state.presentationMuteStateByRelationId.get(id)?.mutedInPresentationAt != null) return;
			const source = endpoint(subject),
				target = endpoint(anchor);
			if (source && target && source !== target)
				edges.push({ id: digest([instanceId, id]), source, target, kind, symmetric });
		};
		for (const [id, r] of state.recordedRelationsByRelationId) {
			const kind = r.relationKind as RecordedInterWorkUnitRelationKind;
			if (RECORDED_INTER_WORK_UNIT_RELATION_KINDS.includes(kind))
				add(id, r.relationStatementSubjectWorkUnitRef, r.relationStatementAnchorWorkUnitRef, kind, false);
		}
		for (const [id, r] of state.assertedInterWorkUnitRelationProjectionState.assertedRelationsByRelationId) {
			if (r.assertionEffectivenessState !== "applied_and_effective") continue;
			const kind = r.relationKind as AssertedInterWorkUnitReferenceRelationKind;
			const entry = ASSERTED_INTER_WORK_UNIT_RELATION_KIND_REGISTRY[kind];
			if (entry)
				add(
					id,
					r.relationStatementSubjectWorkUnitRef,
					r.relationStatementAnchorWorkUnitRef,
					kind,
					entry.relationEndpointSymmetry === "symmetric_unordered_endpoint_pair",
				);
		}
		return { cards, edges, unavailableWorkspaces };
	});
}

// 两端都能证明已交接时沿用来源代次。当前工作区只作导航地址。
export function normalizeSources(sources: TopicSource[], previous: Record<string, string> = {}) {
	const verifiedClaims: Record<string, string> = {};
	const cards = new Map<string, TopicMaterial>();
	const aliases = new Map<string, string>();
	const canonical = (card: TopicMaterial) => keyOf({ ...card, workspaceId: card.originalWorkspaceId });
	for (const { cards: rows } of sources)
		for (const row of rows) {
			const key = canonical(row);
			for (const workspaceId of row.aliases ?? []) aliases.set(keyOf({ ...row, workspaceId }), key);
			aliases.set(keyOf(row), key);
			aliases.set(key, key);
			cards.set(key, row);
		}
	for (const [key, row] of cards) {
		const claim = row.claim;
		if (claim?.side !== "active") continue;
		const stamp = digest([key, claim.id, keyOf(claim.other)]);
		const observed = aliases.get(keyOf(claim.other));
		const source = observed ? cards.get(observed) : undefined;
		const sourceKey = observed ?? previous[stamp];
		if (
			!sourceKey ||
			(observed &&
				(source?.claim?.side !== "released" ||
					source.claim.id !== claim.id ||
					aliases.get(keyOf(source.claim.other)) !== key))
		)
			continue;
		verifiedClaims[stamp] = sourceKey;
		for (const [alias, owner] of aliases) if (owner === key) aliases.set(alias, sourceKey);
		aliases.set(keyOf(row), sourceKey);
		cards.delete(key);
		cards.set(sourceKey, row);
	}
	const edges = new Map<string, TopicEdge>();
	for (const { edges: links } of sources)
		for (const edge of links) {
			const source = aliases.get(edge.source),
				target = aliases.get(edge.target);
			if (source && target && source !== target) {
				const ends = [source, target];
				if (edge.symmetric) ends.sort();
				const id = digest([edge.kind, ends]);
				edges.set(id, { ...edge, id, source, target });
			}
		}
	return { cards, verifiedClaims, edges: [...edges.values()].sort((a, b) => a.id.localeCompare(b.id)) };
}
