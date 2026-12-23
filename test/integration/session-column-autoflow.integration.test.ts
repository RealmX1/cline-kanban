import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RuntimeBoardCard, RuntimeBoardData, RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import { applySessionFacets } from "../../src/core/session-activity";
import { getTaskColumnId, moveTaskToColumn } from "../../src/core/task-board-mutations";
import type { TaskCommandExecutionRecord } from "../../src/core/task-command-execution-contract";
import {
	type ConversationTaskSessionSubscriptionSource,
	createRuntimeStateHub,
} from "../../src/server/runtime-state-hub";
import { createSessionColumnAutoflow, resolveColumnSessionSummary } from "../../src/server/session-column-autoflow";
import * as workspaceState from "../../src/state/workspace-state";
import {
	listWorkspaceIndexEntries,
	loadWorkspaceContext,
	loadWorkspaceState,
	mutateWorkspaceState,
	removeWorkspaceIndexEntry,
	savePersistedWorkspaceSessionsById,
	saveWorkspaceState,
} from "../../src/state/workspace-state";
import { withTaskClosureLifecycleLocks } from "../../src/task-closure/task-closure-operation-store";
import * as notices from "../../src/task-command-execution/task-command-execution-continuation-notices";
import * as commandStore from "../../src/task-command-execution/task-command-execution-store";
import type { TerminalSessionManager } from "../../src/terminal/session-manager";
import { createTaskCardActionPerTaskCommandSerializer } from "../../src/trpc/task-card-action-per-task-command-serializer";
import { createIsolatedGitTestWorkspaceFixture } from "../git-repository-mutation-safety/isolated-git-test-workspace-fixture";
import { waitForConditionWithinLoadSensitiveTwoTierDeadline } from "../utilities/load-sensitive-wall-clock-two-tier-deadline";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE as intent } from "../utilities/task-mutation-intent-for-test-fixture";
import {
	computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts,
	createSpawnedChildProcessRegistrySigkilledAfterEachTest,
	sigkillChildProcessAndWaitForExit,
	waitForRuntimeServerStartupBannerOrSigkillChild,
} from "./runtime-integration-test-spawned-child-process-lifecycle";

function card(id: string): RuntimeBoardCard {
	return {
		id,
		title: id,
		prompt: "Example",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 1000,
		updatedAt: 2000,
	};
}
function board(ids: string[]): RuntimeBoardData {
	return {
		columns: [
			{ id: "backlog", title: "Backlog", cards: [] },
			{ id: "in_progress", title: "In Progress", cards: ids.map(card) },
			{ id: "review", title: "Review", cards: [] },
			{ id: "validation", title: "Validation", cards: [] },
			{ id: "trash", title: "Done", cards: [] },
		],
	};
}
function ready(taskId: string): RuntimeTaskSessionSummary {
	return applySessionFacets({
		taskId,
		state: "awaiting_review",
		agentId: "codex",
		startedAt: 1200,
		updatedAt: 1800,
		pid: null,
		workspacePath: null,
		exitCode: 143,
		lastHookAt: null,
		lastOutputAt: null,
		latestHookActivity: null,
		reviewReason: "exit",
	});
}

async function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	const home = fixture.isolatedHomeDirectoryPath;
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "ledger"));
	const createRepo = async (name: string) => {
		const { repositoryPath } = fixture.createNonBareRepository({
			repositoryDirectoryName: name,
			initialBranchName: "main",
		});
		return await loadWorkspaceContext(repositoryPath);
	};
	const first = await createRepo("first");
	const live = new Map<string, RuntimeTaskSessionSummary>();
	const serializer = createTaskCardActionPerTaskCommandSerializer();
	const broadcast = vi.fn(async () => {});
	const warn = vi.fn();
	const service = createSessionColumnAutoflow({ serializer, live: (_, id) => live.get(id), broadcast, warn });
	return {
		service,
		createRepo,
		first,
		live,
		serializer,
		broadcast,
		warn,
		async cleanup() {
			await service.stop();
			fixture.cleanup();
		},
	};
}
const children = createSpawnedChildProcessRegistrySigkilledAfterEachTest();
afterEach(async () => {
	await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

describe("无页面的主会话移列", () => {
	it("跨通道优先采用有活进程的主摘要，两个都退出时才看最新时间", () => {
		const older = ready("old");
		const newer = { ...older, updatedAt: older.updatedAt + 1 };
		const source = (s: RuntimeTaskSessionSummary, live = false) => ({
			getSummary: () => s,
			hasLiveTaskSession: () => live,
		});
		expect(resolveColumnSessionSummary("old", source(newer), source(older, true))).toBe(older);
		expect(resolveColumnSessionSummary("old", source(older, true), source(newer))).toBe(older);
		expect(resolveColumnSessionSummary("old", source(older), source(newer))).toBe(newer);
	});
	it("启动枚举与读取等待记录暂时失败后仍可补移，不需要新的会话事件", async () => {
		const f = await setup();
		const { repoPath } = f.first;
		await f.service.stop();
		const service = createSessionColumnAutoflow({
			serializer: f.serializer,
			live: () => null,
			broadcast: f.broadcast,
			warn: f.warn,
		});
		try {
			await saveWorkspaceState(repoPath, intent, { board: board(["retry"]), sessions: { retry: ready("retry") } });
			vi.spyOn(workspaceState, "listWorkspaceIndexEntries").mockRejectedValueOnce(new Error("index unavailable"));
			vi.spyOn(commandStore, "readTaskCommandExecutionsForObservation").mockRejectedValueOnce(
				new Error("temporarily unavailable"),
			);
			service.start();
			await vi.waitFor(() => expect(f.broadcast).toHaveBeenCalledTimes(1), { timeout: 10000 });
			expect(getTaskColumnId((await loadWorkspaceState(repoPath)).board, "retry")).toBe("review");
			expect(f.warn).toHaveBeenCalledTimes(2);
		} finally {
			await service.stop();
			await f.cleanup();
		}
	}, 20000);

	it(
		"隔离 runtime 启动时补移未打开项目的已退出主会话，无需发任何页面请求",
		{
			timeout: computeIntegrationTestTimeoutMsCoveringRuntimeColdStarts({
				runtimeColdStartCount: 1,
				testBodyTimeoutBudgetMs: 45000,
			}),
		},
		async (context) => {
			const fixture = createIsolatedGitTestWorkspaceFixture();
			const home = fixture.isolatedHomeDirectoryPath;
			const ledger = join(home, "ledger");
			vi.stubEnv("HOME", home);
			vi.stubEnv("USERPROFILE", home);
			vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", ledger);
			try {
				const first = fixture.createNonBareRepository({ repositoryDirectoryName: "open" });
				const cold = fixture.createNonBareRepository({ repositoryDirectoryName: "unopened" });
				await loadWorkspaceContext(first.repositoryPath);
				await loadWorkspaceContext(cold.repositoryPath);
				const pending = board(["abc12", "def34"]);
				const blocked = pending.columns[1].cards[1];
				blocked.taskShelvingState = { isShelved: true, lastChangedAt: 1500 };
				await saveWorkspaceState(cold.repositoryPath, intent, {
					board: pending,
					sessions: { abc12: ready("abc12"), def34: ready("def34") },
				});
				const env = fixture.createIsolatedChildProcessEnvironment({
					KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT: ledger,
					KANBAN_AGENT_SESSION_PTY_HOST_MODE: "disabled",
					CODEX_HOME: join(home, ".codex"),
					CODEX_SQLITE_HOME: join(home, ".codex"),
				});
				const child = children.register(
					spawn(
						process.execPath,
						[
							"--require",
							resolve("test/integration/shutdown-ipc-hook.cjs"),
							"--import",
							pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href,
							resolve("src/cli.ts"),
							"--port",
							"auto",
							"--no-open",
							"--no-passcode",
						],
						{ cwd: first.repositoryPath, env, stdio: ["ignore", "pipe", "pipe", "ipc"] },
					),
				);
				await waitForRuntimeServerStartupBannerOrSigkillChild(child);
				await waitForConditionWithinLoadSensitiveTwoTierDeadline(
					context,
					{
						waitedForDescription: "无页面的启动自动移列",
						softDeadlineMsExpectedOnUncontendedHost: 5000,
						hardDeadlineMsOnlyExplainedByRealHangOrRegression: 20000,
					},
					async () => getTaskColumnId((await loadWorkspaceState(cold.repositoryPath)).board, "abc12") === "review",
				);
				await sigkillChildProcessAndWaitForExit(child);
				const final = await loadWorkspaceState(cold.repositoryPath);
				expect(getTaskColumnId(final.board, "abc12")).toBe("review");
				expect(getTaskColumnId(final.board, "def34")).toBe("in_progress");
			} finally {
				await children.sigkillEveryStillRunningChildProcessAndWaitForExit();
				fixture.cleanup();
			}
		},
	);
	it("冷项目只凭主会话补移。中断、失去进程和其他 Backlog 卡不随整板写入误移", async () => {
		const f = await setup();
		try {
			const { workspaceId, repoPath } = await f.createRepo("cold");
			const initial = board(["ended", "manual", "failed", "parked", "side"]);
			initial.columns[0].cards.push(card("other"));
			initial.columns[3].cards.push(card("stale"));
			const saved = await saveWorkspaceState(repoPath, intent, { board: initial, sessions: {} });
			const sessions: Record<string, RuntimeTaskSessionSummary> = {
				ended: ready("ended"),
				failed: applySessionFacets({
					...ready("failed"),
					state: "interrupted",
					turnOwner: "user",
					userTurnKind: "interrupted",
					liveness: "interrupted",
				}),
				parked: ready("parked"),
				other: applySessionFacets({
					...ready("other"),
					state: "interrupted",
					turnOwner: "user",
					userTurnKind: "interrupted",
					liveness: "interrupted",
				}),
				stale: applySessionFacets({
					...ready("stale"),
					state: "running",
					pid: 42,
					turnOwner: "agent",
					userTurnKind: null,
					liveness: "live",
					lastEffectiveAgentConversationActivityObservation: {
						observedAtMs: Date.now(),
						activityKind: "agent_output",
						evidenceKind: "persisted_agent_transcript",
					},
				}),
			};
			const revision = await savePersistedWorkspaceSessionsById(workspaceId, sessions, saved.revision);
			f.live.set("parked", {
				...ready("parked"),
				awaitingDispatchedBackgroundWork: { sinceMs: 1300, label: "waiting" },
			});
			f.live.set("child", {
				...ready("child"),
				taskConversationSessionMetadata: {
					workspaceTaskId: "side",
					taskConversationSessionRole: "by_the_way",
					taskConversationSessionContextSource: "started_from_scratch",
					parentTaskConversationSessionId: null,
					mainSessionOriginTurnNumber: null,
					mainSessionOriginUserMessagePreview: null,
					latestUserMessagePreview: null,
				},
			});
			f.service.start();
			await vi.waitFor(() => expect(f.broadcast).toHaveBeenCalledWith(workspaceId, repoPath), { timeout: 10000 });
			await f.service.stop();
			const final = await loadWorkspaceState(repoPath);
			expect(final.revision).toBe(revision + 1);
			expect(final.board.columns.find((c) => c.id === "review")?.cards.map((c) => c.id)).toEqual(["ended"]);
			expect(getTaskColumnId(final.board, "other")).toBe("backlog");
			expect(getTaskColumnId(final.board, "stale")).toBe("validation");
			for (const id of ["failed", "parked", "side", "manual"])
				expect(getTaskColumnId(final.board, id)).toBe("in_progress");
			expect(f.warn).not.toHaveBeenCalled();
		} finally {
			await f.cleanup();
		}
	}, 20000);

	it("索引持续故障只自动重试两次，下一次外部事件仍能唤醒", async () => {
		const f = await setup();
		const resolve = vi
			.spyOn(workspaceState, "resolveRegisteredWorkspaceScopeByIdWithoutGitProbe")
			.mockRejectedValue(new Error("failed index"));
		vi.useFakeTimers();
		try {
			f.service.reconsider(f.first.workspaceId, "manual");
			await vi.advanceTimersByTimeAsync(10000);
			expect(resolve).toHaveBeenCalledTimes(3);
			resolve.mockResolvedValue(null);
			f.service.reconsider(f.first.workspaceId, "manual");
			await vi.advanceTimersByTimeAsync(100);
			expect(resolve).toHaveBeenCalledTimes(4);
		} finally {
			vi.useRealTimers();
			await f.cleanup();
		}
	});
	it("另一持有者占用单卡生命周期锁时先提交并广播其余卡", async () => {
		const f = await setup();
		const { workspaceId, repoPath } = f.first;
		let release = () => {};
		let acquired = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const held = new Promise<void>((resolve) => {
			acquired = resolve;
		});
		const holder = withTaskClosureLifecycleLocks(workspaceId, ["occupied"], async () => {
			acquired();
			await gate;
		});
		try {
			await Promise.race([held, holder]);
			await saveWorkspaceState(repoPath, intent, {
				board: board(["occupied", "free"]),
				sessions: { occupied: ready("occupied"), free: ready("free") },
			});
			await vi.waitFor(() => expect(f.broadcast).toHaveBeenCalledTimes(1), { timeout: 10000 });
			const during = await loadWorkspaceState(repoPath);
			expect(getTaskColumnId(during.board, "free")).toBe("review");
			expect(getTaskColumnId(during.board, "occupied")).toBe("in_progress");
			release();
			await holder;
			await vi.waitFor(() => expect(f.broadcast).toHaveBeenCalledTimes(2), { timeout: 10000 });
			expect(getTaskColumnId((await loadWorkspaceState(repoPath)).board, "occupied")).toBe("review");
		} finally {
			release();
			await holder;
			await f.cleanup();
		}
	}, 25000);
	it.each(["park", "registered", "next", "malformed"])(
		"水合保护所属等待并在释放后重判（%s）",
		async (mode) => {
			if (mode === "malformed")
				vi.spyOn(notices, "hasBackgroundTaskCommandPresentation").mockRejectedValue(new Error("incomplete notice"));
			const f = await setup();
			const { workspaceId, repoPath } = f.first;
			try {
				const pending = {
					taskId: "pending",
					taskIncarnationCreatedAtEpochMs: 1000,
					originatingConversationSessionId: "pending",
					originatingNativeSessionId: "native",
					parkOwned: mode === "park",
					requiresOriginatingSessionBinding: true,
					originatingRuntimeSessionIncarnationId: null,
					specification: {},
					resultDeliveryHistory: mode === "next" ? [{ state: "native_accepted" }] : [],
					revokedAtEpochMs: null,
					businessDisposition: null,
					resultDelivery: mode === "next" ? { state: "known_not_submitted" } : null,
				} as unknown as TaskCommandExecutionRecord;
				const read = vi.spyOn(commandStore, "readTaskCommandExecutionsForObservation").mockResolvedValue([pending]);
				await saveWorkspaceState(repoPath, intent, {
					board: board(["pending", "normal"]),
					sessions: {
						pending: {
							...ready("pending"),
							agentNativeConversationSessionIdentity: {
								sourceAgentId: "codex",
								nativeSessionId: "native",
								transcriptPath: null,
								observedAt: 1700,
							},
						},
						normal: ready("normal"),
					},
				});
				f.service.start();
				await vi.waitFor(() => expect(f.broadcast).toHaveBeenCalledTimes(1), { timeout: 10000 });
				expect(getTaskColumnId((await loadWorkspaceState(repoPath)).board, "pending")).toBe("in_progress");
				if (mode === "malformed") expect(f.warn).toHaveBeenCalled();
				read.mockResolvedValue([
					{ ...pending, taskIncarnationCreatedAtEpochMs: 950 },
					{ ...pending, revokedAtEpochMs: 3000 },
				]);
				f.service.scan(workspaceId);
				await vi.waitFor(() => expect(f.broadcast).toHaveBeenCalledTimes(2), { timeout: 10000 });
				expect(getTaskColumnId((await loadWorkspaceState(repoPath)).board, "pending")).toBe("review");
			} finally {
				await f.cleanup();
			}
		},
		20000,
	);

	it.each(["pty", "acp"])(
		"真实 hub 收到 %s 交棒，不依赖客户端；重复事件只提交一次，后续活动仍可移回",
		async (transport) => {
			const f = await setup();
			const { workspaceId, repoPath } = f.first;
			const hub = createRuntimeStateHub({
				workspaceRegistry: {
					resolveWorkspaceForStream: async () => ({
						status: "no_registered_project",
						projectId: null,
						workspacePath: null,
					}),
					buildProjectsPayloadUsingCachedRuntimeProjectAvailability: async () => ({
						currentProjectId: null,
						projects: [],
					}),
					buildWorkspaceStateSnapshot: async () => {
						throw Error("不应加载页面");
					},
				},
			});
			let emit: ((s: RuntimeTaskSessionSummary) => void) | undefined;
			const source = {
				setCodexReviewMisclassificationPersistenceHandler: () => {},
				listSummaries: () => [],
				getSummary: (id: string) => f.live.get(id),
				onSummary: (cb: (s: RuntimeTaskSessionSummary) => void) => {
					emit = cb;
					return () => {
						emit = undefined;
					};
				},
				onMessage: () => () => {},
			};
			const unsubscribe = hub.registerTaskSessionSummaryObserver?.(f.service.observe);
			try {
				const saved = await saveWorkspaceState(repoPath, intent, { board: board(["active"]), sessions: {} });
				if (transport === "pty") hub.trackTerminalManager(workspaceId, source as unknown as TerminalSessionManager);
				else
					hub.trackAcpTaskSessionService(
						workspaceId,
						repoPath,
						source as unknown as ConversationTaskSessionSubscriptionSource,
					);
				const summary = ready("active");
				f.live.set("active", summary);
				if (!emit) throw Error("缺少摘要订阅");
				for (let n = 0; n < 12; n++) emit(summary);
				await vi.waitFor(() => expect(f.broadcast).toHaveBeenCalledTimes(1), { timeout: 10000 });
				const moved = await loadWorkspaceState(repoPath);
				expect(moved.revision).toBe(saved.revision + 1);
				expect(getTaskColumnId(moved.board, "active")).toBe("review");
				const active: RuntimeTaskSessionSummary = {
					...summary,
					state: "running",
					turnOwner: "agent",
					userTurnKind: null,
					liveness: "live",
					pid: 32,
					updatedAt: Date.now(),
					lastEffectiveAgentConversationActivityObservation: {
						observedAtMs: Date.now(),
						activityKind: "agent_output",
						evidenceKind: "structured_agent_session_event",
					},
				};
				f.live.set("active", active);
				emit(active);
				emit(summary);
				await vi.waitFor(() => expect(f.broadcast).toHaveBeenCalledTimes(2), { timeout: 10000 });
				const final = await loadWorkspaceState(repoPath);
				expect(getTaskColumnId(final.board, "active")).toBe("in_progress");
				expect(final.revision).toBe(saved.revision + 2);
			} finally {
				unsubscribe?.();
				await hub.close();
				await f.cleanup();
			}
		},
		30000,
	);

	it("人工移到 Validation 与自动写入共用按卡串行，最新手动位置优先", async () => {
		const f = await setup();
		const { workspaceId, repoPath } = f.first;
		try {
			await saveWorkspaceState(repoPath, intent, { board: board(["hold", "witness"]), sessions: {} });
			let release = () => {};
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const serial = vi.spyOn(f.serializer, "runTaskCardActionCommandSeriallyForTaskCards");
			const move = f.serializer.runTaskCardActionCommandSeriallyForTaskCards(workspaceId, ["hold"], async () => {
				await gate;
				await mutateWorkspaceState(repoPath, intent, (state) => ({
					board: moveTaskToColumn(state.board, "hold", "validation").board,
					value: null,
				}));
			});

			for (const id of ["hold", "witness"]) {
				f.live.set(id, ready(id));
				f.service.observe(workspaceId, ready(id));
			}
			try {
				await vi.waitFor(() => expect(f.broadcast).toHaveBeenCalledTimes(1), { timeout: 10000 });
				const during = await loadWorkspaceState(repoPath);
				expect(getTaskColumnId(during.board, "witness")).toBe("review");
				expect(getTaskColumnId(during.board, "hold")).toBe("in_progress");
			} finally {
				release();
			}
			await move;
			await vi.waitFor(() => expect(serial).toHaveBeenCalledTimes(3), { timeout: 10000 });
			await serial.mock.results[2]?.value;
			expect(f.broadcast).toHaveBeenCalledTimes(1);
			const final = await loadWorkspaceState(repoPath);
			expect(getTaskColumnId(final.board, "hold")).toBe("validation");
			expect(getTaskColumnId(final.board, "witness")).toBe("review");
		} finally {
			await f.cleanup();
		}
	}, 20000);

	it("拒绝旧网页重放自动移动，允许同批其他编辑，不登记消失的项目", async () => {
		const f = await setup();
		const { workspaceId, repoPath } = f.first;
		try {
			const bare = { ...intent, taskMutationIntentKind: "web_ui_workspace_board_state_save" };
			const web = {
				...bare,
				resolvedKanbanActor: {
					kanbanActorKind:
						"kanban_web_ui_request_with_verified_page_load_nonce_without_board_mutation_initiator_annotation" as const,
				},
			};
			const seed = await saveWorkspaceState(repoPath, intent, { board: board(["left", "right"]), sessions: {} });
			const { state: saved } = await mutateWorkspaceState(repoPath, intent, ({ board }) => {
				const left = board.columns[1]?.cards[0];
				if (!left) throw Error("missing card");
				return {
					board: {
						...board,
						columns: board.columns.map((c) => ({
							...c,
							cards: c.cards.map((t) => (t === left ? { ...t, taskDescription: "仅由服务端保存" } : t)),
						})),
					},
					value: null,
				};
			});
			for (const target of ["review", "validation"] as const) {
				const old = moveTaskToColumn(seed.board, "left", target).board;
				for (const expectedRevision of [undefined, saved.revision]) {
					const ignored = await saveWorkspaceState(repoPath, web, { board: old, sessions: {}, expectedRevision });
					expect(ignored.board).toEqual(saved.board);
					expect(ignored.revision).toBe(saved.revision);
				}
			}
			const old = moveTaskToColumn(seed.board, "left", "review").board;
			const mixed = structuredClone(old);
			const right = mixed.columns.flatMap((c) => c.cards).find((t) => t.id === "right");
			if (!right) throw Error("missing card");
			right.prompt = "edited";
			const edited = await saveWorkspaceState(repoPath, web, {
				board: mixed,
				sessions: {},
				expectedRevision: saved.revision,
			});
			expect(getTaskColumnId(edited.board, "left")).toBe("in_progress");
			expect(edited.board.columns.flatMap((c) => c.cards).find((t) => t.id === "right")?.prompt).toBe("edited");
			await expect(
				saveWorkspaceState(repoPath, web, { board: old, sessions: {}, expectedRevision: saved.revision }),
			).rejects.toThrow(/revision mismatch/);
			expect(edited.board.columns[1]?.cards[0]).toEqual(saved.board.columns[1]?.cards[0]);
			const direct = await saveWorkspaceState(repoPath, bare, {
				board: old,
				sessions: {},
				expectedRevision: edited.revision,
			});
			expect(getTaskColumnId(direct.board, "left")).toBe("review");
			await removeWorkspaceIndexEntry(workspaceId);
			await expect(
				mutateWorkspaceState(f.first, intent, (state) => ({ board: state.board, value: false })),
			).rejects.toThrow();
			expect(await listWorkspaceIndexEntries()).toEqual([]);
		} finally {
			await f.cleanup();
		}
	}, 20000);
});
