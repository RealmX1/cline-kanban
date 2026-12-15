import type { MouseEvent as ReactMouseEvent, TouchEvent as ReactTouchEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useUnmount, useWindowEvent } from "@/utils/react-use";

type ResizeDragAxis = "x" | "y";

function getPointerPosition(axis: ResizeDragAxis, event: MouseEvent): number {
	return axis === "x" ? event.clientX : event.clientY;
}

function getTouchPointerPosition(axis: ResizeDragAxis, touch: Touch): number {
	return axis === "x" ? touch.clientX : touch.clientY;
}

interface ResizeDragSession {
	axis: ResizeDragAxis;
	cursor: "ew-resize" | "ns-resize";
	onMove: (pointer: number, event: MouseEvent) => void;
	onEnd?: (pointer: number, event: MouseEvent) => void;
}

interface TouchResizeDragSession {
	axis: ResizeDragAxis;
	touchIdentifier: number;
	lastPointer: number;
	onMove: (pointer: number, event: TouchEvent) => void;
	onEnd?: (pointer: number, event: TouchEvent) => void;
	onCancel?: (event: TouchEvent) => void;
}

interface ResizeDragStartConfig extends ResizeDragSession {}

export interface TouchResizeDragStartConfig {
	axis: ResizeDragAxis;
	onMove: (pointer: number, event: TouchEvent) => void;
	onEnd?: (pointer: number, event: TouchEvent) => void;
	onCancel?: (event: TouchEvent) => void;
}

function findTrackedTouch(touches: TouchList, identifier: number): Touch | null {
	for (let index = 0; index < touches.length; index += 1) {
		const touch = touches.item(index);
		if (touch && touch.identifier === identifier) {
			return touch;
		}
	}
	return null;
}

export function useResizeDrag(): {
	isDragging: boolean;
	startDrag: (event: ReactMouseEvent, config: ResizeDragStartConfig) => void;
	startTouchDrag: (event: ReactTouchEvent, config: TouchResizeDragStartConfig) => void;
	stopDrag: () => void;
} {
	const [isDragging, setIsDragging] = useState(false);
	const dragSessionRef = useRef<ResizeDragSession | null>(null);
	const touchDragSessionRef = useRef<TouchResizeDragSession | null>(null);
	const previousBodyStyleRef = useRef<{ userSelect: string; cursor: string } | null>(null);

	const stopDrag = useCallback(() => {
		const previousBodyStyle = previousBodyStyleRef.current;
		if (previousBodyStyle) {
			document.body.style.userSelect = previousBodyStyle.userSelect;
			document.body.style.cursor = previousBodyStyle.cursor;
		}
		previousBodyStyleRef.current = null;
		dragSessionRef.current = null;
		touchDragSessionRef.current = null;
		setIsDragging(false);
	}, []);

	const handleMouseMove = useCallback((event: MouseEvent) => {
		const dragSession = dragSessionRef.current;
		if (!dragSession) {
			return;
		}
		const pointer = getPointerPosition(dragSession.axis, event);
		dragSession.onMove(pointer, event);
	}, []);

	const handleMouseUp = useCallback(
		(event: MouseEvent) => {
			const dragSession = dragSessionRef.current;
			if (!dragSession) {
				return;
			}
			const pointer = getPointerPosition(dragSession.axis, event);
			dragSession.onEnd?.(pointer, event);
			stopDrag();
		},
		[stopDrag],
	);

	useWindowEvent("mousemove", handleMouseMove);
	useWindowEvent("mouseup", handleMouseUp);

	useEffect(() => {
		if (!isDragging || !touchDragSessionRef.current) {
			return;
		}
		const handleTouchMove = (event: TouchEvent) => {
			const session = touchDragSessionRef.current;
			if (!session) return;
			const touch = findTrackedTouch(event.touches, session.touchIdentifier);
			if (!touch) return;
			if (event.cancelable) {
				event.preventDefault();
			}
			const pointer = getTouchPointerPosition(session.axis, touch);
			session.lastPointer = pointer;
			session.onMove(pointer, event);
		};
		const handleTouchEnd = (event: TouchEvent) => {
			const session = touchDragSessionRef.current;
			if (!session) return;
			const endedTouch = findTrackedTouch(event.changedTouches, session.touchIdentifier);
			if (!endedTouch && findTrackedTouch(event.touches, session.touchIdentifier)) {
				return;
			}
			const pointer = endedTouch ? getTouchPointerPosition(session.axis, endedTouch) : session.lastPointer;
			session.onEnd?.(pointer, event);
			stopDrag();
		};
		const handleTouchCancel = (event: TouchEvent) => {
			const session = touchDragSessionRef.current;
			if (!session) return;
			const cancelledTouch = findTrackedTouch(event.changedTouches, session.touchIdentifier);
			if (!cancelledTouch && findTrackedTouch(event.touches, session.touchIdentifier)) {
				return;
			}
			session.onCancel?.(event);
			stopDrag();
		};
		window.addEventListener("touchmove", handleTouchMove, { passive: false });
		window.addEventListener("touchend", handleTouchEnd);
		window.addEventListener("touchcancel", handleTouchCancel);
		return () => {
			window.removeEventListener("touchmove", handleTouchMove);
			window.removeEventListener("touchend", handleTouchEnd);
			window.removeEventListener("touchcancel", handleTouchCancel);
		};
	}, [isDragging, stopDrag]);

	useUnmount(stopDrag);

	const startDrag = useCallback(
		(event: ReactMouseEvent, config: ResizeDragStartConfig) => {
			event.preventDefault();
			stopDrag();
			dragSessionRef.current = config;
			previousBodyStyleRef.current = {
				userSelect: document.body.style.userSelect,
				cursor: document.body.style.cursor,
			};
			document.body.style.userSelect = "none";
			document.body.style.cursor = config.cursor;
			setIsDragging(true);
		},
		[stopDrag],
	);

	const startTouchDrag = useCallback(
		(event: ReactTouchEvent, config: TouchResizeDragStartConfig) => {
			// 优先取本次新落到分隔条上的 changedTouches[0]，避免一指按住终端时误跟第一指。
			const activeTouch = event.changedTouches?.[0] ?? event.touches?.[0];
			if (!activeTouch) {
				return;
			}
			stopDrag();
			const initialPointer = config.axis === "x" ? activeTouch.clientX : activeTouch.clientY;
			touchDragSessionRef.current = {
				axis: config.axis,
				touchIdentifier: activeTouch.identifier,
				lastPointer: initialPointer,
				onMove: config.onMove,
				onEnd: config.onEnd,
				onCancel: config.onCancel,
			};
			previousBodyStyleRef.current = {
				userSelect: document.body.style.userSelect,
				cursor: document.body.style.cursor,
			};
			document.body.style.userSelect = "none";
			setIsDragging(true);
		},
		[stopDrag],
	);

	return {
		isDragging,
		startDrag,
		startTouchDrag,
		stopDrag,
	};
}
