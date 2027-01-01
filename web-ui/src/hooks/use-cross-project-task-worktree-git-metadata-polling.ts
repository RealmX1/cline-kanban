import {
	buildCrossProjectTaskSwitcherEntryKey,
	type CrossProjectTaskSwitcherEntryInProject,
} from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { useEffect, useMemo, useRef } from "react";

import { useDocumentVisibility } from "@/hooks/use-document-visibility";
import { fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries } from "@/runtime/cross-project-task-worktree-git-metadata-query";
import {
	applyCrossProjectTaskWorktreeGitMetadataPollResults,
	clearPendingTaskWorktreeGitMetadataPoll,
	getCrossProjectTaskWorktreeGitMetadataPollObservation,
	markCrossProjectTaskWorktreeGitMetadataPollFailed,
	markCrossProjectTaskWorktreeGitMetadataPollStarted,
} from "@/stores/cross-project-task-worktree-git-metadata-store";
import { useInterval } from "@/utils/react-use";

const CROSS_PROJECT_TASK_WORKTREE_GIT_METADATA_POLL_INTERVAL_MS = 5_000;
// 首轮按小批返回。已有数据的例行刷新沿用服务端上限，复用每批的基准解析和看板读取。
const INITIAL_BATCH_SIZE = 12;
const REFRESH_BATCH_SIZE = 100;
const MAX_CONCURRENT_BATCHES = 2;

type PollTask = { workspaceId: string; taskId: string };
type PollHost = { currentProjectId: string | null; keys: Set<string> };
interface PollEntry {
	task: PollTask;
	hosts: Set<PollHost>;
	device: string | null;
	inFlight: boolean;
}

function keyOf(task: PollTask) {
	return buildCrossProjectTaskSwitcherEntryKey(task.workspaceId, task.taskId);
}

// 订阅的寿命跨越多轮刷新。卡头和列表错峰轮询时，同一键也只排队或查询一次。
const subscribed = new Map<string, PollEntry>();
const queued = new Set<PollEntry>();
const active = new Map<AbortController, PollEntry[]>();

async function pollBatch(batch: PollEntry[], controller: AbortController, scopeProjectId: string | null) {
	const tasks = batch.map((entry) => entry.task);
	const stillVisible = () => batch.filter((entry) => entry.hosts.size > 0).map((entry) => entry.task);
	try {
		const response = await fetchTaskWorktreeGitMetadataForCrossProjectTaskSwitcherEntries(
			scopeProjectId,
			{ tasks },
			controller.signal,
		);
		const pending = new Map(stillVisible().map((task) => [keyOf(task), task]));
		const results = response.tasks.filter((result) => pending.delete(keyOf(result)));
		applyCrossProjectTaskWorktreeGitMetadataPollResults(results);
		markCrossProjectTaskWorktreeGitMetadataPollFailed([...pending.values()]);
	} catch {
		markCrossProjectTaskWorktreeGitMetadataPollFailed(stillVisible());
	} finally {
		for (const entry of batch) entry.inFlight = false;
		active.delete(controller);
		startQueuedBatches();
	}
}

function pollStatus({ task }: PollEntry) {
	return getCrossProjectTaskWorktreeGitMetadataPollObservation(task.workspaceId, task.taskId)?.pollStatus;
}

function startQueuedBatches() {
	while (queued.size && active.size < MAX_CONCURRENT_BATCHES) {
		// 首次加载优先。第二个名额先兼顾本机和远端，再兼顾不同远端，等优先级按排队顺序。
		const waiting = [...queued];
		const loading = waiting.filter((entry) => pollStatus(entry) === "loading");
		const candidates = loading.length ? loading : waiting;
		const busyDevice = active.values().next().value?.[0]?.device;
		const first =
			busyDevice === undefined
				? candidates[0]
				: (candidates.find((entry) => (entry.device === null) !== (busyDevice === null)) ??
					candidates.find((entry) => entry.device !== busyDevice) ??
					candidates[0]);
		if (!first) return;
		const status = pollStatus(first);
		// 已有数据但刷新失败时也回到小批，避免一张慢卡反复拖住整批。
		const limit = status === "available" ? REFRESH_BATCH_SIZE : INITIAL_BATCH_SIZE;
		const batch: PollEntry[] = [];
		for (const entry of queued) {
			if (entry.device !== first.device || pollStatus(entry) !== status) continue;
			queued.delete(entry);
			entry.inFlight = true;
			batch.push(entry);
			if (batch.length === limit) break;
		}
		const controller = new AbortController();
		active.set(controller, batch);
		void pollBatch(batch, controller, first.hosts.values().next().value?.currentProjectId ?? null);
	}
}

function updatePollHost(host: PollHost, tasks: PollTask[], refresh: boolean) {
	const keys = new Set(tasks.map(keyOf));
	for (const key of host.keys) {
		if (keys.has(key)) continue;
		const entry = subscribed.get(key);
		if (!entry || !entry.hosts.delete(host) || entry.hosts.size) continue;
		subscribed.delete(key);
		queued.delete(entry);
		clearPendingTaskWorktreeGitMetadataPoll(key);
	}
	// 取消整批已不可见的查询；仍有其他订阅者时共享在途结果。
	for (const [controller, batch] of active) {
		if (batch.some((entry) => entry.hosts.size)) continue;
		active.delete(controller);
		controller.abort();
	}
	const requested = refresh ? tasks : tasks.filter((task) => !host.keys.has(keyOf(task)));
	host.keys = keys;
	markCrossProjectTaskWorktreeGitMetadataPollStarted(requested);
	for (const task of requested) {
		const key = keyOf(task);
		const entry = subscribed.get(key) ?? {
			task,
			hosts: new Set<PollHost>(),
			device: parsePeerKanbanInstanceQualifiedWorkspaceId(task.workspaceId)?.persistentKanbanInstanceId ?? null,
			inFlight: false,
		};
		entry.hosts.add(host);
		subscribed.set(key, entry);
		if (!entry.inFlight) queued.add(entry);
	}
	startQueuedBatches();
}

export interface TaskWorktreeGitMetadataPollCandidateInProject {
	workspaceId: string;
	entry: Pick<CrossProjectTaskSwitcherEntryInProject["entry"], "taskId" | "columnId">;
}

// 要轮询的条目：不在 Backlog（还没有 worktree）的全部条目，**含当前项目**。All projects 下状态流只探焦点任务
//，当前项目其余行的 git 状态也得靠这里。
export function selectCrossProjectTaskSwitcherEntriesNeedingWorktreeGitMetadataPoll(
	entriesInProjects: readonly TaskWorktreeGitMetadataPollCandidateInProject[],
): PollTask[] {
	const seenEntryKeys = new Set<string>();
	const tasks: PollTask[] = [];
	for (const { workspaceId, entry } of entriesInProjects) {
		if (entry.columnId === "backlog") {
			continue;
		}
		const entryKey = buildCrossProjectTaskSwitcherEntryKey(workspaceId, entry.taskId);
		if (seenEntryKeys.has(entryKey)) {
			continue;
		}
		seenEntryKeys.add(entryKey);
		tasks.push({ workspaceId, taskId: entry.taskId });
	}
	return tasks;
}

// 只在面板挂载（调用方即面板）且页面可见时轮询；条目集合变化时立刻补一轮，不等下一个 tick。
export function useCrossProjectTaskWorktreeGitMetadataPolling({
	entriesInProjects,
	currentProjectId,
}: {
	entriesInProjects: readonly TaskWorktreeGitMetadataPollCandidateInProject[];
	currentProjectId: string | null;
}): void {
	const isDocumentVisible = useDocumentVisibility();
	const tasksNeedingPoll = useMemo(
		() => selectCrossProjectTaskSwitcherEntriesNeedingWorktreeGitMetadataPoll(entriesInProjects),
		[entriesInProjects],
	);
	// 广播每 150ms 就换一份 entries 数组，但要请求的键集合很少变；按签名触发「立刻补一轮」，避免每批都发请求。
	const tasksNeedingPollSignature = tasksNeedingPoll
		.map(({ workspaceId, taskId }) => buildCrossProjectTaskSwitcherEntryKey(workspaceId, taskId))
		.join("\n");
	const host = useRef<PollHost>({ currentProjectId, keys: new Set() }).current;
	const latestTasks = useRef(tasksNeedingPoll);
	latestTasks.current = tasksNeedingPoll;
	useEffect(() => () => updatePollHost(host, [], false), [host]);
	useEffect(() => {
		const changedProject = currentProjectId !== host.currentProjectId;
		host.currentProjectId = currentProjectId;
		updatePollHost(host, isDocumentVisible ? latestTasks.current : [], changedProject);
	}, [host, isDocumentVisible, tasksNeedingPollSignature, currentProjectId]);

	useInterval(
		() => updatePollHost(host, latestTasks.current, true),
		isDocumentVisible ? CROSS_PROJECT_TASK_WORKTREE_GIT_METADATA_POLL_INTERVAL_MS : null,
	);
}
