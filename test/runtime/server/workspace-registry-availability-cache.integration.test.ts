import { appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	AcpClientConnectionRuntime,
	type AcpTaskConnection,
} from "../../../src/acp-client-session/acp-client-connection-runtime";
import { AcpTaskSessionService } from "../../../src/acp-client-session/acp-task-session-service";
import { buildAntigravityNativeTranscriptPath } from "../../../src/agent-session-history/antigravity-native-transcript";
import type { RuntimeBoardCard, RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import {
	createRuntimeStateBroadcastCostRecorder,
	type RuntimeStateBroadcastCostWindowSample,
} from "../../../src/diagnostics/runtime-state-broadcast-cost-recorder";
import * as agentSessionResponseGenerationStopObserver from "../../../src/server/agent-session-response-generation-stop-observer";
import { createPersistedTaskSessionFactsCacheForUnloadedProjects } from "../../../src/server/persisted-task-session-facts-cache-for-unloaded-projects";
import { createRuntimeStateHub, type RuntimeStateHub } from "../../../src/server/runtime-state-hub";
import { createWorkspaceRegistry } from "../../../src/server/workspace-registry";
import * as workspaceState from "../../../src/state/workspace-state";
import { loadWorkspaceContext, loadWorkspaceState } from "../../../src/state/workspace-state";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

describe("workspace registry runtime project availability cache", () => {
	it("项目未加载时，跨项目读取从原生转录补齐存量 Neon 缓存参考", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const project = fixture.createNonBareRepository({ repositoryDirectoryName: "unloaded-neon-project" });
		const home = fixture.isolatedHomeDirectoryPath;
		const previousHome = process.env.HOME;
		process.env.HOME = home;
		try {
			const initial = await loadWorkspaceState(project.repositoryPath);
			const { workspaceId } = await loadWorkspaceContext(project.repositoryPath);
			const nativeSessionId = "11111111-2222-4333-8444-555555555555";
			const transcriptPath = buildAntigravityNativeTranscriptPath(home, nativeSessionId);
			if (!transcriptPath) throw new Error("expected canonical Antigravity transcript path");
			await mkdir(join(transcriptPath, ".."), { recursive: true });
			const observedAtMs = Date.now() - 1000;
			await writeFile(
				transcriptPath,
				`${JSON.stringify({
					step_index: 1,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					model: "gemini-4-neon-xhigh",
					created_at: new Date(observedAtMs).toISOString(),
				})}\n`,
			);
			const summary: RuntimeTaskSessionSummary = {
				taskId: "old-neon",
				contextUsage: {
					usedTokens: 320000,
					windowTokens: null,
					source: "last_input",
					observedAtMs,
					recovery: "unknown",
				},
				agentId: "antigravity",
				state: "awaiting_review",
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				workspacePath: project.repositoryPath,
				pid: null,
				startedAt: observedAtMs - 3 * 60 * 60_000 - 1000,
				updatedAt: observedAtMs - 3 * 60 * 60_000,
				lastOutputAt: observedAtMs - 3 * 60 * 60_000,
				reviewReason: null,
				exitCode: 0,
				lastHookAt: null,
				latestHookActivity: null,
				agentNativeConversationSessionIdentity: {
					sourceAgentId: "antigravity",
					nativeSessionId,
					transcriptPath,
					observedAt: observedAtMs,
				},
			};
			await workspaceState.savePersistedWorkspaceSessionsById(
				workspaceId,
				{ [summary.taskId]: summary },
				initial.revision,
			);
			let nowMs = Date.now();
			const cache = createPersistedTaskSessionFactsCacheForUnloadedProjects(() => nowMs);
			const card: RuntimeBoardCard = {
				id: summary.taskId,
				title: "Neon",
				prompt: "",
				baseRef: "main",
				startInPlanMode: false,
				createdAt: summary.updatedAt,
				updatedAt: summary.updatedAt,
			};
			expect(
				(await cache.loadTaskSessionFactsByTaskId(workspaceId)).get(summary.taskId)
					?.lastAgentConversationPromptCacheReferenceObservation,
			).toBeNull();
			const shelvedCard = { ...card, taskShelvingState: { isShelved: true, lastChangedAt: nowMs } };
			expect(
				(await cache.loadTaskSessionFactsByTaskId(workspaceId, { cacheWarmCards: [shelvedCard] })).get(
					summary.taskId,
				)?.lastAgentConversationPromptCacheReferenceObservation,
			).toBeNull();
			for (const requireCompleteRead of [false, true]) {
				const facts = (
					await cache.loadTaskSessionFactsByTaskId(workspaceId, { requireCompleteRead, cacheWarmCards: [card] })
				).get(summary.taskId);
				expect(facts?.contextUsage?.usedTokens).toBe(320000);
				expect(facts?.lastAgentConversationPromptCacheReferenceObservation).toMatchObject({
					observedAtMs,
					antigravityNativeResponse: { modelId: "gemini-4-neon-xhigh", nativeSessionId },
				});
			}
			await appendFile(
				transcriptPath,
				`${JSON.stringify({
					step_index: 2,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					model: "gemini-4-argon-high",
					created_at: new Date(observedAtMs).toISOString(),
				})}\n`,
			);
			expect(
				(await cache.loadTaskSessionFactsByTaskId(workspaceId, { cacheWarmCards: [card] })).get(summary.taskId)
					?.lastAgentConversationPromptCacheReferenceObservation?.antigravityNativeResponse?.modelId,
			).toBe("gemini-4-neon-xhigh");
			nowMs += 15_000;
			for (const requireCompleteRead of [false, true]) {
				const facts = (
					await cache.loadTaskSessionFactsByTaskId(workspaceId, { requireCompleteRead, cacheWarmCards: [card] })
				).get(summary.taskId);
				expect(
					facts?.lastAgentConversationPromptCacheReferenceObservation?.antigravityNativeResponse?.modelId,
				).toBe("gemini-4-argon-high");
				expect(facts?.contextUsage).toBeUndefined();
			}
			await appendFile(
				transcriptPath,
				`${JSON.stringify({
					type: "USER_INPUT",
					source: "USER_EXPLICIT",
					step_index: 0,
					created_at: new Date(observedAtMs + 1000).toISOString(),
					content: "新分支",
				})}\n`,
			);
			nowMs += 15_000;
			for (const requireCompleteRead of [false, true]) {
				const facts = (
					await cache.loadTaskSessionFactsByTaskId(workspaceId, { requireCompleteRead, cacheWarmCards: [card] })
				).get(summary.taskId);
				expect(facts?.lastAgentConversationPromptCacheReferenceObservation).toBeNull();
				expect(facts?.contextUsage).toBeUndefined();
			}
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});

	it("切换项目只等待目标核验，其他项目在后台补证并广播", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const first = fixture.createNonBareRepository({ repositoryDirectoryName: "target-project" }).repositoryPath;
		const second = fixture.createNonBareRepository({
			repositoryDirectoryName: "slow-background-project",
		}).repositoryPath;
		const previousHome = process.env.HOME;
		process.env.HOME = fixture.isolatedHomeDirectoryPath;
		let releaseBackground!: () => void;
		const background = new Promise<void>((resolve) => {
			releaseBackground = resolve;
		});
		try {
			await loadWorkspaceState(first);
			await loadWorkspaceState(second);
			const target = await loadWorkspaceContext(first);
			const registry = await createWorkspaceRegistry({
				cwd: fixture.isolatedHomeDirectoryPath,
				loadGlobalRuntimeConfig: async () => ({}) as never,
				loadRuntimeConfig: async () => ({}) as never,
				hasGitRepository: () => false,
				inspectRuntimeProjectAvailability: async (path) => {
					if (path === second) await background;
					return { status: "available" };
				},
			});
			try {
				let resolved = false;
				const selection = registry.resolveWorkspaceForStream(target.workspaceId).then((result) => {
					resolved = true;
					return result;
				});
				await vi.waitFor(() => expect(resolved).toBe(true));
				expect((await selection).status).toBe("available");
				const payload = await registry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(
					target.workspaceId,
				);
				expect(payload.projects.find((project) => project.path === second)?.availability).toEqual({
					status: "unavailable",
					reason: "project_path_access_could_not_be_verified",
				});
			} finally {
				releaseBackground();
				registry.disposeWorkspace(target.workspaceId);
			}
		} finally {
			releaseBackground();
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});
	it("项目 git origin 的缓存有时效：补设 origin 后过了时效，项目摘要跟上（跨设备同源合并的依据）", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const repository = fixture.createNonBareRepository({ repositoryDirectoryName: "origin-cache-project" });
		const origin = fixture.createBareRepository({ repositoryDirectoryName: "origin-cache-project-origin.git" });
		const previousHome = process.env.HOME;
		process.env.HOME = fixture.isolatedHomeDirectoryPath;
		let nowMs = 1_000_000;
		try {
			await loadWorkspaceState(repository.repositoryPath);
			const context = await loadWorkspaceContext(repository.repositoryPath);
			const registry = await createWorkspaceRegistry({
				cwd: fixture.isolatedHomeDirectoryPath,
				loadGlobalRuntimeConfig: async () => ({}) as never,
				loadRuntimeConfig: async () => ({}) as never,
				hasGitRepository: () => false,
				inspectRuntimeProjectAvailability: async () => ({ status: "available" }),
				now: () => nowMs,
			});
			try {
				const originOf = async () =>
					(
						await registry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(context.workspaceId)
					).projects.find((project) => project.id === context.workspaceId)?.gitRemoteOriginUrl;
				expect(await originOf()).toBeNull();
				repository.runGit(["remote", "add", "origin", origin.repositoryPath]);
				nowMs += 60_000;
				expect(await originOf()).toBeNull();
				nowMs += 5 * 60_000;
				expect(await originOf()).toBe(origin.repositoryPath);
			} finally {
				registry.disposeWorkspace(context.workspaceId);
			}
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});
	it("冷恢复的 ACP 主会话与空侧会话在首帧覆盖已中断的终端水合快照", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const projectPath = fixture.createNonBareRepository({
			repositoryDirectoryName: "acp-resume-first-snapshot",
		}).repositoryPath;
		const previousHome = process.env.HOME;
		process.env.HOME = fixture.isolatedHomeDirectoryPath;
		let disposeRegistry: (() => void) | undefined;
		try {
			const initial = await loadWorkspaceState(projectPath);
			const context = await loadWorkspaceContext(projectPath);
			const interrupted: RuntimeTaskSessionSummary = {
				taskId: "main-session",
				state: "interrupted",
				turnOwner: "user",
				liveness: "interrupted",
				userTurnKind: "interrupted",
				agentId: "omp",
				sessionTransport: "acp_stdio_subprocess",
				workspacePath: projectPath,
				pid: null,
				startedAt: 1,
				updatedAt: 2,
				lastOutputAt: null,
				reviewReason: null,
				exitCode: null,
				lastHookAt: null,
				latestHookActivity: null,
			};
			const interruptedSideSession: RuntimeTaskSessionSummary = {
				...interrupted,
				taskId: "task-conversation-session-empty",
				taskConversationSessionMetadata: {
					workspaceTaskId: interrupted.taskId,
					taskConversationSessionRole: "task_collaborator",
					taskConversationSessionContextSource: "forked_from_main_current_turn",
					parentTaskConversationSessionId: interrupted.taskId,
					sideSessionCreatedAt: 1,
					mainSessionOriginTurnNumber: 1,
					mainSessionOriginUserMessagePreview: "原始任务",
					latestUserMessagePreview: null,
				},
			};
			await workspaceState.savePersistedWorkspaceSessionsById(
				context.workspaceId,
				{
					[interrupted.taskId]: interrupted,
					[interruptedSideSession.taskId]: interruptedSideSession,
				},
				initial.revision,
			);
			const resumedSessions = [interrupted, interruptedSideSession].map(
				(summary): RuntimeTaskSessionSummary => ({
					...summary,
					state: "awaiting_review",
					turnOwner: "user",
					liveness: "live",
					userTurnKind: "review",
					pid: 12345,
					updatedAt: 3,
				}),
			);
			const registry = await createWorkspaceRegistry({
				cwd: fixture.isolatedHomeDirectoryPath,
				loadGlobalRuntimeConfig: async () => ({}) as never,
				loadRuntimeConfig: async () => ({}) as never,
				hasGitRepository: () => false,
				listConversationTaskSessionSummariesForWorkspace: (workspaceId) =>
					workspaceId === context.workspaceId ? resumedSessions : [],
			});
			disposeRegistry = () => {
				registry.disposeWorkspace(context.workspaceId);
			};
			const snapshot = await registry.buildWorkspaceStateSnapshot(context.workspaceId, projectPath);
			for (const summary of resumedSessions) expect(snapshot.sessions[summary.taskId]).toEqual(summary);
		} finally {
			disposeRegistry?.();
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});

	it("ACP 停止并弃置后，真实 hub 不再把旧摘要叠加到当前 PTY 首帧", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const projectPath = fixture.createNonBareRepository({
			repositoryDirectoryName: "acp-discard-pty-current-owner-snapshot",
		}).repositoryPath;
		const previousHome = process.env.HOME;
		const previousCodexHome = process.env.CODEX_HOME;
		process.env.HOME = fixture.isolatedHomeDirectoryPath;
		process.env.CODEX_HOME = join(fixture.isolatedHomeDirectoryPath, "isolated-codex-configuration-home");
		vi.spyOn(
			agentSessionResponseGenerationStopObserver,
			"createAgentSessionResponseGenerationStopObserver",
		).mockReturnValue({
			observeTaskSessionSummary: () => {},
			forgetWorkspace: () => {},
			whenSettled: async () => {},
		});
		const activeAcpConnectionsByTaskId = new Map<string, AcpTaskConnection>();
		vi.spyOn(AcpClientConnectionRuntime.prototype, "getConnection").mockImplementation(
			(taskId) => activeAcpConnectionsByTaskId.get(taskId) ?? null,
		);
		vi.spyOn(AcpClientConnectionRuntime.prototype, "startTaskConnection").mockImplementation(async (request) => {
			const connection: AcpTaskConnection = {
				taskId: request.taskId,
				agentId: request.agentId,
				sessionId: `native-${request.taskId}`,
				pid: 12345,
				initializeResponse: { protocolVersion: 1, agentCapabilities: {} },
				prompt: vi.fn<AcpTaskConnection["prompt"]>(async () => ({ stopReason: "end_turn" })),
				cancel: vi.fn(async () => {}),
				setSessionMode: vi.fn(async () => {}),
				close: vi.fn(),
			};
			activeAcpConnectionsByTaskId.set(request.taskId, connection);
			return connection;
		});
		vi.spyOn(AcpClientConnectionRuntime.prototype, "disposeTaskConnection").mockImplementation((taskId) => {
			activeAcpConnectionsByTaskId.delete(taskId);
		});
		let runtimeStateHub: RuntimeStateHub | null = null;
		let disposeRegistry: (() => void) | undefined;
		const acpService = new AcpTaskSessionService();
		try {
			await loadWorkspaceState(projectPath);
			const context = await loadWorkspaceContext(projectPath);
			const registry = await createWorkspaceRegistry({
				cwd: fixture.isolatedHomeDirectoryPath,
				loadGlobalRuntimeConfig: async () => ({}) as never,
				loadRuntimeConfig: async () => ({}) as never,
				hasGitRepository: () => false,
				listConversationTaskSessionSummariesForWorkspace: (workspaceId) =>
					runtimeStateHub?.listTrackedConversationTaskSessionSummaries(workspaceId) ?? [],
			});
			disposeRegistry = () => registry.disposeWorkspace(context.workspaceId);
			runtimeStateHub = createRuntimeStateHub({
				workspaceRegistry: registry,
				runtimeStateBroadcastCostRecorder: null,
			});
			runtimeStateHub.trackAcpTaskSessionService(context.workspaceId, projectPath, acpService);
			const acpSummary = await acpService.startTaskSession({
				taskId: "switched-omp-session",
				agentId: "omp",
				cwd: projectPath,
				prompt: "",
				permissionMode: "ask_for_every_tool_use",
			});
			const terminalManager = await registry.ensureTerminalManagerForWorkspace(context.workspaceId, projectPath);
			terminalManager.hydrateFromRecord({
				[acpSummary.taskId]: {
					...acpSummary,
					state: "interrupted",
					turnOwner: "user",
					liveness: "interrupted",
					userTurnKind: "interrupted",
					pid: null,
					runtimeSessionIncarnationId: null,
					currentAgentProcessUserTurnIdleRetentionStarted: null,
				},
			});
			expect(terminalManager.getSummary(acpSummary.taskId)?.liveness).toBe("interrupted");
			const restoredAcpSnapshot = await registry.buildWorkspaceStateSnapshot(context.workspaceId, projectPath);
			expect(restoredAcpSnapshot.sessions[acpSummary.taskId]).toEqual(acpSummary);
			const stoppedAcpSummary = await acpService.stopTaskSession(acpSummary.taskId);
			expect(runtimeStateHub.listTrackedConversationTaskSessionSummaries(context.workspaceId)).toEqual([
				stoppedAcpSummary,
			]);
			acpService.discardTaskSessionLedgerEntry(acpSummary.taskId);
			expect(acpService.getSummary(acpSummary.taskId)).toBeNull();
			const activePtySummary: RuntimeTaskSessionSummary = {
				...acpSummary,
				sessionTransport: "pty_terminal",
				state: "running",
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
				pid: 23456,
				runtimeSessionIncarnationId: "current-pty-process",
				// 故意比 ACP 历史时间早，验证持有者资格而非按时间戳选胜者。
				updatedAt: 1,
			};
			vi.spyOn(terminalManager, "listSummaries").mockReturnValue([activePtySummary]);
			const switchedSnapshot = await registry.buildWorkspaceStateSnapshot(context.workspaceId, projectPath);
			expect(switchedSnapshot.sessions[acpSummary.taskId]).toEqual(activePtySummary);
			expect(runtimeStateHub.listTrackedConversationTaskSessionSummaries(context.workspaceId)).toEqual([]);
			const remainingAcpSummary = await acpService.startTaskSession({
				taskId: "remaining-acp-session",
				agentId: "omp",
				cwd: projectPath,
				prompt: "",
				permissionMode: "ask_for_every_tool_use",
			});
			expect(runtimeStateHub.listTrackedConversationTaskSessionSummaries(context.workspaceId)).toEqual([
				remainingAcpSummary,
			]);
			runtimeStateHub.disposeWorkspace(context.workspaceId);
			expect(acpService.getSummary(remainingAcpSummary.taskId)).toEqual(remainingAcpSummary);
			expect(runtimeStateHub.listTrackedConversationTaskSessionSummaries(context.workspaceId)).toEqual([]);
		} finally {
			await runtimeStateHub?.close();
			acpService.disposeAllTaskSessions();
			disposeRegistry?.();
			vi.restoreAllMocks();
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
			else process.env.CODEX_HOME = previousCodexHome;
		}
	});

	it("整板快照复用时隔离调用方的修改，同 revision 原子替换仍重新读取", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const project = fixture.createNonBareRepository({ repositoryDirectoryName: "snapshot-reuse" });
		const previousHome = process.env.HOME;
		process.env.HOME = fixture.isolatedHomeDirectoryPath;
		const samples: RuntimeStateBroadcastCostWindowSample[] = [];
		const recorder = createRuntimeStateBroadcastCostRecorder({ writeWindowSample: (sample) => samples.push(sample) });
		try {
			const initial = await loadWorkspaceState(project.repositoryPath);
			const { workspaceId } = await loadWorkspaceContext(project.repositoryPath);
			const path = workspaceState.getPersistedWorkspaceBoardFilePathById(workspaceId);
			await mkdir(initial.statePath, { recursive: true });
			const card = {
				id: "same-id",
				title: "before",
				prompt: "task",
				baseRef: "main",
				startInPlanMode: false,
				createdAt: 1,
				updatedAt: 1,
			};
			initial.board.columns[0].cards.push(card);
			await writeFile(path, JSON.stringify(initial.board));
			const snapshotCache = workspaceState.createWorkspaceSnapshotReadCache();
			const operation = recorder.beginOperation("initial_snapshot");
			const read = () => loadWorkspaceState(project.repositoryPath, { snapshotCache, operation });
			(await read()).board.columns[0].cards.length = 0;
			expect((await read()).board.columns[0].cards[0].title).toBe("before");
			card.title = "second";
			await writeFile(`${path}.next`, JSON.stringify(initial.board));
			await rename(`${path}.next`, path);
			expect((await read()).board.columns[0].cards[0].title).toBe("second");
			operation.finish("completed");
			recorder.flushWindow();
			const stages = samples[0].operations.initial_snapshot.stages;
			expect(stages.board_file_read_and_parse.completedStageCount).toBe(2);
			expect(stages.sessions_file_read_and_parse.completedStageCount).toBe(2);
			expect(stages.snapshot_read.completedStageCount).toBe(3);
		} finally {
			recorder.close();
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});

	it("项目摘要重复构建复用看板，文件变化后只重新加载对应看板", async () => {
		const fixture = createIsolatedGitTestWorkspaceFixture();
		const projectPath = fixture.createNonBareRepository({
			repositoryDirectoryName: "project-summary-board-cache",
		}).repositoryPath;
		const previousHome = process.env.HOME;
		process.env.HOME = fixture.isolatedHomeDirectoryPath;
		try {
			const initial = await loadWorkspaceState(projectPath);
			const workspaceContext = await loadWorkspaceContext(projectPath);
			await mkdir(workspaceState.getWorkspaceDirectoryPath(workspaceContext.workspaceId), { recursive: true });
			await writeFile(
				workspaceState.getPersistedWorkspaceBoardFilePathById(workspaceContext.workspaceId),
				JSON.stringify(initial.board),
			);
			const registry = await createWorkspaceRegistry({
				cwd: fixture.isolatedHomeDirectoryPath,
				loadGlobalRuntimeConfig: async () => ({}) as never,
				loadRuntimeConfig: async () => ({}) as never,
				hasGitRepository: () => false,
				inspectRuntimeProjectAvailability: async () => ({ status: "available" }),
			});
			const readBoard = vi.spyOn(workspaceState, "loadWorkspaceBoardById");
			try {
				await registry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(null);
				await registry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(null);
				expect(readBoard).toHaveBeenCalledTimes(1);
				const backlog = initial.board.columns.find((column) => column.id === "backlog");
				if (!backlog) throw new Error("隔离看板缺少 Backlog");
				backlog.cards.push({
					id: "new-task",
					title: "新任务",
					prompt: "新任务",
					baseRef: "main",
					startInPlanMode: false,
					createdAt: 1,
					updatedAt: 1,
				});
				await writeFile(
					workspaceState.getPersistedWorkspaceBoardFilePathById(workspaceContext.workspaceId),
					JSON.stringify(initial.board),
				);
				const updated = await registry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(null);
				expect(updated.projects[0]?.taskCounts.backlog).toBe(1);
				expect(readBoard).toHaveBeenCalledTimes(2);
			} finally {
				readBoard.mockRestore();
			}
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});

	it("reuses availability for summary broadcasts and refreshes it only when explicitly requested", async () => {
		const gitFixture = createIsolatedGitTestWorkspaceFixture();
		const temporaryHomePath = gitFixture.isolatedHomeDirectoryPath;
		const projectPath = gitFixture.createNonBareRepository({
			repositoryDirectoryName: "workspace-registry-availability-project",
		}).repositoryPath;
		const previousHome = process.env.HOME;
		process.env.HOME = temporaryHomePath;
		try {
			await loadWorkspaceState(projectPath);
			const workspaceContext = await loadWorkspaceContext(projectPath);
			const inspectRuntimeProjectAvailability = vi.fn(async () => ({ status: "available" as const }));
			const registry = await createWorkspaceRegistry({
				cwd: temporaryHomePath,
				loadGlobalRuntimeConfig: async () => ({}) as never,
				loadRuntimeConfig: async () => ({}) as never,
				hasGitRepository: () => false,
				inspectRuntimeProjectAvailability,
			});

			await registry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(null);
			await registry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(null);
			expect(inspectRuntimeProjectAvailability).toHaveBeenCalledTimes(1);

			await registry.buildProjectsPayload(null);
			expect(inspectRuntimeProjectAvailability).toHaveBeenCalledTimes(2);

			await registry.resolveWorkspaceForStream(workspaceContext.workspaceId);
			expect(inspectRuntimeProjectAvailability).toHaveBeenCalledTimes(3);
			await registry.buildProjectsPayloadUsingCachedRuntimeProjectAvailability(workspaceContext.workspaceId);
			expect(inspectRuntimeProjectAvailability).toHaveBeenCalledTimes(3);
		} finally {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
		}
	});
});
