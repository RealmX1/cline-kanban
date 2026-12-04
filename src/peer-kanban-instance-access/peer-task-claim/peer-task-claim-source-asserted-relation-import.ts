import type { RuntimeBoardCard } from "../../core/api-contract";
import {
	ASSERTED_INTER_WORK_UNIT_RELATION_KIND_REGISTRY,
	type AssertedInterWorkUnitRelation,
	type AssertedReferenceRelationKindSpecificAttributes,
	isAssertedInterWorkUnitReferenceRelationKind,
	listDecisionSourcesOfAssertedRelationIncludingSourceKanbanInstance,
	listRelationContributingAgentWorkUnitRefsOfAssertedRelation,
} from "../../core/inter-work-unit-asserted-relation-kind-registry-contract";
import type {
	InterWorkUnitRelationWorkUnitReference,
	KanbanBoardCardWorkUnitQualifiedReference,
} from "../../core/inter-work-unit-relation-ledger-event-contract";
import type {
	PeerTaskClaimRecord,
	PeerTaskClaimSourceRelationNeighborhoodSnapshot,
} from "../../core/peer-task-claim-local-contract";
import type { PeerInstanceClaimImportOfSourceEffectiveReferenceRelationWritePort } from "../../trpc/work-unit-relation-assertion-write-api";

// ad16b M9：来源实例上已生效的断言型关系，两端都认领到本机之后在本机重建（写入方路径 peer_instance_claim_import，
// 确认矩阵 M29）。记录型关系不复制：它们描述的是来源上发生过的事，继续从来源关系快照读。
//
// - 触发：每次认领激活（含复制卡与来源对账后转为认领）以及 runtime 启动恢复。按来源实例串行，突发的多次触发合并成
//   一次补扫。先激活的卡另一端还在来源上时跳过；后激活的那张卡收口时两端都在本机，关系就在那时导入。
// - 一条关系从任一端的来源快照都能找到（扫描时读本来源全部已激活认领的快照，含已收口的），所以后激活的卡没有快照也不漏。
//   两端快照都在时只按采集时刻较新的那份判断：那份里没有（来源上在两次冻结之间撤销了，快照只列生效中的）就不导，
//   有就按那份的版本导入，旧快照不能让来源上已撤销的关系在本机复活。
// - 端点按来源卡的「任务号 + 代次」对到本机的认领：来源上的关系端点是规范引用（卡在来源上迁过项目时 workspaceId 是最初
//   那个），认领记录里的来源卡是迁出时的 workspaceId，两者不一定相同；任务号加创建时间在一个实例内唯一。本机端点用
//   认领记录里的目标 workspaceId（就是本机卡的规范引用）；卡之后在本机换了项目，按认领 ID 与代次到其他项目里找。
// - 只对已激活、本机卡仍是这次认领落下且仍可执行的认领导入；本机卡已被再次迁出或删掉的不导。
// - 来源上并入过内容的 agent 贡献方一并带上：已认领到本机的换成本机卡，其余只记个数（见导入记录的契约）。
// - 幂等：账本 worker 在 CAS 事务里按「来源实例 + 来源关系 + 两端认领」的幂等键去重；本机已有同一自然键的生效关系时
//   不再写。导入过、之后被用户撤销的关系不会因为再次扫描而复活。
// - 失败：账本暂不可用、端点还没被账本认出、读看板或快照的 I/O 失败、读写认领记录失败都属于可重试，不打完成标记，
//   稍后与下次触发时再试；项目已不在本机登记簿、快照文件不存在或读不懂算作没有。端点或属性在本机不成立（例如跨 project
//   对应的两端落在本机同一项目里）只进提示，不再重试。

const RETRY_DELAY_AFTER_TRANSIENT_FAILURE_MS = 60_000;
const MAXIMUM_RETRIES_AFTER_TRANSIENT_FAILURE = 5;

export interface PeerTaskClaimSourceAssertedRelationImporterDependencies {
	importRelation:
		| PeerInstanceClaimImportOfSourceEffectiveReferenceRelationWritePort["importSourceEffectiveReferenceRelationAtPeerTaskClaim"]
		| undefined;
	listClaimRecords: () => Promise<PeerTaskClaimRecord[]>;
	// 读不到快照（文件不存在、内容读不懂）返回 null；I/O 失败抛错（可重试）。
	readSourceRelationNeighborhoodSnapshot: (
		claimId: string,
	) => Promise<PeerTaskClaimSourceRelationNeighborhoodSnapshot | null>;
	// 本机已登记的全部项目（卡换项目之后到这里找）；读失败抛错（可重试）。
	listLocalWorkspaceIds: () => Promise<string[]>;
	// 读失败抛错（可重试）。
	loadBoardCards: (workspaceId: string) => Promise<RuntimeBoardCard[]>;
	markClaimRecordSettled: (claimId: string, notImportedRelationDescriptions: string[]) => Promise<void>;
	warn: (message: string) => void;
	retryDelayAfterTransientFailureMs?: number;
}

interface ClaimedToThisInstance {
	record: PeerTaskClaimRecord;
	targetCard: KanbanBoardCardWorkUnitQualifiedReference;
}

function buildSourceTaskIncarnationKey(taskId: string, taskIncarnationCreatedAtEpochMs: number): string {
	return `${taskId}\u0000${taskIncarnationCreatedAtEpochMs}`;
}

function isActiveClaimedTargetCard(record: PeerTaskClaimRecord, cards: RuntimeBoardCard[]): boolean {
	const card = cards.find(
		(candidate) =>
			candidate.id === record.reservedTargetTaskId &&
			candidate.createdAt === record.targetTaskIncarnationCreatedAtEpochMs,
	);
	const transfer = card?.taskPeerInstanceOwnershipTransfer;
	return (
		transfer?.role === "claimed_from_peer_instance" &&
		transfer.claimId === record.claimId &&
		transfer.phase === "active"
	);
}

// 来源上较新的 runtime 可能多出本机不认识的专有属性：只带本机这个 kind 接受的键，其余丢掉（属性只是补充说明）。
function keepKindSpecificAttributesAcceptedByThisInstance(
	relation: AssertedInterWorkUnitRelation & {
		relationKind: keyof typeof ASSERTED_INTER_WORK_UNIT_RELATION_KIND_REGISTRY;
	},
): AssertedReferenceRelationKindSpecificAttributes {
	const allowedKeys = new Set<string>(
		ASSERTED_INTER_WORK_UNIT_RELATION_KIND_REGISTRY[relation.relationKind].allowedKindSpecificAttributeKeys,
	);
	return Object.fromEntries(
		Object.entries(relation.assertedRelationKindSpecificAttributes).filter(([key]) => allowedKeys.has(key)),
	) as AssertedReferenceRelationKindSpecificAttributes;
}

export function createPeerTaskClaimSourceAssertedRelationImporter(
	deps: PeerTaskClaimSourceAssertedRelationImporterDependencies,
) {
	const runningBySourceInstanceId = new Map<string, Promise<void>>();
	const rescanRequestedBySourceInstanceId = new Set<string>();
	const retryCountBySourceInstanceId = new Map<string, number>();
	const retryTimers = new Set<ReturnType<typeof setTimeout>>();
	let closed = false;

	// 一次扫描：本机全部来自这个来源实例、已激活的认领做映射与快照来源；没打完成标记的认领逐条收口。
	// 返回 true 表示有可重试的失败；读看板、快照或写完成标记失败直接抛错，由调用方按可重试处理。
	const scanOnce = async (
		sourcePersistentKanbanInstanceId: string,
		importRelation: NonNullable<PeerTaskClaimSourceAssertedRelationImporterDependencies["importRelation"]>,
	): Promise<boolean> => {
		const activeRecords = (await deps.listClaimRecords()).filter(
			(record) =>
				record.phase === "active" &&
				record.sourcePeerInstance.persistentKanbanInstanceId === sourcePersistentKanbanInstanceId &&
				record.targetTaskIncarnationCreatedAtEpochMs !== null,
		);
		if (activeRecords.every((record) => record.sourceAssertedRelationImportSettledAtEpochMs !== null)) return false;
		let localWorkspaceIds: string[] | null = null;
		const cardsByWorkspaceId = new Map<string, RuntimeBoardCard[]>();
		const loadCards = async (workspaceId: string) => {
			let cards = cardsByWorkspaceId.get(workspaceId);
			if (!cards) {
				cards = await deps.loadBoardCards(workspaceId);
				cardsByWorkspaceId.set(workspaceId, cards);
			}
			return cards;
		};
		// 先在认领落卡的项目里找，找不到再到本机其他已登记项目里找（从未启动的卡可以换项目，认领标记随卡保留）。
		const isClaimedTargetCardActiveOnThisInstance = async (record: PeerTaskClaimRecord) => {
			localWorkspaceIds ??= await deps.listLocalWorkspaceIds();
			const registered = new Set(localWorkspaceIds);
			for (const workspaceId of [
				record.target.workspaceId,
				...localWorkspaceIds.filter((candidate) => candidate !== record.target.workspaceId),
			]) {
				if (!registered.has(workspaceId)) continue;
				const card = (await loadCards(workspaceId)).find(
					(candidate) =>
						candidate.id === record.reservedTargetTaskId &&
						candidate.createdAt === record.targetTaskIncarnationCreatedAtEpochMs,
				);
				if (card) return isActiveClaimedTargetCard(record, [card]);
			}
			return false;
		};
		const claimedBySourceTaskIncarnationKey = new Map<string, ClaimedToThisInstance>();
		for (const record of activeRecords) {
			if (record.targetTaskIncarnationCreatedAtEpochMs === null) continue;
			if (!(await isClaimedTargetCardActiveOnThisInstance(record))) continue;
			claimedBySourceTaskIncarnationKey.set(
				buildSourceTaskIncarnationKey(record.sourceTask.taskId, record.sourceTask.taskIncarnationCreatedAtEpochMs),
				{
					record,
					targetCard: {
						workUnitType: "kanban_board_card",
						workspaceId: record.target.workspaceId,
						taskId: record.reservedTargetTaskId,
						taskIncarnationCreatedAtEpochMs: record.targetTaskIncarnationCreatedAtEpochMs,
					},
				},
			);
		}
		const claimedToThisInstanceOf = (
			sourceEndpoint: InterWorkUnitRelationWorkUnitReference | null,
		): ClaimedToThisInstance | null =>
			sourceEndpoint?.workUnitType === "kanban_board_card"
				? (claimedBySourceTaskIncarnationKey.get(
						buildSourceTaskIncarnationKey(sourceEndpoint.taskId, sourceEndpoint.taskIncarnationCreatedAtEpochMs),
					) ?? null)
				: null;
		// 全部已激活认领的来源快照（含已收口的那些：后激活的卡没有快照时，关系从另一端的快照里找）。
		const snapshotByClaimId = new Map<string, PeerTaskClaimSourceRelationNeighborhoodSnapshot>();
		for (const claimed of claimedBySourceTaskIncarnationKey.values()) {
			if (claimed.record.sourceRelationNeighborhoodSnapshotState !== "stored") continue;
			const snapshot = await deps.readSourceRelationNeighborhoodSnapshot(claimed.record.claimId);
			if (snapshot) snapshotByClaimId.set(claimed.record.claimId, snapshot);
		}
		const isImportableSourceRelation = (relation: AssertedInterWorkUnitRelation) =>
			relation.assertionEffectivenessState === "applied_and_effective" &&
			isAssertedInterWorkUnitReferenceRelationKind(relation.relationKind) &&
			claimedToThisInstanceOf(relation.relationStatementSubjectWorkUnitRef) !== null &&
			claimedToThisInstanceOf(relation.relationStatementAnchorWorkUnitRef) !== null;
		// 两端快照里采集时刻较新的那份说了算：那份里不是生效中的就不导。
		const resolveSourceRelationInLatestEndpointSnapshot = (
			relationId: string,
			subject: ClaimedToThisInstance,
			anchor: ClaimedToThisInstance,
		): AssertedInterWorkUnitRelation | null => {
			const latest = [subject.record.claimId, anchor.record.claimId]
				.map((claimId) => snapshotByClaimId.get(claimId))
				.filter((snapshot): snapshot is PeerTaskClaimSourceRelationNeighborhoodSnapshot => snapshot !== undefined)
				.sort((left, right) => right.capturedAtEpochMs - left.capturedAtEpochMs)[0];
			const relation = latest?.assertedRelations?.find((candidate) => candidate.relationId === relationId);
			return relation && isImportableSourceRelation(relation) ? relation : null;
		};
		type RelationImportResult = { transient: true } | { transient: false; notImportedDescription: string | null };
		const resultBySourceRelationId = new Map<string, RelationImportResult>();
		const importSourceRelation = async (
			relation: AssertedInterWorkUnitRelation,
			subject: ClaimedToThisInstance,
			anchor: ClaimedToThisInstance,
			sourceKanbanInstanceDisplayName: string | null,
		): Promise<RelationImportResult> => {
			if (!isAssertedInterWorkUnitReferenceRelationKind(relation.relationKind))
				return { transient: false, notImportedDescription: null };
			const sourceContributingAgentWorkUnitRefsClaimedToThisInstance: KanbanBoardCardWorkUnitQualifiedReference[] =
				[];
			let sourceContributingAgentCountNotClaimedToThisInstance =
				relation.importedFromSourceKanbanInstanceAtPeerTaskClaim
					?.sourceContributingAgentCountNotClaimedToThisInstance ?? 0;
			for (const contributingWorkUnit of listRelationContributingAgentWorkUnitRefsOfAssertedRelation(relation)) {
				const claimed = claimedToThisInstanceOf(contributingWorkUnit);
				if (claimed) sourceContributingAgentWorkUnitRefsClaimedToThisInstance.push(claimed.targetCard);
				else sourceContributingAgentCountNotClaimedToThisInstance += 1;
			}
			try {
				const outcome = await importRelation({
					subject: subject.targetCard,
					anchor: anchor.targetCard,
					relationKind: relation.relationKind,
					relationAssertionRationaleOneSentence: relation.relationAssertionRationaleOneSentence,
					relationAssertionEvidencePointers: relation.relationAssertionEvidencePointers,
					assertedRelationKindSpecificAttributes: keepKindSpecificAttributesAcceptedByThisInstance({
						...relation,
						relationKind: relation.relationKind,
					}),
					importedFromSourceKanbanInstanceAtPeerTaskClaim: {
						sourcePersistentKanbanInstanceId,
						sourceKanbanInstanceDisplayNameAtImport: sourceKanbanInstanceDisplayName,
						sourceRelationId: relation.relationId,
						sourceAssertedRelationStateVersion: relation.assertedRelationStateVersion,
						sourceRelationFirstEstablishedAt: relation.relationFirstEstablishedAt,
						sourceRelationAsserterActorKind: relation.relationAsserterActorKind,
						// 来源上的关系本身也可能是更早一次认领导入的：一并带上，呈现与撤销权仍按最初的决策判断。
						sourceDecisionSourcesOfEffectiveAssertion:
							listDecisionSourcesOfAssertedRelationIncludingSourceKanbanInstance(relation),
						peerTaskClaimIdsOfRelationEndpoints: [subject.record.claimId, anchor.record.claimId],
						sourceContributingAgentWorkUnitRefsClaimedToThisInstance,
						sourceContributingAgentCountNotClaimedToThisInstance,
					},
					sourceAsserterWorkUnitClaimedToThisInstance:
						claimedToThisInstanceOf(relation.relationAsserterWorkUnitRef)?.targetCard ?? null,
				});
				return {
					transient: false,
					notImportedDescription:
						outcome.importOutcome === "not_importable" ? `${relation.relationKind}（${outcome.reason}）` : null,
				};
			} catch (error) {
				deps.warn(
					`[peer-task-claim] 导入来源关系暂时失败，稍后重试 relation=${relation.relationId} ${error instanceof Error ? error.message : String(error)}`,
				);
				return { transient: true };
			}
		};
		let transientFailureObserved = false;
		for (const record of activeRecords) {
			if (closed) return false;
			if (record.sourceAssertedRelationImportSettledAtEpochMs !== null) continue;
			const selfKey = buildSourceTaskIncarnationKey(
				record.sourceTask.taskId,
				record.sourceTask.taskIncarnationCreatedAtEpochMs,
			);
			const touchesSelf = (workUnit: InterWorkUnitRelationWorkUnitReference) =>
				workUnit.workUnitType === "kanban_board_card" &&
				buildSourceTaskIncarnationKey(workUnit.taskId, workUnit.taskIncarnationCreatedAtEpochMs) === selfKey;
			// 本机卡已不是这次认领的（再次迁出、删掉）：没有可导的，照常收口。
			const candidateRelationIds = new Set<string>();
			if (claimedBySourceTaskIncarnationKey.has(selfKey))
				for (const snapshot of snapshotByClaimId.values())
					for (const relation of snapshot.assertedRelations ?? [])
						if (
							isImportableSourceRelation(relation) &&
							(touchesSelf(relation.relationStatementSubjectWorkUnitRef) ||
								touchesSelf(relation.relationStatementAnchorWorkUnitRef))
						)
							candidateRelationIds.add(relation.relationId);
			let transientFailureOfRecord = false;
			const notImportedRelationDescriptions: string[] = [];
			for (const relationId of candidateRelationIds) {
				let result = resultBySourceRelationId.get(relationId);
				if (!result) {
					// 候选关系两端都已映射（isImportableSourceRelation），先用任一份快照里的端点找到两端的认领。
					const anyVersion = [...snapshotByClaimId.values()]
						.flatMap((snapshot) => snapshot.assertedRelations ?? [])
						.find((candidate) => candidate.relationId === relationId);
					const subject = anyVersion && claimedToThisInstanceOf(anyVersion.relationStatementSubjectWorkUnitRef);
					const anchor = anyVersion && claimedToThisInstanceOf(anyVersion.relationStatementAnchorWorkUnitRef);
					const latestVersion =
						subject && anchor ? resolveSourceRelationInLatestEndpointSnapshot(relationId, subject, anchor) : null;
					result =
						latestVersion && subject && anchor
							? await importSourceRelation(latestVersion, subject, anchor, record.sourcePeerInstance.displayName)
							: { transient: false, notImportedDescription: null };
					resultBySourceRelationId.set(relationId, result);
				}
				if (result.transient) transientFailureOfRecord = true;
				else if (result.notImportedDescription) notImportedRelationDescriptions.push(result.notImportedDescription);
			}
			if (transientFailureOfRecord) {
				transientFailureObserved = true;
				continue;
			}
			await deps.markClaimRecordSettled(record.claimId, notImportedRelationDescriptions);
		}
		return transientFailureObserved;
	};

	const run = async (sourcePersistentKanbanInstanceId: string) => {
		const importRelation = deps.importRelation;
		if (!importRelation) return;
		do {
			rescanRequestedBySourceInstanceId.delete(sourcePersistentKanbanInstanceId);
			let transientFailureObserved: boolean;
			try {
				transientFailureObserved = await scanOnce(sourcePersistentKanbanInstanceId, importRelation);
			} catch (error) {
				// 读看板、快照、认领记录或写完成标记失败：整次扫描不收口，按可重试处理。
				deps.warn(
					`[peer-task-claim] 扫描来源关系暂时失败，稍后重试 source=${sourcePersistentKanbanInstanceId} ${error instanceof Error ? error.message : String(error)}`,
				);
				transientFailureObserved = true;
			}
			if (!transientFailureObserved) {
				retryCountBySourceInstanceId.delete(sourcePersistentKanbanInstanceId);
				continue;
			}
			const retryCount = (retryCountBySourceInstanceId.get(sourcePersistentKanbanInstanceId) ?? 0) + 1;
			retryCountBySourceInstanceId.set(sourcePersistentKanbanInstanceId, retryCount);
			if (retryCount > MAXIMUM_RETRIES_AFTER_TRANSIENT_FAILURE || closed) continue;
			const timer = setTimeout(() => {
				retryTimers.delete(timer);
				schedule(sourcePersistentKanbanInstanceId);
			}, deps.retryDelayAfterTransientFailureMs ?? RETRY_DELAY_AFTER_TRANSIENT_FAILURE_MS);
			timer.unref?.();
			retryTimers.add(timer);
		} while (rescanRequestedBySourceInstanceId.has(sourcePersistentKanbanInstanceId) && !closed);
	};

	// 按来源实例串行；正在扫时再来的触发只记一次补扫。
	const schedule = (sourcePersistentKanbanInstanceId: string): Promise<void> => {
		if (closed) return Promise.resolve();
		const running = runningBySourceInstanceId.get(sourcePersistentKanbanInstanceId);
		if (running) {
			rescanRequestedBySourceInstanceId.add(sourcePersistentKanbanInstanceId);
			return running;
		}
		const next = run(sourcePersistentKanbanInstanceId)
			.catch((error: unknown) =>
				deps.warn(
					`[peer-task-claim] 导入来源关系失败 source=${sourcePersistentKanbanInstanceId} ${error instanceof Error ? error.message : String(error)}`,
				),
			)
			.finally(() => {
				if (runningBySourceInstanceId.get(sourcePersistentKanbanInstanceId) === next)
					runningBySourceInstanceId.delete(sourcePersistentKanbanInstanceId);
			});
		runningBySourceInstanceId.set(sourcePersistentKanbanInstanceId, next);
		return next;
	};

	const close = async () => {
		closed = true;
		for (const timer of retryTimers) clearTimeout(timer);
		retryTimers.clear();
		await Promise.allSettled([...runningBySourceInstanceId.values()]);
	};

	return { schedule, close };
}
