import type { DropResult } from "@hello-pangea/dnd";
import { describe, expect, it } from "vitest";
import type { RuntimeTaskSessionSummary } from "@/runtime/types";
import { resolveTaskCardDropFromDragResultByTaskId } from "@/state/board-state";
import {
	buildSameRepositoryMergedBoard,
	formatSameRepositorySiblingMergedTaskCardId,
	isSameRepositorySiblingMergedTaskCardId,
	resolveSiblingMemberTaskCardDropIntent,
	type SameRepositoryMergedBoardMember,
	selectPrimaryMemberCardsOfMergedColumn,
	translateMergedColumnDropIntoOwningMemberSpace,
} from "@/state/same-repository-merged-board";
import { projectTaskBoardDisplayGroups } from "@/state/task-board-display-groups";
import { collectTasksPinnedToTaskPinboard } from "@/state/task-pinboard-pinning";
import type { BoardCard, BoardColumnId, BoardData } from "@/types";

const COLUMN_IDS: BoardColumnId[] = ["backlog", "in_progress", "review", "validation", "trash"];
const M2_WS = "m2m2m2m2m2m2~cline-kanban";
const M3_WS = "m3m3m3m3m3m3~cline-kanban";

function card(id: string, updatedAt: number, overrides: Partial<BoardCard> = {}): BoardCard {
	return { id, title: id, prompt: id, startInPlanMode: false, baseRef: "main", createdAt: 1, updatedAt, ...overrides };
}

function board(cardsByColumn: Partial<Record<BoardColumnId, BoardCard[]>>): BoardData {
	return { columns: COLUMN_IDS.map((id) => ({ id, title: id, cards: cardsByColumn[id] ?? [] })) };
}

function local(cards: Partial<Record<BoardColumnId, BoardCard[]>>, isPrimary = true): SameRepositoryMergedBoardMember {
	return {
		workspaceId: "cline-kanban",
		device: { kind: "local" },
		board: board(cards),
		sessions: {},
		workspacePath: "/repos/cline-kanban",
		isPrimary,
		isReadOnly: false,
	};
}

function peer(
	workspaceId: string,
	displayName: string,
	cards: Partial<Record<BoardColumnId, BoardCard[]>>,
	isPrimary = false,
): SameRepositoryMergedBoardMember {
	return {
		workspaceId,
		device: {
			kind: "peer",
			persistentKanbanInstanceId: workspaceId.split("~")[0] ?? workspaceId,
			displayName,
			reachabilityStatus: "reachable",
			lastSuccessfulReadAtEpochMs: 1,
		},
		board: board(cards),
		sessions: {},
		workspacePath: `/${displayName}/cline-kanban`,
		isPrimary,
		isReadOnly: false,
	};
}

function columnCardIds(mergedBoard: { board: BoardData }, columnId: BoardColumnId): string[] {
	return mergedBoard.board.columns.find((column) => column.id === columnId)?.cards.map((entry) => entry.id) ?? [];
}

const sib = (taskId: string, workspaceId = M2_WS) => formatSameRepositorySiblingMergedTaskCardId(workspaceId, taskId);

describe("同源项目合成看板：排序", () => {
	it("交错：按最近更新归并，各设备内部顺序原样保留（即使本身不按时间单调）", () => {
		// 本机 in_progress 手动排过：a(10) 在 b(30) 前面。
		const merged = buildSameRepositoryMergedBoard({
			members: [
				local({ in_progress: [card("a", 10), card("b", 30)] }),
				peer(M2_WS, "M2", { in_progress: [card("x", 20), card("y", 5)] }),
			],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
		});
		expect(columnCardIds(merged, "in_progress")).toEqual([sib("x"), "a", "b", sib("y")]);
	});

	it("Backlog 按 Description 最后更新时间交错；同键时本机在前", () => {
		const merged = buildSameRepositoryMergedBoard({
			members: [
				peer(M2_WS, "M2", { backlog: [card("x", 1, { taskDescriptionLastUpdatedAt: 50 })] }),
				local({ backlog: [card("a", 99, { taskDescriptionLastUpdatedAt: 50 }), card("b", 1)] }),
			],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
		});
		expect(columnCardIds(merged, "backlog")).toEqual(["a", sib("x"), "b"]);
	});

	it("分段：本机在前，其他设备按显示名；结果与谁是主成员无关", () => {
		const members = (primary: "local" | "M2") => [
			peer(M3_WS, "Air", { review: [card("p", 100)] }),
			local({ review: [card("a", 1)] }, primary === "local"),
			peer(M2_WS, "M2", { review: [card("x", 50)] }, primary === "M2"),
		];
		const byLocal = buildSameRepositoryMergedBoard({
			members: members("local"),
			cardOrdering: "segmented_by_device_local_first",
			hiddenDeviceKeys: new Set(),
		});
		expect(columnCardIds(byLocal, "review")).toEqual(["a", sib("p", M3_WS), sib("x")]);
		const byM2 = buildSameRepositoryMergedBoard({
			members: members("M2"),
			cardOrdering: "segmented_by_device_local_first",
			hiddenDeviceKeys: new Set(),
		});
		// 主成员换成 M2：它的卡用真实任务号，本机的卡换成复合 ID，但顺序一样。
		expect(columnCardIds(byM2, "review")).toEqual([sib("a", "cline-kanban"), sib("p", M3_WS), "x"]);
	});

	it("搁置与已迁出的卡不参与归并，追加在列尾交给原有的分组", () => {
		const merged = buildSameRepositoryMergedBoard({
			members: [
				local({
					review: [card("s", 999, { taskShelvingState: { isShelved: true, lastChangedAt: 1 } }), card("a", 5)],
				}),
				peer(M2_WS, "M2", { review: [card("x", 10)] }),
			],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
		});
		expect(columnCardIds(merged, "review")).toEqual([sib("x"), "a", "s"]);
	});
});

describe("同源项目合成看板：身份与筛选", () => {
	it("两台设备同号的卡（认领后的接续卡与墓碑）各有唯一 ID，兄弟卡映射回真实任务号", () => {
		const merged = buildSameRepositoryMergedBoard({
			members: [local({ review: [card("abcde", 2)] }), peer(M2_WS, "M2", { review: [card("abcde", 1)] })],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
		});
		const ids = columnCardIds(merged, "review");
		expect(new Set(ids).size).toBe(2);
		expect(ids).toContain("abcde");
		const sibling = merged.siblingTaskCardsByMergedId.get(sib("abcde"));
		expect(sibling).toMatchObject({ workspaceId: M2_WS, boardColumnId: "review" });
		expect(sibling?.taskCard.id).toBe("abcde");
		expect(isSameRepositorySiblingMergedTaskCardId(sib("abcde"))).toBe(true);
		expect(selectPrimaryMemberCardsOfMergedColumn(merged.board.columns[2]?.cards ?? []).map((c) => c.id)).toEqual([
			"abcde",
		]);
	});

	it("快照没变时克隆引用不变（卡体 memo 生效）", () => {
		const m2Board = { review: [card("x", 1)] };
		const member = peer(M2_WS, "M2", m2Board);
		const first = buildSameRepositoryMergedBoard({
			members: [local({}), member],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
		});
		const second = buildSameRepositoryMergedBoard({
			members: [local({}), member],
			cardOrdering: "segmented_by_device_local_first",
			hiddenDeviceKeys: new Set(),
		});
		expect(second.board.columns[2]?.cards[0]).toBe(first.board.columns[2]?.cards[0]);
	});

	it("兄弟卡按卡上记录的主会话取会话（交接后不再按任务号直取），并带上那台设备的全部会话", () => {
		const handedOverSession = {
			taskId: "x-collab",
			taskConversationSessionMetadata: { workspaceTaskId: "x" },
		} as unknown as RuntimeTaskSessionSummary;
		const staleOriginalSession = { taskId: "x" } as unknown as RuntimeTaskSessionSummary;
		const member = {
			...peer(M2_WS, "M2", { review: [card("x", 1, { mainTaskConversationSessionId: "x-collab" })] }),
			sessions: { x: staleOriginalSession, "x-collab": handedOverSession },
		};
		const merged = buildSameRepositoryMergedBoard({
			members: [local({}), member],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
		});
		const sibling = merged.siblingTaskCardsByMergedId.get(sib("x"));
		expect(sibling?.sessionSummary).toBe(handedOverSession);
		expect(sibling?.taskSessions).toBe(member.sessions);
	});

	it("成员没变时兄弟卡的来源信息沿用同一个对象（主成员每次推送不让兄弟卡的 props 失效）", () => {
		const member = peer(M2_WS, "M2", { review: [card("x", 1)] });
		const build = (localCards: Partial<Record<BoardColumnId, BoardCard[]>>) =>
			buildSameRepositoryMergedBoard({
				members: [local(localCards), member],
				cardOrdering: "interleaved_by_recent_update",
				hiddenDeviceKeys: new Set(),
			});
		const first = build({});
		const second = build({ review: [card("a", 2)] });
		expect(second.siblingTaskCardsByMergedId.get(sib("x"))).toBe(first.siblingTaskCardsByMergedId.get(sib("x")));
		const readOnly = buildSameRepositoryMergedBoard({
			members: [local({}), { ...member, isReadOnly: true }],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
		});
		expect(readOnly.siblingTaskCardsByMergedId.get(sib("x"))?.isReadOnly).toBe(true);
	});

	it("设备筛选隐藏整台设备（含搁置组），聚焦的卡豁免并标为不可拖；计数不受筛选影响", () => {
		const merged = buildSameRepositoryMergedBoard({
			members: [
				local({ review: [card("a", 1)] }),
				peer(M2_WS, "M2", {
					review: [card("x", 3), card("y", 2, { taskShelvingState: { isShelved: true, lastChangedAt: 1 } })],
					trash: [card("z", 1)],
				}),
			],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set([`peer:m2m2m2m2m2m2`]),
			alwaysVisibleMergedTaskCardId: sib("x"),
		});
		expect(columnCardIds(merged, "review")).toEqual([sib("x"), "a"]);
		expect(columnCardIds(merged, "trash")).toEqual([]);
		expect(merged.nonDraggableMergedTaskCardIds.has(sib("x"))).toBe(true);
		expect(merged.hiddenTaskCardCount).toBe(2);
		expect(merged.devices.map((device) => [device.deviceKey, device.isHidden, device.activeTaskCardCount])).toEqual([
			["local", false, 1],
			["peer:m2m2m2m2m2m2", true, 1],
		]);
	});
});

describe("同源项目合成看板：跨实例认领的接续（回归样本 d7ca0）", () => {
	const M2_INSTANCE_ID = "1eii4h8coplm";
	const M2_CLINE_KANBAN = `${M2_INSTANCE_ID}~cline-kanban`;
	const successorOf = (sourceCreatedAt: number, phase: "awaiting_source_release" | "active" = "active") => ({
		taskPeerInstanceOwnershipTransfer: {
			role: "claimed_from_peer_instance" as const,
			claimId: "33333333-3333-4333-8333-333333333333",
			sourcePeerInstance: { persistentKanbanInstanceId: M2_INSTANCE_ID, displayName: "M2" },
			sourceTask: { workspaceId: "cline-kanban", taskId: "d7ca0", taskIncarnationCreatedAtEpochMs: sourceCreatedAt },
			phase,
			claimInitiator: { initiatorKind: "web_ui_user" as const },
			lastChangedAtEpochMs: 1,
		},
	});
	const build = (members: SameRepositoryMergedBoardMember[]) =>
		buildSameRepositoryMergedBoard({
			members,
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
		});
	const groupCardIds = (merged: ReturnType<typeof build>, groupId: string) =>
		projectTaskBoardDisplayGroups(merged.board.columns, {
			cardIdsDisplayedAsMovedOutToPeerInstance: merged.cardIdsDisplayedAsMovedOutToPeerInstance,
		})
			.find((group) => group.id === groupId)
			?.cards.map((entry) => entry.id) ?? [];

	it("M2 上还没显示成已迁出的来源卡（离线前的旧快照）只在「已迁出」组里，普通列只显示本机的接续卡", () => {
		const merged = build([
			local({ review: [card("d7ca0", 9, { createdAt: 1796128746499, ...successorOf(1795460386585) })] }),
			peer(M2_CLINE_KANBAN, "M2", {
				review: [card("d7ca0", 5, { createdAt: 1795460386585, pinnedToTaskPinboardAt: 3 }), card("x", 4)],
			}),
		]);
		const staleSourceId = formatSameRepositorySiblingMergedTaskCardId(M2_CLINE_KANBAN, "d7ca0");
		expect(groupCardIds(merged, "review")).toEqual([
			"d7ca0",
			formatSameRepositorySiblingMergedTaskCardId(M2_CLINE_KANBAN, "x"),
		]);
		expect(groupCardIds(merged, "peer_moved_out")).toEqual([staleSourceId]);
		expect(merged.devices.find((device) => device.workspaceId === M2_CLINE_KANBAN)?.activeTaskCardCount).toBe(1);
		// 置顶过的旧来源卡也不留在置顶板上。
		expect(
			collectTasksPinnedToTaskPinboard(merged.board, {
				cardIdsDisplayedAsMovedOutToPeerInstance: merged.cardIdsDisplayedAsMovedOutToPeerInstance,
			}),
		).toEqual([]);
	});

	it("旧来源卡在显示上补成已迁出：卡上写明迁到本机并带上接续卡，可跳过去", () => {
		const merged = buildSameRepositoryMergedBoard({
			members: [
				local({ review: [card("d7ca0", 9, { createdAt: 1796128746499, ...successorOf(1795460386585) })] }),
				peer(M2_CLINE_KANBAN, "M2", { review: [card("d7ca0", 5, { createdAt: 1795460386585 })] }),
			],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
			localPersistentKanbanInstanceId: "wsbinstance0",
		});
		const staleSourceId = formatSameRepositorySiblingMergedTaskCardId(M2_CLINE_KANBAN, "d7ca0");
		const expectedRelease = {
			role: "releasing_to_peer_instance",
			phase: "released",
			claimingPeerInstance: { persistentKanbanInstanceId: "wsbinstance0" },
			claimedTaskOnPeerInstance: {
				workspaceId: "cline-kanban",
				taskId: "d7ca0",
				taskIncarnationCreatedAtEpochMs: 1796128746499,
			},
		};
		expect(
			merged.siblingTaskCardsByMergedId.get(staleSourceId)?.taskCard.taskPeerInstanceOwnershipTransfer,
		).toMatchObject(expectedRelease);
		const displayed = merged.board.columns
			.flatMap((column) => column.cards)
			.find((entry) => entry.id === staleSourceId);
		expect(displayed?.taskPeerInstanceOwnershipTransfer).toMatchObject(expectedRelease);
		// 成员自己的看板不改写。
		expect(
			merged.memberBoardsByWorkspaceId.get(M2_CLINE_KANBAN)?.columns.find((column) => column.id === "review")
				?.cards[0]?.taskPeerInstanceOwnershipTransfer,
		).toBeUndefined();
	});

	it("拖动同设备的其他卡：落点按那台设备自己的看板换算（旧来源卡仍在它的原列里）", () => {
		const merged = build([
			local({ review: [card("d7ca0", 9, { createdAt: 1796128746499, ...successorOf(1795460386585) })] }),
			peer(M2_CLINE_KANBAN, "M2", {
				review: [card("d7ca0", 5, { createdAt: 1795460386585 }), card("aaaa1", 4), card("bbbb2", 3)],
			}),
		]);
		const dragged = formatSameRepositorySiblingMergedTaskCardId(M2_CLINE_KANBAN, "aaaa1");
		expect(groupCardIds(merged, "review")).toEqual([
			"d7ca0",
			dragged,
			formatSameRepositorySiblingMergedTaskCardId(M2_CLINE_KANBAN, "bbbb2"),
		]);
		const translated = translateMergedColumnDropIntoOwningMemberSpace(merged, {
			draggableId: dragged,
			type: "CARD",
			reason: "DROP",
			mode: "FLUID",
			source: { droppableId: "review", index: 1 },
			destination: { droppableId: "review", index: 2 },
			combine: null,
		});
		const m2Board = merged.memberBoardsByWorkspaceId.get(M2_CLINE_KANBAN);
		if (!translated || !m2Board) throw new Error("应换算成功");
		expect(resolveTaskCardDropFromDragResultByTaskId(m2Board, translated.memberDropResult)).toEqual({
			taskCardDropKind: "task_card_reordered_within_board_column",
			taskId: "aaaa1",
			boardColumnId: "review",
			destinationIndex: 2,
		});
	});

	it("把卡放回看得见的原位（旧来源卡夹在中间）：不发重排", () => {
		const merged = build([
			local({ review: [card("d7ca0", 9, { createdAt: 1796128746499, ...successorOf(1795460386585) })] }),
			peer(M2_CLINE_KANBAN, "M2", {
				review: [card("aaaa1", 4), card("d7ca0", 5, { createdAt: 1795460386585 }), card("bbbb2", 3)],
			}),
		]);
		const dragged = formatSameRepositorySiblingMergedTaskCardId(M2_CLINE_KANBAN, "aaaa1");
		expect(groupCardIds(merged, "review")).toEqual([
			"d7ca0",
			dragged,
			formatSameRepositorySiblingMergedTaskCardId(M2_CLINE_KANBAN, "bbbb2"),
		]);
		const translated = translateMergedColumnDropIntoOwningMemberSpace(merged, {
			draggableId: dragged,
			type: "CARD",
			reason: "DROP",
			mode: "FLUID",
			source: { droppableId: "review", index: 1 },
			destination: { droppableId: "review", index: 1 },
			combine: null,
		});
		const m2Board = merged.memberBoardsByWorkspaceId.get(M2_CLINE_KANBAN);
		if (!translated || !m2Board) throw new Error("应换算成功");
		expect(resolveTaskCardDropFromDragResultByTaskId(m2Board, translated.memberDropResult)).toEqual({
			taskCardDropKind: "no_effective_task_card_drop",
		});
	});

	it("接续卡在第三台设备上、来源快照早于迁出记录：按那台设备的显示名写明去向", () => {
		const third = "thirdinst001~cline-kanban";
		const merged = buildSameRepositoryMergedBoard({
			members: [
				local({ backlog: [card("x0001", 1)] }),
				peer(M2_CLINE_KANBAN, "M2", { review: [card("d7ca0", 5, { createdAt: 1795460386585 })] }),
				peer(third, "MBP", {
					review: [card("d7ca0", 9, { createdAt: 1796128746499, ...successorOf(1795460386585) })],
				}),
			],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(),
			localPersistentKanbanInstanceId: "wsbinstance0",
		});
		expect(
			merged.siblingTaskCardsByMergedId.get(formatSameRepositorySiblingMergedTaskCardId(M2_CLINE_KANBAN, "d7ca0"))
				?.taskCard.taskPeerInstanceOwnershipTransfer,
		).toMatchObject({
			phase: "released",
			claimingPeerInstance: { persistentKanbanInstanceId: "thirdinst001", displayName: "MBP" },
			claimedTaskOnPeerInstance: { workspaceId: "cline-kanban", taskId: "d7ca0" },
		});
	});

	it("当前打开的是来源设备（主成员的卡是那张旧来源卡）时同样归入「已迁出」", () => {
		const merged = build([
			peer(M2_CLINE_KANBAN, "M2", { review: [card("d7ca0", 5, { createdAt: 1795460386585 })] }, true),
			local({ review: [card("d7ca0", 9, { createdAt: 1796128746499, ...successorOf(1795460386585) })] }, false),
		]);
		expect(groupCardIds(merged, "peer_moved_out")).toEqual(["d7ca0"]);
		expect(groupCardIds(merged, "review")).toEqual([sib("d7ca0", "cline-kanban")]);
	});

	it("同号、没有迁移关系的独立卡，以及接续卡还在等来源确认时，两张都留在普通列里", () => {
		const independent = build([
			local({ review: [card("d7ca0", 9, { createdAt: 2 })] }),
			peer(M2_CLINE_KANBAN, "M2", { review: [card("d7ca0", 5, { createdAt: 1 })] }),
		]);
		expect(groupCardIds(independent, "review")).toHaveLength(2);
		expect(independent.cardIdsDisplayedAsMovedOutToPeerInstance.size).toBe(0);
		const awaiting = build([
			local({ review: [card("d7ca0", 9, { createdAt: 2, ...successorOf(1, "awaiting_source_release") })] }),
			peer(M2_CLINE_KANBAN, "M2", { review: [card("d7ca0", 5, { createdAt: 1 })] }),
		]);
		expect(groupCardIds(awaiting, "review")).toHaveLength(2);
	});
});

describe("同源项目合成看板：拖拽落点换算", () => {
	// 交错后 in_progress：x(M2,40) a(本机,30) y(M2,20) b(本机,10) c(本机,5)
	const merged = buildSameRepositoryMergedBoard({
		members: [
			local({ in_progress: [card("a", 30), card("b", 10), card("c", 5)], review: [card("r", 1)] }),
			peer(M2_WS, "M2", { in_progress: [card("x", 40), card("y", 20)], review: [card("q", 2)] }),
		],
		cardOrdering: "interleaved_by_recent_update",
		hiddenDeviceKeys: new Set(),
	});

	function drop(draggableId: string, source: [string, number], destination: [string, number]): DropResult {
		return {
			draggableId,
			type: "CARD",
			reason: "DROP",
			mode: "FLUID",
			source: { droppableId: source[0], index: source[1] },
			destination: { droppableId: destination[0], index: destination[1] },
			combine: null,
		};
	}

	it("主成员的卡：合并列里的位置换算成本机卡里的下标", () => {
		// 把 c 拖到列首：本机卡里排第 0。
		expect(
			translateMergedColumnDropIntoOwningMemberSpace(merged, drop("c", ["in_progress", 4], ["in_progress", 0])),
		).toEqual({
			workspaceId: "cline-kanban",
			memberDropResult: expect.objectContaining({
				draggableId: "c",
				source: { droppableId: "in_progress", index: 2 },
				destination: { droppableId: "in_progress", index: 0 },
			}),
		});
		// 去掉 c 后是 x a y b，落在第 3 位（y 与 b 之间）：之前只有 a 一张本机卡 → 本机卡里排第 1（a 与 b 之间）。
		expect(
			translateMergedColumnDropIntoOwningMemberSpace(merged, drop("c", ["in_progress", 4], ["in_progress", 3]))
				?.memberDropResult.destination,
		).toEqual({ droppableId: "in_progress", index: 1 });
		// 跨列落到 review 列尾：review 里本机已有 r。
		expect(
			translateMergedColumnDropIntoOwningMemberSpace(merged, drop("a", ["in_progress", 1], ["review", 2]))
				?.memberDropResult.destination,
		).toEqual({ droppableId: "review", index: 1 });
	});

	it("兄弟卡：换算到那台设备的看板，并分派成按卡动作", () => {
		const translated = translateMergedColumnDropIntoOwningMemberSpace(
			merged,
			drop(sib("y"), ["in_progress", 2], ["in_progress", 0]),
		);
		expect(translated?.workspaceId).toBe(M2_WS);
		expect(translated?.memberDropResult).toMatchObject({
			draggableId: "y",
			source: { index: 1 },
			destination: { droppableId: "in_progress", index: 0 },
		});
		const m2Board = board({ in_progress: [card("x", 40), card("y", 20)], review: [card("q", 2)] });
		if (!translated) throw new Error("应换算成功");
		expect(resolveSiblingMemberTaskCardDropIntent(m2Board, translated.memberDropResult)).toEqual({
			siblingMemberTaskCardDropIntentKind: "move_without_session_side_effects",
			targetBoardColumnId: "in_progress",
			insertAtIndexWithinTargetBoardColumn: 0,
		});
		const toValidation = translateMergedColumnDropIntoOwningMemberSpace(
			merged,
			drop(sib("x"), ["in_progress", 0], ["validation", 0]),
		);
		if (!toValidation) throw new Error("应换算成功");
		expect(resolveSiblingMemberTaskCardDropIntent(m2Board, toValidation.memberDropResult)).toEqual({
			siblingMemberTaskCardDropIntentKind: "move_without_session_side_effects",
			targetBoardColumnId: "validation",
			insertAtIndexWithinTargetBoardColumn: 0,
		});
		// in_progress → review 只允许程序化移动（drag-rules），拖不过去。
		const toReview = translateMergedColumnDropIntoOwningMemberSpace(
			merged,
			drop(sib("x"), ["in_progress", 0], ["review", 0]),
		);
		if (!toReview) throw new Error("应换算成功");
		expect(resolveSiblingMemberTaskCardDropIntent(m2Board, toReview.memberDropResult)).toEqual({
			siblingMemberTaskCardDropIntentKind: "none",
		});
		const toDone = translateMergedColumnDropIntoOwningMemberSpace(
			merged,
			drop(sib("q"), ["review", 0], ["trash", 0]),
		);
		if (!toDone) throw new Error("应换算成功");
		expect(resolveSiblingMemberTaskCardDropIntent(m2Board, toDone.memberDropResult)).toEqual({
			siblingMemberTaskCardDropIntentKind: "move_into_done",
		});
		const toShelved = translateMergedColumnDropIntoOwningMemberSpace(
			merged,
			drop(sib("q"), ["review", 0], ["shelved", 0]),
		);
		if (!toShelved) throw new Error("应换算成功");
		expect(resolveSiblingMemberTaskCardDropIntent(m2Board, toShelved.memberDropResult)).toEqual({
			siblingMemberTaskCardDropIntentKind: "set_shelving_state",
			isShelved: true,
		});
		// 拖回 backlog 不允许。
		const toBacklog = translateMergedColumnDropIntoOwningMemberSpace(
			merged,
			drop(sib("q"), ["review", 0], ["backlog", 0]),
		);
		if (!toBacklog) throw new Error("应换算成功");
		expect(resolveSiblingMemberTaskCardDropIntent(m2Board, toBacklog.memberDropResult)).toEqual({
			siblingMemberTaskCardDropIntentKind: "none",
		});
	});

	it("筛掉其他设备时换算仍正确（被拖卡所属设备一定可见）", () => {
		const filtered = buildSameRepositoryMergedBoard({
			members: [
				local({ in_progress: [card("a", 30), card("b", 10)] }),
				peer(M2_WS, "M2", { in_progress: [card("x", 40)] }),
			],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(["peer:m2m2m2m2m2m2"]),
		});
		expect(
			translateMergedColumnDropIntoOwningMemberSpace(filtered, drop("b", ["in_progress", 1], ["in_progress", 0]))
				?.memberDropResult,
		).toMatchObject({ source: { index: 1 }, destination: { index: 0 } });
	});

	it("被筛选豁免的聚焦卡不可拖：万一收到它的拖放也不换算（同设备的其他卡都被筛掉，落点无从换算）", () => {
		const merged = buildSameRepositoryMergedBoard({
			members: [local({ review: [card("a", 1), card("b", 2)] }), peer(M2_WS, "M2", { review: [card("x", 3)] })],
			cardOrdering: "interleaved_by_recent_update",
			hiddenDeviceKeys: new Set(["local"]),
			alwaysVisibleMergedTaskCardId: "a",
		});
		expect(merged.nonDraggableMergedTaskCardIds.has("a")).toBe(true);
		expect(
			translateMergedColumnDropIntoOwningMemberSpace(merged, drop("a", ["review", 1], ["review", 0])),
		).toBeNull();
	});

	it("Done 列里的列内重排不发移列命令（命令只接受非 Done 列）", () => {
		const m2Board = board({ trash: [card("x", 2), card("y", 1)] });
		expect(
			resolveSiblingMemberTaskCardDropIntent(m2Board, {
				draggableId: "y",
				type: "CARD",
				source: { droppableId: "trash", index: 1 },
				destination: { droppableId: "trash", index: 0 },
				mode: "FLUID",
				reason: "DROP",
				combine: null,
			}),
		).toEqual({ siblingMemberTaskCardDropIntentKind: "none" });
	});
});
