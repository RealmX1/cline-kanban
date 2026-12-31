import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { notifyError } from "@/components/app-toaster";
import { buildProjectPathname, parseProjectIdFromPathname } from "@/hooks/app-utils";
import { isCockpitLocation, useCanWriteBoardLocation } from "@/hooks/use-page-activity";
import {
	type ProjectNumericSlotGroupAssignments,
	type ProjectNumericSlotGroupNumber,
	useProjectNumericSlotGroupAssignments,
} from "@/hooks/use-project-numeric-slot-group-assignments";
import {
	type RecentlyUsedProjectSwitchHistory,
	useRecentlyUsedProjectSwitchHistory,
} from "@/hooks/use-recently-used-project-switch-history";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeProjectPermanentDeletionPreview,
	RuntimeProjectPermanentDeletionRequest,
	RuntimeProjectPermanentDeletionResult,
} from "@/runtime/types";
import { type StreamedTaskSessionSummariesApplier, useRuntimeStateStream } from "@/runtime/use-runtime-state-stream";
import { useWindowEvent } from "@/utils/react-use";

interface UseProjectNavigationInput {
	onProjectSwitchStart: () => void;
	// task_sessions_updated 旁路（见 use-runtime-state-stream）：summaries 直送、不经 reducer。
	onTaskSessionSummaries: StreamedTaskSessionSummariesApplier;
}

export interface UseProjectNavigationResult {
	requestedProjectId: string | null;
	navigationCurrentProjectId: string | null;
	permanentlyDeletingProjectId: string | null;
	isAddProjectDialogOpen: boolean;
	addProjectOpeningRequestSequence: number;
	setIsAddProjectDialogOpen: (open: boolean) => void;
	currentProjectId: string | null;
	projects: ReturnType<typeof useRuntimeStateStream>["projects"];
	initiatives: ReturnType<typeof useRuntimeStateStream>["initiatives"];
	hasAuthoritativeInitiativeSnapshot: ReturnType<typeof useRuntimeStateStream>["hasAuthoritativeInitiativeSnapshot"];
	workspaceState: ReturnType<typeof useRuntimeStateStream>["workspaceState"];
	workspaceMetadata: ReturnType<typeof useRuntimeStateStream>["workspaceMetadata"];
	latestTaskChatMessage: ReturnType<typeof useRuntimeStateStream>["latestTaskChatMessage"];
	taskChatMessagesByTaskId: ReturnType<typeof useRuntimeStateStream>["taskChatMessagesByTaskId"];
	taskChatGapRevisionByTaskId: ReturnType<typeof useRuntimeStateStream>["taskChatGapRevisionByTaskId"];
	latestTaskReadyForReview: ReturnType<typeof useRuntimeStateStream>["latestTaskReadyForReview"];
	taskReadyForReviewEvents: ReturnType<typeof useRuntimeStateStream>["taskReadyForReviewEvents"];
	exploratoryFindings: ReturnType<typeof useRuntimeStateStream>["exploratoryFindings"];
	latestExplorationThreadGraphUpdate: ReturnType<typeof useRuntimeStateStream>["latestExplorationThreadGraphUpdate"];
	queuedTaskPromptDeliveryProjectionsByTaskId: ReturnType<
		typeof useRuntimeStateStream
	>["queuedTaskPromptDeliveryProjectionsByTaskId"];
	streamSnapshotGeneration: ReturnType<typeof useRuntimeStateStream>["streamSnapshotGeneration"];
	notificationLogByWorkspaceId: ReturnType<typeof useRuntimeStateStream>["notificationLogByWorkspaceId"];
	peerUnreadHandoffTaskIdsByWorkspaceId: ReturnType<
		typeof useRuntimeStateStream
	>["peerUnreadHandoffTaskIdsByWorkspaceId"];
	streamError: string | null;
	streamServerError: string | null;
	isRuntimeDisconnected: boolean;
	hasReceivedSnapshot: boolean;
	initialSnapshotRecoveryFailed: boolean;
	recheckProjectAvailability: () => void;
	hasNoProjects: boolean;
	isProjectSwitching: boolean;
	lastVisitedEpochMsByProjectId: RecentlyUsedProjectSwitchHistory;
	numericSlotGroupAssignments: ProjectNumericSlotGroupAssignments;
	numericSlotGroupNumberByProjectId: ReadonlyMap<string, ProjectNumericSlotGroupNumber>;
	assignProjectToNumericSlotGroupNumber: (slotNumber: ProjectNumericSlotGroupNumber, projectId: string) => void;
	clearNumericSlotGroupNumber: (slotNumber: ProjectNumericSlotGroupNumber) => void;
	handleSelectProject: (projectId: string) => void;
	handleAddProject: () => void;
	handleAddProjectSuccess: (projectId: string) => Promise<void>;
	handleGetPermanentDeletionPreview: (projectId: string) => Promise<RuntimeProjectPermanentDeletionPreview | null>;
	handlePermanentlyDeleteProjectData: (
		input: RuntimeProjectPermanentDeletionRequest,
	) => Promise<RuntimeProjectPermanentDeletionResult | null>;
	resetProjectNavigationState: () => void;
}

export function useProjectNavigation({
	onProjectSwitchStart,
	onTaskSessionSummaries,
}: UseProjectNavigationInput): UseProjectNavigationResult {
	const [requestedProjectId, setRequestedProjectId] = useState<string | null>(() => {
		if (typeof window === "undefined") {
			return null;
		}
		return parseProjectIdFromPathname(window.location.pathname);
	});
	const [pendingAddedProjectId, setPendingAddedProjectId] = useState<string | null>(null);
	const [permanentlyDeletingProjectId, setPermanentlyDeletingProjectId] = useState<string | null>(null);
	const [isAddProjectDialogOpen, setIsAddProjectDialogOpen] = useState(false);
	const [addProjectOpeningRequestSequence, setAddProjectOpeningRequestSequence] = useState(0);
	const openAddProjectDialog = useCallback(() => {
		setAddProjectOpeningRequestSequence((sequence) => sequence + 1);
		setIsAddProjectDialogOpen(true);
	}, []);

	const {
		currentProjectId,
		projects,
		initiatives,
		hasAuthoritativeInitiativeSnapshot,
		workspaceState,
		workspaceMetadata,
		latestTaskChatMessage,
		taskChatMessagesByTaskId,
		taskChatGapRevisionByTaskId,
		latestTaskReadyForReview,
		taskReadyForReviewEvents,
		exploratoryFindings,
		latestExplorationThreadGraphUpdate,
		queuedTaskPromptDeliveryProjectionsByTaskId,
		streamSnapshotGeneration,
		notificationLogByWorkspaceId,
		peerUnreadHandoffTaskIdsByWorkspaceId,
		streamError,
		streamServerError,
		isRuntimeDisconnected,
		hasReceivedSnapshot,
		initialSnapshotRecoveryFailed,
		recheckProjectAvailability,
	} = useRuntimeStateStream(requestedProjectId, onTaskSessionSummaries);

	const hasNoProjects = hasReceivedSnapshot && projects.length === 0 && currentProjectId === null;
	const isProjectSwitching = requestedProjectId !== null && requestedProjectId !== currentProjectId && !hasNoProjects;
	const navigationCurrentProjectId = requestedProjectId ?? currentProjectId;

	const knownProjectIds = useMemo(() => projects.map((project) => project.id), [projects]);
	// 首帧与断连期 projects 为空，此时裁剪会把访问历史与编组全部清空。
	const canPruneMissingProjects = hasReceivedSnapshot && projects.length > 0;

	// recency 的记录点刻意放在这里、以运行时已激活的 currentProjectId 为唯一触发源，而不是包住
	// handleSelectProject：后者会漏掉 popstate 回退、深链首帧的 pathname 解析、以及永久删除后的回落。
	const { lastVisitedEpochMsByProjectId } = useRecentlyUsedProjectSwitchHistory({
		currentProjectId,
		knownProjectIds,
		canPruneMissingProjects,
	});
	const {
		numericSlotGroupAssignments,
		numericSlotGroupNumberByProjectId,
		assignProjectToNumericSlotGroupNumber,
		clearNumericSlotGroupNumber,
	} = useProjectNumericSlotGroupAssignments({ knownProjectIds, canPruneMissingProjects });

	const handleSelectProject = useCallback(
		(projectId: string) => {
			if (!projectId) {
				return;
			}
			if (projectId === currentProjectId) {
				// 切换在途时选回当前项目 = 撤销这次切换。只 return 的话 requestedProjectId 仍指向在途目标，
				// 导航最后照样落到目标项目（跨项目打开的 Cancel、在途期间点回原项目的任务都踩过）。
				if (requestedProjectId !== null && requestedProjectId !== currentProjectId) {
					setRequestedProjectId(projectId);
				}
				return;
			}
			onProjectSwitchStart();
			setRequestedProjectId(projectId);
		},
		[currentProjectId, onProjectSwitchStart, requestedProjectId],
	);

	const latestProjectNavigationStateRef = useRef({
		projects,
		currentProjectId,
		requestedProjectId,
		isProjectSwitching,
		hasReceivedSnapshot,
		workspaceState,
	});
	latestProjectNavigationStateRef.current = {
		projects,
		currentProjectId,
		requestedProjectId,
		isProjectSwitching,
		hasReceivedSnapshot,
		workspaceState,
	};
	const handleSelectProjectRef = useRef(handleSelectProject);
	handleSelectProjectRef.current = handleSelectProject;
	const recheckProjectAvailabilityRef = useRef(recheckProjectAvailability);
	recheckProjectAvailabilityRef.current = recheckProjectAvailability;
	const addedProjectReadyWaitersRef = useRef<
		Map<
			string,
			Array<{
				resolve: () => void;
				reject: (error: Error) => void;
				timer: number;
			}>
		>
	>(new Map());

	useEffect(() => {
		const waitersMap = addedProjectReadyWaitersRef.current;
		if (waitersMap.size === 0) {
			return;
		}
		for (const [projectId, waiters] of [...waitersMap.entries()]) {
			const projectExists = projects.some((project) => project.id === projectId);
			if (!projectExists) {
				continue;
			}
			const switchedToAddedProject =
				currentProjectId === projectId && !isProjectSwitching && hasReceivedSnapshot && workspaceState !== null;
			const userSwitchedAwayAfterProjectRegistered = requestedProjectId !== null && requestedProjectId !== projectId;
			if (!switchedToAddedProject && !userSwitchedAwayAfterProjectRegistered) {
				continue;
			}
			waitersMap.delete(projectId);
			for (const waiter of waiters) {
				window.clearTimeout(waiter.timer);
				waiter.resolve();
			}
		}
	}, [currentProjectId, hasReceivedSnapshot, isProjectSwitching, projects, requestedProjectId, workspaceState]);

	useEffect(() => {
		return () => {
			const waitersMap = addedProjectReadyWaitersRef.current;
			for (const waiters of waitersMap.values()) {
				for (const waiter of waiters) {
					window.clearTimeout(waiter.timer);
					waiter.resolve();
				}
			}
			waitersMap.clear();
		};
	}, []);

	const handleAddProjectSuccess = useCallback((projectId: string): Promise<void> => {
		setPendingAddedProjectId(projectId);
		handleSelectProjectRef.current(projectId);
		const latest = latestProjectNavigationStateRef.current;
		const alreadyPresentAndActive =
			latest.projects.some((project) => project.id === projectId) &&
			latest.currentProjectId === projectId &&
			!latest.isProjectSwitching &&
			latest.hasReceivedSnapshot &&
			latest.workspaceState !== null;
		if (alreadyPresentAndActive) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			const entry = {
				resolve,
				reject,
				timer: 0,
			};
			entry.timer = window.setTimeout(() => {
				const waitersMap = addedProjectReadyWaitersRef.current;
				const currentWaiters = waitersMap.get(projectId);
				if (currentWaiters) {
					const remaining = currentWaiters.filter((candidate) => candidate !== entry);
					if (remaining.length > 0) {
						waitersMap.set(projectId, remaining);
					} else {
						waitersMap.delete(projectId);
					}
				}
				const trpcClient = getRuntimeTrpcClient(null);
				const peer = parsePeerKanbanInstanceQualifiedWorkspaceId(projectId);
				const availability = peer
					? trpcClient.peerInstanceAccess.recheckPairedPeer
							.mutate({ instance: peer.persistentKanbanInstanceId })
							.then(({ check }) => {
								if (!check.reachable) throw new Error(check.message);
								return { projects: latestProjectNavigationStateRef.current.projects };
							})
					: trpcClient.projects.list.query();
				void availability
					.then((response) => {
						if (response.projects.some((project) => project.id === projectId)) {
							recheckProjectAvailabilityRef.current();
							const currentState = latestProjectNavigationStateRef.current;
							const alreadySwitched =
								currentState.currentProjectId === projectId &&
								!currentState.isProjectSwitching &&
								currentState.hasReceivedSnapshot &&
								currentState.workspaceState !== null;
							const userSwitchedAway =
								currentState.requestedProjectId !== null && currentState.requestedProjectId !== projectId;
							if (alreadySwitched || userSwitchedAway) {
								resolve();
								return;
							}
							reject(new Error("项目已注册，但界面切换至新工作区超时，请刷新或从项目列表手动切换。"));
							return;
						}
						reject(new Error("项目已提交添加，但尚未同步到项目列表，请刷新后重试。"));
					})
					.catch(() => {
						reject(new Error("项目已添加，但同步项目列表超时，请刷新后确认。"));
					});
			}, 15_000);
			const existing = addedProjectReadyWaitersRef.current.get(projectId) ?? [];
			existing.push(entry);
			addedProjectReadyWaitersRef.current.set(projectId, existing);
		});
	}, []);

	const handleAddProject = openAddProjectDialog;

	const handleGetPermanentDeletionPreview = useCallback(
		async (projectId: string): Promise<RuntimeProjectPermanentDeletionPreview | null> => {
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const payload = await trpcClient.projects.getPermanentDeletionPreview.query({ projectId });
				if (!payload.ok) {
					throw new Error(payload.error);
				}
				return payload.preview;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notifyError(message);
				return null;
			}
		},
		[currentProjectId],
	);

	const handlePermanentlyDeleteProjectData = useCallback(
		async (input: RuntimeProjectPermanentDeletionRequest): Promise<RuntimeProjectPermanentDeletionResult | null> => {
			if (permanentlyDeletingProjectId) {
				return null;
			}
			setPermanentlyDeletingProjectId(input.projectId);
			try {
				const trpcClient = getRuntimeTrpcClient(currentProjectId);
				const result = await trpcClient.projects.permanentlyDeleteProjectData.mutate(input);
				if (
					currentProjectId === input.projectId &&
					(result.status === "completed" || result.status === "completed_with_retained_staging_directory")
				) {
					onProjectSwitchStart();
					setRequestedProjectId(null);
				}
				return result;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				notifyError(message);
				return null;
			} finally {
				setPermanentlyDeletingProjectId((current) => (current === input.projectId ? null : current));
			}
		},
		[currentProjectId, onProjectSwitchStart, permanentlyDeletingProjectId],
	);

	const canWriteLocation = useCanWriteBoardLocation();
	const handlePopState = useCallback(() => {
		if (typeof window === "undefined" || isCockpitLocation()) {
			return;
		}
		const nextProjectId = parseProjectIdFromPathname(window.location.pathname);
		setRequestedProjectId(nextProjectId);
	}, []);
	useWindowEvent("popstate", handlePopState);

	useEffect(() => {
		if (!canWriteLocation()) {
			return;
		}
		if (
			!hasReceivedSnapshot ||
			!currentProjectId ||
			(requestedProjectId && requestedProjectId !== currentProjectId)
		) {
			return;
		}
		const nextUrl = new URL(window.location.href);
		const nextPathname = buildProjectPathname(currentProjectId);
		if (nextUrl.pathname === nextPathname) {
			return;
		}
		window.history.replaceState(window.history.state, "", `${nextPathname}${nextUrl.search}${nextUrl.hash}`);
	}, [canWriteLocation, requestedProjectId, currentProjectId, hasReceivedSnapshot]);

	useEffect(() => {
		if (!canWriteLocation()) {
			return;
		}
		if (!hasNoProjects || !requestedProjectId) {
			return;
		}
		const nextUrl = new URL(window.location.href);
		if (nextUrl.pathname !== "/") {
			window.history.replaceState(window.history.state, "", `/${nextUrl.search}${nextUrl.hash}`);
		}
		setRequestedProjectId(null);
	}, [canWriteLocation, hasNoProjects, requestedProjectId]);

	useEffect(() => {
		if (!pendingAddedProjectId) {
			return;
		}
		const projectExists = projects.some((project) => project.id === pendingAddedProjectId);
		if (!projectExists && currentProjectId !== pendingAddedProjectId) {
			return;
		}
		setPendingAddedProjectId(null);
	}, [currentProjectId, pendingAddedProjectId, projects]);

	useEffect(() => {
		if (!hasReceivedSnapshot || !requestedProjectId) {
			return;
		}
		if (pendingAddedProjectId && requestedProjectId === pendingAddedProjectId) {
			return;
		}
		const requestedStillExists = projects.some((project) => project.id === requestedProjectId);
		if (requestedStillExists) {
			return;
		}
		// 请求的项目已不在项目列表中（如已删除或取消配对）：优先跟随服务端回退的 currentProjectId；
		// 若本机无注册项目导致服务端返回 currentProjectId 为 null 但列表中仍有其他远端项目，
		// 回落到首个存活项目（或清空 requestedProjectId），防止 isProjectSwitching 永久卡在加载界面。
		const fallbackProjectId = currentProjectId ?? projects[0]?.id ?? null;
		if (fallbackProjectId === null && canWriteLocation()) {
			const nextUrl = new URL(window.location.href);
			if (nextUrl.pathname !== "/") {
				window.history.replaceState(window.history.state, "", `/${nextUrl.search}${nextUrl.hash}`);
			}
		}
		setRequestedProjectId(fallbackProjectId);
	}, [canWriteLocation, currentProjectId, hasReceivedSnapshot, pendingAddedProjectId, projects, requestedProjectId]);

	const resetProjectNavigationState = useCallback(() => {
		setPermanentlyDeletingProjectId(null);
		setIsAddProjectDialogOpen(false);
	}, []);

	return {
		requestedProjectId,
		navigationCurrentProjectId,
		permanentlyDeletingProjectId,
		isAddProjectDialogOpen,
		addProjectOpeningRequestSequence,
		setIsAddProjectDialogOpen,
		currentProjectId,
		projects,
		initiatives,
		hasAuthoritativeInitiativeSnapshot,
		workspaceState,
		workspaceMetadata,
		latestTaskChatMessage,
		taskChatMessagesByTaskId,
		taskChatGapRevisionByTaskId,
		latestTaskReadyForReview,
		taskReadyForReviewEvents,
		exploratoryFindings,
		latestExplorationThreadGraphUpdate,
		queuedTaskPromptDeliveryProjectionsByTaskId,
		streamSnapshotGeneration,
		notificationLogByWorkspaceId,
		peerUnreadHandoffTaskIdsByWorkspaceId,
		streamError,
		streamServerError,
		isRuntimeDisconnected,
		hasReceivedSnapshot,
		initialSnapshotRecoveryFailed,
		recheckProjectAvailability,
		hasNoProjects,
		isProjectSwitching,
		lastVisitedEpochMsByProjectId,
		numericSlotGroupAssignments,
		numericSlotGroupNumberByProjectId,
		assignProjectToNumericSlotGroupNumber,
		clearNumericSlotGroupNumber,
		handleSelectProject,
		handleAddProject,
		handleAddProjectSuccess,
		handleGetPermanentDeletionPreview,
		handlePermanentlyDeleteProjectData,
		resetProjectNavigationState,
	};
}
