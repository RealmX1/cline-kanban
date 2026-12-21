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
import { isTaskCardShelved } from "../core/task-shelving-state";
import { readMonitoringProjection } from "../dispatched-work-monitoring/monitoring-store";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { readAgentRaisedPendingUserDecisions } from "../state/agent-raised-pending-user-decision-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { listWorkspaceIndexEntries, readRegisteredWorkspaceBoardAndSessionsReadOnly } from "../state/workspace-state";
import { reconstructTaskSessionSummaryFromPersistedRecordWithoutLiveAgentProcess } from "../terminal/session-manager";
import { identity, monitoringItem, nativeItem, reviewItem, row } from "./projection";

type Snapshot = { items: CockpitItem[]; sources: CockpitHealth[] };

export async function collectItems(listLive: (workspaceId: string) => RuntimeTaskSessionSummary[]): Promise<Snapshot> {
	const items: CockpitItem[] = [];
	const sources: CockpitHealth[] = [];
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
				if (scanOutboundWorkingAgentPromptForQuotaLeakage(JSON.stringify(item)).allowed) return item;
				// 不能把不可展示的文字或选项透给前端，也不能静默丢掉待办。
				return {
					...item,
					headline: "内容受限，请回来源核对",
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
		...(projects ?? []).map(({ workspaceId }) =>
			limit(async () => {
				const view = await readRegisteredWorkspaceBoardAndSessionsReadOnly(getRuntimeHomePath(), workspaceId).catch(
					() => null,
				);
				const live = new Map(listLive(workspaceId).map((s) => [s.taskId, s]));
				const active = new Set<string>();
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
							const taskId = summary?.taskConversationSessionMetadata?.workspaceTaskId ?? d.taskId;
							const owned = cards.find(
								({ card }) => card.id === taskId || resolveMainTaskConversationSessionId(card) === d.taskId,
							);
							if (owned && isTaskCardMovedOutToPeerInstance(owned.card)) return [];
							const item = nativeItem(d, instanceId, now);
							item.taskId = owned?.card.id ?? taskId;
							if (d.status === "pending") {
								active.add(d.taskId);
								if (
									!owned ||
									isTaskCardShelved(owned.card) ||
									owned.column === "trash" ||
									owned.card.createdAt > d.askedAt
								)
									item.section = "review";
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

export function createCockpitService(load: () => Promise<Snapshot>) {
	let current: Promise<Awaited<ReturnType<typeof project>>> | undefined;
	let until = 0;
	async function project() {
		const { items, sources } = await load();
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
		if (!current || Date.now() > until) {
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
			if (!current || Date.now() > until + 30000) void get().catch(() => undefined);
			return ((await current) ?? (await get())).summary;
		},
		async listItems(input: CockpitRead): Promise<CockpitList> {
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
					: Math.min(
							Math.floor((input.offset ?? 0) / 50) * 50,
							Math.max(0, Math.floor((all.length - 1) / 50) * 50),
						);
			const page = all.slice(offset, offset + 50);
			return {
				...summary,
				counts,
				projects: Array.from(new Set(sources.flatMap((s) => (s.workspaceId ? [s.workspaceId] : [])))),
				sources,
				rows: page,
				section,
				offset,
				nextOffset: offset + page.length < all.length ? offset + page.length : null,
				protocol: 1,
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
