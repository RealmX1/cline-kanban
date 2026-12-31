import { type KeyboardEvent, type MouseEvent, type PointerEvent, useLayoutEffect, useRef, useState } from "react";
import {
	type NonModalFloatingFormWindowBounds as Bounds,
	clampNonModalFloatingFormWindowPosition,
	readFloatingFormVisualViewport,
} from "@/components/non-modal-floating-form-window";
import { usePageActive } from "@/hooks/use-page-activity";
import { useJsonLocalStorageValue } from "@/utils/react-use";

type Position = Pick<Bounds, "left" | "top">;
type Handle = "launcher" | "move" | "resize";

function readArea(container?: HTMLElement | null) {
	const viewport = readFloatingFormVisualViewport();
	const screen = { ...viewport, bottomInset: 0, screenHeight: viewport.height };
	const box = container?.getBoundingClientRect();
	if (!box) return screen;
	const left = Math.max(box.left, viewport.left);
	const top = Math.max(box.top, viewport.top);
	const width = Math.min(box.right, viewport.left + viewport.width) - left;
	const height = Math.min(box.bottom, viewport.top + viewport.height) - top;
	// 可见视口可能只剩顶栏或清单。不要退回整屏覆盖交互区。
	return {
		left,
		top,
		width,
		height,
		bottomInset: viewport.top + viewport.height - top - height,
		screenHeight: viewport.height,
	};
}

export function useAgentWindowLayout(
	desktop: boolean,
	container?: HTMLElement | null,
	onClearanceChange?: (height: number) => void,
) {
	const active = usePageActive();
	const [area, setArea] = useState(() => readArea(container));
	const [saved, save] = useJsonLocalStorageValue<Bounds | null>("chief.window.bounds", null);
	const [placement, savePlacement] = useJsonLocalStorageValue<{ position: Position | null; follow: boolean }>(
		"chief.window.launcher",
		{ position: null, follow: true },
	);
	const [preview, setPreview] = useState<Bounds>();
	const drag = useRef<{ id: number; kind: Handle; x: number; y: number; bounds: Bounds; next?: Bounds }>();
	const dragged = useRef(false);
	useLayoutEffect(() => {
		if (!active) return;
		const update = () => {
			// 重新激活时父层 dialog 可能还没 showModal。保留上次尺寸，等其参与布局后再量。
			if (container && !container.getClientRects().length) return;
			const next = readArea(container);
			setArea((prev) =>
				prev.left === next.left &&
				prev.top === next.top &&
				prev.width === next.width &&
				prev.height === next.height &&
				prev.screenHeight === next.screenHeight &&
				prev.bottomInset === next.bottomInset
					? prev
					: next,
			);
		};
		const observer = new ResizeObserver(update);
		if (container) {
			observer.observe(container);
			if (container.parentElement) observer.observe(container.parentElement);
		}
		update();
		window.addEventListener("resize", update);
		window.visualViewport?.addEventListener("resize", update);
		window.visualViewport?.addEventListener("scroll", update);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", update);
			window.visualViewport?.removeEventListener("resize", update);
			window.visualViewport?.removeEventListener("scroll", update);
		};
	}, [container, active]);

	const maxWidth = Math.max(1, area.width - 16);
	const maxHeight = Math.max(1, area.height - 16);
	const width = Math.min(96, maxWidth);
	const height = Math.min(desktop ? 106 : 78, maxHeight);
	const location = placement.position;
	const manual = location && Number.isFinite(location.left) && Number.isFinite(location.top) ? location : null;
	// 保持与屏幕底边的距离，避免操作栏收起时形象掉回角落。
	const bottom = Math.max(desktop ? 32 : 18, Math.min(120, area.screenHeight * 0.13) - area.bottomInset);
	const initial = {
		left: area.left + area.width - width - Math.min(88, area.width * (desktop ? 0.075 : 0.11)),
		top: area.top + area.height - height - bottom,
	};

	const launcher = {
		...clampNonModalFloatingFormWindowPosition(manual ?? initial, width, height, area),
		width,
		height,
	};
	// 仅给滚动内容增加末尾缓冲，不缩短可读区域，拖动时也不改变滚动范围。
	const fits = maxHeight >= 42 && maxWidth >= 80;
	const clearance = fits ? Math.ceil(height + bottom + 8) : 0;
	useLayoutEffect(() => onClearanceChange?.(clearance), [onClearanceChange, clearance]);

	function constrain(from: Bounds, button: boolean) {
		const w = button ? width : Math.min(maxWidth, Math.max(340, from.width));
		const h = button ? height : Math.min(maxHeight, Math.max(360, from.height));
		return { ...clampNonModalFloatingFormWindowPosition(from, w, h, area), width: w, height: h };
	}
	const last = saved && [saved.top, saved.left, saved.width, saved.height].every(Number.isFinite) ? saved : null;
	const windowWidth = last?.width ?? 448;
	const windowHeight = last?.height ?? 560;
	// 形象移过后从它所在的一侧展开。用户单独摆过对话窗时优先恢复该窗口。
	const beside = {
		left: launcher.left + (launcher.left + width / 2 > area.left + area.width / 2 ? width - windowWidth : 0),
		top: launcher.top + (launcher.top + height / 2 > area.top + area.height / 2 ? height - windowHeight : 0),
		width: windowWidth,
		height: windowHeight,
	};
	const bounds = constrain(preview ?? (last && placement.follow === false ? last : beside), false);
	function change(kind: Handle, from: Bounds, x: number, y: number) {
		return constrain(
			kind === "resize"
				? { ...from, width: from.width + x, height: from.height + y }
				: { ...from, left: from.left + x, top: from.top + y },
			kind === "launcher",
		);
	}
	function commit(kind: Handle, next: Bounds) {
		if (kind === "launcher") {
			savePlacement({ position: { left: next.left, top: next.top }, follow: true });
		} else {
			save(next);
			if (placement.follow !== false) savePlacement({ position: manual, follow: false });
		}
	}
	function reset() {
		savePlacement({ position: null, follow: true });
	}
	function release(event: PointerEvent<HTMLButtonElement>) {
		if (drag.current?.id !== event.pointerId) return;
		event.currentTarget.style.translate = "";
		drag.current = undefined;
		setPreview(undefined);
	}
	function handle(kind: Handle) {
		const from = kind === "launcher" ? launcher : bounds;
		return {
			onPointerDown(event: PointerEvent<HTMLButtonElement>) {
				if (event.button !== 0 || !event.isPrimary) return;
				dragged.current = false;
				event.currentTarget.setPointerCapture(event.pointerId);
				drag.current = { id: event.pointerId, kind, x: event.clientX, y: event.clientY, bounds: from };
			},
			onPointerMove(event: PointerEvent<HTMLButtonElement>) {
				const start = drag.current;
				if (!start || start.id !== event.pointerId || start.kind !== kind) return;
				const x = event.clientX - start.x;
				const y = event.clientY - start.y;
				if (!start.next && Math.hypot(x, y) < 5) return;
				start.next = change(kind, start.bounds, x, y);
				if (kind === "launcher") {
					// 预览只平移按钮，松手前不重绘整段对话或写浏览器存储。
					event.currentTarget.style.translate = `${start.next.left - start.bounds.left}px ${start.next.top - start.bounds.top}px`;
				} else setPreview(start.next);
			},
			onPointerUp(event: PointerEvent<HTMLButtonElement>) {
				const start = drag.current;
				if (start?.id !== event.pointerId || start.kind !== kind) return;
				if (start.next) {
					dragged.current = kind === "launcher";
					commit(kind, start.next);
				}
				release(event);
			},
			onPointerCancel: release,
			onLostPointerCapture: release,
			onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
				if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
				if (kind === "launcher" && event.key === "Home") {
					event.preventDefault();
					event.stopPropagation();
					reset();
					return;
				}
				const x = event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0;
				const y = event.key === "ArrowUp" ? -16 : event.key === "ArrowDown" ? 16 : 0;
				if (!x && !y) return;
				event.preventDefault();
				event.stopPropagation();
				commit(kind, change(kind, from, x, y));
			},
		};
	}
	function isClick(event: MouseEvent<HTMLButtonElement>) {
		const click = event.detail === 0 || !dragged.current;
		dragged.current = false;
		return click;
	}
	return { launcher, bounds, handle, isClick, reset, fits };
}
