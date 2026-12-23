import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { buildAntigravityNativeTranscriptPath } from "../../src/agent-session-history/antigravity-native-transcript";
import type { RuntimeTaskSessionSummary } from "../../src/core/api-contract";
import { addTaskToColumn } from "../../src/core/task-board-mutations";
import { reconcileAgentRaisedPendingUserDecisionAnswerDelivery } from "../../src/server/agent-raised-pending-user-decision-answer-delivery-reconciliation";
import { reconcileAntigravityUserQuestionTranscriptForTask } from "../../src/server/antigravity-user-question-transcript-reconciliation";
import {
	markAgentRaisedPendingUserDecisionsReclaimed,
	readAgentRaisedPendingUserDecisions,
	recordAgentRaisedPendingUserDecision,
	recordAgentRaisedPendingUserDecisionAnswer,
	updateAgentRaisedPendingUserDecisionAnswerDeliveryState,
} from "../../src/state/agent-raised-pending-user-decision-store";
import { getWorkspaceDirectoryPath, mutateWorkspaceState } from "../../src/state/workspace-state";
import type { TaskChatInputDeliveryOutcomeObserver, TerminalSessionManager } from "../../src/terminal/session-manager";
import { type CreateRuntimeApiDependencies, createRuntimeApi } from "../../src/trpc/runtime-api";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import { withIsolatedWorkspaceHome } from "./isolated-workspace-home-fixture";

const NATIVE_SESSION_ID = "b43775e5-a1c6-4187-82d5-743570eac61f";
const OTHER_NATIVE_SESSION_ID = "22222222-3333-4444-8555-666666666666";

function makeAskQuestionLine(input: {
	stepIndex: number;
	createdAtIso: string;
	questions: Array<{ question: string; options: string[]; is_multi_select?: boolean }>;
}): string {
	return JSON.stringify({
		step_index: input.stepIndex,
		source: "MODEL",
		type: "PLANNER_RESPONSE",
		status: "DONE",
		created_at: input.createdAtIso,
		tool_calls: [{ name: "ask_question", args: { questions: input.questions } }],
	});
}

function makeGenericStepLine(input: {
	stepIndex: number;
	status: "DONE" | "CANCELED" | "ERROR";
	createdAtIso: string;
	content: string;
}): string {
	return JSON.stringify({
		step_index: input.stepIndex,
		source: "MODEL",
		type: "GENERIC",
		status: input.status,
		created_at: input.createdAtIso,
		content: input.content,
	});
}

function buildAntigravitySummary(input: {
	taskId: string;
	workspacePath: string;
	transcriptPath: string;
	startedAt: number;
	incarnationId: string;
	userTurnKind: "question" | "review" | null;
	turnOwner?: "user" | "agent";
	liveness?: "live" | "exited";
	nativeSessionId?: string;
}): RuntimeTaskSessionSummary {
	const turnOwner = input.turnOwner ?? (input.userTurnKind ? "user" : "agent");
	const liveness = input.liveness ?? "live";
	return {
		taskId: input.taskId,
		state: liveness === "exited" ? "idle" : turnOwner === "user" ? "awaiting_review" : "running",
		turnOwner,
		liveness,
		userTurnKind: input.userTurnKind,
		agentId: "antigravity",
		sessionTransport: "pty_terminal",
		workspacePath: input.workspacePath,
		pid: liveness === "live" ? 9999 : null,
		startedAt: input.startedAt,
		updatedAt: input.startedAt,
		lastOutputAt: input.startedAt,
		reviewReason: input.userTurnKind === "question" ? "attention" : input.userTurnKind === "review" ? "hook" : null,
		exitCode: null,
		lastHookAt: null,
		latestHookActivity: null,
		latestTurnCheckpoint: null,
		previousTurnCheckpoint: null,
		runtimeSessionIncarnationId: input.incarnationId,
		agentResponseGenerationTurnSequence: 1,
		agentNativeConversationSessionIdentity: {
			sourceAgentId: "antigravity",
			nativeSessionId: input.nativeSessionId ?? NATIVE_SESSION_ID,
			transcriptPath: input.transcriptPath,
			observedAt: input.startedAt,
		},
	};
}

async function createAntigravityCardAndRuntimeApi(input: {
	workspaceId: string;
	workspacePath: string;
	taskId: string;
	getSummary: () => RuntimeTaskSessionSummary | null;
	dismissSelector?: () => Promise<string>;
	submitInput?: (
		taskId: string,
		text: string,
		options?: {
			validateBeforeTerminalWrite?: () => Promise<void>;
			onDeliveryOutcome?: TaskChatInputDeliveryOutcomeObserver;
		},
	) => RuntimeTaskSessionSummary | null;
}) {
	await mutateWorkspaceState(input.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
		board: addTaskToColumn(
			state.board,
			"in_progress",
			{
				taskId: input.taskId,
				title: "Antigravity Q&A 任务",
				prompt: "测试 Antigravity 问答闭环",
				baseRef: "main",
				agentId: "antigravity",
				worktreeMode: "inplace",
			},
			() => input.taskId,
		).board,
		sessions: state.sessions,
		value: undefined,
	}));

	const manager = {
		getSummary: vi.fn((id: string) => (id === input.taskId ? input.getSummary() : null)),
		dismissAgentUserQuestionSelectorBeforeProgrammaticAnswerDelivery: vi.fn(
			async () => (await input.dismissSelector?.()) ?? "terminal_input_box_visible_after_escape_key",
		),
		resumeReclaimedTaskSessionForPendingUserDecisionAnswerDelivery: vi.fn(async () => true),
		submitTaskChatInputWhenReady: vi.fn(
			(
				taskId: string,
				text: string,
				options?: {
					validateBeforeTerminalWrite?: () => Promise<void>;
					onDeliveryOutcome?: TaskChatInputDeliveryOutcomeObserver;
				},
			) => {
				if (input.submitInput) {
					return input.submitInput(taskId, text, options);
				}
				void (async () => {
					try {
						await options?.validateBeforeTerminalWrite?.();
						options?.onDeliveryOutcome?.({ status: "delivered_and_submit_confirmed", reason: null });
					} catch (error) {
						options?.onDeliveryOutcome?.({
							status: "delivery_failed",
							reason: "cancelled_before_delivery",
							failureNote: String(error),
						});
					}
				})();
				return input.getSummary();
			},
		),
	} as unknown as TerminalSessionManager;

	const runtimeApi = createRuntimeApi({
		getScopedTerminalManager: async () => manager,
		getScopedAcpTaskSessionService: async () => ({ getSummary: () => null }) as never,
		loadScopedRuntimeConfig: async () =>
			({
				selectedAgentId: "antigravity",
				programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: false,
			}) as never,
	} as unknown as CreateRuntimeApiDependencies);

	return { runtimeApi, manager };
}

describe.sequential("Antigravity 问答全链路隔离集成闭环", () => {
	it("转录 ask_question 入账 → 终端作答了结 → 问答记录回填", async () => {
		await withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId, path: workspacePath } = await register("agy-qa-terminal-answer");
			const transcriptPath = buildAntigravityNativeTranscriptPath(homedir(), NATIVE_SESSION_ID);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			const startedAt = Date.parse("2026-12-16T10:00:00.500Z");
			// created_at 截断为整秒 10:00:00Z（早于 startedAt 500ms），整秒对齐后仍应归属当前活体！
			await writeFile(
				transcriptPath,
				`${makeAskQuestionLine({
					stepIndex: 4,
					createdAtIso: "2026-12-16T10:00:00Z",
					questions: [{ question: "确认执行方案？", options: ["方案 A", "方案 B"] }],
				})}\n`,
				"utf8",
			);

			const summary = buildAntigravitySummary({
				taskId: "task-1",
				workspacePath,
				transcriptPath,
				startedAt,
				incarnationId: "inc-live-1",
				userTurnKind: "question",
			});
			const { runtimeApi } = await createAntigravityCardAndRuntimeApi({
				workspaceId,
				workspacePath,
				taskId: "task-1",
				getSummary: () => summary,
			});

			const listed = await runtimeApi.listAgentRaisedPendingUserDecisions(
				{ workspaceId, workspacePath },
				{ taskId: "task-1" },
			);
			expect(listed.transcriptRecoveryNotice).toBeNull();
			expect(listed.decisions).toHaveLength(1);
			expect(listed.decisions[0]?.agentId).toBe("antigravity");
			expect(listed.decisions[0]?.originRuntimeSessionIncarnationId).toBe("inc-live-1");
			expect(listed.decisions[0]?.nativeToolCallOutcome).toBeUndefined();

			// 用户在终端里作答后，转录追加 GENERIC(DONE)。
			await appendFile(
				transcriptPath,
				`${makeGenericStepLine({
					stepIndex: 5,
					status: "DONE",
					createdAtIso: "2026-12-16T10:01:00Z",
					content:
						"Created At: 2026-12-16T10:00:00Z\nCompleted At: 2026-12-16T10:01:05Z\nDuration: 1m5s\nA1: 方案 A",
				})}\n`,
				"utf8",
			);

			const listedAfterAnswer = await runtimeApi.listAgentRaisedPendingUserDecisions(
				{ workspaceId, workspacePath },
				{ taskId: "task-1" },
			);
			expect(listedAfterAnswer.decisions).toHaveLength(0);

			const history = await runtimeApi.listAgentRaisedUserDecisionHistoryForTask(
				{ workspaceId, workspacePath },
				{ taskId: "task-1" },
			);
			expect(history.historyEntries).toHaveLength(1);
			expect(history.historyEntries[0]?.resolution).toBe("answered_in_agent_terminal");
			expect(history.historyEntries[0]?.questionAnswers[0]?.selectedOptionLabels).toEqual(["方案 A"]);
			const before = await readAgentRaisedPendingUserDecisions(workspaceId);
			const historical = await reconcileAntigravityUserQuestionTranscriptForTask({
				workspaceId,
				taskId: `__home_agent__:${workspaceId}:antigravity`,
				sessionId: NATIVE_SESSION_ID,
				transcriptPath,
				summary: null,
			});
			expect(historical.historyEntries).toHaveLength(1);
			expect(await readAgentRaisedPendingUserDecisions(workspaceId)).toEqual(before);
		});
	});

	it("活体停在 ask_question 时面板直接提交：先发 Esc → 双信号退出 → 粘贴送达 → 转录 CANCELED 不冲掉面板答案，且转录补证确认 delivered", async () => {
		await withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId, path: workspacePath } = await register("agy-qa-live-esc-delivery");
			const transcriptPath = buildAntigravityNativeTranscriptPath(homedir(), NATIVE_SESSION_ID);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			const startedAt = Date.parse("2026-12-16T11:00:00.200Z");
			await writeFile(
				transcriptPath,
				`${makeAskQuestionLine({
					stepIndex: 6,
					createdAtIso: "2026-12-16T11:00:00Z",
					questions: [{ question: "选择部署目标", options: ["测试环境", "预发环境"] }],
				})}\n`,
				"utf8",
			);

			let currentSummary = buildAntigravitySummary({
				taskId: "task-live",
				workspacePath,
				transcriptPath,
				startedAt,
				incarnationId: "inc-live-esc",
				userTurnKind: "question",
			});
			const submittedTexts: string[] = [];
			const { runtimeApi, manager } = await createAntigravityCardAndRuntimeApi({
				workspaceId,
				workspacePath,
				taskId: "task-live",
				getSummary: () => currentSummary,
				dismissSelector: async () => {
					// 模拟 Esc 关掉选择器后，agy 标题切回 idle 并落盘 GENERIC(CANCELED)。
					currentSummary = { ...currentSummary, userTurnKind: "review", reviewReason: "hook" };
					await appendFile(
						transcriptPath,
						`${makeGenericStepLine({
							stepIndex: 7,
							status: "CANCELED",
							createdAtIso: "2026-12-16T11:00:10Z",
							content: "Created At: 2026-12-16T11:00:00Z\nStep was canceled",
						})}\n`,
						"utf8",
					);
					return "terminal_input_box_visible_after_escape_key";
				},
				submitInput: (_taskId, text, options) => {
					submittedTexts.push(text);
					void (async () => {
						await options?.validateBeforeTerminalWrite?.();
						// 模拟确认预算耗尽（delivery_unconfirmed），后续由原生转录 USER_INPUT 补证确认 delivered。
						options?.onDeliveryOutcome?.({
							status: "delivery_failed",
							reason: "submit_confirmation_budget_exhausted",
						});
					})();
					return currentSummary;
				},
			});

			const listed = await runtimeApi.listAgentRaisedPendingUserDecisions(
				{ workspaceId, workspacePath },
				{ taskId: "task-live" },
			);
			const decisionId = listed.decisions[0]?.decisionId;
			if (!decisionId) throw new Error("expected pending decision");

			const answered = await runtimeApi.answerAgentRaisedPendingUserDecision(
				{ workspaceId, workspacePath },
				{
					decisionId,
					selectedOptionIds: ["option-1"],
					freeformText: null,
					orderedQuestionAnswers: [
						{ decisionQuestionId: "question-0", selectedOptionIds: ["question-0-option-1"], freeformText: null },
					],
				},
			);
			expect(answered.ok).toBe(true);
			expect(answered.delivered).toBe(false);
			expect(manager.dismissAgentUserQuestionSelectorBeforeProgrammaticAnswerDelivery).toHaveBeenCalledTimes(1);
			expect(submittedTexts).toHaveLength(1);

			// 即使再次对账遇到刚才 Esc 写出的 GENERIC(CANCELED)，也不能覆盖已经记录的面板答案！
			await reconcileAntigravityUserQuestionTranscriptForTask({
				workspaceId,
				taskId: "task-live",
				sessionId: NATIVE_SESSION_ID,
				transcriptPath,
				summary: currentSummary,
				bypassFileChangeCache: true,
			});
			const [persisted] = await readAgentRaisedPendingUserDecisions(workspaceId);
			expect(persisted?.status).toBe("answered");
			expect(persisted?.answer?.answerSource).toBe("kanban_panel");
			expect(persisted?.answerDeliveryState).toBe("delivery_unconfirmed");

			// 模拟 agy 真正接受粘贴的答案消息，写入 USER_INPUT。
			const acceptedTimeIso = new Date(
				Math.ceil((persisted?.answerDeliveryAttempts?.[0]?.startedAt ?? Date.now()) / 1000) * 1000,
			).toISOString();
			await appendFile(
				transcriptPath,
				`${JSON.stringify({
					step_index: 8,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					status: "DONE",
					created_at: acceptedTimeIso,
					content: `<USER_REQUEST>\n${submittedTexts[0]}\n</USER_REQUEST>`,
				})}\n`,
				"utf8",
			);

			const verified = await reconcileAgentRaisedPendingUserDecisionAnswerDelivery({
				workspaceId,
				decisionId,
				force: true,
				now: Date.parse(acceptedTimeIso) + 2_000,
				getSummary: () => currentSummary,
			});
			expect(verified?.answerDeliveryState).toBe("delivered");
		});
	});

	it("CANCELED 保留在待答面板（interrupted_without_answer）；写前竞态检测到终端抢答或新题取代时拦截写入", async () => {
		await withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId, path: workspacePath } = await register("agy-qa-canceled-and-races");
			const transcriptPath = buildAntigravityNativeTranscriptPath(homedir(), NATIVE_SESSION_ID);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			const startedAt = Date.parse("2026-12-16T12:00:00.000Z");
			await writeFile(
				transcriptPath,
				`${[
					makeAskQuestionLine({
						stepIndex: 2,
						createdAtIso: "2026-12-16T12:00:00Z",
						questions: [{ question: "旧问题", options: ["一", "二"] }],
					}),
					makeGenericStepLine({
						stepIndex: 3,
						status: "CANCELED",
						createdAtIso: "2026-12-16T12:00:05Z",
						content: "Step was canceled",
					}),
				].join("\n")}\n`,
				"utf8",
			);

			let currentSummary = buildAntigravitySummary({
				taskId: "task-race",
				workspacePath,
				transcriptPath,
				startedAt,
				incarnationId: "inc-race-1",
				userTurnKind: "review",
			});
			let ptyWriteCount = 0;
			const { runtimeApi } = await createAntigravityCardAndRuntimeApi({
				workspaceId,
				workspacePath,
				taskId: "task-race",
				getSummary: () => currentSummary,
				submitInput: (_taskId, _text, options) => {
					void (async () => {
						try {
							await options?.validateBeforeTerminalWrite?.();
							ptyWriteCount += 1;
							options?.onDeliveryOutcome?.({ status: "delivered_and_submit_confirmed", reason: null });
						} catch (error) {
							options?.onDeliveryOutcome?.({
								status: "delivery_failed",
								reason: "cancelled_before_delivery",
								failureNote: String(error),
							});
						}
					})();
					return currentSummary;
				},
			});

			const listed = await runtimeApi.listAgentRaisedPendingUserDecisions(
				{ workspaceId, workspacePath },
				{ taskId: "task-race" },
			);
			expect(listed.decisions).toHaveLength(1);
			expect(listed.decisions[0]?.nativeToolCallOutcome).toBe("interrupted_without_answer");
			const oldDecisionId = listed.decisions[0]?.decisionId;
			if (!oldDecisionId) throw new Error("expected oldDecisionId");

			// 模拟在用户点提交之前，转录里新冒出了第二题（竞态取代旧题），且绕过了 list 刷新。
			await appendFile(
				transcriptPath,
				`${makeAskQuestionLine({
					stepIndex: 10,
					createdAtIso: "2026-12-16T12:01:00Z",
					questions: [{ question: "新问题", options: ["X", "Y"] }],
				})}\n`,
				"utf8",
			);

			// 即使尝试回答旧问题，也会被前置对账或写前新鲜校验拦下，绝不向 PTY 写入！
			const supersededResult = await runtimeApi.answerAgentRaisedPendingUserDecision(
				{ workspaceId, workspacePath },
				{
					decisionId: oldDecisionId,
					selectedOptionIds: ["option-0"],
					freeformText: null,
					orderedQuestionAnswers: [
						{ decisionQuestionId: "question-0", selectedOptionIds: ["question-0-option-0"], freeformText: null },
					],
				},
			);
			expect(supersededResult.delivered).toBe(false);
			expect(ptyWriteCount).toBe(0);

			// 刷新后拿到新问题；切换原生会话后尝试回答，应直接拒绝。
			const listedNew = await runtimeApi.listAgentRaisedPendingUserDecisions(
				{ workspaceId, workspacePath },
				{ taskId: "task-race" },
			);
			expect(listedNew.decisions).toHaveLength(1);
			expect(listedNew.decisions[0]?.questionMarkdown).toBe("新问题");
			const newDecisionId = listedNew.decisions[0]?.decisionId;
			if (!newDecisionId) throw new Error("expected newDecisionId");

			currentSummary = buildAntigravitySummary({
				taskId: "task-race",
				workspacePath,
				transcriptPath,
				startedAt,
				incarnationId: "inc-race-2",
				userTurnKind: "review",
				nativeSessionId: OTHER_NATIVE_SESSION_ID,
			});
			const wrongSessionResult = await runtimeApi.answerAgentRaisedPendingUserDecision(
				{ workspaceId, workspacePath },
				{
					decisionId: newDecisionId,
					selectedOptionIds: ["option-0"],
					freeformText: null,
				},
			);
			expect(wrongSessionResult.ok).toBe(false);
			expect(wrongSessionResult.error).toContain("已切换原生对话");
			expect(ptyWriteCount).toBe(0);
		});
	});

	it("200 条账本裁剪后保留 Antigravity 面板已答与显式取消事实，防止从转录复活", async () => {
		await withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId } = await register("agy-qa-cap-preservation");
			const transcriptPath = buildAntigravityNativeTranscriptPath(homedir(), NATIVE_SESSION_ID);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			await writeFile(
				transcriptPath,
				`${[
					makeAskQuestionLine({
						stepIndex: 2,
						createdAtIso: "2026-12-16T13:00:00Z",
						questions: [{ question: "需要被记住已面板回答的问题", options: ["是", "否"] }],
					}),
					makeGenericStepLine({
						stepIndex: 3,
						status: "CANCELED",
						createdAtIso: "2026-12-16T13:00:05Z",
						content: "Step was canceled",
					}),
				].join("\n")}\n`,
				"utf8",
			);

			const decisionId = `task-cap:${NATIVE_SESSION_ID}:step:2:tool:0`;
			await recordAgentRaisedPendingUserDecision(workspaceId, {
				workspaceId,
				taskId: "task-cap",
				agentId: "antigravity",
				sessionTransport: "pty_terminal",
				decisionId,
				nativeConversationSessionId: NATIVE_SESSION_ID,
				decisionKind: "ordinary_user_question",
				questionMarkdown: "需要被记住已面板回答的问题",
				options: [
					{ optionId: "option-0", label: "是" },
					{ optionId: "option-1", label: "否" },
				],
				allowsFreeformAnswer: true,
				askedAt: Date.parse("2026-12-16T13:00:00Z"),
				graceDeadlineAt: null,
				originRuntimeSessionIncarnationId: "inc-cap-1",
				originTurnSequence: 1,
				sourceHarnessSignal: "antigravity:ask_question:native_transcript",
			});
			await recordAgentRaisedPendingUserDecisionAnswer(workspaceId, decisionId, {
				selectedOptionIds: ["option-0"],
				freeformText: null,
				answeredAt: Date.parse("2026-12-16T13:00:10Z"),
				answerSource: "kanban_panel",
			});
			await updateAgentRaisedPendingUserDecisionAnswerDeliveryState(workspaceId, decisionId, {
				answerDeliveryState: "delivery_in_progress",
				updatedAt: Date.parse("2026-12-16T13:00:11Z"),
			});
			await updateAgentRaisedPendingUserDecisionAnswerDeliveryState(workspaceId, decisionId, {
				answerDeliveryState: "delivered",
				updatedAt: Date.parse("2026-12-16T13:00:12Z"),
			});

			// 写入超过 200 条其他已了结的 claude 记录触发 capDecisions。
			const ledgerPath = join(getWorkspaceDirectoryPath(workspaceId), "agent-raised-pending-user-decisions.json");
			const existingRaw = JSON.parse(await readFile(ledgerPath, "utf8")) as unknown[];
			for (let index = 0; index < 210; index += 1) {
				existingRaw.push({
					...(existingRaw[0] as Record<string, unknown>),
					decisionId: `other-task:call-${index}`,
					taskId: `other-task-${index}`,
					agentId: "claude",
					nativeConversationSessionId: undefined,
					status: "dismissed",
					answer: null,
					answerDeliveryState: "not_answered",
					dismissalSource: "kanban_panel",
				});
			}
			await writeFile(ledgerPath, JSON.stringify(existingRaw), "utf8");
			// 触发一次普通写入使 capDecisions 生效。
			await markAgentRaisedPendingUserDecisionsReclaimed(workspaceId, "unrelated-task", Date.now());

			const afterCap = await readAgentRaisedPendingUserDecisions(workspaceId);
			expect(afterCap.some((record) => record.decisionId === decisionId && record.status === "answered")).toBe(true);

			// 再次对账时不得从转录复活成 pending。
			await reconcileAntigravityUserQuestionTranscriptForTask({
				workspaceId,
				taskId: "task-cap",
				sessionId: NATIVE_SESSION_ID,
				transcriptPath,
				summary: null,
				bypassFileChangeCache: true,
			});
			const afterReconcile = await readAgentRaisedPendingUserDecisions(workspaceId);
			const target = afterReconcile.find((record) => record.decisionId === decisionId);
			expect(target?.status).toBe("answered");
			expect(target?.answerDeliveryState).toBe("delivered");
			expect(await stat(transcriptPath)).toBeTruthy();
		});
	});

	it("尾部观察滞后未翻 question 时仍强制走 Esc；核验切入 permission 绝不发 Esc；进程退出无回答按 A2 记为 interrupted_without_answer", async () => {
		await withIsolatedWorkspaceHome(async (register) => {
			const { workspaceId, path: workspacePath } = await register("agy-qa-lag-permission-exit");
			const transcriptPath = buildAntigravityNativeTranscriptPath(homedir(), NATIVE_SESSION_ID);
			if (!transcriptPath) throw new Error("expected canonical path");
			await mkdir(dirname(transcriptPath), { recursive: true });
			const startedAt = Date.parse("2026-12-16T14:00:00.300Z");
			await writeFile(
				transcriptPath,
				`${makeAskQuestionLine({
					stepIndex: 4,
					createdAtIso: "2026-12-16T14:00:00Z",
					questions: [{ question: "观察滞后与权限保护问题", options: ["选项 1", "选项 2"] }],
				})}\n`,
				"utf8",
			);

			// 场景 A：summary 仍停在 agent/live/null（尾部观察滞后未翻 question），但转录已写出未闭合提问。
			let currentSummary = buildAntigravitySummary({
				taskId: "task-lag",
				workspacePath,
				transcriptPath,
				startedAt,
				incarnationId: "inc-lag-1",
				userTurnKind: null,
				turnOwner: "agent",
				liveness: "live",
			});
			const { runtimeApi, manager } = await createAntigravityCardAndRuntimeApi({
				workspaceId,
				workspacePath,
				taskId: "task-lag",
				getSummary: () => currentSummary,
				dismissSelector: async () => {
					currentSummary = { ...currentSummary, turnOwner: "user", userTurnKind: "review", reviewReason: "hook" };
					return "terminal_input_box_visible_after_escape_key";
				},
			});

			const listed = await runtimeApi.listAgentRaisedPendingUserDecisions(
				{ workspaceId, workspacePath },
				{ taskId: "task-lag" },
			);
			expect(listed.decisions).toHaveLength(1);
			const decisionId = listed.decisions[0]?.decisionId;
			if (!decisionId) throw new Error("expected decisionId");

			// 场景 B：终端在提交前切入 permission，必须直接取消且绝不调用 dismiss（绝不发 Esc）。
			currentSummary = {
				...currentSummary,
				turnOwner: "user",
				userTurnKind: "permission",
				reviewReason: "attention",
			};
			const blockedOnPermission = await runtimeApi.answerAgentRaisedPendingUserDecision(
				{ workspaceId, workspacePath },
				{
					decisionId,
					selectedOptionIds: ["option-0"],
					freeformText: null,
				},
			);
			expect(blockedOnPermission.delivered).toBe(false);
			expect(manager.dismissAgentUserQuestionSelectorBeforeProgrammaticAnswerDelivery).not.toHaveBeenCalled();

			// 恢复为观察滞后态 agent/live/null 后重试，应强制触发 Esc 退出选择器并成功投递。
			currentSummary = buildAntigravitySummary({
				taskId: "task-lag",
				workspacePath,
				transcriptPath,
				startedAt,
				incarnationId: "inc-lag-1",
				userTurnKind: null,
				turnOwner: "agent",
				liveness: "live",
			});
			const retriedOnLag = await runtimeApi.answerAgentRaisedPendingUserDecision(
				{ workspaceId, workspacePath },
				{
					decisionId,
					selectedOptionIds: ["option-0"],
					freeformText: null,
				},
			);
			expect(retriedOnLag.ok).toBe(true);
			expect(retriedOnLag.delivered).toBe(true);
			expect(manager.dismissAgentUserQuestionSelectorBeforeProgrammaticAnswerDelivery).toHaveBeenCalledTimes(1);

			// 场景 C：进程退出（liveness: "exited"）但未写出 GENERIC(CANCELED)，对账应按 A2 标记 interrupted_without_answer。
			const transcriptPathExited = buildAntigravityNativeTranscriptPath(homedir(), OTHER_NATIVE_SESSION_ID);
			if (!transcriptPathExited) throw new Error("expected canonical exited path");
			await mkdir(dirname(transcriptPathExited), { recursive: true });
			await writeFile(
				transcriptPathExited,
				`${makeAskQuestionLine({
					stepIndex: 2,
					createdAtIso: "2026-12-16T14:10:00Z",
					questions: [{ question: "进程异常退出未写 CANCELED 的问题", options: ["继续", "取消"] }],
				})}\n`,
				"utf8",
			);
			const exitedSummary = buildAntigravitySummary({
				taskId: "task-exited",
				workspacePath,
				transcriptPath: transcriptPathExited,
				startedAt: Date.parse("2026-12-16T14:10:00.100Z"),
				incarnationId: "inc-exited-1",
				userTurnKind: "question",
				turnOwner: "user",
				liveness: "exited",
				nativeSessionId: OTHER_NATIVE_SESSION_ID,
			});
			const reconciledExited = await reconcileAntigravityUserQuestionTranscriptForTask({
				workspaceId,
				taskId: "task-exited",
				sessionId: OTHER_NATIVE_SESSION_ID,
				transcriptPath: transcriptPathExited,
				summary: exitedSummary,
				bypassFileChangeCache: true,
			});
			expect(reconciledExited.coverage).toBe("complete");
			const persistedExited = (await readAgentRaisedPendingUserDecisions(workspaceId)).find(
				(record) => record.taskId === "task-exited",
			);
			expect(persistedExited?.status).toBe("pending");
			expect(persistedExited?.nativeToolCallOutcome).toBe("interrupted_without_answer");
			expect(persistedExited?.originRuntimeSessionIncarnationId).toBeNull();
		});
	});
});
