import { createContext, useCallback, useMemo, useState } from "react";
import {
	LocalStorageKey,
	readLocalStorageItem,
	removeLocalStorageItem,
	writeLocalStorageItem,
} from "@/storage/local-storage-store";

export const CARD_CORNERS = ["topLeft", "topRight", "bottomLeft", "bottomRight"] as const;
export type CardCorner = (typeof CARD_CORNERS)[number];
export const CARD_MARKERS = ["pinned", "manual", "unread_handoff", "running", "off"] as const;
export type CardMarker = (typeof CARD_MARKERS)[number];
type Layout = Record<CardCorner, CardMarker>;
export const DEFAULT_CARD_CORNER_LAYOUT: Layout = {
	topLeft: "pinned",
	topRight: "unread_handoff",
	bottomLeft: "manual",
	bottomRight: "running",
};

function readLayout(): Layout {
	const saved = readLocalStorageItem(LocalStorageKey.TaskCardCornerLayout);
	if (!saved) return DEFAULT_CARD_CORNER_LAYOUT;
	try {
		const layout = JSON.parse(saved);
		const used = new Set<CardMarker>();
		for (const corner of CARD_CORNERS) {
			const marker = layout?.[corner];
			if (!CARD_MARKERS.includes(marker) || used.has(marker)) return DEFAULT_CARD_CORNER_LAYOUT;
			if (marker !== "off") used.add(marker);
		}
		return layout;
	} catch {
		return DEFAULT_CARD_CORNER_LAYOUT;
	}
}

export const TaskCardCornerLayoutContext = createContext<{
	layout: Layout;
	setLayout: (layout: Layout) => void;
}>({ layout: DEFAULT_CARD_CORNER_LAYOUT, setLayout: () => {} });

export function useTaskCardCornerLayoutState() {
	const [layout, setCurrent] = useState(readLayout);
	const setLayout = useCallback((next: Layout) => {
		if (next === DEFAULT_CARD_CORNER_LAYOUT) removeLocalStorageItem(LocalStorageKey.TaskCardCornerLayout);
		else writeLocalStorageItem(LocalStorageKey.TaskCardCornerLayout, JSON.stringify(next));
		setCurrent(next);
	}, []);
	return useMemo(() => ({ layout, setLayout }), [layout, setLayout]);
}
