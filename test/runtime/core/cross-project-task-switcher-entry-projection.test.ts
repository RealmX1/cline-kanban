import { describe, expect, it } from "vitest";
import { resolveLastEffectiveAgentConversationActivityObservation } from "../../../src/core/agent-conversation-activity-observation";
import {
	type RuntimeBoardCard,
	type RuntimeBoardColumnId,
	type RuntimeBoardData,
	type RuntimeTaskSessionSummary,
	runtimeCrossProjectTaskSwitcherEntrySchema,
	type TaskEditorCreationSubmissionStatus,
} from "../../../src/core/api-contract";
import { resolveCreationStartupSettings } from "../../../src/core/creation-startup-settings";
import { estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn } from "../../../src/core/cross-project-recently-active-task-switcher-section-assignment";
import {
	collectCrossProjectTaskSwitcherEntriesFromBoard,
	collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries,
	type OwnedBackgroundWorkWaitingProjectionExecution,
} from "../../../src/core/cross-project-task-switcher-entry-projection";
import {
	collectInProgressTaskDetailsFromBoardUsingTaskSessionFacts,
	type TaskSessionFactsForCrossProjectTaskViews,
} from "../../../src/core/in-progress-task-detail-projection";

// 跨项目切换面板条目的取景（哪些卡进 projects_updated 广播）。不变量：
//   - 置顶的卡不论哪一列都进（含 Done）；
//   - 其余所有阶段，且 agent 正持有回合、或最近触达时刻在时间窗内；
//   - 条目是 in_progress 明细（inProgressTaskDetails）的超集，由同一个 per-card 构造函数产出。

const NOW_MS = 10_000_000_000;
const DAY_MS = 24 * 60 * 60_000;
const HORIZON_MS = 7 * DAY_MS;

function makeCard(id: string, overrides: Partial<RuntimeBoardCard> = {}): RuntimeBoardCard {
	return {
		id,
		title: id,
		prompt: "p",
		startInPlanMode: false,
		baseRef: "main",
		createdAt: 0,
		updatedAt: 0,
		taskDescriptionLastUpdatedAt: 0,
		...overrides,
	};
}

function makeBoard(cardsByColumn: Partial<Record<RuntimeBoardColumnId, RuntimeBoardCard[]>>): RuntimeBoardData {
	const columnIds: RuntimeBoardColumnId[] = ["backlog", "in_progress", "review", "validation", "trash"];
	return { columns: columnIds.map((id) => ({ id, title: id, cards: cardsByColumn[id] ?? [] })) };
}

function makeFacts(
	overrides: Partial<TaskSessionFactsForCrossProjectTaskViews> = {},
): TaskSessionFactsForCrossProjectTaskViews {
	return {
		agentId: "claude",
		lastOutputAt: null,
		lastSubstantiveOutputAt: null,
		agentResponseGenerationStopped: null,
		lastConversationProgressObservation: null,
		agentResponseGenerationTurnStarted: null,
		lastMainAgentConversationModelRequestDispatchObservation: null,
		agentProcessStartedAt: null,
		turnOwner: null,
		liveness: "none",
		userTurnKind: null,
		isParkedAwaitingDispatchedBackgroundWork: false,
		...overrides,
	};
}

function collect(
	board: RuntimeBoardData,
	sessionFactsByTaskId = new Map<string, TaskSessionFactsForCrossProjectTaskViews>(),
	lastOpenedByUserAtByTaskId = new Map<string, number>(),
) {
	return collectCrossProjectTaskSwitcherEntriesFromBoard({
		board,
		sessionFactsByTaskId,
		lastOpenedByUserAtByTaskId,
		nowMs: NOW_MS,
		activityHorizonMs: HORIZON_MS,
	});
}

describe("collectCrossProjectTaskSwitcherEntriesFromBoard", () => {
	it("跨项目精简行只投影原生会话状态和当前决定标识", () => {
		const board = makeBoard({ in_progress: [makeCard("owner", { createdAt: NOW_MS - 1 })] });
		const project = (overrides: Partial<TaskSessionFactsForCrossProjectTaskViews>) =>
			collectCrossProjectTaskSwitcherEntriesFromBoard({
				board,
				sessionFactsByTaskId: new Map([["owner", makeFacts(overrides)]]),
				lastOpenedByUserAtByTaskId: new Map(),
				nowMs: NOW_MS,
				activityHorizonMs: null,
			})[0];
		expect(project({ nativeChatInactive: "reclaimed", liveness: "exited" })).toMatchObject({
			nativeChatInactive: "reclaimed",
		});
		expect(project({ nativePlanDecisionId: "latest", userTurnKind: "plan_review" })).toMatchObject({
			nativePlanDecisionId: "latest",
		});
	});
	it("跨项目保留主会话用量，移交后不借用原主会话的数据", () => {
		const usage = {
			usedTokens: 250123,
			windowTokens: null,
			observedAtMs: NOW_MS,
			source: "last_input" as const,
			recovery: "unknown" as const,
		};
		const project = (mainTaskConversationSessionId?: string) =>
			collectCrossProjectTaskSwitcherEntriesFromBoard({
				board: makeBoard({
					in_progress: [makeCard("owner", { createdAt: NOW_MS - 1, mainTaskConversationSessionId })],
				}),
				sessionFactsByTaskId: new Map([["owner", makeFacts({ contextUsage: usage })]]),
				lastOpenedByUserAtByTaskId: new Map(),
				nowMs: NOW_MS,
				activityHorizonMs: null,
			});
		expect(runtimeCrossProjectTaskSwitcherEntrySchema.parse(project()[0]).contextUsage).toEqual(usage);
		expect(project("new-main")[0].contextUsage).toBeUndefined();
	});
	it("后台等待归属须同时匹配当前卡、主会话与原生会话", () => {
		const card = makeCard("owner", { createdAt: NOW_MS - 1 });
		const facts = makeFacts({
			turnOwner: "agent",
			liveness: "live",
			isParkedAwaitingDispatchedBackgroundWork: true,
			stoppedMainTurnOwnedCommandExecutionIds: ["owned"],
			nativeSessionId: "current-native",
			ownedBackgroundWaitRuntimeSessionIncarnationId: "current-incarnation",
		});
		const execution = {
			taskId: card.id,
			taskIncarnationCreatedAtEpochMs: card.createdAt,
			originatingConversationSessionId: card.id,
			originatingNativeSessionId: "current-native",
			originatingRuntimeSessionIncarnationId: "current-incarnation",
			requiresOriginatingSessionBinding: true,
			parkOwned: true,
			revokedAtEpochMs: null,
			launchState: "running",
			businessDisposition: "machine_evidence_pending",
		} as const;
		const project = (record: OwnedBackgroundWorkWaitingProjectionExecution) =>
			collectCrossProjectTaskSwitcherEntriesFromBoard({
				board: makeBoard({ in_progress: [card] }),
				sessionFactsByTaskId: new Map([[card.id, facts]]),
				lastOpenedByUserAtByTaskId: new Map(),
				executionsById: new Map([["owned", record]]),
				nowMs: NOW_MS,
				activityHorizonMs: HORIZON_MS,
			})[0];
		expect(
			project({ ...execution, businessDisposition: "agent_review_ready" })?.ownedBackgroundWorkWaitingStatus,
		).toBe("waiting_for_result_continuation");
		expect(
			project({ ...execution, businessDisposition: "cancelled" })?.ownedBackgroundWorkWaitingStatus,
		).toBeUndefined();
		expect(project({ ...execution, businessDisposition: null })?.ownedBackgroundWorkWaitingStatus).toBe(
			"background_execution_running",
		);
		expect(
			project({ ...execution, launchState: "exited", businessDisposition: null })?.ownedBackgroundWorkWaitingStatus,
		).toBe("waiting_for_machine_evidence");
		expect(
			project({ ...execution, businessDisposition: "agent_judgment_required" })?.ownedBackgroundWorkWaitingStatus,
		).toBe("waiting_for_result_continuation");
		expect(project(execution)?.ownedBackgroundWorkWaitingStatus).toBe("waiting_for_machine_evidence");
		expect(
			project({ ...execution, originatingNativeSessionId: "previous-native" })?.ownedBackgroundWorkWaitingStatus,
		).toBeUndefined();
		expect(
			project({ ...execution, originatingRuntimeSessionIncarnationId: "old-incarnation" })
				?.ownedBackgroundWorkWaitingStatus,
		).toBeUndefined();
	});

	it("启动记录核对创建时间且不覆盖真实会话，等待中的老任务仍进入广播范围", () => {
		const progress: TaskEditorCreationSubmissionStatus = {
			resolvedSettings: resolveCreationStartupSettings({
				agentId: "codex",
				startInPlanMode: false,
				defaultModelId: "frozen-creation-model",
			}),
			submissionId: "00000000-0000-4000-8000-000000000001",
			workspaceId: "project",
			taskId: "start",
			taskIncarnationCreatedAtEpochMs: 0,
			cardPersisted: true,
			relationsCompleted: true,
			startRequested: true,
			startCompleted: false,
			phase: "waiting_for_evidence",
			lastError: null,
			recoveryCondition: null,
			attemptsInCurrentRecoveryRound: 1,
			acceptedAtEpochMs: NOW_MS,
			updatedAtEpochMs: NOW_MS,
		};
		const project = (card: RuntimeBoardCard, facts?: TaskSessionFactsForCrossProjectTaskViews) =>
			collectCrossProjectTaskSwitcherEntriesFromBoard({
				board: makeBoard({ in_progress: [card] }),
				sessionFactsByTaskId: facts ? new Map([[card.id, facts]]) : new Map(),
				lastOpenedByUserAtByTaskId: new Map(),
				nowMs: NOW_MS,
				activityHorizonMs: HORIZON_MS,
				taskEditorCreationAgentStartupProgressByTaskId: new Map([["start", progress]]),
			});
		expect(project(makeCard("start"))[0]?.taskEditorCreationAgentStartupProgress).toEqual(progress);
		expect(
			runtimeCrossProjectTaskSwitcherEntrySchema
				.pick({ taskEditorCreationAgentStartupProgress: true })
				.parse(project(makeCard("start"))[0]).taskEditorCreationAgentStartupProgress?.resolvedSettings,
		).toEqual(progress.resolvedSettings);
		expect(project(makeCard("start", { createdAt: 1 }))).toEqual([]);
		expect(
			project(
				makeCard("start", {
					taskDescriptionLastUpdatedAt: NOW_MS,
					mostRecentlyLaunchedAgentSessionAgentId: "codex",
				}),
			)[0]?.taskEditorCreationAgentStartupProgress,
		).toBeUndefined();
		expect(
			project(
				makeCard("start"),
				makeFacts({ turnOwner: "agent", liveness: "live", agentProcessStartedAt: NOW_MS }),
			)[0]?.taskEditorCreationAgentStartupProgress,
		).toBeUndefined();
	});

	it("跨项目条目保留显式null，使旧推进和请求值无法重启业务时钟", () => {
		const [entry] = collect(
			makeBoard({ review: [makeCard("card", { taskDescriptionLastUpdatedAt: NOW_MS })] }),
			new Map([
				[
					"card",
					makeFacts({
						turnOwner: "user",
						liveness: "live",
						userTurnKind: "review",
						lastEffectiveAgentConversationActivityObservation: null,
						lastAgentConversationPromptCacheReferenceObservation: null,
						lastAgentConversationUserHandoffObservation: null,
						agentConversationPromptSubmissionAcceptance: null,
						lastConversationProgressObservation: {
							observedAtMs: NOW_MS,
							evidenceKind: "persisted_agent_transcript",
						},
						lastMainAgentConversationModelRequestDispatchObservation: {
							observedAtMs: NOW_MS,
							evidenceKind: "post_tool_use_hook_event",
						},
					}),
				],
			]),
		);
		expect(entry).toBeDefined();
		if (!entry) throw new Error("缺少跨项目测试条目");
		for (const field of [
			"lastEffectiveAgentConversationActivityObservation",
			"lastAgentConversationPromptCacheReferenceObservation",
			"lastAgentConversationUserHandoffObservation",
			"agentConversationPromptSubmissionAcceptance",
		])
			expect(entry).toHaveProperty(field, null);
		expect(resolveLastEffectiveAgentConversationActivityObservation(entry)).toBeNull();
		expect(estimateMainAgentConversationPromptCacheWarmthForTaskOutsideAgentTurn(entry, NOW_MS)).toBeNull();
	});

	it.each([undefined, "another-card"])("跨项目与主卡一致拒绝缺归属或错误归属的新主（%s）", (workspaceTaskId) => {
		const [entry] = collect(
			makeBoard({
				review: [
					makeCard("card", { mainTaskConversationSessionId: "new-main", taskDescriptionLastUpdatedAt: NOW_MS }),
				],
			}),
			new Map([
				[
					"new-main",
					makeFacts({
						turnOwner: "agent",
						liveness: "live",
						lastEffectiveAgentConversationActivityObservation: {
							observedAtMs: NOW_MS,
							evidenceKind: "persisted_agent_transcript",
							activityKind: "agent_output",
						},
						taskConversationSessionMetadata: workspaceTaskId
							? {
									workspaceTaskId,
									taskConversationSessionRole: "main",
									taskConversationSessionContextSource: "main",
									parentTaskConversationSessionId: null,
									mainSessionOriginTurnNumber: null,
									mainSessionOriginUserMessagePreview: null,
									latestUserMessagePreview: null,
								}
							: undefined,
					}),
				],
			]),
		);
		expect(entry).toMatchObject({ turnOwner: null, liveness: "none" });
		expect(entry?.taskConversationSessionActivityObservations).toEqual([
			{
				sessionId: "new-main",
				role: "main",
				agentId: null,
				lastEffectiveAgentConversationActivityObservation: null,
				lastAgentConversationUserHandoffObservation: null,
			},
		]);
	});

	it("主交接后主投影只读新主，peer/By the way/前主保留独立活动与归属", () => {
		const activity = (observedAtMs: number) =>
			({ observedAtMs, evidenceKind: "persisted_agent_transcript", activityKind: "agent_output" }) as const;
		const metadata = (role: "by_the_way" | "task_collaborator" | "main") => ({
			workspaceTaskId: "card",
			taskConversationSessionRole: role,
			taskConversationSessionContextSource: "started_from_scratch" as const,
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
		});
		const entries = collect(
			makeBoard({
				review: [makeCard("card", { mainTaskConversationSessionId: "main", taskDescriptionLastUpdatedAt: NOW_MS })],
			}),
			new Map([
				["card", makeFacts({ lastEffectiveAgentConversationActivityObservation: activity(NOW_MS) })],
				[
					"main",
					makeFacts({
						taskConversationSessionMetadata: metadata("main"),
						lastEffectiveAgentConversationActivityObservation: activity(NOW_MS - 1000),
					}),
				],
				[
					"peer",
					makeFacts({
						taskConversationSessionMetadata: metadata("task_collaborator"),
						lastEffectiveAgentConversationActivityObservation: activity(NOW_MS + 1000),
					}),
				],
				[
					"side",
					makeFacts({
						taskConversationSessionMetadata: metadata("by_the_way"),
						lastEffectiveAgentConversationActivityObservation: null,
					}),
				],
				["unrelated", makeFacts({ lastEffectiveAgentConversationActivityObservation: activity(NOW_MS + 2000) })],
			]),
		);
		expect(entries[0]?.lastEffectiveAgentConversationActivityObservation?.observedAtMs).toBe(NOW_MS - 1000);
		expect(
			entries[0]?.taskConversationSessionActivityObservations?.map(({ sessionId, role }) => [sessionId, role]),
		).toEqual([
			["main", "main"],
			["card", "former_main"],
			["peer", "task_collaborator"],
			["side", "by_the_way"],
		]);
	});

	it("主会话超过 7 天窗、但 peer 或 By the way 在窗内有推进时仍进入广播取景，同时主字段保持主会话独立值", () => {
		const activity = (observedAtMs: number) =>
			({ observedAtMs, evidenceKind: "persisted_agent_transcript", activityKind: "agent_output" }) as const;
		const metadata = (workspaceTaskId: string, role: "by_the_way" | "task_collaborator") => ({
			workspaceTaskId,
			taskConversationSessionRole: role,
			taskConversationSessionContextSource: "started_from_scratch" as const,
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: null,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: null,
		});
		const oldTime = NOW_MS - 20 * DAY_MS;
		const recentTime = NOW_MS - 60_000;
		const entries = collect(
			makeBoard({
				review: [
					makeCard("peer-active", { taskDescriptionLastUpdatedAt: oldTime }),
					makeCard("btw-active", { taskDescriptionLastUpdatedAt: oldTime }),
					makeCard("truly-stale", { taskDescriptionLastUpdatedAt: oldTime }),
				],
			}),
			new Map([
				["peer-active", makeFacts({ lastEffectiveAgentConversationActivityObservation: activity(oldTime) })],
				[
					"peer-1",
					makeFacts({
						taskConversationSessionMetadata: metadata("peer-active", "task_collaborator"),
						lastEffectiveAgentConversationActivityObservation: activity(recentTime),
					}),
				],
				["btw-active", makeFacts({ lastEffectiveAgentConversationActivityObservation: activity(oldTime) })],
				[
					"btw-1",
					makeFacts({
						taskConversationSessionMetadata: metadata("btw-active", "by_the_way"),
						lastEffectiveAgentConversationActivityObservation: activity(recentTime),
					}),
				],
				["truly-stale", makeFacts({ lastEffectiveAgentConversationActivityObservation: activity(oldTime) })],
			]),
		);
		expect(entries.map((entry) => entry.taskId)).toEqual(["peer-active", "btw-active"]);
		expect(entries[0]?.lastEffectiveAgentConversationActivityObservation?.observedAtMs).toBe(oldTime);
		expect(entries[1]?.lastEffectiveAgentConversationActivityObservation?.observedAtMs).toBe(oldTime);
	});

	it("Backlog 与其他阶段一样排除时间窗外的旧卡", () => {
		const entries = collect(
			makeBoard({
				backlog: [makeCard("old-backlog", { taskDescriptionLastUpdatedAt: NOW_MS - 60 * DAY_MS })],
				review: [makeCard("old-review")],
			}),
		);
		expect(entries.map((entry) => entry.taskId)).toEqual([]);
	});
	it("时间窗外、无会话、未置顶的卡不进广播", () => {
		expect(collect(makeBoard({ review: [makeCard("old")] }))).toEqual([]);
	});

	it("Backlog 首启前图标跟随原卡选择，已有会话仍保留历史 Agent", () => {
		const recent = { taskDescriptionLastUpdatedAt: NOW_MS };
		const entries = collect(
			makeBoard({
				backlog: [
					makeCard("follow", recent),
					makeCard("fixed", { ...recent, agentId: "codex" }),
					makeCard("launched", { ...recent, agentId: "codex" }),
				],
				review: [makeCard("old", recent)],
			}),
			new Map([
				["launched", makeFacts({ hasPriorConversation: true })],
				["fixed", makeFacts()],
				["follow", makeFacts()],
			]),
		);
		const byId = new Map(entries.map((entry) => [entry.taskId, entry]));
		expect(byId.get("follow")).toMatchObject({ agentId: null, backlogTaskHasLaunchHistory: false });
		expect(byId.get("fixed")).toMatchObject({ agentId: "codex", backlogTaskHasLaunchHistory: false });
		expect(byId.get("launched")).toMatchObject({ agentId: "claude", backlogTaskHasLaunchHistory: true });
		expect(byId.get("old")?.backlogTaskHasLaunchHistory).toBeUndefined();
	});

	it("Description 刚编辑过 / 我刚打开过 / 对话刚推进过的卡进广播，并带上列与时间戳", () => {
		const board = makeBoard({
			backlog: [makeCard("edited", { taskDescriptionLastUpdatedAt: NOW_MS - DAY_MS })],
			review: [makeCard("opened"), makeCard("progressed")],
		});
		const entries = collect(
			board,
			new Map([
				[
					"progressed",
					makeFacts({
						lastConversationProgressObservation: {
							observedAtMs: NOW_MS,
							evidenceKind: "agent_lifecycle_hook_event",
						},
					}),
				],
			]),
			new Map([["opened", NOW_MS - DAY_MS]]),
		);
		expect(entries.map((entry) => [entry.taskId, entry.columnId])).toEqual([
			["edited", "backlog"],
			["opened", "review"],
			["progressed", "review"],
		]);
		expect(entries.find((entry) => entry.taskId === "opened")?.lastOpenedByUserAt).toBe(NOW_MS - DAY_MS);
	});

	it("agent 正持有回合的卡不论多久没碰都进（Running 候选），并带上本轮回合开始事件供 Running 排序", () => {
		const entries = collect(
			makeBoard({ review: [makeCard("running")] }),
			new Map([
				[
					"running",
					makeFacts({
						turnOwner: "agent",
						liveness: "live",
						lastOutputAt: NOW_MS,
						agentResponseGenerationTurnStarted: { startedAt: NOW_MS - 1_000, turnSequence: 3 },
					}),
				],
			]),
		);
		expect(entries.map((entry) => entry.taskId)).toEqual(["running"]);
		expect(entries[0]?.agentResponseGenerationTurnStarted).toEqual({ startedAt: NOW_MS - 1_000, turnSequence: 3 });
	});

	it("带上卡片的 baseRef 与 worktreeMode（行上 git 元数据的 tooltip 与图标用）", () => {
		const entries = collect(
			makeBoard({
				review: [
					makeCard("branch-task", { taskDescriptionLastUpdatedAt: NOW_MS, baseRef: "develop" }),
					makeCard("inplace-task", { taskDescriptionLastUpdatedAt: NOW_MS, worktreeMode: "inplace" }),
				],
			}),
		);
		expect(entries.map((entry) => [entry.taskId, entry.baseRef, entry.worktreeMode])).toEqual([
			["branch-task", "develop", undefined],
			["inplace-task", "main", "inplace"],
		]);
	});

	it("Done 中的置顶卡和近期触达卡进入广播，旧卡排除", () => {
		const entries = collect(
			makeBoard({
				trash: [
					makeCard("pinned-done", { pinnedToTaskPinboardAt: 1, taskPinboardPinReason: "watch" }),
					makeCard("recent-done", { taskDescriptionLastUpdatedAt: NOW_MS }),
					makeCard("old-done"),
				],
			}),
		);
		expect(entries.map((entry) => [entry.taskId, entry.pinnedToTaskPinboardAt, entry.taskPinboardPinReason])).toEqual(
			[
				["pinned-done", 1, "watch"],
				["recent-done", null, null],
			],
		);
	});

	it("条目是 in_progress 明细的超集（同一个 per-card 构造函数）", () => {
		const board = makeBoard({ in_progress: [makeCard("a", { taskDescriptionLastUpdatedAt: NOW_MS })] });
		const sessionFactsByTaskId = new Map([
			["a", makeFacts({ turnOwner: "user", liveness: "exited", userTurnKind: "review", lastOutputAt: 5 })],
		]);
		const [entry] = collect(board, sessionFactsByTaskId);
		const [inProgressDetail] = collectInProgressTaskDetailsFromBoardUsingTaskSessionFacts(
			board,
			sessionFactsByTaskId,
		);
		expect(entry).toMatchObject(inProgressDetail ?? {});
		expect(entry?.userTurnKind).toBe("review");
		expect(entry).not.toHaveProperty("agentTurnFailureType");
	});

	it("上一轮因错误停下时带上错误类型，供卡片说明原因", () => {
		const [entry] = collect(
			makeBoard({ in_progress: [makeCard("a", { taskDescriptionLastUpdatedAt: NOW_MS })] }),
			new Map([
				[
					"a",
					makeFacts({
						turnOwner: "user",
						liveness: "live",
						userTurnKind: "error",
						agentTurnFailureType: "rate_limit",
					}),
				],
			]),
		);
		expect(entry?.agentTurnFailureType).toBe("rate_limit");
	});
});

it("全量取景包含五个 Stage 的过期搁置任务", () => {
	const board = makeBoard(
		Object.fromEntries(
			["backlog", "in_progress", "review", "validation", "trash"].map((stage) => [
				stage,
				[makeCard(stage, { taskShelvingState: { isShelved: true, lastChangedAt: 1 } })],
			]),
		),
	);
	const entries = collect(board);
	expect(entries).toHaveLength(5);
	expect(entries.every((entry) => entry.taskShelvingState?.isShelved)).toBe(true);
});

describe("浏览器侧把远端整板投影成条目", () => {
	// 回归（RVF）：整板与会话摘要里没有「正在启动」与「等待所属后台工作」，覆盖目录条目后任务曾被误归 Running。
	it("从同一代次的目录条目承接最后打开、正在启动与等待所属后台工作；同号新卡不继承，已恢复运行的不再算等待", () => {
		const progress: TaskEditorCreationSubmissionStatus = {
			resolvedSettings: resolveCreationStartupSettings({ agentId: "codex", startInPlanMode: false }),
			submissionId: "00000000-0000-4000-8000-000000000002",
			workspaceId: "remote~project",
			taskId: "starting",
			taskIncarnationCreatedAtEpochMs: 5,
			cardPersisted: true,
			relationsCompleted: true,
			startRequested: true,
			startCompleted: false,
			phase: "waiting_for_evidence",
			lastError: null,
			recoveryCondition: null,
			attemptsInCurrentRecoveryRound: 1,
			acceptedAtEpochMs: NOW_MS,
			updatedAtEpochMs: NOW_MS,
		};
		const directoryProjection = collect(
			makeBoard({
				backlog: [makeCard("starting", { createdAt: 5, taskDescriptionLastUpdatedAt: NOW_MS })],
				in_progress: [
					makeCard("waiting", { createdAt: 6, taskDescriptionLastUpdatedAt: NOW_MS }),
					makeCard("resumed", { createdAt: 8, taskDescriptionLastUpdatedAt: NOW_MS }),
				],
				review: [makeCard("replaced", { createdAt: 7, taskDescriptionLastUpdatedAt: NOW_MS })],
			}),
			new Map(),
			new Map([
				["waiting", NOW_MS - 1],
				["replaced", NOW_MS - 2],
			]),
		);
		const directoryEntryOf = (taskId: string) => {
			const entry = directoryProjection.find((candidate) => candidate.taskId === taskId);
			if (!entry) throw new Error(`目录投影缺 ${taskId}`);
			return entry;
		};
		const directoryEntries = [
			{ ...directoryEntryOf("starting"), taskEditorCreationAgentStartupProgress: progress },
			...["waiting", "resumed", "replaced"].map((taskId) => ({
				...directoryEntryOf(taskId),
				ownedBackgroundWorkWaitingStatus: "waiting_for_result_continuation" as const,
			})),
		];
		// 真实写入路径会删掉退役的停止边沿字段，park 只剩 awaitingDispatchedBackgroundWork。
		const agentSummary = (taskId: string, parked: boolean): RuntimeTaskSessionSummary => ({
			taskId,
			state: "running",
			agentId: "claude",
			workspacePath: null,
			pid: 1,
			startedAt: NOW_MS - 60_000,
			updatedAt: NOW_MS,
			lastOutputAt: null,
			reviewReason: null,
			exitCode: null,
			lastHookAt: null,
			latestHookActivity: null,
			turnOwner: "agent",
			liveness: "live",
			userTurnKind: null,
			...(parked ? { awaitingDispatchedBackgroundWork: { sinceMs: NOW_MS - 1_000 } } : {}),
		});
		const entries = collectCrossProjectTaskSwitcherEntriesFromBoardAndSessionSummaries({
			board: makeBoard({
				backlog: [makeCard("starting", { createdAt: 5 })],
				in_progress: [makeCard("waiting", { createdAt: 6 }), makeCard("resumed", { createdAt: 8 })],
				review: [makeCard("replaced", { createdAt: 99 })],
			}),
			// waiting 仍 park 着等后台结果；resumed 的整板摘要已恢复运行（不再 park），目录里的等待状态是旧的。
			sessionSummariesByTaskId: { waiting: agentSummary("waiting", true), resumed: agentSummary("resumed", false) },
			directoryEntriesOfSameProject: directoryEntries,
			nowMs: NOW_MS,
		});
		const byTaskId = new Map(entries.map((entry) => [entry.taskId, entry]));
		expect(byTaskId.get("starting")?.taskEditorCreationAgentStartupProgress).toEqual(progress);
		expect(byTaskId.get("waiting")?.ownedBackgroundWorkWaitingStatus).toBe("waiting_for_result_continuation");
		expect(byTaskId.get("waiting")?.lastOpenedByUserAt).toBe(NOW_MS - 1);
		expect(byTaskId.get("resumed")?.ownedBackgroundWorkWaitingStatus).toBeUndefined();
		expect(byTaskId.get("replaced")?.ownedBackgroundWorkWaitingStatus).toBeUndefined();
		expect(byTaskId.get("replaced")?.lastOpenedByUserAt).toBeNull();
	});
});

describe("已迁到另一台实例的墓碑卡", () => {
	const claimingPeerInstance = {
		persistentKanbanInstanceId: "m2instance01",
		displayName: "M2",
		grantId: "grant-1",
	};
	const releasingTransfer = (phase: "requested" | "frozen" | "released", lastChangedAtEpochMs: number) => ({
		role: "releasing_to_peer_instance" as const,
		claimId: "22222222-2222-4222-8222-222222222222",
		claimingPeerInstance,
		phase,
		busyStrategy: "wait_until_ready" as const,
		requestedAtEpochMs: lastChangedAtEpochMs,
		lastChangedAtEpochMs,
	});
	const releasePhaseOf = (entry: {
		taskPeerInstanceOwnershipTransfer?: RuntimeBoardCard["taskPeerInstanceOwnershipTransfer"];
	}) =>
		entry.taskPeerInstanceOwnershipTransfer?.role === "releasing_to_peer_instance"
			? entry.taskPeerInstanceOwnershipTransfer.phase
			: undefined;
	const board = () =>
		makeBoard({
			in_progress: [
				// 最后一次触达在时间窗外，但刚迁出：迁出时刻算触达，进近期窗口。
				makeCard("moved-out-recently", {
					taskPeerInstanceOwnershipTransfer: releasingTransfer("released", NOW_MS - DAY_MS),
				}),
				makeCard("moved-out-long-ago", {
					taskPeerInstanceOwnershipTransfer: releasingTransfer("released", NOW_MS - 30 * DAY_MS),
				}),
				// 迁出前置顶、搁置过的墓碑卡：已迁出卡不进 Pinned／Shelved，也只按时间窗取景，不能永远留在广播里。
				makeCard("moved-out-long-ago-pinned", {
					pinnedToTaskPinboardAt: 1,
					taskPeerInstanceOwnershipTransfer: releasingTransfer("released", NOW_MS - 30 * DAY_MS),
				}),
				makeCard("moved-out-long-ago-shelved", {
					taskShelvingState: { isShelved: true, lastChangedAt: 1 },
					taskPeerInstanceOwnershipTransfer: releasingTransfer("released", NOW_MS - 30 * DAY_MS),
				}),
				makeCard("releasing", {
					taskDescriptionLastUpdatedAt: NOW_MS,
					taskPeerInstanceOwnershipTransfer: releasingTransfer("frozen", NOW_MS),
				}),
			],
		});

	it("默认（CLI 的全项目分组查询）不产出已迁出条目，迁出进行中的卡照常产出并带上归属转移状态", () => {
		const entries = collect(board());
		expect(entries.map((entry) => [entry.taskId, releasePhaseOf(entry)])).toEqual([["releasing", "frozen"]]);
	});

	it("界面的广播带上近期迁出的墓碑卡（按迁出时刻取景），并带上归属转移状态", () => {
		const entries = collectCrossProjectTaskSwitcherEntriesFromBoard({
			board: board(),
			sessionFactsByTaskId: new Map(),
			lastOpenedByUserAtByTaskId: new Map(),
			nowMs: NOW_MS,
			activityHorizonMs: HORIZON_MS,
			includesCardsMovedOutToPeerInstance: true,
		});
		expect(entries.map((entry) => [entry.taskId, releasePhaseOf(entry)])).toEqual([
			["moved-out-recently", "released"],
			["releasing", "frozen"],
		]);
		for (const entry of entries) expect(runtimeCrossProjectTaskSwitcherEntrySchema.parse(entry)).toEqual(entry);
	});
});
