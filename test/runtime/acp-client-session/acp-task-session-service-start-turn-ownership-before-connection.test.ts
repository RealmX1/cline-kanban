// 「连接还没建立时，卡片该归谁的回合」——startTaskSession 在 await startTaskConnection **之前**发出的
// 那一次开局 summary。钉死的是一次实测过的假象：续跑重开（通道切换后重开会话、不重投 prompt）也走乐观
// running，于是 session/load 重播的整段时间里卡片被推进 In Progress，重播结束才翻回 Review——一次没有
// 任何 agent 产出的假 running。
// 用 test double 顶掉连接运行时：本用例要的是「连接迟迟不返回」这个时间窗，与真实 agent 子进程无关。
import { describe, expect, it, vi } from "vitest";
import type { AcpConnectionRuntimeHandlers } from "../../../src/acp-client-session/acp-client-connection-runtime";

const acpClientConnectionRuntimeTestDouble = vi.hoisted(() => ({
	handlers: null as AcpConnectionRuntimeHandlers | null,
	startTaskConnection: vi.fn(),
	getConnection: vi.fn(() => null),
}));

vi.mock("../../../src/acp-client-session/acp-client-connection-runtime", () => ({
	AcpClientConnectionRuntime: class {
		constructor(handlers: AcpConnectionRuntimeHandlers) {
			acpClientConnectionRuntimeTestDouble.handlers = handlers;
		}
		startTaskConnection = acpClientConnectionRuntimeTestDouble.startTaskConnection;
		getConnection = acpClientConnectionRuntimeTestDouble.getConnection;
		isReplayingPersistedConversationHistory = () => false;
		disposeTaskConnection = () => {};
		disposeAllTaskConnections = () => {};
	},
}));

import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import {
	AcpTaskSessionService,
	type StartAcpTaskSessionRequest,
} from "../../../src/acp-client-session/acp-task-session-service";
import {
	advanceAgentWorkProgress,
	resolveAgentWorkProgressEntriesForDisplay,
} from "../../../src/core/agent-work-progress";
import type { RuntimeTaskSessionSummary } from "../../../src/core/api-contract";
import { renderTaskInitialPromptAuthoringAndStartupSettingsGuidance } from "../../../src/core/task-initial-prompt-authoring-and-startup-settings-guidance";

const TASK_ID = "task-1";

function buildStartRequest(overrides: Partial<StartAcpTaskSessionRequest> = {}): StartAcpTaskSessionRequest {
	return {
		taskId: TASK_ID,
		agentId: "omp",
		cwd: "/workspace/task-1",
		prompt: "原始 prompt",
		permissionMode: "ask_for_every_tool_use",
		...overrides,
	};
}

// 连接建立故意悬着：开局那一次 emit 是同步发生在 await 之前的，于是「连接期间卡片长什么样」
// 就等于「startTaskSession 还没 await 出来时收到了哪些 summary」。
function createPendingTaskConnection() {
	let settleAsEstablished!: (connection: { pid: number | null; agentId: "omp" }) => void;
	let settleAsFailed!: (error: unknown) => void;
	const pendingConnection = new Promise<{ pid: number | null; agentId: "omp" }>((resolve, reject) => {
		settleAsEstablished = resolve;
		settleAsFailed = reject;
	});
	acpClientConnectionRuntimeTestDouble.startTaskConnection.mockReturnValue(pendingConnection);
	return { settleAsEstablished, settleAsFailed };
}

function startServiceWithSummaryRecorder(
	workspaceIdentity: { workspaceId: string; workspaceRepositoryPath: string } | null = null,
): {
	service: AcpTaskSessionService;
	emittedSummaries: RuntimeTaskSessionSummary[];
} {
	acpClientConnectionRuntimeTestDouble.startTaskConnection.mockReset();
	acpClientConnectionRuntimeTestDouble.getConnection.mockReset();
	acpClientConnectionRuntimeTestDouble.getConnection.mockReturnValue(null);
	const service = new AcpTaskSessionService(workspaceIdentity);
	const emittedSummaries: RuntimeTaskSessionSummary[] = [];
	service.onSummary((summary) => emittedSummaries.push(summary));
	return { service, emittedSummaries };
}

describe("AcpTaskSessionService.startTaskSession 开局回合归属", () => {
	it("冷恢复不导入其他逻辑会话的进展", async () => {
		const { service, emittedSummaries } = startServiceWithSummaryRecorder();
		const persisted = createDefaultAcpSummary("another-task", "omp");
		persisted.agentWorkProgressEntries = advanceAgentWorkProgress(
			persisted,
			{ progressEntryId: "foreign-progress", progressText: "其他会话的进展" },
			"foreign-progress",
			100,
		);
		const { settleAsEstablished } = createPendingTaskConnection();
		const started = service.startTaskSession(
			buildStartRequest({ persistedTaskSessionSummaryForProgressRestoration: persisted, prompt: "" }),
		);
		expect(emittedSummaries[0]?.agentWorkProgressEntries).toBeUndefined();
		settleAsEstablished(createIdentityTestConnection("native-current"));
		await started;
		expect(service.getSummary(TASK_ID)?.agentWorkProgressEntries).toBeUndefined();
	});

	it("冷恢复保留旧阶段目标，未记录的失效水位仍保持缺失", async () => {
		const { service, emittedSummaries } = startServiceWithSummaryRecorder();
		const persisted = createDefaultAcpSummary(TASK_ID, "omp");
		persisted.agentNativeConversationSessionIdentity = {
			sourceAgentId: "omp",
			nativeSessionId: "native-original",
			transcriptPath: null,
			observedAt: 1,
		};
		persisted.agentCurrentWorkPhaseGoal = {
			goalText: "旧阶段目标",
			source: "agent_explicit_declaration",
			updatedAt: 100,
			owningKanbanTaskConversationSessionId: TASK_ID,
			owningNativeConversationSessionId: "native-original",
			owningRuntimeSessionIncarnationId: "prior-runtime",
		};
		const { settleAsEstablished } = createPendingTaskConnection();
		const started = service.startTaskSession(
			buildStartRequest({
				persistedTaskSessionSummaryForProgressRestoration: persisted,
				observedAgentNativeConversationSessionIdentity: persisted.agentNativeConversationSessionIdentity,
				priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
			}),
		);
		expect(emittedSummaries[0]?.agentCurrentWorkPhaseGoal).toEqual(persisted.agentCurrentWorkPhaseGoal);
		expect(emittedSummaries[0]?.agentCurrentWorkPhaseGoalInvalidatedAt).toBeUndefined();
		settleAsEstablished(createIdentityTestConnection("native-original"));
		await started;
		expect(service.getSummary(TASK_ID)?.agentWorkProgressEntries).toBeUndefined();
	});

	it("旧侧栏 ACP 会话在建连和输入前拒绝", async () => {
		const { service, emittedSummaries } = startServiceWithSummaryRecorder();
		const taskId = "__home_agent__:workspace-1:omp";
		await expect(service.startTaskSession(buildStartRequest({ taskId }))).rejects.toThrow("旧侧栏 Agent 已退役");
		await expect(service.sendTaskSessionInput(taskId, "test")).rejects.toThrow("旧侧栏 Agent 已退役");
		expect(emittedSummaries).toHaveLength(0);
	});

	it("任务的 ACP 初始请求包含共享起草指导", async () => {
		const taskId = "task-1";
		const { service } = startServiceWithSummaryRecorder();
		const { settleAsEstablished } = createPendingTaskConnection();
		const prompt = "$cline-kanban-local-deploy";
		const started = service.startTaskSession(buildStartRequest({ taskId, prompt }));
		const connection = createIdentityTestConnection("guidance-test-native-id");
		settleAsEstablished(connection);
		await started;
		expect(connection.prompt).toHaveBeenCalledExactlyOnceWith([
			{ type: "text", text: expect.stringContaining(renderTaskInitialPromptAuthoringAndStartupSettingsGuidance()) },
		]);
		expect(connection.prompt).toHaveBeenCalledExactlyOnceWith([
			{ type: "text", text: expect.stringMatching(/\n\n\$cline-kanban-local-deploy$/u) },
		]);
		expect(JSON.stringify(connection.prompt.mock.calls)).not.toContain("<task-initial-prompt");
	});

	it("协作 ACP 会话在连接前后均保留宿主归属", async () => {
		const { service, emittedSummaries } = startServiceWithSummaryRecorder({
			workspaceId: "workspace-1",
			workspaceRepositoryPath: "/workspace",
		});
		const { settleAsEstablished } = createPendingTaskConnection();
		const metadata = {
			workspaceTaskId: "owner-task",
			taskConversationSessionRole: "task_collaborator" as const,
			taskConversationSessionContextSource: "started_from_scratch" as const,
			parentTaskConversationSessionId: null,
			mainSessionOriginTurnNumber: 1,
			mainSessionOriginUserMessagePreview: null,
			latestUserMessagePreview: "协作工作",
		};
		const started = service.startTaskSession(
			buildStartRequest({ workspaceTaskId: "owner-task", taskConversationSessionMetadata: metadata }),
		);
		expect(emittedSummaries[0]?.taskConversationSessionMetadata).toEqual(metadata);
		await vi.waitFor(() =>
			expect(acpClientConnectionRuntimeTestDouble.startTaskConnection).toHaveBeenCalledWith(
				expect.objectContaining({
					env: expect.objectContaining({
						KANBAN_TASK_ID: "owner-task",
						KANBAN_TASK_CONVERSATION_SESSION_ID: TASK_ID,
					}),
				}),
			),
		);
		const connection = createIdentityTestConnection("collaboration-native-id");
		acpClientConnectionRuntimeTestDouble.getConnection.mockReturnValue(connection as never);
		settleAsEstablished(connection);
		await started;
		expect(service.getSummary(TASK_ID)?.taskConversationSessionMetadata).toEqual(metadata);
		// 首发先持久登记再调用协议；连接活体和最终正文都须保持原宿主归属。
		await vi.waitFor(() =>
			expect(connection.prompt).toHaveBeenCalledWith(
				expect.arrayContaining([
					expect.objectContaining({
						type: "text",
						text: expect.stringContaining("协作会话的责任边界"),
					}),
				]),
			),
		);
	});

	it("续跑重开在连接建立前把回合留给用户，而不是假装 agent 在跑", async () => {
		const { service, emittedSummaries } = startServiceWithSummaryRecorder();
		const { settleAsEstablished } = createPendingTaskConnection();

		const startedSession = service.startTaskSession(
			buildStartRequest({
				priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
			}),
		);

		// 连接还悬着的这一刻：卡片必须已经归用户，且成因是 "hook"（agent 只是把回合交回来了）。
		// 用 "attention" 会派生出 userTurnKind=needs_input，让后台程序化投递一直让位到超时。
		expect(emittedSummaries).toHaveLength(1);
		expect(emittedSummaries[0]).toMatchObject({
			state: "awaiting_review",
			turnOwner: "user",
			userTurnKind: "review",
			reviewReason: "hook",
			workspacePath: "/workspace/task-1",
		});
		// 没有新 prompt 被发出去 ⇒ 也不该凭空多一条用户消息。
		expect(service.listMessages(TASK_ID)).toHaveLength(0);

		settleAsEstablished({ pid: 4242, agentId: "omp" });
		await startedSession;

		expect(service.getSummary(TASK_ID)).toMatchObject({
			state: "awaiting_review",
			turnOwner: "user",
			userTurnKind: "review",
			reviewReason: "hook",
			pid: 4242,
		});
	});

	it("正常新会话在协议接受之前同样保持用户回合，乐观消息只表示尝试", async () => {
		const { service, emittedSummaries } = startServiceWithSummaryRecorder();
		const { settleAsEstablished } = createPendingTaskConnection();

		const startedSession = service.startTaskSession(buildStartRequest());

		expect(emittedSummaries).toHaveLength(1);
		expect(emittedSummaries[0]).toMatchObject({
			state: "awaiting_review",
			turnOwner: "user",
			reviewReason: "hook",
		});
		expect(service.listMessages(TASK_ID)).toHaveLength(1);

		settleAsEstablished({ pid: 4242, agentId: "omp" });
		await startedSession;
	});

	it("新一代门禁前失败不沿用旧进程的退出码或失败证据", async () => {
		const { service } = startServiceWithSummaryRecorder();
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValueOnce(
			createIdentityTestConnection("native-1"),
		);
		await service.startTaskSession(buildStartRequest({ prompt: "" }));
		acpClientConnectionRuntimeTestDouble.handlers?.onConnectionClosed(TASK_ID, {
			closeIntent: "exited_on_its_own",
			exitCode: 1,
			terminationSignal: null,
			stderrDiagnostics: "[info] starting worker\n(node:123) Warning: unrelated\nError: connection lost",
		});
		expect(service.getSummary(TASK_ID)).toMatchObject({
			exitCode: 1,
			interruptionEvidence: { kind: "connection_lost" },
		});
		const messages = JSON.stringify(service.listMessages(TASK_ID));
		expect(messages).toContain("Error: connection lost");
		expect(messages).not.toMatch(/starting worker|unrelated/);
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockRejectedValueOnce(new Error("connection timed out"));
		const failed = await service.startTaskSession(buildStartRequest({ beforeAgentProcessLaunch: async () => {} }));
		expect(failed).toMatchObject({
			exitCode: null,
			warningMessage: "ACP 连接超时",
			interruptionEvidence: { kind: "connection_timeout" },
		});
	});

	it("ACP 启动鉴权指引不被附带 stderr 中无关的连接错误误分类", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const guidance =
			"omp requires authentication before it can start an ACP session. Run `omp` in a terminal once to sign in, then start the task again.";
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockRejectedValueOnce(
			new Error(`${guidance}\n\nError: connection lost`),
		);
		const failed = await service.startTaskSession(buildStartRequest());
		expect(failed).toMatchObject({
			warningMessage: "ACP 认证失败",
			interruptionEvidence: { kind: "authentication" },
		});
		expect(JSON.stringify(service.listMessages(TASK_ID))).not.toMatch(/connection lost|requires authentication/);
	});

	it("续跑重开连接起不来时落到 failed/error，而不是停在假的 awaiting_review", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const { settleAsFailed } = createPendingTaskConnection();

		const startedSession = service.startTaskSession(
			buildStartRequest({
				priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
			}),
		);
		await vi.waitFor(() => expect(acpClientConnectionRuntimeTestDouble.startTaskConnection).toHaveBeenCalledOnce());
		settleAsFailed(new Error("omp was not found on PATH"));
		await startedSession;

		expect(service.getSummary(TASK_ID)).toMatchObject({
			state: "failed",
			turnOwner: "user",
			userTurnKind: "error",
			reviewReason: "error",
			warningMessage: "ACP 启动失败",
		});
	});
});

describe("AcpTaskSessionService.startTaskSession taskConversationMode 盖章", () => {
	it("启动请求带 taskConversationMode ⇒ 开局那次 summary 就盖上章", async () => {
		const { service, emittedSummaries } = startServiceWithSummaryRecorder();
		const { settleAsEstablished } = createPendingTaskConnection();

		const startedSession = service.startTaskSession(buildStartRequest({ taskConversationMode: "exploratory" }));

		expect(emittedSummaries).toHaveLength(1);
		expect(emittedSummaries[0]?.taskConversationMode).toBe("exploratory");

		settleAsEstablished({ pid: 4242, agentId: "omp" });
		const summary = await startedSession;
		expect(summary.taskConversationMode).toBe("exploratory");
	});

	it("缺省不物化：不带 taskConversationMode 的启动不在 summary 上落这个字段", async () => {
		const { service, emittedSummaries } = startServiceWithSummaryRecorder();
		const { settleAsEstablished } = createPendingTaskConnection();

		const startedSession = service.startTaskSession(buildStartRequest());

		expect(emittedSummaries).toHaveLength(1);
		expect("taskConversationMode" in (emittedSummaries[0] ?? {})).toBe(false);

		settleAsEstablished({ pid: 4242, agentId: "omp" });
		const summary = await startedSession;
		expect("taskConversationMode" in summary).toBe(false);
	});
});

function createIdentityTestConnection(sessionId: string) {
	return {
		sessionId,
		pid: 4242,
		agentId: "omp" as const,
		prompt: vi.fn(async () => ({ stopReason: "end_turn" })),
		close: vi.fn(),
	};
}
describe("ACP 原生身份恢复", () => {
	it("所属结果唤醒时冷水合的旧主会话不会被临时摘要遮蔽，启动前撤销仍可阻止拉起", async () => {
		const { service, emittedSummaries } = startServiceWithSummaryRecorder();
		const persisted = createDefaultAcpSummary(TASK_ID, "omp");
		const identity = { sourceAgentId: "omp" as const, nativeSessionId: "old", transcriptPath: null, observedAt: 1 };
		persisted.agentNativeConversationSessionIdentity = identity;
		persisted.runtimeSessionIncarnationId = "old-incarnation";
		const pending = createPendingTaskConnection();
		const started = service.startTaskSession(
			buildStartRequest({
				workspaceTaskId: TASK_ID,
				prompt: "",
				persistedTaskSessionSummaryForProgressRestoration: persisted,
				observedAgentNativeConversationSessionIdentity: identity,
				priorAgentConversationResumption: { resumptionCause: "task_owned_command_result_delivery_wake" },
				beforeAgentProcessLaunch: async () => {
					expect(service.getSummary(TASK_ID)).toMatchObject({
						agentNativeConversationSessionIdentity: identity,
						startedAt: null,
						runtimeSessionIncarnationId: "old-incarnation",
					});
					throw new Error("所属执行已撤销");
				},
			}),
		);
		await vi.waitFor(() => expect(acpClientConnectionRuntimeTestDouble.startTaskConnection).toHaveBeenCalledOnce());
		const gate = acpClientConnectionRuntimeTestDouble.startTaskConnection.mock.lastCall?.[0].beforeAgentProcessLaunch;
		pending.settleAsFailed(await gate().catch((error: unknown) => error));
		await expect(started).rejects.toThrow("所属执行已撤销");
		expect(service.getSummary(TASK_ID)).toBeNull();
		expect(emittedSummaries).toHaveLength(0);
	});

	it.each(["matches", "wrong_task", "wrong_identity", "rejected", "handover_rejected"])(
		"冷恢复接任者只在同一身份与归属下向启动门禁提供旧身份 %s",
		async (mode) => {
			const { service, emittedSummaries } = startServiceWithSummaryRecorder();
			const persisted = createDefaultAcpSummary(TASK_ID, "omp");
			persisted.workspacePath = "/workspace/task-1";
			persisted.taskConversationSessionMetadata = {
				workspaceTaskId: mode === "wrong_task" ? "other" : "host",
				taskConversationSessionRole: "main",
				taskConversationSessionContextSource: "started_from_scratch",
				parentTaskConversationSessionId: null,
				mainSessionOriginTurnNumber: null,
				mainSessionOriginUserMessagePreview: null,
				latestUserMessagePreview: null,
			};
			const identity = {
				sourceAgentId: "omp" as const,
				nativeSessionId: "original",
				transcriptPath: null,
				observedAt: 1,
			};
			persisted.agentNativeConversationSessionIdentity = {
				...identity,
				nativeSessionId: mode === "wrong_identity" ? "other" : "original",
			};
			const pending = createPendingTaskConnection();
			const started = service.startTaskSession(
				buildStartRequest({
					workspaceTaskId: "host",
					prompt: "",
					observedAgentNativeConversationSessionIdentity: identity,
					persistedTaskSessionSummaryForProgressRestoration: persisted,
					priorAgentConversationResumption: { resumptionCause: "main_session_handover_existing_target_resume" },
					beforeAgentProcessLaunch: async () => {
						if (mode === "rejected") throw new Error("已取消交接");
					},
					revalidateExistingMainSessionHandoverTargetBeforeLaunch: async () => {
						throw new Error("已取消交接");
					},
				}),
			);
			const summary = service.getSummary(TASK_ID);
			expect(summary?.agentNativeConversationSessionIdentity).toEqual(
				mode === "matches" || mode.endsWith("rejected") ? identity : undefined,
			);
			expect(summary?.startedAt).toBeNull();
			expect(emittedSummaries).toHaveLength(0);
			if (mode.endsWith("rejected")) {
				await vi.waitFor(() =>
					expect(acpClientConnectionRuntimeTestDouble.startTaskConnection).toHaveBeenCalledOnce(),
				);
				const launch = acpClientConnectionRuntimeTestDouble.startTaskConnection.mock.lastCall?.[0];
				const gate =
					mode === "rejected"
						? launch.beforeAgentProcessLaunch
						: launch.revalidateExistingMainSessionHandoverTargetBeforeLaunch;
				const rejection = await gate().catch((error: unknown) => error);
				pending.settleAsFailed(rejection);
				await expect(started).rejects.toThrow("已取消交接");
				expect(service.getSummary(TASK_ID)).toBeNull();
				return;
			}
			pending.settleAsEstablished(createIdentityTestConnection("original"));
			await started;
			await service.stopTaskSession(TASK_ID);
		},
	);

	it.each(["native-original", "native-replaced"])(
		"重建 ACP 服务后在首次广播前恢复进展，续跑原生身份=%s",
		async (nativeSessionId) => {
			const first = startServiceWithSummaryRecorder().service;
			acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValue(
				createIdentityTestConnection("native-original"),
			);
			const initial = await first.startTaskSession(buildStartRequest({ prompt: "" }));
			const entries = advanceAgentWorkProgress(
				initial,
				{ progressEntryId: "implemented", progressText: "核心实现已完成", progressEntryOutcome: "completed" },
				"implemented",
				100,
			);
			first.applyCurrentWorkProgress(TASK_ID, entries);
			const current = first.getSummary(TASK_ID);
			if (!current) throw new Error("缺少持久进展模板。");
			const nextEntries = advanceAgentWorkProgress(
				current,
				{ progressEntryId: "verifying", progressText: "验证进行中" },
				"verifying",
				200,
			);
			first.applyCurrentWorkProgress(TASK_ID, nextEntries);
			const persisted = JSON.parse(JSON.stringify(first.getSummary(TASK_ID))) as RuntimeTaskSessionSummary;
			const { service, emittedSummaries } = startServiceWithSummaryRecorder();
			acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValue(
				createIdentityTestConnection(nativeSessionId),
			);
			const resumed = await service.startTaskSession(
				buildStartRequest({
					priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
					observedAgentNativeConversationSessionIdentity: persisted.agentNativeConversationSessionIdentity,
					persistedTaskSessionSummaryForProgressRestoration: persisted,
				}),
			);
			expect(emittedSummaries[0]?.agentWorkProgressEntries).toEqual(persisted.agentWorkProgressEntries);
			expect(resumed.agentWorkProgressEntries).toEqual(persisted.agentWorkProgressEntries);
			expect(resolveAgentWorkProgressEntriesForDisplay(resumed).at(-1)?.isHistorical).toBe(
				nativeSessionId !== "native-original",
			);
			expect(resolveAgentWorkProgressEntriesForDisplay(resumed)[0]?.outcome).toBe("completed");
			await first.stopTaskSession(TASK_ID);
			await service.stopTaskSession(TASK_ID);
		},
	);
	it("新提交报告原始用户正文，续跑重播不会触发提交监听", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const listener = vi.fn();
		service.setUserPromptSubmittedListener(listener);
		const connection = createIdentityTestConnection("native-prompt-usage");
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockImplementation(async () => {
			acpClientConnectionRuntimeTestDouble.getConnection.mockReturnValue(connection as never);
			return connection;
		});
		await service.startTaskSession(buildStartRequest({ prompt: "首次用户正文" }));
		expect(listener.mock.calls).toEqual([[TASK_ID, "首次用户正文"]]);
		acpClientConnectionRuntimeTestDouble.getConnection.mockReturnValueOnce(connection as never);
		await service.sendTaskSessionInput(TASK_ID, "后续用户正文");
		expect(listener.mock.calls).toEqual([
			[TASK_ID, "首次用户正文"],
			[TASK_ID, "后续用户正文"],
		]);
		await service.stopTaskSession(TASK_ID);
		await service.startTaskSession(
			buildStartRequest({
				priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
			}),
		);
		expect(listener).toHaveBeenCalledTimes(2);
	});
	it("保存协议 ID，下一次恢复按此 ID 且不重发 prompt", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const first = createIdentityTestConnection("native-A");
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValue(first);
		await service.startTaskSession(buildStartRequest({ prompt: "" }));
		expect(service.getSummary(TASK_ID)?.agentNativeConversationSessionIdentity?.nativeSessionId).toBe("native-A");
		await service.stopTaskSession(TASK_ID);
		await service.startTaskSession(
			buildStartRequest({
				priorAgentConversationResumption: { resumptionCause: "agent_session_transport_channel_switch" as const },
				startInPlanMode: true,
			}),
		);
		expect(acpClientConnectionRuntimeTestDouble.startTaskConnection).toHaveBeenLastCalledWith(
			expect.objectContaining({ observedAgentNativeSessionId: "native-A", startInPlanMode: false }),
		);
		expect(first.prompt).not.toHaveBeenCalled();
	});

	it("已连接会话重复启动保持原 incarnation，不使原连接事件失效", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const first = createIdentityTestConnection("native-active");
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValue(first);
		const before = await service.startTaskSession(buildStartRequest({ prompt: "" }));
		const isCurrent =
			acpClientConnectionRuntimeTestDouble.startTaskConnection.mock.lastCall?.[0].isRuntimeSessionIncarnationCurrent;
		acpClientConnectionRuntimeTestDouble.getConnection.mockReturnValueOnce(first as never);
		const after = await service.startTaskSession(buildStartRequest({ prompt: "" }));
		expect(after.runtimeSessionIncarnationId).toBe(before.runtimeSessionIncarnationId);
		expect(isCurrent()).toBe(true);
	});
	it("提示词准备期间停止会话时取消连接启动", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const start = service.startTaskSession(buildStartRequest({ prompt: "" }));
		await service.stopTaskSession(TASK_ID);
		await start;
		expect(acpClientConnectionRuntimeTestDouble.startTaskConnection).not.toHaveBeenCalled();
		expect(service.getSummary(TASK_ID)?.agentNativeConversationSessionIdentity).toBeUndefined();
	});

	it("停止后才完成的旧连接不能覆盖会话身份", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const pending = createPendingTaskConnection();
		const start = service.startTaskSession(buildStartRequest({ prompt: "" }));
		await vi.waitFor(() => expect(acpClientConnectionRuntimeTestDouble.startTaskConnection).toHaveBeenCalledOnce());
		const isCurrent =
			acpClientConnectionRuntimeTestDouble.startTaskConnection.mock.lastCall?.[0].isRuntimeSessionIncarnationCurrent;
		expect(isCurrent()).toBe(true);
		await service.stopTaskSession(TASK_ID);
		expect(isCurrent()).toBe(false);
		const late = createIdentityTestConnection("late-native");
		pending.settleAsEstablished(late);
		await start;
		expect(late.close).toHaveBeenCalledOnce();
		expect(service.getSummary(TASK_ID)?.agentNativeConversationSessionIdentity).toBeUndefined();
	});
	it("既有连接折叠不触发本次启动归属回调", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const connection = createIdentityTestConnection("already-live-native");
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValue(connection);
		const original = await service.startTaskSession(buildStartRequest({ prompt: "" }));
		acpClientConnectionRuntimeTestDouble.getConnection.mockReturnValueOnce(connection as never);
		const beforeAgentProcessLaunch = vi.fn(async () => undefined);
		const folded = await service.startTaskSession(buildStartRequest({ prompt: "", beforeAgentProcessLaunch }));
		expect(folded.runtimeSessionIncarnationId).toBe(original.runtimeSessionIncarnationId);
		expect(beforeAgentProcessLaunch).not.toHaveBeenCalled();
	});
	it("启动后被替代的通用返回不改变启动边界捕获的归属", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const pending = createPendingTaskConnection();
		const beforeAgentProcessLaunch = vi.fn(async (_summary: RuntimeTaskSessionSummary) => undefined);
		const originalStart = service.startTaskSession(buildStartRequest({ prompt: "", beforeAgentProcessLaunch }));
		await vi.waitFor(() => expect(acpClientConnectionRuntimeTestDouble.startTaskConnection).toHaveBeenCalledOnce());
		const launchBoundary =
			acpClientConnectionRuntimeTestDouble.startTaskConnection.mock.lastCall?.[0].beforeAgentProcessLaunch;
		await launchBoundary();
		const originalGeneration = beforeAgentProcessLaunch.mock.calls[0]?.[0].runtimeSessionIncarnationId;
		const replacementConnection = createIdentityTestConnection("replacement-native");
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValueOnce(replacementConnection);
		const replacement = await service.startTaskSession(buildStartRequest({ prompt: "" }));
		const lateConnection = createIdentityTestConnection("original-native");
		pending.settleAsEstablished(lateConnection);
		const originalReceipt = await originalStart;
		expect(originalGeneration).toBeTruthy();
		expect(originalGeneration).not.toBe(replacement.runtimeSessionIncarnationId);
		expect(beforeAgentProcessLaunch.mock.calls[0]?.[0].runtimeSessionIncarnationId).toBe(originalGeneration);
		expect(originalReceipt.runtimeSessionIncarnationId).toBe(replacement.runtimeSessionIncarnationId);
		expect(lateConnection.close).toHaveBeenCalledOnce();
	});

	it("新建主会话交接原生复刻经 ACP 启动时保留显式 modelId，普通续跑与既有 peer 交接保持 undefined", async () => {
		const { service } = startServiceWithSummaryRecorder();
		const conn1 = createIdentityTestConnection("forked-native-1");
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValueOnce(conn1);
		await service.startTaskSession(
			buildStartRequest({
				taskId: "handover-fork-target",
				prompt: "",
				modelId: "gpt-6.3-astra",
				observedAgentNativeConversationSessionIdentity: {
					sourceAgentId: "omp",
					nativeSessionId: "forked-native-1",
					transcriptPath: "/tmp/forked.jsonl",
					observedAt: 1,
				},
				priorAgentConversationResumption: {
					resumptionCause: "main_session_handover_existing_target_resume",
				},
			}),
		);
		expect(acpClientConnectionRuntimeTestDouble.startTaskConnection.mock.lastCall?.[0]).toMatchObject({
			modelId: "gpt-6.3-astra",
			startInPlanMode: false,
		});

		const conn2 = createIdentityTestConnection("resumed-native-2");
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValueOnce(conn2);
		await service.startTaskSession(
			buildStartRequest({
				taskId: "normal-resume-target",
				prompt: "",
				modelId: "stale-card-model",
				observedAgentNativeConversationSessionIdentity: {
					sourceAgentId: "omp",
					nativeSessionId: "resumed-native-2",
					transcriptPath: "/tmp/resumed.jsonl",
					observedAt: 1,
				},
				priorAgentConversationResumption: {
					resumptionCause: "user_requested_agent_session_restart",
				},
			}),
		);
		expect(acpClientConnectionRuntimeTestDouble.startTaskConnection.mock.lastCall?.[0].modelId).toBeUndefined();

		const conn3 = createIdentityTestConnection("existing-peer-native-3");
		acpClientConnectionRuntimeTestDouble.startTaskConnection.mockResolvedValueOnce(conn3);
		await service.startTaskSession(
			buildStartRequest({
				taskId: "handover-existing-peer-target",
				prompt: "",
				modelId: "stale-card-model",
				observedAgentNativeConversationSessionIdentity: {
					sourceAgentId: "omp",
					nativeSessionId: "existing-peer-native-3",
					transcriptPath: "/tmp/existing-peer.jsonl",
					observedAt: 1,
				},
				priorAgentConversationResumption: {
					resumptionCause: "main_session_handover_existing_target_resume",
				},
				revalidateExistingMainSessionHandoverTargetBeforeLaunch: async () => {},
			}),
		);
		expect(acpClientConnectionRuntimeTestDouble.startTaskConnection.mock.lastCall?.[0].modelId).toBeUndefined();
	});
});
