import { describe, expect, it } from "vitest";
import type { RuntimeProjectSummary, RuntimeTaskPeerInstanceOwnershipTransfer } from "@/runtime/types";
import type { BoardCard } from "@/types";
import {
	buildDisplayNameByPeerKanbanInstanceId,
	collectPeerClaimEvidenceInProjectCatalog,
	presentTaskCardWithPeerTaskReleaseKnownFromCrossProjectEntry,
} from "@/utils/peer-task-claim-card-presentation";

// 回归样本 d7ca0（9256f）：M2 的 d7ca0 认领到 ws-b 后，ws-b 上读到的 M2 数据一度还没显示成已迁出。

const M2_INSTANCE_ID = "1eii4h8coplm";
const WSB_INSTANCE_ID = "wsbinstance0";
const M2_CLINE_KANBAN = `${M2_INSTANCE_ID}~cline-kanban`;
const SOURCE_CREATED_AT = 1795460386585;
const SUCCESSOR_CREATED_AT = 1796128746499;

function card(id: string, createdAt: number, overrides: Partial<BoardCard> = {}): BoardCard {
	return { id, title: id, prompt: id, startInPlanMode: false, baseRef: "main", createdAt, updatedAt: 1, ...overrides };
}

const claimedFromM2: RuntimeTaskPeerInstanceOwnershipTransfer = {
	role: "claimed_from_peer_instance",
	claimId: "33333333-3333-4333-8333-333333333333",
	sourcePeerInstance: { persistentKanbanInstanceId: M2_INSTANCE_ID, displayName: "M2" },
	sourceTask: { workspaceId: "cline-kanban", taskId: "d7ca0", taskIncarnationCreatedAtEpochMs: SOURCE_CREATED_AT },
	phase: "active",
	claimInitiator: { initiatorKind: "web_ui_user" },
	lastChangedAtEpochMs: 1,
};

function project(
	id: string,
	entries: Array<{
		taskId: string;
		createdAt: number;
		taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
	}>,
	owner?: { persistentKanbanInstanceId: string; displayName: string },
): RuntimeProjectSummary {
	return {
		id,
		name: "cline-kanban",
		path: `/${id}`,
		availability: { status: "available" },
		crossProjectTaskSwitcherEntries: entries,
		...(owner ? { owningPeerKanbanInstance: { ...owner, reachabilityStatus: "reachable" } } : {}),
	} as unknown as RuntimeProjectSummary;
}

describe("当前项目里已被认领接续卡取代的来源卡（普通搜索不收）", () => {
	it("当前打开 M2 的项目、读到旧快照：本机项目条目里的激活接续卡认出 d7ca0；同号的独立卡与重建的新代次不算", () => {
		const projects = [
			project("cline-kanban", [
				{ taskId: "d7ca0", createdAt: SUCCESSOR_CREATED_AT, taskPeerInstanceOwnershipTransfer: claimedFromM2 },
			]),
			project(M2_CLINE_KANBAN, [], { persistentKanbanInstanceId: M2_INSTANCE_ID, displayName: "M2" }),
		];
		const { sourceKeys: superseded } = collectPeerClaimEvidenceInProjectCatalog({
			currentProjectId: M2_CLINE_KANBAN,
			currentProjectBoard: {
				columns: [{ id: "review", title: "Review", cards: [card("d7ca0", SOURCE_CREATED_AT), card("other", 5)] }],
			},
			projects,
			localPersistentKanbanInstanceId: WSB_INSTANCE_ID,
		});
		expect([...superseded]).toEqual([`${M2_CLINE_KANBAN}:d7ca0:${SOURCE_CREATED_AT}`]);
		// 来源上同号重建的新代次、接续卡自己都不在里面（搜索照常收）。
		expect(superseded.has(`${M2_CLINE_KANBAN}:d7ca0:42`)).toBe(false);
		expect(superseded.has(`cline-kanban:d7ca0:${SUCCESSOR_CREATED_AT}`)).toBe(false);
		// 接续卡只在当前项目的卡里（不在目录条目里）时同样认得出：当前打开的是接续卡所在的远端项目，来源在本机索引里。
		expect([
			...collectPeerClaimEvidenceInProjectCatalog({
				currentProjectId: `${M2_INSTANCE_ID}~other`,
				currentProjectBoard: {
					columns: [
						{
							id: "review",
							title: "Review",
							cards: [
								card("e1234", 9, {
									taskPeerInstanceOwnershipTransfer: {
										...claimedFromM2,
										sourcePeerInstance: { persistentKanbanInstanceId: WSB_INSTANCE_ID, displayName: "ws-b" },
										sourceTask: {
											workspaceId: "cline-kanban",
											taskId: "e1234",
											taskIncarnationCreatedAtEpochMs: 3,
										},
									},
								}),
							],
						},
					],
				},
				projects: [
					project(`${M2_INSTANCE_ID}~other`, [], {
						persistentKanbanInstanceId: M2_INSTANCE_ID,
						displayName: "M2",
					}),
				],
				localPersistentKanbanInstanceId: WSB_INSTANCE_ID,
			}).sourceKeys,
		]).toEqual(["cline-kanban:e1234:3"]);
	});

	it("目录已显示为已迁出的条目也算（迁出前读到的跨项目索引里那张卡不再出现）", () => {
		const released: RuntimeTaskPeerInstanceOwnershipTransfer = {
			role: "releasing_to_peer_instance",
			claimId: "33333333-3333-4333-8333-333333333333",
			claimingPeerInstance: { persistentKanbanInstanceId: M2_INSTANCE_ID, displayName: "M2", grantId: "g" },
			phase: "released",
			busyStrategy: "wait_until_ready",
			requestedAtEpochMs: 1,
			lastChangedAtEpochMs: 1,
		};
		expect([
			...collectPeerClaimEvidenceInProjectCatalog({
				currentProjectId: null,
				currentProjectBoard: { columns: [] },
				projects: [
					project("cline-kanban", [
						{ taskId: "f0001", createdAt: 11, taskPeerInstanceOwnershipTransfer: released },
						{ taskId: "f0002", createdAt: 12 },
					]),
				],
				localPersistentKanbanInstanceId: WSB_INSTANCE_ID,
			}).sourceKeys,
		]).toEqual(["cline-kanban:f0001:11"]);
	});

	it("配对设备的显示名按持久实例 ID 取自项目目录", () => {
		expect([
			...buildDisplayNameByPeerKanbanInstanceId([
				project("cline-kanban", []),
				project(M2_CLINE_KANBAN, [], { persistentKanbanInstanceId: M2_INSTANCE_ID, displayName: "M2" }),
			]),
		]).toEqual([[M2_INSTANCE_ID, "M2"]]);
	});
});

describe("「已迁出」条目展开成卡：带上条目里补成的迁出状态", () => {
	const released: RuntimeTaskPeerInstanceOwnershipTransfer = {
		role: "releasing_to_peer_instance",
		claimId: "33333333-3333-4333-8333-333333333333",
		claimingPeerInstance: { persistentKanbanInstanceId: WSB_INSTANCE_ID, displayName: "本机", grantId: "g" },
		phase: "released",
		busyStrategy: "wait_until_ready",
		requestedAtEpochMs: 1,
		lastChangedAtEpochMs: 1,
		claimedTaskOnPeerInstance: {
			workspaceId: "cline-kanban",
			taskId: "d7ca0",
			taskIncarnationCreatedAtEpochMs: SUCCESSOR_CREATED_AT,
		},
	};

	it("同一代次、卡还不是已迁出时带上；引用稳定；代次不同或条目不是已迁出时原样返回", () => {
		const staleCard = card("d7ca0", SOURCE_CREATED_AT);
		const entry = { createdAt: SOURCE_CREATED_AT, taskPeerInstanceOwnershipTransfer: released };
		const presented = presentTaskCardWithPeerTaskReleaseKnownFromCrossProjectEntry(staleCard, entry);
		expect(presented.taskPeerInstanceOwnershipTransfer).toBe(released);
		expect(presentTaskCardWithPeerTaskReleaseKnownFromCrossProjectEntry(staleCard, entry)).toBe(presented);
		expect(
			presentTaskCardWithPeerTaskReleaseKnownFromCrossProjectEntry(card("d7ca0", 9), {
				createdAt: SOURCE_CREATED_AT,
				taskPeerInstanceOwnershipTransfer: released,
			}).taskPeerInstanceOwnershipTransfer,
		).toBeUndefined();
		expect(
			presentTaskCardWithPeerTaskReleaseKnownFromCrossProjectEntry(staleCard, { createdAt: SOURCE_CREATED_AT }),
		).toBe(staleCard);
	});
});
