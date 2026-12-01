import type { DropResult } from "@hello-pangea/dnd";
import { isTaskCardMovedOutToPeerInstance } from "@runtime-contract";
import {
	collectActivePeerClaimSuccessorsBySupersededSourceTaskIncarnationKey,
	formatTaskIncarnationKeyInUnifiedBoard,
	projectPeerTaskReleaseImpliedByActiveClaimSuccessor,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { resolveMainTaskConversationSessionSummary } from "@runtime-session-activity";
import { classifyTaskCardBoardColumnTransitionRequestedByUserGesture } from "@runtime-task-card-action-board-column-transitions";
import { resolveTaskDescriptionLastUpdatedAt } from "@runtime-task-state";

import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { resolveTaskCardDropFromDragResultByTaskId, type TaskCardDropResolvedByTaskId } from "@/state/board-state";
import { isTaskCardDisplayedOutsideItsStage, projectTaskBoardDisplayGroups } from "@/state/task-board-display-groups";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";
import type { OwningKanbanInstanceDevice } from "@/utils/same-repository-projects-across-kanban-instances";

// 同源项目的合成看板（9256f 第二轮）：同一个 git 仓库在本机与其他设备上各有一个项目时，单项目视图把它们的卡放进
// 同一组 Stage 列。这里是纯模型：排序、设备筛选、卡片身份与拖拽落点换算。
//
// 当前打开的那个项目是「主成员」，它的卡就是 App 里那份 board 的卡（原对象、真实任务号），所有原有逻辑照旧作用于它；
// 组里其他设备上的项目是「兄弟成员」，它们的卡克隆一份、把 id 换成复合 ID 后放进合成列。两台设备的任务号各自分配、
// 会撞号（跨设备认领还会刻意沿用来源的任务号），复合 ID 让 display groups、拖拽 draggableId、置顶板跳回本体、
// findCardSelection 都能原样使用；主成员的 handler 收到复合 ID 时找不到卡，只会 no-op，不会误伤同号的卡。
// 合成结果只用于显示，绝不写回 App 的 board / sessions（整板保存会把兄弟的卡写进本机的 board.json）。

const SAME_REPOSITORY_SIBLING_TASK_CARD_ID_PREFIX = "same-repository-sibling:";

export function formatSameRepositorySiblingMergedTaskCardId(workspaceId: string, taskId: string): string {
	return `${SAME_REPOSITORY_SIBLING_TASK_CARD_ID_PREFIX}${workspaceId}:${taskId}`;
}

export function isSameRepositorySiblingMergedTaskCardId(taskCardId: string): boolean {
	return taskCardId.startsWith(SAME_REPOSITORY_SIBLING_TASK_CARD_ID_PREFIX);
}

export type SameRepositoryMergedBoardCardOrdering = "interleaved_by_recent_update" | "segmented_by_device_local_first";

export const DEFAULT_SAME_REPOSITORY_MERGED_BOARD_CARD_ORDERING: SameRepositoryMergedBoardCardOrdering =
	"interleaved_by_recent_update";

// 设备筛选与排序用的设备键：本机是 "local"，其他设备按持久实例 ID（显示名可改，实例 ID 不变）。
export function resolveSameRepositoryMemberDeviceKey(device: OwningKanbanInstanceDevice): string {
	return device.kind === "local" ? "local" : `peer:${device.persistentKanbanInstanceId}`;
}

// 设备顺序：本机在前，其他设备按显示名、再按实例 ID。与谁是主成员无关，切换主成员时卡不跳位。
export function compareSameRepositoryMemberDevices(
	left: OwningKanbanInstanceDevice,
	right: OwningKanbanInstanceDevice,
): number {
	if (left.kind !== right.kind) return left.kind === "local" ? -1 : 1;
	if (left.kind === "peer" && right.kind === "peer") {
		return (
			left.displayName.localeCompare(right.displayName) ||
			left.persistentKanbanInstanceId.localeCompare(right.persistentKanbanInstanceId)
		);
	}
	return 0;
}

export interface SameRepositoryMergedBoardMember {
	workspaceId: string;
	device: OwningKanbanInstanceDevice;
	board: BoardData;
	sessions: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	workspacePath: string | null;
	isPrimary: boolean;
	// 此刻只能看不能操作（所属设备读不到、只给了只读、协议不一致）。主成员也可能是（当前打开的就是只读的远端项目）。
	isReadOnly: boolean;
}

export interface SameRepositorySiblingTaskCard {
	mergedTaskCardId: string;
	workspaceId: string;
	// 原卡（真实任务号），交给按卡、按 workspace 的动作与卡体渲染。
	taskCard: BoardCard;
	boardColumnId: BoardColumnId;
	// 主会话：与当前项目的卡同一口径（按卡上记录的主会话 ID 定位并校验归属），不按任务号直取。
	sessionSummary: RuntimeTaskSessionSummary | undefined;
	// 那台设备的全部会话：卡上的活动观察要看同一任务的协作会话。
	taskSessions: Readonly<Record<string, RuntimeTaskSessionSummary>>;
	workspacePath: string | null;
	device: OwningKanbanInstanceDevice;
	isReadOnly: boolean;
}

export interface SameRepositoryMergedBoardDevice {
	deviceKey: string;
	device: OwningKanbanInstanceDevice;
	workspaceId: string;
	isPrimary: boolean;
	isHidden: boolean;
	// 这台设备上在 Stage 列里显示的卡数（不含 Done、搁置与已迁出），筛选 chip 上显示。
	activeTaskCardCount: number;
}

export interface SameRepositoryMergedBoard {
	board: BoardData;
	siblingTaskCardsByMergedId: ReadonlyMap<string, SameRepositorySiblingTaskCard>;
	primaryWorkspaceId: string;
	devices: readonly SameRepositoryMergedBoardDevice[];
	// 被设备筛选隐藏、但因为正聚焦而保留的卡：显示为不可拖。
	nonDraggableMergedTaskCardIds: ReadonlySet<string>;
	// 组里另一台设备上已有激活的认领接续卡的来源卡（按显示用的卡 ID）：卡片字段还不是已迁出（迁出方的数据还没跟上，
	// 例如那台设备离线前的旧快照），同样只在「已迁出」组里显示，普通列只显示接续卡。宿主做 display groups 时传入。
	// 这些卡在显示上补成已迁出（「已迁到 X」与跳往接续卡，见 projectPeerTaskReleaseImpliedByActiveClaimSuccessor）。
	cardIdsDisplayedAsMovedOutToPeerInstance: ReadonlySet<string>;
	// 被认领接续卡取代的来源卡的「workspace + 任务号 + 代次」键（formatTaskIncarnationKeyInUnifiedBoard），供普通搜索过滤。
	supersededSourceTaskIncarnationKeys: ReadonlySet<string>;
	// 各成员自己的看板（未经合成显示的改写）：落点换算按成员自己的可见卡解析。
	memberBoardsByWorkspaceId: ReadonlyMap<string, BoardData>;
	// 被筛选隐藏的卡数（全部列，不含豁免的那张）。
	hiddenTaskCardCount: number;
}

// 被取代的来源卡补上「隐含的迁出事实」后的显示副本，按原卡与补上的内容缓存，快照没变时引用不变。
const cardWithImpliedPeerTaskReleaseByOriginal = new WeakMap<BoardCard, { signature: string; card: BoardCard }>();

function presentTaskCardWithImpliedPeerTaskRelease(
	card: BoardCard,
	impliedRelease: NonNullable<ReturnType<typeof projectPeerTaskReleaseImpliedByActiveClaimSuccessor>>,
): BoardCard {
	const signature = JSON.stringify(impliedRelease);
	const cached = cardWithImpliedPeerTaskReleaseByOriginal.get(card);
	if (cached?.signature === signature) return cached.card;
	const presented: BoardCard = { ...card, taskPeerInstanceOwnershipTransfer: impliedRelease };
	cardWithImpliedPeerTaskReleaseByOriginal.set(card, { signature, card: presented });
	return presented;
}

// 同一个原卡对象总属于同一个兄弟快照：按对象缓存克隆，快照没变时克隆引用不变，卡体的 memo 照常生效。
const siblingMergedTaskCardCloneByOriginal = new WeakMap<BoardCard, BoardCard>();

// 兄弟卡的来源信息同样按原卡缓存：字段都没变时沿用上一次的对象。合成看板随主成员的 board / sessions 每次重算，
// 不缓存的话兄弟卡的业务 props 每次都失效、整列兄弟卡跟着当前项目的每次推送重渲染。
const siblingTaskCardByOriginal = new WeakMap<BoardCard, SameRepositorySiblingTaskCard>();

function reuseSiblingTaskCard(candidate: SameRepositorySiblingTaskCard): SameRepositorySiblingTaskCard {
	const cached = siblingTaskCardByOriginal.get(candidate.taskCard);
	if (
		cached &&
		cached.mergedTaskCardId === candidate.mergedTaskCardId &&
		cached.workspaceId === candidate.workspaceId &&
		cached.boardColumnId === candidate.boardColumnId &&
		cached.sessionSummary === candidate.sessionSummary &&
		cached.taskSessions === candidate.taskSessions &&
		cached.workspacePath === candidate.workspacePath &&
		cached.device === candidate.device &&
		cached.isReadOnly === candidate.isReadOnly
	) {
		return cached;
	}
	siblingTaskCardByOriginal.set(candidate.taskCard, candidate);
	return candidate;
}

function cloneSiblingTaskCardWithMergedId(workspaceId: string, card: BoardCard): BoardCard {
	const mergedId = formatSameRepositorySiblingMergedTaskCardId(workspaceId, card.id);
	const cached = siblingMergedTaskCardCloneByOriginal.get(card);
	if (cached?.id === mergedId) return cached;
	const clone = { ...card, id: mergedId };
	siblingMergedTaskCardCloneByOriginal.set(card, clone);
	return clone;
}

// 交错排序的键：Backlog 用 Description 最后更新时间（与 runtime 的 Backlog 排序同源，合并结果就是全局有序），
// 其他列用 updatedAt（移入列时推进，与「列顶 = 最近移入」同口径；置顶与列内重排不推进它，顺序稳定）。不用会话活动
// 时间：agent 每产出一次卡就会跳位。
function interleavingKeyOf(columnId: BoardColumnId, card: BoardCard): number {
	return columnId === "backlog" ? resolveTaskDescriptionLastUpdatedAt(card) : card.updatedAt;
}

// k 路稳定归并：每次取各设备队首里键最大的（最近的在上），键相同按设备序。每台设备内部的相对顺序原样保留。
function interleaveCardListsByRecentUpdate(columnId: BoardColumnId, lists: readonly BoardCard[][]): BoardCard[] {
	const cursors = lists.map(() => 0);
	const merged: BoardCard[] = [];
	for (;;) {
		let chosenList = -1;
		let chosenKey = Number.NEGATIVE_INFINITY;
		for (let listIndex = 0; listIndex < lists.length; listIndex += 1) {
			const head = lists[listIndex]?.[cursors[listIndex] ?? 0];
			if (!head) continue;
			const key = interleavingKeyOf(columnId, head);
			if (chosenList === -1 || key > chosenKey) {
				chosenList = listIndex;
				chosenKey = key;
			}
		}
		if (chosenList === -1) return merged;
		const card = lists[chosenList]?.[cursors[chosenList] ?? 0];
		if (card) merged.push(card);
		cursors[chosenList] = (cursors[chosenList] ?? 0) + 1;
	}
}

export function buildSameRepositoryMergedBoard(input: {
	members: readonly SameRepositoryMergedBoardMember[];
	cardOrdering: SameRepositoryMergedBoardCardOrdering;
	hiddenDeviceKeys: ReadonlySet<string>;
	// 正聚焦的卡（Focus View）：它所在的设备被筛掉时仍保留这一张，显示为不可拖。
	alwaysVisibleMergedTaskCardId?: string | null;
	// 本机的持久实例 ID（还没读到时为 null）：认领接续卡的来源就是本机项目时据此认出来源卡。
	localPersistentKanbanInstanceId?: string | null;
}): SameRepositoryMergedBoard {
	const primary = input.members.find((member) => member.isPrimary);
	if (!primary) throw new Error("合成看板缺少主成员（当前打开的项目）。");
	const members = [...input.members].sort((left, right) =>
		compareSameRepositoryMemberDevices(left.device, right.device),
	);
	const siblingTaskCardsByMergedId = new Map<string, SameRepositorySiblingTaskCard>();
	const nonDraggableMergedTaskCardIds = new Set<string>();
	// 跨实例认领：只认明确的认领关系（接续卡记着来源的实例、workspace、任务号与创建代次），不按任务号去重。
	const localPersistentKanbanInstanceId = input.localPersistentKanbanInstanceId ?? null;
	const activePeerClaimSuccessorsBySupersededSourceKey =
		collectActivePeerClaimSuccessorsBySupersededSourceTaskIncarnationKey(
			members.flatMap((member) =>
				member.board.columns.flatMap((column) =>
					column.cards.map((card) => ({
						workspaceId: member.workspaceId,
						taskId: card.id,
						createdAt: card.createdAt,
						taskPeerInstanceOwnershipTransfer: card.taskPeerInstanceOwnershipTransfer,
					})),
				),
			),
			localPersistentKanbanInstanceId,
		);
	const displayNameByPeerKanbanInstanceId = new Map<string, string>();
	for (const member of members) {
		if (member.device.kind === "peer") {
			displayNameByPeerKanbanInstanceId.set(member.device.persistentKanbanInstanceId, member.device.displayName);
		}
	}
	const cardIdsDisplayedAsMovedOutToPeerInstance = new Set<string>();
	let hiddenTaskCardCount = 0;
	const activeTaskCardCountByWorkspaceId = new Map<string, number>();

	const columns = primary.board.columns.map((primaryColumn) => {
		const displayedInStageByMember: BoardCard[][] = [];
		const displayedOutsideStage: BoardCard[] = [];
		for (const member of members) {
			const memberColumn = member.board.columns.find((column) => column.id === primaryColumn.id);
			const isHidden = input.hiddenDeviceKeys.has(resolveSameRepositoryMemberDeviceKey(member.device));
			const inStage: BoardCard[] = [];
			for (const card of memberColumn?.cards ?? []) {
				const activePeerClaimSuccessor = activePeerClaimSuccessorsBySupersededSourceKey.get(
					formatTaskIncarnationKeyInUnifiedBoard(member.workspaceId, card.id, card.createdAt),
				);
				const isSupersededByPeerClaimSuccessor = activePeerClaimSuccessor !== undefined;
				const impliedRelease =
					activePeerClaimSuccessor && !isTaskCardMovedOutToPeerInstance(card)
						? projectPeerTaskReleaseImpliedByActiveClaimSuccessor(
								card.taskPeerInstanceOwnershipTransfer,
								activePeerClaimSuccessor,
								localPersistentKanbanInstanceId,
								displayNameByPeerKanbanInstanceId,
							)
						: null;
				const presentedCard = impliedRelease
					? presentTaskCardWithImpliedPeerTaskRelease(card, impliedRelease)
					: card;
				const displayedCard = member.isPrimary
					? presentedCard
					: cloneSiblingTaskCardWithMergedId(member.workspaceId, presentedCard);
				if (!member.isPrimary) {
					siblingTaskCardsByMergedId.set(
						displayedCard.id,
						reuseSiblingTaskCard({
							mergedTaskCardId: displayedCard.id,
							workspaceId: member.workspaceId,
							taskCard: presentedCard,
							boardColumnId: primaryColumn.id,
							sessionSummary: resolveMainTaskConversationSessionSummary(card, member.sessions) ?? undefined,
							taskSessions: member.sessions,
							workspacePath: member.workspacePath,
							device: member.device,
							isReadOnly: member.isReadOnly,
						}),
					);
				}
				if (isSupersededByPeerClaimSuccessor) cardIdsDisplayedAsMovedOutToPeerInstance.add(displayedCard.id);
				const isOutsideStage = isTaskCardDisplayedOutsideItsStage(card) || isSupersededByPeerClaimSuccessor;
				if (!isOutsideStage && primaryColumn.id !== "trash") {
					activeTaskCardCountByWorkspaceId.set(
						member.workspaceId,
						(activeTaskCardCountByWorkspaceId.get(member.workspaceId) ?? 0) + 1,
					);
				}
				if (isHidden) {
					if (displayedCard.id !== input.alwaysVisibleMergedTaskCardId) {
						hiddenTaskCardCount += 1;
						continue;
					}
					nonDraggableMergedTaskCardIds.add(displayedCard.id);
				}
				// 搁置与已迁出的卡不在本列显示（projectTaskBoardDisplayGroups 把它们分去自己的组并按变更时间排序）：
				// 不参与归并，免得一张不显示的队首卡挡住同设备后面更新的卡。
				if (isOutsideStage) displayedOutsideStage.push(displayedCard);
				else inStage.push(displayedCard);
			}
			displayedInStageByMember.push(inStage);
		}
		const inStageCards =
			input.cardOrdering === "interleaved_by_recent_update"
				? interleaveCardListsByRecentUpdate(primaryColumn.id, displayedInStageByMember)
				: displayedInStageByMember.flat();
		return { ...primaryColumn, cards: [...inStageCards, ...displayedOutsideStage] };
	});

	return {
		board: { columns },
		siblingTaskCardsByMergedId,
		primaryWorkspaceId: primary.workspaceId,
		devices: members.map((member) => {
			const deviceKey = resolveSameRepositoryMemberDeviceKey(member.device);
			return {
				deviceKey,
				device: member.device,
				workspaceId: member.workspaceId,
				isPrimary: member.isPrimary,
				isHidden: input.hiddenDeviceKeys.has(deviceKey),
				activeTaskCardCount: activeTaskCardCountByWorkspaceId.get(member.workspaceId) ?? 0,
			};
		}),
		nonDraggableMergedTaskCardIds,
		cardIdsDisplayedAsMovedOutToPeerInstance,
		supersededSourceTaskIncarnationKeys: new Set(activePeerClaimSuccessorsBySupersededSourceKey.keys()),
		memberBoardsByWorkspaceId: new Map(members.map((member) => [member.workspaceId, member.board])),
		hiddenTaskCardCount,
	};
}

export function resolveOwningWorkspaceIdOfMergedTaskCard(
	mergedBoard: Pick<SameRepositoryMergedBoard, "siblingTaskCardsByMergedId" | "primaryWorkspaceId">,
	mergedTaskCardId: string,
): string {
	return mergedBoard.siblingTaskCardsByMergedId.get(mergedTaskCardId)?.workspaceId ?? mergedBoard.primaryWorkspaceId;
}

function displayGroupCardsOfDroppable(
	mergedBoard: Pick<SameRepositoryMergedBoard, "board" | "cardIdsDisplayedAsMovedOutToPeerInstance">,
	droppableId: string,
): readonly BoardCard[] {
	return (
		projectTaskBoardDisplayGroups(mergedBoard.board.columns, {
			cardIdsDisplayedAsMovedOutToPeerInstance: mergedBoard.cardIdsDisplayedAsMovedOutToPeerInstance,
		}).find((group) => group.id === droppableId)?.cards ?? []
	);
}

/**
 * 合成列上的一次拖放 → 被拖卡所属成员自己那份看板上的拖放。
 *
 * 落点换算：合成列（渲染出来的那份 display group，全都是 Draggable）里的目标位置 → 同一设备的卡在该位置之前有几张，
 * 即该成员「本列可见卡」里的下标；源位置同理。成立的前提是：渲染列表里属于被拖卡所属设备的那部分子序列，正好是该成员
 * 本列可见卡的原顺序——交错归并与分段都保序；筛选按整台设备隐藏，而被拖卡所属的设备一定可见（被豁免的聚焦卡不可拖）；
 * 渐进渲染只渲染前缀，不改变位置之前的计数。之后交给成员看板上现成的按任务号解析（resolveTaskCardDropFromDragResultByTaskId）。
 *
 * 例外是被认领接续卡取代的来源卡：合成显示把它移去「已迁出」组，成员自己的看板仍把它算在原列里。所以下标最终按
 * 成员自己的可见卡给出：源位置取被拖卡在其中的位置，目标位置取「合成列里落点之后第一张同设备的卡」在其中的位置
 * （没有这样的卡就放在末尾）。没有被取代的卡时两种算法结果相同。落点之后第一张同设备的卡正是被拖卡原本的下一张
 * （跳过被取代的卡）时，看得见的顺序没变，按放回原位处理，不发重排。
 */
export function translateMergedColumnDropIntoOwningMemberSpace(
	mergedBoard: SameRepositoryMergedBoard,
	result: DropResult,
): { workspaceId: string; memberDropResult: DropResult } | null {
	const draggedMergedId = result.draggableId;
	// 被筛选豁免的聚焦卡不可拖（宿主已禁用拖拽）；万一仍收到它的拖放，同设备的其他卡都被筛掉，落点无从换算，丢弃。
	if (mergedBoard.nonDraggableMergedTaskCardIds.has(draggedMergedId)) return null;
	const workspaceId = resolveOwningWorkspaceIdOfMergedTaskCard(mergedBoard, draggedMergedId);
	const realTaskId = mergedBoard.siblingTaskCardsByMergedId.get(draggedMergedId)?.taskCard.id ?? draggedMergedId;
	const isSameOwner = (card: BoardCard) =>
		resolveOwningWorkspaceIdOfMergedTaskCard(mergedBoard, card.id) === workspaceId;
	const realTaskIdOf = (card: BoardCard) =>
		mergedBoard.siblingTaskCardsByMergedId.get(card.id)?.taskCard.id ?? card.id;
	const memberBoard = mergedBoard.memberBoardsByWorkspaceId.get(workspaceId);
	// 成员自己看板上这一列的可见卡（真实任务号），与成员看板上的落点解析同一口径。不是 Stage 列（搁置、已迁出）时为 null。
	const memberVisibleTaskIdsOf = (columnId: string) =>
		memberBoard?.columns
			.find((column) => column.id === columnId)
			?.cards.filter((card) => !isTaskCardDisplayedOutsideItsStage(card))
			.map((card) => card.id) ?? null;
	const sourceCards = displayGroupCardsOfDroppable(mergedBoard, result.source.droppableId);
	const sourceIndexInMerged = sourceCards.findIndex((card) => card.id === draggedMergedId);
	const memberSourceIndexInMember = memberVisibleTaskIdsOf(result.source.droppableId)?.indexOf(realTaskId) ?? -1;
	const memberSourceIndex =
		memberSourceIndexInMember >= 0
			? memberSourceIndexInMember
			: sourceCards.slice(0, sourceIndexInMerged < 0 ? result.source.index : sourceIndexInMerged).filter(isSameOwner)
					.length;
	let destination: DropResult["destination"] = null;
	if (result.destination) {
		const destinationCardsWithoutDragged = displayGroupCardsOfDroppable(
			mergedBoard,
			result.destination.droppableId,
		).filter((card) => card.id !== draggedMergedId);
		const memberDestinationTaskIds = memberVisibleTaskIdsOf(result.destination.droppableId)?.filter(
			(taskId) => taskId !== realTaskId,
		);
		const anchorCard = destinationCardsWithoutDragged.slice(result.destination.index).find(isSameOwner);
		const memberSourceTaskIds = memberVisibleTaskIdsOf(result.source.droppableId);
		const draggedIndexInMemberSource = memberSourceTaskIds?.indexOf(realTaskId) ?? -1;
		const isShownMemberTask = (taskId: string) =>
			!mergedBoard.cardIdsDisplayedAsMovedOutToPeerInstance.has(
				workspaceId === mergedBoard.primaryWorkspaceId
					? taskId
					: formatSameRepositorySiblingMergedTaskCardId(workspaceId, taskId),
			);
		const nextShownTaskIdAfterDragged =
			memberSourceTaskIds && draggedIndexInMemberSource >= 0
				? (memberSourceTaskIds.slice(draggedIndexInMemberSource + 1).find(isShownMemberTask) ?? null)
				: undefined;
		const isDroppedBackIntoVisiblyUnchangedPosition =
			result.destination.droppableId === result.source.droppableId &&
			nextShownTaskIdAfterDragged !== undefined &&
			(anchorCard ? realTaskIdOf(anchorCard) : null) === nextShownTaskIdAfterDragged;
		const anchorIndexInMember = isDroppedBackIntoVisiblyUnchangedPosition
			? draggedIndexInMemberSource
			: memberDestinationTaskIds && anchorCard
				? memberDestinationTaskIds.indexOf(realTaskIdOf(anchorCard))
				: (memberDestinationTaskIds?.length ?? -1);
		destination = {
			droppableId: result.destination.droppableId,
			index:
				anchorIndexInMember >= 0
					? anchorIndexInMember
					: destinationCardsWithoutDragged.slice(0, result.destination.index).filter(isSameOwner).length,
		};
	}
	return {
		workspaceId,
		memberDropResult: {
			...result,
			draggableId: realTaskId,
			source: { droppableId: result.source.droppableId, index: memberSourceIndex },
			destination,
		},
	};
}

// 兄弟成员的卡被拖放后该做什么（按卡、按 workspace 的服务端卡片动作）。
export type SiblingMemberTaskCardDropIntent =
	| { siblingMemberTaskCardDropIntentKind: "none" }
	| { siblingMemberTaskCardDropIntentKind: "start_agent_session" }
	| { siblingMemberTaskCardDropIntentKind: "hand_agent_turn_to_user_into_review" }
	| { siblingMemberTaskCardDropIntentKind: "move_into_done" }
	| { siblingMemberTaskCardDropIntentKind: "restore_from_done" }
	| { siblingMemberTaskCardDropIntentKind: "set_shelving_state"; isShelved: boolean }
	| {
			siblingMemberTaskCardDropIntentKind: "move_without_session_side_effects";
			targetBoardColumnId: BoardColumnId;
			insertAtIndexWithinTargetBoardColumn: number;
	  };

export function classifySiblingMemberTaskCardDrop(drop: TaskCardDropResolvedByTaskId): SiblingMemberTaskCardDropIntent {
	switch (drop.taskCardDropKind) {
		case "no_effective_task_card_drop":
			return { siblingMemberTaskCardDropIntentKind: "none" };
		case "task_card_shelving_state_changed":
			return { siblingMemberTaskCardDropIntentKind: "set_shelving_state", isShelved: drop.isShelved };
		case "task_card_reordered_within_board_column":
			// Done 列里的先后不经卡片动作命令调整（移列命令只接受非 Done 列）。
			if (drop.boardColumnId === "trash") return { siblingMemberTaskCardDropIntentKind: "none" };
			return {
				siblingMemberTaskCardDropIntentKind: "move_without_session_side_effects",
				targetBoardColumnId: drop.boardColumnId,
				insertAtIndexWithinTargetBoardColumn: drop.destinationIndex,
			};
		case "task_card_moved_between_board_columns": {
			switch (classifyTaskCardBoardColumnTransitionRequestedByUserGesture(drop.fromColumnId, drop.toColumnId)) {
				case "board_column_transition_starting_agent_session":
					return { siblingMemberTaskCardDropIntentKind: "start_agent_session" };
				case "board_column_transition_handing_agent_turn_to_user":
					return { siblingMemberTaskCardDropIntentKind: "hand_agent_turn_to_user_into_review" };
				case "board_column_transition_into_done_stopping_sessions_and_deleting_worktree":
					return { siblingMemberTaskCardDropIntentKind: "move_into_done" };
				case "board_column_transition_restoring_from_done_resuming_agent_session":
					return { siblingMemberTaskCardDropIntentKind: "restore_from_done" };
				case "board_column_transition_without_session_side_effects":
				case "board_column_reorder_without_session_side_effects":
					return {
						siblingMemberTaskCardDropIntentKind: "move_without_session_side_effects",
						targetBoardColumnId: drop.toColumnId,
						insertAtIndexWithinTargetBoardColumn: drop.destinationIndex,
					};
				case "board_column_transition_not_allowed_as_user_gesture":
					return { siblingMemberTaskCardDropIntentKind: "none" };
			}
		}
	}
}

// 兄弟成员看板上的一次拖放该做什么：先按任务号在那份看板上解析落点，再分类。
export function resolveSiblingMemberTaskCardDropIntent(
	siblingBoard: BoardData,
	memberDropResult: DropResult,
): SiblingMemberTaskCardDropIntent {
	return classifySiblingMemberTaskCardDrop(resolveTaskCardDropFromDragResultByTaskId(siblingBoard, memberDropResult));
}

// 列级批量动作（Start all、Clear trash 等）只作用于主成员：从合成列里取主成员的卡。
export function selectPrimaryMemberCardsOfMergedColumn<TCard extends Pick<BoardCard, "id">>(cards: readonly TCard[]) {
	return cards.filter((card) => !isSameRepositorySiblingMergedTaskCardId(card.id));
}
