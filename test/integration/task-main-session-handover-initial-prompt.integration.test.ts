import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import {
	splitAgentPromptImageAttachmentReferences,
	withAgentPromptImageAttachmentReferences,
} from "../../src/core/agent-prompt-image-attachment-reference";
import type { RuntimeBoardCard } from "../../src/core/api-contract";
import { mergeSummaryWithFacets } from "../../src/core/session-activity";
import { taskMainSessionHandoverRequestSchema } from "../../src/core/task-main-session-handover-contract";
import { prepareSessionSystemPrompt } from "../../src/prompts/agent-system-prompt-assembly";
import { applyClaudeOrOmpSystemPromptOptions } from "../../src/prompts/agent-system-prompt-launch";
import * as recovery from "../../src/server/task-main-session-handover-automatic-recovery";
import { completeTaskMainSessionHandoverAfterUserMessage } from "../../src/state/complete-task-main-session-handover-after-user-message";
import { savePersistentAgentPromptImageAttachments } from "../../src/state/persistent-agent-prompt-image-attachments";
import { loadWorkspaceState, mutateWorkspaceState } from "../../src/state/workspace-state";
import { TASK_MUTATION_INTENT_FOR_TEST_FIXTURE } from "../utilities/task-mutation-intent-for-test-fixture";
import {
	findFixtureTaskCard,
	fixture,
	readReportDeliveryLedger,
	request,
} from "./helpers/task-main-session-handover-coordinator-test-harness";

type Fixture = Parameters<Parameters<typeof fixture>[0]>[0];
type Coordinator = ReturnType<Fixture["create"]>;
const image = { id: "test", data: "AQID", name: "示例.png", mimeType: "image/png" };
const taskId = request.taskId;
const sourceId = request.expectedMainTaskConversationSessionId;
async function readCard(f: Fixture) {
	return findFixtureTaskCard((await loadWorkspaceState(f.scope.workspacePath)).board);
}
async function changeCard(f: Fixture, patch: Partial<RuntimeBoardCard>) {
	await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
		board: {
			...state.board,
			columns: state.board.columns.map((column) => ({
				...column,
				cards: column.cards.map((card) => (card.id === taskId ? { ...card, ...patch } : card)),
			})),
		},
		value: null,
	}));
}
async function prepare(f: Fixture, coordinator: Coordinator) {
	const preview = await coordinator.prepare(f.scope, { taskId }, true);
	assert(preview.initialPromptPreview);
	return {
		...request,
		userContextNotes: "",
		expectedTaskIncarnationCreatedAtEpochMs: preview.initialPromptPreview.taskCreatedAt,
		expectedInitialPromptVersion: preview.initialPromptPreview.version,
		destination: {
			kind: "new_agent_session",
			agentId: "codex",
			contextInheritanceMode: "fresh_context_with_initial_prompt",
		} as const,
	};
}
async function waitForDraft(f: Fixture) {
	await vi.waitFor(
		async () => {
			const record = (await readCard(f)).taskMainSessionHandover;
			expect(record?.status, record?.errorMessage ?? "").toBe("awaiting_user_message");
		},
		{ timeout: 10000 },
	);
}

describe.sequential("本实例网页按原题交接", () => {
	it("仅受理已核验网页的独立新目标，拒绝混入材料和失效的正文或附件", async () =>
		fixture(async (f) => {
			const coordinator = f.create();
			expect((await coordinator.prepare(f.scope, { taskId })).initialPromptPreview).toBeUndefined();
			const input = await prepare(f, coordinator);
			await expect(coordinator.request(f.scope, input)).rejects.toThrow("真人网页");
			for (const agentId of ["cursor", "kimi", "antigravity"] as const) {
				await expect(
					coordinator.request(
						f.scope,
						{ ...input, destination: { ...input.destination, agentId } },
						undefined,
						true,
					),
				).rejects.toThrow("工作区指导");
			}
			for (const patch of [
				{ userContextNotes: "旧说明" },
				{ customReportPromptBody: "旧报告" },
				{ materialSelection: {} },
				{ handoverPromptMode: "clean_switch_without_prompt" },
				{ includeCodexPlanPrefix: true },
				{ additionalPlanReferencePaths: ["/old"] },
				{
					destination: { ...input.destination, kind: "existing_agent_session", taskConversationSessionId: "peer" },
				},
				{ destination: { ...input.destination, kind: "new_codex_session" } },
			])
				expect(taskMainSessionHandoverRequestSchema.safeParse({ ...input, ...patch }).success).toBe(false);
			await changeCard(f, { images: [image] });
			await expect(coordinator.request(f.scope, input, undefined, true)).rejects.toThrow("预览");
			const next = await prepare(f, coordinator);
			await changeCard(f, { prompt: "新题" });
			await expect(coordinator.request(f.scope, next, undefined, true)).rejects.toThrow("预览");
			expect((await readCard(f)).taskMainSessionHandover).toBeUndefined();
			expect(f.startTaskSession).not.toHaveBeenCalled();
		}));

	it("等待时关页重启，按确认时的原题和持久图片预填，只有用户确认发送后才解除暂停", async () =>
		fixture(async (f) => {
			const prompt = `## 任务\n\n${"按原题核对文件。".repeat(1000)}`;
			await changeCard(f, {
				prompt,
				images: [image],
				taskDescription: "不要发送概况",
				taskAgentPermissionMode: "auto_approve_file_edits_only",
			});
			f.live[taskId] = mergeSummaryWithFacets(f.source, {
				turnOwner: "agent",
				liveness: "live",
				userTurnKind: null,
			});
			const coordinator = f.create();
			const input = await prepare(f, coordinator);
			const accepted = await coordinator.request(
				f.scope,
				{ ...input, startNewTargetInPlanMode: true },
				undefined,
				true,
			);
			await coordinator.close();
			expect(f.startTaskSession).not.toHaveBeenCalled();
			await changeCard(f, { prompt: "受理后修订", images: [] });
			f.live[taskId] = f.source;
			f.create().start();
			await waitForDraft(f);
			const state = await loadWorkspaceState(f.scope.workspacePath);
			const card = findFixtureTaskCard(state.board);
			const target = accepted.record?.targetTaskConversationSessionId;
			assert(target);
			expect(card).toMatchObject({
				id: taskId,
				mainTaskConversationSessionId: target,
				startInPlanMode: false,
				taskMainSessionHandover: { materialDirectoryPath: null, status: "awaiting_user_message" },
			});
			expect(state.sessions[sourceId].agentNativeConversationSessionIdentity).toEqual(
				f.source.agentNativeConversationSessionIdentity,
			);
			expect(
				state.sessions[target].taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover,
			).toBe(true);
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			const start = f.startTaskSession.mock.calls[0][1];
			expect(start).toMatchObject({
				agentId: "codex",
				prompt: "",
				startInPlanMode: false,
				taskAgentPermissionMode: "ask_for_every_tool_use",
			});
			expect(start.priorAgentConversationResumption).toBeUndefined();
			expect(f.prepareNativeFork).not.toHaveBeenCalled();
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			const drafts = (await f.drafts.list()).documents;
			expect(drafts).toHaveLength(1);
			const draft = drafts?.[0];
			assert(draft);
			expect(draft).toMatchObject({
				taskId,
				workspaceId: f.scope.workspaceId,
				conversationSessionId: target,
				taskCreatedAtEpochMs: card.createdAt,
				outgoingMessages: [],
				lastDispatch: null,
			});
			const content = splitAgentPromptImageAttachmentReferences(draft.text);
			expect(content.promptTextWithoutImageReferences).toBe(`/plan ${prompt}`);
			expect(content.imageAttachmentReferences).toHaveLength(1);
			expect((await readFile(content.imageAttachmentReferences[0].imageFilePath)).toString("base64")).toBe(
				image.data,
			);
			expect(await readReportDeliveryLedger(f)).toHaveLength(0);
			await completeTaskMainSessionHandoverAfterUserMessage({
				...f.scope,
				taskConversationSessionId: target,
				expectedHandoverId: input.requestId,
				promptText: "编辑过的消息",
			});
			expect((await readCard(f)).taskMainSessionHandover?.status).toBe("completed");
		}));

	it("已切主且启动失败，重启不回退不重试，明确重试沿用原目标和原题", async () =>
		fixture(async (f) => {
			const c = f.create();
			const input = await prepare(f, c);
			const prompt = (await readCard(f)).prompt;
			f.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "启动失败" });
			const accepted = await c.request(f.scope, input, undefined, true);
			await c.close();
			const target = accepted.record?.targetTaskConversationSessionId;
			expect((await readCard(f)).mainTaskConversationSessionId).toBe(target);
			await changeCard(f, { prompt: "后来的问题" });
			f.advanceRecoveryClock(60000);
			const next = f.create();
			next.start();
			const retry = { taskId, expectedHandoverId: input.requestId };
			await expect(next.retry(f.scope, retry)).rejects.toThrow("真人网页");
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			await next.retry(f.scope, retry, undefined, true);
			await waitForDraft(f);
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			expect((await f.drafts.list()).documents).toMatchObject([{ conversationSessionId: target, text: prompt }]);
		}));

	it("切主后已有编辑或清空记录时不覆盖草稿，Stop 后的迟到回执不解除暂停", async () =>
		fixture(async (f) => {
			const c = f.create();
			const input = await prepare(f, c);
			const previous = f.startTaskSession.getMockImplementation();
			assert(previous);
			f.startTaskSession.mockImplementationOnce(async (scope, start, ctx) => {
				await f.drafts.save({
					key: {
						workspaceId: scope.workspaceId,
						taskId,
						taskCreatedAtEpochMs: input.expectedTaskIncarnationCreatedAtEpochMs,
						conversationSessionId: start.taskId,
					},
					content: { taskTitle: "草稿", text: "", lastDispatch: null, outgoingMessages: [] },
					expectedVersion: 0,
					saveId: "my-edit",
				});
				return previous(scope, start, ctx);
			});
			const accepted = await c.request(f.scope, input, undefined, true);
			await waitForDraft(f);
			const target = accepted.record?.targetTaskConversationSessionId;
			assert(target);
			expect((await f.drafts.list()).documents).toMatchObject([{ text: "", lastSaveId: "my-edit" }]);
			await c.pauseForExplicitStop(f.scope.workspaceId, target);
			await expect(
				c.cancel(
					f.scope,
					{ taskId, expectedHandoverId: input.requestId, finishInitialPromptWait: true },
					undefined,
					true,
				),
			).rejects.toThrow("停止");
			await completeTaskMainSessionHandoverAfterUserMessage({
				...f.scope,
				taskConversationSessionId: target,
				expectedHandoverId: input.requestId,
				promptText: "迟到回执",
			});
			expect((await readCard(f)).taskMainSessionHandover?.automaticRecovery?.evidenceFingerprint).toBe(
				"explicit-user-stop",
			);
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}));

	it("仅当前本机网页明确确认已收到才能解除暂停，不复发或清空草稿", async () =>
		fixture(async (f) => {
			const c = f.create();
			const input = await prepare(f, c);
			await c.request(f.scope, input, undefined, true);
			await waitForDraft(f);
			const finish = { taskId, expectedHandoverId: input.requestId, finishInitialPromptWait: true } as const;
			await expect(c.cancel(f.scope, finish)).rejects.toThrow("真人网页");
			await expect(c.cancel(f.scope, { ...finish, expectedHandoverId: "other" }, undefined, true)).rejects.toThrow(
				"变化",
			);
			expect((await c.cancel(f.scope, { taskId })).record?.status).toBe("awaiting_user_message");
			expect((await c.cancel(f.scope, finish, undefined, true)).record?.status).toBe("completed");
			expect((await f.drafts.list()).documents).toHaveLength(1);
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}));

	it("取消第二次交接时恢复原题草稿的暂停，重启也不能提前放行自动操作", async () =>
		fixture(async (f) => {
			const c = f.create();
			const first = await c.request(f.scope, await prepare(f, c), undefined, true);
			await waitForDraft(f);
			const id = first.record?.targetTaskConversationSessionId;
			assert(id);
			f.live[id] = mergeSummaryWithFacets(f.live[id], {
				liveness: "live",
				turnOwner: "user",
				userTurnKind: "permission",
			});
			const second = await c.request(
				f.scope,
				{
					...(await prepare(f, c)),
					expectedMainTaskConversationSessionId: id,
					requestId: "33333333-3333-4333-8333-333333333335",
				},
				undefined,
				true,
			);
			await c.close();
			const next = f.create();
			const restored = await next.cancel(
				f.scope,
				{ taskId, expectedHandoverId: second.record?.handoverId },
				undefined,
				true,
			);
			expect(restored.record).toMatchObject({
				status: "awaiting_user_message",
				handoverId: first.record?.handoverId,
				targetTaskConversationSessionId: id,
			});
			const saved = await loadWorkspaceState(f.scope.workspacePath);
			expect(saved.sessions[id].taskConversationSessionMetadata?.taskAutomationSuspendedForMainSessionHandover).toBe(
				true,
			);
			expect((await f.drafts.list()).documents).toHaveLength(1);
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}));

	it("首次输入前退出且没有原生身份，允许真人重新交接，旧草稿独立保留", async () =>
		fixture(async (f) => {
			const c = f.create();
			const first = await c.request(f.scope, await prepare(f, c), undefined, true);
			await waitForDraft(f);
			const id = first.record?.targetTaskConversationSessionId;
			assert(id);
			f.liveProcessSessionIds.delete(id);
			f.live[id] = mergeSummaryWithFacets(
				{ ...f.live[id], agentNativeConversationSessionIdentity: undefined },
				{ liveness: "interrupted", turnOwner: "user", userTurnKind: "interrupted" },
			);
			await mutateWorkspaceState(f.scope.workspacePath, TASK_MUTATION_INTENT_FOR_TEST_FIXTURE, (state) => ({
				board: state.board,
				sessions: { ...state.sessions, [id]: f.live[id] },
				value: null,
			}));
			await c.close();
			const next = f.create();
			const second = await next.request(
				f.scope,
				{
					...(await prepare(f, next)),
					expectedMainTaskConversationSessionId: id,
					requestId: "33333333-3333-4333-8333-333333333334",
				},
				undefined,
				true,
			);
			await waitForDraft(f);
			expect((await readCard(f)).mainTaskConversationSessionId).toBe(second.record?.targetTaskConversationSessionId);
			expect((await f.drafts.list()).documents?.map((d) => d.conversationSessionId)).toEqual([
				id,
				second.record?.targetTaskConversationSessionId,
			]);
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}));

	it("中断补证发生错误时，后到的失败写回不能覆盖用户 Stop", async () =>
		fixture(async (f) => {
			const c = f.create();
			f.live[taskId] = mergeSummaryWithFacets(
				{ ...f.source, pid: 123, runtimeSessionIncarnationId: "process" },
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add(taskId);
			f.manager.forceStopTaskSession = vi.fn(async () => {
				throw new Error("未退出");
			});
			const input = await prepare(f, c);
			const spy = vi
				.spyOn(recovery, "fingerprintTaskMainSessionHandoverRecoveryEvidence")
				.mockImplementationOnce(async () => {
					await c.pauseForExplicitStop(f.scope.workspaceId, taskId);
					return "stale";
				});
			try {
				await c.request(
					f.scope,
					{ ...input, busySessionHandoverStrategy: "interrupt_blocking_sessions" },
					undefined,
					true,
				);
				await c.sweep();
				expect((await readCard(f)).taskMainSessionHandover?.automaticRecovery?.evidenceFingerprint).toBe(
					"explicit-user-stop",
				);
			} finally {
				spy.mockRestore();
			}
		}));

	it("旧主确认中断后自然结束，切主后启动失败仍须真人重试", async () =>
		fixture(async (f) => {
			const c = f.create();
			f.live[taskId] = mergeSummaryWithFacets(
				{ ...f.source, pid: 123, runtimeSessionIncarnationId: "process" },
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add(taskId);
			f.broadcastState.mockImplementationOnce(async () => {
				f.live[taskId] = mergeSummaryWithFacets(f.live[taskId], {
					turnOwner: "user",
					liveness: "live",
					userTurnKind: "review",
				});
			});
			f.startTaskSession.mockResolvedValueOnce({ ok: false, summary: null, error: "启动失败" });
			const input = await prepare(f, c);
			await c.request(
				f.scope,
				{ ...input, busySessionHandoverStrategy: "interrupt_blocking_sessions" },
				undefined,
				true,
			);
			await c.sweep();
			f.advanceRecoveryClock(16000);
			await c.sweep();
			expect(f.startTaskSession).toHaveBeenCalledTimes(1);
			expect((await readCard(f)).taskMainSessionHandover?.automaticRecovery?.classification).toBe(
				"human_decision_required",
			);
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}));

	it("跨 Agent 切到 ACP，沿用卡片 Plan 和图片引用草稿，不附加交接材料", async () =>
		fixture(async (f) => {
			const refs = await savePersistentAgentPromptImageAttachments([image]);
			await changeCard(f, {
				prompt: withAgentPromptImageAttachmentReferences("附图要求", refs),
				startInPlanMode: true,
				codexConfigurationPermissionSelectionSource: "profile",
			});
			const c = f.create(true, "acp_stdio_subprocess");
			const input = await prepare(f, c);
			const prompt = (await readCard(f)).prompt;
			await c.request(f.scope, { ...input, destination: { ...input.destination, agentId: "omp" } }, undefined, true);
			await c.sweep();
			await c.sweep();
			expect(f.startTaskSession.mock.calls[0][1]).toMatchObject({
				agentId: "omp",
				startInPlanMode: true,
				requestedAgentSessionTransport: "acp_stdio_subprocess",
				taskAgentPermissionMode: "ask_for_every_tool_use",
			});
			const startup = f.startTaskSession.mock.calls[0][1];
			expect(
				startup.taskConversationSessionMetadata?.taskConversationSessionLaunchSettings?.taskAgentPermissionMode,
			).toBe("ask_for_every_tool_use");
			const plan = await prepareSessionSystemPrompt(
				{
					workspaceId: f.scope.workspaceId,
					agentId: "omp",
					taskId: startup.taskId,
					cwd: f.scope.workspacePath,
					taskConversationSessionMetadata: startup.taskConversationSessionMetadata,
				},
				{ inheritsHistory: false },
			);
			const args: string[] = [];
			expect(
				await applyClaudeOrOmpSystemPromptOptions("omp", args, plan, {
					cwd: f.scope.workspacePath,
					environment: { HOME: process.env.HOME },
				}),
			).toBe(true);
			expect(args[0]).toBe("--append-system-prompt");
			expect(await readFile(args[1], "utf8")).toContain("Kanban Task Workspace");
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
			expect((await f.drafts.list()).documents).toMatchObject([{ text: prompt }]);
			expect((await readCard(f)).taskMainSessionHandover?.status).toBe("awaiting_user_message");
		}));

	it("旧主退出证据迟到时自动补查，无需重新确认原题", async () =>
		fixture(async (f) => {
			const c = f.create();
			f.live[taskId] = mergeSummaryWithFacets(
				{ ...f.source, pid: 123, runtimeSessionIncarnationId: "process" },
				{ turnOwner: "agent", liveness: "live", userTurnKind: null },
			);
			f.liveProcessSessionIds.add(taskId);
			f.manager.forceStopTaskSession = vi.fn(async () => {
				throw new Error("未退出");
			});
			const input = await prepare(f, c);
			await c.request(
				f.scope,
				{ ...input, busySessionHandoverStrategy: "interrupt_blocking_sessions" },
				undefined,
				true,
			);
			await c.sweep();
			await c.close();
			expect((await readCard(f)).taskMainSessionHandover?.automaticRecovery?.classification).toBe(
				"waiting_for_machine_evidence",
			);
			f.liveProcessSessionIds.delete(taskId);
			f.live[taskId] = mergeSummaryWithFacets(
				{ ...f.live[taskId], pid: null },
				{ turnOwner: "user", liveness: "interrupted", userTurnKind: "interrupted" },
			);
			f.advanceRecoveryClock(16000);
			f.create().start();
			await waitForDraft(f);
			expect(f.sendTaskChatMessage).not.toHaveBeenCalled();
		}));
});
