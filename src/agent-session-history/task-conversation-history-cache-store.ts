import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { isPrimaryTimelineMessage } from "../agent-conversation/agent-conversation-timeline-grouping";
import {
	type RuntimeCachedTaskConversationHistorySession,
	type RuntimeCachedTaskConversationHistorySummary,
	type RuntimeTaskChatMessage,
	type RuntimeTaskConversationHistoryCacheCompleteness,
	type RuntimeTaskConversationHistoryMessageBodiesRequest,
	type RuntimeTaskConversationHistoryMessageBodiesResponse,
	type RuntimeTaskConversationHistoryPageRequest,
	type RuntimeTaskConversationHistoryPageResponse,
	runtimeCachedTaskConversationHistorySessionSchema,
	runtimeTaskConversationHistoryCacheCompletenessSchema,
} from "../core/api-contract";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import { lockedFileSystem } from "../fs/locked-file-system";
import { onPeerKanbanInstanceAccessTokenRejected } from "../peer-kanban-instance-access/peer-kanban-instance-access-token-rejection-observation";
import { getRuntimeHomePath } from "../state/runtime-home-path";

const DEFAULT_MAX_TOTAL_CACHE_BYTES = 200 * 1024 * 1024;
const MAX_IN_MEMORY_SESSION_ENTRIES = 64;
const MAXIMUM_KNOWN_SNAPSHOT_HEAD_CURSORS = 64;
const INLINE_SECONDARY_BODY_MAX_BYTES = 256;
const LEVEL1_NARRATIVE_INLINE_MAX_BYTES = 4096;
const SESSION_CACHE_FILE_MODE = 0o600;
const PERSISTED_SESSION_CACHE_SCHEMA_VERSION = 2 as const;

export interface TaskConversationHistoryCacheKey {
	workspaceId: string;
	workspaceTaskId: string;
	taskConversationSessionId: string;
	taskIncarnationCreatedAtEpochMs?: number | null;
}

const persistedSessionCacheDocumentSchema = z.object({
	schemaVersion: z.literal(PERSISTED_SESSION_CACHE_SCHEMA_VERSION),
	session: runtimeCachedTaskConversationHistorySessionSchema,
	cachedDeferredMessageIds: z.array(z.string()).default([]),
	knownValidSnapshotHeadCursors: z.array(z.string()).default([]),
});
type PersistedSessionCacheDocument = z.infer<typeof persistedSessionCacheDocumentSchema>;

const cacheIndexEntrySchema = z.object({
	sessionKey: z.string(),
	workspaceId: z.string(),
	peerInstanceId: z.string().nullable(),
	workspaceTaskId: z.string(),
	taskIncarnationCreatedAtEpochMs: z.number().int().nonnegative().nullable(),
	taskConversationSessionId: z.string(),
	relativeFilePath: z.string(),
	capturedAtEpochMs: z.number().int().nonnegative(),
	lastSyncedAtEpochMs: z.number().int().nonnegative(),
	lastAccessedAtEpochMs: z.number().int().nonnegative(),
	approximateBytes: z.number().int().nonnegative(),
	completeness: runtimeTaskConversationHistoryCacheCompletenessSchema,
	messageCount: z.number().int().nonnegative(),
	totalDeferredItemCount: z.number().int().nonnegative(),
	cachedDeferredBodyCount: z.number().int().nonnegative(),
	estimatedRemainingBodyBytes: z.number().int().nonnegative(),
	hasOlderPages: z.boolean(),
});
type CacheIndexEntry = z.infer<typeof cacheIndexEntrySchema>;

const cacheIndexDocumentSchema = z.object({
	schemaVersion: z.literal(1),
	entries: z.record(z.string(), cacheIndexEntrySchema),
});
type CacheIndexDocument = z.infer<typeof cacheIndexDocumentSchema>;

export interface TaskConversationHistoryCacheStore {
	currentPurgeGenerationOfPeer: (persistentKanbanInstanceId: string) => number;
	allocateRequestOrderWatermark: () => number;
	mergeHistoryPage: (
		key: TaskConversationHistoryCacheKey,
		request: RuntimeTaskConversationHistoryPageRequest,
		response: RuntimeTaskConversationHistoryPageResponse,
		purgeGenerationAtRequestStart: number,
		requestOrderWatermark?: number,
	) => void;
	mergeMessageBodies: (
		key: TaskConversationHistoryCacheKey,
		request: RuntimeTaskConversationHistoryMessageBodiesRequest,
		response: RuntimeTaskConversationHistoryMessageBodiesResponse,
		purgeGenerationAtRequestStart: number,
	) => void;
	read: (key: TaskConversationHistoryCacheKey) => Promise<RuntimeCachedTaskConversationHistorySession | null>;
	listForWorkspace: (workspaceId: string) => Promise<RuntimeCachedTaskConversationHistorySummary[]>;
	clearSession: (key: TaskConversationHistoryCacheKey) => Promise<boolean>;
	removeAllOfPeer: (persistentKanbanInstanceId: string) => Promise<void>;
	flush: () => Promise<void>;
}

export function getTaskConversationHistoryCacheStorageDirectoryPath(): string {
	return join(getRuntimeHomePath(), "task-conversation-history-cache");
}

function isFileMissingError(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

function sha256Prefix(input: string): string {
	return createHash("sha256").update(input).digest("hex").slice(0, 32);
}

function buildSessionIdentityLocation(key: TaskConversationHistoryCacheKey): {
	sessionKey: string;
	peerInstanceId: string | null;
	relativeFilePath: string;
} {
	const peerTarget = parsePeerKanbanInstanceQualifiedWorkspaceId(key.workspaceId);
	const sessionFileHash = sha256Prefix(JSON.stringify([key.workspaceTaskId, key.taskConversationSessionId]));
	if (peerTarget) {
		const workspaceHash = sha256Prefix(peerTarget.workspaceId);
		return {
			sessionKey: `peer:${peerTarget.persistentKanbanInstanceId}:${workspaceHash}:${sessionFileHash}`,
			peerInstanceId: peerTarget.persistentKanbanInstanceId,
			relativeFilePath: join(
				"peers",
				peerTarget.persistentKanbanInstanceId,
				workspaceHash,
				`${sessionFileHash}.json`,
			),
		};
	}
	const workspaceHash = sha256Prefix(key.workspaceId);
	return {
		sessionKey: `local:${workspaceHash}:${sessionFileHash}`,
		peerInstanceId: null,
		relativeFilePath: join("local", workspaceHash, `${sessionFileHash}.json`),
	};
}

function computeCacheMetrics(
	messages: readonly RuntimeTaskChatMessage[],
	nextCursor: string | null,
	cachedDeferredMessageIds: ReadonlySet<string>,
): {
	completeness: RuntimeTaskConversationHistoryCacheCompleteness;
	totalDeferredItemCount: number;
	cachedDeferredBodyCount: number;
	estimatedRemainingBodyBytes: number;
	prunedCachedDeferredIds: string[];
} {
	let remainingDeferredCount = 0;
	let estimatedRemainingBodyBytes = 0;
	let hasLargeInlineSecondary = false;
	const messageIdSet = new Set<string>();

	for (const message of messages) {
		messageIdSet.add(message.id);
		const deferred = message.meta?.deferredBody;
		if (deferred) {
			remainingDeferredCount += 1;
			estimatedRemainingBodyBytes += deferred.byteLength;
		} else if (
			!isPrimaryTimelineMessage(message) &&
			Buffer.byteLength(message.content, "utf8") >
				(message.meta?.assistantTier === "mid_turn_narration" ||
				message.meta?.assistantTier === "mid_turn_substantive_analysis"
					? LEVEL1_NARRATIVE_INLINE_MAX_BYTES
					: INLINE_SECONDARY_BODY_MAX_BYTES)
		) {
			hasLargeInlineSecondary = true;
		}
	}

	const prunedCachedDeferredIds: string[] = [];
	for (const id of cachedDeferredMessageIds) {
		if (messageIdSet.has(id)) {
			prunedCachedDeferredIds.push(id);
		}
	}

	const cachedDeferredBodyCount = prunedCachedDeferredIds.length;
	const totalDeferredItemCount = remainingDeferredCount + cachedDeferredBodyCount;

	let completeness: RuntimeTaskConversationHistoryCacheCompleteness;
	if (nextCursor === null && remainingDeferredCount === 0) {
		completeness = "full_downloaded";
	} else if (cachedDeferredBodyCount > 0 || (remainingDeferredCount === 0 && hasLargeInlineSecondary)) {
		completeness = "partial_bodies";
	} else {
		completeness = "skeleton_only";
	}

	return {
		completeness,
		totalDeferredItemCount,
		cachedDeferredBodyCount,
		estimatedRemainingBodyBytes,
		prunedCachedDeferredIds,
	};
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
	const existingBytes = existingDeferred ? existingDeferred.byteLength : Buffer.byteLength(existing.content, "utf8");
	const incomingBytes = incomingDeferred ? incomingDeferred.byteLength : Buffer.byteLength(incoming.content, "utf8");
	return existingBytes === incomingBytes;
}

function appendKnownSnapshotHeadCursor(
	cursors: readonly string[],
	...nextCursors: Array<string | null | undefined>
): string[] {
	const ordered: string[] = [];
	const seen = new Set<string>();
	for (const cursor of [...cursors, ...nextCursors]) {
		if (!cursor || seen.has(cursor)) continue;
		seen.add(cursor);
		ordered.push(cursor);
	}
	return ordered.length > MAXIMUM_KNOWN_SNAPSHOT_HEAD_CURSORS
		? ordered.slice(ordered.length - MAXIMUM_KNOWN_SNAPSHOT_HEAD_CURSORS)
		: ordered;
}

function extractSnapshotHeadProgressBytes(cursor: string | null | undefined): number | null {
	if (!cursor) return null;
	try {
		const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
		if (!decoded || typeof decoded !== "object") return null;
		const files = (decoded as { stableSnapshotFiles?: unknown }).stableSnapshotFiles;
		if (!Array.isArray(files) || files.length === 0) return null;
		let totalBytes = 0;
		for (const item of files) {
			const endByteOffset = (item as { filePrefix?: { endByteOffset?: unknown } })?.filePrefix?.endByteOffset;
			if (typeof endByteOffset !== "number" || !Number.isFinite(endByteOffset) || endByteOffset < 0) {
				return null;
			}
			totalBytes += endByteOffset;
		}
		return totalBytes;
	} catch {
		return null;
	}
}

function hydrateIncomingMessagesFromExisting(
	incoming: readonly RuntimeTaskChatMessage[],
	existingById: ReadonlyMap<string, RuntimeTaskChatMessage>,
	cachedDeferredIds: Set<string>,
	allowPreserveBodies: boolean,
): RuntimeTaskChatMessage[] {
	if (!allowPreserveBodies || existingById.size === 0) {
		return [...incoming];
	}
	return incoming.map((message) => {
		const deferred = message.meta?.deferredBody;
		if (!deferred) {
			return message;
		}
		const prev = existingById.get(message.id);
		if (!prev || prev.meta?.deferredBody) {
			return message;
		}
		if (
			prev.role !== message.role ||
			prev.createdAt !== message.createdAt ||
			(prev.meta?.toolName ?? null) !== (message.meta?.toolName ?? null) ||
			(prev.meta?.contentSummary ?? null) !== (message.meta?.contentSummary ?? null) ||
			Buffer.byteLength(prev.content, "utf8") !== deferred.byteLength
		) {
			return message;
		}
		const { deferredBody: _dropped, ...restMeta } = message.meta ?? {};
		cachedDeferredIds.add(message.id);
		return {
			...message,
			content: prev.content,
			meta: {
				...restMeta,
				...(prev.meta?.structuredToolCall ? { structuredToolCall: prev.meta.structuredToolCall } : {}),
			},
		};
	});
}

function mergeOrderedMessagesDeduplicatingById(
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
		// Prefer non-deferred hydrated body if either side already has full content
		if (!existing.meta?.deferredBody && message.meta?.deferredBody) {
			return;
		}
		merged[existingIndex] = message;
	};

	for (const message of older) upsert(message);
	for (const message of newer) upsert(message);
	return merged;
}

function toSummary(entry: CacheIndexEntry): RuntimeCachedTaskConversationHistorySummary {
	return {
		workspaceId: entry.workspaceId,
		workspaceTaskId: entry.workspaceTaskId,
		taskIncarnationCreatedAtEpochMs: entry.taskIncarnationCreatedAtEpochMs,
		taskConversationSessionId: entry.taskConversationSessionId,
		capturedAtEpochMs: entry.capturedAtEpochMs,
		lastSyncedAtEpochMs: entry.lastSyncedAtEpochMs,
		completeness: entry.completeness,
		messageCount: entry.messageCount,
		totalDeferredItemCount: entry.totalDeferredItemCount,
		cachedDeferredBodyCount: entry.cachedDeferredBodyCount,
		estimatedRemainingBodyBytes: entry.estimatedRemainingBodyBytes,
		hasOlderPages: entry.hasOlderPages,
	};
}

export function createTaskConversationHistoryCacheStore(
	options: { storageDirectoryPath?: () => string; maxTotalBytes?: number } = {},
): TaskConversationHistoryCacheStore {
	const getRootDirectory = options.storageDirectoryPath ?? getTaskConversationHistoryCacheStorageDirectoryPath;
	const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_CACHE_BYTES;

	const purgeGenerationByPeerId = new Map<string, number>();
	const writesInFlightByPeerId = new Map<string, Set<Promise<void>>>();
	const purgesInFlightByPeerId = new Map<string, Set<Promise<void>>>();
	const purgeTailByPeerId = new Map<string, Promise<void>>();
	const operationTailBySessionKey = new Map<string, Promise<void>>();
	const allInFlightOperations = new Set<Promise<void>>();
	const indexOperationTailByRoot = new Map<string, Promise<void>>();
	const memoryCacheBySessionKey = new Map<
		string,
		{
			document: PersistedSessionCacheDocument;
			peerInstanceId: string | null;
			purgeGeneration: number;
		}
	>();
	const lastAccessedAtBySessionKey = new Map<string, number>();

	const memoryCacheKey = (rootDir: string, sessionKey: string): string => `${rootDir}::${sessionKey}`;

	const setMemoryCacheEntry = (
		rootDir: string,
		sessionKey: string,
		entry: {
			document: PersistedSessionCacheDocument;
			peerInstanceId: string | null;
			purgeGeneration: number;
		},
	) => {
		const key = memoryCacheKey(rootDir, sessionKey);
		if (memoryCacheBySessionKey.has(key)) {
			memoryCacheBySessionKey.delete(key);
		}
		memoryCacheBySessionKey.set(key, entry);
		while (memoryCacheBySessionKey.size > MAX_IN_MEMORY_SESSION_ENTRIES) {
			const oldestKey = memoryCacheBySessionKey.keys().next().value;
			if (oldestKey === undefined) break;
			memoryCacheBySessionKey.delete(oldestKey);
		}
	};

	const currentPurgeGenerationOfPeer = (peerId: string): number => purgeGenerationByPeerId.get(peerId) ?? 0;

	const isPeerPurgeActive = (peerId: string | null): boolean =>
		peerId !== null && (purgesInFlightByPeerId.get(peerId)?.size ?? 0) > 0;

	const readIndexFromDisk = async (rootDir: string): Promise<CacheIndexDocument> => {
		const indexPath = join(rootDir, "index.json");
		try {
			const raw = await readFile(indexPath, "utf8");
			const parsed = cacheIndexDocumentSchema.safeParse(JSON.parse(raw));
			if (parsed.success) {
				return parsed.data;
			}
		} catch (error) {
			if (!isFileMissingError(error)) {
				// Ignore unreadable/corrupt index and rebuild lazily on subsequent writes
			}
		}
		return { schemaVersion: 1, entries: {} };
	};

	const mutateIndexSerialized = async <R>(
		rootDir: string,
		mutator: (index: CacheIndexDocument) => Promise<R> | R,
	): Promise<R> => {
		const prev = indexOperationTailByRoot.get(rootDir) ?? Promise.resolve();
		let result!: R;
		const next = prev
			.catch(() => undefined)
			.then(async () => {
				const index = await readIndexFromDisk(rootDir);
				result = await mutator(index);
				const indexPath = join(rootDir, "index.json");
				await lockedFileSystem.writeJsonFileAtomic(indexPath, index, { fileMode: SESSION_CACHE_FILE_MODE });
			});
		const tail = next.catch(() => undefined);
		indexOperationTailByRoot.set(rootDir, tail);
		try {
			await next;
			return result;
		} finally {
			if (indexOperationTailByRoot.get(rootDir) === tail) {
				indexOperationTailByRoot.delete(rootDir);
			}
		}
	};

	const readDocumentFromDisk = async (
		rootDir: string,
		relativeFilePath: string,
	): Promise<PersistedSessionCacheDocument | null> => {
		try {
			const raw = await readFile(join(rootDir, relativeFilePath), "utf8");
			const parsed = persistedSessionCacheDocumentSchema.safeParse(JSON.parse(raw));
			return parsed.success ? parsed.data : null;
		} catch {
			return null;
		}
	};

	const waitForPeerPurgesIfCurrent = async (
		peerInstanceId: string | null,
		purgeGenerationAtStart: number,
	): Promise<boolean> => {
		if (!peerInstanceId) return true;
		while (true) {
			if (purgeGenerationAtStart !== currentPurgeGenerationOfPeer(peerInstanceId)) {
				return false;
			}
			const purges = purgesInFlightByPeerId.get(peerInstanceId);
			if (!purges || purges.size === 0) {
				return purgeGenerationAtStart === currentPurgeGenerationOfPeer(peerInstanceId);
			}
			await Promise.allSettled([...purges]);
		}
	};

	const persistDocumentAndEvictLru = async (
		rootDir: string,
		location: ReturnType<typeof buildSessionIdentityLocation>,
		document: PersistedSessionCacheDocument,
		purgeGenerationAtStart: number,
	): Promise<void> => {
		if (!(await waitForPeerPurgesIfCurrent(location.peerInstanceId, purgeGenerationAtStart))) {
			return;
		}
		const targetPath = join(rootDir, location.relativeFilePath);
		const serializedBytes = Buffer.byteLength(JSON.stringify(document), "utf8");
		const writePromise = lockedFileSystem
			.writeJsonFileAtomic(targetPath, document, { fileMode: SESSION_CACHE_FILE_MODE })
			.then(async () => {
				if (
					location.peerInstanceId &&
					purgeGenerationAtStart !== currentPurgeGenerationOfPeer(location.peerInstanceId)
				) {
					return;
				}
				const now = Date.now();
				await mutateIndexSerialized(rootDir, async (index) => {
					if (
						location.peerInstanceId &&
						purgeGenerationAtStart !== currentPurgeGenerationOfPeer(location.peerInstanceId)
					) {
						return;
					}
					const { session } = document;
					index.entries[location.sessionKey] = {
						sessionKey: location.sessionKey,
						workspaceId: session.workspaceId,
						peerInstanceId: location.peerInstanceId,
						workspaceTaskId: session.workspaceTaskId,
						taskIncarnationCreatedAtEpochMs: session.taskIncarnationCreatedAtEpochMs,
						taskConversationSessionId: session.taskConversationSessionId,
						relativeFilePath: location.relativeFilePath,
						capturedAtEpochMs: session.capturedAtEpochMs,
						lastSyncedAtEpochMs: session.lastSyncedAtEpochMs,
						lastAccessedAtEpochMs: now,
						approximateBytes: serializedBytes,
						completeness: session.completeness,
						messageCount: session.messages.length,
						totalDeferredItemCount: session.totalDeferredItemCount,
						cachedDeferredBodyCount: session.cachedDeferredBodyCount,
						estimatedRemainingBodyBytes: session.estimatedRemainingBodyBytes,
						hasOlderPages: session.nextCursor !== null,
					};

					// 将内存中刷新过的读访问时间合并进索引，确保淘汰按真实 LRU 而非写入 FIFO 进行。
					for (const entry of Object.values(index.entries)) {
						const memAccessedAt = lastAccessedAtBySessionKey.get(memoryCacheKey(rootDir, entry.sessionKey));
						if (memAccessedAt !== undefined && memAccessedAt > entry.lastAccessedAtEpochMs) {
							entry.lastAccessedAtEpochMs = memAccessedAt;
						}
					}

					// Enforce total disk budget with LRU eviction (excluding the entry just written)
					let totalBytes = 0;
					for (const entry of Object.values(index.entries)) {
						totalBytes += entry.approximateBytes;
					}
					if (totalBytes > maxTotalBytes) {
						const evictionCandidates = Object.values(index.entries)
							.filter((entry) => entry.sessionKey !== location.sessionKey)
							.sort((a, b) => a.lastAccessedAtEpochMs - b.lastAccessedAtEpochMs);
						for (const victim of evictionCandidates) {
							if (totalBytes <= maxTotalBytes) break;
							delete index.entries[victim.sessionKey];
							const victimMemKey = memoryCacheKey(rootDir, victim.sessionKey);
							memoryCacheBySessionKey.delete(victimMemKey);
							lastAccessedAtBySessionKey.delete(victimMemKey);
							totalBytes -= victim.approximateBytes;
							const victimPath = join(rootDir, victim.relativeFilePath);
							await lockedFileSystem
								.removePath(victimPath, {
									lock: { type: "file", path: victimPath },
									force: true,
								})
								.catch(() => undefined);
						}
					}
				});
			})
			.catch(() => undefined)
			.finally(() => {
				if (location.peerInstanceId) {
					writesInFlightByPeerId.get(location.peerInstanceId)?.delete(writePromise);
				}
			});

		if (location.peerInstanceId) {
			const writes = writesInFlightByPeerId.get(location.peerInstanceId) ?? new Set<Promise<void>>();
			writes.add(writePromise);
			writesInFlightByPeerId.set(location.peerInstanceId, writes);
		}
		await writePromise;
	};

	const enqueueSessionMutation = (
		location: ReturnType<typeof buildSessionIdentityLocation>,
		purgeGenerationAtStart: number,
		run: (rootDir: string) => Promise<void>,
	): void => {
		if (location.peerInstanceId && purgeGenerationAtStart !== currentPurgeGenerationOfPeer(location.peerInstanceId)) {
			return;
		}
		// Capture rootDir synchronously at call time so tests changing HOME later write to the original root
		const capturedRootDir = getRootDirectory();
		const prev = operationTailBySessionKey.get(location.sessionKey) ?? Promise.resolve();
		const op = prev
			.catch(() => undefined)
			.then(async () => {
				if (
					location.peerInstanceId &&
					purgeGenerationAtStart !== currentPurgeGenerationOfPeer(location.peerInstanceId)
				) {
					return;
				}
				await run(capturedRootDir);
			})
			.catch(() => undefined)
			.finally(() => {
				allInFlightOperations.delete(op);
				if (operationTailBySessionKey.get(location.sessionKey) === op) {
					operationTailBySessionKey.delete(location.sessionKey);
				}
			});
		allInFlightOperations.add(op);
		operationTailBySessionKey.set(location.sessionKey, op);
	};

	const loadExistingForMutation = async (
		rootDir: string,
		location: ReturnType<typeof buildSessionIdentityLocation>,
		purgeGenerationAtStart: number,
	): Promise<PersistedSessionCacheDocument | null> => {
		const memKey = memoryCacheKey(rootDir, location.sessionKey);
		const mem = memoryCacheBySessionKey.get(memKey);
		if (mem) {
			if (location.peerInstanceId && mem.purgeGeneration !== purgeGenerationAtStart) {
				memoryCacheBySessionKey.delete(memKey);
				return null;
			}
			return mem.document;
		}
		if (isPeerPurgeActive(location.peerInstanceId)) {
			return null;
		}
		return readDocumentFromDisk(rootDir, location.relativeFilePath);
	};

	const lastBaselineOrderSequenceBySessionKey = new Map<string, number>();
	let nextRequestOrderSequence = 0;
	const allocateRequestOrderWatermark = (): number => {
		nextRequestOrderSequence += 1;
		return nextRequestOrderSequence;
	};

	return {
		currentPurgeGenerationOfPeer,
		allocateRequestOrderWatermark,

		mergeHistoryPage: (key, request, response, purgeGenerationAtRequestStart, requestOrderWatermark) => {
			if (response.availability === "unavailable") return;
			const location = buildSessionIdentityLocation(key);
			enqueueSessionMutation(location, purgeGenerationAtRequestStart, async (rootDir) => {
				const existingDoc = await loadExistingForMutation(rootDir, location, purgeGenerationAtRequestStart);
				const now = Date.now();
				const incomingIncarnation =
					key.taskIncarnationCreatedAtEpochMs ?? response.taskIncarnationCreatedAtEpochMs ?? null;
				const incarnationChanged =
					existingDoc !== null &&
					incomingIncarnation !== null &&
					existingDoc.session.taskIncarnationCreatedAtEpochMs !== null &&
					existingDoc.session.taskIncarnationCreatedAtEpochMs !== incomingIncarnation;
				const activeExisting = incarnationChanged ? null : existingDoc;
				if (
					activeExisting &&
					(request.cursor || response.deltaMode === "incremental_append" || response.deltaMode === "unchanged") &&
					activeExisting.session.provenanceRevision !== response.provenanceRevision
				)
					return;

				let nextMessages: RuntimeTaskChatMessage[];
				let nextCursor: string | null;
				let nextSnapshotHeadCursor: string | null;
				let capturedAtEpochMs: number;
				let notice: string | null = response.notice;
				let availability = response.availability;
				const nativeHistorySource = response.nativeHistorySource ?? activeExisting?.session.nativeHistorySource;
				const cachedDeferredIds = new Set<string>(activeExisting?.cachedDeferredMessageIds ?? []);
				let nextKnownCursors = activeExisting
					? appendKnownSnapshotHeadCursor(
							activeExisting.knownValidSnapshotHeadCursors,
							activeExisting.session.snapshotHeadCursor,
						)
					: [];
				const sessionMemKey = memoryCacheKey(rootDir, location.sessionKey);
				const lastCommittedBaselineSeq = lastBaselineOrderSequenceBySessionKey.get(sessionMemKey);
				let shouldRecordBaselineSeq = false;

				const existingById = new Map<string, RuntimeTaskChatMessage>(
					(activeExisting?.session.messages ?? []).map((msg) => [msg.id, msg]),
				);

				if (response.deltaMode === "unchanged") {
					if (!activeExisting) {
						return;
					}
					if (
						request.afterSnapshotCursor &&
						nextKnownCursors.length > 0 &&
						!nextKnownCursors.includes(request.afterSnapshotCursor)
					) {
						return;
					}
					nextMessages = activeExisting.session.messages;
					nextCursor = activeExisting.session.nextCursor;
					nextSnapshotHeadCursor =
						activeExisting.session.snapshotHeadCursor ?? response.snapshotHeadCursor ?? null;
					nextKnownCursors = appendKnownSnapshotHeadCursor(nextKnownCursors, response.snapshotHeadCursor);
					capturedAtEpochMs = activeExisting.session.capturedAtEpochMs;
					notice = response.notice ?? activeExisting.session.notice;
					availability = activeExisting.session.availability;
				} else if (response.deltaMode === "incremental_append") {
					// 缺少已有基线或请求基线游标不在当前快照血缘内时拒绝写入，避免跨 Rewind 污染快照；
					// 允许同一血缘下并发增量（如两页同时从 A 分别推进到 B 与 C）按序合流且不回退 snapshotHeadCursor。
					if (!activeExisting) {
						return;
					}
					if (
						request.afterSnapshotCursor &&
						nextKnownCursors.length > 0 &&
						!nextKnownCursors.includes(request.afterSnapshotCursor)
					) {
						return;
					}
					const hydratedDelta = hydrateIncomingMessagesFromExisting(
						response.messages,
						existingById,
						cachedDeferredIds,
						true,
					);
					const hasNewMessageNotInExisting = hydratedDelta.some((msg) => !existingById.has(msg.id));
					nextMessages = mergeOrderedMessagesDeduplicatingById(activeExisting.session.messages, hydratedDelta);
					nextCursor = activeExisting.session.nextCursor;
					const existingHead = activeExisting.session.snapshotHeadCursor;
					const incomingHead = response.snapshotHeadCursor ?? null;
					const existingBytes = extractSnapshotHeadProgressBytes(existingHead);
					const incomingBytes = extractSnapshotHeadProgressBytes(incomingHead);
					const shouldAdvanceHead =
						incomingHead !== null &&
						(!existingHead ||
							(incomingBytes !== null && existingBytes !== null
								? incomingBytes >= existingBytes
								: request.afterSnapshotCursor === existingHead || hasNewMessageNotInExisting));
					nextSnapshotHeadCursor = shouldAdvanceHead ? incomingHead : (existingHead ?? incomingHead);
					nextKnownCursors = appendKnownSnapshotHeadCursor(nextKnownCursors, incomingHead);
					capturedAtEpochMs = shouldAdvanceHead ? now : activeExisting.session.capturedAtEpochMs;
					availability =
						activeExisting.session.availability === "partially_available" ||
						response.availability === "partially_available"
							? "partially_available"
							: response.availability;
					notice = response.notice ?? activeExisting.session.notice;
				} else if (request.cursor) {
					// 翻旧页必须挂载到已有基线且与当前 nextCursor 一致，避免无基线落盘或跨 Rewind 错拼旧页。
					if (!activeExisting || activeExisting.session.nextCursor !== request.cursor) {
						return;
					}
					const hydratedOlder = hydrateIncomingMessagesFromExisting(
						response.messages,
						existingById,
						cachedDeferredIds,
						true,
					);
					nextMessages = mergeOrderedMessagesDeduplicatingById(hydratedOlder, activeExisting.session.messages);
					nextCursor = response.nextCursor;
					nextSnapshotHeadCursor =
						activeExisting.session.snapshotHeadCursor ?? response.snapshotHeadCursor ?? null;
					nextKnownCursors = appendKnownSnapshotHeadCursor(nextKnownCursors, nextSnapshotHeadCursor);
					capturedAtEpochMs = activeExisting.session.capturedAtEpochMs;
					availability =
						activeExisting.session.availability === "partially_available" ||
						response.availability === "partially_available"
							? "partially_available"
							: response.availability;
					notice = response.notice ?? activeExisting.session.notice;
				} else {
					// Fresh page or reset_required
					const isReset = response.deltaMode === "reset_required";
					if (activeExisting) {
						if (
							requestOrderWatermark !== undefined &&
							lastCommittedBaselineSeq !== undefined &&
							requestOrderWatermark < lastCommittedBaselineSeq
						) {
							return;
						}
						if (isReset) {
							if (response.snapshotHeadCursor && nextKnownCursors.includes(response.snapshotHeadCursor)) {
								return;
							}
							const requestCursorInCurrentLineage =
								!request.afterSnapshotCursor ||
								nextKnownCursors.length === 0 ||
								nextKnownCursors.includes(request.afterSnapshotCursor);
							const startedStrictlyAfterInProcessBaseline =
								requestOrderWatermark !== undefined &&
								(lastCommittedBaselineSeq === undefined || requestOrderWatermark > lastCommittedBaselineSeq);
							if (!requestCursorInCurrentLineage && !startedStrictlyAfterInProcessBaseline) {
								return;
							}
						}
					}
					const firstIncoming = response.messages[0];
					const overlapIndex =
						!isReset && activeExisting && firstIncoming
							? activeExisting.session.messages.findIndex((msg) =>
									isCompatibleMessageOverlap(msg, firstIncoming),
								)
							: -1;
					const canReuseExisting =
						!isReset &&
						overlapIndex >= 0 &&
						activeExisting?.session.provenanceRevision === response.provenanceRevision;

					if (!canReuseExisting) {
						cachedDeferredIds.clear();
						nextKnownCursors = [];
					}
					const hydratedIncoming = hydrateIncomingMessagesFromExisting(
						response.messages,
						existingById,
						cachedDeferredIds,
						canReuseExisting,
					);
					const canPreserveOlderPrefixAndCursor =
						canReuseExisting &&
						activeExisting !== null &&
						overlapIndex > 0 &&
						(activeExisting.session.nextCursor === null ||
							Boolean(response.snapshotHeadCursor) ||
							(response.nextCursor === activeExisting.session.nextCursor &&
								activeExisting.session.messages.length - overlapIndex === response.messages.length));
					if (canPreserveOlderPrefixAndCursor && activeExisting) {
						// 仅在旧页游标仍有效（已到底部 nextCursor=null、带稳定 snapshotHeadCursor，或无新增尾消息）时保留已缓更早页。
						const olderPrefix = activeExisting.session.messages.slice(0, overlapIndex);
						nextMessages = [...olderPrefix, ...hydratedIncoming];
						nextCursor = activeExisting.session.nextCursor;
						availability =
							activeExisting.session.availability === "partially_available" ||
							response.availability === "partially_available"
								? "partially_available"
								: response.availability;
						notice = response.notice ?? activeExisting.session.notice;
					} else {
						nextMessages = hydratedIncoming;
						nextCursor = response.nextCursor;
					}
					nextSnapshotHeadCursor = response.snapshotHeadCursor ?? null;
					nextKnownCursors = appendKnownSnapshotHeadCursor(nextKnownCursors, nextSnapshotHeadCursor);
					shouldRecordBaselineSeq = requestOrderWatermark !== undefined;
					capturedAtEpochMs = now;
				}

				const metrics = computeCacheMetrics(nextMessages, nextCursor, cachedDeferredIds);
				const nextDocument: PersistedSessionCacheDocument = {
					schemaVersion: PERSISTED_SESSION_CACHE_SCHEMA_VERSION,
					cachedDeferredMessageIds: metrics.prunedCachedDeferredIds,
					knownValidSnapshotHeadCursors: nextKnownCursors,
					session: {
						workspaceId: key.workspaceId,
						workspaceTaskId: key.workspaceTaskId,
						taskIncarnationCreatedAtEpochMs:
							incomingIncarnation ?? activeExisting?.session.taskIncarnationCreatedAtEpochMs ?? null,
						taskConversationSessionId: key.taskConversationSessionId,
						capturedAtEpochMs,
						lastSyncedAtEpochMs: now,
						completeness: metrics.completeness,
						totalDeferredItemCount: metrics.totalDeferredItemCount,
						cachedDeferredBodyCount: metrics.cachedDeferredBodyCount,
						estimatedRemainingBodyBytes: metrics.estimatedRemainingBodyBytes,
						snapshotHeadCursor: nextSnapshotHeadCursor,
						provenanceRevision: response.provenanceRevision,
						nextCursor,
						availability,
						notice,
						...(nativeHistorySource ? { nativeHistorySource } : {}),
						messages: nextMessages,
					},
				};

				if (
					location.peerInstanceId &&
					purgeGenerationAtRequestStart !== currentPurgeGenerationOfPeer(location.peerInstanceId)
				) {
					return;
				}
				setMemoryCacheEntry(rootDir, location.sessionKey, {
					document: nextDocument,
					peerInstanceId: location.peerInstanceId,
					purgeGeneration: purgeGenerationAtRequestStart,
				});
				lastAccessedAtBySessionKey.set(sessionMemKey, now);
				if (shouldRecordBaselineSeq && requestOrderWatermark !== undefined) {
					lastBaselineOrderSequenceBySessionKey.set(sessionMemKey, requestOrderWatermark);
				}
				await persistDocumentAndEvictLru(rootDir, location, nextDocument, purgeGenerationAtRequestStart);
			});
		},

		mergeMessageBodies: (key, request, response, purgeGenerationAtRequestStart) => {
			if (response.availability === "unavailable" || response.bodies.length === 0) return;
			const validBodies = new Map(
				response.bodies.filter((item) => !item.error).map((item) => [item.messageId, item]),
			);
			if (validBodies.size === 0) return;
			const location = buildSessionIdentityLocation(key);
			enqueueSessionMutation(location, purgeGenerationAtRequestStart, async (rootDir) => {
				const existingDoc = await loadExistingForMutation(rootDir, location, purgeGenerationAtRequestStart);
				if (!existingDoc) return;
				if (
					key.taskIncarnationCreatedAtEpochMs != null &&
					existingDoc.session.taskIncarnationCreatedAtEpochMs != null &&
					key.taskIncarnationCreatedAtEpochMs !== existingDoc.session.taskIncarnationCreatedAtEpochMs
				) {
					return;
				}
				const validCursors = appendKnownSnapshotHeadCursor(
					existingDoc.knownValidSnapshotHeadCursors,
					existingDoc.session.snapshotHeadCursor,
				);
				if (!validCursors.includes(request.snapshotHeadCursor)) {
					return;
				}
				const cachedDeferredIds = new Set<string>(existingDoc.cachedDeferredMessageIds);
				let updatedAny = false;
				const nextMessages = existingDoc.session.messages.map((message) => {
					const hydrated = validBodies.get(message.id);
					if (!hydrated) return message;
					updatedAny = true;
					if (message.meta?.deferredBody) {
						cachedDeferredIds.add(message.id);
					}
					const { deferredBody: _removed, ...restMeta } = message.meta ?? {};
					return {
						...message,
						content: hydrated.content,
						meta: {
							...restMeta,
							...(hydrated.structuredToolCall ? { structuredToolCall: hydrated.structuredToolCall } : {}),
						},
					};
				});
				if (!updatedAny) return;
				const metrics = computeCacheMetrics(nextMessages, existingDoc.session.nextCursor, cachedDeferredIds);
				const now = Date.now();
				const nextDocument: PersistedSessionCacheDocument = {
					schemaVersion: PERSISTED_SESSION_CACHE_SCHEMA_VERSION,
					cachedDeferredMessageIds: metrics.prunedCachedDeferredIds,
					knownValidSnapshotHeadCursors: validCursors,
					session: {
						...existingDoc.session,
						lastSyncedAtEpochMs: now,
						completeness: metrics.completeness,
						totalDeferredItemCount: metrics.totalDeferredItemCount,
						cachedDeferredBodyCount: metrics.cachedDeferredBodyCount,
						estimatedRemainingBodyBytes: metrics.estimatedRemainingBodyBytes,
						messages: nextMessages,
					},
				};
				if (
					location.peerInstanceId &&
					purgeGenerationAtRequestStart !== currentPurgeGenerationOfPeer(location.peerInstanceId)
				) {
					return;
				}
				setMemoryCacheEntry(rootDir, location.sessionKey, {
					document: nextDocument,
					peerInstanceId: location.peerInstanceId,
					purgeGeneration: purgeGenerationAtRequestStart,
				});
				lastAccessedAtBySessionKey.set(memoryCacheKey(rootDir, location.sessionKey), now);
				await persistDocumentAndEvictLru(rootDir, location, nextDocument, purgeGenerationAtRequestStart);
			});
		},

		read: async (key) => {
			const location = buildSessionIdentityLocation(key);
			if (isPeerPurgeActive(location.peerInstanceId)) {
				return null;
			}
			const pendingOp = operationTailBySessionKey.get(location.sessionKey);
			if (pendingOp) {
				await pendingOp.catch(() => undefined);
			}
			if (isPeerPurgeActive(location.peerInstanceId)) {
				return null;
			}
			const rootDir = getRootDirectory();
			const memKey = memoryCacheKey(rootDir, location.sessionKey);
			const mem = memoryCacheBySessionKey.get(memKey);
			let doc: PersistedSessionCacheDocument | null = null;
			const purgeGen = location.peerInstanceId ? currentPurgeGenerationOfPeer(location.peerInstanceId) : 0;
			if (mem) {
				if (location.peerInstanceId && mem.purgeGeneration !== purgeGen) {
					memoryCacheBySessionKey.delete(memKey);
				} else {
					doc = mem.document;
				}
			}
			if (!doc) {
				doc = await readDocumentFromDisk(rootDir, location.relativeFilePath);
			}
			if (!doc) return null;
			if (
				key.taskIncarnationCreatedAtEpochMs != null &&
				doc.session.taskIncarnationCreatedAtEpochMs != null &&
				key.taskIncarnationCreatedAtEpochMs !== doc.session.taskIncarnationCreatedAtEpochMs
			) {
				return null;
			}
			// 刷新内存 LRU 顺位与最近访问时间戳（无需额外落盘），使磁盘容量淘汰遵循真实 LRU。
			setMemoryCacheEntry(rootDir, location.sessionKey, {
				document: doc,
				peerInstanceId: location.peerInstanceId,
				purgeGeneration: purgeGen,
			});
			lastAccessedAtBySessionKey.set(memKey, Date.now());
			return doc.session;
		},

		listForWorkspace: async (workspaceId) => {
			const peerTarget = parsePeerKanbanInstanceQualifiedWorkspaceId(workspaceId);
			if (peerTarget && isPeerPurgeActive(peerTarget.persistentKanbanInstanceId)) {
				return [];
			}
			const rootDir = getRootDirectory();
			const pendingIndex = indexOperationTailByRoot.get(rootDir);
			if (pendingIndex) {
				await pendingIndex.catch(() => undefined);
			}
			const index = await readIndexFromDisk(rootDir);
			return Object.values(index.entries)
				.filter((entry) => entry.workspaceId === workspaceId && !isPeerPurgeActive(entry.peerInstanceId))
				.sort((a, b) => b.lastSyncedAtEpochMs - a.lastSyncedAtEpochMs)
				.map(toSummary);
		},

		clearSession: async (key) => {
			const location = buildSessionIdentityLocation(key);
			const pendingOp = operationTailBySessionKey.get(location.sessionKey);
			if (pendingOp) {
				await pendingOp.catch(() => undefined);
			}
			const rootDir = getRootDirectory();
			const memKey = memoryCacheKey(rootDir, location.sessionKey);
			if (key.taskIncarnationCreatedAtEpochMs != null) {
				const existingDoc =
					memoryCacheBySessionKey.get(memKey)?.document ??
					(await readDocumentFromDisk(rootDir, location.relativeFilePath));
				if (
					existingDoc &&
					existingDoc.session.taskIncarnationCreatedAtEpochMs != null &&
					existingDoc.session.taskIncarnationCreatedAtEpochMs !== key.taskIncarnationCreatedAtEpochMs
				) {
					return false;
				}
			}
			memoryCacheBySessionKey.delete(memKey);
			lastAccessedAtBySessionKey.delete(memKey);
			const filePath = join(rootDir, location.relativeFilePath);
			let existed = false;
			try {
				await readFile(filePath, "utf8");
				existed = true;
			} catch {
				existed = false;
			}
			await lockedFileSystem
				.removePath(filePath, {
					lock: { type: "file", path: filePath },
					force: true,
				})
				.catch(() => undefined);
			await mutateIndexSerialized(rootDir, (index) => {
				if (index.entries[location.sessionKey]) {
					existed = true;
					delete index.entries[location.sessionKey];
				}
			}).catch(() => undefined);
			return existed;
		},

		removeAllOfPeer: async (persistentKanbanInstanceId) => {
			purgeGenerationByPeerId.set(
				persistentKanbanInstanceId,
				currentPurgeGenerationOfPeer(persistentKanbanInstanceId) + 1,
			);
			for (const [sessionKey, entry] of [...memoryCacheBySessionKey]) {
				if (entry.peerInstanceId === persistentKanbanInstanceId) {
					memoryCacheBySessionKey.delete(sessionKey);
					lastAccessedAtBySessionKey.delete(sessionKey);
				}
			}
			for (const memKey of [...lastAccessedAtBySessionKey.keys()]) {
				if (memKey.includes(`::peer:${persistentKanbanInstanceId}:`)) {
					lastAccessedAtBySessionKey.delete(memKey);
				}
			}
			const rootDir = getRootDirectory();
			const previousPurge = purgeTailByPeerId.get(persistentKanbanInstanceId) ?? Promise.resolve();
			const directory = join(rootDir, "peers", persistentKanbanInstanceId);
			const purges = purgesInFlightByPeerId.get(persistentKanbanInstanceId) ?? new Set<Promise<void>>();
			purgesInFlightByPeerId.set(persistentKanbanInstanceId, purges);
			let tail: Promise<void> | null = null;
			const purge = (async () => {
				await previousPurge;
				await Promise.all([...(writesInFlightByPeerId.get(persistentKanbanInstanceId) ?? [])]);
				await lockedFileSystem.removePath(directory, {
					lock: { type: "file", path: directory },
					recursive: true,
					force: true,
				});
				await mutateIndexSerialized(rootDir, (index) => {
					for (const [sessionKey, entry] of Object.entries(index.entries)) {
						if (entry.peerInstanceId === persistentKanbanInstanceId) {
							delete index.entries[sessionKey];
						}
					}
				}).catch(() => undefined);
			})().finally(() => {
				purges.delete(purge);
				if (purges.size === 0) {
					purgesInFlightByPeerId.delete(persistentKanbanInstanceId);
				}
				if (tail && purgeTailByPeerId.get(persistentKanbanInstanceId) === tail) {
					purgeTailByPeerId.delete(persistentKanbanInstanceId);
				}
			});
			purges.add(purge);
			tail = purge.catch(() => undefined);
			purgeTailByPeerId.set(persistentKanbanInstanceId, tail);
			await purge;
		},

		flush: async () => {
			while (allInFlightOperations.size > 0) {
				await Promise.allSettled([...allInFlightOperations]);
			}
			await Promise.allSettled([...writesInFlightByPeerId.values()].flatMap((writes) => [...writes]));
			await Promise.allSettled([...indexOperationTailByRoot.values()]);
		},
	};
}

let sharedTaskConversationHistoryCacheStore: TaskConversationHistoryCacheStore | null = null;

export function getTaskConversationHistoryCacheStore(): TaskConversationHistoryCacheStore {
	if (!sharedTaskConversationHistoryCacheStore) {
		const store = createTaskConversationHistoryCacheStore();
		onPeerKanbanInstanceAccessTokenRejected((persistentKanbanInstanceId) => {
			void store.removeAllOfPeer(persistentKanbanInstanceId).catch(() => undefined);
		});
		sharedTaskConversationHistoryCacheStore = store;
	}
	return sharedTaskConversationHistoryCacheStore;
}
