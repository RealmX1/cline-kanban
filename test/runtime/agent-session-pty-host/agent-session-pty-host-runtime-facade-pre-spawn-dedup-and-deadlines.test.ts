import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	AgentSessionPtyHostControllerConnection,
	type AgentSessionPtyHostControllerConnectionEventHandlers,
	AgentSessionPtyHostUnreachableError,
} from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-controller-connection";
import * as runtimeControllerOwnership from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-runtime-controller-ownership";
import { AgentSessionPtyHostRuntimeFacade } from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-runtime-facade";
import { resolveAgentSessionPtyHostSocketPath } from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-socket-path-for-runtime-identity";
import * as hostedSessionCliClientRequests from "../../../src/agent-session-pty-host/runtime-client/hosted-session-cli-client-requests-to-agent-session-pty-host";
import type {
	AgentSessionPtyHostHostedSessionListing,
	SpawnHostedSessionOutcome,
} from "../../../src/agent-session-pty-host/wire-protocol/agent-session-pty-host-wire-protocol-messages";
import type { AgentSessionPtyHostReadOnlyHostStatus } from "../../../src/core/agent-session-pty-host-diagnostics-contract";

const HOST_BUILD_IDENTITY_FOR_TEST = "fedcba9876543210".repeat(4);
const LEGACY_HOST_BUILD_IDENTITY_FOR_TEST = "0123456789abcdef".repeat(4);

class FakeControllerConnectionForPreSpawnDedupTest {
	isClosed = false;
	readonly hostHello: {
		protocolVersion: 1;
		hostProcessId: number;
		hostBuildIdentity: string;
		hostStartedAtEpochMs: number;
	};
	readonly requestListHostedSessions = vi.fn(
		async (_deadlineMs?: number): Promise<AgentSessionPtyHostHostedSessionListing[]> => this.listings,
	);
	readonly requestSpawnHostedSession = vi.fn(
		async (): Promise<SpawnHostedSessionOutcome> => ({
			kind: "spawned",
			hostedSessionChannelNumber: 1,
			pid: 9001,
			spawnedAtEpochMs: 2_000,
		}),
	);
	readonly requestReadHostedSessionHookSpoolEntries = vi.fn(async () => ({
		kind: "read" as const,
		hookSpoolEntries: [],
	}));
	private eventHandlers: AgentSessionPtyHostControllerConnectionEventHandlers | null = null;

	constructor(
		public listings: AgentSessionPtyHostHostedSessionListing[] = [],
		hostBuildIdentity: string = HOST_BUILD_IDENTITY_FOR_TEST,
	) {
		this.hostHello = {
			protocolVersion: 1,
			hostProcessId: 4242,
			hostBuildIdentity,
			hostStartedAtEpochMs: 1_000,
		};
	}

	setEventHandlers(eventHandlers: AgentSessionPtyHostControllerConnectionEventHandlers): void {
		this.eventHandlers = eventHandlers;
	}

	sendControlMessage(): void {}

	sendHostedSessionInputBytes(): void {}

	acknowledgeHostedSessionHookSpoolEntries(): void {}

	async closeAfterFlushingPendingFrames(): Promise<void> {
		this.isClosed = true;
		this.eventHandlers?.onConnectionClosed("connection_closed");
	}
}

function buildReadOnlyHostStatus(
	overrides: Partial<AgentSessionPtyHostReadOnlyHostStatus> = {},
): AgentSessionPtyHostReadOnlyHostStatus {
	return {
		hostProcessId: 4242,
		hostStartedAtEpochMs: 1_000,
		hostProcessInstanceId: "host-instance-1",
		hostBuildIdentity: HOST_BUILD_IDENTITY_FOR_TEST,
		hostLifecycleState: "serving",
		controllerProcessId: process.pid,
		hostedSessions: [],
		...overrides,
	};
}

function buildListing(workspaceId: string, taskId: string, exited = false): AgentSessionPtyHostHostedSessionListing {
	return {
		hostedSessionKey: `hosted-${workspaceId}-${taskId}`,
		hostedSessionChannelNumber: 3,
		hostedSessionDescriptor: {
			workspaceId,
			taskId,
			hostedSessionKind: "task_agent_session",
		},
		pid: 8888,
		spawnedAtEpochMs: 1_500,
		retainedOutputStartByteOffset: 0,
		outputEndByteOffset: 0,
		exitRecord: exited ? { exitCode: 0, signal: null, exitedAtEpochMs: 1_600 } : null,
		cols: 80,
		rows: 24,
		adoptionRecord: null,
	};
}

const runtimeHomeDirectoriesRemovedAfterEachTest: string[] = [];
const facadesClosedAfterEachTest: AgentSessionPtyHostRuntimeFacade[] = [];

afterEach(async () => {
	for (const facade of facadesClosedAfterEachTest.splice(0)) {
		await facade.closeControllerConnectionsAfterFlushingPendingFrames();
	}
	vi.restoreAllMocks();
	for (const runtimeHomeDirectoryPath of runtimeHomeDirectoriesRemovedAfterEachTest.splice(0)) {
		rmSync(runtimeHomeDirectoryPath, { recursive: true, force: true });
	}
});

async function startFacadeWithSocketFileAndFakeConnection(options: {
	startupReadOnlyStatus: Awaited<
		ReturnType<typeof hostedSessionCliClientRequests.queryAgentSessionPtyHostReadOnlyStatus>
	>;
	startupControllerPresence?: Awaited<
		ReturnType<typeof hostedSessionCliClientRequests.queryAgentSessionPtyHostControllerPresence>
	>;
	listings?: AgentSessionPtyHostHostedSessionListing[];
	connectedHostBuildIdentity?: string;
}) {
	const runtimeHomeDirectoryPath = mkdtempSync("/tmp/kphd-");
	runtimeHomeDirectoriesRemovedAfterEachTest.push(runtimeHomeDirectoryPath);
	const runtimeIdentity = { runtimeHomeDirectoryPath, runtimePort: 3998 };
	const currentGenerationSocketPath = resolveAgentSessionPtyHostSocketPath(
		runtimeIdentity,
		HOST_BUILD_IDENTITY_FOR_TEST,
	);
	mkdirSync(dirname(currentGenerationSocketPath), { recursive: true });
	writeFileSync(currentGenerationSocketPath, "");
	vi.spyOn(runtimeControllerOwnership, "claimAgentSessionPtyHostRuntimeControllerOwnership").mockResolvedValue({
		processStartTimeText: "test-runtime-start-time",
		release: async () => {},
	});
	const fakeConnection = new FakeControllerConnectionForPreSpawnDedupTest(
		options.listings ?? [],
		options.connectedHostBuildIdentity ?? HOST_BUILD_IDENTITY_FOR_TEST,
	);
	vi.spyOn(AgentSessionPtyHostControllerConnection, "connectAsController").mockResolvedValue(
		fakeConnection as unknown as AgentSessionPtyHostControllerConnection,
	);
	const queryReadOnlySpy = vi
		.spyOn(hostedSessionCliClientRequests, "queryAgentSessionPtyHostReadOnlyStatus")
		.mockResolvedValue(options.startupReadOnlyStatus);
	if (options.startupControllerPresence) {
		vi.spyOn(hostedSessionCliClientRequests, "queryAgentSessionPtyHostControllerPresence").mockResolvedValue(
			options.startupControllerPresence,
		);
	}
	const facade = await AgentSessionPtyHostRuntimeFacade.start({
		runtimeIdentity,
		warn: () => {},
		currentBuildHostDescriptor: {
			hostBuildIdentity: HOST_BUILD_IDENTITY_FOR_TEST,
			launchCommand: { executablePath: process.execPath, leadingArguments: [] },
		},
		launchHostAndWaitUntilSocketAcceptsConnections: async () => {
			throw new Error("should not launch host during test");
		},
	});
	facadesClosedAfterEachTest.push(facade);
	// 清掉启动发现阶段产生的调用记录，聚焦后续 spawn / diagnostics 行为。
	fakeConnection.requestListHostedSessions.mockClear();
	queryReadOnlySpy.mockClear();
	return { facade, fakeConnection, queryReadOnlySpy, currentGenerationSocketPath, runtimeIdentity };
}

function buildSpawnRequest(taskId: string) {
	return {
		taskId,
		hostedSessionKind: "task_agent_session" as const,
		binary: "/bin/sh",
		args: [],
		cwd: "/tmp",
		env: { TERM: "xterm-256color" },
		cols: 80,
		rows: 24,
		onData: () => {},
		onExit: () => {},
	};
}

describe("AgentSessionPtyHostRuntimeFacade 启动前去重与超时预算", () => {
	it("支持只读状态的 host 启动前去重走独立只读通道（5000ms），不占用 controller socket 列表请求，并拒绝重复创建", async () => {
		const { facade, fakeConnection, queryReadOnlySpy, currentGenerationSocketPath } =
			await startFacadeWithSocketFileAndFakeConnection({
				startupReadOnlyStatus: buildReadOnlyHostStatus(),
			});
		const spawner = facade.createHostedTerminalPtyProcessSpawnerForWorkspace("ws-1", null);

		queryReadOnlySpy.mockResolvedValueOnce(buildReadOnlyHostStatus());
		await spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-a"));
		expect(queryReadOnlySpy).toHaveBeenCalledWith({
			agentSessionPtyHostSocketPath: currentGenerationSocketPath,
			responseDeadlineMilliseconds: 5_000,
		});
		expect(fakeConnection.requestListHostedSessions).not.toHaveBeenCalled();
		expect(fakeConnection.requestSpawnHostedSession).toHaveBeenCalledTimes(1);

		queryReadOnlySpy.mockResolvedValueOnce(
			buildReadOnlyHostStatus({
				hostedSessions: [
					{
						hostedSessionKey: "existing-key",
						workspaceId: "ws-1",
						conversationSessionId: "task-b",
						hostedSessionKind: "task_agent_session",
						processId: 7777,
						processStartedAtEpochMs: 1_200,
						exited: false,
						adoptionRecordPresent: true,
						outputEndByteOffset: 128,
					},
				],
			}),
		);
		await expect(spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-b"))).rejects.toThrow(
			"拒绝重复创建 PTY",
		);
		expect(fakeConnection.requestListHostedSessions).not.toHaveBeenCalled();
		expect(fakeConnection.requestSpawnHostedSession).toHaveBeenCalledTimes(1);
	});

	it("只读返回的 host PID/启动时间与当前 controller 连接不一致时，补查旧 controller 连接避免漏检", async () => {
		const { facade, fakeConnection, queryReadOnlySpy } = await startFacadeWithSocketFileAndFakeConnection({
			startupReadOnlyStatus: buildReadOnlyHostStatus(),
		});
		fakeConnection.listings = [buildListing("ws-1", "task-on-old-host", false)];
		const spawner = facade.createHostedTerminalPtyProcessSpawnerForWorkspace("ws-1", null);

		queryReadOnlySpy.mockResolvedValueOnce(
			buildReadOnlyHostStatus({
				hostProcessId: 9999,
				hostStartedAtEpochMs: 5_000,
				hostedSessions: [],
			}),
		);
		await expect(spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-on-old-host"))).rejects.toThrow(
			"拒绝重复创建 PTY",
		);
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledWith(5_000);
		expect(fakeConnection.requestSpawnHostedSession).not.toHaveBeenCalled();
	});

	it("只读通道返回 noHostIsListening 时回退已持有的 controller 连接（5000ms）", async () => {
		const { facade, fakeConnection, queryReadOnlySpy } = await startFacadeWithSocketFileAndFakeConnection({
			startupReadOnlyStatus: {
				kind: "agent_session_pty_host_unreachable",
				failureMessage: "ENOENT",
				noHostIsListening: true,
			},
		});
		const spawner = facade.createHostedTerminalPtyProcessSpawnerForWorkspace("ws-1", null);
		queryReadOnlySpy.mockResolvedValueOnce({
			kind: "agent_session_pty_host_unreachable",
			failureMessage: "ENOENT",
			noHostIsListening: true,
		});
		await spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-fallback"));
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledWith(5_000);
		expect(fakeConnection.requestSpawnHostedSession).toHaveBeenCalledTimes(1);
	});

	it("旧代 P3 host 握手静默超时后进入冷却期直接走 controller 列表；冷却到期可恢复只读，socket 换绑后不再跳过只读查重", async () => {
		const { facade, fakeConnection, queryReadOnlySpy, currentGenerationSocketPath } =
			await startFacadeWithSocketFileAndFakeConnection({
				connectedHostBuildIdentity: LEGACY_HOST_BUILD_IDENTITY_FOR_TEST,
				startupReadOnlyStatus: {
					kind: "agent_session_pty_host_unreachable",
					failureMessage:
						"PTY host 请求超时：query_agent_session_pty_host_readonly_status_request（期限 1500ms，实际耗时 1502ms，超时回调延迟 2ms）",
					deadlineExceeded: {
						responseDeadlineMilliseconds: 1_500,
						elapsedMilliseconds: 1_502,
						responseDeadlineCallbackDelayMilliseconds: 2,
					},
				},
				startupControllerPresence: {
					controllerConnected: false,
					controllerAbsentSinceEpochMs: 1_000,
				},
			});
		const spawner = facade.createHostedTerminalPtyProcessSpawnerForWorkspace("ws-1", null);

		// 1) 冷却期内：首启与诊断均直接走 controller 列表，无额外只读等待。
		await spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-legacy-p3"));
		expect(queryReadOnlySpy).not.toHaveBeenCalled();
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledTimes(1);
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledWith(5_000);

		const diagnostics = await facade.queryDiagnostics();
		expect(queryReadOnlySpy).not.toHaveBeenCalled();
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledTimes(2);
		expect(fakeConnection.requestListHostedSessions.mock.calls[1]?.[0]).toBeLessThanOrEqual(1_500);
		expect(diagnostics.generations[0]?.observationSource).toBe("own_controller_connection");

		// 2) 若冷却期内 controller 列表查询也失败，queryDiagnostics 绝不向同一连接重复发送第二次列表请求。
		fakeConnection.requestListHostedSessions.mockRejectedValueOnce(new Error("controller list timeout"));
		const failedDiagnostics = await facade.queryDiagnostics();
		expect(queryReadOnlySpy).not.toHaveBeenCalled();
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledTimes(3);
		expect(failedDiagnostics.generations[0]?.readiness).toBe("unknown");

		// 3) 即使处于冷却期，一旦同一路径 socket 被另一 host 进程换绑（inode 变化），去重必须重新探测只读通道以防跨 host 重复创建。
		unlinkSync(currentGenerationSocketPath);
		writeFileSync(currentGenerationSocketPath, "rebound-host-b");
		queryReadOnlySpy.mockResolvedValueOnce(
			buildReadOnlyHostStatus({
				hostProcessId: 9999,
				hostStartedAtEpochMs: 9_000,
				hostedSessions: [
					{
						hostedSessionKey: "host-b-session",
						workspaceId: "ws-1",
						conversationSessionId: "task-on-host-b",
						hostedSessionKind: "task_agent_session",
						processId: 8080,
						processStartedAtEpochMs: 9_001,
						exited: false,
						adoptionRecordPresent: false,
						outputEndByteOffset: 0,
					},
				],
			}),
		);
		await expect(spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-on-host-b"))).rejects.toThrow(
			"拒绝重复创建 PTY",
		);
		expect(queryReadOnlySpy).toHaveBeenCalledTimes(1);

		// 4) 冷却到期后重新试探只读通道，若只是短暂繁忙则恢复为 supported。
		const realDateNow = Date.now;
		vi.spyOn(Date, "now").mockImplementation(() => realDateNow() + 61_000);
		queryReadOnlySpy.mockResolvedValueOnce(
			buildReadOnlyHostStatus({ hostBuildIdentity: LEGACY_HOST_BUILD_IDENTITY_FOR_TEST }),
		);
		await spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-after-cooldown"));
		expect(queryReadOnlySpy).toHaveBeenCalledTimes(2);
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledTimes(3);
	});

	it("当前 build host 即使握手预检遭遇只读超时仍固定为 supported，不会被误降级到 controller 列表", async () => {
		const { facade, fakeConnection, queryReadOnlySpy } = await startFacadeWithSocketFileAndFakeConnection({
			connectedHostBuildIdentity: HOST_BUILD_IDENTITY_FOR_TEST,
			startupReadOnlyStatus: {
				kind: "agent_session_pty_host_unreachable",
				failureMessage:
					"PTY host 请求超时：query_agent_session_pty_host_readonly_status_request（期限 1500ms，实际耗时 1502ms，超时回调延迟 2ms）",
				deadlineExceeded: {
					responseDeadlineMilliseconds: 1_500,
					elapsedMilliseconds: 1_502,
					responseDeadlineCallbackDelayMilliseconds: 2,
				},
			},
			startupControllerPresence: {
				controllerConnected: false,
				controllerAbsentSinceEpochMs: 1_000,
			},
		});
		const spawner = facade.createHostedTerminalPtyProcessSpawnerForWorkspace("ws-1", null);
		queryReadOnlySpy.mockResolvedValueOnce(buildReadOnlyHostStatus());
		await spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-current-build"));
		expect(queryReadOnlySpy).toHaveBeenCalledTimes(1);
		expect(fakeConnection.requestListHostedSessions).not.toHaveBeenCalled();
	});

	it("旧代 host 握手预检因 runtime 卡顿超时进入 unknown 时，卡顿回退不降级且并发诊断确认 supported 不被覆盖", async () => {
		const { facade, fakeConnection, queryReadOnlySpy } = await startFacadeWithSocketFileAndFakeConnection({
			connectedHostBuildIdentity: LEGACY_HOST_BUILD_IDENTITY_FOR_TEST,
			startupReadOnlyStatus: {
				kind: "agent_session_pty_host_unreachable",
				failureMessage:
					"PTY host 请求超时：query_agent_session_pty_host_readonly_status_request（期限 1500ms，实际耗时 1900ms，超时回调延迟 400ms）",
				deadlineExceeded: {
					responseDeadlineMilliseconds: 1_500,
					elapsedMilliseconds: 1_900,
					responseDeadlineCallbackDelayMilliseconds: 400,
				},
			},
			startupControllerPresence: {
				controllerConnected: false,
				controllerAbsentSinceEpochMs: 1_000,
			},
		});
		const spawner = facade.createHostedTerminalPtyProcessSpawnerForWorkspace("ws-1", null);

		// 1) 能力为 unknown 时遇到 runtime 卡顿超时（callbackDelay >= 50ms）：本次回退 controller，但不降级。
		queryReadOnlySpy.mockResolvedValueOnce({
			kind: "agent_session_pty_host_unreachable",
			failureMessage:
				"PTY host 请求超时：query_agent_session_pty_host_readonly_status_request（期限 5000ms，实际耗时 5300ms，超时回调延迟 300ms）",
			deadlineExceeded: {
				responseDeadlineMilliseconds: 5_000,
				elapsedMilliseconds: 5_300,
				responseDeadlineCallbackDelayMilliseconds: 300,
			},
		});
		await spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-stall-fallback"));
		expect(queryReadOnlySpy).toHaveBeenCalledTimes(1);
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledTimes(1);

		// 2) 并发竞态：较早发起的去重只读查询挂起后失败，期间并发 queryDiagnostics 确认 supported；
		// 较早查询返回后必须识别最新能力为 supported，直接抛不可达且不覆盖为 unsupported。
		let resolvePendingPreSpawnReadOnly!: (
			value: Awaited<ReturnType<typeof hostedSessionCliClientRequests.queryAgentSessionPtyHostReadOnlyStatus>>,
		) => void;
		queryReadOnlySpy.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolvePendingPreSpawnReadOnly = resolve;
				}),
		);
		const concurrentSpawnPromise = spawner
			.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-race"))
			.catch((caught: unknown) => caught);
		queryReadOnlySpy.mockResolvedValueOnce(
			buildReadOnlyHostStatus({ hostBuildIdentity: LEGACY_HOST_BUILD_IDENTITY_FOR_TEST }),
		);
		await facade.queryDiagnostics();
		resolvePendingPreSpawnReadOnly({
			kind: "agent_session_pty_host_unreachable",
			failureMessage: "agent session pty host closed the connection without responding",
		});
		const raceError = await concurrentSpawnPromise;
		expect(raceError).toBeInstanceOf(AgentSessionPtyHostUnreachableError);
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledTimes(1);

		// 3) 后续新启动仍继续走只读通道（未被降级）。
		queryReadOnlySpy.mockResolvedValueOnce(
			buildReadOnlyHostStatus({ hostBuildIdentity: LEGACY_HOST_BUILD_IDENTITY_FOR_TEST }),
		);
		await spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-after-race"));
		expect(queryReadOnlySpy).toHaveBeenCalledTimes(4);
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledTimes(1);
	});

	it("已确认支持只读通道的 host 发生通信失败时直接抛出 AgentSessionPtyHostUnreachableError，不串行再等且后续不降级", async () => {
		const { facade, fakeConnection, queryReadOnlySpy } = await startFacadeWithSocketFileAndFakeConnection({
			startupReadOnlyStatus: buildReadOnlyHostStatus(),
		});
		const spawner = facade.createHostedTerminalPtyProcessSpawnerForWorkspace("ws-1", null);

		queryReadOnlySpy.mockResolvedValueOnce({
			kind: "agent_session_pty_host_unreachable",
			failureMessage:
				"PTY host 请求超时：query_agent_session_pty_host_readonly_status_request（期限 5000ms，实际耗时 5200ms，超时回调延迟 200ms）",
			deadlineExceeded: {
				responseDeadlineMilliseconds: 5_000,
				elapsedMilliseconds: 5_200,
				responseDeadlineCallbackDelayMilliseconds: 200,
			},
		});
		const error = await spawner
			.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-timeout"))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AgentSessionPtyHostUnreachableError);
		expect((error as AgentSessionPtyHostUnreachableError).noHostIsListening).toBe(false);
		expect(String(error)).toContain("query_agent_session_pty_host_readonly_status_request");
		expect(fakeConnection.requestListHostedSessions).not.toHaveBeenCalled();

		queryReadOnlySpy.mockResolvedValueOnce(buildReadOnlyHostStatus());
		await spawner.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-recovered"));
		expect(queryReadOnlySpy).toHaveBeenCalledTimes(2);
		expect(fakeConnection.requestListHostedSessions).not.toHaveBeenCalled();
	});

	it("无存活 controller 连接的 socket 只读核验失败时抛出 AgentSessionPtyHostUnreachableError", async () => {
		const { facade, queryReadOnlySpy, runtimeIdentity } = await startFacadeWithSocketFileAndFakeConnection({
			startupReadOnlyStatus: buildReadOnlyHostStatus(),
		});
		const extraGenerationSocketPath = resolveAgentSessionPtyHostSocketPath(runtimeIdentity, "a".repeat(64));
		writeFileSync(extraGenerationSocketPath, "");
		queryReadOnlySpy.mockImplementation(async ({ agentSessionPtyHostSocketPath }) => {
			if (agentSessionPtyHostSocketPath === extraGenerationSocketPath) {
				return {
					kind: "agent_session_pty_host_unreachable",
					failureMessage: "PTY host 请求超时：query_agent_session_pty_host_readonly_status_request",
				};
			}
			return buildReadOnlyHostStatus();
		});
		const spawner = facade.createHostedTerminalPtyProcessSpawnerForWorkspace("ws-1", null);
		const error = await spawner
			.spawnHostedTerminalPtyProcess(buildSpawnRequest("task-extra-gen"))
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(AgentSessionPtyHostUnreachableError);
		expect((error as AgentSessionPtyHostUnreachableError).noHostIsListening).toBe(false);
		expect(String(error)).toContain("无法核对");
	});

	it("queryDiagnostics 对只读查询与旧 host 回退列表查询共享 1500ms 总期限（只读最多 1000ms），保持在 2s CLI RPC 预算内", async () => {
		const { facade, fakeConnection, queryReadOnlySpy, currentGenerationSocketPath } =
			await startFacadeWithSocketFileAndFakeConnection({
				startupReadOnlyStatus: buildReadOnlyHostStatus(),
			});
		queryReadOnlySpy.mockResolvedValueOnce({
			kind: "agent_session_pty_host_unreachable",
			failureMessage: "agent session pty host closed the connection without responding",
		});
		const diagnostics = await facade.queryDiagnostics();
		expect(queryReadOnlySpy).toHaveBeenCalledWith({
			agentSessionPtyHostSocketPath: currentGenerationSocketPath,
			responseDeadlineMilliseconds: 1_000,
			includeMacOSLoginSession: true,
		});
		expect(fakeConnection.requestListHostedSessions).toHaveBeenCalledTimes(1);
		const controllerFallbackDeadlineMs = fakeConnection.requestListHostedSessions.mock.calls[0]?.[0];
		expect(controllerFallbackDeadlineMs).toBeGreaterThan(0);
		expect(controllerFallbackDeadlineMs).toBeLessThanOrEqual(1_500);
		expect(diagnostics.generations[0]?.observationSource).toBe("own_controller_connection");
	});
});
