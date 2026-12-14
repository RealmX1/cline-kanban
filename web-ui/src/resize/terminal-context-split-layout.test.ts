import { beforeEach, describe, expect, it } from "vitest";

import {
	computeRatioFromSplitPointerPosition,
	DEFAULT_TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED,
	DEFAULT_TERMINAL_CONTEXT_OVERVIEW_LENS,
	DEFAULT_TERMINAL_CONTEXT_SPLIT_ORIENTATION,
	DEFAULT_TERMINAL_CONTEXT_SPLIT_RATIO,
	loadTerminalContextAnchorCardCollapsedPreference,
	loadTerminalContextOverviewLensPreference,
	loadTerminalContextSplitOrientationPreference,
	loadTerminalContextSplitRatioPreference,
	MIN_SPLIT_CONTEXT_HEIGHT_PX,
	MIN_SPLIT_CONTEXT_WIDTH_PX,
	MIN_SPLIT_TERMINAL_HEIGHT_PX,
	MIN_SPLIT_TERMINAL_WIDTH_PX,
	persistTerminalContextAnchorCardCollapsedPreference,
	persistTerminalContextOverviewLensPreference,
	persistTerminalContextSplitOrientationPreference,
	persistTerminalContextSplitRatioPreference,
	resolveTerminalContextSplitLayout,
	TERMINAL_CONTEXT_SPLIT_HANDLE_SIZE_PX,
	TERMINAL_SPLIT_SUBPANE_HORIZONTAL_CHROME_PX,
	TERMINAL_SPLIT_SUBPANE_VERTICAL_CHROME_PX,
} from "@/resize/terminal-context-split-layout";
import {
	LAYOUT_CUSTOMIZATION_LOCAL_STORAGE_KEYS,
	LocalStorageKey,
	resetLayoutCustomizationLocalStorageItems,
} from "@/storage/local-storage-store";

describe("terminal-context-split-layout", () => {
	beforeEach(() => {
		window.localStorage.clear();
	});

	it("resolves horizontal left-right split on wide desktop containers with default ratio", () => {
		const layout = resolveTerminalContextSplitLayout({
			containerWidth: 1006,
			containerHeight: 800,
			isMobile: false,
			orientationPreference: "automatic",
			ratio: DEFAULT_TERMINAL_CONTEXT_SPLIT_RATIO,
		});

		expect(layout.orientation).toBe("left_right");
		expect(layout.didAutoFallbackToVertical).toBe(false);
		expect(layout.canUseHorizontalSplit).toBe(true);
		expect(layout.usableSizePx).toBe(1000);
		expect(layout.contextSizePx).toBe(420);
		expect(layout.terminalSizePx).toBe(580);
		expect(layout.terminalSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_TERMINAL_WIDTH_PX);
		expect(layout.contextSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_CONTEXT_WIDTH_PX);
	});

	it("enforces minimum terminal and context widths when clamping extreme horizontal ratios", () => {
		const tooWideContext = resolveTerminalContextSplitLayout({
			containerWidth: 740,
			containerHeight: 700,
			isMobile: false,
			orientationPreference: "left_right",
			ratio: 0.9,
		});
		expect(tooWideContext.orientation).toBe("left_right");
		expect(tooWideContext.terminalSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_TERMINAL_WIDTH_PX);
		expect(tooWideContext.contextSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_CONTEXT_WIDTH_PX);
		expect((tooWideContext.contextSizePx ?? 0) + (tooWideContext.terminalSizePx ?? 0)).toBe(
			740 - TERMINAL_CONTEXT_SPLIT_HANDLE_SIZE_PX,
		);

		const tooNarrowContext = resolveTerminalContextSplitLayout({
			containerWidth: 740,
			containerHeight: 700,
			isMobile: false,
			orientationPreference: "left_right",
			ratio: 0.05,
		});
		expect(tooNarrowContext.contextSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_CONTEXT_WIDTH_PX);
		expect(tooNarrowContext.terminalSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_TERMINAL_WIDTH_PX);
	});

	it("auto-falls back to vertical top-bottom layout when desktop width is narrower than 720px", () => {
		const layout = resolveTerminalContextSplitLayout({
			containerWidth: 680,
			containerHeight: 606,
			isMobile: false,
			orientationPreference: "left_right",
			ratio: 0.42,
		});

		expect(layout.orientation).toBe("top_bottom");
		expect(layout.didAutoFallbackToVertical).toBe(true);
		expect(layout.canUseHorizontalSplit).toBe(false);
		expect(layout.usableSizePx).toBe(600);
		expect(layout.contextSizePx).toBe(252);
		expect(layout.terminalSizePx).toBe(348);
		expect(layout.terminalSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_TERMINAL_HEIGHT_PX);
		expect(layout.contextSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_CONTEXT_HEIGHT_PX);
	});

	it("does not mark didAutoFallbackToVertical when user explicitly chose top_bottom or on mobile", () => {
		const desktopVertical = resolveTerminalContextSplitLayout({
			containerWidth: 1200,
			containerHeight: 700,
			isMobile: false,
			orientationPreference: "top_bottom",
			ratio: 0.42,
		});
		expect(desktopVertical.orientation).toBe("top_bottom");
		expect(desktopVertical.didAutoFallbackToVertical).toBe(false);
		expect(desktopVertical.canUseHorizontalSplit).toBe(true);

		const mobile = resolveTerminalContextSplitLayout({
			containerWidth: 390,
			containerHeight: 640,
			isMobile: true,
			orientationPreference: "left_right",
			ratio: 0.42,
		});
		expect(mobile.orientation).toBe("top_bottom");
		expect(mobile.didAutoFallbackToVertical).toBe(false);
		expect(mobile.canUseHorizontalSplit).toBe(false);
		expect(mobile.terminalSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_TERMINAL_HEIGHT_PX);
	});

	it("protects terminal minimum height in tight vertical containers without negative or NaN values", () => {
		const tight = resolveTerminalContextSplitLayout({
			containerWidth: 390,
			containerHeight: 320,
			isMobile: true,
			orientationPreference: "automatic",
			ratio: 0.6,
		});
		expect(tight.orientation).toBe("top_bottom");
		expect(tight.terminalSizePx).toBeGreaterThanOrEqual(
			MIN_SPLIT_TERMINAL_HEIGHT_PX + TERMINAL_SPLIT_SUBPANE_VERTICAL_CHROME_PX,
		);
		expect(tight.terminalViewportSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_TERMINAL_HEIGHT_PX);
		expect(tight.contextSizePx).toBeGreaterThan(0);

		const mobile400MaxDrag = resolveTerminalContextSplitLayout({
			containerWidth: 390,
			containerHeight: 400,
			isMobile: true,
			orientationPreference: "automatic",
			ratio: 0.72,
		});
		expect(mobile400MaxDrag.terminalViewportSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_TERMINAL_HEIGHT_PX);

		const desktop740MaxDrag = resolveTerminalContextSplitLayout({
			containerWidth: 740,
			containerHeight: 700,
			isMobile: false,
			orientationPreference: "left_right",
			ratio: 0.72,
		});
		expect(desktop740MaxDrag.terminalSizePx).toBeGreaterThanOrEqual(
			MIN_SPLIT_TERMINAL_WIDTH_PX + TERMINAL_SPLIT_SUBPANE_HORIZONTAL_CHROME_PX,
		);
		expect(desktop740MaxDrag.terminalViewportSizePx).toBeGreaterThanOrEqual(MIN_SPLIT_TERMINAL_WIDTH_PX);

		const tiny = resolveTerminalContextSplitLayout({
			containerWidth: 320,
			containerHeight: 150,
			isMobile: true,
			orientationPreference: "automatic",
			ratio: 0.5,
		});
		expect(tiny.contextSizePx).toBeGreaterThan(0);
		expect(tiny.terminalSizePx).toBeGreaterThan(0);
		expect(Number.isFinite(tiny.clampedRatio)).toBe(true);
	});

	it("computes clamped ratio from pointer position during split handle drag", () => {
		const ratio = computeRatioFromSplitPointerPosition({
			pointerCoordinatePx: 503,
			containerStartPx: 100,
			containerSizePx: 1006,
			minAllowedRatio: 0.28,
			maxAllowedRatio: 0.64,
		});
		expect(ratio).toBeCloseTo(0.4, 3);

		const clampedHigh = computeRatioFromSplitPointerPosition({
			pointerCoordinatePx: 980,
			containerStartPx: 100,
			containerSizePx: 1006,
			minAllowedRatio: 0.28,
			maxAllowedRatio: 0.64,
		});
		expect(clampedHigh).toBe(0.64);
	});

	it("persists all four split preferences and resets them via LAYOUT_CUSTOMIZATION_LOCAL_STORAGE_KEYS", () => {
		expect(LAYOUT_CUSTOMIZATION_LOCAL_STORAGE_KEYS).toContain(LocalStorageKey.TerminalContextSplitRatio);
		expect(LAYOUT_CUSTOMIZATION_LOCAL_STORAGE_KEYS).toContain(LocalStorageKey.TerminalContextSplitOrientation);
		expect(LAYOUT_CUSTOMIZATION_LOCAL_STORAGE_KEYS).toContain(LocalStorageKey.TerminalContextAnchorCardCollapsed);
		expect(LAYOUT_CUSTOMIZATION_LOCAL_STORAGE_KEYS).toContain(LocalStorageKey.TerminalContextOverviewLens);

		persistTerminalContextSplitRatioPreference(0.55);
		persistTerminalContextSplitOrientationPreference("top_bottom");
		persistTerminalContextAnchorCardCollapsedPreference(true);
		persistTerminalContextOverviewLensPreference("intent_evidence");

		expect(loadTerminalContextSplitRatioPreference()).toBe(0.55);
		expect(loadTerminalContextSplitOrientationPreference()).toBe("top_bottom");
		expect(loadTerminalContextAnchorCardCollapsedPreference()).toBe(true);
		expect(loadTerminalContextOverviewLensPreference()).toBe("intent_evidence");

		resetLayoutCustomizationLocalStorageItems();

		expect(loadTerminalContextSplitRatioPreference()).toBe(DEFAULT_TERMINAL_CONTEXT_SPLIT_RATIO);
		expect(loadTerminalContextSplitOrientationPreference()).toBe(DEFAULT_TERMINAL_CONTEXT_SPLIT_ORIENTATION);
		expect(loadTerminalContextAnchorCardCollapsedPreference()).toBe(DEFAULT_TERMINAL_CONTEXT_ANCHOR_CARD_COLLAPSED);
		expect(loadTerminalContextOverviewLensPreference()).toBe(DEFAULT_TERMINAL_CONTEXT_OVERVIEW_LENS);
	});
});
