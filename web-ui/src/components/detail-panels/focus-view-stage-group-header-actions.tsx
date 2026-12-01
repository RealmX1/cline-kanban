import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { MoreHorizontal, Play, RotateCcw, Trash2 } from "lucide-react";
import type { FocusViewGroupHeaderPresentation } from "@/components/detail-panels/stage-header-rail-geometry";
import {
	describePrimaryMemberColumnBatchActionTitle,
	usePrimaryMemberColumnBatchActionScope,
	useSameRepositoryMergedBoardSiblingTaskCards,
} from "@/components/same-repository-merged-board-sibling-task-cards";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import type { BoardCard as BoardCardModel, BoardDisplayGroup } from "@/types";

export function FocusViewStageGroupHeaderActions({
	column,
	onRequestStartAllReadyBacklogTasks,
	onClearTrash,
	onRestoreFromTrashTask,
	presentation = "standard",
}: {
	column: BoardDisplayGroup;
	onRequestStartAllReadyBacklogTasks?: () => void;
	onClearTrash?: () => void;
	onRestoreFromTrashTask?: (taskId: string) => void;
	presentation?: FocusViewGroupHeaderPresentation;
}) {
	const canRequestStartAllReadyBacklogTasks = column.id === "backlog" && onRequestStartAllReadyBacklogTasks;
	const canClearTrash = column.id === "trash" && onClearTrash;
	// 同源项目合成看板：Start all 与永久删除只作用于当前打开的这台设备上的卡（永久删卡从不经对端通道）；
	// 「重新打开最近结案」在看得见的卡里取，其他设备上的卡交给那台设备执行（只读的设备除外）。
	const sameRepositoryMergedBoardSiblingTaskCards = useSameRepositoryMergedBoardSiblingTaskCards();
	const primaryMemberColumnBatchActionScope = usePrimaryMemberColumnBatchActionScope(column.cards);
	const isPrimaryMemberColumnBatchActionUnavailable = primaryMemberColumnBatchActionScope.unavailableReason !== null;
	const startAllReadyBacklogTasksTitle = describePrimaryMemberColumnBatchActionTitle(
		primaryMemberColumnBatchActionScope,
		{ available: "Start all ready backlog tasks", empty: "Backlog is empty" },
	);
	const clearTrashTitle = describePrimaryMemberColumnBatchActionTitle(primaryMemberColumnBatchActionScope, {
		available: "永久删除已结案任务",
		empty: "暂无已结案任务",
	});
	const latestTrashCard =
		column.id === "trash"
			? column.cards.reduce<BoardCardModel | null>((latestCard, card) => {
					if (sameRepositoryMergedBoardSiblingTaskCards?.siblingTaskCardsByMergedId.get(card.id)?.isReadOnly) {
						return latestCard;
					}
					if (!latestCard || card.updatedAt > latestCard.updatedAt) {
						return card;
					}
					return latestCard;
				}, null)
			: null;
	const restoreTaskCardFromTrash = (card: BoardCardModel) => {
		const sibling = sameRepositoryMergedBoardSiblingTaskCards?.siblingTaskCardsByMergedId.get(card.id);
		if (!sibling) {
			onRestoreFromTrashTask?.(card.id);
			return;
		}
		sameRepositoryMergedBoardSiblingTaskCards
			?.buildTaskCardActionHandlerBundleForOtherProjectTaskCard({
				workspaceId: sibling.workspaceId,
				taskCard: sibling.taskCard,
				boardColumnIdContainingTaskCard: sibling.boardColumnId,
				taskCardActionCommandKindInFlight: null,
			})
			.onRestoreFromTrashTask?.(sibling.taskCard.id);
	};
	if (presentation === "compact") {
		if (!canRequestStartAllReadyBacklogTasks && !canClearTrash && !(column.id === "trash" && onRestoreFromTrashTask))
			return null;
		const itemClassName =
			"flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-xs outline-none focus:bg-surface-2 data-[disabled]:pointer-events-none data-[disabled]:opacity-50";
		return (
			<DropdownMenu.Root>
				<Tooltip content={`${column.title} 更多操作`} side="right">
					<DropdownMenu.Trigger asChild>
						<button
							type="button"
							aria-label={`${column.title} 更多操作`}
							className="inline-flex h-5 w-5 items-center justify-center rounded-sm hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-accent"
						>
							<MoreHorizontal size={14} />
						</button>
					</DropdownMenu.Trigger>
				</Tooltip>
				<DropdownMenu.Portal>
					<DropdownMenu.Content
						align="end"
						sideOffset={4}
						className="z-50 rounded-md border border-border bg-surface-1 p-1 text-text-primary"
						data-mobile-focus-view-idle-collapse-suspension=""
					>
						{canRequestStartAllReadyBacklogTasks ? (
							<DropdownMenu.Item
								className={itemClassName}
								disabled={isPrimaryMemberColumnBatchActionUnavailable}
								title={startAllReadyBacklogTasksTitle}
								onSelect={onRequestStartAllReadyBacklogTasks}
							>
								<Play size={14} />
								启动所有就绪任务
							</DropdownMenu.Item>
						) : null}
						{column.id === "trash" && onRestoreFromTrashTask ? (
							<DropdownMenu.Item
								className={itemClassName}
								disabled={!latestTrashCard}
								onSelect={() => {
									if (latestTrashCard) restoreTaskCardFromTrash(latestTrashCard);
								}}
							>
								<RotateCcw size={14} />
								重新打开最近结案的任务
							</DropdownMenu.Item>
						) : null}
						{canClearTrash ? (
							<DropdownMenu.Item
								className={`${itemClassName} text-status-red`}
								disabled={isPrimaryMemberColumnBatchActionUnavailable}
								title={clearTrashTitle}
								onSelect={onClearTrash}
							>
								<Trash2 size={14} />
								永久删除已结案任务
							</DropdownMenu.Item>
						) : null}
					</DropdownMenu.Content>
				</DropdownMenu.Portal>
			</DropdownMenu.Root>
		);
	}
	return (
		<>
			{canRequestStartAllReadyBacklogTasks ? (
				<Button
					icon={<Play size={14} />}
					variant="ghost"
					size="xs"
					onClick={onRequestStartAllReadyBacklogTasks}
					disabled={isPrimaryMemberColumnBatchActionUnavailable}
					aria-label="Start all ready backlog tasks"
					title={startAllReadyBacklogTasksTitle}
					style={{ marginRight: 4 }}
				/>
			) : null}
			{column.id === "trash" && onRestoreFromTrashTask ? (
				<Button
					icon={<RotateCcw size={14} />}
					variant="ghost"
					size="xs"
					onClick={() => {
						if (latestTrashCard) {
							restoreTaskCardFromTrash(latestTrashCard);
						}
					}}
					disabled={!latestTrashCard}
					aria-label="重新打开最近结案的任务"
					title={latestTrashCard ? "重新打开最近结案的任务" : "暂无已结案任务"}
					style={{ marginRight: 4 }}
				/>
			) : null}
			{canClearTrash ? (
				<Button
					icon={<Trash2 size={14} />}
					variant="ghost"
					size="xs"
					className="text-status-red hover:text-status-red"
					onClick={onClearTrash}
					disabled={isPrimaryMemberColumnBatchActionUnavailable}
					aria-label="Clear done"
					title={clearTrashTitle}
					style={{ marginRight: 4 }}
				/>
			) : null}
		</>
	);
}
