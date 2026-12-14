import { useCallback, useState } from "react";

import { useLayoutResetEffect } from "@/resize/layout-customizations";
import { clampBetween } from "@/resize/resize-persistence";
import {
	loadBooleanResizePreference,
	loadResizePreference,
	persistBooleanResizePreference,
	persistResizePreference,
	type ResizeBooleanPreference,
	type ResizeNumberPreference,
} from "@/resize/resize-preferences";
import { LocalStorageKey, readLocalStorageItem, writeLocalStorageItem } from "@/storage/local-storage-store";

export type TerminalContextSplitViewMode = "terminal_only" | "split" | "context_only";

export type TerminalContextSplitOrientationPreference = "automatic" | "left_right" | "top_bottom";

export type ResolvedTerminalContextSplitOrientation = "left_right" | "top_bottom";

export type TerminalContextOverviewLens = "condensed" | "intent_evidence" | "full_document";

export const DEFAULT_TERMINAL_CONTEXT_SPLIT_RATIO = 0.42;
export const MOBILE_TERMINAL_CONTEXT_COMPACT_RATIO = 0.3;
export const MOBILE_TERMINAL_CONTEXT_EXPANDED_RATIO = 0.54;
export const MIN_TERMINAL_CONTEXT_SPLIT_RATIO = 0.2;
export const MAX_TERMINAL_CONTEXT_SPLIT_RATIO = 0.72;
export const TERMINAL_CONTEXT_SPLIT_HANDLE_SIZE_PX = 6;

// 终端侧最小列宽/行数护栏：防止分栏过窄导致 Codex 窄列就绪卡死或 alt-screen TUI 硬折行。
// 额外计入 split 态下终端子窗格的 24px 轻标题条 + 6px 上下内边距（30px）与左右 6px 内边距，
// 确保扣除子窗格 chrome 后，xterm 实际视口仍满足 >=360px 宽 / >=200px 高。
export const MIN_SPLIT_TERMINAL_WIDTH_PX = 360;
export const MIN_SPLIT_CONTEXT_WIDTH_PX = 280;
export const HORIZONTAL_SPLIT_MIN_CONTAINER_WIDTH_PX = 720;
export const MIN_SPLIT_TERMINAL_HEIGHT_PX = 200;
export const MIN_SPLIT_CONTEXT_HEIGHT_PX = 160;
export const TERMINAL_SPLIT_SUBPANE_HORIZONTAL_CHROME_PX = 6;
export const TERMINAL_SPLIT_SUBPANE_VERTICAL_CHROME_PX = 30;

export const DEFAULT_TERMINAL_CONTEXT_SPLIT_ORIENTATION: TerminalContextSplitOrientationPreference = "automatic";
export const DEFAULT_TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED = false;
export const DEFAULT_TERMINAL_CONTEXT_OVERVIEW_LENS: TerminalContextOverviewLens = "condensed";

const TERMINAL_CONTEXT_SPLIT_RATIO_PREFERENCE: ResizeNumberPreference = {
	key: LocalStorageKey.TerminalContextSplitRatio,
	defaultValue: DEFAULT_TERMINAL_CONTEXT_SPLIT_RATIO,
	normalize: normalizeTerminalContextSplitRatio,
};

const TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED_PREFERENCE: ResizeBooleanPreference = {
	key: LocalStorageKey.TerminalContextAnchorCardCollapsed,
	defaultValue: DEFAULT_TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED,
};

export function normalizeTerminalContextSplitRatio(value: number): number {
	if (!Number.isFinite(value)) {
		return DEFAULT_TERMINAL_CONTEXT_SPLIT_RATIO;
	}
	return clampBetween(value, MIN_TERMINAL_CONTEXT_SPLIT_RATIO, MAX_TERMINAL_CONTEXT_SPLIT_RATIO);
}

export function parseTerminalContextSplitOrientationPreference(
	value: string | null | undefined,
): TerminalContextSplitOrientationPreference {
	if (value === "left_right" || value === "top_bottom" || value === "automatic") {
		return value;
	}
	return DEFAULT_TERMINAL_CONTEXT_SPLIT_ORIENTATION;
}

export function parseTerminalContextOverviewLens(value: string | null | undefined): TerminalContextOverviewLens {
	if (value === "condensed" || value === "intent_evidence" || value === "full_document") {
		return value;
	}
	return DEFAULT_TERMINAL_CONTEXT_OVERVIEW_LENS;
}

export interface ResolveTerminalContextSplitLayoutInput {
	containerWidth: number;
	containerHeight: number;
	isMobile: boolean;
	orientationPreference: TerminalContextSplitOrientationPreference;
	ratio: number;
	handleSizePx?: number;
}

export interface ResolvedTerminalContextSplitLayout {
	orientation: ResolvedTerminalContextSplitOrientation;
	didAutoFallbackToVertical: boolean;
	canUseHorizontalSplit: boolean;
	clampedRatio: number;
	minAllowedRatio: number;
	maxAllowedRatio: number;
	contextSizePx: number | null;
	terminalSizePx: number | null;
	terminalViewportSizePx: number | null;
	usableSizePx: number | null;
}

export function canContainerUseHorizontalSplit(
	containerWidth: number,
	handleSizePx = TERMINAL_CONTEXT_SPLIT_HANDLE_SIZE_PX,
): boolean {
	if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
		return false;
	}
	const requiredMinWidth = Math.max(
		HORIZONTAL_SPLIT_MIN_CONTAINER_WIDTH_PX,
		MIN_SPLIT_TERMINAL_WIDTH_PX +
			TERMINAL_SPLIT_SUBPANE_HORIZONTAL_CHROME_PX +
			MIN_SPLIT_CONTEXT_WIDTH_PX +
			handleSizePx,
	);
	return containerWidth >= requiredMinWidth;
}

export function resolveTerminalContextSplitLayout(
	input: ResolveTerminalContextSplitLayoutInput,
): ResolvedTerminalContextSplitLayout {
	const handleSizePx = input.handleSizePx ?? TERMINAL_CONTEXT_SPLIT_HANDLE_SIZE_PX;
	const normalizedRatio = normalizeTerminalContextSplitRatio(input.ratio);
	const measuredWidth = Number.isFinite(input.containerWidth) && input.containerWidth > 0 ? input.containerWidth : 0;
	const measuredHeight =
		Number.isFinite(input.containerHeight) && input.containerHeight > 0 ? input.containerHeight : 0;

	const horizontalEligible = !input.isMobile && canContainerUseHorizontalSplit(measuredWidth, handleSizePx);

	let orientation: ResolvedTerminalContextSplitOrientation;
	let didAutoFallbackToVertical = false;
	if (input.isMobile) {
		orientation = "top_bottom";
	} else if (input.orientationPreference === "top_bottom") {
		orientation = "top_bottom";
	} else if (measuredWidth === 0) {
		// 首次挂载尚未完成 ResizeObserver 测量前，桌面按水平布局占位，待首帧回流修正。
		orientation = "left_right";
	} else if (horizontalEligible) {
		orientation = "left_right";
	} else {
		orientation = "top_bottom";
		didAutoFallbackToVertical = true;
	}

	const mainAxisSizePx = orientation === "left_right" ? measuredWidth : measuredHeight;
	if (mainAxisSizePx <= handleSizePx) {
		return {
			orientation,
			didAutoFallbackToVertical,
			canUseHorizontalSplit: horizontalEligible,
			clampedRatio: normalizedRatio,
			minAllowedRatio: MIN_TERMINAL_CONTEXT_SPLIT_RATIO,
			maxAllowedRatio: MAX_TERMINAL_CONTEXT_SPLIT_RATIO,
			contextSizePx: null,
			terminalSizePx: null,
			terminalViewportSizePx: null,
			usableSizePx: null,
		};
	}

	const usableSizePx = Math.max(1, Math.floor(mainAxisSizePx - handleSizePx));
	const minContextPx = orientation === "left_right" ? MIN_SPLIT_CONTEXT_WIDTH_PX : MIN_SPLIT_CONTEXT_HEIGHT_PX;
	const terminalChromePx =
		orientation === "left_right"
			? TERMINAL_SPLIT_SUBPANE_HORIZONTAL_CHROME_PX
			: TERMINAL_SPLIT_SUBPANE_VERTICAL_CHROME_PX;
	const minTerminalPx =
		(orientation === "left_right" ? MIN_SPLIT_TERMINAL_WIDTH_PX : MIN_SPLIT_TERMINAL_HEIGHT_PX) + terminalChromePx;

	let contextSizePx: number;
	let terminalSizePx: number;
	let minAllowedRatio: number;
	let maxAllowedRatio: number;

	if (usableSizePx >= minContextPx + minTerminalPx) {
		const lowerBoundPx = Math.max(minContextPx, Math.round(usableSizePx * MIN_TERMINAL_CONTEXT_SPLIT_RATIO));
		const upperBoundPx = Math.min(
			usableSizePx - minTerminalPx,
			Math.round(usableSizePx * MAX_TERMINAL_CONTEXT_SPLIT_RATIO),
		);
		const safeMinPx = Math.min(lowerBoundPx, usableSizePx - minTerminalPx);
		const safeMaxPx = Math.max(safeMinPx, upperBoundPx);
		contextSizePx = Math.round(clampBetween(usableSizePx * normalizedRatio, safeMinPx, safeMaxPx));
		terminalSizePx = usableSizePx - contextSizePx;
		minAllowedRatio = safeMinPx / usableSizePx;
		maxAllowedRatio = safeMaxPx / usableSizePx;
	} else if (usableSizePx > minTerminalPx) {
		// 极窄/极矮容器中优先保住终端实际视口最小可用高度（已含子标题栏与内边距），将剩余空间分配给摘要抽屉。
		const maxContextPx = usableSizePx - minTerminalPx;
		const minCompressedContextPx = Math.min(maxContextPx, Math.max(64, Math.round(usableSizePx * 0.2)));
		contextSizePx = Math.round(clampBetween(usableSizePx * normalizedRatio, minCompressedContextPx, maxContextPx));
		terminalSizePx = usableSizePx - contextSizePx;
		minAllowedRatio = minCompressedContextPx / usableSizePx;
		maxAllowedRatio = maxContextPx / usableSizePx;
	} else {
		// 极端受限视口（连终端底线高度都放不下）时按 40/60 兜底，避免负值或 0 尺寸。
		contextSizePx = Math.max(1, Math.round(usableSizePx * 0.4));
		terminalSizePx = Math.max(1, usableSizePx - contextSizePx);
		minAllowedRatio = contextSizePx / usableSizePx;
		maxAllowedRatio = minAllowedRatio;
	}

	return {
		orientation,
		didAutoFallbackToVertical,
		canUseHorizontalSplit: horizontalEligible,
		clampedRatio: contextSizePx / usableSizePx,
		minAllowedRatio,
		maxAllowedRatio,
		contextSizePx,
		terminalSizePx,
		terminalViewportSizePx: Math.max(0, terminalSizePx - terminalChromePx),
		usableSizePx,
	};
}

export function computeRatioFromSplitPointerPosition(input: {
	pointerCoordinatePx: number;
	containerStartPx: number;
	containerSizePx: number;
	minAllowedRatio: number;
	maxAllowedRatio: number;
	handleSizePx?: number;
}): number {
	const handleSizePx = input.handleSizePx ?? TERMINAL_CONTEXT_SPLIT_HANDLE_SIZE_PX;
	const usableSizePx = input.containerSizePx - handleSizePx;
	if (!Number.isFinite(usableSizePx) || usableSizePx <= 0) {
		return DEFAULT_TERMINAL_CONTEXT_SPLIT_RATIO;
	}
	const rawRatio = (input.pointerCoordinatePx - input.containerStartPx - handleSizePx / 2) / usableSizePx;
	const lower = Math.min(input.minAllowedRatio, input.maxAllowedRatio);
	const upper = Math.max(input.minAllowedRatio, input.maxAllowedRatio);
	return clampBetween(rawRatio, lower, upper);
}

export function loadTerminalContextSplitRatioPreference(): number {
	return loadResizePreference(TERMINAL_CONTEXT_SPLIT_RATIO_PREFERENCE);
}

export function persistTerminalContextSplitRatioPreference(ratio: number): number {
	return persistResizePreference(TERMINAL_CONTEXT_SPLIT_RATIO_PREFERENCE, ratio);
}

export function loadTerminalContextSplitOrientationPreference(): TerminalContextSplitOrientationPreference {
	return parseTerminalContextSplitOrientationPreference(
		readLocalStorageItem(LocalStorageKey.TerminalContextSplitOrientation),
	);
}

export function persistTerminalContextSplitOrientationPreference(
	orientation: TerminalContextSplitOrientationPreference,
): TerminalContextSplitOrientationPreference {
	writeLocalStorageItem(LocalStorageKey.TerminalContextSplitOrientation, orientation);
	return orientation;
}

export function loadTerminalContextAnchorCardCollapsedPreference(): boolean {
	return loadBooleanResizePreference(TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED_PREFERENCE);
}

export function persistTerminalContextAnchorCardCollapsedPreference(collapsed: boolean): boolean {
	return persistBooleanResizePreference(TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED_PREFERENCE, collapsed);
}

export function loadTerminalContextOverviewLensPreference(): TerminalContextOverviewLens {
	return parseTerminalContextOverviewLens(readLocalStorageItem(LocalStorageKey.TerminalContextOverviewLens));
}

export function persistTerminalContextOverviewLensPreference(
	lens: TerminalContextOverviewLens,
): TerminalContextOverviewLens {
	writeLocalStorageItem(LocalStorageKey.TerminalContextOverviewLens, lens);
	return lens;
}

export interface TerminalContextSplitPreferencesState {
	splitRatio: number;
	setSplitRatio: (ratio: number) => void;
	resetSplitRatio: () => void;
	orientationPreference: TerminalContextSplitOrientationPreference;
	setOrientationPreference: (orientation: TerminalContextSplitOrientationPreference) => void;
	anchorCardCollapsed: boolean;
	setAnchorCardCollapsed: (collapsed: boolean) => void;
	activeContextLens: TerminalContextOverviewLens;
	setActiveContextLens: (lens: TerminalContextOverviewLens) => void;
}

export function useTerminalContextSplitPreferences(): TerminalContextSplitPreferencesState {
	const [splitRatio, setSplitRatioState] = useState<number>(() => loadTerminalContextSplitRatioPreference());
	const [orientationPreference, setOrientationPreferenceState] = useState<TerminalContextSplitOrientationPreference>(
		() => loadTerminalContextSplitOrientationPreference(),
	);
	const [anchorCardCollapsed, setAnchorCardCollapsedState] = useState<boolean>(() =>
		loadTerminalContextAnchorCardCollapsedPreference(),
	);
	const [activeContextLens, setActiveContextLensState] = useState<TerminalContextOverviewLens>(() =>
		loadTerminalContextOverviewLensPreference(),
	);

	const setSplitRatio = useCallback((nextRatio: number) => {
		setSplitRatioState(persistTerminalContextSplitRatioPreference(nextRatio));
	}, []);

	const resetSplitRatio = useCallback(() => {
		setSplitRatioState(persistTerminalContextSplitRatioPreference(DEFAULT_TERMINAL_CONTEXT_SPLIT_RATIO));
	}, []);

	const setOrientationPreference = useCallback((nextOrientation: TerminalContextSplitOrientationPreference) => {
		setOrientationPreferenceState(persistTerminalContextSplitOrientationPreference(nextOrientation));
	}, []);

	const setAnchorCardCollapsed = useCallback((collapsed: boolean) => {
		setAnchorCardCollapsedState(persistTerminalContextAnchorCardCollapsedPreference(collapsed));
	}, []);

	const setActiveContextLens = useCallback((lens: TerminalContextOverviewLens) => {
		setActiveContextLensState(persistTerminalContextOverviewLensPreference(lens));
	}, []);

	useLayoutResetEffect(() => {
		setSplitRatioState(DEFAULT_TERMINAL_CONTEXT_SPLIT_RATIO);
		setOrientationPreferenceState(DEFAULT_TERMINAL_CONTEXT_SPLIT_ORIENTATION);
		setAnchorCardCollapsedState(DEFAULT_TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED);
		setActiveContextLensState(DEFAULT_TERMINAL_CONTEXT_OVERVIEW_LENS);
	});

	return {
		splitRatio,
		setSplitRatio,
		resetSplitRatio,
		orientationPreference,
		setOrientationPreference,
		anchorCardCollapsed,
		setAnchorCardCollapsed,
		activeContextLens,
		setActiveContextLens,
	};
}
