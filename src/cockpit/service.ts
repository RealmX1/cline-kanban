import pLimit from "p-limit";
import type {
	CockpitAnnotationsQuery,
	CockpitConflictTarget,
	CockpitDraft,
	CockpitHealth,
	CockpitItem,
	CockpitList,
	CockpitOriginalRequest,
	CockpitRead,
	CockpitTarget,
	RuntimeTaskChatMessage,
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
import { readCockpitDecisions, readCockpitPatrol } from "../user-intent-records/cockpit-projection";
import { type Cards, decisionItems, patrolItem, readVerification, verificationItems } from "./facts";
import { type AnswerNative, applyHandling, createHandling, readHandlingRecords } from "./handling";
import { createInvalidation } from "./invalidation";
import { codexQuestionItem, identity, monitoringItem, nativeItem, reviewItem, row } from "./projection";
import {
	listAnnotations,
	matchesQuestionOwner,
	type ReplyEnqueue,
	readChatOriginal,
	readQuestions,
	reconcileReplies,
} from "./questions";
import { type CockpitProviders, readOriginal, readRegistrations } from "./registry";

type Snapshot = { items: CockpitItem[]; sources: CockpitHealth[] };

function emptyCounts() {
	return { pending: 0, held: 0, notice: 0, handled: 0, review: 0, decisions: 0, materials: 0, conflicts: 0 };
}
export async function collectItems(
	listLive: (workspaceId: string) => RuntimeTaskSessionSummary[],
	providers: CockpitProviders = {},
	target?: CockpitTarget,
	isManaged?: (workspaceId: string, taskId: string) => Promise<boolean>,
	listCodexQuestions?: (workspaceId: string, sessionId: string) => RuntimeTaskChatMessage[],
): Promise<Snapshot> {
	const items: CockpitItem[] = [];
	const recordsByItem = new Map<string, Awaited<ReturnType<typeof readHandlingRecords>>>();
	const sources: CockpitHealth[] = [];
	let historyReadable = true;
	try {
		const allRecords = readHandlingRecords();
		await reconcileReplies(allRecords);
		for (const record of allRecords) {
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
				const withheld = item.historical && !item.evidence.length;
				if (!item.historical || (item.source !== "verification" && !withheld)) item.capabilities.push("comment");
				if (item.section === "pending") item.capabilities.push("hold");
				if (!withheld)
					applyHandling(
						item,
						(recordsByItem.get(item.itemId) ?? []).filter(
							(r) => !item.historical || r.receipt.revision === item.revision,
						),
						observedAt,
					);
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
					comparison: undefined,
					related: undefined,
					sourceStatus: "受限",
					sourceRef: {
						...item.sourceRef,
						decisionReferences: undefined,
						candidate: undefined,
						deploymentId: undefined,
					},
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
	const owners: Cards = new Map();
	const unreadable = new Set<string>();
	const excluded = new Set<string>();
	await Promise.all([
		read("决定", null, readCockpitDecisions, (d, now) => decisionItems(d, instanceId, now, target)),
		read("巡查", null, readCockpitPatrol, (p, now) =>
			p
				.filter(({ p }) => !p.subject.workspaceId || registered.has(p.subject.workspaceId))
				.map((entry) => patrolItem(entry, instanceId, now)),
		),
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
				if (!view) unreadable.add(workspaceId);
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
					else owners.set(identity(workspaceId, card.id), { repoPath, taskCreatedAt: card.createdAt });
				await read(
					"任务提问",
					workspaceId,
					async () => {
						if (!view?.board) throw new Error("项目不可读");
						const entries = readQuestions(workspaceId, instanceId, Date.now());
						const byId = new Map(entries.map((e) => [e.item.itemId, e.item]));
						for (const { item, supersededBy } of entries) {
							const next = supersededBy && byId.get(supersededBy);
							if (
								next &&
								next.taskId === item.taskId &&
								next.taskCreatedAt === item.taskCreatedAt &&
								item.conversationSessionId === next.conversationSessionId
							)
								item.related = [
									{
										itemId: next.itemId,
										href: next.href,
										headline: next.headline.slice(0, 120),
										relation: "改问为",
									},
								];
						}
						const managed = new Set<string>();
						if (isManaged)
							for (const id of new Set(
								entries
									.filter(
										({ item }) =>
											item.section === "pending" &&
											!recordsByItem
												.get(item.itemId)
												?.some((e) => ["returnQuestion", "noOpinion", "answer"].includes(e.action.kind)),
									)
									.map(({ owner }) => owner.taskId),
							)) {
								if (await isManaged(workspaceId, id)) managed.add(id);
							}
						return { entries, managed };
					},
					({ entries, managed }) =>
						entries
							.filter(({ item: q, owner }) => {
								const owned = cards.find(
									({ card }) => card.id === q.taskId && card.createdAt === q.taskCreatedAt,
								);
								if (!owned || isTaskCardMovedOutToPeerInstance(owned.card)) return false;
								const history = recordsByItem.get(q.itemId);
								if (
									q.section === "pending" &&
									!history?.some((e) => ["returnQuestion", "noOpinion", "answer"].includes(e.action.kind))
								) {
									const summary = live.get(owner.sessionId) ?? view?.sessions[owner.sessionId];
									if (q.conversationSessionId) active.add(q.conversationSessionId);
									if (
										owned.column === "trash" ||
										owned.column === "backlog" ||
										isTaskCardShelved(owned.card) ||
										resolveTaskCardPeerInstanceOwnershipTransferExecutionBlock(owned.card) ||
										!stopped ||
										stopped.has(owned.card.id) ||
										stopped.has(q.conversationSessionId ?? "") ||
										managed.has(owned.card.id) ||
										(isTaskMainSessionHandoverSuspendingAutomaticActions(owned.card) &&
											resolveMainTaskConversationSessionId(owned.card) !== owner.sessionId) ||
										!matchesQuestionOwner(owner, summary, true) ||
										(!live.has(owner.sessionId) &&
											!!summary &&
											resolveSessionFacets(summary).liveness === "live")
									) {
										q.capabilities = q.capabilities.filter(
											(c) => c === "returnQuestion" || c === "protectEdit",
										);
										q.section = "review";
										q.risk = "原会话不可用、身份已变或任务暂不可执行。可以标注，记录将保留。";
									}
								}
								return true;
							})
							.map(({ item }) => item),
				);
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
							if (
								d.status !== "pending" &&
								d.status !== "answered" &&
								d.cockpitAnswer?.action.kind !== "returnQuestion"
							)
								return [];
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
								if (
									d.decisionKind === "ordinary_user_question" &&
									d.binding &&
									owned &&
									d.binding.taskCreatedAt === owned.card.createdAt &&
									d.binding.workspaceTaskId === owned.card.id &&
									d.binding.conversationSessionId === d.taskId
								)
									item.capabilities.push("returnQuestion");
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
				// 只投影本机正在等待的原生问卷。没有账本记录或答复能力，必须回原会话提交。
				if (listCodexQuestions)
					await read(
						"Codex 会话",
						workspaceId,
						async () => {
							if (!view) throw new Error("项目不可读");
							return live;
						},
						(sessions, now) =>
							[...sessions.values()].flatMap((summary) => {
								if (
									summary.sessionTransport !== "codex_app_server_subprocess" ||
									!summary.runtimeSessionIncarnationId ||
									resolveSessionFacets(summary).liveness !== "live"
								)
									return [];
								const sessionId = summary.taskId;
								const owned = cards.find(
									({ card }) =>
										card.id === (summary.taskConversationSessionMetadata?.workspaceTaskId ?? sessionId),
								);
								if (
									!owned ||
									owned.column === "trash" ||
									owned.column === "backlog" ||
									isTaskCardShelved(owned.card) ||
									isTaskCardMovedOutToPeerInstance(owned.card)
								)
									return [];
								return listCodexQuestions(workspaceId, sessionId).flatMap(({ projection, meta, createdAt }) => {
									const d = meta?.userDecision;
									if (
										!projection ||
										projection.generation !== summary.runtimeSessionIncarnationId ||
										projection.conversationSessionId !== sessionId ||
										projection.workspaceTaskId !== owned.card.id ||
										createdAt < owned.card.createdAt ||
										meta?.source !== "codex_app_server" ||
										d?.kind !== "elicitation_form" ||
										d.resolvedOutcome !== null ||
										!d.questions?.length
									)
										return [];
									active.add(sessionId);
									return [
										codexQuestionItem(
											workspaceId,
											owned.card,
											sessionId,
											instanceId,
											now,
											createdAt,
											d.decisionId,
											d.questions,
										),
									];
								});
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
	await Promise.all([
		read("部署核验", null, readVerification, (state, now) => verificationItems(state, instanceId, now, owners)),
		read(
			"交回与部署材料",
			null,
			() => readRegistrations(false, providers, owners, instanceId, target, projects ? unreadable : null, excluded),
			(entries) => entries,
		),
		read(
			"已知矛盾",
			null,
			() => readRegistrations(true, providers, owners, instanceId, target, projects ? unreadable : null, excluded),
			(entries) => entries,
		),
	]);
	for (const source of sources) {
		if (!["监控", "部署核验", "交回与部署材料", "巡查", "已知矛盾"].includes(source.source)) continue;
		if (projects === null) source.status = "unavailable";
		else if (unreadable.size && source.status === "ok") source.status = "partial";
	}
	sources.sort((a, b) => ((a.workspaceId ?? "") + a.source).localeCompare((b.workspaceId ?? "") + b.source));
	items.sort(
		(a, b) =>
			(a.revisitAt ?? a.askedAt ?? a.detectedAt ?? a.eventAt ?? Infinity) -
				(b.revisitAt ?? b.askedAt ?? b.detectedAt ?? b.eventAt ?? Infinity) || a.itemId.localeCompare(b.itemId),
	);
	const visible = items.filter(
		(i) => !excluded.has(identity(i.workspaceId, i.taskId)) && (!i.workspaceId || !unreadable.has(i.workspaceId)),
	);
	linkRelated(visible);
	return { items: visible, sources };
}

export function createCockpitService(
	load: (target?: CockpitTarget) => Promise<Snapshot>,
	answerNative?: AnswerNative,
	providers: CockpitProviders = {},
	onHandlingSettled?: () => void | Promise<void>,
	enqueueReply?: ReplyEnqueue,
) {
	const events = createInvalidation();
	const handling = createHandling(load, answerNative, enqueueReply);
	function notifyHandlingSettled(): void {
		if (!onHandlingSettled) return;
		// 只调度补读。通知失败不能覆盖原回执或业务错误，未读记录留待下一次唤醒。
		void Promise.resolve()
			.then(() => onHandlingSettled())
			.catch(() => {});
	}
	let lastGeneration = "";
	let observing = false;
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
		const counts = emptyCounts();
		const rows = items.map((item) => {
			counts[item.section]++;
			return row(item);
		});
		const summary = {
			unacknowledgedConflicts: items.filter((i) => i.capabilities.includes("acceptAsIs")).length,
			counts,
			complete: sources.every((s) => s.status === "ok" || s.status === "uninitialized"),
			version: identity(
				rows,
				items.map((i) => [i.sourceStatus, i.comments.length, i.evidence.length]),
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
			const snapshot = current ?? get();
			const { sources } = await snapshot;
			events.observe(sources.flatMap((s) => (s.workspaceId ? [s.workspaceId] : [])));
			const generation = await events.wait(version, signal);
			// 多次变化可能合并成一次通知，订阅者收到通知后应重新读取，不能沿用订阅前的快照。
			if (generation !== version && current === snapshot) current = undefined;
			return generation;
		},
		// 两个查询也可能将预登记恢复成已确认记录。通知只唤醒本机补读，不转交回执。
		listRecentHandlingRequests: () => handling.listRecentHandlingRequests().finally(notifyHandlingSettled),
		getHandlingResult: (...args: Parameters<typeof handling.getHandlingResult>) =>
			handling.getHandlingResult(...args).finally(notifyHandlingSettled),
		listAnnotations: async (input: CockpitAnnotationsQuery) => listAnnotations(input),
		async saveDraft(input: CockpitDraft) {
			const saved = await handling.saveDraft(input);
			if (saved && !input.editing) {
				current = undefined;
				events.invalidate();
			}
			return saved;
		},
		async handleItem(...args: Parameters<typeof handling.handleItem>) {
			try {
				return await handling.handleItem(...args);
			} finally {
				current = undefined;
				events.invalidate();
				notifyHandlingSettled();
			}
		},
		async listItems(input: CockpitRead): Promise<CockpitList> {
			// 先观察再读首屏。不能等浏览器发出第一个长请求才监听，否则两次请求之间的追加可能漏掉。
			if (!observing) {
				events.observe([]);
				observing = true;
				current = undefined;
			}
			const generation = events.generation;
			if (input.refresh) current = undefined;
			const { rows, sources, summary } = await get();
			events.observe(sources.flatMap((s) => (s.workspaceId ? [s.workspaceId] : [])));
			const filtered = input.workspaceId
				? rows.filter(
						(r) => r.workspaceId === input.workspaceId || r.source === "conflict" || r.source === "decision",
					)
				: rows;
			const counts = emptyCounts();
			for (const r of filtered) counts[r.section]++;
			const section = input.filter
				? "notice"
				: (filtered.find((r) => r.itemId === input.around)?.section ?? input.section ?? "pending");
			const delivery = filtered.filter(
				(r) =>
					!r.monitorHandback &&
					!(r.section === "handled" && (r.source === "monitor" || r.source === "patrol")) &&
					["not_delivered", "unknown"].includes(r.deliveryOutcome),
			);
			const handback = filtered.filter((r) => r.monitorHandback && r.section !== "handled");
			const all =
				input.filter === "handback"
					? handback
					: input.filter === "delivery"
						? delivery
						: filtered.filter((r) => r.section === section);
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
				filter: input.filter,
				filterCounts: { delivery: delivery.length, handback: handback.length },
				section,
				offset,
				nextOffset: offset + page.length < all.length ? offset + page.length : null,
				protocol: 1,
				generation,
			};
		},
		async getEvidence(input: CockpitOriginalRequest) {
			if (input.partId === "chat-answer") {
				const item = (await load()).items.find(
					(i) =>
						i.itemId === input.itemId &&
						i.occurrenceId === input.occurrenceId &&
						i.revision === input.revision &&
						i.source === "ask" &&
						i.evidence.some((p) => p.partId === input.partId),
				);
				// 登记材料的部件号都是摘要。「chat-answer」只属于 task ask 登记的提问。
				return item ? readChatOriginal(item) : ({ kind: "unavailable", reason: "expired" } as const);
			}
			return readOriginal(input, providers);
		},
		async getConflict({ conflictId, revision, partId }: CockpitConflictTarget) {
			const row = (await get()).items.find((i) => i.source === "conflict" && i.conflictId === conflictId);
			if (!row) return null;
			const item = await this.getItem({ itemId: row.itemId, occurrenceId: row.occurrenceId, revision });
			if (!item || item.conflictId !== conflictId || (partId && !item.evidence.some((p) => p.partId === partId)))
				return null;
			return item;
		},
		async getItem(target: CockpitTarget) {
			const matches = (i: CockpitItem) =>
				i.itemId === target.itemId &&
				(!target.questionId || target.questionId === i.questionId) &&
				(!target.occurrenceId || target.occurrenceId === i.occurrenceId) &&
				(!target.revision || target.revision === i.revision);
			const snapshot = await get();
			const item = snapshot.items.find((i) => i.itemId === target.itemId);
			if (!item) return null;
			if (matches(item)) return item;
			if (!target.revision || !["decision", "deployment", "handback", "conflict"].includes(item.source)) return null;
			const historical = (await load(target)).items.find(matches);
			if (!historical) return null;
			if (historical.sourceRef.candidate) {
				const matches = [
					historical,
					...snapshot.items
						.filter(
							(i) => i.itemId !== historical.itemId && i.sourceRef.candidate === historical.sourceRef.candidate,
						)
						.map((i) => ({ ...i, related: undefined })),
				];
				linkRelated(matches);
			}
			return historical;
		},
	};
}

// 只连到同一个带版本的决定，或同一任务代际下的同一候选、部署。标题和文字相似都不算关系。
function linkRelated(items: CockpitItem[]) {
	const decisions = new Map(items.filter((i) => i.source === "decision").map((i) => [i.sourceRef.version, i]));
	const groups = new Map<string, CockpitItem[]>();
	const verifications = new Map(
		items
			.filter((i) => i.source === "verification" && i.taskCreatedAt !== null)
			.map((i) => [identity(i.workspaceId, i.taskId, i.taskCreatedAt, i.sourceRef.deploymentId), i]),
	);
	function link(a: CockpitItem, b: CockpitItem, relation: string) {
		if (a === b || a.related?.some((r) => r.itemId === b.itemId) || (a.related?.length ?? 0) >= 4) return;
		a.related ??= [];
		a.related.push({ itemId: b.itemId, href: b.href, headline: b.headline.slice(0, 120), relation });
	}
	for (const item of items) {
		if (item.source === "patrol" || item.source === "conflict") {
			for (const ref of item.sourceRef.decisionReferences ?? []) {
				const d = decisions.get(ref);
				if (d?.sourceRef.instanceId && d.sourceRef.instanceId === item.sourceRef.instanceId) {
					link(item, d, `依据 ${ref}`);
					link(d, item, "引用本版决定");
				}
			}
		}
		if (!["verification", "handback", "deployment"].includes(item.source) || item.taskCreatedAt === null) continue;
		if (item.source === "verification" && item.sourceRef.continuedTo) {
			const next = verifications.get(
				identity(item.workspaceId, item.taskId, item.taskCreatedAt, item.sourceRef.continuedTo),
			);
			if (next) {
				link(item, next, "核验延续至");
				link(next, item, "核验延续自");
			}
		}
		const commit = item.sourceRef.candidate;
		if (!commit || !item.sourceRef.instanceId) continue;
		const key = identity(item.sourceRef.instanceId, item.workspaceId, item.taskId, item.taskCreatedAt, commit);
		const group = groups.get(key) ?? [];
		for (const other of group) {
			if (other.source === item.source) continue;
			const sameDeployment = other.source !== "handback" && item.source !== "handback";
			if (sameDeployment && other.sourceRef.deploymentId !== item.sourceRef.deploymentId) continue;
			const reason = sameDeployment ? "同次部署" : "同一候选";
			link(item, other, reason);
			link(other, item, reason);
		}
		if (group.length < 8) group.push(item);
		groups.set(key, group);
	}
}
