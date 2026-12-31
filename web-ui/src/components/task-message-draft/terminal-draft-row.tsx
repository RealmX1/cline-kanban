import { type ReactNode, useCallback, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useIsMobile } from "@/hooks/use-is-mobile";
import { useLayoutResetEffect } from "@/resize/layout-customizations";
import { ResizeHandle } from "@/resize/resize-handle";
import { useResizeDrag } from "@/resize/use-resize-drag";
import {
	LocalStorageKey,
	readLocalStorageItem,
	removeLocalStorageItem,
	writeLocalStorageItem,
} from "@/storage/local-storage-store";
import { useMeasure } from "@/utils/react-use";

const desktop = { key: LocalStorageKey.TerminalDraftHeight, min: 56, initial: 96 } as const;
const mobile = { key: LocalStorageKey.MobileTerminalDraftHeight, min: 88, initial: 120 } as const;

function readHeight({ key, min, initial }: typeof desktop | typeof mobile) {
	const value = Number(readLocalStorageItem(key));
	return Number.isFinite(value) && value >= min && value <= 480 ? value : initial;
}

export function TerminalDraftRow({
	isTall,
	onResize,
	notices,
	children,
}: {
	isTall: boolean;
	onResize: () => void;
	notices: ReactNode;
	children: ReactNode;
}) {
	const isMobile = useIsMobile();
	const { key, min, initial } = isMobile ? mobile : desktop;
	const [heights, setHeights] = useState(() => ({
		[desktop.key]: readHeight(desktop),
		[mobile.key]: readHeight(mobile),
	}));
	const [preview, setPreview] = useState<number | null>(null);
	const { startDrag, startTouchDrag, stopDrag } = useResizeDrag();
	const row = useRef<HTMLDivElement | null>(null);
	const [measureRow, size] = useMeasure<HTMLDivElement>();
	const bindRow = useCallback(
		(element: HTMLDivElement | null) => {
			row.current = element;
			if (element) measureRow(element);
		},
		[measureRow],
	);
	// 由浏览器解析 svh，避免手机地址栏显隐或软键盘改变保存值。
	const [measureLimit, limit] = useMeasure<HTMLDivElement>();
	const max = Math.max(min, Math.floor(limit.height || 480));
	const clamp = (height: number) => Math.min(max, Math.max(min, Math.round(height)));
	const height = preview ?? (isTall ? max : clamp(heights[key]));
	const visibleHeight = () => Math.round(row.current?.getBoundingClientRect().height ?? 0);

	useLayoutResetEffect(() => {
		stopDrag();
		setPreview(null);
		setHeights({ [desktop.key]: desktop.initial, [mobile.key]: mobile.initial });
	});

	const commit = (next: number) => {
		onResize();
		setHeights((current) => ({ ...current, [key]: next }));
		if (next === initial) removeLocalStorageItem(key);
		else writeLocalStorageItem(key, String(next));
	};
	const reset = () => commit(initial);

	// 分屏、恢复提示和草稿状态都可能压缩编辑行。以本次实际能显示的高度为准，
	// 触顶后继续调高不退出放大态，也不改写原偏好。
	const finishResize = (start: number, requested: number) => {
		const target = clamp(requested);
		if (!start || target === start) {
			setPreview(null);
			return;
		}
		flushSync(() => setPreview(target));
		const next = visibleHeight();
		setPreview(null);
		// 拖动中面板可能被隐藏，或因布局取整向相反方向偏移一像素。
		if (next >= min && (target > start ? next > start : next < start)) commit(next);
	};

	const drag = (startY: number) => {
		const startHeight = visibleHeight();
		const at = (y: number) => clamp(startHeight + startY - y);
		return {
			axis: "y" as const,
			onMove: (y: number) => setPreview(at(y)),
			onEnd: (y: number) => {
				finishResize(startHeight, at(y));
			},
			onCancel: () => setPreview(null),
		};
	};

	return (
		<>
			<div
				aria-hidden
				ref={measureLimit}
				className="pointer-events-none invisible fixed left-0 top-0 h-[min(55svh,480px)] w-px"
			/>
			{/* 热区向浮层上方扩展，避开滚动容器裁剪、正文首行和右上按钮。 */}
			<ResizeHandle
				orientation="horizontal"
				ariaLabel="调整草稿栏高度"
				title="上下拖动或用方向键调整高度，双击或按 Home 恢复默认"
				tabIndex={0}
				ariaValueMin={min}
				ariaValueMax={max}
				ariaValueNow={clamp(size.height || height)}
				showBaseLine={false}
				hitArea={0}
				className="absolute! inset-x-0 -top-2 z-10 h-3! rounded-t-lg focus-visible:outline-none after:absolute after:inset-x-1 after:bottom-[3px] after:h-0.5 after:rounded-full hover:after:bg-accent focus-visible:after:bg-accent max-[769px]:-top-4 max-[769px]:h-5!"
				onDoubleClick={reset}
				onMouseDown={(event) => {
					if (event.button === 0) startDrag(event, { ...drag(event.clientY), cursor: "ns-resize" });
				}}
				onTouchStart={(event) => {
					const touch = event.changedTouches[0] ?? event.touches[0];
					if (touch) startTouchDrag(event, drag(touch.clientY));
				}}
				onKeyDown={(event) => {
					if (event.key === "Home") reset();
					else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
						const start = visibleHeight();
						finishResize(start, start + (event.key === "ArrowUp" ? 8 : -8));
					} else return;
					event.preventDefault();
					event.stopPropagation();
				}}
			/>
			<div className="flex min-h-0 flex-col gap-1 overflow-y-auto">
				{notices}
				<div
					ref={bindRow}
					className="flex max-h-[min(55svh,480px)] min-w-0 shrink-[1000] gap-1 rounded-md bg-surface-2 ring-1 ring-inset ring-border-bright has-[textarea:focus]:ring-border-focus"
					style={{ height, minHeight: min }}
				>
					{children}
				</div>
			</div>
		</>
	);
}
