import { X } from "lucide-react";
import { type ReactNode, useEffect, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";
import { useCrossProjectRecentlyActiveTaskSwitcherHostContext } from "@/components/detail-panels/cross-project-recently-active-task-switcher-host-context";
import { RelatedTaskPreviewFullTaskCard } from "@/components/related-task-preview-full-task-card";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import { useExpandedForegroundViewNavigation } from "@/expanded-foreground-view/expanded-foreground-view-context";
import {
	hasOpenModalDialogOutsideRelatedTaskPreview,
	useRelatedTaskPreviewFocusReturnAfterModalDialog,
} from "@/hooks/use-related-task-preview-focus-return-after-modal-dialog";
import {
	RelationTaskCardPreviewContext,
	type RelationTaskCardPreviewController,
} from "@/hooks/use-relation-task-card-preview";

const NARROW_FLOATING_PREVIEW_MAX_CONTAINER_WIDTH_PX = 900;
const NARROW_FLOATING_PREVIEW_MIN_LEFT_SPACE_PX = 320;
const NARROW_FLOATING_PREVIEW_MAX_WIDTH_PX = 368;
const NARROW_FLOATING_PREVIEW_GAP_PX = 8;
const NARROW_FLOATING_PREVIEW_VIEWPORT_MARGIN_PX = 12;

interface FloatingLeftPreviewGeometry {
	top: number;
	right: number;
	width: number;
	maxHeight: number;
}

function measureFloatingLeftPreviewGeometry(layoutElement: HTMLElement | null): FloatingLeftPreviewGeometry | null {
	if (!layoutElement || typeof window === "undefined") return null;
	const computedStyle = window.getComputedStyle(layoutElement);
	if (computedStyle.visibility === "hidden" || computedStyle.display === "none") return null;
	const rect = layoutElement.getBoundingClientRect();
	const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
	const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
	if (viewportWidth <= 0 || viewportHeight <= 0) return null;
	// 离屏隐藏（例如右侧工作台快捷键收起时 left: 100%）不启用悬浮预览。
	if (rect.width <= 0 || rect.width >= NARROW_FLOATING_PREVIEW_MAX_CONTAINER_WIDTH_PX) return null;
	if (rect.left < NARROW_FLOATING_PREVIEW_MIN_LEFT_SPACE_PX || rect.left >= viewportWidth) return null;
	if (rect.bottom <= 0 || rect.top >= viewportHeight) return null;
	const width = Math.min(
		NARROW_FLOATING_PREVIEW_MAX_WIDTH_PX,
		Math.max(260, rect.left - NARROW_FLOATING_PREVIEW_GAP_PX - NARROW_FLOATING_PREVIEW_VIEWPORT_MARGIN_PX),
	);
	const right = Math.max(
		NARROW_FLOATING_PREVIEW_VIEWPORT_MARGIN_PX,
		viewportWidth - rect.left + NARROW_FLOATING_PREVIEW_GAP_PX,
	);
	const maxHeight = Math.max(220, Math.min(608, viewportHeight - NARROW_FLOATING_PREVIEW_VIEWPORT_MARGIN_PX * 2));
	const top = Math.max(
		NARROW_FLOATING_PREVIEW_VIEWPORT_MARGIN_PX,
		Math.min(rect.top, viewportHeight - maxHeight - NARROW_FLOATING_PREVIEW_VIEWPORT_MARGIN_PX),
	);
	return { top, right, width, maxHeight };
}

export function RelationTaskCardPreviewLayout({
	controller,
	children,
	previewActions,
	narrowLayoutMode = "stacked",
	className,
}: {
	controller: RelationTaskCardPreviewController;
	children: ReactNode;
	previewActions?: ReactNode;
	// floating_left_when_space_available：右侧窄栏中向左侧 Agent 区域边缘悬浮弹出，避免挤压列表；
	// 宽容器（>=900px，如全屏前台视图）或左侧空间不足时自动退回原并排 / 堆叠布局。
	narrowLayoutMode?: "stacked" | "floating_left_when_space_available";
	className?: string;
}) {
	const host = useCrossProjectRecentlyActiveTaskSwitcherHostContext();
	const navigation = useExpandedForegroundViewNavigation();
	const { layoutRef, paneRef, closePreview } = controller;
	const rememberInteractionTarget = useRelatedTaskPreviewFocusReturnAfterModalDialog(
		Boolean(controller.selection),
		paneRef,
	);
	const selected = controller.selection?.target;
	const [floatingGeometry, setFloatingGeometry] = useState<FloatingLeftPreviewGeometry | null>(null);
	useLayoutEffect(() => {
		if (!selected || narrowLayoutMode !== "floating_left_when_space_available") {
			setFloatingGeometry(null);
			return;
		}
		const updateGeometry = () => {
			setFloatingGeometry(measureFloatingLeftPreviewGeometry(layoutRef.current));
		};
		updateGeometry();
		window.addEventListener("resize", updateGeometry);
		window.addEventListener("scroll", updateGeometry, true);
		const observer =
			typeof ResizeObserver === "function" && layoutRef.current ? new ResizeObserver(updateGeometry) : null;
		if (observer && layoutRef.current) {
			observer.observe(layoutRef.current);
			if (layoutRef.current.parentElement) observer.observe(layoutRef.current.parentElement);
		}
		return () => {
			window.removeEventListener("resize", updateGeometry);
			window.removeEventListener("scroll", updateGeometry, true);
			observer?.disconnect();
		};
	}, [selected, narrowLayoutMode, layoutRef]);

	const isFloatingLeft = Boolean(selected && floatingGeometry);
	// 悬浮卡片模式点击预览卡外部（含 Agent 终端区域或关系列表空白区）时自然收起，不反向抢回焦点到 Relations。
	useEffect(() => {
		if (!isFloatingLeft) return;
		const handlePointerDownOutside = (event: PointerEvent) => {
			const target = event.target;
			if (!(target instanceof Element)) return;
			if (paneRef.current?.contains(target)) return;
			if (layoutRef.current?.contains(target) && target.closest('button[aria-label^="预览 "], .react-flow__node'))
				return;
			if (
				target.closest(
					'[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]',
				)
			)
				return;
			if (hasOpenModalDialogOutsideRelatedTaskPreview(paneRef.current)) return;
			closePreview({ restoreFocus: false });
		};
		document.addEventListener("pointerdown", handlePointerDownOutside, true);
		return () => document.removeEventListener("pointerdown", handlePointerDownOutside, true);
	}, [isFloatingLeft, closePreview, layoutRef, paneRef]);

	const project = selected?.task ? host?.projects.find((item) => item.id === selected.task?.workspaceId) : null;
	const unavailableReason = selected
		? (selected.unavailableReason ??
			(!project
				? "这张卡所在的项目未注册或已移除，无法预览。"
				: project.availability?.status === "unavailable"
					? "这张卡所在的项目当前不可用。"
					: null))
		: null;
	const previewPane = selected ? (
		<div
			ref={controller.paneRef}
			tabIndex={-1}
			role="region"
			aria-label="Relations 任务卡片预览"
			data-relations-task-card-preview=""
			data-preview-pinned={controller.selection?.pinned}
			data-floating-left-preview={isFloatingLeft ? "true" : undefined}
			style={
				isFloatingLeft && floatingGeometry
					? {
							position: "fixed",
							top: floatingGeometry.top,
							right: floatingGeometry.right,
							width: floatingGeometry.width,
							maxHeight: floatingGeometry.maxHeight,
						}
					: undefined
			}
			className={cn(
				"min-h-0 min-w-0 bg-surface-1 focus:outline-none",
				isFloatingLeft
					? "z-[35] flex flex-col overflow-hidden rounded-lg border border-border-bright shadow-2xl"
					: "self-start border-t border-border @min-[900px]/relations-preview:sticky @min-[900px]/relations-preview:top-0 @min-[900px]/relations-preview:border-l @min-[900px]/relations-preview:border-t-0",
			)}
			onPointerDownCapture={(event) => {
				controller.pinCurrentPreview();
				rememberInteractionTarget(event.target);
			}}
			onFocusCapture={(event) => {
				controller.pinCurrentPreview();
				rememberInteractionTarget(event.target);
			}}
		>
			<div className="flex min-h-9 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface-2 px-3 text-xs text-text-secondary">
				<span>{controller.selection?.pinned ? "已固定任务卡片 · Esc 关闭" : "任务卡片预览 · 点击任务可固定"}</span>
				<Button
					variant="ghost"
					size="sm"
					aria-label="关闭任务卡片预览"
					className="shrink-0 max-md:min-h-11 max-md:min-w-11"
					onClick={() => controller.closePreview()}
				>
					<X size={14} />
				</Button>
			</div>
			<div
				className={cn(
					"min-w-0 overflow-y-auto overscroll-contain",
					isFloatingLeft ? "min-h-0 flex-1" : "max-h-[min(38rem,65dvh)]",
				)}
			>
				{unavailableReason || !selected.task ? (
					<div role="status" className="space-y-2 p-3 text-xs text-text-secondary">
						<p className="break-words font-medium text-text-primary">{selected.title}</p>
						<p>{unavailableReason}</p>
					</div>
				) : (
					<RelatedTaskPreviewFullTaskCard
						key={JSON.stringify(selected.task)}
						task={selected.task}
						workspaceRepositoryPath={selected.workspaceRepositoryPath ?? project?.path ?? null}
						onOpen={() => {
							if (!selected.task) return;
							navigation?.dismissForTaskNavigation();
							controller.closePreview();
							host?.onOpenTaskInProject(
								selected.task.workspaceId,
								selected.task.taskId,
								selected.task.taskIncarnationCreatedAtEpochMs,
							);
						}}
					/>
				)}
				{!unavailableReason && previewActions ? (
					<div className="border-t border-border p-3">{previewActions}</div>
				) : null}
			</div>
		</div>
	) : null;
	return (
		<RelationTaskCardPreviewContext.Provider value={controller}>
			<div
				ref={controller.layoutRef}
				className={cn("@container/relations-preview flex min-h-0 min-w-0 flex-1 flex-col", className)}
			>
				<div
					className={cn(
						"grid min-h-0 min-w-0 flex-1",
						selected &&
							!isFloatingLeft &&
							"@min-[900px]/relations-preview:grid-cols-[minmax(0,1fr)_minmax(20rem,24rem)]",
					)}
				>
					<div className="flex min-h-0 min-w-0 flex-col">{children}</div>
					{isFloatingLeft && typeof document !== "undefined"
						? createPortal(previewPane, document.body)
						: previewPane}
				</div>
			</div>
		</RelationTaskCardPreviewContext.Provider>
	);
}
