import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Check, Columns2, PanelsTopLeft, Rows2, Sparkles } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { VERIFICATION_ANCHOR_ATTR } from "@/components/post-deploy-verification/verification-anchor-registry";
import { cn } from "@/components/ui/cn";
import { Tooltip } from "@/components/ui/tooltip";
import { useExpandedForegroundViewNavigation } from "@/expanded-foreground-view/expanded-foreground-view-context";
import {
	type FocusViewDesktopPanelArrangementPreference,
	selectTaskWorkbenchModuleInSlot,
	TASK_WORKBENCH_MODULE_LABELS,
	type TaskWorkbenchModule,
	type TaskWorkbenchModuleSlots,
} from "@/resize/focus-view-desktop-panel-arrangement";
import { useLayoutResetEffect } from "@/resize/layout-customizations";
import { ResizeHandle } from "@/resize/resize-handle";
import { useResizeDrag } from "@/resize/use-resize-drag";
import { LocalStorageKey, readLocalStorageItem, writeLocalStorageItem } from "@/storage/local-storage-store";

const DEFAULT_SLOTS: TaskWorkbenchModuleSlots = ["cross_task_relations", "prompt_queue"];
function loadModuleSlots<Module extends string>(
	moduleLabels: Record<Module, string>,
	defaultSlots: readonly [Module, Module],
	storageKey: LocalStorageKey,
): readonly [Module, Module] {
	const availableModules = Object.keys(moduleLabels);
	try {
		const stored: unknown = JSON.parse(readLocalStorageItem(storageKey) ?? "null");
		if (
			Array.isArray(stored) &&
			stored.length === 2 &&
			stored[0] !== stored[1] &&
			stored.every((entry) => availableModules.includes(entry))
		)
			return stored as [Module, Module];
	} catch {
		/* 损坏的布局偏好回到默认格位。 */
	}
	return defaultSlots;
}

export function TaskWorkbench<Module extends string = TaskWorkbenchModule>({
	moduleLabels = TASK_WORKBENCH_MODULE_LABELS as unknown as Record<Module, string>,
	defaultSlots = DEFAULT_SLOTS as unknown as readonly [Module, Module],
	moduleSlotsStorageKey = LocalStorageKey.TaskWorkbenchModuleSlots,
	workbenchTitle = "任务工作台",
	moduleSelectionRequest,
	moduleSelectionResetKey,
	onModuleSelectionChange,
	modules,
	isBelowAgent,
	arrangementPreference,
	onArrangementPreferenceChange,
	slotRatio,
	onSlotRatioChange,
	queueNotice,
	queueAnnouncement,
	queueVerificationAnchorKey,
	onOpenQueue,
	mobileModuleLayout,
	firstModuleHeaderEndActions,
}: {
	modules: Record<
		Module,
		| ReactNode
		| ((headerNavigationContent: ReactNode, headerEndActions: ReactNode, isModuleVisible: boolean) => ReactNode)
	>;
	firstModuleHeaderEndActions?: ReactNode;
	moduleLabels?: Record<Module, string>;
	defaultSlots?: readonly [Module, Module];
	moduleSlotsStorageKey?: LocalStorageKey;
	workbenchTitle?: string;
	moduleSelectionRequest?: { slot: 0 | 1; module: Module; requestKey: number; persistSelection?: boolean };
	onModuleSelectionChange?: (module: Module) => void;
	moduleSelectionResetKey?: string;
	isBelowAgent: boolean;
	arrangementPreference: FocusViewDesktopPanelArrangementPreference;
	onArrangementPreferenceChange: (value: FocusViewDesktopPanelArrangementPreference) => void;
	slotRatio: number;
	onSlotRatioChange: (value: number) => void;
	queueNotice?: ReactNode;
	queueAnnouncement?: string | null;
	queueVerificationAnchorKey?: string;
	onOpenQueue?: () => void;
	mobileModuleLayout?: { visibleModules: readonly Module[]; heightFillingModule: Module | null };
}) {
	const isMobileModuleLayout = mobileModuleLayout !== undefined;
	const availableModules = Object.keys(moduleLabels) as Module[];
	const queueModule = availableModules.find((entry) => entry === "prompt_queue");
	const foregroundView = useExpandedForegroundViewNavigation();
	const foregroundModule = foregroundView?.ownerSurfaceId
		? (
				{
					task_visualization: "task_visualizations",
					task_relations: "cross_task_relations",
					exploration_thread_graph: "exploration_map",
				} as const
			)[foregroundView.target?.viewKind ?? "task_visualization"]
		: null;
	const [slots, setSlots] = useState(() => loadModuleSlots(moduleLabels, defaultSlots, moduleSlotsStorageKey));
	useEffect(() => {
		if (moduleSelectionResetKey !== undefined)
			setSlots(loadModuleSlots(moduleLabels, defaultSlots, moduleSlotsStorageKey));
	}, [moduleSelectionResetKey, moduleLabels, defaultSlots, moduleSlotsStorageKey]);
	const rootRef = useRef<HTMLDivElement>(null);
	const slotAwaitingKeyboardFocus = useRef<number | null>(null);
	useEffect(() => {
		if (slotAwaitingKeyboardFocus.current === null) return;
		rootRef.current
			?.querySelector<HTMLSelectElement>(`[aria-label="工作台格位 ${slotAwaitingKeyboardFocus.current + 1}"]`)
			?.focus();
		slotAwaitingKeyboardFocus.current = null;
	}, [slots]);
	const { startDrag } = useResizeDrag();
	const requestedSlot = moduleSelectionRequest?.slot;
	const requestedModule = moduleSelectionRequest?.module;
	const requestKey = moduleSelectionRequest?.requestKey;
	const persistRequestedSelection = moduleSelectionRequest?.persistSelection !== false;
	useEffect(() => {
		if (!requestKey || requestedSlot === undefined || !requestedModule) return;
		setSlots((current) => {
			// 从手机全屏关系图返回桌面时，已经可见的关系栏留在原格位。
			if (
				!persistRequestedSelection &&
				(requestedModule === "cross_task_relations" || requestedModule === "task_files") &&
				current.includes(requestedModule)
			)
				return current;
			const next = selectTaskWorkbenchModuleInSlot(current, requestedSlot, requestedModule);
			if (persistRequestedSelection) writeLocalStorageItem(moduleSlotsStorageKey, JSON.stringify(next));
			return next;
		});
	}, [requestedSlot, requestedModule, requestKey, moduleSlotsStorageKey, persistRequestedSelection]);
	useLayoutResetEffect(() => setSlots(defaultSlots));
	const selectModule = (slot: 0 | 1, module: Module) => {
		onModuleSelectionChange?.(module);
		slotAwaitingKeyboardFocus.current = slot;
		setSlots((current) => {
			const next = selectTaskWorkbenchModuleInSlot(current, slot, module);
			writeLocalStorageItem(moduleSlotsStorageKey, JSON.stringify(next));
			return next;
		});
	};
	return (
		<section
			aria-label={workbenchTitle}
			className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-surface-1"
		>
			<span className="sr-only" role="status" aria-live="polite">
				{queueAnnouncement ?? ""}
			</span>
			<div
				ref={rootRef}
				data-task-workbench-slots=""
				className={cn("min-h-0 min-w-0 flex-1 overflow-hidden", isMobileModuleLayout ? "flex flex-col" : "grid")}
				style={
					isMobileModuleLayout
						? undefined
						: isBelowAgent
							? {
									gridTemplateColumns: `minmax(0, ${slotRatio}fr) 1px minmax(0, ${1 - slotRatio}fr)`,
									gridTemplateAreas: '"first divider second"',
								}
							: {
									gridTemplateRows: `minmax(0, ${slotRatio}fr) 1px minmax(0, ${1 - slotRatio}fr)`,
									gridTemplateAreas: '"first" "divider" "second"',
								}
				}
			>
				{availableModules.map((module) => {
					const slot = slots.indexOf(module);
					const isQueueModuleVisibleInDesktopSlot =
						!isMobileModuleLayout && queueModule !== undefined && slots.includes(queueModule);
					const isModuleVisible = mobileModuleLayout
						? mobileModuleLayout.visibleModules.includes(module)
						: slot !== -1 || module === foregroundModule;
					const moduleContent = modules[module];
					const headerEndActions =
						!isMobileModuleLayout && slot === 0 && firstModuleHeaderEndActions ? (
							<div className="ml-auto flex shrink-0 items-center gap-0.5">{firstModuleHeaderEndActions}</div>
						) : null;
					const emitQueueAnchorOnSelect =
						!isMobileModuleLayout &&
						queueVerificationAnchorKey !== undefined &&
						module === queueModule &&
						slot !== -1;
					const emitQueueAnchorOnNotice =
						!isMobileModuleLayout &&
						queueVerificationAnchorKey !== undefined &&
						!isQueueModuleVisibleInDesktopSlot &&
						Boolean(queueNotice);
					const headerNavigationContent = (
						<div
							data-task-workbench-header-navigation=""
							className={cn("min-w-0 items-center gap-1", isMobileModuleLayout ? "hidden" : "flex")}
						>
							<select
								aria-label={`工作台格位 ${slot + 1}`}
								className="h-7 w-24 min-w-0 shrink rounded-sm bg-surface-2 px-1 text-xs text-text-primary focus-visible:outline-2 focus-visible:outline-accent"
								value={module}
								onChange={(event) => selectModule(slot as 0 | 1, event.target.value as Module)}
								{...(emitQueueAnchorOnSelect ? { [VERIFICATION_ANCHOR_ATTR]: queueVerificationAnchorKey } : {})}
							>
								{availableModules.map((option) => (
									<option key={option} value={option}>
										{moduleLabels[option]}
									</option>
								))}
							</select>
							{slot === 0 ? (
								<>
									<DropdownMenu.Root>
										<Tooltip content="工作台布局" side="top">
											<DropdownMenu.Trigger asChild>
												<button
													type="button"
													aria-label="工作台布局"
													className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-text-secondary hover:bg-surface-3 focus-visible:outline-2 focus-visible:outline-accent"
												>
													<PanelsTopLeft size={14} />
												</button>
											</DropdownMenu.Trigger>
										</Tooltip>
										<DropdownMenu.Portal>
											<DropdownMenu.Content
												align="start"
												sideOffset={4}
												aria-label="工作台布局选项"
												data-mobile-focus-view-idle-collapse-suspension=""
												className="z-50 min-w-28 rounded-md border border-border-bright bg-surface-1 p-1 text-xs text-text-primary"
											>
												<DropdownMenu.RadioGroup
													value={arrangementPreference}
													onValueChange={(value) =>
														onArrangementPreferenceChange(
															value as FocusViewDesktopPanelArrangementPreference,
														)
													}
												>
													{(
														[
															["automatic", "自动", Sparkles],
															["agent_left_workbench_right", "左右", Columns2],
															["agent_above_workbench_below", "上下", Rows2],
														] as const
													).map(([value, label, LayoutIcon]) => (
														<DropdownMenu.RadioItem
															key={value}
															value={value}
															className="relative flex cursor-pointer items-center gap-1.5 rounded-sm py-1.5 pl-7 pr-3 outline-none data-[highlighted]:bg-surface-3"
														>
															<DropdownMenu.ItemIndicator className="absolute left-2">
																<Check size={12} />
															</DropdownMenu.ItemIndicator>
															<LayoutIcon
																size={12}
																className="shrink-0 text-text-secondary"
																aria-hidden="true"
															/>
															<span>{label}</span>
														</DropdownMenu.RadioItem>
													))}
												</DropdownMenu.RadioGroup>
											</DropdownMenu.Content>
										</DropdownMenu.Portal>
									</DropdownMenu.Root>
									{queueNotice && !isQueueModuleVisibleInDesktopSlot ? (
										<button
											type="button"
											aria-label="打开任务消息队列"
											className="inline-flex max-w-24 shrink-0 items-center gap-1 truncate rounded-sm px-1 py-0.5 text-xs text-status-orange hover:bg-surface-3"
											onClick={() => {
												if (queueModule) selectModule(1, queueModule);
												onOpenQueue?.();
											}}
											{...(emitQueueAnchorOnNotice
												? { [VERIFICATION_ANCHOR_ATTR]: queueVerificationAnchorKey }
												: {})}
										>
											{queueNotice}
										</button>
									) : null}
								</>
							) : null}
						</div>
					);
					const renderedModuleContent: ReactNode =
						typeof moduleContent === "function"
							? moduleContent(
									isMobileModuleLayout ? undefined : headerNavigationContent,
									headerEndActions,
									isModuleVisible,
								)
							: moduleContent;
					return (
						<div
							key={module}
							hidden={!isModuleVisible}
							data-task-workbench-module={module}
							className={cn(
								"min-h-0 min-w-0 overflow-hidden",
								isModuleVisible && "flex flex-col",
								isMobileModuleLayout &&
									(module === mobileModuleLayout.heightFillingModule ? "flex-1" : "shrink-0"),
							)}
							style={{
								gridArea: slot === 0 ? "first" : "second",
								order: mobileModuleLayout?.visibleModules.indexOf(module),
								display: isModuleVisible ? undefined : "none",
							}}
						>
							{typeof moduleContent !== "function" || renderedModuleContent == null ? (
								<div
									className={cn(
										"h-8 shrink-0 items-center border-b border-border px-2",
										isMobileModuleLayout ? "hidden" : "flex",
									)}
								>
									{headerNavigationContent}
									{headerEndActions}
								</div>
							) : null}
							<div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
								{renderedModuleContent ?? (
									<p className="p-3 text-xs text-text-secondary">
										此任务暂无可用的{moduleLabels[module]}内容。
									</p>
								)}
							</div>
						</div>
					);
				})}
				<ResizeHandle
					orientation={isBelowAgent ? "vertical" : "horizontal"}
					ariaLabel="调整任务工作台格位大小"
					className={cn("z-10", isMobileModuleLayout && "hidden")}
					style={{ gridArea: "divider" }}
					tabIndex={0}
					ariaValueNow={Math.round(slotRatio * 100)}
					ariaValueMin={15}
					ariaValueMax={85}
					onKeyDown={(event) => {
						if (["ArrowLeft", "ArrowUp", "ArrowRight", "ArrowDown"].includes(event.key)) {
							event.preventDefault();
							onSlotRatioChange(slotRatio + (["ArrowLeft", "ArrowUp"].includes(event.key) ? -0.05 : 0.05));
						}
					}}
					onMouseDown={(event) => {
						const size = isBelowAgent ? rootRef.current?.offsetWidth : rootRef.current?.offsetHeight;
						if (!size) return;
						const start = isBelowAgent ? event.clientX : event.clientY;
						const apply = (position: number) => onSlotRatioChange(slotRatio + (position - start) / size);
						startDrag(event, {
							axis: isBelowAgent ? "x" : "y",
							cursor: isBelowAgent ? "ew-resize" : "ns-resize",
							onMove: apply,
							onEnd: apply,
						});
					}}
				/>
			</div>
		</section>
	);
}
