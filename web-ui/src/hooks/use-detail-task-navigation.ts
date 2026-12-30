import type { Dispatch, SetStateAction } from "react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { buildDetailTaskUrl, parseDetailTaskIdFromSearch, parseProjectIdFromPathname } from "@/hooks/app-utils";
import { isCockpitLocation, useCanWriteBoardLocation } from "@/hooks/use-page-activity";
import { findCardSelection } from "@/state/board-state";
import type { BoardData } from "@/types";
import { useWindowEvent } from "@/utils/react-use";

interface UseDetailTaskNavigationInput {
	board: BoardData;
	currentProjectId: string | null;
	isCurrentProjectBoardSettled: boolean;
	onDetailClosed?: () => void;
}

export interface UseDetailTaskNavigationResult {
	selectedTaskId: string | null;
	selectedCard: ReturnType<typeof findCardSelection>;
	setSelectedTaskId: Dispatch<SetStateAction<string | null>>;
	handleBack: () => void;
}

function readTaskLinkFromLocation() {
	if (typeof window === "undefined") return null;
	const taskId = parseDetailTaskIdFromSearch(window.location.search);
	if (!taskId) return null;
	return { taskId, projectId: parseProjectIdFromPathname(window.location.pathname) };
}

export function useDetailTaskNavigation({
	board,
	currentProjectId,
	isCurrentProjectBoardSettled,
	onDetailClosed,
}: UseDetailTaskNavigationInput): UseDetailTaskNavigationResult {
	const canWriteLocation = useCanWriteBoardLocation();
	const [pendingTaskLink, setPendingTaskLink] = useState(readTaskLinkFromLocation);
	const [confirmedTaskId, setSelectedTaskIdState] = useState<string | null>(null);
	const setSelectedTaskId: Dispatch<SetStateAction<string | null>> = useCallback((nextTaskId) => {
		setPendingTaskLink(null);
		setSelectedTaskIdState(nextTaskId);
	}, []);
	const previousProjectIdRef = useRef<string | null | undefined>(undefined);
	const onDetailClosedRef = useRef(onDetailClosed);
	const canResolveTaskLink =
		isCurrentProjectBoardSettled &&
		currentProjectId !== null &&
		(pendingTaskLink?.projectId === null || pendingTaskLink?.projectId === currentProjectId);
	const candidateTaskId = pendingTaskLink ? (canResolveTaskLink ? pendingTaskLink.taskId : null) : confirmedTaskId;
	const selectedCard = useMemo(
		() => (candidateTaskId ? findCardSelection(board, candidateTaskId) : null),
		[board, candidateTaskId],
	);
	const selectedTaskId = pendingTaskLink ? (selectedCard?.card.id ?? null) : confirmedTaskId;

	useEffect(() => {
		onDetailClosedRef.current = onDetailClosed;
	}, [onDetailClosed]);

	const closeDetail = useCallback(() => {
		setSelectedTaskId(null);
		onDetailClosedRef.current?.();
	}, [setSelectedTaskId]);

	useEffect(() => {
		const previousProjectId = previousProjectIdRef.current;
		previousProjectIdRef.current = currentProjectId;
		if (previousProjectId === undefined) {
			return;
		}
		if (previousProjectId === currentProjectId) {
			return;
		}
		setSelectedTaskIdState(null);
		onDetailClosedRef.current?.();
	}, [currentProjectId]);

	useEffect(() => {
		if (!isCurrentProjectBoardSettled) return;
		if (pendingTaskLink) {
			setPendingTaskLink(null);
			setSelectedTaskIdState(selectedTaskId);
		} else if (selectedTaskId && !selectedCard) {
			closeDetail();
		}
	}, [
		board,
		closeDetail,
		currentProjectId,
		isCurrentProjectBoardSettled,
		pendingTaskLink,
		selectedCard,
		selectedTaskId,
	]);

	useEffect(() => {
		if (!canWriteLocation() || pendingTaskLink) {
			return;
		}
		const currentUrl = new URL(window.location.href);
		const currentTaskIdInUrl = parseDetailTaskIdFromSearch(currentUrl.search);
		if (currentTaskIdInUrl === selectedTaskId) {
			return;
		}
		const nextUrl = buildDetailTaskUrl({
			pathname: currentUrl.pathname,
			search: currentUrl.search,
			hash: currentUrl.hash,
			taskId: selectedTaskId,
		});
		if (selectedTaskId && !currentTaskIdInUrl) {
			window.history.pushState(window.history.state, "", nextUrl);
			return;
		}
		window.history.replaceState(window.history.state, "", nextUrl);
	}, [canWriteLocation, pendingTaskLink, selectedTaskId]);

	const selection = useRef({ currentProjectId, selectedTaskId, pendingTaskLink });
	useLayoutEffect(() => {
		selection.current = { currentProjectId, selectedTaskId, pendingTaskLink };
	}, [currentProjectId, selectedTaskId, pendingTaskLink]);
	const handleTaskDetailPopState = useCallback(() => {
		if (isCockpitLocation()) return;
		const target = readTaskLinkFromLocation();
		// 返回原卡无需重开，跨多条历史跳回其他卡时则以实际地址为准。
		const { currentProjectId, selectedTaskId, pendingTaskLink } = selection.current;
		if (
			!pendingTaskLink &&
			(target?.taskId ?? null) === selectedTaskId &&
			(!target || target.projectId === currentProjectId)
		)
			return;
		setPendingTaskLink(target);
		setSelectedTaskIdState(null);
		onDetailClosedRef.current?.();
	}, []);
	useWindowEvent("popstate", handleTaskDetailPopState);

	return {
		selectedTaskId,
		selectedCard,
		setSelectedTaskId,
		handleBack: closeDetail,
	};
}
