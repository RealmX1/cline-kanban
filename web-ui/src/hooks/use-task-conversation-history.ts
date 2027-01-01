import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	buildTaskConversationHistoryClientCacheKey,
	getTaskConversationHistoryClientCacheEntry,
	purgeTaskConversationHistoryClientCacheForPeerInstance,
	setTaskConversationHistoryClientCacheEntry,
} from "@/runtime/task-conversation-history-client-cache";
import {
	fetchTaskConversationHistoryMessageBodies,
	fetchTaskConversationHistoryPage,
	readCachedTaskConversationHistory,
} from "@/runtime/task-conversation-history-query";
import type {
	RuntimeTaskChatMessage,
	RuntimeTaskConversationHistoryBodyLocator,
	RuntimeTaskConversationHistoryDetailLevel,
	RuntimeTaskConversationHistoryMessageBodyItem,
	RuntimeTaskConversationHistoryPageRequest,
	RuntimeTaskConversationHistoryPageResponse,
} from "@/runtime/types";
import { isAbortError } from "@/utils/is-abort-error";

const NON_RETRYABLE_STABLE_SNAPSHOT_HISTORY_ERROR_CODES = new Set([
	"GATEWAY_TIMEOUT",
	"TIMEOUT",
	"UNAUTHORIZED",
	"FORBIDDEN",
	"PRECONDITION_FAILED",
	"NOT_FOUND",
	"BAD_REQUEST",
]);

function shouldRetryStableSnapshotHistoryReadError(error: unknown): boolean {
	if (isAbortError(error)) {
		return false;
	}
	if (typeof error === "object" && error !== null) {
		const data = (error as { data?: unknown }).data;
		if (typeof data === "object" && data !== null && typeof (data as { code?: unknown }).code === "string") {
			if (NON_RETRYABLE_STABLE_SNAPSHOT_HISTORY_ERROR_CODES.has((data as { code: string }).code)) {
				return false;
			}
		}
	}
	return true;
}

const nativeHistoryScanPollMilliseconds = 2_000;
// 前台为两轮目录扫描预留自动重查时间，其他会话排队仍可能更久。
const maximumNativeHistoryScanRetries = Math.ceil(
	(90_000 * 2 + nativeHistoryScanPollMilliseconds) / nativeHistoryScanPollMilliseconds,
);
const OFFLINE_DOWNLOAD_MAX_LOCATORS_PER_BATCH = 80;
const OFFLINE_DOWNLOAD_MAX_ESTIMATED_BYTES_PER_BATCH = 1.5 * 1024 * 1024;

export type TaskConversationHistoryCacheSource = "none" | "memory_l1" | "disk_l2" | "live";
export type TaskConversationHistoryCacheFallbackMode = "live" | "offline_cache";

export interface TaskConversationHistoryOfflineDownloadState {
	status: "idle" | "fetching_skeleton" | "fetching_bodies" | "completed" | "cancelled" | "error";
	completedBodies: number;
	totalBodies: number;
	downloadedBytes: number;
	estimatedTotalBytes: number;
	error: string | null;
}

export interface TaskConversationHistoryDeferredSummary {
	remainingCount: number;
	estimatedRemainingBytes: number;
	hasOlderPages: boolean;
	isFullyCached: boolean;
}

interface TaskConversationHistoryReadState {
	identity: string;
	snapshotLineageId: number;
	page: RuntimeTaskConversationHistoryPageResponse | null;
	isLoading: boolean;
	isRefreshing: boolean;
	error: string | null;
	cacheSource: TaskConversationHistoryCacheSource;
	cacheFallbackMode: TaskConversationHistoryCacheFallbackMode;
	capturedAtEpochMs: number | null;
	lastSyncedAtEpochMs: number | null;
	snapshotHeadCursor: string | null;
	cachedDeferredBodyCount: number;
}

function isUnauthorizedTrpcError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const record = error as {
		code?: unknown;
		data?: { code?: unknown; httpStatus?: unknown };
		shape?: { data?: { code?: unknown; httpStatus?: unknown } };
	};
	return (
		record.code === "UNAUTHORIZED" ||
		record.data?.code === "UNAUTHORIZED" ||
		record.data?.httpStatus === 401 ||
		record.shape?.data?.code === "UNAUTHORIZED" ||
		record.shape?.data?.httpStatus === 401
	);
}

function utf8ByteLength(text: string): number {
	return new TextEncoder().encode(text).byteLength;
}

/** 旧端的普通 user 角色曾默认被标为键入。实时响应、离线下载和旧缓存均不能沿用这个高置信结论。 */
function normalizeLegacyPage(
	page: RuntimeTaskConversationHistoryPageResponse,
): RuntimeTaskConversationHistoryPageResponse {
	if (page.provenanceRevision) return page;
	const messages = page.messages.map((message): RuntimeTaskChatMessage => {
		if (message.role !== "user" || message.meta?.provenance || message.meta?.messageAuthorship !== "human_typed")
			return message;
		return {
			...message,
			meta: {
				...message.meta,
				messageAuthorship: null,
				provenance: { author: "unknown", initiator: "unknown", method: "native", evidence: "missing" },
			},
		};
	});
	return { ...page, messages };
}

function isCompatibleMessageOverlap(existing: RuntimeTaskChatMessage, incoming: RuntimeTaskChatMessage): boolean {
	if (existing.id !== incoming.id || existing.role !== incoming.role || existing.createdAt !== incoming.createdAt) {
		return false;
	}
	if ((existing.meta?.toolName ?? null) !== (incoming.meta?.toolName ?? null)) {
		return false;
	}
	if ((existing.meta?.contentSummary ?? null) !== (incoming.meta?.contentSummary ?? null)) {
		return false;
	}
	const existingDeferred = existing.meta?.deferredBody;
	const incomingDeferred = incoming.meta?.deferredBody;
	if (!existingDeferred && !incomingDeferred) {
		return existing.content === incoming.content;
	}
	const existingBytes = existingDeferred ? existingDeferred.byteLength : utf8ByteLength(existing.content);
	const incomingBytes = incomingDeferred ? incomingDeferred.byteLength : utf8ByteLength(incoming.content);
	return existingBytes === incomingBytes;
}

const IDLE_OFFLINE_DOWNLOAD_STATE: TaskConversationHistoryOfflineDownloadState = {
	status: "idle",
	completedBodies: 0,
	totalBodies: 0,
	downloadedBytes: 0,
	estimatedTotalBytes: 0,
	error: null,
};

function mergeMessagesByIdPreservingHydrated(
	older: readonly RuntimeTaskChatMessage[],
	newer: readonly RuntimeTaskChatMessage[],
): RuntimeTaskChatMessage[] {
	const merged: RuntimeTaskChatMessage[] = [];
	const indexById = new Map<string, number>();

	const upsert = (message: RuntimeTaskChatMessage) => {
		const existingIndex = indexById.get(message.id);
		if (existingIndex === undefined) {
			indexById.set(message.id, merged.length);
			merged.push(message);
			return;
		}
		const existing = merged[existingIndex];
		if (!existing) return;
		if (!existing.meta?.deferredBody && message.meta?.deferredBody) {
			return;
		}
		merged[existingIndex] = message;
	};

	for (const message of older) upsert(message);
	for (const message of newer) upsert(message);
	return merged;
}

function hydrateIncomingFromExisting(
	incoming: readonly RuntimeTaskChatMessage[],
	existingMessages: readonly RuntimeTaskChatMessage[],
	allowPreserveBodies: boolean,
): RuntimeTaskChatMessage[] {
	if (!allowPreserveBodies || existingMessages.length === 0) {
		return [...incoming];
	}
	const existingById = new Map<string, RuntimeTaskChatMessage>(existingMessages.map((msg) => [msg.id, msg]));
	return incoming.map((message) => {
		const deferred = message.meta?.deferredBody;
		if (!deferred) return message;
		const existing = existingById.get(message.id);
		if (!existing || existing.meta?.deferredBody) return message;
		if (
			existing.role !== message.role ||
			existing.createdAt !== message.createdAt ||
			(existing.meta?.toolName ?? null) !== (message.meta?.toolName ?? null) ||
			(existing.meta?.contentSummary ?? null) !== (message.meta?.contentSummary ?? null) ||
			utf8ByteLength(existing.content) !== deferred.byteLength
		) {
			return message;
		}
		const { deferredBody: _dropped, ...restMeta } = message.meta ?? {};
		return {
			...message,
			content: existing.content,
			meta: {
				...restMeta,
				...(existing.meta?.structuredToolCall ? { structuredToolCall: existing.meta.structuredToolCall } : {}),
			},
		};
	});
}

function applyHydratedBodiesToMessages(
	messages: readonly RuntimeTaskChatMessage[],
	bodies: readonly RuntimeTaskConversationHistoryMessageBodyItem[],
): { messages: RuntimeTaskChatMessage[]; newlyHydratedCount: number } {
	const validById = new Map<string, RuntimeTaskConversationHistoryMessageBodyItem>();
	for (const item of bodies) {
		if (!item.error) {
			validById.set(item.messageId, item);
		}
	}
	if (validById.size === 0) {
		return { messages: [...messages], newlyHydratedCount: 0 };
	}
	let newlyHydratedCount = 0;
	const updated = messages.map((message) => {
		const body = validById.get(message.id);
		if (!body) return message;
		if (message.meta?.deferredBody) {
			newlyHydratedCount += 1;
		}
		const { deferredBody: _removed, ...restMeta } = message.meta ?? {};
		return {
			...message,
			content: body.content,
			meta: {
				...restMeta,
				...(body.structuredToolCall ? { structuredToolCall: body.structuredToolCall } : {}),
			},
		};
	});
	return { messages: updated, newlyHydratedCount };
}

function createInitialState(
	identity: string,
	cacheKey: string | null,
	offlineOnly: boolean,
	enabled = true,
): TaskConversationHistoryReadState {
	if (!enabled) {
		return {
			identity,
			snapshotLineageId: 0,
			page: null,
			isLoading: false,
			isRefreshing: false,
			error: null,
			cacheSource: "none",
			cacheFallbackMode: offlineOnly ? "offline_cache" : "live",
			capturedAtEpochMs: null,
			lastSyncedAtEpochMs: null,
			snapshotHeadCursor: null,
			cachedDeferredBodyCount: 0,
		};
	}
	const cached = cacheKey ? getTaskConversationHistoryClientCacheEntry(cacheKey) : null;
	if (cached) {
		return {
			identity,
			snapshotLineageId: 0,
			page: normalizeLegacyPage(cached.page),
			isLoading: false,
			isRefreshing: !offlineOnly,
			error: null,
			cacheSource: "memory_l1",
			cacheFallbackMode: offlineOnly ? "offline_cache" : "live",
			capturedAtEpochMs: cached.capturedAtEpochMs,
			lastSyncedAtEpochMs: cached.lastSyncedAtEpochMs,
			snapshotHeadCursor: cached.snapshotHeadCursor,
			cachedDeferredBodyCount: cached.cachedDeferredBodyCount,
		};
	}
	return {
		identity,
		snapshotLineageId: 0,
		page: null,
		isLoading: true,
		isRefreshing: false,
		error: null,
		cacheSource: "none",
		cacheFallbackMode: offlineOnly ? "offline_cache" : "live",
		capturedAtEpochMs: null,
		lastSyncedAtEpochMs: null,
		snapshotHeadCursor: null,
		cachedDeferredBodyCount: 0,
	};
}

function buildBatchLocatorChunks(messages: readonly RuntimeTaskChatMessage[]): Array<{
	locators: RuntimeTaskConversationHistoryBodyLocator[];
	byteLengthByMessageId: Map<string, number>;
	estimatedBytes: number;
}> {
	const chunks: Array<{
		locators: RuntimeTaskConversationHistoryBodyLocator[];
		byteLengthByMessageId: Map<string, number>;
		estimatedBytes: number;
	}> = [];
	let currentLocators: RuntimeTaskConversationHistoryBodyLocator[] = [];
	let currentByteLengths = new Map<string, number>();
	let currentBytes = 0;

	for (const message of messages) {
		const deferred = message.meta?.deferredBody;
		if (!deferred) continue;
		const itemBytes = deferred.byteLength;
		// 刻意保留的前向推进不变量：单条 >1.5 MiB 正文仍作为单条批次发出（currentLocators.length > 0 才切分），
		// 避免整批卡死；单条上限仍由服务端 MAXIMUM_TRANSCRIPT_RECORD_BYTES (8 MiB) 保护。
		if (
			currentLocators.length > 0 &&
			(currentLocators.length >= OFFLINE_DOWNLOAD_MAX_LOCATORS_PER_BATCH ||
				currentBytes + itemBytes > OFFLINE_DOWNLOAD_MAX_ESTIMATED_BYTES_PER_BATCH)
		) {
			chunks.push({
				locators: currentLocators,
				byteLengthByMessageId: currentByteLengths,
				estimatedBytes: currentBytes,
			});
			currentLocators = [];
			currentByteLengths = new Map<string, number>();
			currentBytes = 0;
		}
		currentLocators.push(deferred.locator);
		currentByteLengths.set(deferred.locator.messageId, itemBytes);
		currentBytes += itemBytes;
	}
	if (currentLocators.length > 0) {
		chunks.push({
			locators: currentLocators,
			byteLengthByMessageId: currentByteLengths,
			estimatedBytes: currentBytes,
		});
	}
	return chunks;
}

export function useTaskConversationHistory(input: {
	workspaceId: string | null;
	workspaceTaskId: string;
	taskConversationSessionId: string;
	transcriptReadConsistency?: RuntimeTaskConversationHistoryPageRequest["transcriptReadConsistency"];
	detailLevel?: RuntimeTaskConversationHistoryDetailLevel;
	primaryMessageLimit?: number;
	nativeTranscriptBindingKey?: string;
	taskIncarnationCreatedAtEpochMs?: number | null;
	offlineOnly?: boolean;
	enabled?: boolean;
}) {
	const offlineOnly = input.offlineOnly ?? false;
	const enabled = input.enabled ?? true;
	const identity = JSON.stringify([
		input.workspaceId,
		input.workspaceTaskId,
		input.taskConversationSessionId,
		input.taskIncarnationCreatedAtEpochMs ?? null,
		input.transcriptReadConsistency,
		input.detailLevel ?? null,
		input.primaryMessageLimit ?? null,
		offlineOnly,
	]);
	const cacheKey = input.workspaceId
		? buildTaskConversationHistoryClientCacheKey(
				input.workspaceId,
				input.workspaceTaskId,
				input.taskConversationSessionId,
				input.taskIncarnationCreatedAtEpochMs ?? null,
			)
		: null;
	const identityRef = useRef(identity);
	identityRef.current = identity;
	const requestGenerationRef = useRef(0);
	const inFlightRef = useRef(false);
	const requestAbortRef = useRef<AbortController | null>(null);
	const l2BootstrapAbortRef = useRef<AbortController | null>(null);
	const bodyAbortControllersRef = useRef<Set<AbortController>>(new Set());
	const offlineDownloadAbortRef = useRef<AbortController | null>(null);
	const inFlightBodyMessageIdsRef = useRef<Set<string>>(new Set());
	const bindingKeyRef = useRef(input.nativeTranscriptBindingKey);
	bindingKeyRef.current = input.nativeTranscriptBindingKey;
	const lastAttemptedBindingKeyRef = useRef(input.nativeTranscriptBindingKey);
	const pendingNativeHistoryScanReadRef = useRef<{ cursor: string | null; preserveLoadedHistory: boolean } | null>(
		null,
	);

	const [state, setState] = useState<TaskConversationHistoryReadState>(() =>
		createInitialState(identity, cacheKey, offlineOnly, enabled),
	);
	const stateRef = useRef(state);
	stateRef.current = state;

	const [loadingBodyMessageIds, setLoadingBodyMessageIds] = useState<ReadonlySet<string>>(() => new Set());
	const [bodyErrorByMessageId, setBodyErrorByMessageId] = useState<ReadonlyMap<string, string>>(() => new Map());
	const [offlineDownloadState, setOfflineDownloadState] =
		useState<TaskConversationHistoryOfflineDownloadState>(IDLE_OFFLINE_DOWNLOAD_STATE);

	const persistStateToL1 = useCallback(
		(nextState: TaskConversationHistoryReadState) => {
			if (!cacheKey || !input.workspaceId || !nextState.page || nextState.page.availability === "unavailable") {
				return;
			}
			const existing = getTaskConversationHistoryClientCacheEntry(cacheKey);
			setTaskConversationHistoryClientCacheEntry(cacheKey, {
				workspaceId: input.workspaceId,
				workspaceTaskId: input.workspaceTaskId,
				taskConversationSessionId: input.taskConversationSessionId,
				page: nextState.page,
				snapshotHeadCursor: nextState.snapshotHeadCursor,
				capturedAtEpochMs: nextState.capturedAtEpochMs ?? Date.now(),
				lastSyncedAtEpochMs: nextState.lastSyncedAtEpochMs ?? Date.now(),
				cachedDeferredBodyCount: nextState.cachedDeferredBodyCount,
				scrollTop: existing?.scrollTop ?? null,
				expandedGroupKeys: existing?.expandedGroupKeys ?? [],
				expandedItemIds: existing?.expandedItemIds ?? [],
			});
		},
		[cacheKey, input.taskConversationSessionId, input.workspaceId, input.workspaceTaskId],
	);

	const abortAllInFlightBodyRequests = useCallback(() => {
		for (const controller of bodyAbortControllersRef.current) {
			controller.abort();
		}
		bodyAbortControllersRef.current.clear();
		inFlightBodyMessageIdsRef.current.clear();
		setLoadingBodyMessageIds(new Set());
	}, []);

	const handlePeerAccessUnauthorizedError = useCallback(
		(error: unknown) => {
			// 中止所有在途分页、L2 启动读、正文与离线下载请求并推进代次，防止撤权前发出的迟到响应写回 UI 与 L1。
			requestGenerationRef.current += 1;
			requestAbortRef.current?.abort();
			requestAbortRef.current = null;
			l2BootstrapAbortRef.current?.abort();
			l2BootstrapAbortRef.current = null;
			inFlightRef.current = false;
			pendingNativeHistoryScanReadRef.current = null;
			abortAllInFlightBodyRequests();
			offlineDownloadAbortRef.current?.abort();
			offlineDownloadAbortRef.current = null;
			if (input.workspaceId) {
				const peerTarget = parsePeerKanbanInstanceQualifiedWorkspaceId(input.workspaceId);
				if (peerTarget) {
					purgeTaskConversationHistoryClientCacheForPeerInstance(peerTarget.persistentKanbanInstanceId);
				}
			}
			const message = error instanceof Error ? error.message : "对端实例访问凭证已失效，已清除本机缓存。";
			setBodyErrorByMessageId(new Map());
			setOfflineDownloadState({
				...IDLE_OFFLINE_DOWNLOAD_STATE,
				status: "error",
				error: message,
			});
			setState((current) => ({
				identity,
				snapshotLineageId: current.snapshotLineageId + 1,
				page: null,
				isLoading: false,
				isRefreshing: false,
				error: message,
				cacheSource: "none",
				cacheFallbackMode: "live",
				capturedAtEpochMs: null,
				lastSyncedAtEpochMs: null,
				snapshotHeadCursor: null,
				cachedDeferredBodyCount: 0,
			}));
		},
		[abortAllInFlightBodyRequests, identity, input.workspaceId],
	);

	const supportsStableSnapshotCursor =
		input.transcriptReadConsistency === "stable_snapshot" || input.detailLevel === "skeleton";

	const buildPageRequestPayload = useCallback(
		(cursor: string | null, afterSnapshotCursor?: string | null): RuntimeTaskConversationHistoryPageRequest => ({
			workspaceTaskId: input.workspaceTaskId,
			taskConversationSessionId: input.taskConversationSessionId,
			cursor,
			...(input.transcriptReadConsistency ? { transcriptReadConsistency: input.transcriptReadConsistency } : {}),
			...(input.detailLevel ? { detailLevel: input.detailLevel } : {}),
			...(input.primaryMessageLimit !== undefined ? { primaryMessageLimit: input.primaryMessageLimit } : {}),
			...(afterSnapshotCursor ? { afterSnapshotCursor } : {}),
		}),
		[
			input.detailLevel,
			input.primaryMessageLimit,
			input.taskConversationSessionId,
			input.transcriptReadConsistency,
			input.workspaceTaskId,
		],
	);

	const read = useCallback(
		async (
			cursor: string | null,
			preserveLoadedHistory = false,
			options: { afterSnapshotCursor?: string | null; backgroundRefresh?: boolean } = {},
		) => {
			pendingNativeHistoryScanReadRef.current = { cursor, preserveLoadedHistory };
			requestAbortRef.current?.abort();
			const controller = new AbortController();
			requestAbortRef.current = controller;
			const generation = ++requestGenerationRef.current;
			const isCurrentRequest = () =>
				!controller.signal.aborted &&
				identityRef.current === identity &&
				requestGenerationRef.current === generation;
			lastAttemptedBindingKeyRef.current = bindingKeyRef.current;
			inFlightRef.current = true;
			setState((current) => {
				const sameIdentity = current.identity === identity;
				const hasExistingPage = sameIdentity && current.page !== null;
				return {
					...current,
					identity,
					page: sameIdentity ? current.page : null,
					isLoading: !hasExistingPage && !options.backgroundRefresh,
					isRefreshing: hasExistingPage || Boolean(options.backgroundRefresh),
					error: null,
				};
			});
			try {
				if (!input.workspaceId) throw new Error("尚未选择项目，无法读取会话历史。");
				let page: RuntimeTaskConversationHistoryPageResponse | null = null;
				const maximumRetries = input.transcriptReadConsistency === "stable_snapshot" ? 2 : 0;
				const requestPayload = buildPageRequestPayload(
					cursor,
					cursor ? null : (options.afterSnapshotCursor ?? null),
				);
				for (let attempt = 0; attempt <= maximumRetries; attempt++) {
					try {
						page = await fetchTaskConversationHistoryPage(input.workspaceId, requestPayload, {
							signal: controller.signal,
						});
						if (!isCurrentRequest()) return false;
						if (
							page.availability !== "unavailable" ||
							page.unavailabilityReason !== "source_unavailable" ||
							attempt === maximumRetries
						)
							break;
					} catch (error) {
						if (!isCurrentRequest()) return false;
						if (
							isUnauthorizedTrpcError(error) ||
							attempt === maximumRetries ||
							!shouldRetryStableSnapshotHistoryReadError(error)
						)
							throw error;
					}
					await new Promise<void>((resolve) => {
						const complete = () => {
							controller.signal.removeEventListener("abort", cancel);
							resolve();
						};
						const timer = window.setTimeout(complete, 250 * (attempt + 1));
						const cancel = () => {
							window.clearTimeout(timer);
							complete();
						};
						controller.signal.addEventListener("abort", cancel, { once: true });
					});
					if (!isCurrentRequest()) return false;
				}
				if (!page || !isCurrentRequest()) return false;
				// 跨版本对端可能未识别旧游标。只重读一次最新完整页，绝不把两代来源信息拼到一起。
				const requestedBase = stateRef.current.identity === identity ? stateRef.current.page : null;
				if (
					requestedBase &&
					page.availability !== "unavailable" &&
					(cursor || page.deltaMode === "unchanged" || page.deltaMode === "incremental_append") &&
					requestedBase.provenanceRevision !== page.provenanceRevision
				) {
					const fresh = await fetchTaskConversationHistoryPage(input.workspaceId, buildPageRequestPayload(null), {
						signal: controller.signal,
					});
					if (!isCurrentRequest()) return false;
					if (fresh.deltaMode === "incremental_append" || fresh.deltaMode === "unchanged")
						throw new Error("消息来源已变化，请刷新历史。");
					page = { ...fresh, deltaMode: "reset_required" };
				}
				const receivedPage = normalizeLegacyPage(page);
				if (receivedPage.nativeHistoryLookup?.status !== "scanning") pendingNativeHistoryScanReadRef.current = null;
				const now = Date.now();
				setState((current) => {
					const sameIdentity = current.identity === identity;
					const basePage = sameIdentity ? current.page : null;
					if (receivedPage.availability === "unavailable" && basePage?.messages.length) {
						return {
							...current,
							isLoading: false,
							isRefreshing: false,
							error: receivedPage.nativeHistoryLookup?.status === "scanning" ? null : receivedPage.notice,
							page: { ...basePage, nativeHistoryLookup: receivedPage.nativeHistoryLookup },
						};
					}
					const loadedReadOnlySourceChanged =
						receivedPage.nativeHistorySource === "verified_read_only" &&
						basePage?.nativeHistorySource === "verified_read_only";
					if (
						preserveLoadedHistory &&
						basePage?.messages.length &&
						(receivedPage.nativeHistorySource !== basePage.nativeHistorySource || loadedReadOnlySourceChanged)
					) {
						return {
							...current,
							page: { ...basePage, nativeHistoryLookup: receivedPage.nativeHistoryLookup },
							isLoading: false,
							isRefreshing: false,
							error: "历史读取来源已切换，已保留当前页面。刷新后可读取新的权威来源。",
						};
					}

					let nextPage: RuntimeTaskConversationHistoryPageResponse;
					let nextSnapshotLineageId = sameIdentity ? current.snapshotLineageId : 0;
					let nextSnapshotHeadCursor =
						receivedPage.snapshotHeadCursor !== undefined
							? (receivedPage.snapshotHeadCursor ?? null)
							: (basePage?.snapshotHeadCursor ?? current.snapshotHeadCursor);
					let nextCapturedAt = current.capturedAtEpochMs ?? now;

					if (receivedPage.deltaMode === "unchanged" && basePage) {
						nextPage = {
							...basePage,
							snapshotHeadCursor: nextSnapshotHeadCursor,
							notice: receivedPage.notice ?? basePage.notice,
						};
					} else if (receivedPage.deltaMode === "incremental_append" && basePage) {
						const hydratedDelta = hydrateIncomingFromExisting(receivedPage.messages, basePage.messages, true);
						nextPage = {
							...basePage,
							availability:
								receivedPage.availability === "partially_available" ||
								basePage.availability === "partially_available"
									? "partially_available"
									: receivedPage.availability,
							messages: mergeMessagesByIdPreservingHydrated(basePage.messages, hydratedDelta),
							notice: receivedPage.notice ?? basePage.notice,
							snapshotHeadCursor: nextSnapshotHeadCursor,
							deltaMode: receivedPage.deltaMode,
							detailLevel: receivedPage.detailLevel ?? basePage.detailLevel,
						};
						nextCapturedAt = now;
					} else if (cursor && basePage && receivedPage.deltaMode !== "reset_required") {
						const hydratedOlder = hydrateIncomingFromExisting(receivedPage.messages, basePage.messages, true);
						nextPage = {
							...receivedPage,
							messages: mergeMessagesByIdPreservingHydrated(hydratedOlder, basePage.messages),
							availability:
								receivedPage.availability === "partially_available" ||
								basePage.availability === "partially_available"
									? "partially_available"
									: receivedPage.availability,
							notice: receivedPage.notice ?? basePage.notice,
							snapshotHeadCursor: basePage.snapshotHeadCursor ?? receivedPage.snapshotHeadCursor,
						};
						nextSnapshotHeadCursor = nextPage.snapshotHeadCursor ?? current.snapshotHeadCursor;
					} else {
						const isReset = receivedPage.deltaMode === "reset_required";
						const firstIncoming = receivedPage.messages[0];
						const overlapIndex =
							!isReset && basePage && firstIncoming
								? basePage.messages.findIndex((msg) => isCompatibleMessageOverlap(msg, firstIncoming))
								: -1;
						const canReuseExisting =
							!isReset && overlapIndex >= 0 && basePage?.provenanceRevision === receivedPage.provenanceRevision;
						const hydratedFresh = hydrateIncomingFromExisting(
							receivedPage.messages,
							basePage?.messages ?? [],
							canReuseExisting,
						);
						const canPreserveOlderPrefixAndCursor =
							canReuseExisting &&
							basePage !== null &&
							overlapIndex > 0 &&
							(basePage.nextCursor === null ||
								Boolean(receivedPage.snapshotHeadCursor) ||
								(receivedPage.nextCursor === basePage.nextCursor &&
									basePage.messages.length - overlapIndex === receivedPage.messages.length));
						if (canPreserveOlderPrefixAndCursor && basePage) {
							// 仅在旧页游标仍有效（已到底部 nextCursor=null、带稳定 snapshotHeadCursor，或无新增尾消息）时保留已缓更早页。
							const olderPrefix = basePage.messages.slice(0, overlapIndex);
							nextPage = {
								...receivedPage,
								messages: [...olderPrefix, ...hydratedFresh],
								nextCursor: basePage.nextCursor,
								availability:
									receivedPage.availability === "partially_available" ||
									basePage.availability === "partially_available"
										? "partially_available"
										: receivedPage.availability,
								notice: receivedPage.notice ?? basePage.notice,
							};
						} else {
							if (isReset || (basePage !== null && !canReuseExisting)) {
								nextSnapshotLineageId += 1;
							}
							nextPage = {
								...receivedPage,
								messages: hydratedFresh,
							};
						}
						nextSnapshotHeadCursor = receivedPage.snapshotHeadCursor ?? null;
						nextCapturedAt = now;
					}

					const nextState: TaskConversationHistoryReadState = {
						identity,
						snapshotLineageId: nextSnapshotLineageId,
						page: nextPage,
						isLoading: false,
						isRefreshing: false,
						error: null,
						cacheSource: "live",
						cacheFallbackMode: "live",
						capturedAtEpochMs: nextCapturedAt,
						lastSyncedAtEpochMs: now,
						snapshotHeadCursor: nextSnapshotHeadCursor,
						cachedDeferredBodyCount:
							sameIdentity && nextSnapshotLineageId === current.snapshotLineageId
								? current.cachedDeferredBodyCount
								: 0,
					};
					persistStateToL1(nextState);
					return nextState;
				});
				return receivedPage.availability !== "unavailable";
			} catch (error) {
				if (!isCurrentRequest()) return false;
				if (isUnauthorizedTrpcError(error)) {
					handlePeerAccessUnauthorizedError(error);
					return false;
				}
				setState((current) => {
					const hasCachedPage = current.identity === identity && current.page !== null;
					return {
						...current,
						isLoading: false,
						isRefreshing: false,
						cacheFallbackMode: hasCachedPage ? "offline_cache" : current.cacheFallbackMode,
						error: error instanceof Error ? error.message : "会话历史读取失败。",
					};
				});
				return false;
			} finally {
				if (identityRef.current === identity && requestGenerationRef.current === generation)
					inFlightRef.current = false;
			}
		},
		[
			buildPageRequestPayload,
			handlePeerAccessUnauthorizedError,
			identity,
			input.transcriptReadConsistency,
			input.workspaceId,
			persistStateToL1,
		],
	);

	// Initial hydration (L1 -> L2 -> SWR upstream incremental sync)
	useEffect(() => {
		const initial = createInitialState(identity, cacheKey, offlineOnly, enabled);
		setState(initial);
		setLoadingBodyMessageIds(new Set());
		setBodyErrorByMessageId(new Map());
		setOfflineDownloadState(IDLE_OFFLINE_DOWNLOAD_STATE);
		inFlightBodyMessageIdsRef.current.clear();

		if (!enabled) {
			return;
		}

		let cancelled = false;
		const l2Abort = new AbortController();
		l2BootstrapAbortRef.current = l2Abort;
		const bootstrapGeneration = requestGenerationRef.current;

		const bootstrap = async () => {
			let effectiveSnapshotHeadCursor = initial.snapshotHeadCursor;
			let hasCachedData = initial.page !== null;

			if (!hasCachedData && input.workspaceId) {
				try {
					const readCached = readCachedTaskConversationHistory;
					if (typeof readCached === "function") {
						const cached = await readCached(
							{
								workspaceId: input.workspaceId,
								workspaceTaskId: input.workspaceTaskId,
								taskConversationSessionId: input.taskConversationSessionId,
								taskIncarnationCreatedAtEpochMs: input.taskIncarnationCreatedAtEpochMs ?? null,
							},
							l2Abort.signal,
						);
						if (
							cancelled ||
							l2Abort.signal.aborted ||
							identityRef.current !== identity ||
							requestGenerationRef.current !== bootstrapGeneration
						)
							return;
						if (cached && cached.availability !== "unavailable") {
							const l2Page = normalizeLegacyPage({
								availability: cached.availability,
								messages: cached.messages,
								nextCursor: cached.nextCursor,
								notice: cached.notice,
								nativeHistorySource: cached.nativeHistorySource,
								provenanceRevision: cached.provenanceRevision,
								snapshotHeadCursor: cached.snapshotHeadCursor,
							});
							const hydratedState: TaskConversationHistoryReadState = {
								identity,
								snapshotLineageId: 0,
								page: l2Page,
								isLoading: false,
								isRefreshing: !offlineOnly,
								error: null,
								cacheSource: "disk_l2",
								cacheFallbackMode: offlineOnly ? "offline_cache" : "live",
								capturedAtEpochMs: cached.capturedAtEpochMs,
								lastSyncedAtEpochMs: cached.lastSyncedAtEpochMs,
								snapshotHeadCursor: cached.snapshotHeadCursor,
								cachedDeferredBodyCount: cached.cachedDeferredBodyCount,
							};
							setState(hydratedState);
							persistStateToL1(hydratedState);
							effectiveSnapshotHeadCursor = cached.snapshotHeadCursor;
							hasCachedData = true;
						}
					}
				} catch {
					// L2 cache read errors must never block live history loading
				}
			}

			if (
				cancelled ||
				l2Abort.signal.aborted ||
				identityRef.current !== identity ||
				requestGenerationRef.current !== bootstrapGeneration
			)
				return;

			if (offlineOnly) {
				if (!hasCachedData) {
					setState({
						identity,
						snapshotLineageId: 0,
						page: {
							availability: "unavailable",
							messages: [],
							nextCursor: null,
							notice: "本机没有此会话的离线缓存。所属实例在线打开阅读一次后即可离线浏览。",
							unavailabilityReason: "source_unavailable",
						},
						isLoading: false,
						isRefreshing: false,
						error: null,
						cacheSource: "none",
						cacheFallbackMode: "offline_cache",
						capturedAtEpochMs: null,
						lastSyncedAtEpochMs: null,
						snapshotHeadCursor: null,
						cachedDeferredBodyCount: 0,
					});
				}
				return;
			}

			await read(null, false, {
				// 共享缓存可能来自骨架阅读器；文件未追加也不能用空正文满足完整页请求。
				afterSnapshotCursor:
					supportsStableSnapshotCursor && input.detailLevel !== "full" ? effectiveSnapshotHeadCursor : null,
				backgroundRefresh: hasCachedData,
			});
		};

		void bootstrap();

		return () => {
			cancelled = true;
			l2Abort.abort();
			if (l2BootstrapAbortRef.current === l2Abort) {
				l2BootstrapAbortRef.current = null;
			}
			requestAbortRef.current?.abort();
			abortAllInFlightBodyRequests();
			offlineDownloadAbortRef.current?.abort();
			requestGenerationRef.current++;
			inFlightRef.current = false;
		};
	}, [
		abortAllInFlightBodyRequests,
		cacheKey,
		enabled,
		identity,
		input.detailLevel,
		input.taskConversationSessionId,
		input.taskIncarnationCreatedAtEpochMs,
		input.workspaceId,
		input.workspaceTaskId,
		offlineOnly,
		persistStateToL1,
		read,
		supportsStableSnapshotCursor,
	]);

	const current = state.identity === identity ? state : createInitialState(identity, cacheKey, offlineOnly, enabled);

	useEffect(() => {
		if (!enabled || offlineOnly) return;
		if (
			!current.isLoading &&
			!current.isRefreshing &&
			(current.page?.unavailabilityReason === "binding_pending" ||
				current.page?.nativeHistorySource === "verified_read_only" ||
				current.page?.nativeHistoryLookup) &&
			lastAttemptedBindingKeyRef.current !== input.nativeTranscriptBindingKey
		)
			void read(null, Boolean(current.page?.messages.length));
	}, [
		current.isLoading,
		current.isRefreshing,
		current.page,
		enabled,
		input.nativeTranscriptBindingKey,
		offlineOnly,
		read,
	]);

	const nativeHistoryScanRetryRef = useRef({ identity, attempts: 0 });
	useEffect(() => {
		if (!enabled || offlineOnly) return;
		if (nativeHistoryScanRetryRef.current.identity !== identity) {
			nativeHistoryScanRetryRef.current = { identity, attempts: 0 };
		}
		if (current.isLoading || current.isRefreshing) return;
		if (current.page?.nativeHistoryLookup?.status !== "scanning") {
			nativeHistoryScanRetryRef.current.attempts = 0;
			return;
		}
		if (nativeHistoryScanRetryRef.current.attempts >= maximumNativeHistoryScanRetries) {
			setState((curr) => ({
				...curr,
				error: "自动重查已达到等待上限。后台扫描仍可能在运行，可以刷新后继续核对。",
			}));
			return;
		}
		const retry = window.setTimeout(() => {
			const pendingRead = pendingNativeHistoryScanReadRef.current;
			if (inFlightRef.current || !pendingRead) return;
			nativeHistoryScanRetryRef.current.attempts++;
			void read(pendingRead.cursor, pendingRead.preserveLoadedHistory);
		}, nativeHistoryScanPollMilliseconds);
		return () => window.clearTimeout(retry);
	}, [current.isLoading, current.isRefreshing, current.page, enabled, identity, offlineOnly, read]);

	const cursor = current.page?.nextCursor;
	const loadOlder = useCallback(async () => {
		if (enabled && cursor && !inFlightRef.current && !offlineOnly) {
			await read(cursor);
		}
	}, [cursor, enabled, offlineOnly, read]);

	const loadMessageBodies = useCallback(
		async (locators: readonly RuntimeTaskConversationHistoryBodyLocator[]): Promise<boolean> => {
			if (!input.workspaceId || locators.length === 0) return false;
			if (offlineOnly || stateRef.current.cacheFallbackMode === "offline_cache") {
				return false;
			}
			const snapshotHeadCursor = stateRef.current.snapshotHeadCursor;
			if (!snapshotHeadCursor) {
				setBodyErrorByMessageId((prev) => {
					const next = new Map(prev);
					for (const locator of locators) {
						next.set(locator.messageId, "当前快照不支持按需加载，请刷新到最新后重试。");
					}
					return next;
				});
				return false;
			}

			// Single-flight dedup per messageId (also deduplicate repeated locators within one call)
			const seenInCall = new Set<string>();
			const pendingLocators: RuntimeTaskConversationHistoryBodyLocator[] = [];
			for (const locator of locators) {
				if (seenInCall.has(locator.messageId) || inFlightBodyMessageIdsRef.current.has(locator.messageId)) {
					continue;
				}
				seenInCall.add(locator.messageId);
				pendingLocators.push(locator);
			}
			if (pendingLocators.length === 0) return true;

			for (const locator of pendingLocators) {
				inFlightBodyMessageIdsRef.current.add(locator.messageId);
			}
			setLoadingBodyMessageIds(new Set(inFlightBodyMessageIdsRef.current));
			setBodyErrorByMessageId((prev) => {
				const next = new Map(prev);
				for (const locator of pendingLocators) next.delete(locator.messageId);
				return next;
			});

			const controller = new AbortController();
			bodyAbortControllersRef.current.add(controller);
			const startIdentity = identity;
			const startLineageId = stateRef.current.snapshotLineageId;
			let allSucceeded = true;

			try {
				// 分块请求（≤80 条/批），避免「展开本组」触发服务端 Zod locators.max(100) 限制。
				for (let offset = 0; offset < pendingLocators.length; offset += OFFLINE_DOWNLOAD_MAX_LOCATORS_PER_BATCH) {
					const batchLocators = pendingLocators.slice(offset, offset + OFFLINE_DOWNLOAD_MAX_LOCATORS_PER_BATCH);
					if (
						controller.signal.aborted ||
						identityRef.current !== startIdentity ||
						stateRef.current.snapshotLineageId !== startLineageId
					) {
						return false;
					}
					const response = await fetchTaskConversationHistoryMessageBodies(
						input.workspaceId,
						{
							workspaceTaskId: input.workspaceTaskId,
							taskConversationSessionId: input.taskConversationSessionId,
							snapshotHeadCursor,
							locators: batchLocators,
						},
						controller.signal,
					);
					if (
						controller.signal.aborted ||
						identityRef.current !== startIdentity ||
						stateRef.current.snapshotLineageId !== startLineageId
					) {
						return false;
					}
					if (response.availability === "unavailable") {
						const errorMessage =
							response.unavailabilityReason === "snapshot_invalid"
								? "会话快照已过期，请刷新到最新后重试。"
								: (response.notice ?? "正文加载失败，请重试。");
						const remainingLocators = pendingLocators.slice(offset);
						setBodyErrorByMessageId((prev) => {
							const next = new Map(prev);
							for (const locator of remainingLocators) next.set(locator.messageId, errorMessage);
							return next;
						});
						return false;
					}
					const returnedById = new Map(response.bodies.map((item) => [item.messageId, item]));
					const errorsById = new Map<string, string>();
					for (const locator of batchLocators) {
						const item = returnedById.get(locator.messageId);
						if (!item) {
							errorsById.set(locator.messageId, response.notice ?? "正文加载失败，请重试。");
						} else if (item.error) {
							errorsById.set(locator.messageId, item.error);
						}
					}
					if (errorsById.size > 0) {
						allSucceeded = false;
						setBodyErrorByMessageId((prev) => {
							const next = new Map(prev);
							for (const [id, err] of errorsById) next.set(id, err);
							return next;
						});
					}
					setState((curr) => {
						if (curr.identity !== startIdentity || curr.snapshotLineageId !== startLineageId || !curr.page) {
							return curr;
						}
						const applied = applyHydratedBodiesToMessages(curr.page.messages, response.bodies);
						const nextState: TaskConversationHistoryReadState = {
							...curr,
							page: {
								...curr.page,
								messages: applied.messages,
							},
							cachedDeferredBodyCount: curr.cachedDeferredBodyCount + applied.newlyHydratedCount,
						};
						persistStateToL1(nextState);
						return nextState;
					});
				}
				return allSucceeded;
			} catch (error) {
				if (identityRef.current !== startIdentity || controller.signal.aborted) return false;
				if (isUnauthorizedTrpcError(error)) {
					handlePeerAccessUnauthorizedError(error);
					return false;
				}
				const errorMessage = error instanceof Error ? error.message : "正文加载失败，请重试。";
				setBodyErrorByMessageId((prev) => {
					const next = new Map(prev);
					for (const locator of pendingLocators) next.set(locator.messageId, errorMessage);
					return next;
				});
				return false;
			} finally {
				bodyAbortControllersRef.current.delete(controller);
				for (const locator of pendingLocators) {
					inFlightBodyMessageIdsRef.current.delete(locator.messageId);
				}
				if (identityRef.current === startIdentity) {
					setLoadingBodyMessageIds(new Set(inFlightBodyMessageIdsRef.current));
				}
			}
		},
		[
			handlePeerAccessUnauthorizedError,
			identity,
			input.taskConversationSessionId,
			input.workspaceId,
			input.workspaceTaskId,
			offlineOnly,
			persistStateToL1,
		],
	);

	const cancelOfflineDownload = useCallback(() => {
		offlineDownloadAbortRef.current?.abort();
		offlineDownloadAbortRef.current = null;
		setOfflineDownloadState((prev) =>
			prev.status === "fetching_skeleton" || prev.status === "fetching_bodies"
				? { ...prev, status: "cancelled" }
				: prev,
		);
	}, []);

	const downloadFullOfflineCache = useCallback(async (): Promise<boolean> => {
		if (!input.workspaceId || offlineOnly) return false;
		offlineDownloadAbortRef.current?.abort();
		const controller = new AbortController();
		offlineDownloadAbortRef.current = controller;
		const startIdentity = identity;

		try {
			// Step 1: fetch all remaining older skeleton pages
			let workingPage = stateRef.current.page;
			let snapshotHeadCursor = stateRef.current.snapshotHeadCursor;
			const activeLineageId = stateRef.current.snapshotLineageId;
			if (!workingPage) {
				setOfflineDownloadState({
					status: "fetching_skeleton",
					completedBodies: 0,
					totalBodies: 0,
					downloadedBytes: 0,
					estimatedTotalBytes: 0,
					error: null,
				});
				const firstPage = normalizeLegacyPage(
					await fetchTaskConversationHistoryPage(input.workspaceId, buildPageRequestPayload(null), {
						signal: controller.signal,
					}),
				);
				if (controller.signal.aborted || identityRef.current !== startIdentity) return false;
				if (firstPage.availability === "unavailable") {
					throw new Error(firstPage.notice ?? "无法读取会话骨架页。");
				}
				workingPage = firstPage;
				snapshotHeadCursor = firstPage.snapshotHeadCursor ?? null;
				const now = Date.now();
				setState((curr) => {
					if (curr.identity !== startIdentity || curr.snapshotLineageId !== activeLineageId) return curr;
					const nextState: TaskConversationHistoryReadState = {
						...curr,
						page: firstPage,
						isLoading: false,
						isRefreshing: false,
						cacheSource: "live",
						cacheFallbackMode: "live",
						capturedAtEpochMs: now,
						lastSyncedAtEpochMs: now,
						snapshotHeadCursor,
					};
					persistStateToL1(nextState);
					return nextState;
				});
			}

			let nextOlderCursor = workingPage.nextCursor;
			const markDownloadSnapshotResetError = (progress: {
				completedBodies: number;
				totalBodies: number;
				downloadedBytes: number;
				estimatedTotalBytes: number;
			}) => {
				setOfflineDownloadState({
					status: "error",
					...progress,
					error: "会话快照在下载期间已重置，请重新点击下载以补齐最新缓存。",
				});
			};
			while (nextOlderCursor) {
				if (identityRef.current !== startIdentity) {
					return false;
				}
				if (stateRef.current.snapshotLineageId !== activeLineageId) {
					markDownloadSnapshotResetError({
						completedBodies: 0,
						totalBodies: 0,
						downloadedBytes: 0,
						estimatedTotalBytes: 0,
					});
					return false;
				}
				if (controller.signal.aborted) {
					return false;
				}
				setOfflineDownloadState((prev) => ({
					...prev,
					status: "fetching_skeleton",
					error: null,
				}));
				const olderPage = normalizeLegacyPage(
					await fetchTaskConversationHistoryPage(input.workspaceId, buildPageRequestPayload(nextOlderCursor), {
						signal: controller.signal,
					}),
				);
				if (identityRef.current !== startIdentity) {
					return false;
				}
				if (stateRef.current.snapshotLineageId !== activeLineageId) {
					markDownloadSnapshotResetError({
						completedBodies: 0,
						totalBodies: 0,
						downloadedBytes: 0,
						estimatedTotalBytes: 0,
					});
					return false;
				}
				if (controller.signal.aborted) {
					return false;
				}
				if (olderPage.availability === "unavailable") {
					throw new Error(olderPage.notice ?? "读取更早历史页失败。");
				}
				if (workingPage.provenanceRevision !== olderPage.provenanceRevision)
					throw new Error("下载期间消息来源已变化，请刷新后重试。");
				const hydratedOlder = hydrateIncomingFromExisting(olderPage.messages, workingPage.messages, true);
				workingPage = {
					...workingPage,
					messages: mergeMessagesByIdPreservingHydrated(hydratedOlder, workingPage.messages),
					nextCursor: olderPage.nextCursor,
					availability:
						olderPage.availability === "partially_available" || workingPage.availability === "partially_available"
							? "partially_available"
							: olderPage.availability,
					notice: olderPage.notice ?? workingPage.notice,
				};
				nextOlderCursor = olderPage.nextCursor;
				// 在 setState updater 内基于最新的 curr.page 合并，避免覆盖期间用户并发点开已加载的正文。
				setState((curr) => {
					if (curr.identity !== startIdentity || curr.snapshotLineageId !== activeLineageId || !curr.page) {
						return curr;
					}
					const hydratedOlderForCurr = hydrateIncomingFromExisting(olderPage.messages, curr.page.messages, true);
					const nextState: TaskConversationHistoryReadState = {
						...curr,
						page: {
							...curr.page,
							messages: mergeMessagesByIdPreservingHydrated(hydratedOlderForCurr, curr.page.messages),
							nextCursor: olderPage.nextCursor,
							availability:
								olderPage.availability === "partially_available" ||
								curr.page.availability === "partially_available"
									? "partially_available"
									: olderPage.availability,
							notice: olderPage.notice ?? curr.page.notice,
						},
						lastSyncedAtEpochMs: Date.now(),
					};
					persistStateToL1(nextState);
					return nextState;
				});
			}

			// Step 2: delta-fetch only deferred bodies not yet cached locally (incorporate any concurrent single-item loads)
			const latestMessages = hydrateIncomingFromExisting(
				workingPage.messages,
				stateRef.current.page?.messages ?? [],
				true,
			);
			const chunks = buildBatchLocatorChunks(latestMessages);
			const totalBodies = chunks.reduce((sum, chunk) => sum + chunk.locators.length, 0);
			const estimatedTotalBytes = chunks.reduce((sum, chunk) => sum + chunk.estimatedBytes, 0);

			if (totalBodies === 0) {
				setOfflineDownloadState({
					status: "completed",
					completedBodies: 0,
					totalBodies: 0,
					downloadedBytes: 0,
					estimatedTotalBytes: 0,
					error: null,
				});
				return true;
			}
			if (!snapshotHeadCursor) {
				throw new Error("缺少有效快照游标，请先刷新到最新后再下载完整缓存。");
			}

			let completedBodies = 0;
			let downloadedBytes = 0;
			let failedBodiesCount = 0;
			let firstFailureMessage: string | null = null;
			setOfflineDownloadState({
				status: "fetching_bodies",
				completedBodies: 0,
				totalBodies,
				downloadedBytes: 0,
				estimatedTotalBytes,
				error: null,
			});

			for (const chunk of chunks) {
				if (identityRef.current !== startIdentity) {
					return false;
				}
				if (stateRef.current.snapshotLineageId !== activeLineageId) {
					markDownloadSnapshotResetError({
						completedBodies,
						totalBodies,
						downloadedBytes,
						estimatedTotalBytes,
					});
					return false;
				}
				if (controller.signal.aborted) {
					return false;
				}
				const response = await fetchTaskConversationHistoryMessageBodies(
					input.workspaceId,
					{
						workspaceTaskId: input.workspaceTaskId,
						taskConversationSessionId: input.taskConversationSessionId,
						snapshotHeadCursor,
						locators: chunk.locators,
					},
					controller.signal,
				);
				if (identityRef.current !== startIdentity) {
					return false;
				}
				if (stateRef.current.snapshotLineageId !== activeLineageId) {
					markDownloadSnapshotResetError({
						completedBodies,
						totalBodies,
						downloadedBytes,
						estimatedTotalBytes,
					});
					return false;
				}
				if (controller.signal.aborted) {
					return false;
				}
				if (response.availability === "unavailable") {
					throw new Error(
						response.unavailabilityReason === "snapshot_invalid"
							? "会话快照在下载期间已更新，请刷新到最新后继续补齐。"
							: (response.notice ?? "批量下载正文失败。"),
					);
				}

				const returnedById = new Map(response.bodies.map((item) => [item.messageId, item]));
				const batchErrors = new Map<string, string>();
				for (const locator of chunk.locators) {
					const item = returnedById.get(locator.messageId);
					if (!item || item.error) {
						failedBodiesCount += 1;
						const errMsg = item?.error ?? response.notice ?? "部分记录正文无法读取。";
						batchErrors.set(locator.messageId, errMsg);
						if (!firstFailureMessage) {
							firstFailureMessage = errMsg;
						}
					} else {
						completedBodies += 1;
						downloadedBytes += chunk.byteLengthByMessageId.get(locator.messageId) ?? 0;
					}
				}
				if (batchErrors.size > 0) {
					setBodyErrorByMessageId((prev) => {
						const next = new Map(prev);
						for (const [id, err] of batchErrors) next.set(id, err);
						return next;
					});
				}

				setState((curr) => {
					if (curr.identity !== startIdentity || curr.snapshotLineageId !== activeLineageId || !curr.page) {
						return curr;
					}
					const applied = applyHydratedBodiesToMessages(curr.page.messages, response.bodies);
					const nextState: TaskConversationHistoryReadState = {
						...curr,
						page: {
							...curr.page,
							messages: applied.messages,
						},
						cachedDeferredBodyCount: curr.cachedDeferredBodyCount + applied.newlyHydratedCount,
						lastSyncedAtEpochMs: Date.now(),
					};
					persistStateToL1(nextState);
					return nextState;
				});

				setOfflineDownloadState({
					status: "fetching_bodies",
					completedBodies,
					totalBodies,
					downloadedBytes,
					estimatedTotalBytes,
					error: null,
				});
			}

			if (failedBodiesCount > 0) {
				setOfflineDownloadState({
					status: "error",
					completedBodies,
					totalBodies,
					downloadedBytes,
					estimatedTotalBytes,
					error: firstFailureMessage ?? `有 ${failedBodiesCount} 条记录正文未能下载，请重试。`,
				});
				return false;
			}

			setOfflineDownloadState({
				status: "completed",
				completedBodies,
				totalBodies,
				downloadedBytes,
				estimatedTotalBytes,
				error: null,
			});
			return true;
		} catch (error) {
			if (controller.signal.aborted || identityRef.current !== startIdentity) {
				return false;
			}
			if (isUnauthorizedTrpcError(error)) {
				handlePeerAccessUnauthorizedError(error);
				return false;
			}
			setOfflineDownloadState((prev) => ({
				...prev,
				status: "error",
				error: error instanceof Error ? error.message : "完整离线缓存下载失败。",
			}));
			return false;
		} finally {
			if (offlineDownloadAbortRef.current === controller) {
				offlineDownloadAbortRef.current = null;
			}
		}
	}, [
		buildPageRequestPayload,
		handlePeerAccessUnauthorizedError,
		identity,
		input.taskConversationSessionId,
		input.workspaceId,
		input.workspaceTaskId,
		offlineOnly,
		persistStateToL1,
	]);

	const deferredSummary = useMemo<TaskConversationHistoryDeferredSummary>(() => {
		const messages = current.page?.messages ?? [];
		let remainingCount = 0;
		let estimatedRemainingBytes = 0;
		for (const message of messages) {
			if (message.meta?.deferredBody) {
				remainingCount += 1;
				estimatedRemainingBytes += message.meta.deferredBody.byteLength;
			}
		}
		const hasOlderPages = Boolean(current.page?.nextCursor);
		return {
			remainingCount,
			estimatedRemainingBytes,
			hasOlderPages,
			isFullyCached:
				Boolean(current.page && current.page.availability !== "unavailable") &&
				!hasOlderPages &&
				remainingCount === 0,
		};
	}, [current.page]);

	const refresh = useCallback(
		(options?: { forceFullReload?: boolean; backgroundRefresh?: boolean }) => {
			if (!enabled) {
				return Promise.resolve(false);
			}
			nativeHistoryScanRetryRef.current.attempts = 0;
			const useIncremental =
				!options?.forceFullReload && supportsStableSnapshotCursor && Boolean(stateRef.current.snapshotHeadCursor);
			return read(null, false, {
				afterSnapshotCursor: useIncremental ? stateRef.current.snapshotHeadCursor : null,
				backgroundRefresh: options?.backgroundRefresh,
			});
		},
		[enabled, read, supportsStableSnapshotCursor],
	);

	return {
		...current,
		loadingBodyMessageIds,
		bodyErrorByMessageId,
		offlineDownloadState,
		deferredSummary,
		refresh,
		loadOlder,
		loadMessageBodies,
		downloadFullOfflineCache,
		cancelOfflineDownload,
	};
}

export type TaskConversationHistoryController = ReturnType<typeof useTaskConversationHistory>;
