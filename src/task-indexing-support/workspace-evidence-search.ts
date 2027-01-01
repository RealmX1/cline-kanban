import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import pLimit from "p-limit";
import type { LegacyNativeHistoryWorkspaceScope } from "../agent-session-history/legacy-native-history-source";
import { loadTaskConversationHistoryPage } from "../agent-session-history/task-conversation-history-page";
import { resolveTaskConversationHistorySummaryForCodexStorageBinding } from "../agent-session-history/verified-canonical-session-transcript-reader";
import { resolveAgentWorkProgressEntriesForDisplay } from "../core/agent-work-progress";
import type { RuntimeBoardCard, RuntimeTaskChatMessage, RuntimeTaskSessionSummary } from "../core/api-contract";
import { isTaskCardMovedOutToPeerInstance } from "../core/peer-task-claim-contract";
import {
	isAgentAwaitingModalUserDecision,
	isNeverStartedPlaceholderTaskSessionSummary,
	resolveSessionFacets,
} from "../core/session-activity";
import { type EvidenceQuery, matchesTaskFilter, type WorkspaceEvidence } from "../core/task-evidence-search-contract";
import { doesConversationSessionBelongToTask } from "../core/task-main-conversation-session-binding";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { sessionDeliveryRevision } from "../state/session-delivery-records";
import { listWorkspaceIndexEntries, readRegisteredWorkspaceBoardAndSessionsReadOnly } from "../state/workspace-state";
import { extractSearchPassages, retainSafeFields, safeSlice, safeText, TaskEvidenceIndex } from "./task-evidence-index";
import { type createDecisionReader, mergeWorkspaceDecisions } from "./workspace-decision-evidence";

type Sessions = Record<string, RuntimeTaskSessionSummary>;
interface SessionJob {
	owner: string;
	card: RuntimeBoardCard;
	summary: RuntimeTaskSessionSummary;
	inProgress: boolean;
}
interface VerifiedSource {
	deliveryRevision: string | null;
	files: string[];
	signature: string | null;
	complete: boolean;
	// 仅没有原生 final 标记的末答受交棒状态影响。
	conditionalTurn: boolean | null;
}
interface WorkspaceCache {
	key: string;
	index: TaskEvidenceIndex;
	sources: Map<string, VerifiedSource>;
	serialize: ReturnType<typeof pLimit>;
	idle?: NodeJS.Timeout;
	requests: number;
	idleUntil: number;
	keepUntil: number;
	deferred: Set<string>;
}
const INDEX_PENDING = "索引尚未完成，重试可继续";
const MAX_RETAINED_BYTES = 128 * 1024 * 1024;
const MAX_RETAINED_PROJECTS = 2;
export interface EvidenceSearchContext {
	readDecisions: ReturnType<typeof createDecisionReader>;
	retain: boolean;
}
async function signature(files: string[], started = Number.POSITIVE_INFINITY) {
	const revisions = await Promise.all(
		files.map(async (file) => {
			const info = await stat(file);
			return info.ctimeMs >= started ? null : [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs];
		}),
	);
	return revisions.includes(null) ? null : JSON.stringify(revisions);
}

async function canReuseFiles(workspaceId: string, { summary }: SessionJob, cached: VerifiedSource) {
	// 旧卡、动态导出与可能迁移的存储须重新核实原生归属，不能只凭旧路径仍在就采用。
	if (!cached.signature || !["codex", "claude", "omp"].includes(summary.agentId ?? "")) return false;
	const bound = await resolveTaskConversationHistorySummaryForCodexStorageBinding(summary);
	return (
		bound.agentNativeConversationSessionIdentity?.transcriptPath === cached.files[0] &&
		cached.deliveryRevision === (await sessionDeliveryRevision(workspaceId, summary.taskId)) &&
		(await signature(cached.files)) === cached.signature
	);
}

async function refreshSession(
	{ index, sources }: WorkspaceCache,
	nativeHistoryScope: LegacyNativeHistoryWorkspaceScope,
	{ owner, card, summary, inProgress }: SessionJob,
	sessions: Sessions,
	tools: boolean,
	deadline: number,
	signal?: AbortSignal,
) {
	const cached = sources.get(owner);
	const deliveryRevision = await sessionDeliveryRevision(nativeHistoryScope.workspaceId, summary.taskId).catch(
		() => null,
	);
	const files = new Set<string>();
	const started = Date.now();
	const request = {
		workspaceTaskId: card.id,
		taskConversationSessionId: summary.taskId,
		transcriptReadConsistency: "stable_snapshot",
		// 非主消息中的长问答可能跨页，skeleton 会清空其正文。仅在抽取时决定是否收录普通工具输出。
		detailLevel: "full",
		primaryMessageLimit: 40,
	} as const;
	const previous =
		cached &&
		deliveryRevision &&
		cached.deliveryRevision === deliveryRevision &&
		(cached.conditionalTurn === null || cached.conditionalTurn === inProgress)
			? index.revisions.get(owner)
			: undefined;
	const read = (cursor: string | null, afterSnapshotCursor?: string) =>
		loadTaskConversationHistoryPage({
			card,
			sessions,
			nativeHistoryScope,
			onVerifiedTranscriptSegment: (path) => files.add(path),
			request: { ...request, cursor, afterSnapshotCursor },
		});
	let page = await read(null, previous || undefined);
	signal?.throwIfAborted();
	if (page.availability === "unavailable") return page.unavailabilityReason ?? "source_unavailable";
	if (
		cached &&
		previous &&
		page.deltaMode === "unchanged" &&
		page.availability === "available" &&
		page.provenanceRevision === deliveryRevision
	)
		return { complete: cached.complete, reused: true };
	// 增量可能补答上一页的问题或改变末答分类，按会话重投影。reset_required 已带最新首页。
	if (page.deltaMode === "incremental_append" || page.deltaMode === "unchanged") page = await read(null);
	const revision = page.snapshotHeadCursor;
	const pages: RuntimeTaskChatMessage[][] = [];
	let bytes = 0;
	let complete = true;
	let bounded = false;
	for (;;) {
		signal?.throwIfAborted();
		if (page.availability === "unavailable") return page.unavailabilityReason ?? "source_unavailable";
		if (page.availability !== "available" || !deliveryRevision || page.provenanceRevision !== deliveryRevision)
			complete = false;
		pages.push(page.messages);
		for (const m of page.messages) bytes += Buffer.byteLength(m.content);
		if (!page.nextCursor) break;
		if (pages.length >= 128 || bytes >= 32 * 1024 * 1024) {
			bounded = true;
			break;
		}
		if (Date.now() >= deadline) return INDEX_PENDING;
		page = await read(page.nextCursor);
	}
	const messages = pages.reverse().flat();
	const passages = extractSearchPassages(messages, tools, inProgress);
	index.replace(owner, card, summary.taskId, passages, complete ? (revision ?? "") : "");
	sources.delete(owner);
	if (complete && revision) {
		const paths = [...files];
		const verified = paths.length ? await signature(paths, started).catch(() => null) : null;
		// 注入、拒绝和跨页问答都可能位于末答之后。交棒时仅重读有待判定答复的会话。
		const conditionalTurn = messages.some(
			(m) =>
				m.role === "assistant" &&
				m.meta?.assistantTier !== "mid_turn_narration" &&
				!["final", "final_answer"].includes(m.meta?.nativeMessagePhase ?? ""),
		)
			? inProgress
			: null;
		sources.set(owner, { files: paths, signature: verified, complete: !bounded, conditionalTurn, deliveryRevision });
	}
	return { complete: complete && !bounded, reused: false };
}

async function searchWorkspace(
	cache: WorkspaceCache,
	live: (workspaceId: string) => RuntimeTaskSessionSummary[],
	workspaceId: string,
	query: EvidenceQuery,
	deadline: number,
	isClosed: () => boolean,
	signal?: AbortSignal,
	readDecisions?: ReturnType<typeof createDecisionReader>,
): Promise<WorkspaceEvidence> {
	signal?.throwIfAborted();
	const { index, sources } = cache;
	const { board, sessions, kind } = await readRegisteredWorkspaceBoardAndSessionsReadOnly(
		getRuntimeHomePath(),
		workspaceId,
	);
	if (kind === "uninitialized") {
		for (const key of index.revisions.keys()) index.remove(key);
		sources.clear();
		cache.deferred.clear();
		return { hits: [], cards: 0, sessions: 0, indexed: 0, gaps: [] };
	}
	const project = (await listWorkspaceIndexEntries()).find((p) => p.workspaceId === workspaceId);
	if (!board || !project) throw new Error("项目看板不可读");
	const scope = { workspaceId, workspacePath: project.repoPath };
	for (const s of live(workspaceId)) if (s.startedAt !== null || !sessions[s.taskId]) sessions[s.taskId] = s;
	const allCards = board.columns.flatMap((column) => column.cards).filter((c) => !isTaskCardMovedOutToPeerInstance(c));
	const cards = allCards.filter((card) => matchesTaskFilter(card.id, query.taskFilter));
	const current = new Set<string>();
	const jobs: SessionJob[] = [];
	const allowed = new Set<string>();
	const gaps = new Set<string>();
	const missing = new Map<string, number>();
	const report = (reason: string) => missing.set(reason, (missing.get(reason) ?? 0) + 1);
	let indexed = 0;
	const include = (owner: string, complete: boolean) => {
		allowed.add(owner);
		if (complete) indexed++;
		else report("读取不完整");
	};
	const titles = new Map<string, string>();
	const byCard = new Map<string, RuntimeTaskSessionSummary[]>();
	for (const summary of Object.values(sessions)) {
		if (isNeverStartedPlaceholderTaskSessionSummary(summary)) continue;
		const id = summary.taskConversationSessionMetadata?.workspaceTaskId ?? summary.taskId;
		if (!doesConversationSessionBelongToTask(summary, id)) continue;
		const owned = byCard.get(id) ?? [];
		owned.push(summary);
		byCard.set(id, owned);
	}
	for (const card of allCards) {
		signal?.throwIfAborted();
		const owned = byCard.get(card.id) ?? [];
		const key = JSON.stringify([card.id, card.createdAt]);
		// 全量清理已删除或换代的来源，但只读所选卡的会话，其他缓存不参与本次检索。
		current.add(key);
		const selected = matchesTaskFilter(card.id, query.taskFilter);
		if (selected) {
			titles.set(card.id, safeSlice(safeText(card.title ?? ""), 0, 120));
			const texts = [card.id, card.title, card.taskSubtitle, card.taskDescription, card.prompt].filter(
				(t): t is string => Boolean(t),
			);
			const progress = owned.flatMap((s) => resolveAgentWorkProgressEntriesForDisplay(s));
			const hash = createHash("sha256")
				.update(JSON.stringify([texts, progress, card.updatedAt]))
				.digest("hex");
			if (index.revisions.get(key) !== hash) {
				// 标题、正文与进展可能分别携带主题和读数，拆成独立段落之前联合检查。
				const fields = [
					...texts.map((text) => ({
						kind: "overview" as const,
						messageId: null,
						timestamp: card.updatedAt,
						text,
					})),
					...progress.map((entry) => ({
						kind: "overview" as const,
						messageId: entry.progressEntryId,
						timestamp: entry.updatedAt,
						text: entry.progressText,
					})),
				];
				const safe = retainSafeFields(fields.map((field) => field.text));
				index.replace(
					key,
					card,
					null,
					fields.filter((_, i) => Boolean(safe[i])),
					hash,
				);
			}
			allowed.add(key);
		}
		for (const summary of owned) {
			const owner = createHash("sha256")
				.update(
					JSON.stringify([
						card.id,
						card.createdAt,
						summary.taskId,
						summary.agentId,
						summary.agentNativeConversationSessionIdentity,
						summary.workspacePath,
						summary.taskConversationSessionMetadata?.workspaceTaskId,
						scope.workspacePath,
					]),
				)
				.digest("hex");
			current.add(owner);
			if (!selected) continue;
			const facets = resolveSessionFacets(summary);
			jobs.push({
				owner,
				card,
				summary,
				inProgress: facets.turnOwner === "agent" || isAgentAwaitingModalUserDecision(facets),
			});
		}
	}
	for (const key of index.revisions.keys())
		if (!current.has(key)) {
			index.remove(key);
			sources.delete(key);
		}
	// 先核验已收录的来源，再分配剩余时间给冷会话，避免后一轮超时抹掉前一轮的命中。
	const verify = pLimit(8);
	await Promise.all(
		jobs.map((job) => {
			const cached = sources.get(job.owner);
			if (!cached || (cached.conditionalTurn !== null && cached.conditionalTurn !== job.inProgress))
				return undefined;
			return verify(async () => {
				if (isClosed() || signal?.aborted || Date.now() >= deadline) return;
				if (await canReuseFiles(workspaceId, job, cached).catch(() => false)) include(job.owner, cached.complete);
			});
		}),
	);
	let reusedSessions = allowed.size - cards.length;
	let pendingSessions = 0;
	for (const owner of cache.deferred) if (!current.has(owner) || allowed.has(owner)) cache.deferred.delete(owner);
	const deferredOrder = new Map(Array.from(cache.deferred, (owner, i) => [owner, i + 1]));
	const remaining = jobs.filter((job) => !allowed.has(job.owner));
	remaining.sort(
		(a, b) =>
			(deferredOrder.get(a.owner) ?? 0) - (deferredOrder.get(b.owner) ?? 0) ||
			Number(sources.has(b.owner)) - Number(sources.has(a.owner)) ||
			b.summary.updatedAt - a.summary.updatedAt,
	);
	for (const [i, job] of remaining.entries()) {
		signal?.throwIfAborted();
		if (isClosed() || Date.now() >= deadline) {
			gaps.add(INDEX_PENDING);
			pendingSessions = remaining.length - i;
			break;
		}
		try {
			const result = await refreshSession(cache, scope, job, sessions, query.includeToolOutput, deadline, signal);
			cache.deferred.delete(job.owner);
			if (result === INDEX_PENDING) {
				// 不保存半读原文。超时的来源移到队尾，多个慢会话也不会轮流抢占队首。
				cache.deferred.add(job.owner);
				pendingSessions = remaining.length - i;
				gaps.add(INDEX_PENDING);
				break;
			}
			if (typeof result === "string") report(result);
			else {
				include(job.owner, result.complete);
				if (result.reused) reusedSessions++;
			}
		} catch {
			signal?.throwIfAborted();
			report("会话读取失败");
		}
		await setImmediate();
	}
	for (const [reason, count] of missing) gaps.add(`${reason} × ${count}`);
	signal?.throwIfAborted();
	const result = {
		cards: cards.length,
		sessions: jobs.length,
		indexed,
		reusedSessions,
		pendingSessions,
		gaps: [...gaps],
		notices: jobs.some((j) => j.summary.agentId === "codex") ? ["Codex 转录可能缺少计划与工具审批记录"] : undefined,
		hits: index.find(query, allowed).map((hit) => ({ ...hit, title: titles.get(hit.taskId) ?? "" })),
	};
	if (!cards.length) return result;
	return await mergeWorkspaceDecisions(workspaceId, allCards, sessions, query, result, deadline, readDecisions);
}

export function createWorkspaceEvidenceSearch(live: (workspaceId: string) => RuntimeTaskSessionSummary[]) {
	// 默认索引 15 分钟、含工具输出 5 分钟。额外保留少数近期单项目查询，批量查询不占用额外名额。
	const caches = new Map<string, WorkspaceCache>();
	const retained = new Map<WorkspaceCache, number>();
	let closed = false;
	function scheduleExpiry(cache: WorkspaceCache) {
		if (closed || cache.requests) return;
		clearTimeout(cache.idle);
		cache.idle = setTimeout(
			() => {
				if (cache.requests || closed || caches.get(cache.key) !== cache) return;
				retained.delete(cache);
				caches.delete(cache.key);
				cache.index.close();
			},
			Math.max(0, Math.max(cache.idleUntil, cache.keepUntil) - Date.now()),
		);
		cache.idle.unref();
	}

	function adjustRetention(cache: WorkspaceCache) {
		if (!cache.keepUntil) return;
		let bytes = Number.POSITIVE_INFINITY;
		try {
			bytes = cache.index.sizeBytes;
		} catch {
			// 读取空间统计失败时只使用普通空闲期。
		}
		if (bytes > MAX_RETAINED_BYTES || !Number.isFinite(bytes) || cache.keepUntil <= Date.now()) {
			retained.delete(cache);
			cache.keepUntil = 0;
			return;
		}
		retained.set(cache, bytes);
		let total = [...retained.values()].reduce((sum, value) => sum + value, 0);
		for (const [other, size] of retained) {
			if (retained.size <= MAX_RETAINED_PROJECTS && total <= MAX_RETAINED_BYTES) break;
			retained.delete(other);
			other.keepUntil = 0;
			total -= size;
			scheduleExpiry(other);
		}
	}
	const search = (
		workspaceId: string,
		query: EvidenceQuery,
		deadline = Date.now() + 45_000,
		signal?: AbortSignal,
		context?: EvidenceSearchContext,
	): Promise<WorkspaceEvidence> => {
		if (closed) return Promise.reject(new Error("会话证据检索已关闭"));
		const key = JSON.stringify([workspaceId, query.includeToolOutput]);
		const cache: WorkspaceCache = caches.get(key) ?? {
			key,
			idleUntil: 0,
			keepUntil: 0,
			requests: 0,
			index: new TaskEvidenceIndex(true),
			sources: new Map<string, VerifiedSource>(),
			deferred: new Set<string>(),
			serialize: pLimit(1),
		};
		caches.set(key, cache);
		clearTimeout(cache.idle);
		cache.requests++;
		return cache
			.serialize(async () => {
				if (closed) throw new Error("会话证据检索已关闭");
				const result = await searchWorkspace(
					cache,
					live,
					workspaceId,
					query,
					Math.min(deadline, Date.now() + 45_000),
					() => closed,
					signal,
					context?.readDecisions,
				);
				if (
					context?.retain &&
					!query.includeToolOutput &&
					!query.taskFilter &&
					result.indexed > 0 &&
					!closed &&
					!signal?.aborted
				) {
					retained.delete(cache);
					cache.keepUntil = Date.now() + 2 * 60 * 60_000;
				}
				return result;
			})
			.finally(() => {
				cache.requests--;
				if (closed || cache.requests) return;
				cache.idleUntil = Date.now() + (query.includeToolOutput ? 5 : 15) * 60_000;
				adjustRetention(cache);
				scheduleExpiry(cache);
			});
	};
	let closing: Promise<void> | undefined;
	search.close = () => {
		closed = true;
		retained.clear();
		for (const cache of caches.values()) clearTimeout(cache.idle);
		closing ??= Promise.all([...caches.values()].map((cache) => cache.serialize(() => cache.index.close()))).then(
			() => caches.clear(),
		);
		return closing;
	};
	return search;
}
