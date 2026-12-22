import pLimit from "p-limit";
import type {
	CockpitHealth,
	CockpitItem,
	CockpitList,
	CockpitRead,
	CockpitTarget,
	RuntimeTaskSessionSummary,
} from "../core/api-contract";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import { scanOutboundWorkingAgentPromptForQuotaLeakage } from "../core/quota-blind-prompt-egress-firewall";
import {
	isSessionReadyForUserOrOrchestratorReview,
	resolvePreferredTaskSessionSummary,
	resolveSessionFacets,
} from "../core/session-activity";
import { resolveMainTaskConversationSessionId } from "../core/task-main-conversation-session-binding";
import { isTaskMainSessionHandoverSuspendingAutomaticActions } from "../core/task-main-session-handover-contract";
import { resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock } from "../core/task-peer-instance-ownership-transfer-execution-gate";
import { isTaskCardShelved } from "../core/task-shelving-state";
import { readMonitoringProjection } from "../dispatched-work-monitoring/monitoring-store";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { readAgentRaisedPendingUserDecisions } from "../state/agent-raised-pending-user-decision-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { listWorkspaceIndexEntries, readRegisteredWorkspaceBoardAndSessionsReadOnly } from "../state/workspace-state";
import { createTaskConversationSessionOperationStore } from "../task-conversation-sessions/task-conversation-session-operation-store";
import { reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess } from "../terminal/session-manager";
import { type AnswerNative, applyHandling, createHandling, readHandlingRecords } from "./handling";
import { createInvalidation } from "./invalidation";
import { identity, monitoringItem, nativeItem, reviewItem, row } from "./projection";

type Snapshot = { items: CockpitItem[]; sources: CockpitHealth[] };

export async function collectItems(listLive: (workspaceId: string) => RuntimeTaskSessionSummary[]): Promise<Snapshot> {
	const items: CockpitItem[] = [];
	const recordsByItem = new Map<string, Awaited<ReturnType<typeof readHandlingRecords>>>();
	const sources: CockpitHealth[] = [];
	let historyReadable = true;
	try {
		for (const record of readHandlingRecords()) {
			const id = record.receipt.itemId;
			const records = recordsByItem.get(id) ?? [];
			records.push(record);
			recordsByItem.set(id, records);
		}
	} catch {
		historyReadable = false;
		sources.push({ source: "处理记录", workspaceId: null, status: "unavailable", observedAt: null });
	}
	const instanceId =
		(await readPersistentKanbanInstanceIdentityIfAlreadyCreated().catch(() => null))?.persistentKanbanInstanceId ??
		null;
	// 单个来源损坏时仍展示其他来源。不能把容错读取器的空数组当成完整结果。
	async function read<T>(
		source: string,
		workspaceId: string | null,
		load: () => Promise<T | null>,
		project: (data: T, now: number) => CockpitItem[],
	) {
		try {
			const data = await load();
			const observedAt = Date.now();
			if (data === null) {
				sources.push({ source, workspaceId, status: "uninitialized", observedAt: null });
				return;
			}
			const records = project(data, observedAt);
			const visible = records.map((item) => {
				const { workspaceId, taskId, taskCreatedAt, conversationSessionId } = item;
				item.sourceRef = {
					...item.sourceRef,
					workspaceId: workspaceId ?? undefined,
					taskId: taskId ?? undefined,
					taskCreatedAt: taskCreatedAt ?? undefined,
					conversationSessionId: conversationSessionId ?? undefined,
				};
				item.capabilities.push("comment");
				if (item.section === "pending") item.capabilities.push("hold");
				applyHandling(item, recordsByItem.get(item.itemId) ?? [], observedAt);
				if (!historyReadable) {
					item.capabilities = [];
					item.risk = "处理记录不可读，暂不能提交。";
					if (item.section === "pending") item.section = "review";
				}
				if (scanOutboundWorkingAgentPromptForQuotaLeakage(JSON.stringify(item)).allowed) return item;
				// 不能把不可展示的文字或选项透给前端，也不能静默丢掉待办。
				return {
					...item,
					headline: "内容受限，请回来源核对",
					draft: null,
					comments: [],
					waitingOn: null,
					question: null,
					confidence: null,
					risk: null,
					orderedQuestions: [],
					evidence: [],
					nextStep: null,
					handling: null,
					recommendation: null,
					capabilities: [],
				};
			});
			items.push(...visible);
			sources.push({
				source,
				workspaceId,
				status: visible.every((v, i) => v === records[i]) ? "ok" : "partial",
				observedAt,
			});
		} catch {
			sources.push({ source, workspaceId, status: "unavailable", observedAt: null });
		}
	}
	const projects = await listWorkspaceIndexEntries({ requireCompleteRead: true }).catch(() => null);
	if (projects === null)
		sources.push({ source: "项目目录", workspaceId: null, status: "unavailable", observedAt: null });
	const registered = new Set(projects?.map((p) => p.workspaceId));
	const limit = pLimit(4);
	const excluded = new Set<string>();
	await Promise.all([
		read(
			"监控",
			null,
			() => {
				if (!projects) throw new Error("项目目录暂不可读");
				return readMonitoringProjection();
			},
			(rows, now) =>
				rows
					.filter((p) => !p.subject.workspaceId || registered.has(p.subject.workspaceId))
					.map((p) => monitoringItem(p, instanceId, now)),
		),
		...(projects ?? []).map(({ workspaceId, repoPath }) =>
			limit(async () => {
				const view = await readRegisteredWorkspaceBoardAndSessionsReadOnly(getRuntimeHomePath(), workspaceId).catch(
					() => null,
				);
				const live = new Map(listLive(workspaceId).map((s) => [s.taskId, s]));
				const active = new Set<string>();
				const stopped = await createTaskConversationSessionOperationStore()
					.read({ workspaceId, workspacePath: repoPath })
					.then((store) => new Set(store.explicitlyStoppedSessionIds))
					.catch(() => null);
				if (!stopped) sources.push({ source: "停止状态", workspaceId, status: "unavailable", observedAt: null });
				const cards =
					view?.board?.columns.flatMap((column) => column.cards.map((card) => ({ card, column: column.id }))) ??
					[];

				for (const { card } of cards)
					if (isTaskCardMovedOutToPeerInstance(card)) excluded.add(identity(workspaceId, card.id));
				await read(
					"原生提问",
					workspaceId,
					() => {
						if (!view) throw new Error("项目不可读");
						return readAgentRaisedPendingUserDecisions(workspaceId, { requireCompleteRead: true });
					},
					(records, now) =>
						records.flatMap((d) => {
							if (d.workspaceId !== workspaceId) throw new Error("提问项目不匹配");
							if (d.status !== "pending" && d.status !== "answered") return [];
							const summary = live.get(d.taskId) ?? view?.sessions[d.taskId];
							const taskId =
								d.binding?.workspaceTaskId ??
								summary?.taskConversationSessionMetadata?.workspaceTaskId ??
								d.taskId;
							const owned = cards.find(
								({ card }) => card.id === taskId || resolveMainTaskConversationSessionId(card) === d.taskId,
							);
							if (owned && isTaskCardMovedOutToPeerInstance(owned.card)) return [];
							const item = nativeItem(d, instanceId, now);
							item.taskId = owned?.card.id ?? taskId;
							if (d.status === "pending") {
								active.add(d.taskId);
								const invalidSession =
									!summary ||
									summary.agentId !== d.agentId ||
									(summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId) !== taskId ||
									(d.nativeConversationSessionId
										? summary.agentNativeConversationSessionIdentity?.nativeSessionId !==
											d.nativeConversationSessionId
										: resolveSessionFacets(summary).liveness !== "live" ||
											!d.originRuntimeSessionIncarnationId ||
											summary.runtimeSessionIncarnationId !== d.originRuntimeSessionIncarnationId ||
											d.reclaimedAt !== null);
								const blocked =
									!owned ||
									!d.binding ||
									owned.card.id !== taskId ||
									owned.card.createdAt !== d.binding.taskCreatedAt ||
									owned.column === "trash" ||
									owned.column === "backlog" ||
									isTaskCardShelved(owned.card) ||
									resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(owned.card) ||
									(isTaskMainSessionHandoverSuspendingAutomaticActions(owned.card) &&
										resolveMainTaskConversationSessionId(owned.card) !== d.taskId) ||
									!stopped ||
									stopped.has(d.taskId) ||
									stopped.has(taskId);
								if (blocked || invalidSession) {
									item.section = "review";
									item.risk = blocked
										? "任务已停止、不可执行或归属待核对。"
										: "原会话身份无法核实，请回任务核对。";
								} else if (d.decisionKind === "ordinary_user_question") item.capabilities.push("answer");
							}
							return [item];
						}),
				);
				await read(
					"Review",
					workspaceId,
					async () => {
						if (!view) throw new Error("项目不可读");
						return view;
					},
					({ board, sessions }, now) => {
						if (!board) return [];
						return (board.columns.find((c) => c.id === "review")?.cards ?? []).flatMap((card) => {
							const id = resolveMainTaskConversationSessionId(card);
							if (active.has(id) || isTaskCardShelved(card) || isTaskCardMovedOutToPeerInstance(card)) return [];
							const disk = sessions[id];
							const summary = resolvePreferredTaskSessionSummary(
								live.get(id),
								disk
									? reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess(disk, {
											logsReconciliation: false,
										})
									: undefined,
							);
							if (!summary || !isSessionReadyForUserOrOrchestratorReview(resolveSessionFacets(summary)))
								return [];
							return [reviewItem(workspaceId, card, id, instanceId, now)];
						});
					},
				);
			}),
		),
	]);
	sources.sort((a, b) => ((a.workspaceId ?? "") + a.source).localeCompare((b.workspaceId ?? "") + b.source));
	items.sort(
		(a, b) =>
			(a.revisitAt ?? a.askedAt ?? a.detectedAt ?? Infinity) -
				(b.revisitAt ?? b.askedAt ?? b.detectedAt ?? Infinity) || a.itemId.localeCompare(b.itemId),
	);
	return { items: items.filter((i) => !excluded.has(identity(i.workspaceId, i.taskId))), sources };
}

export function createCockpitService(load: () => Promise<Snapshot>, answerNative?: AnswerNative) {
	const events = createInvalidation();
	const handling = createHandling(load, answerNative);
	let lastGeneration = "";
	let wake: ReturnType<typeof setTimeout> | undefined;
	let current: Promise<Awaited<ReturnType<typeof project>>> | undefined;
	let until = 0;
	async function project() {
		const { items, sources } = await load();
		const next = Math.min(...items.flatMap((i) => (i.revisitAt ? [i.revisitAt] : [])));
		clearTimeout(wake);
		const schedule = () => {
			const remaining = next - Date.now();
			wake = setTimeout(
				remaining > 2147483647 ? schedule : events.invalidate,
				Math.min(2147483647, Math.max(1, remaining)),
			).unref();
		};
		if (Number.isFinite(next)) schedule();
		const counts = { pending: 0, held: 0, notice: 0, handled: 0, review: 0 };
		const rows = items.map((item) => {
			counts[item.section]++;
			return row(item);
		});
		const summary = {
			counts,
			complete: sources.every((s) => s.status === "ok" || s.status === "uninitialized"),
			version: identity(
				rows,
				sources.map((s) => [s.source, s.workspaceId, s.status]),
			),
		};
		return { items, rows, sources, summary };
	}
	function get() {
		if (!current || lastGeneration !== events.generation || Date.now() > until) {
			lastGeneration = events.generation;
			until = Date.now() + 1500;
			current = project().catch((error) => {
				current = undefined;
				throw error;
			});
		}
		return current;
	}
	return {
		async getInboxBadgeSummary() {
			if (!current || lastGeneration !== events.generation || Date.now() > until + 30000)
				void get().catch(() => undefined);
			return ((await current) ?? (await get())).summary;
		},
		invalidate: events.invalidate,
		dispose() {
			events.dispose();
			clearTimeout(wake);
		},
		async waitForChange(version: string, signal?: AbortSignal) {
			const { sources } = await (current ?? get());
			events.observe(sources.flatMap((s) => (s.workspaceId ? [s.workspaceId] : [])));
			return events.wait(version, signal);
		},
		listRecentHandlingRequests: handling.listRecentHandlingRequests,
		getHandlingResult: handling.getHandlingResult,
		saveDraft: handling.saveDraft,
		async handleItem(...args: Parameters<typeof handling.handleItem>) {
			try {
				return await handling.handleItem(...args);
			} finally {
				current = undefined;
				events.invalidate();
			}
		},
		async listItems(input: CockpitRead): Promise<CockpitList> {
			const generation = events.generation;
			if (input.refresh) current = undefined;
			const { rows, sources, summary } = await get();
			const filtered = input.workspaceId ? rows.filter((r) => r.workspaceId === input.workspaceId) : rows;
			const counts = { pending: 0, held: 0, notice: 0, handled: 0, review: 0 };
			for (const r of filtered) counts[r.section]++;
			const section = filtered.find((r) => r.itemId === input.around)?.section ?? input.section ?? "pending";
			const all = filtered.filter((r) => r.section === section);
			const position = all.findIndex((r) => r.itemId === input.around);
			const offset =
				position >= 0
					? Math.floor(position / 50) * 50
					: input.version && input.version !== summary.version
						? 0
						: Math.min(
								Math.floor((input.offset ?? 0) / 50) * 50,
								Math.max(0, Math.floor((all.length - 1) / 50) * 50),
							);
			const page = all.slice(offset, offset + 50);
			return {
				...summary,
				counts,
				complete: sources.every(
					(s) =>
						(input.workspaceId && s.workspaceId && input.workspaceId !== s.workspaceId) ||
						s.status === "ok" ||
						s.status === "uninitialized",
				),
				projects: Array.from(new Set(sources.flatMap((s) => (s.workspaceId ? [s.workspaceId] : [])))),
				sources,
				rows: page,
				section,
				offset,
				nextOffset: offset + page.length < all.length ? offset + page.length : null,
				protocol: 1,
				generation,
			};
		},
		async getItem(target: CockpitTarget) {
			return (
				(await get()).items.find(
					(i) =>
						i.itemId === target.itemId &&
						(!target.questionId || target.questionId === i.questionId) &&
						(!target.occurrenceId || target.occurrenceId === i.occurrenceId) &&
						(!target.revision || target.revision === i.revision),
				) ?? null
			);
		},
	};
}
