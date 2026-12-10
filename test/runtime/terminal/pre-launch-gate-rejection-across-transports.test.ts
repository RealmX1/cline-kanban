import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const prepareAgentLaunchMock = vi.hoisted(() => vi.fn());
const ptySessionSpawnMock = vi.hoisted(() => vi.fn());

vi.mock("../../../src/terminal/agent-session-adapters.js", () => ({
	prepareAgentLaunch: prepareAgentLaunchMock,
}));

vi.mock("../../../src/terminal/pty-session.js", () => ({
	PtySession: {
		spawn: ptySessionSpawnMock,
	},
}));

import { AcpClientConnectionRuntime } from "../../../src/acp-client-session/acp-client-connection-runtime";
import { AcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";
import { AgentSessionPtyHostControllerConnection } from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-controller-connection";
import { AgentSessionPtyHostRuntimeFacade } from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-runtime-facade";
import { resolveAgentSessionPtyHostSocketPath } from "../../../src/agent-session-pty-host/runtime-client/agent-session-pty-host-socket-path-for-runtime-identity";
import * as hostedSessionCliClientRequests from "../../../src/agent-session-pty-host/runtime-client/hosted-session-cli-client-requests-to-agent-session-pty-host";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	hasAgentSessionSummaryPriorConversationEvidence,
	resolveSessionFacets,
} from "../../../src/core/session-activity";
import { lockedFileSystem } from "../../../src/fs/locked-file-system";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../../../src/state/queued-task-prompt-delivery-store";
import {
	loadPersistedWorkspaceStateById,
	loadWorkspaceContext,
	loadWorkspaceState,
	persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId,
	rollbackUnspawnedKanbanAssignedAgentNativeConversationSessionIdentityByWorkspaceId,
} from "../../../src/state/workspace-state";
import {
	PreLaunchGateRejectedError,
	PtyAgentProcessConfirmedNotSpawnedError,
} from "../../../src/terminal/pty-agent-process-confirmed-not-spawned-error";
import { TerminalSessionManager } from "../../../src/terminal/session-manager";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

interface MockSpawnRequest {
	onData?: (chunk: Buffer) => void;
	onExit?: (event: { exitCode: number | null; signal?: number }) => void;
}

function createMockPtySession(pid: number, request: MockSpawnRequest) {
	const session = {
		pid,
		write: vi.fn(),
		resize: vi.fn(),
		pause: vi.fn(),
		resume: vi.fn(),
		stop: vi.fn(() => {
			session.exitedFlag = true;
			request.onExit?.({ exitCode: 0 });
		}),
		wasInterrupted: vi.fn(() => false),
		hasExited: vi.fn(() => session.exitedFlag),
		exitedFlag: false,
	};
	return session;
}

const tempDirectories: string[] = [];
const facadesClosedAfterEachTest: AgentSessionPtyHostRuntimeFacade[] = [];

beforeEach(() => {
	prepareAgentLaunchMock.mockReset();
	ptySessionSpawnMock.mockReset();
	prepareAgentLaunchMock.mockImplementation(async (input: { binary: string; args: string[]; prompt: string }) => ({
		binary: input.binary,
		args: input.args,
		env: {},
		startupPromptTextAsHandedToAgent: input.prompt,
		cleanup: vi.fn(async () => undefined),
	}));
});

afterEach(async () => {
	for (const facade of facadesClosedAfterEachTest.splice(0)) {
		await facade.closeControllerConnectionsAfterFlushingPendingFrames().catch(() => {});
	}
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	for (const directory of tempDirectories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("beforeAgentProcessLaunch 门禁拒绝在 PTY / Host / ACP 三条传输链路的收尾语义", () => {
	it("进程内 PTY 首次启动被门禁拒绝：0 次 spawn、保留原错、无 Failed to launch 前缀、不标 failed/error、镜像非空且队列记 cancelled_before_delivery", async () => {
		const homeDir = mkdtempSync(join(tmpdir(), "kanban-gate-pty-"));
		tempDirectories.push(homeDir);
		vi.stubEnv("HOME", homeDir);
		const cwd = join(homeDir, "repo");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(join(homeDir, ".cline", "kanban", "workspaces", "ws-gate-pty"), { recursive: true });
		const manager = new TerminalSessionManager({
			enableManagedTaskPromptDeliveryRecording: true,
		});
		const outputs: string[] = [];
		manager.attach("task-1", {
			onOutput: (chunk) => outputs.push(chunk.toString("utf8")),
		});

		const gateMessage = "启动准备期间任务已编辑，等待重新核验当前启动资格。";
		let caught: unknown;
		try {
			await manager.startTaskSession({
				taskId: "task-1",
				workspaceId: "ws-gate-pty",
				agentId: "antigravity",
				binary: "agy",
				args: [],
				cwd,
				prompt: "执行测试任务",
				beforeAgentProcessLaunch: async () => {
					throw new Error(gateMessage);
				},
			});
		} catch (error) {
			caught = error;
		}

		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
		expect(caught).toBeInstanceOf(PreLaunchGateRejectedError);
		expect(caught).toBeInstanceOf(PtyAgentProcessConfirmedNotSpawnedError);
		expect((caught as Error).message).toBe(gateMessage);
		expect((caught as Error).message).not.toContain('Failed to launch "agy"');

		const summary = manager.getSummary("task-1");
		expect(summary).not.toBeNull();
		if (!summary) throw new Error("expected summary");
		expect(resolveSessionFacets(summary)).toEqual({
			turnOwner: null,
			liveness: "none",
			userTurnKind: null,
		});
		expect(summary.reviewReason).toBeNull();
		expect(summary.pid).toBeNull();
		expect(summary.startedAt).toBeNull();
		expect(outputs.join("")).toContain(`[kanban] ${gateMessage}`);

		// 镜像必须非空，防止前端把空镜像 + pid=null 当成自动续跑死循环信号。
		const restoreSnapshot = await manager.getRestoreSnapshot("task-1");
		expect(restoreSnapshot?.snapshot).toContain(gateMessage);

		// 队列中的启动提示词条目应收口为 cancelled_before_delivery，而非 no_active_terminal_session。
		await vi.waitFor(async () => {
			const queueSnapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot("ws-gate-pty");
			const entries = queueSnapshot.entriesByTaskId["task-1"] ?? [];
			expect(entries).toHaveLength(1);
			expect(entries[0]).toMatchObject({
				deliveryState: "cancelled",
				lastDeliveryFailureNote: "cancelled_before_delivery",
				managedDelivery: {
					terminalDeliveryReceipt: {
						status: "delivery_failed",
						reason: "cancelled_before_delivery",
					},
				},
			});
		});
	});

	it("Cursor 全新/播种启动被门禁拒绝或门禁期间并发 Stop：不提前写入、广播或落盘预分配原生身份，后续普通启动不受阻", async () => {
		const homeDir = mkdtempSync(join(tmpdir(), "kanban-gate-cursor-"));
		tempDirectories.push(homeDir);
		const cwd = join(homeDir, "repo");
		const cursorConfigDir = join(homeDir, "cursor-config");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(cursorConfigDir, { recursive: true });

		const persistedIdentitySpy = vi.fn();
		const broadcastSummaries: RuntimeTaskSessionSummary[] = [];
		const manager = new TerminalSessionManager({
			persistAgentNativeConversationSessionIdentityImmediately: async (taskId, readCurrentSessionSummary) => {
				persistedIdentitySpy(taskId, readCurrentSessionSummary());
			},
		});
		manager.onSummary((summary) => broadcastSummaries.push(summary));

		// 1) 全新启动被门禁拒绝：不得提前落盘或广播任何预分配身份。
		await expect(
			manager.startTaskSession({
				taskId: "cursor-1",
				agentId: "cursor",
				binary: "cursor-agent",
				args: [],
				cwd,
				prompt: "Cursor 新建任务",
				env: { CURSOR_CONFIG_DIR: cursorConfigDir },
				beforeAgentProcessLaunch: async () => {
					throw new Error("准备期拦截 Cursor");
				},
			}),
		).rejects.toBeInstanceOf(PreLaunchGateRejectedError);

		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
		expect(persistedIdentitySpy).not.toHaveBeenCalled();
		expect(
			broadcastSummaries.some((s) => s.taskId === "cursor-1" && s.agentNativeConversationSessionIdentity != null),
		).toBe(false);
		const summary = manager.getSummary("cursor-1");
		expect(summary?.agentNativeConversationSessionIdentity).toBeUndefined();
		expect(summary?.agentId).toBeNull();
		expect(summary?.startedAt).toBeNull();
		expect(summary ? hasAgentSessionSummaryPriorConversationEvidence(summary) : false).toBe(false);

		// 2) 门禁等待期间并发 Stop（isTaskSessionStartCancelled）：同样零落盘、零身份残留。
		const stoppedSummary = await manager.startTaskSession({
			taskId: "cursor-stop",
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd,
			prompt: "Cursor 启动期间被 Stop",
			env: { CURSOR_CONFIG_DIR: cursorConfigDir },
			beforeAgentProcessLaunch: async () => {
				manager.stopTaskSession("cursor-stop");
				throw new Error("用户已 Stop");
			},
		});
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
		expect(persistedIdentitySpy).not.toHaveBeenCalled();
		expect(stoppedSummary.agentNativeConversationSessionIdentity).toBeUndefined();
		expect(hasAgentSessionSummaryPriorConversationEvidence(stoppedSummary)).toBe(false);

		// 3) 门禁已通过、正在异步持久化 Cursor 预分配身份期间并发 Stop：真实盘上与内存均干净回滚，spawn=0。
		const gitFixture = createIsolatedGitTestWorkspaceFixture();
		vi.stubEnv("HOME", gitFixture.isolatedHomeDirectoryPath);
		const repo = gitFixture.createNonBareRepository({ repositoryDirectoryName: "cursor-prespawn-cancel" });
		writeFileSync(join(repo.repositoryPath, "README.md"), "cursor cancel test\n");
		repo.commitAllRepositoryFilesAtDate({
			message: "init",
			authorAndCommitterIsoDate: "2026-01-01T00:00:00Z",
		});
		await loadWorkspaceState(repo.repositoryPath);
		const ctx = await loadWorkspaceContext(repo.repositoryPath);
		const diskManager = new TerminalSessionManager({
			persistAgentNativeConversationSessionIdentityImmediately: async (taskId, readSummary) => {
				await persistRuntimeAgentNativeConversationSessionIdentityByWorkspaceId(
					ctx.workspaceId,
					taskId,
					readSummary,
				);
				// 在落盘完成、spawn 前一瞬间模拟用户触发 Stop
				diskManager.stopTaskSession(taskId);
			},
			rollbackUnspawnedKanbanAssignedAgentNativeConversationSessionIdentityImmediately: async (
				taskId,
				expectedId,
				readSummary,
			) => {
				await rollbackUnspawnedKanbanAssignedAgentNativeConversationSessionIdentityByWorkspaceId(
					ctx.workspaceId,
					taskId,
					expectedId,
					readSummary,
				);
			},
		});
		const cancelledDuringPersist = await diskManager.startTaskSession({
			taskId: "cursor-disk-stop",
			workspaceId: ctx.workspaceId,
			agentId: "cursor",
			binary: "cursor-agent",
			args: [],
			cwd: repo.repositoryPath,
			prompt: "落盘期间被 Stop",
			env: { CURSOR_CONFIG_DIR: cursorConfigDir },
			beforeAgentProcessLaunch: async () => undefined,
		});
		expect(ptySessionSpawnMock).not.toHaveBeenCalled();
		expect(cancelledDuringPersist.agentNativeConversationSessionIdentity).toBeUndefined();
		expect(hasAgentSessionSummaryPriorConversationEvidence(cancelledDuringPersist)).toBe(false);
		const persistedAfterRollback = await loadPersistedWorkspaceStateById(ctx.workspaceId);
		expect(
			persistedAfterRollback.sessions["cursor-disk-stop"]?.agentNativeConversationSessionIdentity,
		).toBeUndefined();
	});

	it("换代停掉旧活会话后被门禁拒绝：如实落为非活体（pid=null）而不标 failed/error，且还原旧 restartRequest", async () => {
		const homeDir = mkdtempSync(join(tmpdir(), "kanban-gate-replace-"));
		tempDirectories.push(homeDir);
		const cwd = join(homeDir, "repo");
		mkdirSync(cwd, { recursive: true });
		let nextPid = 4000;
		ptySessionSpawnMock.mockImplementation((request: MockSpawnRequest) => createMockPtySession(nextPid++, request));

		const manager = new TerminalSessionManager();
		await manager.startTaskSession({
			taskId: "replace-1",
			agentId: "antigravity",
			binary: "agy",
			args: ["--original"],
			cwd,
			prompt: "首次启动",
		});
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		const nativeSessionId = "11111111-2222-4333-8444-555555555555";
		manager.applyAgentNativeConversationSessionIdentity("replace-1", {
			sourceAgentId: "antigravity",
			nativeSessionId,
			transcriptPath: null,
			observedAt: Date.now(),
		});

		await expect(
			manager.refreshTaskTerminal({
				taskId: "replace-1",
				agentId: "antigravity",
				binary: "agy",
				args: ["--rejected-new"],
				cwd,
				prompt: "第二次启动但门禁拒绝",
				beforeAgentProcessLaunch: async () => {
					throw new Error("换代门禁拒绝");
				},
			}),
		).rejects.toBeInstanceOf(PreLaunchGateRejectedError);

		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(1);
		const summary = manager.getSummary("replace-1");
		expect(summary).not.toBeNull();
		if (!summary) throw new Error("expected summary");
		expect(summary.pid).toBeNull();
		expect(summary.reviewReason).not.toBe("error");
		expect(summary.agentNativeConversationSessionIdentity?.nativeSessionId).toBe(nativeSessionId);
		expect(resolveSessionFacets(summary).liveness).not.toBe("live");
		expect(resolveSessionFacets(summary).liveness).not.toBe("failed");

		// 触发自动唤醒验证 restartRequest 已还原为旧请求（带 --original，而非被拒绝的 --rejected-new）。
		const resumed = await manager.resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery("replace-1");
		expect(resumed).toBe(true);
		expect(ptySessionSpawnMock).toHaveBeenCalledTimes(2);
		const lastPrepareInput = prepareAgentLaunchMock.mock.calls.at(-1)?.[0] as { args: string[] };
		expect(lastPrepareInput.args).toEqual(["--original"]);
	});

	it("模态待答（question）历史会话在续跑门禁被拒绝时保留 userTurnKind，不降级成 review", async () => {
		const homeDir = mkdtempSync(join(tmpdir(), "kanban-gate-modal-"));
		tempDirectories.push(homeDir);
		const cwd = join(homeDir, "repo");
		mkdirSync(cwd, { recursive: true });
		const manager = new TerminalSessionManager();
		const nativeSessionId = "22222222-3333-4444-8555-666666666666";
		manager.hydrateFromRecord({
			"modal-1": {
				taskId: "modal-1",
				state: "awaiting_review",
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "question",
				agentId: "antigravity",
				workspacePath: cwd,
				pid: null,
				startedAt: Date.now() - 10_000,
				updatedAt: Date.now() - 5_000,
				lastOutputAt: Date.now() - 5_000,
				reviewReason: "hook",
				exitCode: 0,
				lastHookAt: null,
				latestHookActivity: null,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId,
					transcriptPath: null,
					observedAt: Date.now() - 5_000,
				},
			},
		});

		await expect(
			manager.startTaskSession({
				taskId: "modal-1",
				agentId: "antigravity",
				binary: "agy",
				args: [],
				cwd,
				prompt: "",
				priorAgentConversationResumption: { resumptionCause: "user_requested_agent_session_restart" },
				beforeAgentProcessLaunch: async () => {
					throw new Error("模态待答续跑门禁拦截");
				},
			}),
		).rejects.toBeInstanceOf(PreLaunchGateRejectedError);

		const summary = manager.getSummary("modal-1");
		expect(summary).not.toBeNull();
		if (!summary) throw new Error("expected modal summary");
		expect(resolveSessionFacets(summary)).toEqual({
			turnOwner: "user",
			liveness: "exited",
			userTurnKind: "question",
		});
		expect(summary.reviewReason).toBe("hook");
		expect(summary.restorationContinuationGuardState).toBe("inactive");
	});

	it("Independent PTY Host 门禁拒绝后预留落盘清理失败时，绝不遮盖原本的 PreLaunchGateRejectedError 且不发送 spawn RPC", async () => {
		const runtimeHomeDirectoryPath = mkdtempSync("/tmp/kphg-");
		tempDirectories.push(runtimeHomeDirectoryPath);
		const runtimeIdentity = { runtimeHomeDirectoryPath, runtimePort: 3998 };
		const buildIdentity = "test-gate-host-build";
		const socketPath = resolveAgentSessionPtyHostSocketPath(runtimeIdentity, buildIdentity);
		mkdirSync(dirname(socketPath), { recursive: true });
		writeFileSync(socketPath, "");

		const requestSpawnHostedSession = vi.fn();
		const fakeConnection = {
			isClosed: false,
			hostHello: {
				hostProcessId: process.pid,
				hostStartedAtEpochMs: Date.now() - 1000,
			},
			setEventHandlers: vi.fn(),
			requestListHostedSessions: vi.fn(async () => []),
			requestSpawnHostedSession,
			close: vi.fn(),
		};
		vi.spyOn(AgentSessionPtyHostControllerConnection, "connectAsController").mockResolvedValue(
			fakeConnection as unknown as AgentSessionPtyHostControllerConnection,
		);
		vi.spyOn(hostedSessionCliClientRequests, "queryAgentSessionPtyHostReadOnlyStatus").mockResolvedValue({
			kind: "agent_session_pty_host_unreachable",
			failureMessage: "test stub",
			noHostIsListening: true,
		});

		const warnings: string[] = [];
		const facade = await AgentSessionPtyHostRuntimeFacade.start({
			runtimeIdentity,
			warn: (message) => warnings.push(message),
			currentBuildHostDescriptor: {
				hostBuildIdentity: buildIdentity,
				launchCommand: { executablePath: process.execPath, leadingArguments: [] },
			},
			launchHostAndWaitUntilSocketAcceptsConnections: async () => {
				throw new Error("unexpected host launch");
			},
		});
		facadesClosedAfterEachTest.push(facade);

		const originalWriteJson = lockedFileSystem.writeJsonFileAtomic.bind(lockedFileSystem);
		let pendingOwnershipWrites = 0;
		vi.spyOn(lockedFileSystem, "writeJsonFileAtomic").mockImplementation(async (path, value, options) => {
			if (String(path).includes("pending-hosted-session-spawn-ownership")) {
				pendingOwnershipWrites += 1;
				if (pendingOwnershipWrites === 2) {
					throw new Error("模拟撤销预留落盘 IO 故障");
				}
			}
			return originalWriteJson(path, value, options);
		});

		const spawner = facade.createHostedTerminalPtyProcessSpawnerForWorkspace("ws-host-gate", "/tmp/repo");
		const originalGateError = new PreLaunchGateRejectedError("host 门禁主动拦截");
		let caught: unknown;
		try {
			await spawner.spawnHostedTerminalPtyProcess({
				taskId: "host-task-1",
				hostedSessionKind: "task_agent_session",
				binary: "agy",
				args: [],
				cwd: "/tmp/repo",
				env: { TERM: "xterm-256color" },
				cols: 120,
				rows: 40,
				beforeAgentProcessLaunch: async () => {
					throw originalGateError;
				},
				onData: () => {},
				onExit: () => {},
			});
		} catch (error) {
			caught = error;
		}

		expect(caught).toBe(originalGateError);
		expect(requestSpawnHostedSession).not.toHaveBeenCalled();
		expect(warnings.some((message) => message.includes("撤销尚未发送 spawn 的 hosted session 预留落盘失败"))).toBe(
			true,
		);
	});

	it("ACP 门禁拒绝与并发 Stop/改名：不提前广播幽灵消息与 awaiting_review、保留并发改名、Stop 不留 startedAt 且重试可正常启动", async () => {
		const homeDir = mkdtempSync(join(tmpdir(), "kanban-gate-acp-"));
		tempDirectories.push(homeDir);
		const cwd = join(homeDir, "repo");
		mkdirSync(cwd, { recursive: true });

		let spawnAttempt = 0;
		const closeMock = vi.fn();
		const promptMock = vi.fn(async () => ({ stopReason: "end_turn" as const }));
		const startConnectionSpy = vi
			.spyOn(AcpClientConnectionRuntime.prototype, "startTaskConnection")
			.mockImplementation(async (input) => {
				await input.beforeAgentProcessLaunch?.();
				if (input.isRuntimeSessionIncarnationCurrent?.() === false) {
					throw new Error("启动已被停止或替换，未创建 ACP 子进程。");
				}
				spawnAttempt += 1;
				return {
					taskId: input.taskId,
					agentId: input.agentId,
					pid: 9876,
					sessionId: "acp-native-session-1",
					prompt: promptMock,
					cancel: vi.fn(async () => undefined),
					close: closeMock,
					onUpdate: vi.fn(() => () => {}),
					onExit: vi.fn(() => () => {}),
					hasExited: vi.fn(() => false),
				} as unknown as Awaited<ReturnType<AcpClientConnectionRuntime["startTaskConnection"]>>;
			});

		const service = new AcpTaskSessionService(null);
		const emittedMessages: Array<{ taskId: string; content: string }> = [];
		const emittedSummaries: RuntimeTaskSessionSummary[] = [];
		service.onMessage((taskId, message) => emittedMessages.push({ taskId, content: message.content }));
		service.onSummary((summary) => emittedSummaries.push(summary));

		const gateMessage = "ACP 启动前门禁拦截";

		// 1) 门禁拒绝且期间并发改名：不广播任何消息、不发 awaiting_review、保留并发改名。
		let caught: unknown;
		try {
			await service.startTaskSession({
				taskId: "acp-1",
				agentId: "omp",
				cwd,
				prompt: "首次 ACP 提示词",
				permissionMode: "ask_for_every_tool_use",
				beforeAgentProcessLaunch: async () => {
					service.applyTaskConversationSessionMetadata("acp-1", {
						workspaceTaskId: "acp-1",
						taskConversationSessionRole: "main",
						taskConversationSessionContextSource: "main",
						parentTaskConversationSessionId: null,
						mainSessionOriginTurnNumber: null,
						mainSessionOriginUserMessagePreview: null,
						latestUserMessagePreview: null,
						conversationSessionName: "门禁期间的新名称",
						conversationSessionNameVersion: 2,
					});
					throw new Error(gateMessage);
				},
			});
		} catch (error) {
			caught = error;
		}

		expect(spawnAttempt).toBe(0);
		expect(caught).toBeInstanceOf(PreLaunchGateRejectedError);
		expect(caught).toBeInstanceOf(PtyAgentProcessConfirmedNotSpawnedError);
		expect((caught as Error).message).toBe(gateMessage);
		expect(emittedMessages).toEqual([]);
		expect(emittedSummaries.some((s) => s.taskId === "acp-1" && s.state === "awaiting_review")).toBe(false);

		const summaryAfterReject = service.getSummary("acp-1");
		expect(summaryAfterReject).not.toBeNull();
		if (!summaryAfterReject) throw new Error("expected ACP summary");
		expect(summaryAfterReject.startedAt).toBeNull();
		expect(summaryAfterReject.pid).toBeNull();
		expect(summaryAfterReject.reviewReason).toBeNull();
		expect(resolveSessionFacets(summaryAfterReject).liveness).toBe("none");
		expect(summaryAfterReject.taskConversationSessionMetadata?.conversationSessionName).toBe("门禁期间的新名称");
		expect(service.listMessages("acp-1")).toEqual([]);

		// 2) 门禁等待期间并发 stopTaskSession：不留 startedAt 与幽灵消息，后续可正常全新启动。
		const stoppedSummary = await service.startTaskSession({
			taskId: "acp-stop",
			agentId: "omp",
			cwd,
			prompt: "门禁期间被 Stop 的提示词",
			permissionMode: "ask_for_every_tool_use",
			beforeAgentProcessLaunch: async () => {
				await service.stopTaskSession("acp-stop");
			},
		});
		expect(spawnAttempt).toBe(0);
		expect(stoppedSummary.startedAt).toBeNull();
		expect(hasAgentSessionSummaryPriorConversationEvidence(stoppedSummary)).toBe(false);
		expect(service.listMessages("acp-stop")).toEqual([]);
		expect(emittedMessages.filter((m) => m.taskId === "acp-stop")).toEqual([]);

		// 3) 重试不带拦截门禁应正常启动，且只有一条用户消息（订阅端与服务端均不重复）。
		const retrySummary = await service.startTaskSession({
			taskId: "acp-1",
			agentId: "omp",
			cwd,
			prompt: "首次 ACP 提示词",
			permissionMode: "ask_for_every_tool_use",
		});
		expect(spawnAttempt).toBe(1);
		expect(retrySummary.pid).toBe(9876);
		expect(service.listMessages("acp-1")).toHaveLength(1);
		expect(service.listMessages("acp-1")[0]?.content).toBe("首次 ACP 提示词");
		expect(emittedMessages.filter((m) => m.taskId === "acp-1")).toHaveLength(1);

		// 4) 门禁等待期间并发改名且门禁随后通过：提交启动摘要时保留最新名称与版本，不被请求旧 metadata 覆盖。
		const renamedAndStarted = await service.startTaskSession({
			taskId: "acp-rename-pass",
			agentId: "omp",
			cwd,
			prompt: "门禁通过且并发改名",
			permissionMode: "ask_for_every_tool_use",
			taskConversationSessionMetadata: {
				workspaceTaskId: "acp-rename-pass",
				taskConversationSessionRole: "main",
				taskConversationSessionContextSource: "main",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
				conversationSessionName: "旧名称",
				conversationSessionNameVersion: 1,
			},
			beforeAgentProcessLaunch: async () => {
				service.applyTaskConversationSessionMetadata("acp-rename-pass", {
					workspaceTaskId: "acp-rename-pass",
					taskConversationSessionRole: "main",
					taskConversationSessionContextSource: "main",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
					conversationSessionName: "门禁期间的新名称",
					conversationSessionNameVersion: 2,
				});
			},
		});
		expect(renamedAndStarted.taskConversationSessionMetadata?.conversationSessionName).toBe("门禁期间的新名称");
		expect(renamedAndStarted.taskConversationSessionMetadata?.conversationSessionNameVersion).toBe(2);

		// 5) 门禁等待期间 /clear 清空后旧启动迟到收尾：不得复活被 /clear 删除的 latestStartRequest。
		let releaseStaleGate!: () => void;
		const staleGate = new Promise<void>((resolve) => {
			releaseStaleGate = resolve;
		});
		const stalePromise = service.startTaskSession({
			taskId: "acp-clear-race",
			agentId: "omp",
			cwd,
			prompt: "旧启动请求",
			permissionMode: "ask_for_every_tool_use",
			beforeAgentProcessLaunch: async () => {
				await staleGate;
			},
		});
		await vi.waitFor(() => expect(releaseStaleGate).toBeTypeOf("function"));
		service.clearTaskSession("acp-clear-race");
		releaseStaleGate();
		await stalePromise;
		expect(await service.resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery("acp-clear-race")).toBe(
			false,
		);
		startConnectionSpy.mockRestore();
	});
});
