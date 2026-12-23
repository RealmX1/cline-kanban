import dagre from "@dagrejs/dagre";
import type { RecordedInterWorkUnitRelationEndpointWorkUnitReference } from "@runtime-inter-work-unit-relation-ledger-event-contract";
import type { RelationModelingPreviewResponse } from "@runtime-work-unit-relation-modeling-api-contract";
import { Background, Controls, type Edge, MarkerType, type Node, Position, ReactFlow } from "@xyflow/react";
import { type MouseEvent, useMemo, useRef } from "react";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { cn } from "@/components/ui/cn";
import {
	assertNeverRecordedRelationEndpointWorkUnitType,
	describeWorkUnitOnOtherKanbanInstance,
} from "@/hooks/work-unit-on-other-kanban-instance-display";
import {
	getReferenceRelationDisplayLabel,
	isReferenceRelationUndirected,
	RELATION_GRAPH_LABELS,
	resolveRelationBoardStagePresentation,
} from "@/hooks/work-unit-relation-kind-display-labels";
import { useMeasure } from "@/utils/react-use";
import "@xyflow/react/dist/style.css";

// 10d58：节点副标题按端点类型穷尽分派；另一台设备上的工作单元标出所属设备，不能被当成独立会话。
function describeRelationGraphNodeSubtitle(
	workUnit: RecordedInterWorkUnitRelationEndpointWorkUnitReference | undefined,
	owningKanbanInstanceDisplayName: string | null | undefined,
	stageLabel: string | null,
): string {
	if (!workUnit) return "身份未知";
	switch (workUnit.workUnitType) {
		case "kanban_board_card":
			return stageLabel
				? `${stageLabel} · ${workUnit.workspaceId} · ${workUnit.taskId}`
				: `${workUnit.workspaceId} · ${workUnit.taskId}`;
		case "kanban_unmanaged_standalone_agent_conversation_session":
			return "独立会话";
		case "kanban_work_unit_on_other_kanban_instance":
			return `${RELATION_GRAPH_LABELS.work_unit_on_other_kanban_instance} · ${describeWorkUnitOnOtherKanbanInstance(workUnit, owningKanbanInstanceDisplayName)}`;
		default:
			return assertNeverRecordedRelationEndpointWorkUnitType(workUnit);
	}
}

function resolveSavedGraphEdgeStroke(relationKind: string): { stroke: string; strokeWidth: number } {
	if (relationKind.startsWith("provenance_") || relationKind.startsWith("interaction_")) {
		return { stroke: "var(--color-text-tertiary)", strokeWidth: 1.4 };
	}
	// 所有已保存关系一律实线（虚线严格留给待新增/待修改/待撤销，与建模页图例一致）；普通关联用细浅灰实线降噪。
	if (relationKind === "reference_is_generally_related_with") {
		return { stroke: "var(--color-border-bright)", strokeWidth: 1.2 };
	}
	if (
		relationKind === "reference_fixes_defects_in_produced_outputs_of" ||
		relationKind === "reference_is_cross_repository_counterpart_with"
	) {
		return { stroke: "var(--color-status-purple)", strokeWidth: 1.6 };
	}
	if (relationKind === "reference_reuses_produced_outputs_of") {
		return { stroke: "var(--color-status-cyan)", strokeWidth: 1.6 };
	}
	if (relationKind === "reference_diagnoses_agent_execution_trajectory_of") {
		return { stroke: "var(--color-status-orange)", strokeWidth: 1.6 };
	}
	return { stroke: "var(--color-status-blue)", strokeWidth: 1.6 };
}

// 计算选中节点到当前任务（根节点）的所有最短连通路径（含与选中节点直接相连的边），避免二跳/三跳节点的高亮把通往根的中间路径压暗。
function collectHighlightedGraphPathFromRootToSelected(
	rootKey: string,
	selectedKey: string,
	relations: readonly RelationModelingPreviewResponse["relations"][number][],
): { highlightedNodeKeys: Set<string>; highlightedRelationIds: Set<string> } {
	const highlightedNodeKeys = new Set<string>([selectedKey]);
	const highlightedRelationIds = new Set<string>();
	if (selectedKey === rootKey) {
		for (const relation of relations) {
			if (relation.subjectKey === rootKey || relation.anchorKey === rootKey) {
				highlightedNodeKeys.add(relation.subjectKey);
				highlightedNodeKeys.add(relation.anchorKey);
				highlightedRelationIds.add(relation.relationId);
			}
		}
		return { highlightedNodeKeys, highlightedRelationIds };
	}
	const adjacency = new Map<string, Array<{ neighbor: string; relationId: string }>>();
	const addNeighbor = (from: string, to: string, relationId: string) => {
		const list = adjacency.get(from) ?? [];
		list.push({ neighbor: to, relationId });
		adjacency.set(from, list);
	};
	for (const relation of relations) {
		addNeighbor(relation.subjectKey, relation.anchorKey, relation.relationId);
		addNeighbor(relation.anchorKey, relation.subjectKey, relation.relationId);
	}
	const distanceByKey = new Map<string, number>([[rootKey, 0]]);
	const predecessors = new Map<string, Array<{ prev: string; relationId: string }>>();
	const queue: string[] = [rootKey];
	for (let head = 0; head < queue.length; head += 1) {
		const current = queue[head]!;
		const currentDistance = distanceByKey.get(current)!;
		const selectedDistance = distanceByKey.get(selectedKey);
		if (selectedDistance !== undefined && currentDistance >= selectedDistance) continue;
		for (const edge of adjacency.get(current) ?? []) {
			const nextDistance = currentDistance + 1;
			const knownDistance = distanceByKey.get(edge.neighbor);
			if (knownDistance === undefined) {
				distanceByKey.set(edge.neighbor, nextDistance);
				predecessors.set(edge.neighbor, [{ prev: current, relationId: edge.relationId }]);
				queue.push(edge.neighbor);
			} else if (knownDistance === nextDistance) {
				predecessors.get(edge.neighbor)!.push({ prev: current, relationId: edge.relationId });
			}
		}
	}
	if (distanceByKey.has(selectedKey)) {
		const backtrackQueue: string[] = [selectedKey];
		const visitedBacktrack = new Set<string>([selectedKey]);
		for (let head = 0; head < backtrackQueue.length; head += 1) {
			const current = backtrackQueue[head]!;
			for (const entry of predecessors.get(current) ?? []) {
				highlightedNodeKeys.add(entry.prev);
				highlightedRelationIds.add(entry.relationId);
				if (!visitedBacktrack.has(entry.prev)) {
					visitedBacktrack.add(entry.prev);
					backtrackQueue.push(entry.prev);
				}
			}
		}
	} else {
		for (const relation of relations) {
			if (relation.subjectKey === selectedKey || relation.anchorKey === selectedKey) {
				highlightedNodeKeys.add(relation.subjectKey);
				highlightedNodeKeys.add(relation.anchorKey);
				highlightedRelationIds.add(relation.relationId);
			}
		}
	}
	return { highlightedNodeKeys, highlightedRelationIds };
}

export { REFERENCE_RELATION_LABELS, RELATION_GRAPH_LABELS } from "@/hooks/work-unit-relation-kind-display-labels";

export const RELATION_PREVIEW_STATE_LABELS = {
	saved: "已保存",
	pending_addition: "待新增",
	pending_revision: "待修改",
	pending_revocation: "待撤销",
};

export function ReferenceRelationModelingGraph({
	preview,
	rootTitle,
	onSelectWorkUnit,
	onHoverWorkUnit,
	onLeaveWorkUnit,
	onFocusWorkUnit,
	viewportResetKey,
	expanded = false,
	fillHeight = false,
	selectedWorkUnitKey = null,
}: {
	preview: RelationModelingPreviewResponse;
	rootTitle: string;
	onSelectWorkUnit: (key: string, trigger: HTMLElement | null) => void;
	onHoverWorkUnit?: (key: string, trigger: HTMLElement | null) => void;
	onLeaveWorkUnit?: () => void;
	onFocusWorkUnit?: (key: string, trigger: HTMLElement | null) => void;
	viewportResetKey: string;
	expanded?: boolean;
	fillHeight?: boolean;
	selectedWorkUnitKey?: string | null;
}) {
	const nodeReceivingPointerFocus = useRef<string | null>(null);
	const nodeTrigger = (event: MouseEvent): HTMLElement | null =>
		event.target instanceof Element ? event.target.closest<HTMLElement>(".react-flow__node") : null;
	const [measureGraphContainer, { width: graphContainerWidth, height: graphContainerHeight }] =
		useMeasure<HTMLDivElement>();
	const layoutOrientation = useRef<{ rootKey: string; vertical: boolean } | null>(null);
	if (
		graphContainerWidth > 0 &&
		graphContainerHeight > 0 &&
		layoutOrientation.current?.rootKey !== preview.rootWorkUnitKey
	)
		layoutOrientation.current = { rootKey: preview.rootWorkUnitKey, vertical: graphContainerWidth < 560 };
	// 首次 fitView 等待有效尺寸和最终布局；后续零尺寸不卸载图，保留手工视口。
	const hasInitializedCurrentRootLayout = layoutOrientation.current?.rootKey === preview.rootWorkUnitKey;
	const useVerticalLayout = layoutOrientation.current?.vertical ?? false;
	// 仅在图结构或布局方向变化时运行 dagre，避免选中或悬停节点触发整图重排。
	const baseGraph = useMemo(() => {
		const layout = new dagre.graphlib.Graph({ multigraph: true })
			.setGraph({ rankdir: useVerticalLayout ? "TB" : "LR", nodesep: 30, ranksep: useVerticalLayout ? 56 : 105 })
			.setDefaultEdgeLabel(() => ({}));
		const entries = new Map(preview.workUnits.map((entry) => [entry.workUnitKey, entry]));
		const keys = new Set([
			preview.rootWorkUnitKey,
			...preview.relations.flatMap((relation) => [relation.subjectKey, relation.anchorKey]),
		]);
		for (const key of keys) layout.setNode(key, { width: 196, height: 64 });
		for (const edge of preview.relations) layout.setEdge(edge.subjectKey, edge.anchorKey, {}, edge.relationId);
		dagre.layout(layout);
		const nodes: Array<{ node: Node; isRoot: boolean; baseOpacity: number }> = [...keys].map((key) => {
			const entry = entries.get(key);
			const currentWorkUnitReference = entry?.kanbanBoardCardIdentity?.kanbanBoardCard ?? entry?.workUnit;
			const isRoot = key === preview.rootWorkUnitKey;
			const title = isRoot
				? rootTitle
				: (entry?.kanbanBoardCardIdentity?.currentTitle ?? entry?.workUnitDisplayLabel ?? key);
			const stagePresentation = resolveRelationBoardStagePresentation({
				lastKnownBoardColumnId: entry?.kanbanBoardCardIdentity?.lastKnownBoardColumnId,
				isTombstone: entry?.kanbanBoardCardIdentity?.permanentlyRemovedFromBoardAt != null,
			});
			const baseOpacity = stagePresentation?.isMutedTerminal && !isRoot ? 0.82 : 1;
			const position = layout.node(key);
			return {
				isRoot,
				baseOpacity,
				node: {
					id: key,
					sourcePosition: useVerticalLayout ? Position.Bottom : Position.Right,
					targetPosition: useVerticalLayout ? Position.Top : Position.Left,
					position: { x: position.x - 98, y: position.y - 32 },
					data: {
						label: (
							<div className="relative flex min-w-0 items-stretch gap-2 text-left">
								{stagePresentation ? (
									<span
										className="w-1 shrink-0 self-stretch rounded-full"
										style={{ backgroundColor: stagePresentation.dotColorCssVar }}
										aria-hidden="true"
									/>
								) : null}
								<div className="min-w-0 flex-1">
									<div className="truncate text-xs font-medium text-text-primary" title={title}>
										{title}
									</div>
									<div className="mt-1 flex min-w-0 items-center gap-1 text-[11px] text-text-secondary">
										{!isRoot &&
										currentWorkUnitReference?.workUnitType ===
											"kanban_unmanaged_standalone_agent_conversation_session" ? (
											<AgentBrandIcon
												agentId={currentWorkUnitReference.conversationSessionHostKanbanAgentId}
												size={11}
											/>
										) : null}
										<span className="truncate">
											{isRoot
												? stagePresentation
													? `当前任务 · ${stagePresentation.label}`
													: "当前任务"
												: describeRelationGraphNodeSubtitle(
														currentWorkUnitReference,
														entry?.owningKanbanInstanceDisplayName,
														stagePresentation?.label ?? null,
													)}
										</span>
									</div>
								</div>
							</div>
						),
					},
					style: {
						width: 196,
						height: 64,
						padding: "8px 10px",
						background: isRoot
							? "color-mix(in srgb, var(--color-accent) 12%, var(--color-surface-2))"
							: "var(--color-surface-2)",
						color: "var(--color-text-primary)",
						border: isRoot ? "2px solid var(--color-accent)" : "1px solid var(--color-border-bright)",
						borderRadius: 6,
						opacity: baseOpacity,
					},
					ariaLabel: title,
					draggable: false,
					connectable: false,
				},
			};
		});
		const edges: Edge[] = preview.relations.map((relation) => {
			const baseLabel = `${getReferenceRelationDisplayLabel(relation.relationKind, relation.assertedRelation?.assertedRelationKindSpecificAttributes ?? relation.assertedRelationKindSpecificAttributes)}${isReferenceRelationUndirected(relation.relationKind) ? "（无方向）" : ""}`;
			const stateSuffix =
				relation.relationPresentationState === "saved"
					? ""
					: ` · ${RELATION_PREVIEW_STATE_LABELS[relation.relationPresentationState]}`;
			const savedStroke = resolveSavedGraphEdgeStroke(relation.relationKind);
			const stroke =
				relation.relationPresentationState === "pending_revocation"
					? "var(--color-status-red)"
					: relation.relationPresentationState === "saved"
						? savedStroke.stroke
						: "var(--color-accent)";
			const strokeDasharray = relation.relationPresentationState === "saved" ? undefined : "5 4";
			return {
				id: relation.relationId,
				source: relation.subjectKey,
				target: relation.anchorKey,
				label: `${baseLabel}${stateSuffix}`,
				markerEnd: isReferenceRelationUndirected(relation.relationKind)
					? undefined
					: { type: MarkerType.ArrowClosed, color: stroke },
				style: {
					stroke,
					strokeWidth: relation.relationPresentationState === "saved" ? savedStroke.strokeWidth : 1.8,
					strokeDasharray,
					opacity: 1,
				},
				labelStyle: { fill: "var(--color-text-primary)", fontSize: 10.5, opacity: 1 },
				labelBgStyle: { fill: "var(--color-surface-1)", fillOpacity: 0.92 },
				labelBgPadding: [4, 2] as [number, number],
				labelBgBorderRadius: 4,
				reconnectable: false,
			};
		});
		return { keys, nodes, edges };
	}, [preview, rootTitle, useVerticalLayout]);

	const graph = useMemo(() => {
		if (!selectedWorkUnitKey || !baseGraph.keys.has(selectedWorkUnitKey)) {
			return {
				nodes: baseGraph.nodes.map((entry) => entry.node),
				edges: baseGraph.edges,
			};
		}
		const { highlightedNodeKeys, highlightedRelationIds } = collectHighlightedGraphPathFromRootToSelected(
			preview.rootWorkUnitKey,
			selectedWorkUnitKey,
			preview.relations,
		);
		return {
			nodes: baseGraph.nodes.map(({ node, isRoot, baseOpacity }) => {
				const isSelectedNode = node.id === selectedWorkUnitKey;
				const isDimmed = !highlightedNodeKeys.has(node.id);
				return {
					...node,
					style: {
						...node.style,
						border: isSelectedNode
							? "2px solid var(--color-accent-hover)"
							: isRoot
								? "2px solid var(--color-accent)"
								: "1px solid var(--color-border-bright)",
						opacity: isDimmed ? 0.35 : baseOpacity,
					},
				};
			}),
			edges: baseGraph.edges.map((edge) => {
				const isDimmed = !highlightedRelationIds.has(edge.id);
				return {
					...edge,
					style: { ...edge.style, opacity: isDimmed ? 0.2 : 1 },
					labelStyle: { ...edge.labelStyle, opacity: isDimmed ? 0.25 : 1 },
				};
			}),
		};
	}, [baseGraph, preview.rootWorkUnitKey, preview.relations, selectedWorkUnitKey]);
	return (
		<div
			ref={measureGraphContainer}
			className={cn(
				"min-w-0 overflow-hidden bg-surface-0",
				fillHeight
					? "h-full min-h-[240px] flex-1"
					: cn(
							"rounded-md border border-border-bright",
							expanded ? "h-[max(360px,calc(100dvh-16rem))]" : "h-[360px]",
						),
			)}
			role="group"
			aria-label="任务多跳关系图"
			onPointerDownCapture={(event) => {
				const node = (event.target as HTMLElement).closest<HTMLElement>(".react-flow__node");
				nodeReceivingPointerFocus.current = node?.dataset.id ?? null;
				// 点击产生的 focus 不能先改变布局，否则 Dialog 滚动后 pointerup 会错过原节点。
				onLeaveWorkUnit?.();
			}}
			onPointerUpCapture={() => {
				nodeReceivingPointerFocus.current = null;
			}}
			onPointerCancel={() => {
				nodeReceivingPointerFocus.current = null;
			}}
			onPointerLeave={() => {
				nodeReceivingPointerFocus.current = null;
			}}
			onFocusCapture={(event) => {
				const node = event.target.closest<HTMLElement>(".react-flow__node");
				if (node?.dataset.id && nodeReceivingPointerFocus.current !== node.dataset.id)
					onFocusWorkUnit?.(node.dataset.id, node);
			}}
			onKeyDownCapture={(event) => {
				if (event.key !== "Enter" && event.key !== " ") return;
				const node = (event.target as HTMLElement).closest<HTMLElement>(".react-flow__node");
				if (!node?.dataset.id) return;
				event.preventDefault();
				event.stopPropagation();
				onSelectWorkUnit(node.dataset.id, node);
			}}
		>
			{hasInitializedCurrentRootLayout && (
				<ReactFlow
					key={viewportResetKey}
					nodes={graph.nodes}
					edges={graph.edges}
					fitView
					fitViewOptions={{ padding: 0.18, maxZoom: 1 }}
					nodesDraggable={false}
					nodesConnectable={false}
					edgesReconnectable={false}
					onNodeClick={(event, node) => onSelectWorkUnit(node.id, nodeTrigger(event))}
					onNodeMouseEnter={(event, node) => {
						if (!nodeReceivingPointerFocus.current) onHoverWorkUnit?.(node.id, nodeTrigger(event));
					}}
					onNodeMouseLeave={onLeaveWorkUnit}
					minZoom={0.2}
					maxZoom={1.8}
					colorMode="dark"
					ariaLabelConfig={{
						"controls.zoomIn.ariaLabel": "放大关系图",
						"controls.zoomOut.ariaLabel": "缩小关系图",
						"controls.fitView.ariaLabel": "显示完整关系图",
					}}
				>
					<Background />
					<Controls showInteractive={false} />
				</ReactFlow>
			)}
		</div>
	);
}
