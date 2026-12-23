// dd2db Relations 面板里记录型关系行（1b）与断言型关系行（2.1）共用的小件：邻居工作单元引用（可跨项目打开）、
// 状态徽标、分区小标题、tooltip 时间格式。单独成文件，免得断言型关系的 section 组件反向 import 面板文件形成环。

import { ArrowUpRight } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { AgentBrandIcon } from "@/components/ui/agent-brand-icon";
import { cn } from "@/components/ui/cn";
import { useExpandedForegroundViewNavigation } from "@/expanded-foreground-view/expanded-foreground-view-context";
import { buildRelationTaskCardPreviewTargetFromNeighbor } from "@/hooks/relation-task-card-preview-target";
import { useRelationTaskCardPreviewContext } from "@/hooks/use-relation-task-card-preview";
import { WORK_UNIT_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON } from "@/hooks/work-unit-on-other-kanban-instance-display";
import type { WorkUnitRelationNeighborPresentation } from "@/hooks/work-unit-relation-neighborhood-panel-presentation-model";

export function formatEpochMsAsUtcMinuteForRelationTooltip(epochMs: number): string {
	return `${new Date(epochMs).toISOString().slice(0, 16)}Z`;
}

export function RelationStatusBadge({ className, children }: { className: string; children: ReactNode }): ReactElement {
	return <span className={cn("shrink-0 rounded-sm px-1.5 py-px text-[11px] font-medium", className)}>{children}</span>;
}

export function RelationNeighborhoodSectionHeading({ children }: { children: ReactNode }): ReactElement {
	return <div className="px-2 pt-1.5 pb-0.5 text-[11px] font-medium text-text-tertiary">{children}</div>;
}

export function RelationNeighborWorkUnitReference({
	neighbor,
	openNeighborKanbanBoardCardInItsProject,
}: {
	neighbor: WorkUnitRelationNeighborPresentation;
	// null = 没有跨项目打开宿主（单测 / 独立挂载）：邻居只展示。
	openNeighborKanbanBoardCardInItsProject:
		| ((workspaceId: string, taskId: string, expectedTaskIncarnationCreatedAtEpochMs?: number) => void)
		| null;
}): ReactElement {
	const preview = useRelationTaskCardPreviewContext();
	const navigation = useExpandedForegroundViewNavigation();
	const target = buildRelationTaskCardPreviewTargetFromNeighbor(neighbor);
	const previewButton = preview ? (
		<button
			type="button"
			className="min-w-0 rounded text-left text-text-primary underline-offset-2 hover:text-accent hover:underline focus-visible:outline-2 focus-visible:outline-accent"
			aria-label={`预览 ${neighbor.neighborWorkUnitDisplayLabel}`}
			aria-pressed={
				preview.selection?.target.workUnitKey === neighbor.neighborWorkUnitKey && preview.selection.pinned
			}
			onPointerEnter={(event) => {
				if (event.pointerType !== "touch") preview.previewOnHover(target, event.currentTarget);
			}}
			onPointerLeave={preview.cancelPendingPreview}
			onFocus={(event) => preview.previewOnFocus(target, event.currentTarget)}
			onClick={(event) => preview.pinPreview(target, event.currentTarget)}
		>
			<span className="break-words">{target.title}</span>
		</button>
	) : null;
	if (neighbor.neighborWorkUnitType === "kanban_unmanaged_standalone_agent_conversation_session") {
		const content = previewButton ?? (
			<span className="text-text-primary">{neighbor.neighborWorkUnitDisplayLabel}</span>
		);
		if (!neighbor.conversationSessionHostKanbanAgentId) {
			return content;
		}
		return (
			<span className="inline-flex max-w-full items-center gap-1.5 align-middle">
				<AgentBrandIcon agentId={neighbor.conversationSessionHostKanbanAgentId} size={12} />
				{content}
			</span>
		);
	}
	if (neighbor.neighborWorkUnitType === "kanban_work_unit_on_other_kanban_instance") {
		// 10d58：另一台设备上的工作单元。不做原地预览（本机没有它的卡片内容）；统一看板里能寻址时才给「打开」。
		const card = neighbor.neighborKanbanBoardCardOnOtherKanbanInstance;
		const openAvailability = neighbor.neighborOnOtherKanbanInstanceOpenAvailability;
		const openOnOtherInstance =
			card && openAvailability.isNeighborKanbanBoardCardOpenable ? openNeighborKanbanBoardCardInItsProject : null;
		return (
			<span className="inline-flex max-w-full flex-wrap items-center gap-1 align-middle">
				<span
					className="min-w-0 break-words text-text-primary"
					title={
						openAvailability.isNeighborKanbanBoardCardOpenable
							? WORK_UNIT_ON_OTHER_KANBAN_INSTANCE_PREVIEW_UNAVAILABLE_REASON
							: openAvailability.neighborKanbanBoardCardNotOpenableReason
					}
				>
					{neighbor.neighborWorkUnitDisplayLabel}
				</span>
				{openOnOtherInstance && card ? (
					<button
						type="button"
						className="inline-flex items-center gap-0.5 text-text-secondary underline-offset-2 hover:text-accent hover:underline"
						title={`打开 ${neighbor.neighborWorkUnitDisplayLabel}`}
						aria-label={`打开 ${neighbor.neighborWorkUnitDisplayLabel}`}
						onClick={() => {
							navigation?.dismissForTaskNavigation();
							preview?.closePreview();
							openOnOtherInstance(card.workspaceId, card.taskId, card.taskIncarnationCreatedAtEpochMs);
						}}
					>
						<ArrowUpRight size={11} className="shrink-0" />
					</button>
				) : null}
				<RelationStatusBadge className="bg-status-purple/15 text-status-purple">
					<span title={neighbor.owningPersistentKanbanInstanceId}>
						另一台设备 · {neighbor.owningKanbanInstanceDisplayName}
					</span>
				</RelationStatusBadge>
			</span>
		);
	}
	const neighborTitle =
		neighbor.neighborKanbanBoardCardCurrentTitle ?? `task ${neighbor.neighborKanbanBoardCardTaskId}`;
	const openAvailability = neighbor.neighborKanbanBoardCardOpenInProjectAvailability;
	const openThisNeighborKanbanBoardCardInItsProject = openAvailability.isNeighborKanbanBoardCardOpenable
		? openNeighborKanbanBoardCardInItsProject
		: null;
	return (
		<span className="inline-flex max-w-full flex-wrap items-center gap-1 align-middle">
			{previewButton}
			{openThisNeighborKanbanBoardCardInItsProject ? (
				<button
					type="button"
					className="inline-flex min-w-0 items-center gap-0.5 text-left text-text-primary underline-offset-2 hover:text-accent hover:underline"
					title={`打开 ${neighbor.neighborWorkUnitDisplayLabel}`}
					aria-label={`打开 ${neighbor.neighborWorkUnitDisplayLabel}`}
					onClick={() => {
						navigation?.dismissForTaskNavigation();
						preview?.closePreview();
						openThisNeighborKanbanBoardCardInItsProject(
							neighbor.neighborKanbanBoardCardWorkspaceId,
							neighbor.neighborKanbanBoardCardTaskId,
							neighbor.neighborKanbanBoardCardTaskIncarnationCreatedAtEpochMs,
						);
					}}
				>
					{!preview ? <span className="min-w-0 break-words">{neighborTitle}</span> : null}
					<ArrowUpRight size={11} className="shrink-0" />
				</button>
			) : !preview ? (
				<span
					className="min-w-0 break-words text-text-primary"
					title={
						openAvailability.isNeighborKanbanBoardCardOpenable
							? neighbor.neighborWorkUnitDisplayLabel
							: openAvailability.neighborKanbanBoardCardNotOpenableReason
					}
				>
					{neighborTitle}
				</span>
			) : null}
			<RelationStatusBadge className="bg-surface-3 font-normal text-text-secondary">
				<span title={neighbor.neighborKanbanBoardCardWorkspaceId}>
					{neighbor.neighborKanbanBoardCardWorkspaceDisplayName}
					{neighbor.isNeighborKanbanBoardCardInCurrentKanbanProject ? "（本项目）" : ""}
				</span>
			</RelationStatusBadge>
			{neighbor.neighborKanbanBoardCardContinuedOnOtherKanbanInstance ? (
				// ad16b M9：已迁到另一台实例；点开本机的已迁出卡能看到去向与跳转。
				<RelationStatusBadge className="bg-status-purple/15 text-status-purple">
					已迁到{" "}
					{neighbor.neighborKanbanBoardCardContinuedOnOtherKanbanInstance.continuingKanbanInstanceDisplayName}
					{neighbor.neighborKanbanBoardCardContinuedOnOtherKanbanInstance.continuingTaskId
						? ` · ${neighbor.neighborKanbanBoardCardContinuedOnOtherKanbanInstance.continuingTaskId}`
						: ""}
				</RelationStatusBadge>
			) : null}
			{neighbor.neighborKanbanBoardCardPresenceOnBoardStatus === "moved_to_done_trash_column" ? (
				<RelationStatusBadge className="bg-status-orange/15 text-status-orange">
					在 Done（trash）
				</RelationStatusBadge>
			) : null}
			{neighbor.neighborKanbanBoardCardPresenceOnBoardStatus ===
			"permanently_removed_from_kanban_board_tombstone" ? (
				<RelationStatusBadge className="bg-status-red/15 text-status-red">墓碑 · 已永久删除</RelationStatusBadge>
			) : null}
		</span>
	);
}
