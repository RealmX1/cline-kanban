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
	const candidateCard = useMemo(
		() => (candidateTaskId ? findCardSelection(board, candidateTaskId) : null),
		[board, candidateTaskId],
	);
	// 断线期间旧卡可能被删除并复用短 ID。旧详情和终端不能沿用到另一张卡，即便两次快照之间从未看到空档。
	const selectedIdentityRef = useRef<{ projectId: string | null; id: string; createdAt: number } | null>(null);
	const previous = selectedIdentityRef.current;
	const identityChanged =
		!pendingTaskLink &&
		previous !== null &&
		previous.id === candidateTaskId &&
		(previous.projectId !== currentProjectId ||
			(candidateCard !== null && previous.createdAt !== candidateCard.card.createdAt));
	const selectedCard = identityChanged ? null : candidateCard;
	const selectedTaskId = pendingTaskLink || identityChanged ? (selectedCard?.card.id ?? null) : confirmedTaskId;

	useEffect(() => {
		if (selectedCard) {
			selectedIdentityRef.current = {
				projectId: currentProjectId,
				id: selectedCard.card.id,
				createdAt: selectedCard.card.createdAt,
			};
		} else if (!selectedTaskId) selectedIdentityRef.current = null;
	}, [currentProjectId, selectedCard, selectedTaskId]);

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
		// 已确认身份不同，不必等元数据落定。立即清除旧选择，让同号新卡可以再次主动打开。
		if (identityChanged) {
			if (previous?.projectId === currentProjectId) closeDetail();
			return;
		}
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
		identityChanged,
		isCurrentProjectBoardSettled,
		pendingTaskLink,
		previous?.projectId,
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
