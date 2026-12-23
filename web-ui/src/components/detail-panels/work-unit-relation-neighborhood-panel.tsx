import * as Popover from "@radix-ui/react-popover";
import type { InterWorkUnitRelationAssertionWriteResponse } from "@runtime-work-unit-relation-assertion-write-api-contract";
import type { RelationModelingPreviewResponse } from "@runtime-work-unit-relation-modeling-api-contract";
import {
	Bell,
	BellOff,
	ChevronDown,
	ChevronRight,
	Ellipsis,
	GitBranch,
	List,
	Maximize2,
	Plus,
	RefreshCw,
	SlidersHorizontal,
	TriangleAlert,
	Waypoints,
} from "lucide-react";
import { type MouseEventHandler, type ReactElement, type ReactNode, useCallback, useEffect, useState } from "react";
import { showAppToast } from "@/components/app-toaster";
import { ReferenceRelationModelingEditor } from "@/components/detail-panels/reference-relation-modeling-editor";
import { ReferenceRelationModelingGraph } from "@/components/detail-panels/reference-relation-modeling-graph";
import { RelationTaskCardPreviewLayout } from "@/components/detail-panels/relation-task-card-preview-layout";
import { WorkUnitRelationAddReferenceRelationDialog } from "@/components/detail-panels/work-unit-relation-add-reference-relation-dialog";
import { WorkUnitRelationAssertedRelationsSection } from "@/components/detail-panels/work-unit-relation-asserted-relations-section";
import {
	formatEpochMsAsUtcMinuteForRelationTooltip,
	RelationNeighborhoodSectionHeading,
	RelationNeighborWorkUnitReference,
	RelationStatusBadge,
} from "@/components/detail-panels/work-unit-relation-neighborhood-panel-neighbor-reference-and-badges";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { Spinner } from "@/components/ui/spinner";
import { ExpandedForegroundViewSurface } from "@/expanded-foreground-view/expanded-foreground-view-surface";
import { useExpandedForegroundViewSurface } from "@/expanded-foreground-view/use-expanded-foreground-view-surface";
import { useRecoverableForegroundRead } from "@/expanded-foreground-view/use-recoverable-foreground-read";
import { buildRelationTaskCardPreviewTargetFromDisplayEntry } from "@/hooks/relation-task-card-preview-target";
import { useReferenceRelationModelingEditor } from "@/hooks/use-reference-relation-modeling-editor";
import { useRelationTaskCardPreview } from "@/hooks/use-relation-task-card-preview";
import {
	useWorkUnitRelationNeighborhoodPanelOfKanbanBoardCard,
	type WorkUnitRelationNeighborhoodPanelController,
} from "@/hooks/use-work-unit-relation-neighborhood-panel-of-kanban-board-card";
import type { WorkUnitAssertedRelationNeighborhoodPresentation } from "@/hooks/work-unit-asserted-relation-neighborhood-presentation-model";
import {
	getRecordedRelationDirectionLabel,
	RELATION_GRAPH_LABELS,
} from "@/hooks/work-unit-relation-kind-display-labels";
import type {
	WorkUnitRelationNeighborhoodPanelPresentation,
	WorkUnitRelationSentenceFromPanelSubjectPerspective,
} from "@/hooks/work-unit-relation-neighborhood-panel-presentation-model";
import { readRelationModelingPreview } from "@/runtime/work-unit-relation-modeling-query";
import type { WorkUnitRelationNeighborhoodSummaryReadFailure } from "@/runtime/work-unit-relation-neighborhood-summary-query";

// dd2db Relations 面板：右侧工作台默认主栏目（也兼容手机 Sessions 页内可折叠形态）。
// 窄栏只提供纯浏览视图：
// - summary：一度关系列表（全中文紧凑卡片 + 对端 Stage 胶囊 + 同项目去噪 + 单方面声明引用块隔离）；
// - graph：窄栏纯浏览多跳关系图（独立只读 preview 请求，不读取也不回写建模草稿；支持 1/2/3 跳切换与连通路径高亮）。
// 完整批量建模编辑器（ReferenceRelationModelingEditor）仅在全屏前台视图挂载（或无前台目标时降级内联），
// 一旦打开即保持挂载以便退出再返回全屏时保留图谱视口与未暂存表单。

type NarrowRelationsBrowseViewMode = "summary" | "graph";

const RELATION_NEIGHBORHOOD_READ_FAILURE_HEADLINE_BY_READ_FAILURE_KIND: Record<
	WorkUnitRelationNeighborhoodSummaryReadFailure["readFailureKind"],
	string
> = {
	inter_work_unit_relation_ledger_unavailable: "关系暂不可用",
	kanban_board_card_not_known_to_inter_work_unit_relation_ledger: "关系账本还不认识这张卡",
	bare_task_id_matches_more_than_one_kanban_board_card: "这个任务 id 对应多张卡，无法确定是哪一张",
	unexpected_relation_neighborhood_read_failure: "读取关系失败",
};

function countListedRelationsInPresentation(
	presentation: WorkUnitRelationNeighborhoodPanelPresentation,
	assertedRelationNeighborhoodPresentation: WorkUnitAssertedRelationNeighborhoodPresentation,
): number {
	return (
		presentation.visibleSections.reduce((total, section) => total + section.relationSentences.length, 0) +
		presentation.collapsedCountGroups.reduce((total, group) => total + group.collapsedRelationSentences.length, 0) +
		assertedRelationNeighborhoodPresentation.effectiveAssertedRelationCount
	);
}

function describeReferenceRelationAssertionWriteSuccessForToast(
	writeResponse: InterWorkUnitRelationAssertionWriteResponse,
): string {
	if (writeResponse.relationAssertionWriteOutcome === "reassertion_merged_into_already_effective_assertion") {
		return "这条关系已经存在，这次填写的内容已合并进原关系。";
	}
	return `已添加关系：${writeResponse.relationStatementReadFromSubjectPerspective}`;
}

// 窄栏纯浏览多跳关系图的只读读取 hook：绝不加载或持久化建模草稿，同时复用统一的可恢复读取（超时、自动重试与断网恢复）。
function useReadOnlyMultiHopRelationGraphPreview(input: {
	workspaceId: string | null;
	taskId: string;
	taskIncarnationCreatedAtEpochMs?: number;
	depth: 1 | 2 | 3;
	active: boolean;
}) {
	const { workspaceId, taskId, taskIncarnationCreatedAtEpochMs, depth, active } = input;
	const subjectKey = `${workspaceId ?? ""}\u0000${taskId}\u0000${taskIncarnationCreatedAtEpochMs ?? "current"}`;
	const readPreview = useCallback(
		async (signal: AbortSignal): Promise<{ preview: RelationModelingPreviewResponse; depth: 1 | 2 | 3 }> => {
			if (!workspaceId) throw new Error("缺少项目归属。");
			const preview = await readRelationModelingPreview(
				workspaceId,
				{
					workUnit:
						taskIncarnationCreatedAtEpochMs !== undefined
							? {
									workUnitSelectorKind: "kanban_board_card_by_qualified_reference",
									kanbanBoardCard: {
										workUnitType: "kanban_board_card",
										workspaceId,
										taskId,
										taskIncarnationCreatedAtEpochMs,
									},
								}
							: {
									workUnitSelectorKind: "kanban_board_card_by_bare_task_id",
									bareTaskId: taskId,
									workspaceId,
								},
					draftTaskTitle: "本 Task",
					relationNeighborhoodDepth: depth,
					referenceRelationDrafts: [],
					relationRevocations: [],
				},
				signal,
			);
			return { preview, depth };
		},
		[workspaceId, taskId, taskIncarnationCreatedAtEpochMs, depth],
	);
	const previewRead = useRecoverableForegroundRead({
		identity: `${subjectKey}:${depth}`,
		retainedValueScopeIdentity: subjectKey,
		read: readPreview,
		enabled: active && workspaceId !== null,
		workspaceId: workspaceId ?? undefined,
	});
	return {
		preview: previewRead.value?.preview ?? null,
		loadedDepth: previewRead.value?.depth ?? depth,
		error: previewRead.error,
		loading: active && previewRead.loading,
		refresh: () => {
			void previewRead.refresh();
		},
	};
}

function RecordedRelationSentenceRow({
	relationSentence,
	controller,
}: {
	relationSentence: WorkUnitRelationSentenceFromPanelSubjectPerspective;
	controller: WorkUnitRelationNeighborhoodPanelController;
}): ReactElement {
	const isMutedInPresentation = relationSentence.relationMutedInPresentationAt !== null;
	const isMuteToggleInFlight = controller.relationIdsWithPresentationMuteToggleInFlight.has(
		relationSentence.relationId,
	);
	const relationDetailParts: string[] = [];
	if (relationSentence.relationOccurrenceCountAcrossTaskMutationEventKinds > 0) {
		relationDetailParts.push(`${relationSentence.relationOccurrenceCountAcrossTaskMutationEventKinds} 次`);
	}
	if (relationSentence.changedKanbanBoardCardFieldNames.length > 0) {
		relationDetailParts.push(`字段：${relationSentence.changedKanbanBoardCardFieldNames.join(", ")}`);
	}
	const currentTaskIsSubject = relationSentence.panelSubjectRoleInRelationStatement === "relation_statement_subject";
	const directionBadgeLabel = getRecordedRelationDirectionLabel(relationSentence.relationKind, currentTaskIsSubject);
	const muteToggleButtonClickHandler: MouseEventHandler<HTMLButtonElement> =
		controller.createRecordedRelationMuteToggleButtonClickHandler(
			relationSentence.relationId,
			!isMutedInPresentation,
		);
	return (
		<div
			className={cn(
				"group rounded-md border border-border bg-surface-2 px-2.5 py-1.5 transition-colors hover:border-border-bright",
				isMutedInPresentation && "opacity-60",
			)}
			data-relation-id={relationSentence.relationId}
			title={`首次 ${formatEpochMsAsUtcMinuteForRelationTooltip(relationSentence.relationFirstEstablishedAt)} · 最近 ${formatEpochMsAsUtcMinuteForRelationTooltip(relationSentence.relationLastUpdatedAt)}`}
		>
			<div className="flex items-start gap-1.5">
				<div className="min-w-0 flex-1 text-xs leading-5">
					<div className="flex flex-wrap items-center gap-1.5">
						<RelationStatusBadge
							className={
								relationSentence.isCreationTimePrimaryProvenanceOfRelationStatementSubjectCard
									? "bg-status-blue/15 text-status-blue"
									: "bg-surface-3 text-text-secondary"
							}
						>
							{directionBadgeLabel}
						</RelationStatusBadge>
						<RelationNeighborWorkUnitReference
							neighbor={relationSentence.counterpartNeighbor}
							openNeighborKanbanBoardCardInItsProject={controller.openNeighborKanbanBoardCardInItsProject}
						/>
					</div>
					{relationSentence.isCreationTimePrimaryProvenanceOfRelationStatementSubjectCard ||
					relationDetailParts.length > 0 ||
					relationSentence.isAnchorIdentityDeclaredByOtherKanbanInstanceUnverified ||
					relationSentence.isImportedFromSourceKanbanInstanceAtClaim ||
					isMutedInPresentation ? (
						<div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-text-tertiary">
							{relationSentence.isCreationTimePrimaryProvenanceOfRelationStatementSubjectCard ? (
								<RelationStatusBadge className="bg-status-blue/15 text-status-blue">
									创建时主来源
								</RelationStatusBadge>
							) : null}
							{relationSentence.isAnchorIdentityDeclaredByOtherKanbanInstanceUnverified ? (
								<RelationStatusBadge className="bg-status-orange/15 text-status-orange">
									{RELATION_GRAPH_LABELS.anchor_identity_declared_by_other_kanban_instance_unverified}
								</RelationStatusBadge>
							) : null}
							{relationSentence.isImportedFromSourceKanbanInstanceAtClaim ? (
								<RelationStatusBadge className="bg-status-purple/15 text-status-purple">
									{RELATION_GRAPH_LABELS.creation_origin_imported_from_source_kanban_instance_at_claim}
								</RelationStatusBadge>
							) : null}
							{isMutedInPresentation ? (
								<RelationStatusBadge className="bg-surface-3 text-text-tertiary">已静音</RelationStatusBadge>
							) : null}
							{relationDetailParts.length > 0 ? <span>{relationDetailParts.join(" · ")}</span> : null}
						</div>
					) : null}
				</div>
				<Button
					variant="ghost"
					size="xs"
					className="shrink-0 opacity-75 group-hover:opacity-100"
					icon={
						isMuteToggleInFlight ? (
							<Spinner size={11} />
						) : isMutedInPresentation ? (
							<Bell size={12} />
						) : (
							<BellOff size={12} />
						)
					}
					aria-label={isMutedInPresentation ? "取消静音这条关系" : "静音这条关系"}
					title={
						isMutedInPresentation ? "取消静音：重新在邻域摘要里列出" : "静音：只在展示里隐藏，关系本身照常记录"
					}
					disabled={isMuteToggleInFlight}
					onClick={muteToggleButtonClickHandler}
				/>
			</div>
		</div>
	);
}

function ExpandableRelationSentenceGroup({
	groupHeaderContent,
	groupAccessibleLabel,
	relationSentences,
	controller,
}: {
	groupHeaderContent: ReactNode;
	groupAccessibleLabel: string;
	relationSentences: WorkUnitRelationSentenceFromPanelSubjectPerspective[];
	controller: WorkUnitRelationNeighborhoodPanelController;
}): ReactElement {
	const [isGroupExpanded, setIsGroupExpanded] = useState(false);
	return (
		<div>
			<button
				type="button"
				onClick={() => setIsGroupExpanded((current) => !current)}
				aria-expanded={isGroupExpanded}
				aria-label={groupAccessibleLabel}
				className="inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-surface-2 px-2.5 py-0.5 text-left text-[11px] text-text-secondary hover:border-border-bright hover:bg-surface-3 hover:text-text-primary"
			>
				{isGroupExpanded ? (
					<ChevronDown size={11} className="shrink-0 text-text-tertiary" />
				) : (
					<ChevronRight size={11} className="shrink-0 text-text-tertiary" />
				)}
				<span className="min-w-0 truncate">{groupHeaderContent}</span>
			</button>
			{isGroupExpanded ? (
				<div className="mt-1.5 flex flex-col gap-1.5">
					{relationSentences.map((relationSentence) => (
						<RecordedRelationSentenceRow
							key={relationSentence.relationId}
							relationSentence={relationSentence}
							controller={controller}
						/>
					))}
				</div>
			) : null}
		</div>
	);
}

function LoadedRelationNeighborhoodBody({
	presentation,
	assertedRelationNeighborhoodPresentation,
	controller,
	onOpenAddRelationDialog,
	canAddRelation,
}: {
	presentation: WorkUnitRelationNeighborhoodPanelPresentation;
	assertedRelationNeighborhoodPresentation: WorkUnitAssertedRelationNeighborhoodPresentation;
	controller: WorkUnitRelationNeighborhoodPanelController;
	onOpenAddRelationDialog?: () => void;
	canAddRelation: boolean;
}): ReactElement {
	const subjectSelfReference = presentation.panelSubjectSelfReferenceInSentence;
	const isCompletelyEmpty =
		presentation.hasNoRecordedRelationAtAll &&
		assertedRelationNeighborhoodPresentation.effectiveAssertedRelationCount === 0;
	const conflictNotice =
		presentation.conversationSessionOwnershipConflictCount > 0 ? (
			<div className="flex items-start gap-1.5 rounded-md border border-status-orange/40 bg-status-orange/10 px-2.5 py-1.5 text-[11px] text-status-orange">
				<TriangleAlert size={12} className="mt-0.5 shrink-0" />
				<span>
					{presentation.conversationSessionOwnershipConflictCount}{" "}
					处共享会话冲突：一张已把会话交给别的卡的卡，又续跑了同一个会话。
				</span>
			</div>
		) : null;
	if (isCompletelyEmpty) {
		return (
			<>
				{conflictNotice}
				<div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-6 text-center">
					<div className="flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-surface-2 text-text-tertiary">
						<Waypoints size={16} />
					</div>
					<div className="text-xs font-medium text-text-primary">暂未关联其他任务</div>
					<p className="max-w-56 text-[11px] leading-4 text-text-tertiary">
						关联上下游任务、修复目标或跨项目对应卡，Agent 启动时也会参考这些关系上下文。
					</p>
					{canAddRelation && onOpenAddRelationDialog ? (
						<Button
							variant="default"
							size="xs"
							icon={<Plus size={12} />}
							className="mt-1"
							onClick={onOpenAddRelationDialog}
						>
							添加关联任务
						</Button>
					) : null}
				</div>
			</>
		);
	}
	return (
		<>
			{conflictNotice}
			{presentation.visibleSections.map((section) => (
				<section
					key={section.neighborhoodSummarySectionPriority}
					aria-label={section.neighborhoodSummarySectionTitle}
				>
					<RelationNeighborhoodSectionHeading>
						<span>
							{section.neighborhoodSummarySectionTitle}（{section.relationSentences.length}）
						</span>
					</RelationNeighborhoodSectionHeading>
					<div className="flex flex-col gap-1.5">
						{section.relationSentences.map((relationSentence) => (
							<RecordedRelationSentenceRow
								key={relationSentence.relationId}
								relationSentence={relationSentence}
								controller={controller}
							/>
						))}
					</div>
				</section>
			))}
			{/* 断言型（参照）关系排在来源、需求修订之后、折叠计数之前（与 runtime 邻域摘要的分区顺序一致）。 */}
			<WorkUnitRelationAssertedRelationsSection
				assertedRelationNeighborhoodPresentation={assertedRelationNeighborhoodPresentation}
				panelSubjectSelfReferenceInSentence={subjectSelfReference}
				controller={controller}
			/>
			{presentation.collapsedCountGroups.length > 0 ||
			presentation.mutedInPresentationRelationSentences.length > 0 ? (
				<div className="mt-1 flex flex-col gap-1.5 border-t border-border pt-2">
					{presentation.collapsedCountGroups.length > 0 ? (
						<section aria-label="折叠（仅计数）" className="flex flex-col gap-1.5">
							{presentation.collapsedCountGroups.map((collapsedCountGroup) => {
								const firstSentence = collapsedCountGroup.collapsedRelationSentences[0];
								const isSubject =
									firstSentence?.panelSubjectRoleInRelationStatement === "relation_statement_subject";
								const label = getRecordedRelationDirectionLabel(collapsedCountGroup.relationKind, isSubject);
								return (
									<ExpandableRelationSentenceGroup
										key={collapsedCountGroup.collapsedCountGroupKey}
										groupAccessibleLabel={`${label}：${collapsedCountGroup.collapsedRelationSentences.length} 个工作单元`}
										groupHeaderContent={
											<>
												{label} ·{" "}
												<span className="text-text-primary">
													{collapsedCountGroup.collapsedRelationSentences.length}
												</span>
											</>
										}
										relationSentences={collapsedCountGroup.collapsedRelationSentences}
										controller={controller}
									/>
								);
							})}
						</section>
					) : null}
					{presentation.mutedInPresentationRelationSentences.length > 0 ? (
						<section aria-label="已静音">
							<ExpandableRelationSentenceGroup
								groupAccessibleLabel={`已静音的关系：${presentation.mutedInPresentationRelationSentences.length} 条`}
								groupHeaderContent={
									<span className="text-text-tertiary">
										已静音 · {presentation.mutedInPresentationRelationSentences.length}
									</span>
								}
								relationSentences={presentation.mutedInPresentationRelationSentences}
								controller={controller}
							/>
						</section>
					) : null}
				</div>
			) : null}
			{presentation.unrecognizedRelationKindRelationCount > 0 ? (
				<div className="px-1 py-0.5 text-[11px] text-text-tertiary">
					另有 {presentation.unrecognizedRelationKindRelationCount} 条关系的种类本版界面还不认识，未列出。
				</div>
			) : null}
		</>
	);
}

function RelationNeighborhoodReadFailureBody({
	readFailure,
	onRetry,
}: {
	readFailure: WorkUnitRelationNeighborhoodSummaryReadFailure;
	onRetry: () => void;
}): ReactElement {
	return (
		<div className="flex flex-col gap-1 px-3 py-2 text-xs" role="status">
			<div className="flex items-center gap-1.5 font-medium text-status-orange">
				<TriangleAlert size={12} className="shrink-0" />
				{RELATION_NEIGHBORHOOD_READ_FAILURE_HEADLINE_BY_READ_FAILURE_KIND[readFailure.readFailureKind]}
			</div>
			{readFailure.readFailureReasonMessage ? (
				<div className="break-words text-[11px] text-text-secondary">
					原因：{readFailure.readFailureReasonMessage}
				</div>
			) : null}
			<div>
				<Button variant="ghost" size="xs" icon={<RefreshCw size={11} />} onClick={onRetry}>
					重试
				</Button>
			</div>
		</div>
	);
}

function RelationNeighborhoodHeaderSummaryBadge({
	controller,
}: {
	controller: WorkUnitRelationNeighborhoodPanelController;
}): ReactElement | null {
	const readState = controller.relationNeighborhoodReadState;
	switch (readState.relationNeighborhoodReadPhase) {
		case "loading_relation_neighborhood":
			return <Spinner size={11} className="shrink-0" />;
		case "relation_neighborhood_read_failed":
			return (
				<span className="shrink-0 rounded-sm bg-status-orange/15 px-1.5 py-px text-[11px] font-medium text-status-orange">
					{readState.relationNeighborhoodReadFailure.readFailureKind ===
					"inter_work_unit_relation_ledger_unavailable"
						? "暂不可用"
						: "读取失败"}
				</span>
			);
		case "relation_neighborhood_loaded": {
			const listedRelationCount = countListedRelationsInPresentation(
				readState.relationNeighborhoodPanelPresentation,
				readState.assertedRelationNeighborhoodPresentation,
			);
			const mutedRelationCount =
				readState.relationNeighborhoodPanelPresentation.mutedInPresentationRelationSentences.length;
			if (listedRelationCount === 0 && mutedRelationCount === 0) {
				return null;
			}
			return (
				<span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-surface-3 px-1.5 py-px text-[10.5px] font-medium text-text-secondary tabular-nums">
					<span>{listedRelationCount}</span>
					{mutedRelationCount > 0 ? (
						<span
							role="img"
							className="inline-flex items-center gap-0.5"
							title={`已静音 ${mutedRelationCount} 条`}
							aria-label={`已静音 ${mutedRelationCount} 条`}
						>
							<BellOff size={10} aria-hidden="true" />
							<span>{mutedRelationCount}</span>
						</span>
					) : null}
				</span>
			);
		}
		default:
			return null;
	}
}

export function WorkUnitRelationNeighborhoodPanel({
	workspaceId,
	kanbanBoardCardTaskId,
	headerNavigationContent,
	headerEndActions,
	initiallyExpanded = false,
	taskIncarnationCreatedAtEpochMs,
	detachedForeground = false,
	narrowPreviewLayoutMode = "stacked",
	isPanelVisible = true,
}: {
	headerNavigationContent?: ReactNode;
	headerEndActions?: ReactNode;
	workspaceId: string | null;
	kanbanBoardCardTaskId: string;
	initiallyExpanded?: boolean;
	taskIncarnationCreatedAtEpochMs?: number;
	detachedForeground?: boolean;
	narrowPreviewLayoutMode?: "stacked" | "floating_left_when_space_available";
	isPanelVisible?: boolean;
}): ReactElement {
	const foregroundTarget =
		workspaceId && taskIncarnationCreatedAtEpochMs !== undefined
			? {
					viewKind: "task_relations" as const,
					workspaceId,
					taskId: kanbanBoardCardTaskId,
					taskIncarnationCreatedAtEpochMs,
				}
			: null;
	const surface = useExpandedForegroundViewSurface(foregroundTarget, detachedForeground);
	const isDedicatedWorkbenchSlot = Boolean(headerNavigationContent) || surface.isExpanded;
	const controller = useWorkUnitRelationNeighborhoodPanelOfKanbanBoardCard({
		workspaceId,
		kanbanBoardCardTaskId,
		taskIncarnationCreatedAtEpochMs,
	});
	const [isRelationNeighborhoodPanelExpanded, setIsRelationNeighborhoodPanelExpanded] = useState(
		initiallyExpanded || isDedicatedWorkbenchSlot,
	);
	const isBodyExpanded = isDedicatedWorkbenchSlot || isRelationNeighborhoodPanelExpanded;
	const [isAddReferenceRelationDialogOpen, setIsAddReferenceRelationDialogOpen] = useState(false);
	const [addReferenceRelationOpeningRequestSequence, setAddReferenceRelationOpeningRequestSequence] = useState(0);
	const [narrowViewMode, setNarrowViewMode] = useState<NarrowRelationsBrowseViewMode>("summary");
	const [graphBrowseDepth, setGraphBrowseDepth] = useState<1 | 2 | 3>(2);
	const [isMoreActionsOpen, setIsMoreActionsOpen] = useState(false);
	// 全屏建模一旦打开就保持挂载，退出全屏返回窄栏再重新展开时保留图谱视口与未暂存表单。
	const taskScopeKey = `${workspaceId ?? ""}\u0000${kanbanBoardCardTaskId}\u0000${taskIncarnationCreatedAtEpochMs ?? ""}`;
	const [modelingMountedForTaskKey, setModelingMountedForTaskKey] = useState<string | null>(
		detachedForeground ? taskScopeKey : null,
	);
	const isModelingVisible = surface.isExpanded || detachedForeground;
	const isModelingMounted = isModelingVisible || modelingMountedForTaskKey === taskScopeKey;
	useEffect(() => {
		if (isModelingVisible && modelingMountedForTaskKey !== taskScopeKey) {
			setModelingMountedForTaskKey(taskScopeKey);
		}
	}, [isModelingVisible, modelingMountedForTaskKey, taskScopeKey]);

	const summaryTaskCardPreview = useRelationTaskCardPreview(
		isPanelVisible && isBodyExpanded && !isModelingVisible && narrowViewMode === "summary",
	);
	const graphTaskCardPreview = useRelationTaskCardPreview(
		isPanelVisible && isBodyExpanded && !isModelingVisible && narrowViewMode === "graph",
	);
	const modeling = useReferenceRelationModelingEditor({
		workspaceId,
		taskId: kanbanBoardCardTaskId,
		taskIncarnationCreatedAtEpochMs,
		active: isModelingMounted,
	});
	const readOnlyGraphBrowse = useReadOnlyMultiHopRelationGraphPreview({
		workspaceId,
		taskId: kanbanBoardCardTaskId,
		taskIncarnationCreatedAtEpochMs,
		depth: graphBrowseDepth,
		active: isPanelVisible && isBodyExpanded && !isModelingVisible && narrowViewMode === "graph",
	});
	const readState = controller.relationNeighborhoodReadState;
	const rootIdentity = (modeling.preview ?? readOnlyGraphBrowse.preview)?.workUnits.find(
		(entry) => entry.workUnitKey === (modeling.preview ?? readOnlyGraphBrowse.preview)?.rootWorkUnitKey,
	)?.kanbanBoardCardIdentity;
	const isHistoricalRoot = rootIdentity?.permanentlyRemovedFromBoardAt != null;
	const rootTitle =
		rootIdentity?.currentTitle ??
		(readState.relationNeighborhoodReadPhase === "relation_neighborhood_loaded"
			? readState.relationNeighborhoodPanelPresentation.panelSubjectTaskTitle
			: `任务 ${kanbanBoardCardTaskId}`);
	const openAddRelationDialog = () => {
		setAddReferenceRelationOpeningRequestSequence((sequence) => sequence + 1);
		setIsAddReferenceRelationDialogOpen(true);
	};
	const openForegroundModeling = () => {
		setIsMoreActionsOpen(false);
		setIsRelationNeighborhoodPanelExpanded(true);
		setModelingMountedForTaskKey(taskScopeKey);
		surface.open();
	};
	const handleReferenceRelationAssertionWriteSucceeded = (
		writeResponse: InterWorkUnitRelationAssertionWriteResponse,
	) => {
		setIsAddReferenceRelationDialogOpen(false);
		controller.refetchRelationNeighborhood();
		if (narrowViewMode === "graph") readOnlyGraphBrowse.refresh();
		if (isModelingMounted) modeling.refresh();
		showAppToast({
			intent: "success",
			message: describeReferenceRelationAssertionWriteSuccessForToast(writeResponse),
		});
	};

	const effectivePreviewLayoutMode = surface.isExpanded ? "stacked" : narrowPreviewLayoutMode;

	const graphLabels = new Map(
		readOnlyGraphBrowse.preview?.workUnits.map((entry) => [
			entry.workUnitKey,
			entry.kanbanBoardCardIdentity?.currentTitle ?? entry.workUnitDisplayLabel,
		]) ?? [],
	);
	if (readOnlyGraphBrowse.preview) graphLabels.set(readOnlyGraphBrowse.preview.rootWorkUnitKey, rootTitle);
	const previewTargetForGraphWorkUnit = (key: string) =>
		buildRelationTaskCardPreviewTargetFromDisplayEntry(
			readOnlyGraphBrowse.preview?.workUnits.find((entry) => entry.workUnitKey === key),
			key,
			graphLabels.get(key) ?? key,
		);

	const moreMenuActions = (
		<>
			<Button
				variant="ghost"
				size="xs"
				className="justify-start"
				icon={controller.isRelationNeighborhoodRefetchInFlight ? <Spinner size={11} /> : <RefreshCw size={11} />}
				disabled={controller.isRelationNeighborhoodRefetchInFlight}
				onClick={() => {
					setIsMoreActionsOpen(false);
					controller.refetchRelationNeighborhood();
					if (narrowViewMode === "graph") readOnlyGraphBrowse.refresh();
					if (isModelingMounted) modeling.refresh();
				}}
			>
				刷新关系
			</Button>
			{workspaceId ? (
				<Button
					variant="ghost"
					size="xs"
					className="justify-start"
					icon={<SlidersHorizontal size={11} />}
					onClick={() => {
						setIsMoreActionsOpen(false);
						if (isModelingVisible) {
							surface.close();
							controller.refetchRelationNeighborhood();
						} else {
							openForegroundModeling();
						}
					}}
				>
					{isModelingVisible ? "查看关系摘要" : "关系图与建模"}
				</Button>
			) : null}
		</>
	);

	return (
		<ExpandedForegroundViewSurface
			controller={surface}
			title="Relations"
			as="section"
			className={cn(
				"flex min-h-0 flex-col bg-surface-1",
				isDedicatedWorkbenchSlot
					? "h-full flex-1"
					: cn("border-t border-border", isModelingVisible ? "shrink" : "shrink-0"),
			)}
		>
			<div className="flex min-h-8 min-w-0 shrink-0 flex-wrap items-center gap-x-1 gap-y-0.5 border-b border-border px-2 py-px">
				{headerNavigationContent}
				{isDedicatedWorkbenchSlot ? (
					<div className="flex min-w-0 shrink-0 items-center gap-1">
						{!headerNavigationContent ? (
							<span className="inline-flex items-center gap-1 text-xs font-medium text-text-primary">
								<Waypoints size={13} className="shrink-0 text-text-tertiary" />
								Relations
							</span>
						) : null}
						<RelationNeighborhoodHeaderSummaryBadge controller={controller} />
					</div>
				) : (
					<button
						type="button"
						onClick={() => {
							const nextIsExpanded = !isRelationNeighborhoodPanelExpanded;
							setIsRelationNeighborhoodPanelExpanded(nextIsExpanded);
							// 展开时重拉一次：关系可能在详情页开着期间被别的卡改动。
							if (nextIsExpanded) {
								controller.refetchRelationNeighborhood();
							}
						}}
						className="flex min-h-8 min-w-0 flex-1 items-center gap-1.5 px-1 text-left hover:bg-surface-3"
						aria-expanded={isRelationNeighborhoodPanelExpanded}
					>
						{isRelationNeighborhoodPanelExpanded ? (
							<ChevronDown size={14} className="shrink-0 text-text-secondary" />
						) : (
							<ChevronRight size={14} className="shrink-0 text-text-secondary" />
						)}
						<Waypoints size={13} className="shrink-0 text-text-tertiary" />
						<span className="truncate text-xs font-medium text-text-primary">Relations</span>
						<span className="ml-auto">
							<RelationNeighborhoodHeaderSummaryBadge controller={controller} />
						</span>
					</button>
				)}
				{isDedicatedWorkbenchSlot ? <div className="min-w-0 flex-1" /> : null}
				<div className="flex shrink-0 items-center gap-0.5">
					{isBodyExpanded && workspaceId && !isModelingVisible && !isHistoricalRoot ? (
						<Button
							variant="ghost"
							size="xs"
							icon={<Plus size={13} />}
							aria-label="添加关系"
							title="添加关联任务"
							className="h-6 w-6 px-0 text-accent hover:bg-accent/15 hover:text-accent"
							onClick={openAddRelationDialog}
						/>
					) : null}
					{isBodyExpanded && workspaceId && !isModelingVisible ? (
						<div
							role="group"
							aria-label="Relations 视图切换"
							className="inline-flex shrink-0 items-center gap-0.5 rounded-sm border border-border bg-surface-0 p-0.5"
						>
							<button
								type="button"
								aria-label="列表视图"
								aria-pressed={narrowViewMode === "summary"}
								title="列表视图"
								onClick={() => {
									setNarrowViewMode("summary");
									controller.refetchRelationNeighborhood();
								}}
								className={cn(
									"inline-flex h-5 items-center gap-0.5 rounded-sm px-1.5 text-[11px] font-medium transition-colors",
									narrowViewMode === "summary"
										? "bg-surface-3 text-text-primary"
										: "text-text-secondary hover:text-text-primary",
								)}
							>
								<List size={11} />
								<span>列</span>
							</button>
							<button
								type="button"
								aria-label="关系图视图"
								aria-pressed={narrowViewMode === "graph"}
								title="轻量多跳关系图"
								onClick={() => setNarrowViewMode("graph")}
								className={cn(
									"inline-flex h-5 items-center gap-0.5 rounded-sm px-1.5 text-[11px] font-medium transition-colors",
									narrowViewMode === "graph"
										? "bg-surface-3 text-text-primary"
										: "text-text-secondary hover:text-text-primary",
								)}
							>
								<GitBranch size={11} />
								<span>图</span>
							</button>
						</div>
					) : null}
					{!surface.isExpanded ? (
						<Button
							variant="ghost"
							size="xs"
							aria-label="展开关系图"
							title="全屏展开关系图与建模"
							className="h-6 w-6 px-0"
							onClick={openForegroundModeling}
						>
							<Maximize2 size={13} />
						</Button>
					) : null}
					{isBodyExpanded ? (
						<Popover.Root open={isMoreActionsOpen} onOpenChange={setIsMoreActionsOpen}>
							<Popover.Trigger asChild>
								<button
									type="button"
									aria-label="更多关系操作"
									className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-text-secondary hover:bg-surface-3 hover:text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
								>
									<Ellipsis size={13} />
								</button>
							</Popover.Trigger>
							<Popover.Portal>
								<Popover.Content
									aria-label="更多关系操作"
									align="end"
									sideOffset={4}
									data-mobile-focus-view-idle-collapse-suspension=""
									className="z-50 flex max-w-[calc(100vw-1rem)] flex-col gap-1 rounded-md border border-border-bright bg-surface-1 p-1.5"
								>
									{moreMenuActions}
								</Popover.Content>
							</Popover.Portal>
						</Popover.Root>
					) : null}
				</div>
				{surface.isExpanded ? null : headerEndActions}
			</div>
			{workspaceId ? (
				<WorkUnitRelationAddReferenceRelationDialog
					openingRequestSequence={addReferenceRelationOpeningRequestSequence}
					isAddReferenceRelationDialogOpen={isAddReferenceRelationDialogOpen}
					onAddReferenceRelationDialogOpenChange={setIsAddReferenceRelationDialogOpen}
					subjectKanbanBoardCardWorkspaceId={workspaceId}
					subjectKanbanBoardCardTaskId={kanbanBoardCardTaskId}
					subjectTaskTitle={
						readState.relationNeighborhoodReadPhase === "relation_neighborhood_loaded"
							? readState.relationNeighborhoodPanelPresentation.panelSubjectTaskTitle
							: kanbanBoardCardTaskId
					}
					subjectTaskIncarnationCreatedAtEpochMs={taskIncarnationCreatedAtEpochMs}
					onReferenceRelationAssertionWriteSucceeded={handleReferenceRelationAssertionWriteSucceeded}
				/>
			) : null}
			{/* 全屏建模器一旦打开即保持挂载，返回窄栏再重新展开时不丢失未暂存表单与图谱视口。 */}
			{isModelingMounted && workspaceId ? (
				<div
					hidden={!isModelingVisible}
					style={isModelingVisible ? undefined : { display: "none" }}
					className={cn("min-h-0 flex-1 overflow-y-auto px-3", surface.isExpanded ? "" : "max-h-[65vh]")}
				>
					<ReferenceRelationModelingEditor
						key={`${workspaceId}:${kanbanBoardCardTaskId}`}
						controller={modeling}
						workspaceId={workspaceId}
						taskId={kanbanBoardCardTaskId}
						onRelationsSaved={() => {
							controller.refetchRelationNeighborhood();
							if (narrowViewMode === "graph") readOnlyGraphBrowse.refresh();
						}}
						rootTitle={rootTitle}
						presentation={surface.isExpanded ? "foreground" : "embedded"}
						readOnly={isHistoricalRoot}
						isVisible={isModelingVisible}
					/>
				</div>
			) : null}
			{isBodyExpanded && !isModelingVisible && narrowViewMode === "graph" && workspaceId ? (
				<RelationTaskCardPreviewLayout
					controller={graphTaskCardPreview}
					narrowLayoutMode={effectivePreviewLayoutMode}
					className="flex-1"
				>
					<div className="flex min-h-0 flex-1 flex-col">
						<div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-border bg-surface-1 px-2.5 py-1 text-[11px]">
							<div
								role="group"
								aria-label="关系图跳数"
								className="inline-flex items-center gap-0.5 rounded-sm border border-border bg-surface-0 p-0.5"
							>
								{([1, 2, 3] as const).map((hopCount) => (
									<button
										key={hopCount}
										type="button"
										aria-pressed={graphBrowseDepth === hopCount}
										onClick={() => setGraphBrowseDepth(hopCount)}
										className={cn(
											"rounded-sm px-1.5 py-0.5 text-[10.5px] font-medium transition-colors",
											graphBrowseDepth === hopCount
												? "bg-surface-3 text-text-primary"
												: "text-text-secondary hover:text-text-primary",
										)}
									>
										{hopCount} 跳
									</button>
								))}
							</div>
							<div className="flex items-center gap-2 text-[10px] text-text-tertiary">
								<span className="inline-flex items-center gap-1">
									<span className="h-1.5 w-1.5 rounded-full bg-status-blue" />
									In Progress
								</span>
								<span className="inline-flex items-center gap-1">
									<span className="h-1.5 w-1.5 rounded-full bg-status-orange" />
									Review
								</span>
								<span className="inline-flex items-center gap-1">
									<span className="h-1.5 w-1.5 rounded-full bg-status-green" />
									Done
								</span>
							</div>
							<Button variant="ghost" size="xs" onClick={openForegroundModeling}>
								编辑关系
							</Button>
						</div>
						{readOnlyGraphBrowse.error ? (
							<div className="flex flex-col gap-1.5 p-3 text-xs" role="status">
								<div className="flex items-center gap-1.5 font-medium text-status-orange">
									<TriangleAlert size={12} className="shrink-0" />
									读取关系图失败
								</div>
								<p className="break-words text-[11px] text-text-secondary">{readOnlyGraphBrowse.error}</p>
								<div>
									<Button
										variant="ghost"
										size="xs"
										icon={<RefreshCw size={11} />}
										onClick={readOnlyGraphBrowse.refresh}
									>
										重试
									</Button>
								</div>
							</div>
						) : !readOnlyGraphBrowse.preview ? (
							<div className="flex flex-1 items-center justify-center gap-2 p-4 text-xs text-text-tertiary">
								<Spinner size={12} />
								正在加载关系图…
							</div>
						) : readOnlyGraphBrowse.preview.relations.length === 0 ? (
							<div className="flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center">
								<div className="text-xs font-medium text-text-primary">当前跳数内没有关联任务</div>
								<p className="text-[11px] text-text-tertiary">添加关系后即可在这里查看多跳任务链路。</p>
								{!isHistoricalRoot ? (
									<Button
										variant="default"
										size="xs"
										icon={<Plus size={12} />}
										onClick={openAddRelationDialog}
									>
										添加关联任务
									</Button>
								) : null}
							</div>
						) : (
							<div className="flex min-h-0 flex-1 flex-col">
								<ReferenceRelationModelingGraph
									preview={readOnlyGraphBrowse.preview}
									rootTitle={rootTitle}
									viewportResetKey={`${readOnlyGraphBrowse.preview.rootWorkUnitKey}:${readOnlyGraphBrowse.loadedDepth}`}
									fillHeight
									selectedWorkUnitKey={
										graphTaskCardPreview.selection?.pinned
											? graphTaskCardPreview.selection.target.workUnitKey
											: null
									}
									onSelectWorkUnit={(key, trigger) => {
										graphTaskCardPreview.pinPreview(previewTargetForGraphWorkUnit(key), trigger);
									}}
									onHoverWorkUnit={(key, trigger) => {
										graphTaskCardPreview.previewOnHover(previewTargetForGraphWorkUnit(key), trigger);
									}}
									onLeaveWorkUnit={graphTaskCardPreview.cancelPendingPreview}
									onFocusWorkUnit={(key, trigger) => {
										graphTaskCardPreview.previewOnFocus(previewTargetForGraphWorkUnit(key), trigger);
									}}
								/>
								{readOnlyGraphBrowse.preview.truncated ? (
									<div
										role="status"
										className="shrink-0 border-t border-border px-2.5 py-1 text-[10.5px] text-status-orange"
									>
										关系较多，已截断（最多 150 个任务、300 条关系），可缩小跳数查看。
									</div>
								) : null}
							</div>
						)}
					</div>
				</RelationTaskCardPreviewLayout>
			) : null}
			{isBodyExpanded && !isModelingVisible && narrowViewMode === "summary" ? (
				<RelationTaskCardPreviewLayout
					controller={summaryTaskCardPreview}
					narrowLayoutMode={effectivePreviewLayoutMode}
					className={isDedicatedWorkbenchSlot ? "flex-1" : undefined}
				>
					<div
						className={cn(
							"flex min-h-0 flex-col gap-2 overflow-y-auto",
							isDedicatedWorkbenchSlot ? "flex-1 p-2.5" : "max-h-72 p-2",
						)}
					>
						{readState.relationNeighborhoodReadPhase === "loading_relation_neighborhood" ? (
							<div className="flex items-center gap-2 px-1 py-2 text-xs text-text-tertiary">
								<Spinner size={12} />
								正在读取关系…
							</div>
						) : readState.relationNeighborhoodReadPhase === "relation_neighborhood_read_failed" ? (
							<RelationNeighborhoodReadFailureBody
								readFailure={readState.relationNeighborhoodReadFailure}
								onRetry={controller.refetchRelationNeighborhood}
							/>
						) : readState.relationNeighborhoodReadPhase === "relation_neighborhood_loaded" ? (
							<LoadedRelationNeighborhoodBody
								presentation={readState.relationNeighborhoodPanelPresentation}
								assertedRelationNeighborhoodPresentation={readState.assertedRelationNeighborhoodPresentation}
								controller={controller}
								canAddRelation={Boolean(workspaceId && !isHistoricalRoot)}
								onOpenAddRelationDialog={openAddRelationDialog}
							/>
						) : (
							<div className="px-1 py-2 text-xs text-text-tertiary">没有可读取关系的任务卡。</div>
						)}
					</div>
				</RelationTaskCardPreviewLayout>
			) : null}
		</ExpandedForegroundViewSurface>
	);
}
