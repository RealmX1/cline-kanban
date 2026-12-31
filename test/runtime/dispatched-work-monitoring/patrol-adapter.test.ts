import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeTaskSessionSummarySchema } from "../../../src/core/api-contract";
import {
	buildUnavailableTaskCreationOrigin,
	mapKanbanActorToTaskCreator,
	type TaskCreationOrigin,
} from "../../../src/core/task-creation-origin-contract";
import {
	createKanbanMonitoringObserver,
	hasPatrolPeers,
	interpretTaskCreationOrigin,
	readLocalPatrolCards,
	readPeerPatrolCards,
} from "../../../src/dispatched-work-monitoring/kanban-observation-adapter";
import { patrolMaterial } from "../../../src/dispatched-work-monitoring/patrol";
import { createTempDir } from "../../utilities/temp-dir";
import { buildObservation, buildSession, buildTask, HOUR, MINUTE, NOW, WORKSPACE } from "./monitoring-test-fixtures";

const io = vi.hoisted(() => ({
	outbox: vi.fn(),
	peers: vi.fn(),
	handshake: vi.fn(),
	projects: vi.fn(),
	git: vi.fn(),
	progress: vi.fn(),
	session: vi.fn(),
	claims: vi.fn(),
	head: vi.fn(),
	workspaces: vi.fn(async (): Promise<{ workspaceId: string; repoPath: string }[]> => []),
	board: vi.fn(),
	stops: vi.fn(),
	directory: vi.fn(),
	clientOptions: vi.fn(),
}));
vi.mock("../../../src/state/workspace-state", async (original) => ({
	...(await original<object>()),
	listWorkspaceIndexEntries: io.workspaces,
	readRegisteredWorkspaceBoardAndSessionsReadOnly: io.board,
	getWorkspaceDirectoryPath: io.directory,
}));
vi.mock("../../../src/task-conversation-sessions/task-conversation-session-operation-store", () => ({
	createTaskConversationSessionOperationStore: () => ({ read: io.stops }),
}));
vi.mock("../../../src/task-command-execution/task-command-execution-store", () => ({
	readTaskCommandExecutionsForObservation: async () => [],
}));
vi.mock("../../../src/state/queued-task-prompt-delivery-store", () => ({
	readWorkspaceQueuedTaskPromptDeliverySnapshotWithReadStatus: async () => ({ snapshot: { entriesByTaskId: {} } }),
}));
vi.mock("../../../src/trpc/work-unit-relation-read-api", () => ({
	createWorkUnitRelationReadApi: () => ({
		getTaskCreationOrigin: async () => ({ taskCreationOrigin: { recordState: "not_recorded" } }),
	}),
	readLatestNotificationSummaryTextOfTaskCardFromNotificationLifecycleArchive: async () => null,
}));
vi.mock("../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store", () => ({
	readPersistentKanbanInstanceIdentityIfAlreadyCreated: async () => null,
}));
vi.mock("../../../src/peer-kanban-instance-access/outbound-task-messages", () => ({
	listOutboundTaskMessages: io.outbox,
}));
vi.mock("../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store", () => ({
	listPairedPeerKanbanInstances: io.peers,
	listPairedPeerKanbanInstanceRecordsWithAccessToken: io.peers,
	buildOutboundEndpointFromPairedPeerRecord: (p: unknown) => p,
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-access-local-administration", () => ({
	performPeerKanbanInstanceIngressHandshakeAsAccessor: io.handshake,
}));
vi.mock("../../../src/peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client", () => ({
	createPeerKanbanInstanceIngressTrpcClient: (_endpoint: unknown, options: unknown) => {
		io.clientOptions(options);
		return {
			projects: { listCrossProjectTaskSwitcherEntriesWithinExtendedActivityHorizon: { query: io.projects } },
			workspace: { getTaskWorkspaceGitStatuses: { query: io.git } },
			runtime: {
				getTaskLongRunningProgressSnapshot: { query: io.progress },
				getTaskConversationSession: { query: io.session },
			},
		};
	},
}));
vi.mock("../../../src/workspace/git-utils", async (original) => ({
	...(await original<object>()),
	runGit: io.head,
}));
vi.mock("../../../src/cross-device-sync/coordination", () => ({ listTrackedRedClaims: io.claims }));

afterEach(() => {
	vi.restoreAllMocks();
	vi.resetAllMocks();
});

it("投递只信本机核实的创建来源，区分当时的主、侧会话", () => {
	const origin: TaskCreationOrigin = {
		...buildUnavailableTaskCreationOrigin(""),
		recordState: "recorded",
		creationOriginSource: "owning_kanban_instance_ledger",
		creator: mapKanbanActorToTaskCreator({ kanbanActorKind: "kanban_board_card_work_unit" }),
		derivationSource: {
			derivedFromWorkUnit: {
				workUnitType: "kanban_board_card",
				workspaceId: WORKSPACE,
				taskId: "creator",
				taskIncarnationCreatedAtEpochMs: NOW,
			},
			declaredByOtherKanbanInstanceUnverified: false,
			derivationKind: "created_by_acting_work_unit",
			derivedFromWorkUnitDisplayLabel: null,
			provenanceRelationId: null,
		},
	};
	for (const role of ["main", "side"] as const) {
		origin.derivationSourceConversationSession = {
			conversationSessionRole: role,
			kanbanTaskConversationSessionId: "session",
			nativeConversationSessionIdentity: null,
			verification: "declared_session_observed_in_source_work_unit",
		};
		expect(interpretTaskCreationOrigin(origin).creator).toMatchObject({
			conversationSessionRole: role,
			conversationSessionId: "session",
		});
		origin.derivationSourceConversationSession.verification = "declared_unverified";
		expect(interpretTaskCreationOrigin(origin).creator).not.toHaveProperty("conversationSessionId");
	}
});

it("发件箱仅投影必要字段，早期截断不反复告警，当前损坏和未能读取不当作成功", async () => {
	let now = NOW;
	const observe = createKanbanMonitoringObserver({
		listLiveSessionSummaries: () => [],
		getWorkspacePathById: () => null,
		now: () => now,
	});
	const row = { id: "one", actorHash: "actor", grantId: "private", idempotencyKey: "private", status: "failed" };
	const old = {
		coverage: "gap",
		truncatedAt: NOW - HOUR,
		items: [row, { ...row, id: "two", status: "delivered" }, { ...row, redacted: true }],
	};
	io.outbox.mockResolvedValue(old);
	const first = await observe(NOW + HOUR);
	expect(io.outbox).toHaveBeenCalledWith({}, { includeReadStatus: true });
	expect(first.gaps).toEqual([]);
	expect(first.outbound).toMatchObject([
		{ id: "one", actorHash: "actor" },
		{ id: "two", status: "delivered" },
	]);
	expect(JSON.stringify(first.outbound)).not.toContain("private");
	for (const [field, reason] of [
		["truncatedAt", "截断"],
		["recoveredAt", "恢复"],
		["missedAt", "记账"],
	] as const) {
		now += MINUTE;
		io.outbox.mockResolvedValue({ ...old, [field]: now });
		expect((await observe(NOW + HOUR)).gaps[0]?.reason).toContain(reason);
		expect((await observe(NOW + HOUR)).gaps).toEqual([]);
	}
	io.outbox
		.mockResolvedValueOnce({ coverage: "gap", missedAt: now, partial: true, items: [] })
		.mockResolvedValueOnce({ coverage: "gap", items: [] })
		.mockResolvedValueOnce({ coverage: "unavailable", items: [] });
	expect((await observe(NOW + HOUR)).gaps[0]?.reason).toContain("损坏");
	expect((await observe(NOW + HOUR)).gaps[0]?.reason).toContain("损坏");
	expect((await observe(NOW + HOUR)).gaps[0]?.reason).toContain("读不到");
});

it("交接后只看当前主会话的 Stop，记录读不到时保持任务观察缺口", async () => {
	const temp = createTempDir("patrol-stop-");
	try {
		io.directory.mockReturnValue(temp.path);
		io.workspaces.mockResolvedValue([{ workspaceId: WORKSPACE, repoPath: temp.path }]);
		io.board.mockResolvedValue({
			board: {
				columns: [
					{
						id: "review",
						cards: [
							{
								id: "previous",
								createdAt: NOW - HOUR,
								mainTaskConversationSessionId: "active",
								taskMainSessionHandover: {
									targetTaskConversationSessionId: "active",
									destination: { kind: "new_agent_session", agentId: "claude" },
								},
							},
						],
					},
				],
			},
			sessions: {},
		});
		io.outbox.mockResolvedValue({ coverage: "ok", items: [] });
		io.head.mockResolvedValue({ ok: true, stdout: "" });
		io.stops
			.mockResolvedValueOnce({ explicitlyStoppedSessionIds: ["previous"] })
			.mockResolvedValueOnce({ explicitlyStoppedSessionIds: ["active"] })
			.mockRejectedValueOnce(new Error("unavailable"));
		const summary = runtimeTaskSessionSummarySchema.parse({
			taskId: "active",
			agentId: "claude",
			workspacePath: temp.path,
			startedAt: NOW - MINUTE,
			updatedAt: NOW,
			lastOutputAt: NOW,
			pid: 42,
			exitCode: null,
			reviewReason: null,
			turnOwner: "agent",
			liveness: "live",
			userTurnKind: null,
			taskConversationSessionMetadata: {
				workspaceTaskId: "previous",
				taskConversationSessionRole: "main",
				taskConversationSessionContextSource: "main",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			},
		});
		const side = runtimeTaskSessionSummarySchema.parse({
			...summary,
			taskId: "live-side",
			taskConversationSessionMetadata: {
				...summary.taskConversationSessionMetadata,
				taskConversationSessionRole: "task_collaborator",
				taskConversationSessionContextSource: "started_from_scratch",
			},
		});
		const exitedSide = runtimeTaskSessionSummarySchema.parse({
			...side,
			taskId: "exited-side",
			pid: null,
			liveness: "exited",
			turnOwner: "user",
			userTurnKind: "review",
		});
		const observe = createKanbanMonitoringObserver({
			listLiveSessionSummaries: () => [summary, side, exitedSide],
			getWorkspacePathById: () => temp.path,
			now: () => NOW,
		});
		const fresh = await observe(NOW + MINUTE);
		expect(fresh.tasks[0]).toMatchObject({
			liveSideSessionIds: ["live-side"],
			stoppedSessionIds: ["previous"],
			handover: { modelId: null },
			session: { explicitlyStopped: false },
		});
		expect((await observe(NOW + MINUTE)).tasks[0]).toMatchObject({
			stoppedSessionIds: ["active"],
			session: { explicitlyStopped: true },
		});
		const missing = await observe(NOW + MINUTE);
		expect(missing.tasks[0]).toMatchObject({ stoppedSessionIds: null, session: { explicitlyStopped: "unknown" } });
		expect(missing.gaps).toContainEqual(expect.objectContaining({ scope: "tasks", workspaceId: WORKSPACE }));
	} finally {
		temp.cleanup();
	}
});

it("触限后留在原会话里等恢复算「会自己恢复」；排队消息暂扣按错误类型与上限判断，不看会话是否还在", async () => {
	const temp = createTempDir("monitor-usage-limit-");
	try {
		io.directory.mockReturnValue(temp.path);
		io.workspaces.mockResolvedValue([{ workspaceId: WORKSPACE, repoPath: temp.path }]);
		io.board.mockResolvedValue({
			board: { columns: [{ id: "in_progress", cards: [{ id: "card", createdAt: NOW - HOUR }] }] },
			sessions: {},
		});
		io.outbox.mockResolvedValue({ coverage: "ok", items: [] });
		io.head.mockResolvedValue({ ok: true, stdout: "" });
		io.stops.mockResolvedValue({ explicitlyStoppedSessionIds: [] });
		for (const [fields, automaticRecoveryPending, holdsQueuedMessagesAfterFailure] of [
			[{}, true, true],
			[{ liveness: "exited", pid: null }, false, true],
			[{ observedAtMs: NOW - 6 * HOUR }, false, false],
			[{ failureType: "server_error" }, false, false],
			[{ failureType: "authentication_failed" }, false, true],
		] as const) {
			const {
				failureType = "rate_limit",
				observedAtMs = NOW - 2 * HOUR,
				...sessionFields
			} = {
				...(fields as { failureType?: string; observedAtMs?: number }),
			};
			const summary = runtimeTaskSessionSummarySchema.parse({
				taskId: "card",
				agentId: "claude",
				workspacePath: temp.path,
				startedAt: NOW - 7 * HOUR,
				updatedAt: NOW,
				lastOutputAt: NOW,
				pid: 42,
				exitCode: null,
				reviewReason: "hook",
				turnOwner: "user",
				liveness: "live",
				userTurnKind: "error",
				agentTurnFailureReportedByHarness: {
					failureType,
					observedAtMs,
					runtimeSessionIncarnationId: null,
					turnSequence: 1,
				},
				...sessionFields,
			});
			const observe = createKanbanMonitoringObserver({
				listLiveSessionSummaries: () => [summary],
				getWorkspacePathById: () => temp.path,
				now: () => NOW,
			});
			expect((await observe(NOW + MINUTE)).tasks[0]?.session).toMatchObject({
				automaticRecoveryPending,
				holdsQueuedMessagesAfterFailure,
			});
		}
	} finally {
		temp.cleanup();
	}
});

it("PTY host 补记根进程已空闲回收即可识别，等待超时和回收失败除外", async () => {
	const temp = createTempDir("monitor-reclamation-");
	try {
		io.directory.mockReturnValue(temp.path);
		io.workspaces.mockResolvedValue([{ workspaceId: WORKSPACE, repoPath: temp.path }]);
		io.board.mockResolvedValue({
			board: { columns: [{ id: "in_progress", cards: [{ id: "card", createdAt: NOW - HOUR }] }] },
			sessions: {},
		});
		io.outbox.mockResolvedValue({ coverage: "ok", items: [] });
		io.head.mockResolvedValue({ ok: true, stdout: "" });
		io.stops.mockResolvedValue({ explicitlyStoppedSessionIds: [] });
		const runtimeSessionIncarnationId = "b5272125-5141-40fb-83b8-669e5379ed73";
		const outcome = {
			runtimeSessionIncarnationId,
			sessionTransport: "pty_terminal",
			reclamationTrigger: "response_generation_grace_period_expired",
			attemptedAt: NOW - MINUTE,
			completedAt: NOW - MINUTE,
			rootProcessExitConfirmed: true,
			descendantProcessesExitConfirmed: false,
			survivingDescendantPids: [],
			usedForcefulEscalation: false,
			releasedResources: ["pty"],
			failureReason: null,
			nextRetryAt: null,
		};
		for (const [fields, expected] of [
			[{}, true],
			[{ descendantProcessesExitConfirmed: true }, true],
			[{ reclamationTrigger: "park_abandoned" }, false],
			[{ survivingDescendantPids: [456] }, false],
			[{ rootProcessExitConfirmed: false }, false],
		] as const) {
			const summary = runtimeTaskSessionSummarySchema.parse({
				taskId: "card",
				agentId: "claude",
				workspacePath: temp.path,
				startedAt: NOW - HOUR,
				updatedAt: NOW,
				lastOutputAt: NOW - MINUTE,
				pid: null,
				exitCode: 143,
				reviewReason: null,
				turnOwner: "user",
				liveness: "exited",
				userTurnKind: "review",
				runtimeSessionIncarnationId,
				agentSessionRuntimeReclamationOutcome: { ...outcome, ...fields },
			});
			const observe = createKanbanMonitoringObserver({
				listLiveSessionSummaries: () => [summary],
				getWorkspacePathById: () => temp.path,
				now: () => NOW,
			});
			expect((await observe(NOW + MINUTE)).tasks[0]?.session?.reclaimedAfterIdle).toBe(expected);
		}
	} finally {
		temp.cleanup();
	}
});

const createdAt = NOW - 4 * HOUR;
const history = {
	availability: "available" as const,
	taskIncarnationCreatedAtEpochMs: createdAt,
	messages: [{ role: "assistant" as const, id: "reply", content: "还会继续跟进", createdAt: NOW - MINUTE }],
	notice: null,
	nextCursor: null,
};
it("本机只备等待卡、保留最后回复时间和进展结果，非主线名的认领同样可查", async () => {
	const readHistory = vi.fn().mockResolvedValue(history);
	const readGit = vi.fn().mockResolvedValue({ taskWorkspaceGitStatuses: {} });
	io.head.mockResolvedValue({ ok: true, stdout: "develop" });
	io.claims.mockResolvedValue([
		{ status: "claimed", redCommitSha: "a".repeat(40), leaseExpiresAtEpochMs: NOW + HOUR },
	]);
	const o = buildObservation({
		tasks: [
			buildTask({
				session: buildSession({ progressEntries: [{ text: "已交付", outcome: "completed", recordedAt: NOW }] }),
			}),
			buildTask({ taskId: "busy", session: buildSession({ turnOwner: "agent" }) }),
			buildTask({ taskId: "stopped", session: buildSession({ explicitlyStopped: true }) }),
			buildTask({ taskId: "inactive", session: null }),
		],
	});
	const read = () => readLocalPatrolCards(o, { readHistory, readGit }, new AbortController().signal);
	expect(await read()).toMatchObject([
		{
			taskId: "card1",
			progress: "已交付 [completed]",
			assistantAt: NOW - MINUTE,
			assistant: "还会继续跟进",
			claims: [{ status: "claimed" }],
		},
	]);
	expect(readHistory).toHaveBeenCalledTimes(1);
	expect(io.claims).toHaveBeenCalledWith("/srv/projects/demo", "develop");
	for (const bad of [
		{ ...history, taskIncarnationCreatedAtEpochMs: NOW },
		{ ...history, messages: [...history.messages, { role: "user", content: "另一个回合", createdAt: NOW }] },
	]) {
		readHistory.mockResolvedValueOnce(bad);
		expect((await read())[0]?.assistant).toBeUndefined();
	}
});

it("进展或末次回复任一处含敏感信息，裁切前就剥离整张卡的文字", async () => {
	io.head.mockResolvedValue({ ok: false, stdout: "" });
	io.claims.mockResolvedValue([]);
	const blocked = `本周额度 98%${"甲".repeat(800)}`;
	for (const [content, text] of [
		[blocked, "普通进展"],
		["普通回复", blocked],
	] as const) {
		const o = buildObservation({
			tasks: [
				buildTask({
					session: buildSession({ progressEntries: [{ text, outcome: "completed", recordedAt: NOW }] }),
				}),
			],
		});
		const [card] = await readLocalPatrolCards(
			o,
			{
				readGit: async () => ({ taskWorkspaceGitStatuses: {} }),
				readHistory: async () => ({
					...history,
					messages: [{ role: "assistant", createdAt: NOW, content, id: "reply" }],
				}),
			},
			new AbortController().signal,
		);
		expect(card?.redacted).toBe(true);
		expect(card?.assistant).toBeUndefined();
		expect(card?.progress).toBeUndefined();
		if (card) expect(patrolMaterial(card)).not.toHaveProperty("taskId");
	}
});

describe("对端巡查", () => {
	const id = "aaaaaabbbbbb";
	const entry = (taskId: string) => ({
		taskId,
		createdAt,
		columnId: "in_progress",
		turnOwner: "user",
		liveness: "live",
		taskConversationSessionActivityObservations: [
			{ sessionId: "former", role: "former_main" },
			{ sessionId: `${taskId}-main`, role: "main" },
		],
	});
	const request = () => readPeerPatrolCards(new AbortController().signal);
	beforeEach(() => {
		io.peers.mockResolvedValue([{ persistentKanbanInstanceId: id }]);
		io.handshake.mockResolvedValue({ owningPersistentKanbanInstanceId: id });
		io.projects.mockResolvedValue({
			activityHorizonMs: null,
			projects: [
				{
					workspaceId: WORKSPACE,
					crossProjectTaskSwitcherEntries: [
						entry("waiting"),
						entry("stopped"),
						{ ...entry("running"), turnOwner: "agent" },
						{ ...entry("retrying"), automaticAgentFailureContinuation: { phase: "waiting_backoff" } },
						{ ...entry("fresh"), liveness: "none" },
					],
				},
			],
		});
		io.git.mockResolvedValue({ taskWorkspaceGitStatuses: { waiting: { commitsAheadOfBaseRef: 3 } } });
		io.progress.mockImplementation(async ({ taskId }) => ({
			workspaceId: WORKSPACE,
			taskId,
			taskColumn: "in_progress",
			taskIncarnationCreatedAtEpochMs: createdAt,
			freshness: { status: "live" },
			liveStatus: { turnOwner: "user", liveness: "live" },
			turnProgress: { currentTurnEntries: [], earlierEntries: [{ progressText: "核查中", outcome: "in_progress" }] },
			backgroundExecutions: [],
			taskTitle: "不应带出的题目",
		}));
		io.session.mockImplementation(async ({ taskId, taskConversationSessionId }) => ({
			summary: { taskId: taskConversationSessionId },
			taskConversationSessionExplicitlyStopped: taskId === "stopped",
			history,
		}));
	});
	it("配对探测只读本机目录，全时段多卡合并查 Git，进展回退到早先回合，精确过滤 Stop", async () => {
		expect(await hasPatrolPeers()).toBe(true);
		expect(io.handshake).not.toHaveBeenCalled();
		const result = await request();
		expect(result.gaps).toEqual([]);
		expect(result.active).toEqual(
			["running", "retrying"].map((taskId) =>
				JSON.stringify([`${id}~${WORKSPACE}`, taskId, createdAt, `${taskId}-main`]),
			),
		);
		expect(io.clientOptions).toHaveBeenCalledWith({ workspaceId: WORKSPACE, requestTimeoutMs: 8000 });
		expect(result.cards).toMatchObject([
			{
				workspaceId: `${id}~${WORKSPACE}`,
				sessionId: "waiting-main",
				gitAhead: 3,
				progress: "核查中 [in_progress]",
				assistantAt: NOW - MINUTE,
				stopped: false,
			},
		]);
		expect(JSON.stringify(result)).not.toContain("不应带出的题目");
		expect(io.projects).toHaveBeenCalledWith({ activityHorizon: "all_time" }, expect.anything());
		expect(io.git).toHaveBeenCalledTimes(1);
		expect(io.git).toHaveBeenCalledWith({ taskIds: ["waiting", "stopped"] }, expect.anything());
		for (const call of [io.handshake, io.projects, io.git, io.progress, io.session]) {
			expect(call.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
		}
	});
	it("对端的 Claude 触限后在等自己恢复：只保留归属，不占巡查名额", async () => {
		io.session.mockImplementation(async ({ taskId, taskConversationSessionId }) => ({
			summary: {
				taskId: taskConversationSessionId,
				runtimeSessionIncarnationId: "peer-generation",
				agentTurnFailureReportedByHarness: {
					failureType: "rate_limit",
					observedAtMs: Date.now() - MINUTE,
					runtimeSessionIncarnationId: "peer-generation",
					turnSequence: 1,
				},
			},
			taskConversationSessionExplicitlyStopped: taskId === "stopped",
			history,
		}));
		const result = await request();
		expect(result.cards).toEqual([]);
		expect(result.active).toContain(JSON.stringify([`${id}~${WORKSPACE}`, "waiting", createdAt, "waiting-main"]));
	});
	it("断网、归属错配和配对目录不可读各自降级，恢复后重读", async () => {
		io.peers.mockRejectedValueOnce(new Error("missing"));
		expect((await request()).gaps).toEqual(["unknown"]);
		io.handshake.mockRejectedValueOnce(new Error("offline"));
		expect(await request()).toEqual({ gaps: [id], cards: [] });
		io.progress.mockResolvedValueOnce({ workspaceId: "wrong" });
		expect(await request()).toMatchObject({ gaps: [id], cards: [] });
		expect((await request()).cards).toHaveLength(1);
	});
	it("对端总预算用尽不拖垮本机，并取消进行中的读请求", async () => {
		const budget = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(budget.signal);
		io.projects.mockImplementationOnce(
			(_input, { signal }) =>
				new Promise((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
					budget.abort();
				}),
		);
		expect(await request()).toEqual({ gaps: [id], cards: [] });
		expect(io.projects.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
	});
});
