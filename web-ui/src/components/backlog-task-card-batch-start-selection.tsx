import { Play, X } from "lucide-react";
import {
	createContext,
	type ReactElement,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { KanbanInstanceDeviceChip, useKanbanInstanceDeviceLabels } from "@/components/kanban-instance-device-label";
import { backlogTaskCardBatchStartSelectionBarAnchorKey } from "@/components/post-deploy-verification/verification-anchor-registry";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import type { OwningKanbanInstanceDevice } from "@/utils/same-repository-projects-across-kanban-instances";

// 多选发起（9256f 第二轮，按用户反馈替代 Start all 的跨设备用途）：在统一任务视图的 Backlog 行上有意勾选几张卡，
// 确认后一同发起；各卡由各自所属的项目（设备）启动，范围内可以跨项目、跨设备。
//
// 选择键 = (workspaceId, taskId) 复合键（buildCrossProjectTaskSwitcherEntryKey）。选择只存在内存里，换范围即清空；
// 只读、离线、迁移中、已迁出、搁置与已在启动的卡不能选。确认框按设备分组，列出各设备几张、每张的标题（跨项目时带项目名）。

export interface BacklogTaskCardBatchStartSelectionGroup {
	// 选中的卡都在本机时为 null，不标设备。
	device: OwningKanbanInstanceDevice | null;
	// 分组键（设备：本机为 "local"，其他设备为持久实例 ID）。
	deviceKey: string;
	// key 是选择键（workspaceId + taskId）；选中的卡跨多个项目时 projectName 写项目名。
	taskCards: readonly { key: string; id: string; title: string; projectName: string | null }[];
}

export interface BacklogTaskCardBatchStartSelectionContextValue {
	selectableTaskCardKeys: ReadonlySet<string>;
	selectedTaskCardKeys: ReadonlySet<string>;
	toggleTaskCardSelection: (taskCardKey: string) => void;
	clearSelection: () => void;
	selectedTaskCardGroups: readonly BacklogTaskCardBatchStartSelectionGroup[];
	requestStartSelectedTaskCards: () => void;
}

const BacklogTaskCardBatchStartSelectionContext = createContext<BacklogTaskCardBatchStartSelectionContextValue | null>(
	null,
);

// 卡片只订阅自己那一张的选择状态：勾选一张卡时只有它（以及选择从无到有、从有到无时各卡的复选框可见性）重渲染，
// 不让整板卡体跟着选择 Context 每次变化一起重渲染。存储对象在 Provider 的生命周期内不变。
class BacklogTaskCardBatchStartSelectionCardStore {
	value: BacklogTaskCardBatchStartSelectionContextValue | null = null;
	private readonly listeners = new Set<() => void>();
	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};
	notify(): void {
		for (const listener of this.listeners) listener();
	}
}

const BACKLOG_BATCH_START_CARD_SELECTABLE = 1;
const BACKLOG_BATCH_START_CARD_SELECTED = 2;
const BACKLOG_BATCH_START_SELECTION_ACTIVE = 4;

const BacklogTaskCardBatchStartSelectionCardStoreContext =
	createContext<BacklogTaskCardBatchStartSelectionCardStore | null>(null);

export function BacklogTaskCardBatchStartSelectionProvider({
	value,
	children,
}: {
	value: BacklogTaskCardBatchStartSelectionContextValue | null;
	children?: ReactNode;
}): ReactElement {
	const [cardStore] = useState(() => new BacklogTaskCardBatchStartSelectionCardStore());
	// 先于子树渲染写入（子树本次渲染读到的就是新值），提交后再通知没有重渲染的卡。
	cardStore.value = value;
	useLayoutEffect(() => {
		cardStore.notify();
	}, [cardStore, value]);
	return (
		<BacklogTaskCardBatchStartSelectionContext.Provider value={value}>
			<BacklogTaskCardBatchStartSelectionCardStoreContext.Provider value={cardStore}>
				{children}
			</BacklogTaskCardBatchStartSelectionCardStoreContext.Provider>
		</BacklogTaskCardBatchStartSelectionContext.Provider>
	);
}

export function useBacklogTaskCardBatchStartSelection(): BacklogTaskCardBatchStartSelectionContextValue | null {
	return useContext(BacklogTaskCardBatchStartSelectionContext);
}

const subscribeToNothing = () => () => {};

// 一张卡的选择状态（可选、已选、当前是否有任何选择）。
export function useBacklogTaskCardBatchStartSelectionStateOfCard(taskCardKey: string): {
	isSelectable: boolean;
	isSelected: boolean;
	isSelectionActive: boolean;
} {
	const cardStore = useContext(BacklogTaskCardBatchStartSelectionCardStoreContext);
	const flags = useSyncExternalStore(cardStore?.subscribe ?? subscribeToNothing, () => {
		const value = cardStore?.value;
		if (!value) return 0;
		return (
			(value.selectableTaskCardKeys.has(taskCardKey) ? BACKLOG_BATCH_START_CARD_SELECTABLE : 0) |
			(value.selectedTaskCardKeys.has(taskCardKey) ? BACKLOG_BATCH_START_CARD_SELECTED : 0) |
			(value.selectedTaskCardKeys.size > 0 ? BACKLOG_BATCH_START_SELECTION_ACTIVE : 0)
		);
	});
	return {
		isSelectable: (flags & BACKLOG_BATCH_START_CARD_SELECTABLE) !== 0,
		isSelected: (flags & BACKLOG_BATCH_START_CARD_SELECTED) !== 0,
		isSelectionActive: (flags & BACKLOG_BATCH_START_SELECTION_ACTIVE) !== 0,
	};
}

// 切换一张卡的选择；引用不变（读调用时的最新选择）。
export function useToggleBacklogTaskCardBatchStartSelection(): (taskCardKey: string) => void {
	const cardStore = useContext(BacklogTaskCardBatchStartSelectionCardStoreContext);
	return useCallback((taskCardKey: string) => cardStore?.value?.toggleTaskCardSelection(taskCardKey), [cardStore]);
}

export function isBacklogTaskCardBatchStartSelectionModifierClick(event: {
	shiftKey: boolean;
	metaKey: boolean;
	ctrlKey: boolean;
}): boolean {
	return event.shiftKey || event.metaKey || event.ctrlKey;
}

// 卡标题行左侧的复选框。悬停、已有选择或已选中时显示，触屏（无悬停）常显。
export function BacklogTaskCardBatchStartSelectionCheckbox({
	taskCardKey,
	taskCardTitle,
	className,
}: {
	taskCardKey: string;
	taskCardTitle: string;
	className?: string;
}): ReactElement | null {
	const { isSelectable, isSelected, isSelectionActive } =
		useBacklogTaskCardBatchStartSelectionStateOfCard(taskCardKey);
	const toggleTaskCardSelection = useToggleBacklogTaskCardBatchStartSelection();
	if (!isSelectable) return null;
	return (
		<input
			type="checkbox"
			data-backlog-task-card-batch-start-selection=""
			checked={isSelected}
			aria-label={`${isSelected ? "取消选择" : "选择"}「${taskCardTitle}」以便一同发起`}
			title="选择后可与其他选中的卡一同发起（也可按住 Shift 或 ⌘ 点击卡片）"
			className={cn(
				"mt-[5px] h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--color-accent)]",
				isSelected || isSelectionActive
					? "opacity-100"
					: "opacity-0 group-hover/card:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100",
				className,
			)}
			onMouseDown={(event) => event.stopPropagation()}
			onClick={(event) => event.stopPropagation()}
			onChange={() => toggleTaskCardSelection(taskCardKey)}
		/>
	);
}

function SelectionGroupSummary({
	group,
	localKanbanInstanceDisplayName,
}: {
	group: BacklogTaskCardBatchStartSelectionGroup;
	localKanbanInstanceDisplayName: string | null;
}): ReactElement {
	return (
		<span className="inline-flex items-center gap-1">
			{group.device ? (
				<KanbanInstanceDeviceChip
					device={group.device}
					localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
					size="xs"
				/>
			) : null}
			<span className="tabular-nums">{group.taskCards.length}</span>
		</span>
	);
}

// 有选中的卡时出现在统一任务视图底部（首页、Focus View 左栏）：张数（涉及其他设备时按设备）、「启动所选」、清除。
export function BacklogTaskCardBatchStartSelectionBar({ className }: { className?: string }): ReactElement | null {
	const selection = useBacklogTaskCardBatchStartSelection();
	const { localKanbanInstanceDisplayName } = useKanbanInstanceDeviceLabels();
	if (!selection || selection.selectedTaskCardKeys.size === 0) return null;
	const selectedCount = selection.selectedTaskCardGroups.reduce((sum, group) => sum + group.taskCards.length, 0);
	return (
		<div
			role="toolbar"
			aria-label="已选的 Backlog 任务"
			data-testid="backlog-task-card-batch-start-selection-bar"
			data-verification-anchor={backlogTaskCardBatchStartSelectionBarAnchorKey()}
			className={cn(
				"flex shrink-0 flex-wrap items-center gap-2 rounded-md border border-border-bright bg-surface-2 px-2 py-1.5 text-xs text-text-primary",
				className,
			)}
		>
			<span className="font-semibold">已选 {selectedCount} 张</span>
			{selection.selectedTaskCardGroups.some((group) => group.device !== null) ? (
				<span className="inline-flex flex-wrap items-center gap-1.5 text-text-secondary">
					{selection.selectedTaskCardGroups.map((group) => (
						<SelectionGroupSummary
							key={group.deviceKey}
							group={group}
							localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
						/>
					))}
				</span>
			) : null}
			<span className="flex-1" />
			<Button
				variant="primary"
				size="sm"
				icon={<Play size={12} />}
				disabled={selectedCount === 0}
				onClick={selection.requestStartSelectedTaskCards}
			>
				启动所选
			</Button>
			<Button
				variant="ghost"
				size="sm"
				icon={<X size={12} />}
				aria-label="清除选择"
				onClick={selection.clearSelection}
			/>
		</div>
	);
}

// 确认框：按设备列出要发起的卡。
export function BacklogTaskCardBatchStartConfirmDialog({
	groups,
	onCancel,
	onConfirm,
}: {
	groups: readonly BacklogTaskCardBatchStartSelectionGroup[] | null;
	onCancel: () => void;
	onConfirm: () => void;
}): ReactElement {
	const confirmationAcceptedRef = useRef(false);
	const { localKanbanInstanceDisplayName } = useKanbanInstanceDeviceLabels();
	const taskCount = groups?.reduce((sum, group) => sum + group.taskCards.length, 0) ?? 0;
	const spansMultipleDevices = (groups?.length ?? 0) > 1;

	useEffect(() => {
		if (groups !== null) confirmationAcceptedRef.current = false;
	}, [groups]);

	return (
		<AlertDialog
			open={groups !== null && taskCount > 0}
			onOpenChange={(isOpen) => {
				if (isOpen) return;
				if (confirmationAcceptedRef.current) {
					confirmationAcceptedRef.current = false;
					return;
				}
				onCancel();
			}}
		>
			<AlertDialogHeader>
				<AlertDialogTitle>{`一同发起选中的 ${taskCount} 个任务？`}</AlertDialogTitle>
			</AlertDialogHeader>
			<AlertDialogBody>
				<AlertDialogDescription>
					{spansMultipleDevices
						? "每张卡会移到 In Progress，并在它所属的项目（设备）上启动 agent。"
						: "每张卡会移到 In Progress 并启动 agent。"}
				</AlertDialogDescription>
				<div className="max-h-60 space-y-2 overflow-y-auto rounded-md border border-border bg-surface-0 p-2 text-text-primary">
					{groups?.map((group) => (
						<section key={group.deviceKey} aria-label={`在这台设备上启动 ${group.taskCards.length} 个`}>
							{group.device ? (
								<div className="mb-1 flex items-center gap-1.5 text-xs text-text-secondary">
									<KanbanInstanceDeviceChip
										device={group.device}
										localKanbanInstanceDisplayName={localKanbanInstanceDisplayName}
									/>
									<span className="tabular-nums">{group.taskCards.length} 个</span>
								</div>
							) : null}
							<ul className="space-y-1">
								{group.taskCards.map((taskCard) => (
									<li
										key={taskCard.key}
										className="flex min-w-0 items-baseline gap-2 rounded-sm px-2 py-1.5 text-sm"
										title={
											taskCard.projectName ? `${taskCard.projectName} · ${taskCard.title}` : taskCard.title
										}
									>
										{taskCard.projectName ? (
											<span className="max-w-[10rem] shrink-0 truncate text-xs text-text-secondary">
												{taskCard.projectName}
											</span>
										) : null}
										<span className="min-w-0 truncate">{taskCard.title}</span>
									</li>
								))}
							</ul>
						</section>
					))}
				</div>
			</AlertDialogBody>
			<AlertDialogFooter>
				<AlertDialogCancel asChild>
					<Button variant="default">取消</Button>
				</AlertDialogCancel>
				<AlertDialogAction asChild>
					<Button
						variant="primary"
						onClick={() => {
							confirmationAcceptedRef.current = true;
							onConfirm();
						}}
					>
						{`发起 ${taskCount} 个`}
					</Button>
				</AlertDialogAction>
			</AlertDialogFooter>
		</AlertDialog>
	);
}
