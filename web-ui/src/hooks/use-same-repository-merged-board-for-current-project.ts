import type { DropResult } from "@hello-pangea/dnd";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { notifyError } from "@/components/app-toaster";
import type { SameRepositoryMergedBoardSiblingTaskCardsContextValue } from "@/components/same-repository-merged-board-sibling-task-cards";
import type {
	SameRepositoryMergedBoardViewControlsDevice,
	SameRepositoryMergedBoardViewControlsModel,
} from "@/components/same-repository-merged-board-view-controls";
import {
	deriveSameRepositoryMemberBoardChangeHintFromProjectSummary,
	type SameRepositoryMemberBoardSnapshot,
	useSameRepositoryMemberBoardsReadFromRuntime,
} from "@/hooks/use-same-repository-member-boards-read-from-runtime";
import type { SameRepositoryMergedBoardViewPreferences } from "@/hooks/use-same-repository-merged-board-view-preferences";
import type { TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher } from "@/hooks/use-task-card-action-handlers-for-other-project-cards-in-cross-project-task-switcher";
import type { RuntimeAgentId, RuntimeProjectSummary, RuntimeTaskSessionSummary } from "@/runtime/types";
import { applyPendingTaskCardCommandBoardOverlay } from "@/state/pending-task-card-command-board-overlay";
import {
	buildSameRepositoryMergedBoard,
	compareSameRepositoryMemberDevices,
	resolveSameRepositoryMemberDeviceKey,
	resolveSiblingMemberTaskCardDropIntent,
	type SameRepositoryMergedBoard,
	type SameRepositoryMergedBoardMember,
	type SameRepositorySiblingTaskCard,
	translateMergedColumnDropIntoOwningMemberSpace,
} from "@/state/same-repository-merged-board";
import { resolveHiddenDeviceKeysOfRepository } from "@/state/same-repository-merged-board-view-preferences";
import { moveTaskCardBetweenNonTrashColumnsThroughRuntime } from "@/state/task-card-action-commands-for-any-workspace";
import {
	prunePendingTaskCardCommandBoardOverlayEntriesSatisfiedByBoard,
	usePendingTaskCardCommandBoardOverlayEntriesByWorkspaceIds,
} from "@/stores/pending-task-card-command-board-overlay-store";
import type { BoardData } from "@/types";
import {
	groupProjectsBySameRepositoryAcrossKanbanInstances,
	resolveOwningKanbanInstanceDeviceOfProject,
} from "@/utils/same-repository-projects-across-kanban-instances";

// 单项目视图的同源项目合成看板（9256f 第二轮）：当前项目所在的仓库在多台设备上都有项目时，把它们的卡放进同一组
// Stage 列（排序与设备筛选按用户偏好）。当前项目（主成员）沿用 App 的 board / sessions 与原有全部逻辑；其他设备上的
// 项目（兄弟成员）另读快照，只在这里的派生结构里出现。本 hook 的输入里刻意没有 setBoard / setSessions：兄弟的卡
// 永远写不进会被整板保存的那份 board。

// 成员能不能读、能不能操作：项目可用才读；所属设备在线、档位不是只读、协议一致才可操作。对端撤销了本机的访问
// （access_denied）时连已读到的快照也不再显示——运行时同样在撤权时清掉缓存、不再展示那台设备的内容。
// 当前打开的项目（主成员）同样按这个口径判只读：它是只读的远端项目时，多选发起不收它的卡。
export function describeSameRepositoryMemberProjectAccess(project: RuntimeProjectSummary): {
	isReadable: boolean;
	isReadOnly: boolean;
	isAccessRevoked: boolean;
} {
	const owner = project.owningPeerKanbanInstance;
	const isAccessRevoked = owner?.reachabilityStatus === "access_denied";
	const isReadable = project.availability.status === "available" && !isAccessRevoked;
	const isReadOnly =
		!isReadable ||
		(owner !== undefined &&
			(owner.reachabilityStatus !== "reachable" ||
				owner.grantedPermissionLevel === "read" ||
				owner.peerProtocolVersionCompatible === false));
	return { isReadable, isReadOnly, isAccessRevoked };
}

export function useSameRepositoryMergedBoardForCurrentProject(input: {
	projects: readonly RuntimeProjectSummary[];
	currentProjectId: string | null;
	// 单项目范围、当前项目的看板已水合且不在切换中时为 true。
	isEnabled: boolean;
	primaryBoard: BoardData;
	primarySessions: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	primaryWorkspacePath: string | null;
	// Focus View 正聚焦的卡：它所在的设备被筛掉时仍保留。
	selectedTaskId: string | null;
	viewPreferences: SameRepositoryMergedBoardViewPreferences;
	buildTaskCardActionHandlerBundleForOtherProjectTaskCard: TaskCardActionHandlersForOtherProjectCardsInCrossProjectTaskSwitcher["buildTaskCardActionHandlerBundleForOtherProjectTaskCard"];
	onOpenTaskInProject: (workspaceId: string, taskId: string, expectedTaskIncarnationCreatedAtEpochMs?: number) => void;
	defaultAgentId: RuntimeAgentId | null;
	// 本机的持久实例 ID（还没读到时为 null）：认出来源就是本机项目的认领接续关系。
	localPersistentKanbanInstanceId?: string | null;
}): {
	mergedBoard: SameRepositoryMergedBoard | null;
	siblingTaskCardsContextValue: SameRepositoryMergedBoardSiblingTaskCardsContextValue | null;
	viewControls: SameRepositoryMergedBoardViewControlsModel | null;
	resolveSelectedCardOnMergedBoard: (taskId: string) => SameRepositorySiblingTaskCard | null;
	routeDragEndOnMergedBoard: (result: DropResult, primaryDragEnd: (result: DropResult) => void) => void;
	requestMemberReread: (workspaceId: string) => void;
} {
	const {
		projects,
		currentProjectId,
		isEnabled,
		primaryBoard,
		primarySessions,
		primaryWorkspacePath,
		selectedTaskId,
		viewPreferences,
		buildTaskCardActionHandlerBundleForOtherProjectTaskCard,
		onOpenTaskInProject,
		defaultAgentId,
		localPersistentKanbanInstanceId = null,
	} = input;

	// 当前项目所在的跨设备同源组（只在单项目范围、当前项目在这样的组里时存在）。
	const group = useMemo(() => {
		if (!currentProjectId) return null;
		const found = groupProjectsBySameRepositoryAcrossKanbanInstances(projects).find((candidate) =>
			candidate.members.some((member) => member.id === currentProjectId),
		);
		return found?.spansMultipleKanbanInstances ? found : null;
	}, [currentProjectId, projects]);

	const siblingProjects = useMemo(
		() => group?.members.filter((member) => member.id !== currentProjectId) ?? [],
		[currentProjectId, group],
	);
	// 撤权的成员不进读取集合：读取 hook 会丢掉它已有的快照。
	const siblingMembersToRead = useMemo(
		() =>
			siblingProjects
				.filter((project) => !describeSameRepositoryMemberProjectAccess(project).isAccessRevoked)
				.map((project) => ({
					workspaceId: project.id,
					isOnAnotherKanbanInstance: project.owningPeerKanbanInstance !== undefined,
					isReadable: describeSameRepositoryMemberProjectAccess(project).isReadable,
					changeHint: deriveSameRepositoryMemberBoardChangeHintFromProjectSummary(project),
				})),
		[siblingProjects],
	);

	// 主成员最后一次水合好的看板：切到组里另一台设备后，它作为兄弟成员的种子先显示，不闪空。
	const lastHydratedPrimarySnapshotRef = useRef<SameRepositoryMemberBoardSnapshot | null>(null);
	useEffect(() => {
		if (!isEnabled || !currentProjectId || !group) return;
		lastHydratedPrimarySnapshotRef.current = {
			workspaceId: currentProjectId,
			board: primaryBoard,
			sessions: primarySessions,
			workspacePath: primaryWorkspacePath,
		};
	}, [currentProjectId, group, isEnabled, primaryBoard, primarySessions, primaryWorkspacePath]);
	// 种子只在主成员切换时取一次（ref 此刻还是旧主成员最后一次水合好的看板；本次渲染之后的 effect 才写入新主成员）。
	const seedSnapshots = useMemo(() => {
		const seed = lastHydratedPrimarySnapshotRef.current;
		return seed && seed.workspaceId !== currentProjectId ? [seed] : [];
	}, [currentProjectId]);

	const { snapshotsByWorkspaceId, readStatusByWorkspaceId, requestMemberReread } =
		useSameRepositoryMemberBoardsReadFromRuntime({
			siblingMembers: siblingMembersToRead,
			seedSnapshots,
			enabled: isEnabled && group !== null,
		});

	// 兄弟卡的卡片动作在途时同样叠 overlay（命令发出即显示在新位置）；快照体现效果后清掉。
	const siblingWorkspaceIds = useMemo(() => siblingProjects.map((project) => project.id), [siblingProjects]);
	const overlayEntriesByWorkspaceId = usePendingTaskCardCommandBoardOverlayEntriesByWorkspaceIds(siblingWorkspaceIds);
	useEffect(() => {
		for (const [workspaceId, snapshot] of snapshotsByWorkspaceId) {
			prunePendingTaskCardCommandBoardOverlayEntriesSatisfiedByBoard(workspaceId, snapshot.board);
		}
	}, [snapshotsByWorkspaceId]);
	// 兄弟成员显示用的看板：快照叠上在途命令的 overlay。合成列、拖放解析都按它（与用户眼前看到的一致）。
	const displayedSiblingBoardsByWorkspaceId = useMemo(() => {
		const boards = new Map<string, BoardData>();
		for (const [workspaceId, snapshot] of snapshotsByWorkspaceId) {
			const overlayEntries = overlayEntriesByWorkspaceId.get(workspaceId) ?? [];
			boards.set(
				workspaceId,
				overlayEntries.length > 0
					? applyPendingTaskCardCommandBoardOverlay(snapshot.board, overlayEntries)
					: snapshot.board,
			);
		}
		return boards;
	}, [overlayEntriesByWorkspaceId, snapshotsByWorkspaceId]);

	const repositoryGroupKey = group?.groupKey ?? null;
	const allDeviceKeysOfRepository = useMemo(
		() =>
			(group?.members ?? []).map((member) =>
				resolveSameRepositoryMemberDeviceKey(resolveOwningKanbanInstanceDeviceOfProject(member)),
			),
		[group],
	);
	const hiddenDeviceKeys = useMemo(
		() =>
			repositoryGroupKey
				? resolveHiddenDeviceKeysOfRepository({
						hiddenDevicesByRepository: viewPreferences.hiddenDevicesByRepository,
						repositoryGroupKey,
						allDeviceKeysOfRepository,
					})
				: new Set<string>(),
		[allDeviceKeysOfRepository, repositoryGroupKey, viewPreferences.hiddenDevicesByRepository],
	);

	const mergedBoard = useMemo((): SameRepositoryMergedBoard | null => {
		if (!isEnabled || !group || !currentProjectId) return null;
		const currentProject = group.members.find((member) => member.id === currentProjectId);
		if (!currentProject) return null;
		const members: SameRepositoryMergedBoardMember[] = [
			{
				workspaceId: currentProjectId,
				device: resolveOwningKanbanInstanceDeviceOfProject(currentProject),
				board: primaryBoard,
				sessions: primarySessions,
				workspacePath: primaryWorkspacePath,
				isPrimary: true,
				isReadOnly: describeSameRepositoryMemberProjectAccess(currentProject).isReadOnly,
			},
		];
		for (const project of siblingProjects) {
			const snapshot = snapshotsByWorkspaceId.get(project.id);
			const board = displayedSiblingBoardsByWorkspaceId.get(project.id);
			const access = describeSameRepositoryMemberProjectAccess(project);
			if (!snapshot || !board || access.isAccessRevoked) continue;
			members.push({
				workspaceId: project.id,
				device: resolveOwningKanbanInstanceDeviceOfProject(project),
				board,
				sessions: snapshot.sessions,
				workspacePath: snapshot.workspacePath,
				isPrimary: false,
				isReadOnly: access.isReadOnly,
			});
		}
		return buildSameRepositoryMergedBoard({
			members,
			cardOrdering: viewPreferences.cardOrdering,
			hiddenDeviceKeys,
			alwaysVisibleMergedTaskCardId: selectedTaskId,
			localPersistentKanbanInstanceId,
		});
	}, [
		currentProjectId,
		localPersistentKanbanInstanceId,
		displayedSiblingBoardsByWorkspaceId,
		group,
		hiddenDeviceKeys,
		isEnabled,
		primaryBoard,
		primarySessions,
		primaryWorkspacePath,
		selectedTaskId,
		siblingProjects,
		snapshotsByWorkspaceId,
		viewPreferences.cardOrdering,
	]);

	const onActivateSiblingTaskCard = useCallback(
		(sibling: SameRepositorySiblingTaskCard) =>
			onOpenTaskInProject(sibling.workspaceId, sibling.taskCard.id, sibling.taskCard.createdAt),
		[onOpenTaskInProject],
	);

	const { setCardOrdering, toggleDeviceVisibility, showAllDevices } = viewPreferences;
	const viewControls = useMemo((): SameRepositoryMergedBoardViewControlsModel | null => {
		if (!mergedBoard || !repositoryGroupKey || !group) return null;
		return {
			repositoryGroupKey,
			cardOrdering: viewPreferences.cardOrdering,
			onCardOrderingChange: setCardOrdering,
			devices: [
				...mergedBoard.devices.map((device): SameRepositoryMergedBoardViewControlsDevice => {
					const project = group.members.find((member) => member.id === device.workspaceId);
					return {
						...device,
						isReadOnly: project ? describeSameRepositoryMemberProjectAccess(project).isReadOnly : false,
						readStatus: device.isPrimary
							? "loaded"
							: (readStatusByWorkspaceId.get(device.workspaceId) ?? "loading"),
					};
				}),
				// 还没有任何一份快照的兄弟成员（首次读取中、读不到或已被撤权）：也列出来，让人知道这台设备的卡没进来。
				...siblingProjects
					.filter((project) => !mergedBoard.devices.some((device) => device.workspaceId === project.id))
					.map((project): SameRepositoryMergedBoardViewControlsDevice => {
						const device = resolveOwningKanbanInstanceDeviceOfProject(project);
						const deviceKey = resolveSameRepositoryMemberDeviceKey(device);
						const access = describeSameRepositoryMemberProjectAccess(project);
						return {
							deviceKey,
							device,
							workspaceId: project.id,
							isPrimary: false,
							isHidden: hiddenDeviceKeys.has(deviceKey),
							isReadOnly: access.isReadOnly,
							activeTaskCardCount: 0,
							readStatus: access.isReadable ? (readStatusByWorkspaceId.get(project.id) ?? "loading") : "paused",
						};
					}),
				// 设备顺序固定（本机在前），与有没有快照无关：首次读取完成时 chip 不跳位。
			].sort((left, right) => compareSameRepositoryMemberDevices(left.device, right.device)),
			onToggleDeviceVisibility: (deviceKey) =>
				toggleDeviceVisibility({ repositoryGroupKey, deviceKey, allDeviceKeysOfRepository }),
			onShowAllDevices: () => showAllDevices(repositoryGroupKey),
			hiddenTaskCardCount: mergedBoard.hiddenTaskCardCount,
		};
	}, [
		allDeviceKeysOfRepository,
		group,
		hiddenDeviceKeys,
		mergedBoard,
		readStatusByWorkspaceId,
		repositoryGroupKey,
		setCardOrdering,
		showAllDevices,
		siblingProjects,
		toggleDeviceVisibility,
		viewPreferences.cardOrdering,
	]);

	// 交给兄弟卡的动作构建函数保持引用不变（读最新的快照与上游构建函数）：兄弟卡的业务 props 只随卡本身变化失效。
	const latestBuildHandlerInputsRef = useRef({
		buildTaskCardActionHandlerBundleForOtherProjectTaskCard,
		displayedSiblingBoardsByWorkspaceId,
	});
	latestBuildHandlerInputsRef.current = {
		buildTaskCardActionHandlerBundleForOtherProjectTaskCard,
		displayedSiblingBoardsByWorkspaceId,
	};
	const buildSiblingTaskCardActionHandlerBundle = useCallback<
		SameRepositoryMergedBoardSiblingTaskCardsContextValue["buildTaskCardActionHandlerBundleForOtherProjectTaskCard"]
	>((handlerInput) => {
		const latest = latestBuildHandlerInputsRef.current;
		return latest.buildTaskCardActionHandlerBundleForOtherProjectTaskCard({
			...handlerInput,
			boardForOptimisticOverlay:
				handlerInput.boardForOptimisticOverlay ??
				latest.displayedSiblingBoardsByWorkspaceId.get(handlerInput.workspaceId),
		});
	}, []);

	const siblingTaskCardsContextValue = useMemo((): SameRepositoryMergedBoardSiblingTaskCardsContextValue | null => {
		if (!mergedBoard) return null;
		return {
			siblingTaskCardsByMergedId: mergedBoard.siblingTaskCardsByMergedId,
			nonDraggableMergedTaskCardIds: mergedBoard.nonDraggableMergedTaskCardIds,
			cardIdsDisplayedAsMovedOutToPeerInstance: mergedBoard.cardIdsDisplayedAsMovedOutToPeerInstance,
			buildTaskCardActionHandlerBundleForOtherProjectTaskCard: buildSiblingTaskCardActionHandlerBundle,
			onActivateSiblingTaskCard,
			onSiblingTaskCardActionSettled: requestMemberReread,
			defaultAgentId,
			viewControls,
		};
	}, [
		buildSiblingTaskCardActionHandlerBundle,
		defaultAgentId,
		mergedBoard,
		onActivateSiblingTaskCard,
		requestMemberReread,
		viewControls,
	]);

	const resolveSelectedCardOnMergedBoard = useCallback(
		(taskId: string) => mergedBoard?.siblingTaskCardsByMergedId.get(taskId) ?? null,
		[mergedBoard],
	);

	// 合成列上的拖放：先换算到被拖卡所属成员自己的看板。主成员的卡交给原有的拖放处理；兄弟卡按那台设备的看板解析后
	// 分派成按卡、按 workspace 的服务端卡片动作（只读的设备不可拖，到不了这里）。
	const routeDragEndOnMergedBoard = useCallback(
		(result: DropResult, primaryDragEnd: (result: DropResult) => void) => {
			if (!mergedBoard) {
				primaryDragEnd(result);
				return;
			}
			const translated = translateMergedColumnDropIntoOwningMemberSpace(mergedBoard, result);
			if (!translated) return;
			if (translated.workspaceId === mergedBoard.primaryWorkspaceId) {
				primaryDragEnd(translated.memberDropResult);
				return;
			}
			const sibling = mergedBoard.siblingTaskCardsByMergedId.get(result.draggableId);
			const memberBoard = displayedSiblingBoardsByWorkspaceId.get(translated.workspaceId);
			if (!sibling || !memberBoard || sibling.isReadOnly) return;
			const intent = resolveSiblingMemberTaskCardDropIntent(memberBoard, translated.memberDropResult);
			const taskId = sibling.taskCard.id;
			// 开始、进 Done、从 Done 恢复都带上落点（换算到那台设备看板上的下标），与当前项目的卡拖放一致。
			const handlers = buildTaskCardActionHandlerBundleForOtherProjectTaskCard({
				workspaceId: sibling.workspaceId,
				taskCard: sibling.taskCard,
				boardColumnIdContainingTaskCard: sibling.boardColumnId,
				taskCardActionCommandKindInFlight: null,
				boardForOptimisticOverlay: memberBoard,
				...(translated.memberDropResult.destination
					? { insertAtIndexWithinTargetBoardColumnForDragGesture: translated.memberDropResult.destination.index }
					: {}),
			});
			switch (intent.siblingMemberTaskCardDropIntentKind) {
				case "none":
					return;
				case "start_agent_session":
					handlers.onStartTask?.(taskId);
					return;
				case "hand_agent_turn_to_user_into_review":
					handlers.onMoveToReviewTask?.(taskId);
					return;
				case "move_into_done":
					handlers.onMoveToTrashTask?.(taskId);
					return;
				case "restore_from_done":
					handlers.onRestoreFromTrashTask?.(taskId);
					return;
				case "set_shelving_state":
					handlers.onSetTaskShelvingState?.(taskId, intent.isShelved);
					return;
				case "move_without_session_side_effects":
					void moveTaskCardBetweenNonTrashColumnsThroughRuntime({
						workspaceId: sibling.workspaceId,
						taskId,
						expectedTaskIncarnationCreatedAtEpochMs: sibling.taskCard.createdAt,
						targetBoardColumnId: intent.targetBoardColumnId,
						insertAtIndexWithinTargetBoardColumn: intent.insertAtIndexWithinTargetBoardColumn,
						currentProjectBoardForOptimisticOverlay: memberBoard,
					}).then((commandResult) => {
						if (commandResult.taskCardActionCommandExecutionOutcome === "command_failed") {
							notifyError(`Could not move the task: ${commandResult.commandFailureMessage}`);
						}
						requestMemberReread(sibling.workspaceId);
					});
					return;
			}
		},
		[
			buildTaskCardActionHandlerBundleForOtherProjectTaskCard,
			displayedSiblingBoardsByWorkspaceId,
			mergedBoard,
			requestMemberReread,
		],
	);

	return {
		mergedBoard,
		siblingTaskCardsContextValue,
		viewControls,
		resolveSelectedCardOnMergedBoard,
		routeDragEndOnMergedBoard,
		requestMemberReread,
	};
}
