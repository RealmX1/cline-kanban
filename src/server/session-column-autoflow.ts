import { setTimeout as delay } from "node:timers/promises";
import type { RuntimeBoardData, RuntimeTaskSessionSummary } from "../core/api-contract";
import { resolvePreferredTaskSessionSummary } from "../core/session-activity";
import {
	SESSION_COLUMN_AUTOFLOW_COMPONENT,
	type SessionColumnPlacement,
	sessionColumnPlacement,
	sessionColumnTarget,
} from "../core/session-column-autoflow";
import { moveTaskToColumn } from "../core/task-board-mutations";
import type { TaskCommandExecutionRecord } from "../core/task-command-execution-contract";
import { buildTaskMutationIntentForKanbanRuntimeSystemComponent } from "../state/workspace-board-persistence-funnel-task-mutation-event-capture-port";
import {
	getRuntimeHomePath,
	listWorkspaceIndexEntries,
	mutateWorkspaceState,
	readRegisteredWorkspaceBoardAndSessionsReadOnly,
	resolveRegisteredWorkspaceScopeByIdWithoutGitProbe,
	subscribeToCommittedBoardChanges,
} from "../state/workspace-state";
import { withTaskClosureLifecycleLocks } from "../task-closure/task-closure-operation-store";
import { hasBackgroundTaskCommandPresentation } from "../task-command-execution/task-command-execution-continuation-notices";
import { readTaskCommandExecutionsForObservation } from "../task-command-execution/task-command-execution-store";
import { reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess } from "../terminal/session-manager";
import type { TaskCardActionPerTaskCommandSerializer } from "../trpc/task-card-action-per-task-command-serializer";

interface SessionSource {
	getSummary(id: string): RuntimeTaskSessionSummary | null;
	hasLiveTaskSession(id: string): boolean;
}
// 切换通道后旧 manager 仍可能持有退出摘要。活进程优先，其次选最新的非占位摘要。
export function resolveColumnSessionSummary(
	id: string,
	acp: SessionSource | undefined,
	terminal: SessionSource | null,
) {
	const a = acp?.getSummary(id);
	const t = terminal?.getSummary(id);
	if (!a || !t) return a ?? t;
	if (!acp?.hasLiveTaskSession(id) && (terminal?.hasLiveTaskSession(id) || t.updatedAt > a.updatedAt))
		return resolvePreferredTaskSessionSummary(t, a);
	return resolvePreferredTaskSessionSummary(a, t);
}

interface Dependencies {
	serializer: TaskCardActionPerTaskCommandSerializer;
	live: (workspaceId: string, sessionId: string) => RuntimeTaskSessionSummary | null | undefined;
	broadcast: (workspaceId: string, repoPath: string) => Promise<void>;
	warn: (message: string) => void;
}

function placements(board: RuntimeBoardData) {
	const index = new Map<string, SessionColumnPlacement>();
	for (const column of board.columns) {
		if (column.id === "trash") continue;
		for (const card of column.cards) {
			const item = sessionColumnPlacement(card, column.id);
			if (item) index.set(item.id, item);
		}
	}
	return index;
}

// 水合会清除进程级 park。所属命令在 listen 后异步接回，不能在重建等待之前抢先移列。
async function outstandingWaits(
	workspaceId: string,
	ids: readonly string[],
	cards: Map<string, SessionColumnPlacement>,
	warn: Dependencies["warn"],
) {
	const candidates = new Set(ids);
	const waiting: TaskCommandExecutionRecord[] = [];
	for (const record of await readTaskCommandExecutionsForObservation(workspaceId)) {
		if (!candidates.has(record.taskId)) continue;
		const card = cards.get(record.taskId);
		if (
			!card ||
			record.taskIncarnationCreatedAtEpochMs !== card.createdAt ||
			record.originatingConversationSessionId !== card.mainId ||
			record.revokedAtEpochMs !== null ||
			record.businessDisposition === "cancelled" ||
			record.resultDelivery?.state === "native_accepted"
		)
			continue;
		// 所属等待先登记，后 park。历史阶段已交回不能代替当前阶段的回执。
		if (!record.parkOwned) {
			if (!record.resultDelivery && record.resultDeliveryHistory.some((item) => item.state === "native_accepted"))
				continue;
			try {
				if (await hasBackgroundTaskCommandPresentation(record)) continue;
			} catch {
				// 无法判定是否只在后台展示时，仅保留该卡的等待。
				warn(`会话自动移列无法核实所属通知 workspace=${workspaceId} task=${record.taskId}`);
			}
		}
		waiting.push(record);
	}
	return waiting;
}

interface Project {
	index?: Map<string, SessionColumnPlacement>;
	scan: boolean;
	pending: Set<string>;
	deferred: Set<string>;
	timer?: NodeJS.Timeout;
	running?: Promise<void>;
	failures: number;
}

export function createSessionColumnAutoflow(deps: Dependencies) {
	const projects = new Map<string, Project>();
	let stopped = false;
	const shutdown = new AbortController();
	let initialScan: Promise<void> | undefined;
	const current = (workspaceId: string, project: Project) => !stopped && projects.get(workspaceId) === project;

	function projectFor(workspaceId: string): Project {
		let project = projects.get(workspaceId);
		if (!project) {
			project = { pending: new Set(), deferred: new Set(), scan: false, failures: 0 };
			projects.set(workspaceId, project);
		}
		return project;
	}

	function select(
		workspaceId: string,
		card: SessionColumnPlacement,
		sessions: Record<string, RuntimeTaskSessionSummary>,
	) {
		const live = deps.live(workspaceId, card.mainId);
		const stored = sessions[card.mainId];
		const chosen = resolvePreferredTaskSessionSummary(live, stored);
		if (!chosen || chosen === live) return chosen;
		return reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess(chosen, {
			logsReconciliation: false,
		});
	}

	async function reconcile(workspaceId: string, project: Project) {
		const scope = await resolveRegisteredWorkspaceScopeByIdWithoutGitProbe(workspaceId);
		if (!current(workspaceId, project)) return;
		if (!scope || scope.workspaceId !== workspaceId) {
			forget(workspaceId);
			return;
		}
		if (project.scan || !project.index) {
			project.scan = false;
			const prior = project.index;
			const snapshot = await readRegisteredWorkspaceBoardAndSessionsReadOnly(getRuntimeHomePath(), workspaceId);
			if (!current(workspaceId, project)) return;
			// 读盘期间可能刚好有更新的看板提交。只用当前索引筛选，旧快照不能覆盖它。
			if (prior === project.index) project.index = snapshot.board ? placements(snapshot.board) : new Map();
			for (const item of project.index?.values() ?? []) {
				if (sessionColumnTarget(item, select(workspaceId, item, snapshot.sessions), Date.now()))
					project.pending.add(item.id);
			}
		}

		// 不把忙卡加入同一批串行队列。它的在途动作落定后，再按最新主会话和手动位置重判。
		const available: string[] = [];
		for (const id of project.pending) {
			if (project.deferred.has(id)) continue;
			const busy = deps.serializer.pendingForTask?.(workspaceId, id);
			if (!busy) {
				available.push(id);
				continue;
			}
			project.deferred.add(id);
			void busy.then(() => {
				project.deferred.delete(id);
				if (current(workspaceId, project)) reconsider(workspaceId, id);
			});
		}
		project.pending.clear();
		if (!available.length) return;
		const queued = project.index;
		const apply = (ids: string[]) =>
			deps.serializer.runTaskCardActionCommandSeriallyForTaskCards(workspaceId, ids, () =>
				withTaskClosureLifecycleLocks(
					workspaceId,
					ids,
					async () => {
						if (!current(workspaceId, project)) return;
						return mutateWorkspaceState(
							scope,
							buildTaskMutationIntentForKanbanRuntimeSystemComponent(
								"move_task_cards_by_main_session_facets",
								SESSION_COLUMN_AUTOFLOW_COMPONENT,
							),
							async (state) => {
								let board = state.board;
								const locked = placements(board);
								const waiting = await outstandingWaits(workspaceId, ids, locked, deps.warn);
								if (!current(workspaceId, project)) return { board, value: null, save: false };
								project.index = locked;
								const now = Date.now();
								for (const id of ids) {
									const item = locked.get(id);
									const original = queued?.get(id);
									if (
										!item ||
										!original ||
										item.createdAt !== original.createdAt ||
										item.mainId !== original.mainId
									)
										continue;
									const summary = select(workspaceId, item, state.sessions);
									const target = sessionColumnTarget(item, summary, now);
									if (!summary || !target) continue;
									if (
										waiting.some(
											(record) =>
												record.taskId === id &&
												record.originatingNativeSessionId ===
													summary.agentNativeConversationSessionIdentity?.nativeSessionId &&
												(!record.requiresOriginatingSessionBinding ||
													record.originatingRuntimeSessionIncarnationId ===
														(summary.runtimeSessionIncarnationId ?? null)),
										)
									)
										continue;
									board = moveTaskToColumn(board, id, target, now).board;
								}
								return { board, value: null, save: board !== state.board };
							},
						);
					},
					{ skipLockWait: true },
				),
			);
		try {
			const result = await apply(available);
			if (result?.saved && current(workspaceId, project)) await deps.broadcast(workspaceId, scope.repoPath);
		} catch (error) {
			if (available.length === 1 || (error as NodeJS.ErrnoException)?.code !== "ELOCKED") throw error;
			// 跨进程占用单卡生命周期锁时，其他卡仍可先提交。失败交给有界补扫。
			const results = await Promise.allSettled(available.map((id) => apply([id])));
			if (results.some((r) => r.status === "fulfilled" && r.value?.saved) && current(workspaceId, project))
				await deps.broadcast(workspaceId, scope.repoPath);
			const failure = results.find((r) => r.status === "rejected");
			if (failure) throw failure.reason;
		}
	}

	function schedule(workspaceId: string, project: Project, delay = 30) {
		if (!current(workspaceId, project) || project.running || project.timer) return;
		project.timer = setTimeout(() => {
			project.timer = undefined;
			project.running = reconcile(workspaceId, project)
				.then(() => {
					project.failures = 0;
				})
				.catch((error: unknown) => {
					if (!current(workspaceId, project)) return;
					project.failures++;
					deps.warn(`会话自动移列失败 workspace=${workspaceId} attempt=${project.failures} ${String(error)}`);
					if (project.failures < 3) project.scan = true;
					else {
						// 失败可能早于取走待处理集合。结束本轮，下一次外部信号重新全扫。
						project.pending.clear();
						project.scan = false;
						project.index = undefined;
						project.failures = 0;
					}
				})
				.finally(() => {
					project.running = undefined;
					if (project.scan || project.pending.size) schedule(workspaceId, project, project.failures ? 1000 : 30);
				});
		}, delay);
		project.timer.unref();
	}

	function scan(workspaceId: string) {
		if (stopped) return;
		const project = projectFor(workspaceId);
		project.scan = true;
		schedule(workspaceId, project);
	}
	function reconsider(workspaceId: string, id: string) {
		if (stopped) return;
		const project = projectFor(workspaceId);
		project.pending.add(id);
		schedule(workspaceId, project);
	}
	function observe(workspaceId: string, summary: RuntimeTaskSessionSummary) {
		if (stopped) return;
		const project = projectFor(workspaceId);
		if (!project.index) {
			scan(workspaceId);
			return;
		}
		const id = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
		const item = project.index.get(id);
		if (!item || !sessionColumnTarget(item, summary, Date.now())) return;
		project.pending.add(id);
		schedule(workspaceId, project);
	}
	const unsubscribe = subscribeToCommittedBoardChanges((workspaceId, previous, board, sessions) => {
		if (stopped || previous === board) return;
		const project = projectFor(workspaceId);
		if (!project.index) project.scan = true;
		const before = project.index ?? placements(previous);
		project.index = placements(board);
		for (const [id, item] of project.index) {
			const prev = before.get(id);
			if (
				prev?.createdAt === item.createdAt &&
				prev.mainId === item.mainId &&
				prev.column === item.column &&
				prev.unshelvedAt === item.unshelvedAt
			)
				continue;
			// 提交回调仍在目录锁内，只使用当前内存与本次提交的事实，不在这里发起 IO。
			if (sessionColumnTarget(item, select(workspaceId, item, sessions), Date.now())) project.pending.add(id);
		}
		if (project.scan || project.pending.size) schedule(workspaceId, project);
	});

	function forget(workspaceId: string) {
		const project = projects.get(workspaceId);
		if (project?.timer) clearTimeout(project.timer);
		projects.delete(workspaceId);
	}
	async function scanRegisteredProjects() {
		for (let attempt = 1; !stopped && attempt <= 3; attempt++) {
			try {
				for (const { workspaceId } of await listWorkspaceIndexEntries({ requireCompleteRead: true }))
					scan(workspaceId);
				return;
			} catch (error) {
				deps.warn(`自动移列无法枚举工作区 attempt=${attempt} ${String(error)}`);
				if (attempt < 3) await delay(1000, undefined, { signal: shutdown.signal }).catch(() => {});
			}
		}
	}
	return {
		observe,
		reconsider,
		scan,
		forget,
		start() {
			initialScan = scanRegisteredProjects();
		},
		async stop() {
			stopped = true;
			shutdown.abort();
			unsubscribe();
			await Promise.all([
				initialScan,
				...Array.from(projects.values(), (project) => {
					if (project.timer) clearTimeout(project.timer);
					return project.running;
				}),
			]);
			projects.clear();
		},
	};
}
