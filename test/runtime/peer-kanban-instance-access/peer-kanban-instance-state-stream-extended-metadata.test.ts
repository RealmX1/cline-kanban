import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import type {
	RuntimeLiveTaskResourceUsageSnapshot,
	RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId,
} from "../../../src/core/api-contract";
import {
	PEER_KANBAN_INSTANCE_STATE_STREAM_PATH,
	type PeerKanbanInstanceStateStreamServerMessage,
} from "../../../src/core/peer-kanban-instance-state-stream-contract";
import type { PairedPeerKanbanInstanceRecordWithAccessToken } from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { createPeerKanbanInstanceStateStreamClientManager } from "../../../src/server/peer-kanban-instance-state-stream-client";

const PEER_ID = "aaaaaaaaaaaa";

async function startMockPeerStateStreamServer(): Promise<{
	port: number;
	waitForClient: () => Promise<WebSocket>;
	sendToAll: (message: PeerKanbanInstanceStateStreamServerMessage) => void;
	close: () => Promise<void>;
}> {
	const wss = new WebSocketServer({ noServer: true });
	const clients = new Set<WebSocket>();
	let resolveFirstClient: ((ws: WebSocket) => void) | null = null;
	const firstClientPromise = new Promise<WebSocket>((resolve) => {
		resolveFirstClient = resolve;
	});
	const server: Server = createServer((_req, res) => {
		res.statusCode = 404;
		res.end();
	});
	server.on("upgrade", (request, socket, head) => {
		if (!request.url?.startsWith(PEER_KANBAN_INSTANCE_STATE_STREAM_PATH)) {
			socket.destroy();
			return;
		}
		wss.handleUpgrade(request, socket, head, (ws) => {
			clients.add(ws);
			ws.on("close", () => clients.delete(ws));
			resolveFirstClient?.(ws);
			resolveFirstClient = null;
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address() as AddressInfo;
	return {
		port: address.port,
		waitForClient: () => firstClientPromise,
		sendToAll: (message) => {
			const serialized = JSON.stringify(message);
			for (const client of clients) {
				client.send(serialized);
			}
		},
		close: async () => {
			for (const client of clients) client.terminate();
			await new Promise<void>((resolve) => wss.close(() => resolve()));
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}

function makePairedPeer(port: number): PairedPeerKanbanInstanceRecordWithAccessToken {
	return {
		persistentKanbanInstanceId: PEER_ID,
		displayName: "Owning-M2",
		ingressBaseUrl: `http://127.0.0.1:${port}`,
		ingressEndpoints: [{ id: "ep-1", label: "Direct", baseUrl: `http://127.0.0.1:${port}`, kind: "direct_network" }],
		grantId: "grant-1",
		accessToken: "secret-token",
		addedAtEpochMs: 1_000,
		tlsCertificateSha256Fingerprint: null,
	};
}

describe("peer-kanban-instance-state-stream-client 扩展元数据消息（P2 资源/排队 + L1 未读红点）", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	it("接收资源占用、排队 Prompt 与未读交棒红点快照/增量并完成 workspaceId 限定化", async () => {
		const mockServer = await startMockPeerStateStreamServer();
		cleanups.push(() => mockServer.close());

		const receivedResources: Array<{ workspaceId: string; snapshots: RuntimeLiveTaskResourceUsageSnapshot[] }> = [];
		const receivedQueues: Array<{
			workspaceId: string;
			projectedEntriesByTaskId: RuntimeQueuedTaskPromptDeliveryProjectionsByTaskId;
		}> = [];
		const receivedUnreadSnapshots: Array<Record<string, string[]>> = [];
		const receivedUnreadUpdates: Array<{ workspaceId: string; unreadTaskIds: string[] }> = [];

		let resolveConnected!: () => void;
		const connected = new Promise<void>((resolve) => {
			resolveConnected = resolve;
		});
		let resolveAllReceived!: () => void;
		const allReceived = new Promise<void>((resolve) => {
			resolveAllReceived = resolve;
		});
		const checkDone = () => {
			if (
				receivedResources.length >= 1 &&
				receivedQueues.length >= 1 &&
				receivedUnreadSnapshots.length >= 1 &&
				receivedUnreadUpdates.length >= 1
			) {
				resolveAllReceived();
			}
		};

		const manager = createPeerKanbanInstanceStateStreamClientManager({
			onConnected: () => resolveConnected(),
			onProjectsUpdated: () => {},
			onWorkspaceStateUpdated: () => {},
			onTaskSessionSummariesUpdated: () => {},
			onTaskResourceUsageSnapshotsUpdated: (_peerId, qualifiedWorkspaceId, snapshots) => {
				receivedResources.push({ workspaceId: qualifiedWorkspaceId, snapshots });
				checkDone();
			},
			onQueuedTaskPromptDeliveriesUpdated: (_peerId, qualifiedWorkspaceId, projectedEntriesByTaskId) => {
				receivedQueues.push({ workspaceId: qualifiedWorkspaceId, projectedEntriesByTaskId });
				checkDone();
			},
			onUnreadHandoffTasksSnapshot: (_peerId, qualifiedMap) => {
				receivedUnreadSnapshots.push(qualifiedMap);
				checkDone();
			},
			onUnreadHandoffTasksUpdated: (_peerId, qualifiedWorkspaceId, unreadTaskIds) => {
				receivedUnreadUpdates.push({ workspaceId: qualifiedWorkspaceId, unreadTaskIds });
				checkDone();
			},
			onWorkspaceUnavailable: () => {},
			onAccessDenied: () => {},
			onProtocolMismatch: () => {},
			onStreamUnsupported: () => {},
			onDisconnected: () => {},
		});
		cleanups.push(() => manager.close());

		manager.syncPairedPeers([makePairedPeer(mockServer.port)]);
		manager.setActive(true);
		await mockServer.waitForClient();

		mockServer.sendToAll({
			type: "peer_stream_hello",
			runtimeGenerationId: "gen-1",
			owningInstanceAdvertisedAccess: {
				grantedPermissionLevel: "operate",
				acceptsNewTasksFromPeerInstances: true,
				releasesTasksToPeerInstances: false,
				acceptsPeerFileTransfers: false,
				peerProtocolVersionCompatible: true,
				defaultAgentId: "codex",
			},
		});
		await connected;

		mockServer.sendToAll({
			type: "peer_task_resource_usage_snapshots_updated",
			workspaceId: "repo-alpha",
			snapshots: [
				{
					workspaceId: "repo-alpha",
					attributedTaskCardId: "t1",
					sampledAtEpochMs: 123_456,
					attributedProcessCount: 2,
					residentSetSizeKibibytesSumUpperBound: 262_144,
					cpuPercentOfOneCoreOverLastSampleInterval: 12.5,
					survivedSessionRootExitProcessCount: 0,
					survivedSessionRootExitResidentSetSizeKibibytesSum: 0,
					agentHarnessRootPhysicalFootprintBytes: 128 * 1024 * 1024,
					processCountByProcessClassification: { agent: 1, child: 1 },
					residentSetSizeKibibytesSumUpperBoundByProcessClassification: { agent: 200_000, child: 62_144 },
					mcpServerInstances: [],
					modelTokenUsageAcrossTaskSessions: null,
					latestWorktreeDiskUsageBytes: null,
				},
			],
		});
		mockServer.sendToAll({
			type: "peer_queued_task_prompt_deliveries_updated",
			workspaceId: "repo-alpha",
			projectedEntriesByTaskId: {
				t1: [
					{
						queueEntryId: "req-1",
						taskId: "t1",
						deliveryState: "queued",
						textPreview: "继续修复测试",
						textLength: 6,
						deliverTogetherWithNextQueuedEntry: false,
						dispatchBlockReason: null,
						awaitsHumanReconfirmationAfterRuntimeRestart: false,
						deliveryAttemptCount: 0,
						lastAttemptedAt: null,
						lastDeliveryFailureNote: null,
						sourcePromptLibraryEntryId: null,
						sourcePromptLibraryEntryTextChangedSinceEnqueue: null,
						enqueuedAt: 1_000,
						expiresAt: 10_000,
						settledAt: null,
					},
				],
			},
		});
		mockServer.sendToAll({
			type: "peer_unread_handoff_tasks_snapshot",
			unreadTaskIdsByWorkspaceId: {
				"repo-alpha": ["t1"],
				"repo-beta": ["t2"],
			},
		});
		mockServer.sendToAll({
			type: "peer_unread_handoff_tasks_updated",
			workspaceId: "repo-alpha",
			unreadTaskIds: [],
		});

		await allReceived;

		expect(receivedResources).toEqual([
			expect.objectContaining({
				workspaceId: `${PEER_ID}~repo-alpha`,
				snapshots: [
					expect.objectContaining({
						workspaceId: `${PEER_ID}~repo-alpha`,
						attributedTaskCardId: "t1",
						residentSetSizeKibibytesSumUpperBound: 262_144,
					}),
				],
			}),
		]);
		expect(receivedQueues).toEqual([
			expect.objectContaining({
				workspaceId: `${PEER_ID}~repo-alpha`,
				projectedEntriesByTaskId: {
					t1: [expect.objectContaining({ queueEntryId: "req-1", taskId: "t1" })],
				},
			}),
		]);
		expect(receivedUnreadSnapshots).toEqual([
			{
				[`${PEER_ID}~repo-alpha`]: ["t1"],
				[`${PEER_ID}~repo-beta`]: ["t2"],
			},
		]);
		expect(receivedUnreadUpdates).toEqual([
			{
				workspaceId: `${PEER_ID}~repo-alpha`,
				unreadTaskIds: [],
			},
		]);
	});
});
