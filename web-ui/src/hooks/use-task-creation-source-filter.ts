import type { CrossProjectTaskSwitcherEntryInProject } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import {
	TASK_CREATION_FILTER_BATCH_SIZE,
	TASK_CREATION_SOURCES,
	type TaskCreationSource,
} from "@runtime-task-creation-origin-contract";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ViewingSystemCreationFilter } from "@/hooks/use-viewing-system-view-preferences";
import { fetchTaskCreationSources } from "@/runtime/task-creation-origin-query";
import type { RuntimeProjectSummary } from "@/runtime/types";

// 数字是这一批允许补查的最早时间。
type Match = TaskCreationSource | "legacy_non_manual" | number | "retry" | "failed";
function isConfirmed(value: Match): value is TaskCreationSource {
	return TASK_CREATION_SOURCES.some((source) => source === value);
}
const MAX_CONCURRENT_BATCHES = 4;

function creationKey({ workspaceId, entry }: CrossProjectTaskSwitcherEntryInProject) {
	return JSON.stringify([workspaceId, entry.taskId, entry.createdAt]);
}

// 创建来源与卡的代次绑定。广播即使频繁替换条目，也只补查新出现的代次。
export function useTaskCreationSourceFilter(
	entries: CrossProjectTaskSwitcherEntryInProject[],
	selection: ViewingSystemCreationFilter,
	isActive: boolean,
	projects: readonly RuntimeProjectSummary[],
) {
	const [matches, setMatches] = useState<ReadonlyMap<string, Match>>(() => new Map());
	// 只有失败批次仍有卡片在取景范围内才暂停该项目，避免已移走的卡阻塞后续新卡。
	const failedProjects = useMemo(() => {
		const ids = new Set<string>();
		for (const candidate of entries) {
			if (matches.get(creationKey(candidate)) === "failed") ids.add(candidate.workspaceId);
		}
		return ids;
	}, [entries, matches]);
	const pending = useRef(new Map<AbortController, { workspaceId: string; keys: string[] }>());
	const lastDispatched = useRef<string | null>(null);
	const active = selection !== "all" && isActive;
	const offline = useMemo(
		() =>
			new Set(
				projects
					.filter(({ owningPeerKanbanInstance: peer }) => peer && peer.reachabilityStatus !== "reachable")
					.map((project) => project.id),
			),
		[projects],
	);
	useEffect(() => {
		const requests = pending.current;
		return () => {
			for (const controller of requests.keys()) controller.abort();
			requests.clear();
		};
	}, []);

	const retry = useCallback(() => {
		setMatches(
			(current) => new Map([...current].filter(([, value]) => value !== "legacy_non_manual" && value !== "failed")),
		);
	}, []);

	// 新建或认领时，来源可能晚于看板广播。只补查一次，不让永久缺证的卡一直轮询。
	const nextRetryAt = useMemo(() => {
		let deadline = Infinity;
		for (const value of matches.values()) if (typeof value === "number") deadline = Math.min(deadline, value);
		return deadline;
	}, [matches]);
	useEffect(() => {
		if (!active || !Number.isFinite(nextRetryAt)) return;
		const timer = window.setTimeout(
			() => {
				const now = Math.max(Date.now(), nextRetryAt);
				setMatches(
					(current) =>
						new Map(
							[...current].map(([key, value]) => [
								key,
								typeof value === "number" && value <= now ? "retry" : value,
							]),
						),
				);
			},
			Math.max(0, nextRetryAt - Date.now()),
		);
		return () => window.clearTimeout(timer);
	}, [active, nextRetryAt]);

	useEffect(() => {
		const requests = pending.current;
		const candidates = new Map<string, CrossProjectTaskSwitcherEntryInProject>();
		if (active) {
			for (const candidate of entries) {
				if (!offline.has(candidate.workspaceId)) candidates.set(creationKey(candidate), candidate);
			}
		}
		const busy = new Set<string>();
		for (const [controller, { workspaceId, keys }] of requests) {
			if (!keys.some((key) => candidates.has(key))) {
				requests.delete(controller);
				controller.abort();
			} else {
				busy.add(workspaceId);
			}
		}
		// 离线目录会清空项目条目，按仍可查询的范围淘汰临时状态，不依赖离线卡片还在列表里。
		const obsolete = [...matches].filter(([key, value]) => !isConfirmed(value) && !candidates.has(key));
		if (obsolete.length) {
			setMatches((current) => {
				const next = new Map(current);
				for (const [key, value] of obsolete) if (next.get(key) === value) next.delete(key);
				return next;
			});
		}
		if (!active) return;
		const byProject = new Map<string, CrossProjectTaskSwitcherEntryInProject[]>();
		for (const [key, candidate] of candidates) {
			if (
				failedProjects.has(candidate.workspaceId) ||
				busy.has(candidate.workspaceId) ||
				(matches.has(key) && matches.get(key) !== "retry")
			)
				continue;
			const group = byProject.get(candidate.workspaceId) ?? [];
			if (group.length < TASK_CREATION_FILTER_BATCH_SIZE) group.push(candidate);
			byProject.set(candidate.workspaceId, group);
		}
		// 每个项目只占一席，避免单个慢速设备堵住其余项目。
		const order = [...new Set(entries.map((candidate) => candidate.workspaceId))];
		const start = lastDispatched.current ? order.indexOf(lastDispatched.current) + 1 : 0;
		for (const workspaceId of [...order.slice(start), ...order.slice(0, start)]) {
			if (requests.size >= MAX_CONCURRENT_BATCHES) return;
			const batch = byProject.get(workspaceId);
			if (!batch) continue;
			lastDispatched.current = workspaceId;
			const keys = batch.map(creationKey);
			const controller = new AbortController();
			requests.set(controller, { workspaceId, keys });
			const tasks = batch.map(({ entry: { taskId, createdAt } }) => ({ taskId, createdAt }));
			const timer = window.setTimeout(() => controller.abort(), 15_000);
			void fetchTaskCreationSources(workspaceId, tasks, controller.signal)
				.catch(() => null)
				.then((result) => {
					window.clearTimeout(timer);
					if (!requests.delete(controller)) return;
					// 同一项目至多一批在途。出错后暂停该项目，避免每 50 张卡再等一次超时。
					const retryAt = Date.now() + 1500;
					setMatches((current) => {
						const next = new Map(current);
						for (const [index, key] of keys.entries()) {
							const absent = current.get(key) === "retry" ? "unknown" : retryAt;
							next.set(key, result === null ? "failed" : (result[index] ?? absent));
						}
						return next;
					});
				});
		}
	}, [active, entries, matches, offline, failedProjects]);

	return useMemo(() => {
		let loading = false;
		let failed = false;
		let disconnected = false;
		const filtered =
			selection !== "all"
				? entries.filter((candidate) => {
						const match = matches.get(creationKey(candidate));
						if (match === undefined || match === "failed" || match === "retry" || typeof match === "number") {
							if (!active || offline.has(candidate.workspaceId)) disconnected = true;
							else if (failedProjects.has(candidate.workspaceId)) failed = true;
							else loading = true;
						}

						if (match === "legacy_non_manual") {
							const count = selection.length - Number(selection.includes("manual"));
							if (count === TASK_CREATION_SOURCES.length - 1) return true;
							if (count > 0) failed = true;
							return false;
						}

						return match !== undefined && isConfirmed(match) && selection.includes(match);
					})
				: entries;
		return { filtered, loading, failed, disconnected, retry };
	}, [selection, entries, matches, retry, active, offline, failedProjects]);
}
