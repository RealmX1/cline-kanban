import { describe, expect, it, vi } from "vitest";
import { createDefaultAcpSummary } from "../../../src/acp-client-session/acp-session-state";
import * as records from "../../../src/cockpit/records";
import type { RuntimeWorkspaceStateSaveRequest } from "../../../src/core/api-contract";
import { buildTaskCardDetailUserShellTerminalSessionTaskId } from "../../../src/core/user-shell-terminal-session-task-id";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../../src/trpc/app-router";
import {
	checkNativeChatWrite,
	isLocalChatRequest,
	type NativeChatTargetLookup,
	protectNativeChatSnapshot,
} from "../../../src/trpc/native-chat-access";

vi.mock("../../../src/state/duplicate-project-consolidation-status", () => ({
	assertWorkspaceHasNotBeenConsolidated: async () => {},
}));

const workspaceScope = { workspaceId: "local", workspacePath: "/isolated/project" };
const card = {
	id: "main1",
	title: "Task",
	prompt: "Read",
	createdAt: 1,
	updatedAt: 1,
	baseRef: "main",
	startInPlanMode: false,
	agentId: "codex",
	initialSessionTransport: "codex_app_server_subprocess",
} as const;
const taskId = card.id;
const summary = { ...createDefaultAcpSummary(taskId, "codex"), sessionTransport: card.initialSessionTransport };
const lookup: NativeChatTargetLookup = async (workspaceId, target) =>
	workspaceId === "local" &&
	("decisionId" in target
		? target.decisionId === "decision"
		: "sessionIds" in target
			? target.sessionIds.includes(taskId)
			: target.columnId === "backlog");

function caller(
	mode: "remote" | "browser" | "cli",
	cockpit = false,
	historical?: Partial<RuntimeTrpcContext["cockpit"]>,
) {
	const cli = mode === "cli";
	const response = async () => ({ ok: true, summary });
	return runtimeAppRouter.createCaller({
		workspaceScope: cockpit ? undefined : workspaceScope,
		requestedWorkspaceId: cockpit ? undefined : workspaceScope.workspaceId,
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: cli
				? {
						cliActorClaimsRequestHeaderStatus: "present",
						claims: { claimedEnvironmentVariableValuesByName: { KANBAN_TASK_ID: "other" } },
					}
				: { cliActorClaimsRequestHeaderStatus: "absent" },
			webUiPageLoadRequestOriginNonceVerificationStatus: cli ? undefined : "verified",
		},
		isLoopbackRequest: mode !== "remote",
		webUiPageLoadRequestOriginNonceBrowserSessionBound: !cli,
		hasVerifiedBrowserUiSessionCookie: !cli,
		hasBrowserRequestOriginHeaders: !cli,
		hasTrustedBrowserOriginForQuotaControlPlane: !cli,
		targetsNativeChat: lookup,
		runtimeApi: {
			recordExplicitTaskConversationSessionStart: async () => {},
			startTaskSession: response,
			stopTaskSession: response,
			sendTaskChatMessage: response,
		},
		taskCardActionApi: {
			startTaskCardAgentSessionMovingItIntoInProgress: async () => ({
				boardColumnIdOfTaskCardBeforeAction: "backlog",
				taskCardWasMovedIntoInProgressColumnByThisAction: true,
				agentSessionStartOutcome: "agent_session_started",
				agentSessionStartFailureMessage: null,
				ensuredTaskWorktreeWarningMessage: null,
				startedAgentSessionSummary: summary,
				taskCardSnapshotAfterAction: {
					workspaceId: workspaceScope.workspaceId,
					taskCard: card,
					boardColumnIdContainingTaskCard: "in_progress",
					taskSessionSummaryLiveInRuntimeProcessMemory: summary,
					taskSessionSummaryPersistedInWorkspaceSessionsFile: summary,
				},
			}),
		},
		cockpitSessionId: "browser",
		cockpit: historical ?? {
			getItem: async () => ({ source: "ask", workspaceId: "local", conversationSessionId: taskId }),
		},
	} as unknown as RuntimeTrpcContext);
}

const forbidden = { code: "FORBIDDEN" };
describe("本机订阅对话访问范围", () => {
	it.each(["codex_app_server_subprocess", "claude_agent_sdk_subprocess", "acp_stdio_subprocess"] as const)(
		"无存量绑定时也不接受来自远端的 %s 新建请求",
		async (initialSessionTransport) => {
			await expect(
				checkNativeChatWrite(
					"runtime.createTask",
					{ newTaskCard: { initialSessionTransport } },
					"local",
					lookup,
					false,
				),
			).rejects.toMatchObject(forbidden);
		},
	);
	it("远端不能从普通终端卡直接接管本机订阅对话", async () => {
		await expect(
			caller("remote").runtime.switchAgentSessionTransport({
				taskId: "other",
				action: "switch",
				targetSessionTransport: "codex_app_server_subprocess",
			}),
		).rejects.toMatchObject(forbidden);
	});
	it("本机代理改写 Host 仍须核验浏览器来源，转发标记与非回环连接拒绝", () => {
		const socket = { remoteAddress: "::ffff:127.0.0.1" };
		const headers = { host: "127.0.0.1:3484", origin: "http://localhost:4173" };
		expect(isLocalChatRequest({ socket, headers })).toBe(true);
		expect(isLocalChatRequest({ socket: { remoteAddress: "10.0.0.1" }, headers })).toBe(false);
		for (const h of [
			{ origin: "https://other.invalid" },
			{ "x-forwarded-host": "other.invalid" },
			{ "tailscale-user-login": "user" },
		])
			expect(isLocalChatRequest({ socket, headers: { ...headers, ...h } })).toBe(false);
	});
	it("本机本人可从卡片和会话启动及停止，远端不能启动、清 Stop 或投递消息", async () => {
		const local = caller("browser");
		const remote = caller("remote");
		const start = { taskId, prompt: "Read", baseRef: "main" };
		expect(
			(await local.taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress({ taskId }))
				.agentSessionStartOutcome,
		).toBe("agent_session_started");
		expect((await local.runtime.startTaskSession(start)).ok).toBe(true);
		expect((await local.runtime.stopTaskSession({ taskId })).ok).toBe(true);
		await expect(
			remote.taskCardAction.startTaskCardAgentSessionMovingItIntoInProgress({ taskId }),
		).rejects.toMatchObject(forbidden);
		await expect(remote.runtime.startTaskSession(start)).rejects.toMatchObject(forbidden);
		await expect(remote.runtime.stopTaskSession({ taskId })).rejects.toMatchObject(forbidden);
		await expect(remote.runtime.sendTaskChatMessage({ taskId, text: "hello" })).rejects.toMatchObject(forbidden);
	});
	it("客户端不能自报启动、交接用途或把注入消息标成界面操作", async () => {
		const cli = caller("cli").runtime;
		for (const messageType of [
			"session_startup",
			"system_continuation",
			"user_decision_answer",
			"task_action",
			"prompt_library",
		] as const) {
			for (const source of [undefined, "cli"]) {
				await expect(
					cli.sendTaskChatMessage({ taskId, text: "report", source, deliveryOrigin: { messageType } }),
				).rejects.toMatchObject(forbidden);
			}
		}
		const browser = caller("browser").runtime;
		expect(
			(await browser.sendTaskChatMessage({ taskId, text: "操作", deliveryOrigin: { messageType: "task_action" } }))
				.ok,
		).toBe(true);
		await expect(
			browser.sendTaskChatMessage({
				taskId,
				text: "操作",
				source: "cli",
				deliveryOrigin: { messageType: "task_action" },
			}),
		).rejects.toMatchObject(forbidden);
	});

	it("同卡侧会话和外部委派不受影响，本机 CLI 可投递和停止但不能代批", async () => {
		const cli = caller("cli").runtime;
		expect((await cli.sendTaskChatMessage({ taskId, text: "report" })).ok).toBe(true);
		expect((await cli.stopTaskSession({ taskId })).ok).toBe(true);
		await expect(
			cli.confirmAgentRaisedPendingUserDecisionAnswerHandled({ decisionId: "decision" }),
		).rejects.toMatchObject(forbidden);
		expect(
			(
				await caller("remote").runtime.sendTaskChatMessage({
					taskId,
					targetTaskConversationSessionId: "side",
					text: "hello",
				})
			).ok,
		).toBe(true);
		for (const [path, raw] of [
			["runtime.resumeTaskConversationSession", { taskId, taskConversationSessionId: "side" }],
			["runtime.enqueueAgentIdleGatedProgrammaticTaskChatMessage", { taskId, attemptId: "side" }],
			["runtime.createTaskConversationSession", { taskId }],
			["runtime.updateExternalDelegation", { taskId }],
			["runtime.mutateTaskPromptDeliveryQueue", { mutation: { workspaceTaskId: taskId, taskId: "side" } }],
		] as const)
			await expect(checkNativeChatWrite(path, raw, "local", lookup, false)).resolves.toBeUndefined();
	});
	it("远端按待答归属、数组任一目标与真实队列目标拦截，额外字段不改寻址", async () => {
		const runtime = caller("remote").runtime;
		const decision = { decisionId: " decision " };
		await expect(
			runtime.answerAgentRaisedPendingUserDecision({ ...decision, selectedOptionIds: ["yes"], freeformText: null }),
		).rejects.toMatchObject(forbidden);
		await expect(runtime.reconcileAgentRaisedPendingUserDecisionAnswerDelivery(decision)).rejects.toMatchObject(
			forbidden,
		);
		await expect(runtime.confirmAgentRaisedPendingUserDecisionAnswerHandled(decision)).rejects.toMatchObject(
			forbidden,
		);
		await expect(runtime.continueConnectionRetrySessions({ taskIds: ["side", taskId] })).rejects.toMatchObject(
			forbidden,
		);
		for (const [path, raw] of [
			["workspace.addBacklogTask", card],
			["taskEditorCreation.submit", { newTaskCard: card }],
			[
				"workspace.persistNewBacklogTaskCardsCreatedFromWebUiBeforeAgentSessionStart",
				{ newBacklogTaskCardsCreatedFromWebUi: [{}, card] },
			],
			["runtime.actOnAutomaticFailureContinuation", { taskId, targetTaskConversationSessionId: "side" }],
			["runtime.mutateTaskPromptDeliveryQueue", { mutation: { taskId, workspaceTaskId: "other" } }],
			[
				"runtime.deliverPeerInstanceOriginatedTaskMessage",
				{ taskId: "other", targetTaskConversationSessionId: taskId },
			],
			["runtime.enqueueAgentIdleGatedProgrammaticTaskChatMessage", { taskId, attemptId: " " }],
		] as const)
			await expect(checkNativeChatWrite(path, raw, "local", lookup, false)).rejects.toMatchObject(forbidden);
	});
	it("远端驾驶舱按事项所属会话限制答复及草稿", async () => {
		const cockpit = caller("remote", true).cockpit;
		await expect(
			cockpit.handleItem({
				kind: "noOpinion",
				requestId: "339f4c80-26bb-4aa3-8b51-f54a0a82b2a4",
				itemId: "i",
				occurrenceId: "o",
				expectedRevision: "r",
				expectedHandlingVersion: "v",
				channel: "cockpit",
				questionId: "q",
			}),
		).rejects.toMatchObject(forbidden);
		await expect(
			cockpit.saveDraft({ itemId: "i", orderedQuestionAnswers: [], answerDraftEditVersion: 1 }),
		).rejects.toMatchObject(forbidden);
	});
	it("离开清单的事项只允许按原操作查询已提交回执，改写、草稿和未提交请求返回冲突", async () => {
		const action = {
			kind: "noOpinion",
			itemId: "item",
			channel: "cockpit",
			requestId: "339f4c80-26bb-4aa3-8b51-f54a0a82b2a4",
			occurrenceId: "o",
			expectedRevision: "r",
			expectedHandlingVersion: "v",
			questionId: "q",
		} as const;
		const receipt = {
			kind: action.kind,
			itemId: action.itemId,
			channel: action.channel,
			requestId: action.requestId,
			occurrenceId: "o",
			revision: "r",
			handlingVersion: "v",
			recordedAt: 1,
			recordId: "receipt",
			result: "recorded",
			deliveryOutcome: "delivered",
		} as const;
		const saved = {
			committed: true,
			workspace: "local",
			evidence: {
				action,
				receipt,
				question: "q",
				answers: [],
				actor: { kind: "browser" as const, sessionId: "browser", instanceId: "local" },
			},
		};
		const read = vi.spyOn(records, "getRequest").mockReturnValue(saved);
		const handleItem = vi.fn(async () => receipt);
		const getHandlingResult = vi.fn(async () => receipt);
		const api = caller("remote", true, { getItem: async () => null, handleItem, getHandlingResult }).cockpit;
		try {
			await expect(api.handleItem(action)).resolves.toEqual(receipt);
			await expect(api.handleItem({ ...action, questionId: "changed" })).rejects.toMatchObject({ code: "CONFLICT" });
			await expect(
				api.saveDraft({ itemId: "item", orderedQuestionAnswers: [], answerDraftEditVersion: 1 }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			read.mockReturnValue({ ...saved, committed: false });
			await expect(api.handleItem(action)).rejects.toMatchObject({ code: "CONFLICT" });
			read.mockReturnValue(undefined);
			await expect(api.handleItem(action)).rejects.toMatchObject({ code: "CONFLICT" });
			expect(handleItem).not.toHaveBeenCalled();
			expect(getHandlingResult).toHaveBeenCalledExactlyOnceWith({
				itemId: action.itemId,
				requestId: action.requestId,
			});
		} finally {
			read.mockRestore();
		}
	});
	it("单卡操作和所属后台命令与整板写入保持同一边界，改名按原行动者归属判断", async () => {
		for (const path of [
			"taskCardAction.moveTaskCardBetweenNonTrashColumnsWithoutSessionSideEffects",
			"taskCardAction.applyTaskStickerEntryMutation",
			"taskCardAction.appendTaskComment",
			"taskCardAction.setTaskCardShelvingStateWithoutSessionSideEffects",
			"taskCardAction.setTaskPinboardPinStateOfTaskCard",
			"taskCardAction.setTaskInitiativeMembershipOfTaskCard",
			"taskCommandExecution.cancel",
			"taskCommandExecution.registerRecoveryEvidenceObservation",
		]) {
			await expect(checkNativeChatWrite(path, { taskId }, "local", lookup, false)).rejects.toMatchObject(forbidden);
			await expect(checkNativeChatWrite(path, { taskId: "other" }, "local", lookup, false)).resolves.toBeUndefined();
		}
		await expect(
			checkNativeChatWrite(
				"taskCardAction.renameCurrentTask",
				{ taskId: "other" },
				"local",
				lookup,
				false,
				async () => taskId,
			),
		).rejects.toMatchObject(forbidden);
		await expect(
			checkNativeChatWrite("taskCommandExecution.cancel", { taskId }, "local", lookup, true),
		).resolves.toBeUndefined();
	});
	it("远端不能修改本机对话的工作树和任务草稿，按实际写入字段逐项核对", async () => {
		const remote = caller("remote");
		await expect(remote.workspace.ensureWorktree({ taskId, baseRef: "main" })).rejects.toMatchObject(forbidden);
		await expect(remote.workspace.deleteWorktree({ taskId })).rejects.toMatchObject(forbidden);
		await expect(remote.workspace.discardGitChanges({ taskId, baseRef: "main" })).rejects.toMatchObject(forbidden);
		const path = "runtime.mutateWorkspaceTaskEditDrafts";
		for (const mutation of [
			{ kind: "save_task_edit_draft", draft: { taskId }, taskId: "other" },
			{ kind: "clear_task_edit_draft", taskId, draft: { taskId: "other" } },
			{
				kind: "merge_task_edit_drafts_migrated_from_browser_local_storage",
				drafts: [{ taskId: "other" }, { taskId }],
			},
		]) {
			await expect(checkNativeChatWrite(path, { mutation }, "local", lookup, false)).rejects.toMatchObject(
				forbidden,
			);
		}
		const other = { mutation: { kind: "save_task_edit_draft", draft: { taskId: "other" }, taskId } };
		await expect(checkNativeChatWrite(path, other, "local", lookup, false)).resolves.toBeUndefined();
		await expect(
			checkNativeChatWrite("workspace.deleteWorktree", { taskId }, "local", lookup, true),
		).rejects.toMatchObject(forbidden);
	});
	it("远端按实际会话、详情终端和探索任务校验，不影响普通卡或同卡的独立终端侧会话", async () => {
		const { runtime, exploratory } = caller("remote");
		await expect(
			runtime.renameTaskConversationSession({
				taskId,
				taskConversationSessionId: taskId,
				conversationSessionName: "改名",
				expectedTaskIncarnationCreatedAtEpochMs: card.createdAt,
				expectedNameVersion: 0,
			}),
		).rejects.toMatchObject(forbidden);
		const shellId = buildTaskCardDetailUserShellTerminalSessionTaskId(taskId);
		for (const workspaceTaskId of [taskId, undefined]) {
			await expect(
				runtime.startShellSession({ taskId: shellId, workspaceTaskId, baseRef: "main" }),
			).rejects.toMatchObject(forbidden);
		}
		await expect(
			exploratory.requestExplorationThreadGraphMaintenance({ explorationId: taskId }),
		).rejects.toMatchObject(forbidden);
		for (const [path, raw] of [
			["runtime.renameTaskConversationSession", { taskId, taskConversationSessionId: "side" }],
			["runtime.startShellSession", { taskId: buildTaskCardDetailUserShellTerminalSessionTaskId("other") }],
			["exploratory.requestExplorationThreadGraphMaintenance", { explorationId: "other" }],
		] as const)
			await expect(checkNativeChatWrite(path, raw, "local", lookup, false)).resolves.toBeUndefined();
	});
	it("首启失败后提交缺少会话的整板仍保留本机警告，删除卡片时不复活", () => {
		const cold = { ...summary, startedAt: null, warningMessage: "未确认首启" };
		const source: RuntimeWorkspaceStateSaveRequest = {
			board: { columns: [{ id: "backlog", title: "Backlog", cards: [card] }] },
			sessions: { [taskId]: cold },
		};
		for (const local of [false, true]) {
			const incoming = { board: structuredClone(source.board), sessions: {} };
			protectNativeChatSnapshot(source, incoming, [], local);
			expect(incoming.sessions).toEqual(source.sessions);
		}
		const deleted = { board: { columns: [] }, sessions: {} };
		protectNativeChatSnapshot(source, deleted, [], true);
		expect(deleted.sessions).toEqual({});
	});
	it("远端旧整板不反向覆盖本机已改回终端的卡，也不接受换代或同版强开对话", () => {
		const terminal = { ...card, updatedAt: 2, agentId: "claude" as const, initialSessionTransport: undefined };
		const source: RuntimeWorkspaceStateSaveRequest = {
			board: { columns: [{ id: "backlog", title: "Backlog", cards: [terminal] }] },
			sessions: {},
		};
		const request = (change = {}): RuntimeWorkspaceStateSaveRequest => ({
			board: { columns: [{ id: "backlog", title: "Backlog", cards: [{ ...card, ...change }] }] },
			sessions: { [taskId]: summary },
		});
		const incoming = request();
		protectNativeChatSnapshot(source, incoming, [], false);
		expect(incoming).toEqual(source);
		for (const change of [{ updatedAt: 2 }, { createdAt: 0 }])
			expect(() => protectNativeChatSnapshot(source, request(change), [], false)).toThrow("本机浏览器");
	});
	it("远端旧板中的原终端卡缺少本地后来写入的切换字段时，同代回填", () => {
		const terminal = { ...card, initialSessionTransport: undefined };
		const switched = { ...terminal, resumeSessionTransport: card.initialSessionTransport, updatedAt: 2 };
		const source: RuntimeWorkspaceStateSaveRequest = {
			board: { columns: [{ id: "review", title: "Review", cards: [switched] }] },
			sessions: {},
		};
		const incoming: RuntimeWorkspaceStateSaveRequest = {
			board: { columns: [{ id: "review", title: "Review", cards: [terminal] }] },
			sessions: {},
		};
		protectNativeChatSnapshot(source, incoming, [], false);
		expect(incoming).toEqual(source);
	});
	it("远端提交普通卡时，过期的同代对话卡恢复为本机原件及其所在列", () => {
		const current = { ...card, updatedAt: 3, title: "本机新名称" };
		const other = { ...card, id: "other", initialSessionTransport: undefined };
		const source: RuntimeWorkspaceStateSaveRequest = {
			board: {
				columns: [
					{ id: "backlog", title: "Backlog", cards: [other] },
					{ id: "in_progress", title: "Active", cards: [current] },
				],
			},
			sessions: {},
		};
		const incoming = structuredClone(source);
		const changed = { ...other, title: "普通卡改名" };
		const [backlog, active] = incoming.board.columns;
		if (!backlog || !active) throw new Error("缺少测试列");
		backlog.cards = [changed, { ...card, prompt: "旧正文" }];
		active.cards = [];
		protectNativeChatSnapshot(source, incoming, [], false);
		expect(incoming.board.columns.map((column) => column.cards)).toEqual([[changed], [current]]);
	});
	it("整板快照拒绝注入、删改和权限变更，保留冷会话的服务端身份", () => {
		const snapshot: RuntimeWorkspaceStateSaveRequest = {
			board: { columns: [{ id: "backlog", title: "Backlog", cards: [card] }] },
			sessions: { [taskId]: summary },
		};
		const copy = () => structuredClone(snapshot);
		const empty = { board: { columns: [] }, sessions: {} };
		expect(() => protectNativeChatSnapshot(empty, copy(), [], false)).toThrow("本机浏览器");
		expect(() => protectNativeChatSnapshot(snapshot, empty, [], false)).toThrow("本机浏览器");
		for (const change of [
			{ initialSessionTransport: undefined },
			{ startInPlanMode: true },
			{ createdAt: 2 },
			{ prompt: "change" },
		]) {
			const altered = copy();
			const target = altered.board.columns[0]?.cards[0];
			if (!target) throw new Error("缺少测试卡片");
			Object.assign(target, change);
			expect(() => protectNativeChatSnapshot(snapshot, altered, [], false)).toThrow("本机浏览器");
		}
		const forged = copy();
		forged.sessions[taskId] = { ...summary, sessionTransport: "pty_terminal" };
		forged.sessions.foreign = { ...summary, taskId: "foreign" };
		protectNativeChatSnapshot(snapshot, forged, [], false);
		expect(forged.sessions).toEqual(snapshot.sessions);
	});
	it("本机未启动卡改选 Agent 可清除对话，旧终端卡禁止通过快照切入", () => {
		const before = {
			board: { columns: [{ id: "backlog" as const, title: "Backlog", cards: [card] }] },
			sessions: {},
		};
		const after = {
			board: {
				columns: [
					{
						id: "backlog" as const,
						title: "Backlog",
						cards: [{ ...card, agentId: "claude" as const, initialSessionTransport: undefined }],
					},
				],
			},
			sessions: {},
		};
		expect(() => protectNativeChatSnapshot(before, after, [], true)).not.toThrow();
		expect(() => protectNativeChatSnapshot(after, before, [], true)).toThrow("本机浏览器");
	});
});
