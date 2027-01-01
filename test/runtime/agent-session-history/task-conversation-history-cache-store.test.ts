import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTaskConversationHistoryCacheStore } from "../../../src/agent-session-history/task-conversation-history-cache-store";
import type {
	RuntimeTaskChatMessage,
	RuntimeTaskConversationHistoryPageResponse,
} from "../../../src/core/api-contract";
import { createTempDir } from "../../utilities/temp-dir";

const tempDirs: Array<{ path: string; cleanup: () => void }> = [];

function createTestRoot(): string {
	const dir = createTempDir("kanban-history-cache-store-");
	tempDirs.push(dir);
	return dir.path;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		dir.cleanup();
	}
});

function skeletonToolMessage(id: string, byteLength: number): RuntimeTaskChatMessage {
	return {
		id,
		role: "tool",
		content: "",
		createdAt: 10,
		meta: {
			toolName: "exec_command",
			toolRole: "result",
			contentSummary: "output preview",
			deferredBody: {
				byteLength,
				lineCount: 10,
				locator: {
					messageId: id,
					segmentThreadId: null,
					byteOffset: 200,
					subIndex: 0,
				},
			},
		},
	};
}

describe("TaskConversationHistoryCacheStore (L2 disk cache)", () => {
	it("补证时替换旧页和游标，忽略返回较晚的旧修订分页", async () => {
		const rootDir = createTestRoot();
		const store = createTaskConversationHistoryCacheStore({ storageDirectoryPath: () => rootDir });
		const request = { workspaceTaskId: "card", taskConversationSessionId: "main", detailLevel: "skeleton" as const };
		const key = { ...request, workspaceId: "test", taskIncarnationCreatedAtEpochMs: 10 };
		const last: RuntimeTaskChatMessage = { id: "m2", role: "user", createdAt: 2, content: "同一条输入" };
		const earlier: RuntimeTaskChatMessage = { ...last, id: "m1", createdAt: 1 };
		const initial: RuntimeTaskConversationHistoryPageResponse = {
			availability: "available",
			messages: [earlier, last],
			nextCursor: "old-page",
			notice: null,
			snapshotHeadCursor: "old-head",
			deltaMode: "full_page",
			detailLevel: "skeleton",
			provenanceRevision: "r1",
		};
		store.mergeHistoryPage(key, request, initial, 0);
		await store.flush();
		expect((await store.read(key))?.messages).toHaveLength(2);
		store.mergeHistoryPage(
			key,
			request,
			{
				...initial,
				messages: [last],
				nextCursor: "new-page",
				snapshotHeadCursor: "new-head",
				provenanceRevision: "r2",
			},
			0,
		);
		await store.flush();
		store.mergeHistoryPage(
			key,
			{ ...request, cursor: "old-page" },
			{ ...initial, messages: [earlier], nextCursor: null },
			0,
		);
		await store.flush();
		const page = await store.read(key);
		expect(page?.messages.map((m) => m.id)).toEqual(["m2"]);
		expect(page?.provenanceRevision).toBe("r2");
		expect(page?.nextCursor).toBe("new-page");
	});

	it("persists skeleton pages, prepends older pages, appends incremental deltas, hydrates bodies, and updates completeness", async () => {
		const rootDir = createTestRoot();
		const store = createTaskConversationHistoryCacheStore({ storageDirectoryPath: () => rootDir });
		const key = {
			workspaceId: "peer12345678~ws-remote",
			workspaceTaskId: "task-1",
			taskConversationSessionId: "task-1",
			taskIncarnationCreatedAtEpochMs: 1000,
		};

		const initialPage: RuntimeTaskConversationHistoryPageResponse = {
			availability: "available",
			messages: [{ id: "m2", role: "user", content: "run checks", createdAt: 2 }, skeletonToolMessage("m3", 1200)],
			nextCursor: "cursor-older",
			notice: null,
			snapshotHeadCursor: "head-v1",
			deltaMode: "full_page",
			detailLevel: "skeleton",
		};
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "task-1", taskConversationSessionId: "task-1", detailLevel: "skeleton" },
			initialPage,
			0,
		);
		await store.flush();

		let cached = await store.read(key);
		expect(cached?.completeness).toBe("skeleton_only");
		expect(cached?.messages.map((m) => m.id)).toEqual(["m2", "m3"]);
		expect(cached?.estimatedRemainingBodyBytes).toBe(1200);

		// Verify 0o600 permissions on index.json
		const indexStat = await stat(join(rootDir, "index.json"));
		expect(indexStat.mode & 0o777).toBe(0o600);

		// Load older page
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "task-1", taskConversationSessionId: "task-1", cursor: "cursor-older" },
			{
				availability: "available",
				messages: [{ id: "m1", role: "assistant", content: "initial greeting", createdAt: 1 }],
				nextCursor: null,
				notice: null,
				deltaMode: "full_page",
				detailLevel: "skeleton",
			},
			0,
		);
		// Append incremental update
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "task-1", taskConversationSessionId: "task-1", afterSnapshotCursor: "head-v1" },
			{
				availability: "available",
				messages: [{ id: "m4", role: "assistant", content: "all checks passed", createdAt: 4 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: "head-v2",
				deltaMode: "incremental_append",
				detailLevel: "skeleton",
			},
			0,
		);
		await store.flush();

		cached = await store.read(key);
		expect(cached?.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
		expect(cached?.nextCursor).toBeNull();
		expect(cached?.snapshotHeadCursor).toBe("head-v2");
		expect(cached?.completeness).toBe("skeleton_only");

		// Hydrate deferred body -> reaches full_downloaded
		store.mergeMessageBodies(
			key,
			{
				workspaceTaskId: "task-1",
				taskConversationSessionId: "task-1",
				snapshotHeadCursor: "head-v2",
				locators: [{ messageId: "m3", segmentThreadId: null, byteOffset: 200, subIndex: 0 }],
			},
			{
				availability: "available",
				bodies: [{ messageId: "m3", content: "FULL TOOL OUTPUT" }],
				notice: null,
			},
			0,
		);
		await store.flush();

		cached = await store.read(key);
		expect(cached?.completeness).toBe("full_downloaded");
		expect(cached?.cachedDeferredBodyCount).toBe(1);
		expect(cached?.estimatedRemainingBodyBytes).toBe(0);
		expect(cached?.messages.find((m) => m.id === "m3")?.content).toBe("FULL TOOL OUTPUT");
		expect(cached?.messages.find((m) => m.id === "m3")?.meta?.deferredBody).toBeUndefined();

		const listed = await store.listForWorkspace("peer12345678~ws-remote");
		expect(listed).toHaveLength(1);
		expect(listed[0]?.completeness).toBe("full_downloaded");
	});

	it("purges all cached sessions of a revoked peer and blocks late write-backs via purgeGeneration", async () => {
		const rootDir = createTestRoot();
		const store = createTaskConversationHistoryCacheStore({ storageDirectoryPath: () => rootDir });
		const peerId = "peerrevoked1";
		const key = {
			workspaceId: `${peerId}~ws-1`,
			workspaceTaskId: "t1",
			taskConversationSessionId: "t1",
		};
		const genBeforeRevoke = store.currentPurgeGenerationOfPeer(peerId);
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "t1", taskConversationSessionId: "t1" },
			{
				availability: "available",
				messages: [{ id: "m1", role: "assistant", content: "secret peer content", createdAt: 1 }],
				nextCursor: null,
				notice: null,
			},
			genBeforeRevoke,
		);
		await store.flush();
		expect(await store.read(key)).not.toBeNull();

		await store.removeAllOfPeer(peerId);
		expect(await store.read(key)).toBeNull();
		expect(await store.listForWorkspace(`${peerId}~ws-1`)).toEqual([]);

		// Late response from before revocation must NOT write back
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "t1", taskConversationSessionId: "t1" },
			{
				availability: "available",
				messages: [{ id: "m1", role: "assistant", content: "late writeback", createdAt: 1 }],
				nextCursor: null,
				notice: null,
			},
			genBeforeRevoke,
		);
		await store.flush();
		expect(await store.read(key)).toBeNull();
	});

	it("evicts least recently accessed sessions when disk budget is exceeded", async () => {
		const rootDir = createTestRoot();
		const store = createTaskConversationHistoryCacheStore({
			storageDirectoryPath: () => rootDir,
			maxTotalBytes: 2500,
		});
		const payload = "x".repeat(1500);
		const key1 = { workspaceId: "ws-local", workspaceTaskId: "t1", taskConversationSessionId: "t1" };
		const key2 = { workspaceId: "ws-local", workspaceTaskId: "t2", taskConversationSessionId: "t2" };

		store.mergeHistoryPage(
			key1,
			{ workspaceTaskId: "t1", taskConversationSessionId: "t1" },
			{
				availability: "available",
				messages: [{ id: "m1", role: "assistant", content: payload, createdAt: 1 }],
				nextCursor: null,
				notice: null,
			},
			0,
		);
		await store.flush();

		store.mergeHistoryPage(
			key2,
			{ workspaceTaskId: "t2", taskConversationSessionId: "t2" },
			{
				availability: "available",
				messages: [{ id: "m2", role: "assistant", content: payload, createdAt: 2 }],
				nextCursor: null,
				notice: null,
			},
			0,
		);
		await store.flush();

		expect(await store.read(key1)).toBeNull();
		expect(await store.read(key2)).not.toBeNull();
	});

	it("rejects late bodies/deltas from pre-rewind snapshots, skips baseline-less deltas, and preserves partially_available", async () => {
		const rootDir = createTestRoot();
		const store = createTaskConversationHistoryCacheStore({ storageDirectoryPath: () => rootDir });
		const key = {
			workspaceId: "ws-local",
			workspaceTaskId: "task-rewind",
			taskConversationSessionId: "task-rewind",
			taskIncarnationCreatedAtEpochMs: 5000,
		};

		// Baseline-less incremental_append must NOT persist as full_downloaded
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "task-rewind", taskConversationSessionId: "task-rewind", afterSnapshotCursor: "head-0" },
			{
				availability: "available",
				messages: [{ id: "m-orphan", role: "assistant", content: "orphan delta", createdAt: 1 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: "head-1",
				deltaMode: "incremental_append",
			},
			0,
		);
		await store.flush();
		expect(await store.read(key)).toBeNull();

		// Initial partially_available page with deferred m2
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "task-rewind", taskConversationSessionId: "task-rewind", detailLevel: "skeleton" },
			{
				availability: "partially_available",
				messages: [
					{ id: "m1", role: "user", content: "before rewind", createdAt: 1 },
					skeletonToolMessage("m2", 500),
				],
				nextCursor: null,
				notice: "部分会话记录损坏",
				snapshotHeadCursor: "head-v1",
				deltaMode: "full_page",
				detailLevel: "skeleton",
			},
			0,
		);
		// Incremental append preserves partially_available & notice
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "task-rewind", taskConversationSessionId: "task-rewind", afterSnapshotCursor: "head-v1" },
			{
				availability: "available",
				messages: [{ id: "m3", role: "assistant", content: "turn 2", createdAt: 3 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: "head-v2",
				deltaMode: "incremental_append",
			},
			0,
		);
		await store.flush();
		let cached = await store.read(key);
		expect(cached?.availability).toBe("partially_available");
		expect(cached?.notice).toBe("部分会话记录损坏");

		// Rewind reset_required replaces snapshot with same messageId "m2" at new content
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "task-rewind", taskConversationSessionId: "task-rewind", afterSnapshotCursor: "head-v2" },
			{
				availability: "available",
				messages: [
					{ id: "m1", role: "user", content: "rewound prompt", createdAt: 10 },
					skeletonToolMessage("m2", 700),
				],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: "head-rewound",
				deltaMode: "reset_required",
			},
			0,
		);
		// Late body response from pre-rewind head-v1 must be rejected!
		store.mergeMessageBodies(
			key,
			{
				workspaceTaskId: "task-rewind",
				taskConversationSessionId: "task-rewind",
				snapshotHeadCursor: "head-v1",
				locators: [{ messageId: "m2", segmentThreadId: null, byteOffset: 200, subIndex: 0 }],
			},
			{
				availability: "available",
				bodies: [{ messageId: "m2", content: "STALE PRE-REWIND BODY" }],
				notice: null,
			},
			0,
		);
		await store.flush();
		cached = await store.read(key);
		expect(cached?.messages.find((m) => m.id === "m2")?.content).toBe("");
		expect(cached?.messages.find((m) => m.id === "m2")?.meta?.deferredBody?.byteLength).toBe(700);
	});

	it("preserves already-downloaded older pages on legacy peer full_page reopen, guards clearSession incarnation, and refreshes LRU on read", async () => {
		const rootDir = createTestRoot();
		const store = createTaskConversationHistoryCacheStore({
			storageDirectoryPath: () => rootDir,
			maxTotalBytes: 4200,
		});
		const legacyKey = {
			workspaceId: "peerold12345~ws",
			workspaceTaskId: "t-legacy",
			taskConversationSessionId: "t-legacy",
			taskIncarnationCreatedAtEpochMs: 2000,
		};
		store.mergeHistoryPage(
			legacyKey,
			{ workspaceTaskId: "t-legacy", taskConversationSessionId: "t-legacy" },
			{
				availability: "available",
				messages: [{ id: "m2", role: "assistant", content: "page1", createdAt: 2 }],
				nextCursor: "older-cursor",
				notice: null,
			},
			0,
		);
		store.mergeHistoryPage(
			legacyKey,
			{ workspaceTaskId: "t-legacy", taskConversationSessionId: "t-legacy", cursor: "older-cursor" },
			{
				availability: "available",
				messages: [{ id: "m1", role: "user", content: "page2-older", createdAt: 1 }],
				nextCursor: null,
				notice: null,
			},
			0,
		);
		// Reopen on legacy peer (no snapshotHeadCursor, returns only page1 + older-cursor + new m3)
		store.mergeHistoryPage(
			legacyKey,
			{ workspaceTaskId: "t-legacy", taskConversationSessionId: "t-legacy" },
			{
				availability: "available",
				messages: [
					{ id: "m2", role: "assistant", content: "page1", createdAt: 2 },
					{ id: "m3", role: "assistant", content: "new-tail", createdAt: 3 },
				],
				nextCursor: "older-cursor",
				notice: null,
			},
			0,
		);
		await store.flush();
		const merged = await store.read(legacyKey);
		expect(merged?.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
		expect(merged?.nextCursor).toBeNull();

		// clearSession with wrong incarnation must NOT delete cached incarnation 2000
		expect(
			await store.clearSession({
				...legacyKey,
				taskIncarnationCreatedAtEpochMs: 1000,
			}),
		).toBe(false);
		expect(await store.read(legacyKey)).not.toBeNull();

		// True LRU eviction: write A, write B, read A (refreshes A), write C -> B should be evicted, A survives!
		const lruRoot = createTestRoot();
		const lruStore = createTaskConversationHistoryCacheStore({
			storageDirectoryPath: () => lruRoot,
			maxTotalBytes: 4200,
		});
		const body = "z".repeat(1200);
		const kA = { workspaceId: "ws-lru", workspaceTaskId: "A", taskConversationSessionId: "A" };
		const kB = { workspaceId: "ws-lru", workspaceTaskId: "B", taskConversationSessionId: "B" };
		const kC = { workspaceId: "ws-lru", workspaceTaskId: "C", taskConversationSessionId: "C" };

		lruStore.mergeHistoryPage(
			kA,
			{ workspaceTaskId: "A", taskConversationSessionId: "A" },
			{
				availability: "available",
				messages: [{ id: "a", role: "assistant", content: body, createdAt: 1 }],
				nextCursor: null,
				notice: null,
			},
			0,
		);
		await lruStore.flush();
		await new Promise((r) => setTimeout(r, 10));
		lruStore.mergeHistoryPage(
			kB,
			{ workspaceTaskId: "B", taskConversationSessionId: "B" },
			{
				availability: "available",
				messages: [{ id: "b", role: "assistant", content: body, createdAt: 2 }],
				nextCursor: null,
				notice: null,
			},
			0,
		);
		await lruStore.flush();
		await new Promise((r) => setTimeout(r, 10));
		// Read A to make A more recently accessed than B
		expect(await lruStore.read(kA)).not.toBeNull();
		await new Promise((r) => setTimeout(r, 10));
		lruStore.mergeHistoryPage(
			kC,
			{ workspaceTaskId: "C", taskConversationSessionId: "C" },
			{
				availability: "available",
				messages: [{ id: "c", role: "assistant", content: body, createdAt: 3 }],
				nextCursor: null,
				notice: null,
			},
			0,
		);
		await lruStore.flush();

		expect(await lruStore.read(kA)).not.toBeNull();
		expect(await lruStore.read(kB)).toBeNull();
		expect(await lruStore.read(kC)).not.toBeNull();
	});

	it("converges concurrent incremental_append deltas (A->B and A->C), rejects out-of-order reset_required, and drops stale non-snapshot nextCursor on growth", async () => {
		const rootDir = createTestRoot();
		const store = createTaskConversationHistoryCacheStore({
			storageDirectoryPath: () => rootDir,
		});
		const key = {
			workspaceId: "ws-concurrent",
			workspaceTaskId: "t-conc",
			taskConversationSessionId: "t-conc",
		};
		const encodeHead = (endByteOffset: number) =>
			Buffer.from(
				JSON.stringify({
					stableSnapshotFiles: [{ segmentThreadId: null, filePrefix: { endByteOffset } }],
				}),
			).toString("base64url");
		const headA = encodeHead(100);
		const headB = encodeHead(200);
		const headC = encodeHead(300);

		const w0 = store.allocateRequestOrderWatermark();
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "t-conc", taskConversationSessionId: "t-conc" },
			{
				availability: "available",
				messages: [{ id: "m1", role: "user", content: "A", createdAt: 1 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: headA,
				deltaMode: "full_page",
			},
			0,
			w0,
		);
		// Tab 1 advances A -> B
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "t-conc", taskConversationSessionId: "t-conc", afterSnapshotCursor: headA },
			{
				availability: "available",
				messages: [{ id: "m2", role: "assistant", content: "B", createdAt: 2 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: headB,
				deltaMode: "incremental_append",
			},
			0,
		);
		// Tab 2 concurrently queried from A and returns A -> C (superset): must merge cleanly and advance head to C!
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "t-conc", taskConversationSessionId: "t-conc", afterSnapshotCursor: headA },
			{
				availability: "available",
				messages: [
					{ id: "m2", role: "assistant", content: "B", createdAt: 2 },
					{
						id: "m3",
						role: "tool",
						content: "",
						createdAt: 3,
						meta: {
							deferredBody: {
								byteLength: 500,
								locator: { messageId: "m3", segmentThreadId: null, byteOffset: 250, subIndex: 0 },
							},
						},
					},
				],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: headC,
				deltaMode: "incremental_append",
			},
			0,
		);
		// Body fetch bound to headC must succeed
		store.mergeMessageBodies(
			key,
			{
				workspaceTaskId: "t-conc",
				taskConversationSessionId: "t-conc",
				snapshotHeadCursor: headC,
				locators: [{ messageId: "m3", segmentThreadId: null, byteOffset: 250, subIndex: 0 }],
			},
			{
				availability: "available",
				bodies: [{ messageId: "m3", content: "BODY-C" }],
				notice: null,
			},
			0,
		);
		await store.flush();
		const merged = await store.read(key);
		expect(merged?.snapshotHeadCursor).toBe(headC);
		expect(merged?.messages.map((m) => m.id)).toEqual(["m1", "m2", "m3"]);
		expect(merged?.messages[2]?.content).toBe("BODY-C");

		// Out-of-order reset_required: earlier request watermark must NOT overwrite newer committed reset
		const olderResetWatermark = store.allocateRequestOrderWatermark();
		const newerResetWatermark = store.allocateRequestOrderWatermark();
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "t-conc", taskConversationSessionId: "t-conc", afterSnapshotCursor: headC },
			{
				availability: "available",
				messages: [{ id: "m-new", role: "assistant", content: "REWIND-NEW", createdAt: 20 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: encodeHead(450),
				deltaMode: "reset_required",
			},
			0,
			newerResetWatermark,
		);
		store.mergeHistoryPage(
			key,
			{ workspaceTaskId: "t-conc", taskConversationSessionId: "t-conc", afterSnapshotCursor: headC },
			{
				availability: "available",
				messages: [{ id: "m-old", role: "assistant", content: "REWIND-STALE", createdAt: 10 }],
				nextCursor: null,
				notice: null,
				snapshotHeadCursor: encodeHead(400),
				deltaMode: "reset_required",
			},
			0,
			olderResetWatermark,
		);
		await store.flush();
		const afterRace = await store.read(key);
		expect(afterRace?.messages.map((m) => m.id)).toEqual(["m-new"]);

		// Non-snapshot retained-messages refresh with new tail message must NOT keep invalidated old nextCursor
		const retainedKey = {
			workspaceId: "ws-retained",
			workspaceTaskId: "t-ret",
			taskConversationSessionId: "t-ret",
		};
		store.mergeHistoryPage(
			retainedKey,
			{ workspaceTaskId: "t-ret", taskConversationSessionId: "t-ret" },
			{
				availability: "partially_available",
				messages: [{ id: "r2", role: "assistant", content: "msg2", createdAt: 2 }],
				nextCursor: "retained-cursor-rev1-p1",
				notice: "retained",
			},
			0,
		);
		store.mergeHistoryPage(
			retainedKey,
			{ workspaceTaskId: "t-ret", taskConversationSessionId: "t-ret", cursor: "retained-cursor-rev1-p1" },
			{
				availability: "partially_available",
				messages: [{ id: "r1", role: "user", content: "msg1", createdAt: 1 }],
				nextCursor: "retained-cursor-rev1-p0",
				notice: "retained",
			},
			0,
		);
		// Refresh after new retained message r3 arrives (invalidating rev1 cursors): must adopt rev2 nextCursor
		store.mergeHistoryPage(
			retainedKey,
			{ workspaceTaskId: "t-ret", taskConversationSessionId: "t-ret" },
			{
				availability: "partially_available",
				messages: [
					{ id: "r2", role: "assistant", content: "msg2", createdAt: 2 },
					{ id: "r3", role: "assistant", content: "msg3", createdAt: 3 },
				],
				nextCursor: "retained-cursor-rev2-p1",
				notice: "retained",
			},
			0,
		);
		await store.flush();
		const retained = await store.read(retainedKey);
		expect(retained?.nextCursor).toBe("retained-cursor-rev2-p1");
		expect(retained?.messages.map((m) => m.id)).toEqual(["r2", "r3"]);
	});
});
