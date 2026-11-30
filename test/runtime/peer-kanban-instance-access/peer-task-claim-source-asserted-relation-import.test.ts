import { describe, expect, it } from "vitest";
import type { RuntimeBoardCard } from "../../../src/core/api-contract";
import type { AssertedInterWorkUnitRelation } from "../../../src/core/inter-work-unit-asserted-relation-kind-registry-contract";
import type { KanbanBoardCardWorkUnitQualifiedReference } from "../../../src/core/inter-work-unit-relation-ledger-event-contract";
import type {
	PeerTaskClaimRecord,
	PeerTaskClaimSourceRelationNeighborhoodSnapshot,
} from "../../../src/core/peer-task-claim-local-contract";
import { createPeerTaskClaimSourceAssertedRelationImporter } from "../../../src/peer-kanban-instance-access/peer-task-claim/peer-task-claim-source-asserted-relation-import";
import type { PeerInstanceClaimImportOfSourceEffectiveReferenceRelationWritePort } from "../../../src/trpc/work-unit-relation-assertion-write-api";

// ad16b M9 ②：来源上已生效、两端都认领到本机的断言型关系的导入编排（端口与存储都是假的，只测编排）。

const SOURCE_INSTANCE_ID = "aaaaaaaaaaaa";
const OTHER_SOURCE_INSTANCE_ID = "cccccccccccc";

function sourceCard(
	taskId: string,
	incarnation: number,
	workspaceId = "src-ws",
): KanbanBoardCardWorkUnitQualifiedReference {
	return { workUnitType: "kanban_board_card", workspaceId, taskId, taskIncarnationCreatedAtEpochMs: incarnation };
}

interface ClaimFixture {
	claimId: string;
	sourceTaskId: string;
	sourceIncarnation: number;
	targetTaskId: string;
	targetIncarnation: number;
	sourceInstanceId?: string;
	phase?: PeerTaskClaimRecord["phase"];
	settled?: boolean;
	snapshotState?: PeerTaskClaimRecord["sourceRelationNeighborhoodSnapshotState"];
}

function recordOf(fixture: ClaimFixture): PeerTaskClaimRecord {
	return {
		claimId: fixture.claimId,
		phase: fixture.phase ?? "active",
		sourcePeerInstance: {
			persistentKanbanInstanceId: fixture.sourceInstanceId ?? SOURCE_INSTANCE_ID,
			displayName: "ws-a",
		},
		// 来源卡在来源上迁过项目：认领记录里是迁出时的 workspaceId，关系端点是规范引用（最初的 workspaceId）。
		sourceTask: {
			workspaceId: "src-ws-current",
			taskId: fixture.sourceTaskId,
			taskIncarnationCreatedAtEpochMs: fixture.sourceIncarnation,
		},
		target: { workspaceId: "tgt-ws", workspacePath: "/tgt" },
		reservedTargetTaskId: fixture.targetTaskId,
		targetTaskIncarnationCreatedAtEpochMs: fixture.targetIncarnation,
		sourceRelationNeighborhoodSnapshotState: fixture.snapshotState ?? "stored",
		sourceAssertedRelationImportSettledAtEpochMs: fixture.settled ? 1 : null,
		notices: [],
	} as unknown as PeerTaskClaimRecord;
}

function boardCardOf(
	fixture: ClaimFixture,
	transfer?: RuntimeBoardCard["taskPeerInstanceOwnershipTransfer"],
): RuntimeBoardCard {
	return {
		id: fixture.targetTaskId,
		createdAt: fixture.targetIncarnation,
		taskPeerInstanceOwnershipTransfer: transfer ?? {
			role: "claimed_from_peer_instance",
			claimId: fixture.claimId,
			phase: "active",
		},
	} as unknown as RuntimeBoardCard;
}

function relation(
	relationId: string,
	subject: KanbanBoardCardWorkUnitQualifiedReference,
	anchor: KanbanBoardCardWorkUnitQualifiedReference,
	overrides: Partial<AssertedInterWorkUnitRelation> = {},
): AssertedInterWorkUnitRelation {
	return {
		relationId,
		relationKind: "reference_fixes_defects_in_produced_outputs_of",
		relationStatementSubjectWorkUnitRef: subject,
		relationStatementAnchorWorkUnitRef: anchor,
		assertionEffectivenessState: "applied_and_effective",
		assertedRelationStateVersion: 3,
		relationFirstEstablishedAt: 100,
		relationAsserterActorKind: "kanban_board_card_work_unit",
		relationAsserterWorkUnitRef: subject,
		relationAssertionRationaleOneSentence: "修复对方的交付物",
		relationAssertionEvidencePointers: ["commit:abc"],
		// 来源较新版本多出的属性：本机这个 kind 不接受，导入时丢掉。
		assertedRelationKindSpecificAttributes: { futureAttribute: "x" },
		decisionSourcesOfEffectiveAssertion: ["strategy_requires_no_user_review"],
		...overrides,
	} as AssertedInterWorkUnitRelation;
}

type ImportInput = Parameters<
	PeerInstanceClaimImportOfSourceEffectiveReferenceRelationWritePort["importSourceEffectiveReferenceRelationAtPeerTaskClaim"]
>[0];
type ImportOutcome = Awaited<
	ReturnType<
		PeerInstanceClaimImportOfSourceEffectiveReferenceRelationWritePort["importSourceEffectiveReferenceRelationAtPeerTaskClaim"]
	>
>;

function harness(input: {
	claims: ClaimFixture[];
	// 没列出的认领没有快照（读到 null）。
	snapshots: Record<string, AssertedInterWorkUnitRelation[]>;
	snapshotCapturedAtEpochMs?: Record<string, number>;
	boardCards?: RuntimeBoardCard[];
	// 按项目给看板（缺省所有卡都在 tgt-ws）；本机已登记的项目就是这里的键。
	boardCardsByWorkspaceId?: Record<string, RuntimeBoardCard[]>;
	failLoadBoardCardsTimes?: number;
	failMarkSettledTimes?: number;
	importOutcome?: (call: ImportInput, callIndex: number) => ImportOutcome | Error;
	beforeEachImport?: () => Promise<void>;
}) {
	let remainingLoadBoardCardsFailures = input.failLoadBoardCardsTimes ?? 0;
	let remainingMarkSettledFailures = input.failMarkSettledTimes ?? 0;
	const boardCardsByWorkspaceId = input.boardCardsByWorkspaceId ?? {
		"tgt-ws": input.boardCards ?? input.claims.map((fixture) => boardCardOf(fixture)),
	};
	const records = new Map(input.claims.map((fixture) => [fixture.claimId, recordOf(fixture)]));
	const calls: ImportInput[] = [];
	const settled: Array<{ claimId: string; notImported: string[] }> = [];
	const importer = createPeerTaskClaimSourceAssertedRelationImporter({
		importRelation: async (call) => {
			calls.push(call);
			await input.beforeEachImport?.();
			const outcome = input.importOutcome?.(call, calls.length - 1) ?? {
				importOutcome: "imported",
				relationId: "r",
			};
			if (outcome instanceof Error) throw outcome;
			return outcome;
		},
		listClaimRecords: async () => [...records.values()],
		readSourceRelationNeighborhoodSnapshot: async (claimId) =>
			input.snapshots[claimId]
				? ({
						assertedRelations: input.snapshots[claimId],
						capturedAtEpochMs: input.snapshotCapturedAtEpochMs?.[claimId] ?? 1_000,
					} as unknown as PeerTaskClaimSourceRelationNeighborhoodSnapshot)
				: null,
		listLocalWorkspaceIds: async () => Object.keys(boardCardsByWorkspaceId),
		loadBoardCards: async (workspaceId) => {
			if (remainingLoadBoardCardsFailures > 0) {
				remainingLoadBoardCardsFailures -= 1;
				throw new Error("看板文件暂时读不了");
			}
			return boardCardsByWorkspaceId[workspaceId] ?? [];
		},
		markClaimRecordSettled: async (claimId, notImported) => {
			if (remainingMarkSettledFailures > 0) {
				remainingMarkSettledFailures -= 1;
				throw new Error("认领记录暂时写不了");
			}
			settled.push({ claimId, notImported });
			const record = records.get(claimId);
			if (record) records.set(claimId, { ...record, sourceAssertedRelationImportSettledAtEpochMs: 2 });
		},
		warn: () => undefined,
		retryDelayAfterTransientFailureMs: 5,
	});
	return { importer, calls, settled, records };
}

const X: ClaimFixture = {
	claimId: "claim-x",
	sourceTaskId: "srcx1",
	sourceIncarnation: 10,
	targetTaskId: "tgtx1",
	targetIncarnation: 110,
};
const Y: ClaimFixture = {
	claimId: "claim-y",
	sourceTaskId: "srcy1",
	sourceIncarnation: 20,
	targetTaskId: "tgty1",
	targetIncarnation: 120,
};
const SOURCE_X = sourceCard("srcx1", 10);
const SOURCE_Y = sourceCard("srcy1", 20);
const SOURCE_Z = sourceCard("srcz1", 30);

describe("来源上的断言随认领导入", () => {
	it("两端都认领到本机才导入：端点按任务号加代次对到本机卡，断言方也对过来，只带本机接受的属性", async () => {
		const { importer, calls, settled } = harness({
			claims: [X, Y],
			snapshots: {
				"claim-x": [relation("r-xy", SOURCE_X, SOURCE_Y), relation("r-xz", SOURCE_X, SOURCE_Z)],
			},
		});
		await importer.schedule(SOURCE_INSTANCE_ID);
		expect(calls).toHaveLength(1);
		expect(calls[0]).toEqual({
			subject: {
				workUnitType: "kanban_board_card",
				workspaceId: "tgt-ws",
				taskId: "tgtx1",
				taskIncarnationCreatedAtEpochMs: 110,
			},
			anchor: {
				workUnitType: "kanban_board_card",
				workspaceId: "tgt-ws",
				taskId: "tgty1",
				taskIncarnationCreatedAtEpochMs: 120,
			},
			relationKind: "reference_fixes_defects_in_produced_outputs_of",
			relationAssertionRationaleOneSentence: "修复对方的交付物",
			relationAssertionEvidencePointers: ["commit:abc"],
			assertedRelationKindSpecificAttributes: {},
			importedFromSourceKanbanInstanceAtPeerTaskClaim: {
				sourcePersistentKanbanInstanceId: SOURCE_INSTANCE_ID,
				sourceKanbanInstanceDisplayNameAtImport: "ws-a",
				sourceRelationId: "r-xy",
				sourceAssertedRelationStateVersion: 3,
				sourceRelationFirstEstablishedAt: 100,
				sourceRelationAsserterActorKind: "kanban_board_card_work_unit",
				sourceDecisionSourcesOfEffectiveAssertion: ["strategy_requires_no_user_review"],
				peerTaskClaimIdsOfRelationEndpoints: ["claim-x", "claim-y"],
				// 来源上的贡献方只有断言方 X，它也认领到了本机。
				sourceContributingAgentWorkUnitRefsClaimedToThisInstance: [
					{
						workUnitType: "kanban_board_card",
						workspaceId: "tgt-ws",
						taskId: "tgtx1",
						taskIncarnationCreatedAtEpochMs: 110,
					},
				],
				sourceContributingAgentCountNotClaimedToThisInstance: 0,
			},
			sourceAsserterWorkUnitClaimedToThisInstance: {
				workUnitType: "kanban_board_card",
				workspaceId: "tgt-ws",
				taskId: "tgtx1",
				taskIncarnationCreatedAtEpochMs: 110,
			},
		});
		// Y 的快照没有别的关系：两条认领都处理完。
		expect(settled.map((entry) => entry.claimId).sort()).toEqual(["claim-x", "claim-y"]);
		await importer.close();
	});

	it("先激活的那张另一端还在来源上：跳过并收口；后激活的扫自己的快照时两端都在本机，就在那时导入", async () => {
		const first = harness({ claims: [X], snapshots: { "claim-x": [relation("r-xy", SOURCE_X, SOURCE_Y)] } });
		await first.importer.schedule(SOURCE_INSTANCE_ID);
		expect(first.calls).toHaveLength(0);
		expect(first.settled).toEqual([{ claimId: "claim-x", notImported: [] }]);
		const later = harness({
			claims: [{ ...X, settled: true }, Y],
			snapshots: {
				"claim-x": [relation("r-xy", SOURCE_X, SOURCE_Y)],
				"claim-y": [relation("r-xy", SOURCE_X, SOURCE_Y)],
			},
		});
		await later.importer.schedule(SOURCE_INSTANCE_ID);
		expect(later.calls.map((call) => call.importedFromSourceKanbanInstanceAtPeerTaskClaim.sourceRelationId)).toEqual([
			"r-xy",
		]);
		expect(later.settled.map((entry) => entry.claimId)).toEqual(["claim-y"]);
		await first.importer.close();
		await later.importer.close();
	});

	it("别的来源实例、未激活、本机卡已被再次迁出的认领都不参与；撤销了的关系与记录型之外的 kind 不导入", async () => {
		const { importer, calls } = harness({
			claims: [
				X,
				{ ...Y, sourceInstanceId: OTHER_SOURCE_INSTANCE_ID },
				{
					claimId: "claim-w",
					sourceTaskId: "srcw1",
					sourceIncarnation: 40,
					targetTaskId: "tgtw1",
					targetIncarnation: 140,
					phase: "materialized",
				},
				{
					claimId: "claim-v",
					sourceTaskId: "srcv1",
					sourceIncarnation: 50,
					targetTaskId: "tgtv1",
					targetIncarnation: 150,
				},
			],
			boardCards: [
				boardCardOf(X),
				boardCardOf(
					{
						claimId: "claim-v",
						sourceTaskId: "srcv1",
						sourceIncarnation: 50,
						targetTaskId: "tgtv1",
						targetIncarnation: 150,
					},
					{
						role: "releasing_to_peer_instance",
						claimId: "claim-again",
						phase: "released",
					} as unknown as RuntimeBoardCard["taskPeerInstanceOwnershipTransfer"],
				),
			],
			snapshots: {
				"claim-x": [
					relation("r-xy", SOURCE_X, SOURCE_Y),
					relation("r-xw", SOURCE_X, sourceCard("srcw1", 40)),
					relation("r-xv", SOURCE_X, sourceCard("srcv1", 50)),
					relation("r-revoked", SOURCE_X, SOURCE_X, { assertionEffectivenessState: "revoked" }),
					relation("r-unknown-kind", SOURCE_X, SOURCE_X, { relationKind: "reference_from_the_future_of" }),
				],
			},
		});
		await importer.schedule(SOURCE_INSTANCE_ID);
		expect(calls).toHaveLength(0);
		await importer.close();
	});

	it("可重试的失败不收口、稍后重试；本机就不成立的只进提示、不再重试（两端的认领都记这条提示）", async () => {
		let failTransiently = true;
		const { importer, calls, settled } = harness({
			claims: [
				X,
				Y,
				{
					claimId: "claim-u",
					sourceTaskId: "srcu1",
					sourceIncarnation: 60,
					targetTaskId: "tgtu1",
					targetIncarnation: 160,
				},
			],
			snapshots: {
				"claim-x": [relation("r-xy", SOURCE_X, SOURCE_Y)],
				"claim-u": [
					relation("r-ux", sourceCard("srcu1", 60), SOURCE_X, {
						relationKind: "reference_is_cross_repository_counterpart_with",
					}),
				],
			},
			importOutcome: (call) => {
				if (call.importedFromSourceKanbanInstanceAtPeerTaskClaim.sourceRelationId === "r-ux")
					return { importOutcome: "not_importable", reason: "两端在本机同一项目" };
				if (failTransiently) {
					failTransiently = false;
					return new Error("账本暂不可用");
				}
				return { importOutcome: "imported", relationId: "r" };
			},
		});
		await importer.schedule(SOURCE_INSTANCE_ID);
		// r-xy 暂时失败：它的两端 X、Y 都不收口；只牵涉 r-ux 的 U 收口并记提示。
		expect(settled.map((entry) => entry.claimId)).toEqual(["claim-u"]);
		expect(settled.find((entry) => entry.claimId === "claim-u")?.notImported).toEqual([
			"reference_is_cross_repository_counterpart_with（两端在本机同一项目）",
		]);
		for (let attempt = 0; attempt < 200 && settled.length < 3; attempt += 1)
			await new Promise((resolveWait) => setTimeout(resolveWait, 5));
		expect(settled.map((entry) => entry.claimId).sort()).toEqual(["claim-u", "claim-x", "claim-y"]);
		expect(settled.find((entry) => entry.claimId === "claim-x")?.notImported).toEqual([
			"reference_is_cross_repository_counterpart_with（两端在本机同一项目）",
		]);
		expect(settled.find((entry) => entry.claimId === "claim-y")?.notImported).toEqual([]);
		expect(
			calls.filter((call) => call.importedFromSourceKanbanInstanceAtPeerTaskClaim.sourceRelationId === "r-xy"),
		).toHaveLength(2);
		await importer.close();
	});

	it("两端快照里较新的那份说了算：来源上在两次冻结之间撤销的关系不导入，之后才建立的按较新的版本导入", async () => {
		const { importer, calls, settled } = harness({
			claims: [X, Y],
			snapshots: {
				// X 先冻结：那时 r-revoked 还生效、r-later 还没建立。
				"claim-x": [relation("r-revoked", SOURCE_X, SOURCE_Y)],
				// Y 后冻结：r-revoked 已在来源上撤销（快照只列生效中的），r-later 已建立并改过一次。
				"claim-y": [relation("r-later", SOURCE_X, SOURCE_Y, { assertedRelationStateVersion: 5 })],
			},
			snapshotCapturedAtEpochMs: { "claim-x": 100, "claim-y": 200 },
		});
		await importer.schedule(SOURCE_INSTANCE_ID);
		expect(
			calls.map((call) => [
				call.importedFromSourceKanbanInstanceAtPeerTaskClaim.sourceRelationId,
				call.importedFromSourceKanbanInstanceAtPeerTaskClaim.sourceAssertedRelationStateVersion,
			]),
		).toEqual([["r-later", 5]]);
		expect(settled.map((entry) => entry.claimId).sort()).toEqual(["claim-x", "claim-y"]);
		await importer.close();
	});

	it("后激活的卡没有来源快照：关系从先激活那张卡的快照里找到并导入", async () => {
		const { importer, calls, settled } = harness({
			claims: [
				{ ...X, settled: true },
				{ ...Y, snapshotState: "unreadable" },
			],
			snapshots: { "claim-x": [relation("r-xy", SOURCE_X, SOURCE_Y)] },
		});
		await importer.schedule(SOURCE_INSTANCE_ID);
		expect(calls.map((call) => call.importedFromSourceKanbanInstanceAtPeerTaskClaim.sourceRelationId)).toEqual([
			"r-xy",
		]);
		expect(settled.map((entry) => entry.claimId)).toEqual(["claim-y"]);
		await importer.close();
	});

	it("认领卡之后在本机换了项目：到其他已登记项目里找到它，端点仍用规范引用（认领时的项目）", async () => {
		const { importer, calls } = harness({
			claims: [X, Y],
			snapshots: { "claim-y": [relation("r-xy", SOURCE_X, SOURCE_Y)] },
			boardCardsByWorkspaceId: { "tgt-ws": [boardCardOf(Y)], "moved-ws": [boardCardOf(X)] },
		});
		await importer.schedule(SOURCE_INSTANCE_ID);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.subject).toEqual({
			workUnitType: "kanban_board_card",
			workspaceId: "tgt-ws",
			taskId: "tgtx1",
			taskIncarnationCreatedAtEpochMs: 110,
		});
		await importer.close();
	});

	it("读看板或写完成标记暂时失败：整次扫描不收口，稍后重试成功", async () => {
		for (const fault of [{ failLoadBoardCardsTimes: 1 }, { failMarkSettledTimes: 1 }]) {
			const { importer, calls, settled } = harness({
				claims: [X, Y],
				snapshots: { "claim-x": [relation("r-xy", SOURCE_X, SOURCE_Y)] },
				...fault,
			});
			await importer.schedule(SOURCE_INSTANCE_ID);
			for (let attempt = 0; attempt < 200 && settled.length < 2; attempt += 1)
				await new Promise((resolveWait) => setTimeout(resolveWait, 5));
			expect(settled.map((entry) => entry.claimId).sort()).toEqual(["claim-x", "claim-y"]);
			expect(
				new Set(calls.map((call) => call.importedFromSourceKanbanInstanceAtPeerTaskClaim.sourceRelationId)),
			).toEqual(new Set(["r-xy"]));
			await importer.close();
		}
	});

	it("来源上的贡献方：认领到本机的换成本机卡，其余只记个数（含来源那一跳导入时就没映射上的）", async () => {
		const { importer, calls } = harness({
			claims: [X, Y],
			snapshots: {
				"claim-x": [
					relation("r-xy", SOURCE_X, SOURCE_Y, {
						relationContributingAgentWorkUnitRefs: [SOURCE_X, SOURCE_Z, SOURCE_Y],
						importedFromSourceKanbanInstanceAtPeerTaskClaim: {
							sourcePersistentKanbanInstanceId: OTHER_SOURCE_INSTANCE_ID,
							sourceKanbanInstanceDisplayNameAtImport: "更早的设备",
							sourceRelationId: "r-origin",
							sourceAssertedRelationStateVersion: 1,
							sourceRelationFirstEstablishedAt: 1,
							sourceRelationAsserterActorKind: "kanban_board_card_work_unit",
							sourceDecisionSourcesOfEffectiveAssertion: ["strategy_requires_no_user_review"],
							peerTaskClaimIdsOfRelationEndpoints: [],
							sourceContributingAgentWorkUnitRefsClaimedToThisInstance: [],
							sourceContributingAgentCountNotClaimedToThisInstance: 2,
						},
					}),
				],
			},
		});
		await importer.schedule(SOURCE_INSTANCE_ID);
		expect(calls[0]?.importedFromSourceKanbanInstanceAtPeerTaskClaim).toMatchObject({
			sourceContributingAgentWorkUnitRefsClaimedToThisInstance: [
				{ workspaceId: "tgt-ws", taskId: "tgtx1" },
				{ workspaceId: "tgt-ws", taskId: "tgty1" },
			],
			sourceContributingAgentCountNotClaimedToThisInstance: 3,
		});
		await importer.close();
	});

	it("扫描进行中再来的触发合并成一次补扫", async () => {
		let releaseFirstImport: () => void = () => undefined;
		const firstImportGate = new Promise<void>((resolveRelease) => {
			releaseFirstImport = resolveRelease;
		});
		let listedTimes = 0;
		const { importer, calls } = harness({
			claims: [X, Y],
			snapshots: { "claim-x": [relation("r-xy", SOURCE_X, SOURCE_Y)] },
			beforeEachImport: () => firstImportGate,
		});
		const first = importer.schedule(SOURCE_INSTANCE_ID);
		await new Promise((resolveWait) => setTimeout(resolveWait, 5));
		// 第一次扫描卡在导入上：这时来的两次触发只记一次补扫，返回同一个进行中的扫描。
		expect(importer.schedule(SOURCE_INSTANCE_ID)).toBe(first);
		expect(importer.schedule(SOURCE_INSTANCE_ID)).toBe(first);
		releaseFirstImport();
		await first;
		listedTimes = calls.length;
		// 第一次扫描已收口两条认领，补扫不再导入。
		expect(listedTimes).toBe(1);
		await importer.close();
	});

	it("没有注入写入端口时什么都不做", async () => {
		const importer = createPeerTaskClaimSourceAssertedRelationImporter({
			importRelation: undefined,
			listClaimRecords: async () => {
				throw new Error("不该读");
			},
			readSourceRelationNeighborhoodSnapshot: async () => null,
			listLocalWorkspaceIds: async () => [],
			loadBoardCards: async () => [],
			markClaimRecordSettled: async () => undefined,
			warn: () => undefined,
		});
		await importer.schedule(SOURCE_INSTANCE_ID);
		await importer.close();
	});
});
