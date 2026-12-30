import { useState } from "react";
import { usePageActive } from "@/hooks/use-page-activity";

import { useDocumentEvent } from "@/utils/react-use";

export function useDocumentVisibility({ includeInactivePage = false } = {}): boolean {
	const pageActive = usePageActive();
	const [isDocumentVisible, setIsDocumentVisible] = useState<boolean>(() => {
		if (typeof document === "undefined") {
			return true;
		}
		return document.visibilityState === "visible";
	});

	useDocumentEvent("visibilitychange", () => {
		setIsDocumentVisible(document.visibilityState === "visible");
	});

	return isDocumentVisible && (includeInactivePage || pageActive);
}
