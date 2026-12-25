import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
import { ClipboardList } from "lucide-react";
import { useEffect, useState } from "react";
import { useTaskWorkspaceSnapshotValue } from "@/stores/workspace-metadata-store";

const TASK_ACTION_MENU_ITEM_CLASS_NAME =
	"flex min-h-8 cursor-pointer items-center rounded-sm px-3 text-xs outline-none focus:bg-surface-3 data-[disabled]:cursor-default data-[disabled]:opacity-50 max-[769px]:min-h-11";

export function TaskTerminalActionsMenu({
	taskId,
	taskColumnId,
	onCommit,
	onOpenPr,
	isCommitLoading,
	isOpenPrLoading,
	onMoveToTrash,
	isMoveToTrashLoading,
	onMoveToValidation,
	isMoveToValidationLoading,
	showWhileInProgress,
}: {
	taskId: string;
	taskColumnId: string;
	onCommit?: () => void;
	onOpenPr?: () => void;
	isCommitLoading: boolean;
	isOpenPrLoading: boolean;
	onMoveToTrash?: () => void;
	isMoveToTrashLoading: boolean;
	onMoveToValidation?: () => void;
	isMoveToValidationLoading: boolean;
	showWhileInProgress?: boolean;
}) {
	const snapshot = useTaskWorkspaceSnapshotValue(taskId);
	const [isOpen, setIsOpen] = useState(false);
	const hasAvailableTaskAction = Boolean(onMoveToTrash || onMoveToValidation);
	useEffect(() => {
		if (!hasAvailableTaskAction) setIsOpen(false);
	}, [hasAvailableTaskAction]);
	const showsGitActions = taskColumnId === "review" && (snapshot?.changedFiles ?? 0) > 0;
	const triggerClass =
		"inline-flex h-7 w-7 shrink-0 select-none items-center justify-center rounded-md bg-surface-1/35 text-text-secondary opacity-65 hover:bg-surface-2 hover:text-text-primary hover:opacity-100 focus-visible:bg-surface-2 focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent data-[state=open]:bg-surface-2 data-[state=open]:opacity-100 max-[769px]:h-11 max-[769px]:w-11";
	if (!hasAvailableTaskAction) {
		if (!showWhileInProgress || taskColumnId !== "in_progress") return null;
		return (
			<Popover.Root>
				<Popover.Trigger asChild>
					<button
						type="button"
						aria-label="任务操作"
						aria-description="进入 Review 后可移至验证或结案"
						title="进入 Review 后可移至验证或结案"
						className={`${triggerClass} cursor-help text-text-tertiary`}
					>
						<ClipboardList size={16} aria-hidden />
					</button>
				</Popover.Trigger>
				<Popover.Portal>
					<Popover.Content
						className="z-50 rounded border border-border-bright bg-surface-2 p-2 text-xs text-text-primary shadow-lg"
						collisionPadding={8}
						sideOffset={4}
					>
						进入 Review 后可移至验证或结案
					</Popover.Content>
				</Popover.Portal>
			</Popover.Root>
		);
	}
	return (
		<DropdownMenu.Root open={isOpen} onOpenChange={setIsOpen}>
			<DropdownMenu.Trigger asChild>
				<button type="button" aria-label="任务操作" title="任务操作" className={triggerClass}>
					<ClipboardList size={16} aria-hidden />
				</button>
			</DropdownMenu.Trigger>
			<DropdownMenu.Portal>
				<DropdownMenu.Content
					onKeyDownCapture={(event) => {
						if (event.key !== "Escape") return;
						event.stopPropagation();
						setIsOpen(false);
					}}
					aria-label="任务操作"
					side={showWhileInProgress === undefined ? "top" : "bottom"}
					align="end"
					sideOffset={4}
					collisionPadding={8}
					data-mobile-focus-view-idle-collapse-suspension=""
					className="z-50 min-w-40 max-w-[calc(100vw-1rem)] rounded-md border border-border-bright bg-surface-1 p-1 text-text-primary"
				>
					{showsGitActions && onCommit ? (
						<DropdownMenu.Item
							className={TASK_ACTION_MENU_ITEM_CLASS_NAME}
							disabled={isCommitLoading || isOpenPrLoading}
							onSelect={onCommit}
						>
							{isCommitLoading ? "正在 Commit…" : "Commit"}
						</DropdownMenu.Item>
					) : null}
					{showsGitActions && onOpenPr ? (
						<DropdownMenu.Item
							className={TASK_ACTION_MENU_ITEM_CLASS_NAME}
							disabled={isCommitLoading || isOpenPrLoading}
							onSelect={onOpenPr}
						>
							{isOpenPrLoading ? "正在打开 PR…" : "打开 PR"}
						</DropdownMenu.Item>
					) : null}
					{onMoveToValidation ? (
						<DropdownMenu.Item
							className={TASK_ACTION_MENU_ITEM_CLASS_NAME}
							disabled={isMoveToValidationLoading}
							onSelect={onMoveToValidation}
						>
							{isMoveToValidationLoading ? "正在移至 Validation…" : "移至 Validation"}
						</DropdownMenu.Item>
					) : null}
					{onMoveToTrash ? (
						<DropdownMenu.Item
							className={`${TASK_ACTION_MENU_ITEM_CLASS_NAME} text-status-red`}
							disabled={isMoveToTrashLoading}
							onSelect={onMoveToTrash}
						>
							{isMoveToTrashLoading ? "正在结案…" : "结案任务"}
						</DropdownMenu.Item>
					) : null}
				</DropdownMenu.Content>
			</DropdownMenu.Portal>
		</DropdownMenu.Root>
	);
}
