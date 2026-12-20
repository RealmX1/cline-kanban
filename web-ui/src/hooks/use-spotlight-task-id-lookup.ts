import type { CrossProjectTaskSwitcherEntryInProject } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries } from "@runtime-cross-project-task-switcher-entry-projection";

import { TRPCClientError } from "@trpc/client";
import { useEffect, useMemo, useRef, useState } from "react";
import { readTaskCardWithBoardColumnInWorkspace } from "@/runtime/task-card-action-query";
import type { RuntimeProjectSummary, RuntimeTaskPeerInstanceOwnershipTransfer } from "@/runtime/types";
import { type SpotlightDeviceSource, spotlightProjectsInScope } from "@/search/spotlight-device-tasks";
import type { BoardData } from "@/types";
import {
	collectPeerClaimEvidenceInProjectCatalog,
	findProjectOfKanbanInstance,
	isProjectReadableForTaskDiscovery,
	parseRemoteProjectId,
} from "@/utils/peer-task-claim-card-presentation";

interface LookupInput extends SpotlightDeviceSource {
	query: string;
	currentProjectId: string | null;
	board: BoardData;
	isCurrentProjectBoardHydrated: boolean;
	includeOtherProjects: boolean;
	selectedProjectIds: ReadonlySet<string>;
}

interface Request {
	workspaceId: string;
	taskId: string;
	createdAt?: number;
}

interface LookupResult {
	key: string;
	entries: CrossProjectTaskSwitcherEntryInProject[];
	completed: Map<string, string>;
	failed: Set<string>;
}

function taskKey(workspaceId: string, taskId: string) {
	return JSON.stringify([workspaceId, taskId]);
}

function device(project: RuntimeProjectSummary) {
	return project.owningPeerKanbanInstance?.persistentKanbanInstanceId;
}

function successor(input: LookupInput, transfer?: RuntimeTaskPeerInstanceOwnershipTransfer): Request | undefined {
	if (
		transfer?.role !== "releasing_to_peer_instance" ||
		transfer.phase !== "released" ||
		transfer.claimedTaskTerminalState?.terminalKind === "permanently_deleted"
	)
		return;
	const ref = transfer.claimedTaskOnPeerInstance;
	if (!ref) return;
	const project = findProjectOfKanbanInstance(
		input.projects,
		transfer.claimingPeerInstance.persistentKanbanInstanceId,
		ref.workspaceId,
		input.localPersistentKanbanInstanceId,
	);
	if (project) return { workspaceId: project.id, taskId: ref.taskId, createdAt: ref.taskIncarnationCreatedAtEpochMs };
}

async function readEntry(request: Request, signal: AbortSignal) {
	const { workspaceId, taskId, createdAt } = request;
	const response = await readTaskCardWithBoardColumnInWorkspace(workspaceId, taskId, createdAt, signal);
	if (
		response.taskCardLookupOutcome === "task_card_not_found_on_workspace_board" &&
		response.lookedUpTaskId === taskId
	)
		return;
	if (response.taskCardLookupOutcome !== "task_card_found_on_workspace_board")
		throw new Error("Unexpected lookup response");
	const { taskCard, boardColumnIdContainingTaskCard: id, workspaceId: owner } = response.taskCardSnapshot;
	if (
		(owner !== undefined && owner !== workspaceId && owner !== parseRemoteProjectId(workspaceId)?.workspaceId) ||
		taskCard.id !== taskId ||
		(createdAt !== undefined && taskCard.createdAt !== createdAt)
	)
		throw new Error("Unexpected task identity");
	// 只保留与看板相同的投影，不把远端正文放进搜索文档或语义索引。
	const snapshot = response.taskCardSnapshot;
	const session =
		snapshot.taskSessionSummaryLiveInRuntimeProcessMemory ??
		snapshot.taskSessionSummaryPersistedInWorkspaceSessionsFile;
	const [entry] = collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries({
		board: { columns: [{ id, title: id, cards: [taskCard] }] },
		sessionSummariesByTaskId: session ? { [session.taskId]: session } : {},
		directoryEntriesOfSameProject: [],
		nowMs: Date.now(),
	});
	if (entry && snapshot.taskConversationSessionActivityObservations)
		entry.taskConversationSessionActivityObservations = snapshot.taskConversationSessionActivityObservations;
	return entry;
}

function lookupErrorCode(error: unknown) {
	if (!(error instanceof TRPCClientError)) return;
	const code = (error.data as { code?: string } | undefined)?.code;
	const status = (error.meta?.response as Response | undefined)?.status;
	return code ?? (status === 401 ? "UNAUTHORIZED" : undefined);
}

export function useSpotlightTaskIdLookup(input: LookupInput) {
	const {
		query,
		projects,
		entriesInProjects,
		board,
		currentProjectId,
		isCurrentProjectBoardHydrated,
		includeOtherProjects,
		selectedProjectIds,
		localPersistentKanbanInstanceId,
	} = input;
	const [result, setResult] = useState<LookupResult>();
	// 401 后隐藏整台设备，直到目录确认失效或有更新的成功读取。403 只表示本次操作被拒绝。
	const [denied, setDenied] = useState(() => new Map<string, number>());
	const readable = useMemo(() => projects.filter(isProjectReadableForTaskDiscovery), [projects]);
	useEffect(() => {
		if (denied.size) {
			const remaining = new Map(
				[...denied].filter(([id, lastRead]) => {
					const project = readable.find((p) => device(p) === id);
					return project && (project.owningPeerKanbanInstance?.lastSuccessfulReadAtEpochMs ?? 0) <= lastRead;
				}),
			);
			if (remaining.size !== denied.size) setDenied(remaining);
		}
	}, [readable, denied]);
	const scope = useMemo(
		() => spotlightProjectsInScope(readable, currentProjectId, includeOtherProjects),
		[readable, currentProjectId, includeOtherProjects],
	);
	const enabled = query !== "" && projects.some(device);
	// 同一查询内，目录心跳或某一整板就绪只更新缺口，保留其他项目的在途请求和已读结果。
	const key = enabled
		? JSON.stringify([
				query,
				currentProjectId,
				includeOtherProjects,
				localPersistentKanbanInstanceId,
				[...selectedProjectIds].sort(),
				scope.map((p) => p.id).sort(),
				readable.map((p) => [p.id, p.owningPeerKanbanInstance?.grantedPermissionLevel]).sort(),
			])
		: "";
	const active = result?.key === key ? result : undefined;
	const inFlight = useRef(new Map<string, AbortController>());
	useEffect(() => {
		setResult(undefined);
		if (!key) return;
		const timer = window.setTimeout(
			() => setResult({ key, entries: [], completed: new Map(), failed: new Set() }),
			220,
		);
		return () => {
			window.clearTimeout(timer);
			for (const controller of inFlight.current.values()) controller.abort();
			inFlight.current.clear();
		};
	}, [key]);

	const loadedEntries = useMemo(() => {
		const loaded = new Map<
			string,
			{ createdAt: number; taskPeerInstanceOwnershipTransfer?: RuntimeTaskPeerInstanceOwnershipTransfer }
		>();
		if (!key) return loaded;
		for (const { workspaceId, entry } of entriesInProjects) loaded.set(taskKey(workspaceId, entry.taskId), entry);
		if (currentProjectId && isCurrentProjectBoardHydrated)
			for (const column of board.columns)
				for (const card of column.cards) loaded.set(taskKey(currentProjectId, card.id), card);
		return loaded;
	}, [key, board, entriesInProjects, currentProjectId, isCurrentProjectBoardHydrated]);
	const source = useMemo(() => {
		const available = denied.size ? projects.filter((p) => !denied.has(device(p) ?? "")) : projects;
		const loaded = active?.entries.length ? new Map(loadedEntries) : loadedEntries;
		const extra =
			active?.entries.filter(({ workspaceId, entry }) => !loaded.has(taskKey(workspaceId, entry.taskId))) ?? [];
		for (const { workspaceId, entry } of extra) loaded.set(taskKey(workspaceId, entry.taskId), entry);
		const requests = new Map<string, Request>();
		if (key) {
			const allowed = new Set(readable.filter((p) => !denied.has(device(p) ?? "")).map((p) => p.id));
			const seen = new Set<string>();
			function follow(request: Request | undefined) {
				while (request && allowed.has(request.workspaceId)) {
					const { workspaceId, taskId, createdAt } = request;
					const id = taskKey(workspaceId, taskId);
					if (seen.has(id)) return;
					seen.add(id);
					const existing = loaded.get(id);
					if (!existing) {
						if (
							(!selectedProjectIds.size || selectedProjectIds.has(workspaceId)) &&
							!(isCurrentProjectBoardHydrated && workspaceId === currentProjectId) &&
							!active?.completed.has(id)
						)
							requests.set(id, request);
						return;
					}
					if (createdAt !== undefined && existing.createdAt !== createdAt) return;
					request = successor(input, existing.taskPeerInstanceOwnershipTransfer);
				}
			}
			// 同号检索仅从范围内起步。已加载的来源可以提供换号线索，只有明确的迁出引用可以跨同仓组。
			for (const p of scope) if (!loaded.has(taskKey(p.id, query))) follow({ workspaceId: p.id, taskId: query });
			for (const p of scope) follow({ workspaceId: p.id, taskId: query });
		}
		const unavailable = projects.flatMap((p) =>
			(denied.has(device(p) ?? "") &&
				scope.includes(p) &&
				(!selectedProjectIds.size || selectedProjectIds.has(p.id))) ||
			active?.failed.has(p.id)
				? [p.owningPeerKanbanInstance?.displayName ?? "本机"]
				: [],
		);
		const merged = extra.length ? [...entriesInProjects, ...extra] : entriesInProjects;
		const peerClaimEvidence =
			merged === entriesInProjects && !denied.size
				? input.peerClaimEvidence
				: collectPeerClaimEvidenceInProjectCatalog({
						projects: available,
						currentProjectId: isCurrentProjectBoardHydrated ? currentProjectId : null,
						currentProjectBoard: board,
						localPersistentKanbanInstanceId,
						additionalEntriesInProjects: merged,
					});
		return {
			projects: available,
			entriesInProjects: merged,
			peerClaimEvidence,
			unavailable,
			requests,
			pending: requests.size > 0,
		};
	}, [
		key,
		loadedEntries,
		scope,
		readable,
		active,
		denied,
		projects,
		entriesInProjects,
		board,
		currentProjectId,
		isCurrentProjectBoardHydrated,
		localPersistentKanbanInstanceId,
		input.peerClaimEvidence,
		selectedProjectIds,
		query,
	]);

	useEffect(() => {
		if (!active) return;
		const byId = new Map(readable.map((p) => [p.id, p]));
		const running = inFlight.current;
		// 先给每台设备一次机会，再填满四个并发槽。单次超时只结束本次读取。
		const counts = new Map<string, number>();
		for (const [id, controller] of running) {
			const request = source.requests.get(id);
			if (!request) {
				controller.abort();
				running.delete(id);
				continue;
			}
			const owner = device(byId.get(request.workspaceId)!) ?? "";
			counts.set(owner, (counts.get(owner) ?? 0) + 1);
		}
		const queue: { request: Request; order: number }[] = [];
		for (const [id, request] of source.requests) {
			if (running.has(id)) continue;
			const owner = device(byId.get(request.workspaceId)!) ?? "";
			const order = counts.get(owner) ?? 0;
			counts.set(owner, order + 1);
			queue.push({ request, order });
		}
		for (const { request } of queue.sort((a, b) => a.order - b.order)) {
			if (running.size >= 4) break;
			const { workspaceId, taskId, createdAt } = request;
			const id = taskKey(workspaceId, taskId);
			const project = byId.get(workspaceId)!;
			const controller = new AbortController();
			running.set(id, controller);
			const deadline = window.setTimeout(() => {
				finish(undefined, true);
				controller.abort();
			}, 12000);
			function finish(entry?: CrossProjectTaskSwitcherEntryInProject["entry"], failed = false) {
				if (controller.signal.aborted) return;
				window.clearTimeout(deadline);
				setResult((previous) => {
					if (previous?.key !== key) return previous;
					return {
						key,
						completed: new Map(previous.completed).set(id, workspaceId),
						failed: failed ? new Set(previous.failed).add(workspaceId) : previous.failed,
						entries: entry
							? [...previous.entries, { workspaceId, projectName: project.name, entry }]
							: previous.entries,
					};
				});
				running.delete(id);
			}
			controller.signal.addEventListener("abort", () => window.clearTimeout(deadline), { once: true });
			void readEntry(request, controller.signal).then(
				(entry) => finish(entry),
				(error) => {
					if (controller.signal.aborted) return;
					const code = lookupErrorCode(error);
					const owner = device(project);
					if (owner && code === "UNAUTHORIZED") {
						setDenied((previous) =>
							new Map(previous).set(owner, project.owningPeerKanbanInstance?.lastSuccessfulReadAtEpochMs ?? 0),
						);
						// 重新配对后也只能读新卡，不能复用拒绝前的搜索快照。
						setResult((previous) =>
							previous?.key === key
								? {
										...previous,
										entries: previous.entries.filter(
											(item) => parseRemoteProjectId(item.workspaceId)?.persistentKanbanInstanceId !== owner,
										),
										completed: new Map(
											[...previous.completed].filter(
												([, workspace]) =>
													parseRemoteProjectId(workspace)?.persistentKanbanInstanceId !== owner,
											),
										),
									}
								: previous,
						);
						return;
					}
					finish(undefined, !(createdAt !== undefined && code === "CONFLICT"));
				},
			);
		}
	}, [key, active, readable, source.requests]);
	return source;
}
