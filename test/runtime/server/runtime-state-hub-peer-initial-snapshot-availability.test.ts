import { EventEmitter } from "node:events";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
	type RuntimeProjectSummary,
	type RuntimeStateStreamMessage,
	type RuntimeStateStreamSnapshotMessage,
	type RuntimeWorkspaceStateResponse,
	runtimeWorkspaceStateResponseSchema,
} from "../../../src/core/api-contract";
import { applyRuntimeStateEntityUpdate } from "../../../src/core/runtime-state-stream-entity-synchronization";
import { bumpPeerKanbanInstanceConfigurationGeneration } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	type PeerKanbanInstanceRuntimeStateSource,
	PeerKanbanInstanceWorkspaceStateUnavailableError,
} from "../../../src/server/peer-kanban-instance-runtime-state-source";
import { createRuntimeStateHub } from "../../../src/server/runtime-state-hub";
import { createTempDir } from "../../utilities/temp-dir";

class InMemoryStateStreamClient extends EventEmitter {
	readyState: number = WebSocket.OPEN;
	bufferedAmount = 0;
	readonly messages: RuntimeStateStreamMessage[] = [];
	send(serializedPayload: string): void {
		this.messages.push(JSON.parse(serializedPayload) as RuntimeStateStreamMessage);
	}
	close(): void {
		if (this.readyState === WebSocket.CLOSED) return;
		this.readyState = WebSocket.CLOSED;
		this.emit("close");
	}
	terminate(): void {
		this.close();
	}
}

function makeWorkspaceState(workspaceId: string, revision: number): RuntimeWorkspaceStateResponse {
	return runtimeWorkspaceStateResponseSchema.parse({
		repoPath: `/peer/${workspaceId}`,
		statePath: `/peer/${workspaceId}/workspace.json`,
		revision,
		git: { currentBranch: "main", defaultBranch: "main", branches: [] },
		board: { columns: [] },
		sessions: {},
	});
}

function makePeerProjectSummary(
	qualifiedWorkspaceId: string,
	availability: RuntimeProjectSummary["availability"] = { status: "available" },
): RuntimeProjectSummary {
	return {
		id: qualifiedWorkspaceId,
		path: `/peer/${qualifiedWorkspaceId}`,
		name: "lease-your-mac",
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		availability,
		owningPeerKanbanInstance: {
			persistentKanbanInstanceId: qualifiedWorkspaceId.split("~")[0],
			displayName: "M4 MM",
			grantId: "grant-1",
			reachabilityStatus: availability.status === "available" ? "reachable" : "unreachable",
			lastSuccessfulReadAtEpochMs: 1_000,
			grantedPermissionLevel: "act_as_user",
			acceptsNewTasksFromPeerInstances: true,
			releasesTasksToPeerInstances: true,
			peerProtocolVersionCompatible: true,
			defaultAgentId: "claude",
			reachabilityFailureReasonCode: null,
			activeIngressEndpointId: "ep-1",
			activeIngressEndpointLabel: null,
			activeIngressEndpointBaseUrl: "https://100.90.180.11:3611",
			configuredIngressEndpointCount: 1,
			transportSecurityMode: "tls_pinned_cert",
			activeStateTransport: "state_stream_ws",
		},
	};
}

function makeLocalProjectSummary(): RuntimeProjectSummary {
	return {
		id: "cline-kanban",
		path: "/local/cline-kanban",
		name: "cline-kanban",
		taskCounts: { backlog: 0, in_progress: 0, review: 0, validation: 0, trash: 0 },
		inProgressTaskDetails: [],
		crossProjectTaskSwitcherEntries: [],
		availability: { status: "available" },
	};
}

// 与 web-ui RuntimeStateStreamVersionedReceiver.snapshotHasWorkspaceStateIfAvailable 等价的不变式检查。
function isSnapshotConsistentForReceiver(snapshot: RuntimeStateStreamSnapshotMessage): boolean {
	if (snapshot.currentProjectId === null || snapshot.workspaceState !== null) return true;
	const project = snapshot.projects.find((entry) => entry.id === snapshot.currentProjectId);
	return project?.availability.status === "unavailable";
}

function reconstructClientSnapshotFromVersionedMessages(
	messages: readonly RuntimeStateStreamMessage[],
): RuntimeStateStreamSnapshotMessage | null {
	let current: RuntimeStateStreamSnapshotMessage | null = null;
	for (const message of messages) {
		if (message.type === "state_snapshot_v2") {
			current = message.snapshot;
		} else if (message.type === "state_delta_v2" && current) {
			current = applyRuntimeStateEntityUpdate(current, message.update);
		}
	}
	return current;
}

describe("runtime-state-hub 远端项目首帧一致性与连接复用", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) {
			await cleanup();
		}
		vi.restoreAllMocks();
	});

	function setupHubWithInMemoryUpgrade(options: {
		peerSource: PeerKanbanInstanceRuntimeStateSource;
		initialPeerWorkspaceSnapshotWaitMs?: number;
		peerStateStreamIdleDeactivationGraceMs?: number;
		onBuildProjectsPayload?: () => Promise<void> | void;
	}) {
		const temporaryHome = createTempDir("runtime-state-hub-peer-initial-");
		const previousHome = process.env.HOME;
		process.env.HOME = temporaryHome.path;
		cleanups.push(() => {
			process.env.HOME = previousHome;
			temporaryHome.cleanup();
		});
		const clientsToAccept: InMemoryStateStreamClient[] = [];
		vi.spyOn(WebSocketServer.prototype, "handleUpgrade").mockImplementation((_request, _socket, _head, accept) => {
			const nextClient = clientsToAccept.shift();
			if (!nextClient) throw new Error("unexpected upgrade without prepared InMemoryStateStreamClient");
			accept(nextClient as unknown as WebSocket, _request);
		});
		const localState = makeWorkspaceState("cline-kanban", 1);
		const hub = createRuntimeStateHub({
			runtimeStateBroadcastCostRecorder: null,
			initialPeerWorkspaceSnapshotWaitMs: options.initialPeerWorkspaceSnapshotWaitMs,
			peerStateStreamIdleDeactivationGraceMs: options.peerStateStreamIdleDeactivationGraceMs,
			peerKanbanInstanceRuntimeStateSource: options.peerSource,
			workspaceRegistry: {
				resolveWorkspaceForStream: async () => ({
					status: "available",
					projectId: "cline-kanban",
					workspacePath: temporaryHome.path,
				}),
				buildProjectsPayloadUsingCachedRuntimeProjectAvailability: async () => {
					await options.onBuildProjectsPayload?.();
					return {
						currentProjectId: "cline-kanban",
						projects: [makeLocalProjectSummary()],
					};
				},
				buildWorkspaceStateSnapshot: async () => localState,
			},
		});
		cleanups.push(async () => {
			await hub.close();
		});
		const connectClient = (requestedWorkspaceId: string | null) => {
			const client = new InMemoryStateStreamClient();
			clientsToAccept.push(client);
			const transportSocket = new Socket();
			cleanups.push(() => {
				client.close();
				transportSocket.destroy();
			});
			const request = new IncomingMessage(transportSocket);
			request.url = "/api/runtime/ws?stateProtocolVersion=2";
			hub.handleUpgrade(request, transportSocket, Buffer.alloc(0), {
				requestedWorkspaceId,
				initialWorkspaceMetadataProbeScope: null,
			});
			return client;
		};
		return { hub, connectClient };
	}

	it("对端离线且目录刷新挂起时本机首帧可用，对端恢复只更新目录", async () => {
		const peerId = "aaaaaaaaaaaa~project-a";
		let peer = makePeerProjectSummary(peerId, {
			status: "unavailable",
			reason: "owning_peer_kanban_instance_unreachable",
		});
		let finishRefresh!: (changed: boolean) => void;
		const refresh = new Promise<boolean>((resolve) => {
			finishRefresh = resolve;
		});
		const catalog: { changed: (() => void) | null } = { changed: null };
		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(() => refresh),
			setProjectCatalogsChangedListener: (listener) => {
				catalog.changed = listener;
			},
			listPeerProjectSummaries: () => [peer],
			readWorkspaceState: vi.fn(async () => makeWorkspaceState(peerId, 9)),
		};
		const { connectClient } = setupHubWithInMemoryUpgrade({ peerSource });
		const client = connectClient("cline-kanban");
		const snapshot = () => reconstructClientSnapshotFromVersionedMessages(client.messages);
		try {
			await vi.waitFor(() => {
				expect(peerSource.refreshProjectCatalogs).toHaveBeenCalled();
				expect(snapshot()).toMatchObject({ currentProjectId: "cline-kanban", workspaceState: { revision: 1 } });
			});
			expect(snapshot()?.projects.find((project) => project.id === peerId)?.availability.status).toBe("unavailable");
		} finally {
			finishRefresh(true);
		}
		const localState = snapshot()?.workspaceState;
		peer = makePeerProjectSummary(peerId);
		catalog.changed?.();
		await vi.waitFor(() => {
			expect(snapshot()?.projects.find((project) => project.id === peerId)?.availability.status).toBe("available");
		});
		expect(snapshot()?.currentProjectId).toBe("cline-kanban");
		expect(snapshot()?.workspaceState).toEqual(localState);
		expect(peerSource.readWorkspaceState).not.toHaveBeenCalled();
	});

	it("目录标 available 但首帧读取失败（滞回/握手存活超时/peer_reported_error）时首帧与后续 projects_updated/recovery 均维持 unavailable 一致性", async () => {
		const peerProjectId = "kimqcvgglqm5~lease-your-mac";
		let peerSummaries: RuntimeProjectSummary[] = [makePeerProjectSummary(peerProjectId, { status: "available" })];
		const catalogChangedListenerRef: { current: (() => void) | null } = { current: null };

		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(async () => false),
			setProjectCatalogsChangedListener: (listener) => {
				catalogChangedListenerRef.current = listener;
			},
			listPeerProjectSummaries: () => peerSummaries,
			readWorkspaceState: vi.fn(async () => {
				throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
					"owning_peer_kanban_instance_reported_error",
					"对端返回临时错误",
				);
			}),
		};

		const { hub, connectClient } = setupHubWithInMemoryUpgrade({ peerSource });
		const client = connectClient(peerProjectId);

		await vi.waitFor(() => {
			expect(client.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
		});

		const firstSnapshotMessage = client.messages.find((message) => message.type === "state_snapshot_v2");
		expect(firstSnapshotMessage?.type).toBe("state_snapshot_v2");
		if (firstSnapshotMessage?.type !== "state_snapshot_v2") throw new Error("expected state_snapshot_v2");
		expect(firstSnapshotMessage.workspaceId).toBe(peerProjectId);
		expect(firstSnapshotMessage.snapshot.currentProjectId).toBe(peerProjectId);
		expect(firstSnapshotMessage.snapshot.workspaceState).toBeNull();
		expect(isSnapshotConsistentForReceiver(firstSnapshotMessage.snapshot)).toBe(true);
		expect(
			firstSnapshotMessage.snapshot.projects.find((project) => project.id === peerProjectId)?.availability,
		).toEqual({
			status: "unavailable",
			reason: "owning_peer_kanban_instance_reported_error",
		});

		// 等待基线期间触发全局 projects_updated（目录仍报 available）：绝不能把目标项目翻回 available 或漂回本机项目。
		peerSummaries = [
			{
				...makePeerProjectSummary(peerProjectId, { status: "available" }),
				taskCounts: { backlog: 1, in_progress: 0, review: 0, validation: 0, trash: 0 },
			},
		];
		await hub.broadcastRuntimeProjectsUpdated(null);
		await vi.waitFor(() => {
			const reconstructed = reconstructClientSnapshotFromVersionedMessages(client.messages);
			expect(reconstructed?.projects.find((project) => project.id === peerProjectId)?.taskCounts.backlog).toBe(1);
		});
		const afterProjectsBroadcast = reconstructClientSnapshotFromVersionedMessages(client.messages);
		expect(afterProjectsBroadcast?.currentProjectId).toBe(peerProjectId);
		expect(afterProjectsBroadcast?.workspaceState).toBeNull();
		expect(afterProjectsBroadcast && isSnapshotConsistentForReceiver(afterProjectsBroadcast)).toBe(true);

		// 浏览器发起 request_state_snapshot_v2：服务端不能因 runtimeStateWorkspaceIdByClient 为空而把 currentProjectId 漂回本机。
		const snapshotCountBeforeRecovery = client.messages.filter((m) => m.type === "state_snapshot_v2").length;
		client.emit("message", JSON.stringify({ type: "request_state_snapshot_v2" }), false);
		await vi.waitFor(() => {
			expect(client.messages.filter((m) => m.type === "state_snapshot_v2").length).toBeGreaterThan(
				snapshotCountBeforeRecovery,
			);
		});
		const recoverySnapshot = client.messages.filter((m) => m.type === "state_snapshot_v2").at(-1);
		expect(recoverySnapshot?.type).toBe("state_snapshot_v2");
		if (recoverySnapshot?.type !== "state_snapshot_v2") throw new Error("expected recovery state_snapshot_v2");
		expect(recoverySnapshot.snapshot.currentProjectId).toBe(peerProjectId);
		expect(recoverySnapshot.snapshot.workspaceState).toBeNull();
		expect(isSnapshotConsistentForReceiver(recoverySnapshot.snapshot)).toBe(true);

		// 若目录随后提供更精确的不可用原因（access_denied），应保留更精确原因而非被首帧通用原因覆盖。
		peerSummaries = [
			makePeerProjectSummary(peerProjectId, {
				status: "unavailable",
				reason: "owning_peer_kanban_instance_access_denied",
			}),
		];
		catalogChangedListenerRef.current?.();
		await vi.waitFor(() => {
			const reconstructed = reconstructClientSnapshotFromVersionedMessages(client.messages);
			expect(reconstructed?.projects.find((project) => project.id === peerProjectId)?.availability).toEqual({
				status: "unavailable",
				reason: "owning_peer_kanban_instance_access_denied",
			});
		});
	});

	it("慢对端超过首帧有界等待上限时先发一致 unavailable 首帧，后台读取完成后自动升级推送基线快照", async () => {
		const peerProjectId = "kimqcvgglqm5~lease-your-mac";
		let resolveSlowRead!: (state: RuntimeWorkspaceStateResponse) => void;
		const slowReadPromise = new Promise<RuntimeWorkspaceStateResponse>((resolve) => {
			resolveSlowRead = resolve;
		});

		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(async () => false),
			setProjectCatalogsChangedListener: () => undefined,
			listPeerProjectSummaries: () => [makePeerProjectSummary(peerProjectId, { status: "available" })],
			readWorkspaceState: vi.fn(() => slowReadPromise),
		};

		const { connectClient } = setupHubWithInMemoryUpgrade({
			peerSource,
			initialPeerWorkspaceSnapshotWaitMs: 60,
		});
		const client = connectClient(peerProjectId);

		// 应在有界等待（60ms）后迅速收到一致的 unavailable 首帧，不卡死。
		await vi.waitFor(
			() => {
				expect(client.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
			},
			{ timeout: 1_500 },
		);
		const firstSnapshot = client.messages.find((message) => message.type === "state_snapshot_v2");
		expect(firstSnapshot?.type).toBe("state_snapshot_v2");
		if (firstSnapshot?.type !== "state_snapshot_v2") throw new Error("expected first state_snapshot_v2");
		expect(firstSnapshot.snapshot.workspaceState).toBeNull();
		expect(isSnapshotConsistentForReceiver(firstSnapshot.snapshot)).toBe(true);

		// 后台读取最终返回：服务端立刻向等待基线的客户端补发带完整看板的 state_snapshot_v2。
		const hydratedState = makeWorkspaceState(peerProjectId, 7);
		resolveSlowRead(hydratedState);
		await vi.waitFor(() => {
			const snapshots = client.messages.filter((message) => message.type === "state_snapshot_v2");
			expect(snapshots.length).toBeGreaterThanOrEqual(2);
			expect(snapshots.at(-1)?.snapshot.workspaceState?.revision).toBe(7);
		});
	});

	it("冷启动打开目录缺项的远端项目时只等待目标对端目录刷新；目标完全不存在时安全回退本机默认项目", async () => {
		const peerProjectId = "kimqcvgglqm5~removed-project";
		const refreshProjectCatalogs = vi.fn(async () => false);
		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs,
			setProjectCatalogsChangedListener: () => undefined,
			listPeerProjectSummaries: () => [],
			readWorkspaceState: vi.fn(async () => {
				throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
					"owning_peer_kanban_instance_unreachable",
					"目标项目已取消配对",
				);
			}),
		};

		const { connectClient } = setupHubWithInMemoryUpgrade({ peerSource });
		const client = connectClient(peerProjectId);

		await vi.waitFor(() => {
			expect(client.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
		});
		expect(refreshProjectCatalogs).toHaveBeenCalledWith({ onlyPersistentKanbanInstanceId: "kimqcvgglqm5" });
		const snapshot = client.messages.find((message) => message.type === "state_snapshot_v2");
		expect(snapshot?.type).toBe("state_snapshot_v2");
		if (snapshot?.type !== "state_snapshot_v2") throw new Error("expected fallback state_snapshot_v2");
		// 不得下发 currentProjectId 不在 projects 且 workspaceState 为 null 的破损快照，应回退到本机项目。
		expect(snapshot.snapshot.currentProjectId).toBe("cline-kanban");
		expect(snapshot.snapshot.workspaceState).not.toBeNull();
		expect(isSnapshotConsistentForReceiver(snapshot.snapshot)).toBe(true);
	});

	it("优先调用暖 state_stream_ws 首帧通道、单标签切换宽限期内不断开状态流，且 recheck 立即触发恢复", async () => {
		const peerProjectId = "kimqcvgglqm5~lease-your-mac";
		const streamConsumptionHistory: boolean[] = [];
		const watchedSnapshots: Array<string[]> = [];
		let shouldFailInitialRead = true;

		const readWorkspaceStatePreferringPeerStateStream = vi.fn(async (workspaceId: string) => {
			if (shouldFailInitialRead) {
				throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
					"owning_peer_kanban_instance_unreachable",
					"瞬断",
				);
			}
			return makeWorkspaceState(workspaceId, 9);
		});
		const readWorkspaceState = vi.fn(async (workspaceId: string) => makeWorkspaceState(workspaceId, 10));
		const forceRecheckPeer = vi.fn(async () => {
			shouldFailInitialRead = false;
			return true;
		});

		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(async () => false),
			setProjectCatalogsChangedListener: () => undefined,
			setActiveStreamConsumption: (active) => {
				streamConsumptionHistory.push(active);
			},
			setWatchedPeerWorkspaceIds: (workspaceIds) => {
				watchedSnapshots.push([...workspaceIds].sort());
			},
			forceRecheckPeer,
			listPeerProjectSummaries: () => [makePeerProjectSummary(peerProjectId, { status: "available" })],
			readWorkspaceState,
			readWorkspaceStatePreferringPeerStateStream,
		};

		const { connectClient } = setupHubWithInMemoryUpgrade({
			peerSource,
			peerStateStreamIdleDeactivationGraceMs: 80,
		});

		// 1. 先连本机项目（模拟单标签页）：激活状态流。
		const localClient = connectClient("cline-kanban");
		await vi.waitFor(() => {
			expect(localClient.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
		});
		expect(streamConsumptionHistory.length).toBeGreaterThan(0);
		expect(streamConsumptionHistory.every(Boolean)).toBe(true);

		// 2. 单标签页切到远端项目：先关闭旧 WS，立刻建新 WS——宽限期内不应立刻触发 setActiveStreamConsumption(false)。
		localClient.close();
		expect(streamConsumptionHistory.every(Boolean)).toBe(true);
		const peerClient = connectClient(peerProjectId);

		await vi.waitFor(() => {
			expect(peerClient.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
		});
		expect(readWorkspaceStatePreferringPeerStateStream).toHaveBeenCalledTimes(1);
		expect(watchedSnapshots.some((ids) => ids.includes(peerProjectId))).toBe(true);
		expect(streamConsumptionHistory.every(Boolean)).toBe(true);

		// 3. 客户端发起 recheck_peer_project_availability：forceRecheckPeer 完成后立即 poll 升级基线。
		peerClient.emit("message", JSON.stringify({ type: "recheck_peer_project_availability" }), false);
		await vi.waitFor(() => {
			expect(forceRecheckPeer).toHaveBeenCalledWith(peerProjectId);
			const snapshots = peerClient.messages.filter((m) => m.type === "state_snapshot_v2");
			expect(snapshots.at(-1)?.snapshot.workspaceState?.revision).toBe(10);
		});

		// 4. 全部浏览器客户端断开并超过宽限期后，才真正停用状态流。
		peerClient.close();
		await vi.waitFor(
			() => {
				expect(streamConsumptionHistory.at(-1)).toBe(false);
			},
			{ timeout: 1_500 },
		);
	});

	it("F1/F4：冷启动目录刷新挂起也计入首帧总预算，不超时也不误切本机项目，待目录与看板到达后平滑升级", async () => {
		const peerProjectId = "kimqcvgglqm5~lease-your-mac";
		const catalogResolvers: Array<() => void> = [];
		let directoryPending = true;
		let summaries: RuntimeProjectSummary[] = [];

		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						if (!directoryPending) {
							resolve(false);
							return;
						}
						catalogResolvers.push(() => {
							directoryPending = false;
							summaries = [makePeerProjectSummary(peerProjectId, { status: "available" })];
							resolve(true);
						});
					}),
			),
			setProjectCatalogsChangedListener: () => undefined,
			isPeerProjectDirectoryPending: () => directoryPending,
			listPeerProjectSummaries: () => summaries,
			readWorkspaceState: vi.fn(async () => makeWorkspaceState(peerProjectId, 11)),
		};

		const { connectClient } = setupHubWithInMemoryUpgrade({
			peerSource,
			initialPeerWorkspaceSnapshotWaitMs: 50,
		});
		const client = connectClient(peerProjectId);

		// 目录仍挂起时，必须在 50ms 预算内发出首帧，且保留远端项目 ID 与 unavailable 占位条目（不误切回本机）。
		await vi.waitFor(
			() => {
				expect(client.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
			},
			{ timeout: 1_500 },
		);
		const firstSnapshot = client.messages.find((message) => message.type === "state_snapshot_v2");
		expect(firstSnapshot?.type).toBe("state_snapshot_v2");
		if (firstSnapshot?.type !== "state_snapshot_v2") throw new Error("expected first state_snapshot_v2");
		expect(firstSnapshot.snapshot.currentProjectId).toBe(peerProjectId);
		expect(firstSnapshot.snapshot.workspaceState).toBeNull();
		expect(isSnapshotConsistentForReceiver(firstSnapshot.snapshot)).toBe(true);

		// 释放慢目录：后台读取随之完成并自动向客户端补发完整看板基线。
		for (const release of catalogResolvers.splice(0)) release();
		await vi.waitFor(() => {
			const snapshots = client.messages.filter((message) => message.type === "state_snapshot_v2");
			expect(snapshots.length).toBeGreaterThanOrEqual(2);
			expect(snapshots.at(-1)?.snapshot.currentProjectId).toBe(peerProjectId);
			expect(snapshots.at(-1)?.snapshot.workspaceState?.revision).toBe(11);
		});
	});

	it("F2：配置变更或撤权后，旧连接超时读取的迟到响应绝不向已被拒绝的新连接推送旧看板", async () => {
		const peerProjectId = "kimqcvgglqm5~lease-your-mac";
		let resolveOldRead!: (state: RuntimeWorkspaceStateResponse) => void;
		let readAttempt = 0;
		let peerSummaries: RuntimeProjectSummary[] = [makePeerProjectSummary(peerProjectId, { status: "available" })];

		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(async () => false),
			setProjectCatalogsChangedListener: () => undefined,
			listPeerProjectSummaries: () => peerSummaries,
			readWorkspaceState: vi.fn(() => {
				readAttempt += 1;
				if (readAttempt === 1) {
					return new Promise<RuntimeWorkspaceStateResponse>((resolve) => {
						resolveOldRead = resolve;
					});
				}
				return Promise.reject(
					new PeerKanbanInstanceWorkspaceStateUnavailableError(
						"owning_peer_kanban_instance_access_denied",
						"访问令牌已撤销",
					),
				);
			}),
		};

		const { connectClient } = setupHubWithInMemoryUpgrade({
			peerSource,
			initialPeerWorkspaceSnapshotWaitMs: 40,
		});
		const clientA = connectClient(peerProjectId);
		await vi.waitFor(() => {
			expect(clientA.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
		});
		clientA.close();

		// 用户变更端点配置且新端点返回 401 撤权。
		bumpPeerKanbanInstanceConfigurationGeneration("kimqcvgglqm5");
		peerSummaries = [
			makePeerProjectSummary(peerProjectId, {
				status: "unavailable",
				reason: "owning_peer_kanban_instance_access_denied",
			}),
		];

		const clientB = connectClient(peerProjectId);
		await vi.waitFor(() => {
			expect(clientB.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
		});
		const bFirstSnapshot = clientB.messages.find((message) => message.type === "state_snapshot_v2");
		expect(bFirstSnapshot?.type).toBe("state_snapshot_v2");
		if (bFirstSnapshot?.type !== "state_snapshot_v2") throw new Error("expected B first snapshot");
		expect(bFirstSnapshot.snapshot.workspaceState).toBeNull();
		expect(bFirstSnapshot.snapshot.projects.find((project) => project.id === peerProjectId)?.availability).toEqual({
			status: "unavailable",
			reason: "owning_peer_kanban_instance_access_denied",
		});

		// 旧端点迟到返回 rev 7：必须被拦截，连接 B 不得收到任何带看板的快照。
		resolveOldRead(makeWorkspaceState(peerProjectId, 7));
		await new Promise((resolve) => setTimeout(resolve, 60));
		const bSnapshotsWithBoard = clientB.messages.filter(
			(message) => message.type === "state_snapshot_v2" && message.snapshot.workspaceState !== null,
		);
		expect(bSnapshotsWithBoard).toHaveLength(0);
	});

	it("F3：首帧组装期间远端状态流推进到更新 revision 时，新客户端不会停留在旧版本", async () => {
		const peerProjectId = "kimqcvgglqm5~lease-your-mac";
		const rev1 = makeWorkspaceState(peerProjectId, 1);
		const rev2 = makeWorkspaceState(peerProjectId, 2);
		let currentSyncedState: RuntimeWorkspaceStateResponse = rev1;
		const wsListenerRef: { current: ((workspaceId: string, state: RuntimeWorkspaceStateResponse) => void) | null } = {
			current: null,
		};
		let injectedRev2DuringCompose = false;

		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(async () => false),
			setProjectCatalogsChangedListener: () => undefined,
			setWorkspaceStateUpdatedListener: (listener) => {
				wsListenerRef.current = listener;
			},
			isWorkspaceSyncedByPeerStateStream: () => true,
			getSyncedWorkspaceState: () => currentSyncedState,
			listPeerProjectSummaries: () => [makePeerProjectSummary(peerProjectId, { status: "available" })],
			readWorkspaceState: vi.fn(async () => rev1),
			readWorkspaceStatePreferringPeerStateStream: vi.fn(async () => rev1),
		};

		const { connectClient } = setupHubWithInMemoryUpgrade({
			peerSource,
			onBuildProjectsPayload: async () => {
				if (!injectedRev2DuringCompose) {
					injectedRev2DuringCompose = true;
					currentSyncedState = rev2;
					wsListenerRef.current?.(peerProjectId, rev2);
				}
			},
		});

		const client = connectClient(peerProjectId);
		await vi.waitFor(() => {
			const reconstructed = reconstructClientSnapshotFromVersionedMessages(client.messages);
			expect(reconstructed?.workspaceState?.revision).toBe(2);
		});
	});

	it("R1：首帧直接读取成功后，在组装目录/通知窗口内发生撤权或配置变更时降级为空板，绝不泄漏旧看板", async () => {
		const peerProjectId = "kimqcvgglqm5~lease-your-mac";
		let peerSummaries: RuntimeProjectSummary[] = [makePeerProjectSummary(peerProjectId, { status: "available" })];
		let revokedDuringCompose = false;

		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(async () => false),
			setProjectCatalogsChangedListener: () => undefined,
			listPeerProjectSummaries: () => peerSummaries,
			readWorkspaceState: vi.fn(async () => makeWorkspaceState(peerProjectId, 7)),
		};

		const { connectClient } = setupHubWithInMemoryUpgrade({
			peerSource,
			onBuildProjectsPayload: async () => {
				if (!revokedDuringCompose) {
					revokedDuringCompose = true;
					bumpPeerKanbanInstanceConfigurationGeneration("kimqcvgglqm5");
					peerSummaries = [
						makePeerProjectSummary(peerProjectId, {
							status: "unavailable",
							reason: "owning_peer_kanban_instance_access_denied",
						}),
					];
				}
			},
		});

		const client = connectClient(peerProjectId);
		await vi.waitFor(() => {
			expect(client.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
		});
		const firstSnapshot = client.messages.find((message) => message.type === "state_snapshot_v2");
		expect(firstSnapshot?.type).toBe("state_snapshot_v2");
		if (firstSnapshot?.type !== "state_snapshot_v2") throw new Error("expected first state_snapshot_v2");
		expect(firstSnapshot.snapshot.workspaceState).toBeNull();
		expect(isSnapshotConsistentForReceiver(firstSnapshot.snapshot)).toBe(true);
		expect(firstSnapshot.snapshot.projects.find((project) => project.id === peerProjectId)?.availability).toEqual({
			status: "unavailable",
			reason: "owning_peer_kanban_instance_access_denied",
		});
	});

	it("R2：不可用首帧升级基线组装期间状态流又推送更高 revision 时，客户端直接收到最新版本不落后", async () => {
		const peerProjectId = "kimqcvgglqm5~lease-your-mac";
		const rev1 = makeWorkspaceState(peerProjectId, 1);
		const rev2 = makeWorkspaceState(peerProjectId, 2);
		let syncedState: RuntimeWorkspaceStateResponse | null = null;
		const wsListenerRef: { current: ((workspaceId: string, state: RuntimeWorkspaceStateResponse) => void) | null } = {
			current: null,
		};
		let buildProjectsCallCount = 0;

		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(async () => false),
			setProjectCatalogsChangedListener: () => undefined,
			setWorkspaceStateUpdatedListener: (listener) => {
				wsListenerRef.current = listener;
			},
			isWorkspaceSyncedByPeerStateStream: () => syncedState !== null,
			getSyncedWorkspaceState: () => syncedState,
			listPeerProjectSummaries: () => [makePeerProjectSummary(peerProjectId, { status: "available" })],
			readWorkspaceState: vi.fn(async () => {
				throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
					"owning_peer_kanban_instance_unreachable",
					"初始暂不可达",
				);
			}),
		};

		const { connectClient } = setupHubWithInMemoryUpgrade({
			peerSource,
			onBuildProjectsPayload: async () => {
				buildProjectsCallCount += 1;
				// 第 2 次是基线升级时的 buildProjectsPayloadForStream：在组装窗口内注入 rev 2。
				if (buildProjectsCallCount === 2) {
					syncedState = rev2;
					wsListenerRef.current?.(peerProjectId, rev2);
				}
			},
		});

		const client = connectClient(peerProjectId);
		await vi.waitFor(() => {
			expect(client.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
		});

		// 触发基线升级（传入 rev 1，但组装期间 rev 2 到达）。
		syncedState = rev1;
		wsListenerRef.current?.(peerProjectId, rev1);
		await vi.waitFor(() => {
			const reconstructed = reconstructClientSnapshotFromVersionedMessages(client.messages);
			expect(reconstructed?.workspaceState?.revision).toBe(2);
		});
	});

	it("R3：临时占位远端项目随后被权威目录确认不存在时，request_state_snapshot_v2 重解析为有效回退快照", async () => {
		const peerProjectId = "kimqcvgglqm5~vanished-project";
		let directoryPending = true;
		const catalogResolvers: Array<() => void> = [];

		const peerSource: PeerKanbanInstanceRuntimeStateSource = {
			refreshProjectCatalogs: vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						if (!directoryPending) {
							resolve(false);
							return;
						}
						catalogResolvers.push(() => {
							directoryPending = false;
							resolve(false);
						});
					}),
			),
			setProjectCatalogsChangedListener: () => undefined,
			isPeerProjectDirectoryPending: () => directoryPending,
			listPeerProjectSummaries: () => [],
			readWorkspaceState: vi.fn(async () => {
				throw new PeerKanbanInstanceWorkspaceStateUnavailableError(
					"owning_peer_kanban_instance_unreachable",
					"项目已删除",
				);
			}),
		};

		const { connectClient } = setupHubWithInMemoryUpgrade({
			peerSource,
			initialPeerWorkspaceSnapshotWaitMs: 40,
		});
		const client = connectClient(peerProjectId);
		await vi.waitFor(() => {
			expect(client.messages.some((message) => message.type === "state_snapshot_v2")).toBe(true);
		});
		const firstSnapshot = client.messages.find((message) => message.type === "state_snapshot_v2");
		expect(firstSnapshot?.type).toBe("state_snapshot_v2");
		if (firstSnapshot?.type !== "state_snapshot_v2") throw new Error("expected first placeholder snapshot");
		expect(firstSnapshot.snapshot.currentProjectId).toBe(peerProjectId);
		expect(isSnapshotConsistentForReceiver(firstSnapshot.snapshot)).toBe(true);

		// 权威目录确认该项目不存在（返回空目录）。
		for (const release of catalogResolvers.splice(0)) release();
		const snapshotCountBeforeRecovery = client.messages.filter((m) => m.type === "state_snapshot_v2").length;
		client.emit("message", JSON.stringify({ type: "request_state_snapshot_v2" }), false);
		await vi.waitFor(() => {
			expect(client.messages.filter((m) => m.type === "state_snapshot_v2").length).toBeGreaterThan(
				snapshotCountBeforeRecovery,
			);
		});
		const recoverySnapshot = client.messages.filter((m) => m.type === "state_snapshot_v2").at(-1);
		expect(recoverySnapshot?.type).toBe("state_snapshot_v2");
		if (recoverySnapshot?.type !== "state_snapshot_v2") throw new Error("expected valid fallback snapshot");
		expect(recoverySnapshot.snapshot.currentProjectId).toBe("cline-kanban");
		expect(recoverySnapshot.snapshot.workspaceState).not.toBeNull();
		expect(isSnapshotConsistentForReceiver(recoverySnapshot.snapshot)).toBe(true);
	});
});
