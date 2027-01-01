import { resolveAggregatedTaskConversationActivityObservation } from "@runtime-agent-conversation-activity-observation";
import {
	type CrossProjectTaskSwitcherEntryInProject,
	formatTaskIncarnationKeyInUnifiedBoard as incarnationKey,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { resolveTaskClosureOutcomeForBoardColumn } from "@runtime-task-closure-contract";
import type { RuntimeProjectSummary, RuntimeTaskPeerInstanceOwnershipTransfer } from "@/runtime/types";
import {
	buildTaskBoardSearchDocument,
	EMPTY_MATCH_CHARACTER_POSITIONS,
	orderMatchSources,
	type TaskBoardSearchDocument,
	type TaskBoardSearchResult,
	taskSearchTitle,
} from "@/search/task-board-search";
import type { BoardData } from "@/types";
import {
	type collectPeerClaimEvidenceInProjectCatalog,
	findProjectOfKanbanInstance,
	isProjectReadableForTaskDiscovery,
	isTaskCardFencedByPeerInstanceOwnershipTransfer,
} from "@/utils/peer-task-claim-card-presentation";
import {
	groupProjectsBySameRepositoryAcrossKanbanInstances,
	resolveCrossDeviceRepositoryIdentityKeyOfProject,
} from "@/utils/same-repository-projects-across-kanban-instances";

export interface SpotlightDeviceSource {
	projects: readonly RuntimeProjectSummary[];
	entriesInProjects: readonly CrossProjectTaskSwitcherEntryInProject[];
	localPersistentKanbanInstanceId: string | null;
	peerClaimEvidence: ReturnType<typeof collectPeerClaimEvidenceInProjectCatalog>;
}

export interface SpotlightTaskNotice {
	text: string;
	// 推断迁出不能保证读回的原卡已经只读。仅允许打开确知 released 的本机卡。
	action?: "read_only_task_detail" | "unavailable";
}

export function spotlightDocumentKey(document: TaskBoardSearchDocument): string {
	return incarnationKey(document.projectId, document.taskId, document.taskCreatedAtEpochMs);
}

interface Candidate {
	document: TaskBoardSearchDocument;
	transfer?: RuntimeTaskPeerInstanceOwnershipTransfer;
}

/** 目录后到、会话心跳、设备改名都不应把同一张卡重新分词。缓存只保留本次可见的数据。 */
function fromEntry(
	{ workspaceId, projectName, entry }: CrossProjectTaskSwitcherEntryInProject,
	previous: TaskBoardSearchDocument | undefined,
): TaskBoardSearchDocument {
	const closureOutcome =
		resolveTaskClosureOutcomeForBoardColumn(entry.columnId, entry.taskClosureSummary) ?? undefined;
	if (
		previous &&
		previous.projectName === projectName &&
		previous.columnId === entry.columnId &&
		previous.title === taskSearchTitle(entry) &&
		previous.taskAgentOverrideAgentId === entry.agentId &&
		previous.closureOutcome === closureOutcome
	)
		return previous;
	return buildTaskBoardSearchDocument({
		projectId: workspaceId,
		projectName,
		taskId: entry.taskId,
		columnId: entry.columnId,
		closureOutcome,
		title: taskSearchTitle(entry),
		prompt: "",
		taskCreatedAtEpochMs: entry.createdAt,
		taskLastModifiedAtEpochMs: null,
		taskAgentOverrideAgentId: entry.agentId,
		mostRecentlyLaunchedAgentSessionAgentId: null,
		crossProjectAgentConversationProgressAtEpochMs: null,
	});
}

export function spotlightProjectsInScope(
	projects: readonly RuntimeProjectSummary[],
	currentProjectId: string | null,
	includeOtherProjects: boolean,
) {
	if (includeOtherProjects) return projects;
	return (
		groupProjectsBySameRepositoryAcrossKanbanInstances(projects).find((group) =>
			group.members.some((member) => member.id === currentProjectId),
		)?.members ?? []
	);
}

export function buildSpotlightDeviceIndex({
	exactTaskId,
	projects,
	entriesInProjects,
	localPersistentKanbanInstanceId,
	peerClaimEvidence,
	currentProjectId,
	hydratedBoard,
	currentProjectName,
	hiddenLocalDocuments,
	fullDocuments,
	includeOtherProjects,
	includeOtherDevices,
	previous,
}: SpotlightDeviceSource & {
	exactTaskId?: string;
	currentProjectId: string | null;
	hydratedBoard: BoardData | null;
	currentProjectName: string | null;
	hiddenLocalDocuments: readonly TaskBoardSearchDocument[];
	fullDocuments: readonly TaskBoardSearchDocument[];
	includeOtherProjects: boolean;
	includeOtherDevices: boolean;
	previous: ReadonlyMap<string, TaskBoardSearchDocument>;
}) {
	const readable = projects.filter(isProjectReadableForTaskDiscovery);
	const byId = new Map(readable.map((project) => [project.id, project]));
	const currentProject = projects.find((p) => p.id === currentProjectId);
	const repository = currentProject && resolveCrossDeviceRepositoryIdentityKeyOfProject(currentProject);
	const scope = new Set([currentProjectId]);
	for (const project of spotlightProjectsInScope(readable, currentProjectId, includeOtherProjects)) {
		if (includeOtherDevices || (includeOtherProjects && !project.owningPeerKanbanInstance)) scope.add(project.id);
	}

	const { sourceKeys, successors } = peerClaimEvidence;
	const candidates = new Map<string, Candidate>();
	const summaries = new Map<string, TaskBoardSearchDocument>();
	const notices = new Map<TaskBoardSearchDocument, SpotlightTaskNotice>();
	const aliases = new Map<TaskBoardSearchDocument, TaskBoardSearchDocument>();
	const documents = [...fullDocuments];
	const progress = new Map<TaskBoardSearchDocument, number>();
	const unavailable = new Set<string>();
	for (const project of projects)
		if (
			project.owningPeerKanbanInstance &&
			!byId.has(project.id) &&
			(includeOtherProjects ||
				project.id === currentProjectId ||
				(repository && resolveCrossDeviceRepositoryIdentityKeyOfProject(project) === repository))
		)
			unavailable.add(project.owningPeerKanbanInstance.displayName);
	for (const document of fullDocuments) candidates.set(spotlightDocumentKey(document), { document });
	for (const item of entriesInProjects) {
		const { workspaceId, entry } = item;
		const project = byId.get(workspaceId);
		if (!project || (workspaceId === currentProjectId && hydratedBoard)) continue;
		const key = incarnationKey(workspaceId, entry.taskId, entry.createdAt);
		const transfer = entry.taskPeerInstanceOwnershipTransfer;
		const full = candidates.get(key);
		if (full) {
			full.transfer = transfer;
			continue;
		}
		// 仅为范围内的对端或明确的迁移关系补摘要。本机跨项目全文仍由原索引提供。
		const inSummaryScope =
			scope.has(workspaceId) &&
			(project.owningPeerKanbanInstance || !includeOtherProjects || entry.taskId === exactTaskId);
		if (!inSummaryScope && !transfer && !sourceKeys.has(key)) continue;
		if (!includeOtherDevices && project.owningPeerKanbanInstance && workspaceId !== currentProjectId) continue;
		const document = fromEntry(item, previous.get(key));
		const observedAt = resolveAggregatedTaskConversationActivityObservation(entry)?.observation.observedAtMs;
		if (observedAt !== undefined) progress.set(document, observedAt);
		summaries.set(key, document);
		candidates.set(key, { document, transfer });
		if (inSummaryScope && !sourceKeys.has(key)) documents.push(document);
	}

	// 迁出前读取的本机索引可能是目录时间窗外唯一的旧标题证据。绝不把旧 Prompt 带回搜索。
	for (const document of hiddenLocalDocuments) {
		const key = spotlightDocumentKey(document);
		if (scope.has(document.projectId) && byId.has(document.projectId) && !candidates.has(key)) {
			candidates.set(key, {
				document: buildTaskBoardSearchDocument({
					...document,
					prompt: "",
					crossProjectAgentConversationProgressAtEpochMs: null,
				}),
			});
		}
	}
	// 当前板的普通卡已由全文索引收齐。这里只补来源记录及迁移证据，不把原 Prompt 带入别名或提示。
	const current =
		currentProjectId &&
		(byId.get(currentProjectId) ?? { id: currentProjectId, name: currentProjectName ?? currentProjectId });
	if (current && hydratedBoard) {
		for (const column of hydratedBoard.columns) {
			for (const card of column.cards) {
				const key = incarnationKey(current.id, card.id, card.createdAt);
				const transfer = card.taskPeerInstanceOwnershipTransfer;
				if (
					sourceKeys.has(key) ||
					(transfer?.role === "releasing_to_peer_instance" && transfer.phase === "released")
				) {
					candidates.set(key, {
						transfer,
						document: buildTaskBoardSearchDocument({
							projectId: current.id,
							projectName: current.name,
							taskId: card.id,
							title: taskSearchTitle(card),
							prompt: "",
							columnId: column.id,
							closureOutcome:
								resolveTaskClosureOutcomeForBoardColumn(column.id, card.taskClosureSummary) ?? undefined,
							taskCreatedAtEpochMs: card.createdAt,
							taskLastModifiedAtEpochMs: card.updatedAt,
							taskAgentOverrideAgentId: card.agentId ?? null,
							mostRecentlyLaunchedAgentSessionAgentId: card.mostRecentlyLaunchedAgentSessionAgentId ?? null,
							crossProjectAgentConversationProgressAtEpochMs: null,
						}),
					});
				} else {
					const full = candidates.get(key);
					if (full) full.transfer = transfer;
				}
			}
		}
	}

	// 只沿明确的认领关系找末端。多次迁出时中间卡的 active 会被 released 覆盖，需核对其目标三元组。
	function resolveSuccessor(sourceKey: string): Candidate | undefined {
		const visited = new Set<string>();
		let key = sourceKey;
		while (!visited.has(key)) {
			visited.add(key);
			const active = successors.get(key);
			const release = candidates.get(key)?.transfer;
			if (
				release?.role === "releasing_to_peer_instance" &&
				release.phase === "released" &&
				release.claimedTaskTerminalState?.terminalKind === "permanently_deleted"
			)
				return;
			let next: string;
			if (active) {
				next = incarnationKey(
					active.successorWorkspaceIdInUnifiedBoard,
					active.successorTaskId,
					active.successorTaskIncarnationCreatedAtEpochMs,
				);
			} else {
				if (release?.role !== "releasing_to_peer_instance" || release.phase !== "released") return;
				const ref = release.claimedTaskOnPeerInstance;
				if (!ref) return;
				const project = findProjectOfKanbanInstance(
					projects,
					release.claimingPeerInstance.persistentKanbanInstanceId,
					ref.workspaceId,
					localPersistentKanbanInstanceId,
				);
				if (!project) return;
				next = incarnationKey(project.id, ref.taskId, ref.taskIncarnationCreatedAtEpochMs);
			}
			// 中间卡的旧快照可能仍是 active。下一跳的接续证据比它更新。
			if (sourceKeys.has(next)) {
				key = next;
				continue;
			}
			const target = candidates.get(next);
			const claim = target?.transfer;
			if (claim?.role !== "claimed_from_peer_instance" || claim.phase !== "active") return;
			// 本机实例 ID 初次加载期间，可由 released 的目标三元组与两端同一 claimId 确认。
			return claim.claimId === (active?.successorClaim.claimId ?? release?.claimId) ? target : undefined;
		}
	}

	const included = new Set(documents);
	function include(document: TaskBoardSearchDocument) {
		if (included.has(document)) return;
		included.add(document);
		documents.push(document);
	}
	function addAlias(target: TaskBoardSearchDocument, taskId: string, title: string) {
		// 用旧 ID / 旧标题匹配，沿用目标项目和代次的排序字段。
		aliases.set(buildTaskBoardSearchDocument({ ...target, taskId, title, prompt: "" }), target);
	}
	const deleted = new Set<TaskBoardSearchDocument>();
	for (const { transfer } of candidates.values()) {
		if (
			transfer?.role !== "releasing_to_peer_instance" ||
			transfer.phase !== "released" ||
			transfer.claimedTaskTerminalState?.terminalKind !== "permanently_deleted"
		)
			continue;
		const ref = transfer.claimedTaskTerminalState.claimedTaskOnPeerInstance;
		const project = findProjectOfKanbanInstance(
			projects,
			transfer.claimingPeerInstance.persistentKanbanInstanceId,
			ref.workspaceId,
			localPersistentKanbanInstanceId,
		);
		const target =
			project && candidates.get(incarnationKey(project.id, ref.taskId, ref.taskIncarnationCreatedAtEpochMs));
		if (target) deleted.add(target.document);
	}
	for (const [key, { document, transfer }] of candidates) {
		if (transfer?.role === "claimed_from_peer_instance" && transfer.phase === "active") {
			const source = transfer.sourcePeerInstance;
			const label =
				source.persistentKanbanInstanceId === localPersistentKanbanInstanceId ? "本机" : source.displayName;
			const oldId = transfer.sourceTask.taskId;
			notices.set(document, { text: `从${label}迁入${oldId === document.taskId ? "" : ` · 原 ID ${oldId}`}` });
		} else if (isTaskCardFencedByPeerInstanceOwnershipTransfer({ taskPeerInstanceOwnershipTransfer: transfer })) {
			notices.set(document, { text: "迁移中" });
		}
		const released = transfer?.role === "releasing_to_peer_instance" && transfer.phase === "released";
		if (!sourceKeys.has(key) && !released) continue;
		const inScope = scope.has(document.projectId);
		const successor = resolveSuccessor(key);
		// 关闭其它设备时，当前已打开的对端项目和范围内的本机项目仍能彼此接续。
		if (
			successor &&
			!deleted.has(successor.document) &&
			(includeOtherDevices || scope.has(successor.document.projectId))
		) {
			if (inScope) include(successor.document);
			if (document.taskId !== successor.document.taskId || document.title !== successor.document.title) {
				addAlias(successor.document, document.taskId, document.title);
			}
			continue;
		}
		if (!inScope) continue;
		const opensLocalRecord = released && !byId.get(document.projectId)?.owningPeerKanbanInstance;
		const destination =
			released && transfer.claimedTaskOnPeerInstance
				? findProjectOfKanbanInstance(
						projects,
						transfer.claimingPeerInstance.persistentKanbanInstanceId,
						transfer.claimedTaskOnPeerInstance.workspaceId,
						localPersistentKanbanInstanceId,
					)
				: byId.get(successors.get(key)?.successorWorkspaceIdInUnifiedBoard ?? "");
		if (
			destination?.owningPeerKanbanInstance &&
			!byId.has(destination.id) &&
			!(released && transfer.claimedTaskTerminalState)
		)
			unavailable.add(destination.owningPeerKanbanInstance.displayName);
		const target = destination
			? (destination.owningPeerKanbanInstance?.displayName ?? "本机")
			: released
				? transfer.claimingPeerInstance.persistentKanbanInstanceId === localPersistentKanbanInstanceId
					? "本机"
					: transfer.claimingPeerInstance.displayName
				: undefined;
		const terminal = released ? transfer.claimedTaskTerminalState?.terminalKind : undefined;
		const status =
			terminal === "permanently_deleted"
				? "已永久删除"
				: terminal === "done"
					? "已结案"
					: !includeOtherDevices
						? "其它设备已关闭"
						: "目标状态未知";
		notices.set(document, {
			text: `已迁至 ${target ?? "其它设备"} · ${status}${opensLocalRecord ? " · 查看迁出记录" : " · 仅提示"}`,
			action: opensLocalRecord ? "read_only_task_detail" : "unavailable",
		});
		include(document);
	}
	// 来源可能已经落在目录时间窗之外。激活记录自己也足以证明原号，但不能猜原题。
	for (const [key, active] of successors) {
		if (candidates.has(key)) continue;
		const target = resolveSuccessor(key)?.document;
		if (!target || deleted.has(target)) continue;
		const source = active.successorClaim;
		const project = findProjectOfKanbanInstance(
			projects,
			source.sourcePeerInstance.persistentKanbanInstanceId,
			source.sourceTask.workspaceId,
			localPersistentKanbanInstanceId,
		);
		if (includeOtherDevices && project && scope.has(project.id)) include(target);
		if (included.has(target) && source.sourceTask.taskId !== target.taskId)
			addAlias(target, source.sourceTask.taskId, "");
	}
	// 范围外的来源只能提供已入选目标的别名，不能通过匹配别名扩大范围。等所有跳转解析完再检查，避免依赖目录顺序。
	for (const [alias, target] of aliases) if (!included.has(target)) aliases.delete(alias);
	return {
		progress,
		unavailableDeviceNames: [...unavailable],
		deleted,
		documents: deleted.size ? documents.filter((document) => !deleted.has(document)) : documents,
		summaries,
		aliases,
		notices,
	};
}

/** 搜索、ID 置顶之后按目标合并，过滤及跳转一律使用目标数据。旧字段的高亮不能套在已改名、换号的新卡上。 */
export function resolveSpotlightAliasMatches(
	results: TaskBoardSearchResult[],
	aliases: ReadonlyMap<TaskBoardSearchDocument, TaskBoardSearchDocument>,
): TaskBoardSearchResult[] {
	if (!aliases.size) return results;
	const direct = new Map(results.map((result) => [result.document, result]));
	const seen = new Set<TaskBoardSearchDocument>();
	return results.flatMap((result) => {
		const original = result.document;
		const document = aliases.get(original) ?? original;
		if (seen.has(document)) return [];
		seen.add(document);
		const actual = direct.get(document);
		return [
			document === original
				? result
				: {
						...result,
						matchedAliasTaskId: original.taskId,
						document,
						matchSources: actual
							? orderMatchSources(new Set([...result.matchSources, ...actual.matchSources]))
							: result.matchSources,
						taskIdMatchCharacterPositions:
							actual?.taskIdMatchCharacterPositions ??
							(original.taskId === document.taskId ? result.taskIdMatchCharacterPositions : undefined),
						promptMatchCharacterPositions:
							actual?.promptMatchCharacterPositions ?? EMPTY_MATCH_CHARACTER_POSITIONS,
						titleMatchCharacterPositions:
							actual?.titleMatchCharacterPositions ??
							(original.title === document.title
								? result.titleMatchCharacterPositions
								: EMPTY_MATCH_CHARACTER_POSITIONS),
					},
		];
	});
}
